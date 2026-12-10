'use strict';
// Bank connections (Plaid) for Accounting. Owners and managers only (see ROLE_RULES in server.js).
//
// What it does
// - Plaid Link: the owner signs in to the bank inside Plaid's window. We never see the bank login.
// - Access tokens are encrypted at rest (AES-256-GCM, key from BANK_TOKEN_KEY) and never sent to the browser.
// - Accounts are listed after connecting; only the accounts the owner selects are imported.
// - Transactions Sync (cursor based) imports new, pending, modified and removed transactions into a staging layer.
//   A transaction is imported once (provider transaction id is unique). A pending transaction that posts is updated
//   in place. A change to something already posted is flagged for review, never changed silently.
// - Matching: a staged transaction can be linked to an existing ledger cash entry (a payment or expense already
//   posted), or posted as a new entry to a category account. Nothing reaches the ledger without an owner's approval.
// - Webhooks: signed by Plaid (ES256 JWT in Plaid-Verification, body hash checked). Duplicate deliveries are ignored.
// - Every connection, disconnection, approval, link, ignore and reversal is written to the audit log.
//
// Environments: PLAID_ENV is "sandbox" or "production". Keys are per environment:
//   PLAID_CLIENT_ID, PLAID_SANDBOX_SECRET or PLAID_PRODUCTION_SECRET. Nothing is used until PLAID_ENV is set.

const crypto = require('crypto');
const L = require('./ledger');
const AU = require('./audit');
const bank = require('./bank');

const HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const now = () => new Date().toISOString();
const MATCH_WINDOW_DAYS = 5;
const TRANSFER_WINDOW_DAYS = 2;

// Plaid item errors → the status the screen shows and a plain message for the owner.
const ITEM_ERRORS = {
  ITEM_LOGIN_REQUIRED: { status: 'Needs reconnect', message: 'The bank asks you to sign in again. Reconnect this account.' },
  INVALID_CREDENTIALS: { status: 'Needs reconnect', message: 'The bank rejected the sign-in. Reconnect this account.' },
  INVALID_MFA: { status: 'Needs reconnect', message: 'The bank security check was not completed. Reconnect this account.' },
  ITEM_LOCKED: { status: 'Needs reconnect', message: 'The bank locked this sign-in. Unlock it at the bank, then reconnect.' },
  PENDING_EXPIRATION: { status: 'Needs reconnect', message: 'The bank authorization expires soon. Reconnect to keep importing.' },
  USER_PERMISSION_REVOKED: { status: 'Disconnected', message: 'The owner removed access at the bank. The connection is closed.' },
  INSTITUTION_DOWN: { status: 'Connected', message: 'The bank is not responding. Try again later.' },
  INSTITUTION_NOT_RESPONDING: { status: 'Connected', message: 'The bank is not responding. Try again later.' },
  PRODUCT_NOT_READY: { status: 'Connected', message: 'The bank is still loading transactions. Try again in a few minutes.' },
  RATE_LIMIT_EXCEEDED: { status: 'Connected', message: 'Too many bank requests at once. Try again in a minute.' },
};
const itemError = code => ITEM_ERRORS[code] || { status: 'Error', message: 'The bank connection reported an error. Ask for help with code ' + (code || 'unknown') + '.' };

// Category suggestions from the bank's description. Only suggestions: the owner picks the account.
const CATEGORY_RULES = [
  [/PAYROLL|GUSTO|ADP|PAYCHEX/i, '6100'],
  [/FUEL|GAS|SHELL|PETRO|EXXON|CHEVRON/i, '5400'],
  [/HOME DEPOT|LOWES|STAPLES|WALMART|COSTCO|SUPPLY|SUPPLIES|CLEANING/i, '5100'],
  [/RENT|LEASE|U-HAUL|UHAUL|EQUIPMENT/i, '5200'],
  [/SUBCONTRACT|SUB CONTRACT/i, '5300'],
  [/FEE|SERVICE CHARGE|INTEREST|INSURANCE|GEICO|STATE FARM|NSF/i, '6000'],
];

// ---------- schema ----------
function ensureSchema(db) {
  bank.ensureSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bank_connections(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL DEFAULT 'plaid', environment TEXT,
      institution_name TEXT, item_id TEXT UNIQUE, token_enc TEXT, status TEXT NOT NULL DEFAULT 'Connected', error_code TEXT, error_message TEXT,
      cursor TEXT, created_by TEXT, created_at TEXT NOT NULL, last_synced_at TEXT, disconnected_at TEXT, disconnected_by TEXT);
    CREATE TABLE IF NOT EXISTS bank_accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id INTEGER NOT NULL, provider_account_id TEXT UNIQUE NOT NULL,
      name TEXT, mask TEXT, type TEXT, subtype TEXT, balance_available REAL, balance_current REAL, balance_at TEXT,
      selected INTEGER NOT NULL DEFAULT 0, ledger_account TEXT NOT NULL DEFAULT '1000');
    CREATE TABLE IF NOT EXISTS bank_transactions(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, provider_txn_id TEXT UNIQUE NOT NULL,
      txn_date TEXT NOT NULL, description TEXT, amount REAL NOT NULL, pending INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'Staged',
      entry_id INTEGER, review_note TEXT, original_json TEXT, first_seen_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      approved_by TEXT, approved_at TEXT, ignored_reason TEXT);
    CREATE TABLE IF NOT EXISTS bank_transaction_splits(id INTEGER PRIMARY KEY AUTOINCREMENT, txn_id INTEGER NOT NULL, amount REAL NOT NULL, account TEXT NOT NULL, note TEXT);
    CREATE TABLE IF NOT EXISTS bank_sync_log(id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id INTEGER, at TEXT NOT NULL, source TEXT NOT NULL,
      ok INTEGER NOT NULL, added INTEGER DEFAULT 0, modified INTEGER DEFAULT 0, removed INTEGER DEFAULT 0, message TEXT);
    CREATE TABLE IF NOT EXISTS bank_webhook_events(id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT UNIQUE NOT NULL, received_at TEXT NOT NULL,
      webhook_type TEXT, webhook_code TEXT, item_id TEXT, outcome TEXT);
  `);
}

// ---------- token encryption (fails closed without a key) ----------
function tokenKey() {
  const s = process.env.BANK_TOKEN_KEY;
  if (!s) throw new Error('Bank connections are not set up: BANK_TOKEN_KEY is missing.');
  return crypto.createHash('sha256').update(String(s)).digest();
}
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const d = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function open(s) {
  const b = Buffer.from(String(s), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// ---------- Plaid REST client (no SDK; endpoints from Plaid's API reference) ----------
function plaidClient(env = process.env, fetchFn = (...a) => fetch(...a)) {
  const environment = String(env.PLAID_ENV || '').toLowerCase();
  const host = HOSTS[environment];
  const clientId = env.PLAID_CLIENT_ID;
  const secret = env[`PLAID_${environment.toUpperCase()}_SECRET`];
  const configured = !!(host && clientId && secret);
  async function call(path, body) {
    if (!configured) { const e = new Error('Bank connections are not set up yet. Plaid keys for this environment are needed.'); e.code = 'NOT_CONFIGURED'; throw e; }
    const r = await fetchFn(host + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: clientId, secret, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error_message || 'The bank service returned an error.'); e.code = j.error_code || ('HTTP_' + r.status); throw e; }
    return j;
  }
  return {
    environment, configured, call,
    linkTokenCreate: b => call('/link/token/create', b),
    exchangePublicToken: public_token => call('/item/public_token/exchange', { public_token }),
    accountsGet: access_token => call('/accounts/get', { access_token }),
    transactionsSync: (access_token, cursor) => call('/transactions/sync', { access_token, cursor: cursor || undefined, count: 100 }),
    transactionsRefresh: access_token => call('/transactions/refresh', { access_token }),
    itemRemove: access_token => call('/item/remove', { access_token }),
    webhookKey: key_id => call('/webhook_verification_key/get', { key_id }),
  };
}

// Plaid-Verification is an ES256 JWT. Check the signature, its age and the body hash before trusting a webhook.
async function verifyWebhook(rawBody, token, getKey) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || !rawBody) throw new Error('Webhook signature missing.');
  const b64 = s => Buffer.from(s, 'base64url');
  const header = JSON.parse(b64(parts[0]).toString('utf8'));
  if (header.alg !== 'ES256' || !header.kid) throw new Error('Webhook signature algorithm not accepted.');
  const jwk = await getKey(header.kid);
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key, dsaEncoding: 'ieee-p1363' }, b64(parts[2]));
  if (!ok) throw new Error('Webhook signature is not valid.');
  const claims = JSON.parse(b64(parts[1]).toString('utf8'));
  if (Math.abs(Date.now() / 1000 - Number(claims.iat)) > 300) throw new Error('Webhook is too old.');
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const a = Buffer.from(String(claims.request_body_sha256 || '')), b = Buffer.from(bodyHash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Webhook body does not match its signature.');
  return claims;
}

// ---------- service ----------
function createService(db, { provider, actor = null, webhookKeys = null } = {}) {
  ensureSchema(db);
  const busy = new Set();
  const keyCache = new Map();
  const getKey = webhookKeys || (async kid => {
    if (keyCache.has(kid)) return keyCache.get(kid);
    const r = await provider.webhookKey(kid);
    keyCache.set(kid, r.key);
    return r.key;
  });
  const logSync = (connectionId, source, ok, counts, message) => db.prepare('INSERT INTO bank_sync_log(connection_id,at,source,ok,added,modified,removed,message) VALUES(?,?,?,?,?,?,?,?)')
    .run(connectionId, now(), source, ok ? 1 : 0, counts.added || 0, counts.modified || 0, counts.removed || 0, message || null);
  const connRow = id => db.prepare('SELECT * FROM bank_connections WHERE id=?').get(Number(id));

  function setItemError(conn, err) {
    const info = itemError(err && err.code);
    db.prepare('UPDATE bank_connections SET status=?, error_code=?, error_message=? WHERE id=?').run(info.status, (err && err.code) || null, info.message, conn.id);
    if (info.status === 'Disconnected') db.prepare('UPDATE bank_connections SET token_enc=NULL, disconnected_at=? WHERE id=?').run(now(), conn.id);
    return info;
  }

  async function refreshAccounts(conn, access) {
    const r = await provider.accountsGet(access);
    for (const a of r.accounts || []) {
      const b = a.balances || {};
      db.prepare(`INSERT INTO bank_accounts(connection_id,provider_account_id,name,mask,type,subtype,balance_available,balance_current,balance_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_account_id) DO UPDATE SET name=excluded.name, mask=excluded.mask, type=excluded.type,
        subtype=excluded.subtype, balance_available=excluded.balance_available, balance_current=excluded.balance_current, balance_at=excluded.balance_at`)
        .run(conn.id, a.account_id, a.name || 'Account', a.mask || null, a.type || null, a.subtype || null,
          b.available == null ? null : r2(b.available), b.current == null ? null : r2(b.current), now());
    }
  }

  // Imports one sync page. Runs inside one transaction so a page is either fully applied or not at all.
  function applyPage(conn, page) {
    const acctIds = new Map(db.prepare('SELECT id, provider_account_id, selected FROM bank_accounts WHERE connection_id=?').all(conn.id).map(a => [a.provider_account_id, a]));
    const counts = { added: 0, modified: 0, removed: 0 };
    for (const t of page.added || []) {
      const acc = acctIds.get(t.account_id);
      if (!acc || !acc.selected) continue;
      const amount = r2(-Number(t.amount));
      const existing = db.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(t.transaction_id);
      if (existing) continue; // already imported: a repeat delivery changes nothing
      // A posted transaction that replaces a pending one takes over the pending row, so it is never imported twice.
      const pendingRow = t.pending_transaction_id ? db.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(t.pending_transaction_id) : null;
      if (pendingRow) {
        const changed = Math.abs(pendingRow.amount - amount) > 0.005 || pendingRow.txn_date !== t.date;
        const note = changed && pendingRow.state !== 'Staged' ? 'The bank posted this with a different amount or date than the pending item. Review it.' : pendingRow.review_note;
        db.prepare('UPDATE bank_transactions SET provider_txn_id=?, txn_date=?, amount=?, pending=0, description=?, original_json=?, review_note=?, updated_at=? WHERE id=?')
          .run(t.transaction_id, t.date, amount, t.name || t.merchant_name || '', JSON.stringify(t), note || null, now(), pendingRow.id);
        counts.modified++;
        continue;
      }
      db.prepare('INSERT INTO bank_transactions(account_id,provider_txn_id,txn_date,description,amount,pending,original_json,first_seen_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(acc.id, t.transaction_id, t.date, t.name || t.merchant_name || '', amount, t.pending ? 1 : 0, JSON.stringify(t), now(), now());
      counts.added++;
    }
    for (const t of page.modified || []) {
      const row = db.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(t.transaction_id);
      if (!row) continue;
      const amount = r2(-Number(t.amount));
      const differs = Math.abs(row.amount - amount) > 0.005 || row.txn_date !== t.date;
      const note = differs && row.state !== 'Staged' ? 'The bank changed this transaction after it was approved. Review it.' : row.review_note;
      db.prepare('UPDATE bank_transactions SET txn_date=?, amount=?, pending=?, description=?, original_json=?, review_note=?, updated_at=? WHERE id=?')
        .run(t.date, amount, t.pending ? 1 : 0, t.name || t.merchant_name || row.description, JSON.stringify(t), note || null, now(), row.id);
      counts.modified++;
    }
    for (const r of page.removed || []) {
      const row = db.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(r.transaction_id);
      if (!row) continue;
      if (row.state === 'Staged') db.prepare("UPDATE bank_transactions SET state='Removed', updated_at=? WHERE id=?").run(now(), row.id);
      else db.prepare('UPDATE bank_transactions SET review_note=?, updated_at=? WHERE id=?').run('The bank removed this transaction after it was approved. Review it.', now(), row.id);
      counts.removed++;
    }
    return counts;
  }

  // Full sync for one connection: account balances, then Transactions Sync pages until the bank says there is no more.
  async function sync(connectionId, source = 'manual') {
    const id = Number(connectionId);
    if (busy.has(id)) return { busy: true };
    busy.add(id);
    try {
      const conn = connRow(id);
      if (!conn) throw new Error('Connection not found.');
      if (conn.status === 'Disconnected' || !conn.token_enc) throw new Error('This connection is disconnected. Connect the bank again.');
      const access = open(conn.token_enc);
      const totals = { added: 0, modified: 0, removed: 0 };
      try {
        await refreshAccounts(conn, access);
        let cursor = conn.cursor || null, hasMore = true, pages = 0;
        while (hasMore && pages < 500) {
          const page = await provider.transactionsSync(access, cursor);
          db.transaction(() => {
            const c = applyPage(conn, page);
            totals.added += c.added; totals.modified += c.modified; totals.removed += c.removed;
            db.prepare('UPDATE bank_connections SET cursor=? WHERE id=?').run(page.next_cursor, id);
          })();
          cursor = page.next_cursor; hasMore = !!page.has_more; pages++;
        }
        db.prepare("UPDATE bank_connections SET status='Connected', error_code=NULL, error_message=NULL, last_synced_at=? WHERE id=?").run(now(), id);
        logSync(id, source, true, totals, 'Synced');
        return { ok: true, ...totals };
      } catch (e) {
        const info = setItemError(conn, e);
        logSync(id, source, false, totals, info.message);
        throw Object.assign(new Error(info.message), { code: e.code });
      }
    } finally { busy.delete(id); }
  }

  // Saves the connection after Plaid Link returns a public token. Only the access token is kept, encrypted.
  async function exchange({ public_token, institution_name, by }) {
    if (!public_token) throw new Error('Plaid did not return a connection. Try again.');
    const r = await provider.exchangePublicToken(public_token);
    const itemId = r.item_id;
    const existing = db.prepare('SELECT id FROM bank_connections WHERE item_id=?').get(itemId);
    let id;
    if (existing) {
      db.prepare("UPDATE bank_connections SET token_enc=?, status='Connected', error_code=NULL, error_message=NULL WHERE id=?").run(seal(r.access_token), existing.id);
      id = existing.id;
    } else {
      id = db.prepare("INSERT INTO bank_connections(provider,environment,institution_name,item_id,token_enc,status,created_by,created_at) VALUES('plaid',?,?,?,?,'Connected',?,?)")
        .run(provider.environment || null, String(institution_name || 'Bank').slice(0, 120), itemId, seal(r.access_token), by || actor, now()).lastInsertRowid;
    }
    await refreshAccounts(connRow(id), r.access_token);
    AU.record(db, { actor: by || actor, action: 'connected bank', entity: 'bank_connection', entityId: Number(id), detail: String(institution_name || 'Bank').slice(0, 120) });
    return { connection_id: Number(id), accounts: accountsFor(id) };
  }

  function accountsFor(connectionId) {
    return db.prepare('SELECT id, name, mask, type, subtype, balance_available, balance_current, balance_at, selected, ledger_account FROM bank_accounts WHERE connection_id=? ORDER BY id').all(Number(connectionId));
  }

  // Choosing accounts. The cursor is cleared so history for a newly selected account is fetched; duplicates are refused.
  function selectAccounts({ connectionId, accountIds, by }) {
    const id = Number(connectionId), ids = (accountIds || []).map(Number);
    const conn = connRow(id); if (!conn) throw new Error('Connection not found.');
    db.transaction(() => {
      db.prepare('UPDATE bank_accounts SET selected=0 WHERE connection_id=?').run(id);
      for (const aid of ids) db.prepare('UPDATE bank_accounts SET selected=1 WHERE connection_id=? AND id=?').run(id, aid);
      db.prepare('UPDATE bank_connections SET cursor=NULL WHERE id=?').run(id);
    })();
    AU.record(db, { actor: by || actor, action: 'selected bank accounts', entity: 'bank_connection', entityId: id, detail: ids.length + ' account(s)' });
    return { accounts: accountsFor(id) };
  }

  async function reconnectToken(connectionId) {
    const conn = connRow(connectionId); if (!conn || !conn.token_enc) throw new Error('Connection not found or disconnected.');
    return provider.linkTokenCreate({ user: { client_user_id: 'bright-clean-owner' }, client_name: 'Bright Clean', country_codes: ['US'], language: 'en', products: ['transactions'], access_token: open(conn.token_enc) });
  }

  async function disconnect({ connectionId, by }) {
    const conn = connRow(connectionId); if (!conn) throw new Error('Connection not found.');
    if (conn.token_enc) { try { await provider.itemRemove(open(conn.token_enc)); } catch (e) { /* the bank may already have closed it; we still close ours */ } }
    db.transaction(() => {
      db.prepare("UPDATE bank_connections SET status='Disconnected', token_enc=NULL, disconnected_at=?, disconnected_by=? WHERE id=?").run(now(), by || actor, conn.id);
      db.prepare('UPDATE bank_accounts SET selected=0 WHERE connection_id=?').run(conn.id);
    })();
    AU.record(db, { actor: by || actor, action: 'disconnected bank', entity: 'bank_connection', entityId: conn.id, detail: conn.institution_name || '' });
    return { ok: true };
  }

  // Ledger matching -------------------------------------------------------------
  const takenEntryIds = () => new Set([
    ...db.prepare("SELECT entry_id FROM bank_transactions WHERE entry_id IS NOT NULL AND state IN ('Posted','Linked')").all().map(x => x.entry_id),
    ...db.prepare("SELECT entry_id FROM bank_statement_lines WHERE status='Matched' AND entry_id IS NOT NULL").all().map(x => x.entry_id),
  ]);
  const daysApart = (a, b) => Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 864e5;

  function suggestionsFor(t) {
    const out = { category: null, link_candidates: [], transfer_to: null, reason: null };
    const rule = CATEGORY_RULES.find(([re]) => re.test(t.description || ''));
    out.category = rule ? rule[1] : (t.amount > 0 ? '4000' : '6000');
    out.reason = rule ? 'Matched the description' : (t.amount > 0 ? 'Money in: revenue' : 'Money out: operating expense');
    const taken = takenEntryIds();
    out.link_candidates = bank.cashEntries(db)
      .filter(c => !taken.has(c.id) && Math.abs(c.amount - t.amount) < 0.005 && daysApart(c.entry_date, t.txn_date) <= MATCH_WINDOW_DAYS)
      .map(c => ({ entry_id: c.id, entry_date: c.entry_date, memo: c.memo, amount: c.amount }));
    const other = db.prepare(`SELECT t.id, t.txn_date, t.amount, a.name FROM bank_transactions t JOIN bank_accounts a ON a.id=t.account_id
      WHERE t.id<>? AND t.account_id<>? AND t.state='Staged' AND a.selected=1 AND ABS(t.amount + ?) < 0.005`).all(t.id, t.account_id, t.amount)
      .find(o => daysApart(o.txn_date, t.txn_date) <= TRANSFER_WINDOW_DAYS);
    if (other) out.transfer_to = { transaction_id: other.id, account: other.name, date: other.txn_date };
    return out;
  }

  function staging({ state = 'Staged' } = {}) {
    const rows = db.prepare(`SELECT t.*, a.name account_name, a.mask account_mask, a.ledger_account, c.institution_name
      FROM bank_transactions t JOIN bank_accounts a ON a.id=t.account_id JOIN bank_connections c ON c.id=a.connection_id
      WHERE a.selected=1 AND (? = 'All' OR t.state = ? OR (? = 'Pending' AND t.pending=1))
      ORDER BY t.txn_date DESC, t.id DESC LIMIT 500`).all(state, state, state);
    const counts = Object.fromEntries(db.prepare("SELECT state, COUNT(*) n FROM bank_transactions t JOIN bank_accounts a ON a.id=t.account_id WHERE a.selected=1 GROUP BY state").all().map(r => [r.state, r.n]));
    counts.Pending = db.prepare('SELECT COUNT(*) n FROM bank_transactions t JOIN bank_accounts a ON a.id=t.account_id WHERE a.selected=1 AND t.pending=1').get().n;
    return { state, counts, transactions: rows.map(t => ({ ...t, splits: db.prepare('SELECT amount, account, note FROM bank_transaction_splits WHERE txn_id=?').all(t.id), suggestion: suggestionsFor(t) })) };
  }

  function connections() {
    return db.prepare('SELECT id, institution_name, status, error_message, environment, created_at, last_synced_at, disconnected_at FROM bank_connections ORDER BY id').all().map(c => ({
      ...c,
      accounts: accountsFor(c.id),
      history: db.prepare('SELECT at, source, ok, added, modified, removed, message FROM bank_sync_log WHERE connection_id=? ORDER BY id DESC LIMIT 20').all(c.id),
    }));
  }

  // Posting. Approval is an owner or manager action; the route enforces the role.
  function approve({ txnId, splits, account, entryId, by }) {
    const t = db.prepare('SELECT t.*, a.ledger_account, a.selected FROM bank_transactions t JOIN bank_accounts a ON a.id=t.account_id WHERE t.id=?').get(Number(txnId));
    if (!t) throw new Error('Transaction not found.');
    if (t.state !== 'Staged') throw new Error('This transaction is already ' + t.state.toLowerCase() + '.');
    if (t.pending) throw new Error('Wait until the bank posts this transaction, then approve it.');
    if (t.review_note) throw new Error('Review the note on this transaction first: ' + t.review_note);
    const cash = t.ledger_account || '1000';
    const absAmt = Math.abs(t.amount);
    const money = db.transaction(() => {
      if (entryId) {
        // Link: the bank line is the same money as an entry already on the ledger.
        const c = bank.cashEntries(db).find(x => x.id === Number(entryId));
        if (!c) throw new Error('That ledger entry does not move cash.');
        if (Math.abs(c.amount - t.amount) > 0.005) throw new Error(`The amounts differ: the bank shows ${t.amount.toFixed(2)} and the ledger entry ${c.amount.toFixed(2)}.`);
        if (takenEntryIds().has(c.id)) throw new Error('That ledger entry is already matched to another transaction.');
        db.prepare("UPDATE bank_transactions SET state='Linked', entry_id=?, approved_by=?, approved_at=?, updated_at=? WHERE id=?").run(c.id, by || actor, now(), now(), t.id);
        AU.record(db, { actor: by || actor, action: 'linked bank transaction', entity: 'bank_transaction', entityId: t.id, detail: 'to ledger entry ' + c.id });
        return { linked: c.id };
      }
      const parts = Array.isArray(splits) && splits.length ? splits.map(s => ({ amount: r2(s.amount), account: String(s.account || '') })) : [{ amount: absAmt, account: String(account || '') }];
      if (parts.some(p => !(p.amount > 0) || !p.account)) throw new Error('Each split needs an amount and an account.');
      const total = r2(parts.reduce((s, p) => s + p.amount, 0));
      if (Math.abs(total - absAmt) > 0.005) throw new Error(`The splits add to ${total.toFixed(2)} but the transaction is ${absAmt.toFixed(2)}. They must match exactly.`);
      if (parts.some(p => p.account === cash)) throw new Error('A split cannot use the cash account itself.');
      // Money in: debit the cash account, credit each split's account. Money out: the reverse.
      // Lines to the same account are added together so the entry stays readable and balanced.
      const moneyIn = t.amount > 0;
      const lines = [];
      if (moneyIn) {
        lines.push({ account: cash, debit: absAmt });
        for (const p of parts) lines.push({ account: p.account, credit: p.amount });
      } else {
        for (const p of parts) lines.push({ account: p.account, debit: p.amount });
        lines.push({ account: cash, credit: absAmt });
      }
      const entryId2 = L.postEntry(db, { date: t.txn_date, memo: 'Bank: ' + (t.description || 'transaction').slice(0, 160), source: 'bank', sourceRef: 'bank_txn:' + t.id, lines, by: by || actor || 'system' });
      db.prepare('DELETE FROM bank_transaction_splits WHERE txn_id=?').run(t.id);
      for (const p of parts) db.prepare('INSERT INTO bank_transaction_splits(txn_id,amount,account) VALUES(?,?,?)').run(t.id, p.amount, p.account);
      db.prepare("UPDATE bank_transactions SET state='Posted', entry_id=?, approved_by=?, approved_at=?, updated_at=? WHERE id=?").run(entryId2, by || actor, now(), now(), t.id);
      AU.record(db, { actor: by || actor, action: 'posted bank transaction', entity: 'bank_transaction', entityId: t.id, detail: parts.map(p => p.account + ' ' + p.amount.toFixed(2)).join(', ') });
      return { posted: entryId2 };
    });
    return money();
  }

  // Undo an approval: the posted entry is reversed (a new entry; the original stays) and the line goes back to Staged.
  function unapprove({ txnId, reason, by }) {
    const t = db.prepare('SELECT * FROM bank_transactions WHERE id=?').get(Number(txnId));
    if (!t) throw new Error('Transaction not found.');
    if (!String(reason || '').trim()) throw new Error('Enter a reason to undo an approval.');
    if (t.state === 'Linked') {
      db.prepare("UPDATE bank_transactions SET state='Staged', entry_id=NULL, approved_by=NULL, approved_at=NULL, updated_at=? WHERE id=?").run(now(), t.id);
    } else if (t.state === 'Posted') {
      L.reverseEntry(db, t.entry_id, { reason: 'Bank approval undone: ' + String(reason).slice(0, 200), by: by || actor || 'system' });
      db.prepare("UPDATE bank_transactions SET state='Staged', entry_id=NULL, approved_by=NULL, approved_at=NULL, updated_at=? WHERE id=?").run(now(), t.id);
      db.prepare('DELETE FROM bank_transaction_splits WHERE txn_id=?').run(t.id);
    } else throw new Error('Only an approved transaction can be undone.');
    AU.record(db, { actor: by || actor, action: 'undid bank approval', entity: 'bank_transaction', entityId: t.id, detail: String(reason).slice(0, 200) });
    return { ok: true };
  }

  function ignore({ txnId, reason, by }) {
    const t = db.prepare('SELECT * FROM bank_transactions WHERE id=?').get(Number(txnId));
    if (!t) throw new Error('Transaction not found.');
    if (t.state !== 'Staged') throw new Error('Only a transaction that is not yet approved can be ignored.');
    if (!String(reason || '').trim()) throw new Error('Enter a reason (for example: transfer between own accounts).');
    db.prepare("UPDATE bank_transactions SET state='Ignored', ignored_reason=?, approved_by=?, approved_at=?, updated_at=? WHERE id=?").run(String(reason).slice(0, 200), by || actor, now(), now(), t.id);
    AU.record(db, { actor: by || actor, action: 'ignored bank transaction', entity: 'bank_transaction', entityId: t.id, detail: String(reason).slice(0, 200) });
    return { ok: true };
  }

  // Webhooks: returns 'processed', 'duplicate' or 'ignored'. Throws when processing failed (so Plaid retries).
  async function webhook({ rawBody, verificationToken }) {
    const claims = await verifyWebhook(rawBody, verificationToken, getKey);
    const body = JSON.parse(String(rawBody));
    const dedupe = crypto.createHash('sha256').update(rawBody).digest('hex');
    if (db.prepare('SELECT id FROM bank_webhook_events WHERE dedupe_key=?').get(dedupe)) return 'duplicate';
    db.prepare('INSERT INTO bank_webhook_events(dedupe_key,received_at,webhook_type,webhook_code,item_id,outcome) VALUES(?,?,?,?,?,?)')
      .run(dedupe, now(), body.webhook_type || null, body.webhook_code || null, body.item_id || null, 'processing');
    let outcome = 'ignored';
    const conn = body.item_id ? db.prepare('SELECT * FROM bank_connections WHERE item_id=?').get(body.item_id) : null;
    try {
      if (conn) {
        if (body.webhook_type === 'TRANSACTIONS' && ['SYNC_UPDATES_AVAILABLE', 'DEFAULT_UPDATE', 'HISTORICAL_UPDATE', 'TRANSACTIONS_REMOVED'].includes(body.webhook_code)) {
          await sync(conn.id, 'webhook'); outcome = 'processed';
        } else if (body.webhook_type === 'ITEM' && body.webhook_code === 'ERROR') {
          setItemError(conn, { code: body.error && body.error.error_code }); outcome = 'processed';
        } else if (body.webhook_type === 'ITEM' && body.webhook_code === 'PENDING_EXPIRATION') {
          setItemError(conn, { code: 'PENDING_EXPIRATION' }); outcome = 'processed';
        } else if (body.webhook_type === 'ITEM' && body.webhook_code === 'USER_PERMISSION_REVOKED') {
          setItemError(conn, { code: 'USER_PERMISSION_REVOKED' }); outcome = 'processed';
        }
      }
      db.prepare('UPDATE bank_webhook_events SET outcome=? WHERE dedupe_key=?').run(outcome, dedupe);
      AU.record(db, { actor: 'bank webhook', action: 'bank webhook ' + (body.webhook_type || '') + ' ' + (body.webhook_code || ''), entity: 'bank_connection', entityId: conn ? conn.id : null, detail: outcome + ' (' + (claims.iat || '') + ')' });
      return outcome;
    } catch (e) {
      db.prepare('DELETE FROM bank_webhook_events WHERE dedupe_key=?').run(dedupe);
      throw e;
    }
  }

  return { sync, exchange, selectAccounts, reconnectToken, disconnect, approve, unapprove, ignore, staging, connections, webhook, suggestionsFor, accountsFor };
}

// Routes. The webhook is public (Plaid calls it) and verified; everything else is owner/manager only (ROLE_RULES).
function mount(app, { db, auth, provider, logAction }) {
  ensureSchema(db);
  const p = provider || plaidClient();
  const svc = createService(db, { provider: p });
  const run = (res, fn) => Promise.resolve().then(fn).then(v => res.json(v), e => res.status(e.code === 'NOT_CONFIGURED' ? 503 : 400).json({ error: e.message }));
  const who = req => (req.user && req.user.email) || null;
  const base = '/api/admin/bank';
  app.get(base + '/connections', auth, (req, res) => run(res, () => ({ configured: p.configured, environment: p.environment || null, connections: svc.connections(), refresh_enabled: process.env.PLAID_REFRESH_ENABLED === '1' })));
  app.post(base + '/connections/link-token', auth, (req, res) => run(res, async () => {
    if (!p.configured) { const e = new Error('Bank connections are not set up yet. Plaid keys for this environment are needed.'); e.code = 'NOT_CONFIGURED'; throw e; }
    const r = await p.linkTokenCreate({ user: { client_user_id: 'bright-clean-owner' }, client_name: 'Bright Clean', country_codes: ['US'], language: 'en', products: ['transactions'], webhook: process.env.PLAID_WEBHOOK_URL || undefined });
    return { link_token: r.link_token, expiration: r.expiration };
  }));
  app.post(base + '/connections/exchange', auth, (req, res) => run(res, () => svc.exchange({ public_token: (req.body || {}).public_token, institution_name: (req.body || {}).institution_name, by: who(req) })));
  app.post(base + '/connections/:id/accounts', auth, (req, res) => run(res, () => svc.selectAccounts({ connectionId: req.params.id, accountIds: (req.body || {}).account_ids, by: who(req) })));
  app.post(base + '/connections/:id/sync', auth, (req, res) => run(res, () => svc.sync(req.params.id, 'manual')));
  app.post(base + '/connections/:id/refresh', auth, (req, res) => run(res, async () => {
    if (process.env.PLAID_REFRESH_ENABLED !== '1') throw new Error('Manual refresh is not enabled for this account. Use Sync now.');
    const conn = db.prepare('SELECT token_enc FROM bank_connections WHERE id=?').get(Number(req.params.id));
    if (!conn || !conn.token_enc) throw new Error('This connection is disconnected.');
    await p.transactionsRefresh(open(conn.token_enc));
    return svc.sync(req.params.id, 'refresh');
  }));
  app.post(base + '/connections/:id/reconnect-token', auth, (req, res) => run(res, async () => { const r = await svc.reconnectToken(req.params.id); return { link_token: r.link_token, expiration: r.expiration }; }));
  app.post(base + '/connections/:id/disconnect', auth, (req, res) => run(res, () => svc.disconnect({ connectionId: req.params.id, by: who(req) })));
  app.get(base + '/staging', auth, (req, res) => run(res, () => svc.staging({ state: String(req.query.state || 'Staged') })));
  app.post(base + '/staging/:id/approve', auth, (req, res) => run(res, () => svc.approve({ txnId: req.params.id, ...(req.body || {}), by: who(req) })));
  app.post(base + '/staging/:id/unapprove', auth, (req, res) => run(res, () => svc.unapprove({ txnId: req.params.id, reason: (req.body || {}).reason, by: who(req) })));
  app.post(base + '/staging/:id/ignore', auth, (req, res) => run(res, () => svc.ignore({ txnId: req.params.id, reason: (req.body || {}).reason, by: who(req) })));
  // Public, verified webhook. Returns 500 on a processing failure so Plaid retries the same event.
  app.post('/api/webhooks/plaid', (req, res) => {
    svc.webhook({ rawBody: req.rawBody, verificationToken: req.headers['plaid-verification'] })
      .then(outcome => res.json({ ok: true, outcome }), e => { console.error('plaid webhook:', e && e.message); res.status(/signature|too old|does not match|not accepted/.test(e && e.message) ? 401 : 500).json({ error: 'Not accepted.' }); });
  });
  if (logAction) logAction('bank connections mounted', 'system');
  return svc;
}

module.exports = { ensureSchema, createService, plaidClient, verifyWebhook, seal, open, itemError, CATEGORY_RULES, mount };

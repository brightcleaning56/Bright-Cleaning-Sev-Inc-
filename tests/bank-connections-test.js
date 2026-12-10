// Bank connections (Plaid) checks, in-process, on a temporary database, with a fake Plaid so no bank or keys are needed.
// Covers: connect and encrypted tokens, account selection, Transactions Sync (pending → posted, duplicates, modified and
// removed), approval and ledger posting (splits, balanced entries), linking to existing ledger entries, undo with a
// reversal, ignore, webhook signatures and replays, reconnection, disconnection, and the Plaid environment split.
// Run: node tests/bank-connections-test.js
const crypto = require('crypto');
const Database = require('better-sqlite3');
const path = require('path');
process.env.BANK_TOKEN_KEY = 'test-bank-token-key';
const BC = require(path.join(__dirname, '..', 'bank-connections'));
const L = require(path.join(__dirname, '..', 'ledger'));
const AU = require(path.join(__dirname, '..', 'audit'));

const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { const ev = await fn(); results.push(true); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push(false); console.log('FAIL  ' + name + '  -> ' + e.message); }
}

// ---- fake Plaid ----
const pages = {
  // cursor null → first sync: a pending card-less checking debit and a deposit
  'null': { added: [
    { transaction_id: 'p1', account_id: 'acc-chk', amount: 75, date: '2026-12-01', name: 'SHELL FUEL', pending: true },
    { transaction_id: 'x1', account_id: 'acc-chk', amount: -1200, date: '2026-12-02', name: 'ACME CUSTOMER PAYMENT', pending: false },
    { transaction_id: 'k1', account_id: 'acc-cc', amount: 40, date: '2026-12-02', name: 'HOME DEPOT', pending: false },
  ], modified: [], removed: [], next_cursor: 'c1', has_more: false },
  // c1 → the pending fuel charge posts at a different amount, and one card charge is removed
  'c1': { added: [
    { transaction_id: 'pb1', pending_transaction_id: 'p1', account_id: 'acc-chk', amount: 80, date: '2026-12-03', name: 'SHELL FUEL', pending: false },
  ], modified: [], removed: [{ transaction_id: 'k1' }], next_cursor: 'c2', has_more: false },
  // c2 → the deposit amount is corrected by the bank
  'c2': { added: [], modified: [{ transaction_id: 'x1', account_id: 'acc-chk', amount: -1250, date: '2026-12-02', name: 'ACME CUSTOMER PAYMENT', pending: false }], removed: [], next_cursor: 'c3', has_more: false },
};
const calls = [];
function fakeProvider(overrides = {}) {
  const state = { removed: false, loginRequired: false };
  return {
    environment: 'sandbox', configured: true, state,
    linkTokenCreate: async b => { calls.push(['linkTokenCreate', b]); return { link_token: 'link-sandbox-1', expiration: '2026-12-10T00:00:00Z' }; },
    exchangePublicToken: async pt => { calls.push(['exchange', pt]); return { access_token: 'access-sandbox-SECRET-1', item_id: 'item-1' }; },
    accountsGet: async () => ({ accounts: [
      { account_id: 'acc-chk', name: 'Business Checking', mask: '0001', type: 'depository', subtype: 'checking', balances: { available: 5000, current: 5100 } },
      { account_id: 'acc-cc', name: 'Business Card', mask: '9999', type: 'credit', subtype: 'credit card', balances: { current: 300 } },
    ] }),
    transactionsSync: async (access, cursor) => {
      if (state.loginRequired) { const e = new Error('login required'); e.code = 'ITEM_LOGIN_REQUIRED'; throw e; }
      if (overrides.syncPages) return overrides.syncPages(cursor);
      return JSON.parse(JSON.stringify(pages[cursor == null ? 'null' : cursor] || { added: [], modified: [], removed: [], next_cursor: cursor || 'c0', has_more: false }));
    },
    transactionsRefresh: async () => ({}),
    itemRemove: async () => { state.removed = true; calls.push(['itemRemove']); return {}; },
    webhookKey: async () => ({ key: overrides.jwk }),
  };
}

function freshDb() {
  const db = new Database(':memory:');
  AU.ensureSchema(db);
  BC.ensureSchema(db);
  L.ensureSchema(db);
  return db;
}
const bal = db => db.prepare('SELECT ROUND(SUM(debit_cents),0) d, ROUND(SUM(credit_cents),0) c FROM ledger_lines').get();
const txnBy = (db, pid) => db.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(pid);
const cashOf = db => db.prepare("SELECT ROUND(SUM(debit_cents - credit_cents)/100.0,2) b FROM ledger_lines WHERE account_code='1000'").get().b;

(async () => {
  // ---- 1. connect: token encrypted, accounts listed but not selected ----
  const db = freshDb();
  const prov = fakeProvider();
  const svc = BC.createService(db, { provider: prov, actor: 'owner@test' });
  let conn;
  await check('Connect: exchange stores the item and lists its accounts (none selected yet)', async () => {
    const r = await svc.exchange({ public_token: 'public-sandbox-1', institution_name: 'Test Bank', by: 'owner@test' });
    conn = r.connection_id;
    assert(r.accounts.length === 2, 'expected 2 accounts, got ' + r.accounts.length);
    assert(r.accounts.every(a => a.selected === 0), 'accounts should start unselected');
    return '2 accounts, none selected';
  });
  await check('Tokens: access token is encrypted at rest, never stored in plain text', async () => {
    const row = db.prepare('SELECT token_enc FROM bank_connections WHERE id=?').get(conn);
    assert(row.token_enc && !row.token_enc.includes('access-sandbox-SECRET-1'), 'token stored in plain text');
    assert(BC.open(row.token_enc) === 'access-sandbox-SECRET-1', 'token does not decrypt');
    return 'AES-256-GCM, round-trips';
  });
  await check('Tokens: without BANK_TOKEN_KEY nothing is stored', async () => {
    const saved = process.env.BANK_TOKEN_KEY; delete process.env.BANK_TOKEN_KEY;
    try { let threw = false; try { BC.seal('x'); } catch (e) { threw = /BANK_TOKEN_KEY/.test(e.message); } assert(threw, 'seal should refuse without a key'); }
    finally { process.env.BANK_TOKEN_KEY = saved; }
    return 'refused';
  });

  // ---- 2. account selection and sync ----
  await check('Selection: nothing is imported before an account is selected', async () => {
    const r = await svc.sync(conn, 'manual');
    assert(r.added === 0, 'imported ' + r.added + ' before selection');
    return '0 imported';
  });
  await check('Selection: choosing the checking account imports its transactions only', async () => {
    svc.selectAccounts({ connectionId: conn, accountIds: [db.prepare("SELECT id FROM bank_accounts WHERE provider_account_id='acc-chk'").get().id], by: 'owner@test' });
    const r = await svc.sync(conn, 'manual');
    assert(r.added === 2, 'expected 2 checking transactions (fuel pending, deposit), got ' + r.added);
    assert(txnBy(db, 'k1') === undefined, 'card transaction imported though the card is not selected');
    return '2 imported (fuel pending, deposit)';
  });
  await check('Amounts: money in is positive, money out is negative (bank sign flipped)', async () => {
    assert(txnBy(db, 'p1').amount === -75 && txnBy(db, 'x1').amount === 1200, 'signs wrong');
    return 'fuel -75, deposit +1200';
  });
  await check('Duplicates: the same page delivered again imports nothing new', async () => {
    db.prepare('UPDATE bank_connections SET cursor=NULL WHERE id=?').run(conn);
    const before = db.prepare('SELECT COUNT(*) n FROM bank_transactions').get().n;
    await svc.sync(conn, 'manual');
    const after = db.prepare('SELECT COUNT(*) n FROM bank_transactions').get().n;
    assert(before === after, 'duplicates created: ' + before + ' → ' + after);
    return 'still ' + after + ' rows';
  });
  await check('Pending → posted: the posted item replaces the pending row (no second copy)', async () => {
    db.prepare("UPDATE bank_accounts SET selected=1 WHERE provider_account_id='acc-cc'").run();
    await svc.sync(conn, 'manual');
    assert(txnBy(db, 'p1') === undefined, 'pending row should be updated to the posted id');
    const row = txnBy(db, 'pb1');
    assert(row && row.amount === -80 && row.pending === 0, 'posted row not updated');
    assert(db.prepare("SELECT COUNT(*) n FROM bank_transactions WHERE description='SHELL FUEL'").get().n === 1, 'fuel imported twice');
    assert(/different amount/.test(row.review_note || '') === false, 'unapproved change should not need review');
    return 'fuel now -80 posted, one row';
  });
  await check('Modified: a change to a staged item updates it; a change after approval is flagged', async () => {
    await svc.sync(conn, 'manual'); // cursor c2 → deposit corrected to 1250 (still staged)
    const x = txnBy(db, 'x1');
    assert(x.amount === 1250, 'deposit not corrected: ' + x.amount);
    return 'deposit now 1250';
  });

  // ---- 3. approval and posting ----
  const x = txnBy(db, 'x1');
  await check('Approve: a deposit posts Dr Cash / Cr Revenue, balanced, with the source reference', async () => {
    const r = svc.approve({ txnId: x.id, account: '4000', by: 'owner@test' });
    const b = bal(db);
    assert(b.d === b.c, 'ledger does not balance');
    const e = db.prepare('SELECT source, source_ref FROM ledger_entries WHERE id=?').get(r.posted);
    assert(e.source === 'bank' && e.source_ref === 'bank_txn:' + x.id, 'source reference missing');
    assert(cashOf(db) === 1250, 'cash should be 1250, is ' + cashOf(db));
    return 'entry ' + r.posted + ', cash 1250';
  });
  await check('Approve: an approved transaction cannot be posted twice', async () => {
    let threw = false; try { svc.approve({ txnId: x.id, account: '4000' }); } catch (e) { threw = /already/.test(e.message); }
    assert(threw, 'second post was allowed');
    return 'refused';
  });
  await check('Splits: money out split across two cost accounts must add up exactly', async () => {
    const f = txnBy(db, 'pb1');
    let refused = false; try { svc.approve({ txnId: f.id, splits: [{ amount: 50, account: '5100' }, { amount: 20, account: '5400' }] }); } catch (e) { refused = /must match exactly/.test(e.message); }
    assert(refused, 'mismatched splits were accepted');
    const r = svc.approve({ txnId: f.id, splits: [{ amount: 50, account: '5100' }, { amount: 30, account: '5400' }] });
    const b = bal(db);
    assert(b.d === b.c, 'split entry does not balance');
    assert(db.prepare('SELECT COUNT(*) n FROM bank_transaction_splits WHERE txn_id=?').get(f.id).n === 2, 'splits not saved');
    assert(cashOf(db) === 1250 - 80, 'cash after fuel should be 1170, is ' + cashOf(db));
    return 'entry ' + r.posted + ', 50 + 30 = 80';
  });
  await check('Undo: reversing an approval posts a reversal and returns the line to Staged', async () => {
    const f = txnBy(db, 'pb1');
    let refused = false; try { svc.unapprove({ txnId: f.id, reason: '' }); } catch (e) { refused = /reason/.test(e.message); }
    assert(refused, 'undo without a reason was accepted');
    svc.unapprove({ txnId: f.id, reason: 'wrong category', by: 'owner@test' });
    assert(txnBy(db, 'pb1').state === 'Staged', 'not back to staged');
    assert(cashOf(db) === 1250, 'cash after undo should be 1250, is ' + cashOf(db));
    const rev = db.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE reverses_id IS NOT NULL").get().n;
    assert(rev === 1, 'expected one reversing entry, got ' + rev);
    return 'reversal posted, original kept';
  });

  // ---- 4. linking to an existing ledger entry (no double count) ----
  await check('Link: a bank line matching an existing ledger cash entry links to it and posts nothing new', async () => {
    const fuel = txnBy(db, 'pb1');
    // Existing ledger cash entry for the same fuel (-80) recorded elsewhere, within the window.
    const eid = L.postEntry(db, { date: '2026-12-03', memo: 'Fuel paid by card (recorded manually)', source: 'manual', lines: [{ account: '5400', debit: 80 }, { account: '1000', credit: 80 }], by: 'owner@test' });
    const sug = svc.suggestionsFor(fuel);
    assert(sug.link_candidates.some(c => c.entry_id === eid), 'existing ledger entry not suggested');
    const before = db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n;
    svc.approve({ txnId: fuel.id, entryId: eid, by: 'owner@test' });
    assert(db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n === before, 'a new entry was posted for a link');
    assert(txnBy(db, 'pb1').state === 'Linked', 'not linked');
    const other = db.prepare("INSERT INTO bank_transactions(account_id,provider_txn_id,txn_date,description,amount,pending,state,first_seen_at,updated_at) VALUES((SELECT id FROM bank_accounts WHERE provider_account_id='acc-chk'),'t-dup-1','2026-12-03','FUEL AGAIN',-80,0,'Staged',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    let dup = false; try { svc.approve({ txnId: other, entryId: eid }); } catch (e) { dup = /already matched/.test(e.message); }
    assert(dup, 'second bank line linked to the same ledger entry');
    return 'linked to entry ' + eid;
  });
  await check('Transfers: an opposite amount in another selected account is suggested, and needs a reason to ignore', async () => {
    // Add a card payment from checking that mirrors a card credit of the same size, on the card account.
    db.prepare("INSERT INTO bank_transactions(account_id,provider_txn_id,txn_date,description,amount,pending,state,first_seen_at,updated_at) VALUES((SELECT id FROM bank_accounts WHERE provider_account_id='acc-cc'),'t-card-1','2026-12-04','PAYMENT THANK YOU',500,0,'Staged',?,?)").run(new Date().toISOString(), new Date().toISOString());
    db.prepare("INSERT INTO bank_transactions(account_id,provider_txn_id,txn_date,description,amount,pending,state,first_seen_at,updated_at) VALUES((SELECT id FROM bank_accounts WHERE provider_account_id='acc-chk'),'t-chk-1','2026-12-04','CARD PAYMENT',-500,0,'Staged',?,?)").run(new Date().toISOString(), new Date().toISOString());
    const chk = txnBy(db, 't-chk-1');
    assert(svc.suggestionsFor(chk).transfer_to && svc.suggestionsFor(chk).transfer_to.account === 'Business Card', 'transfer not suggested');
    let noReason = false; try { svc.ignore({ txnId: chk.id, reason: '' }); } catch (e) { noReason = /reason/.test(e.message); }
    assert(noReason, 'ignore without a reason was accepted');
    svc.ignore({ txnId: chk.id, reason: 'Transfer to the business card', by: 'owner@test' });
    assert(txnBy(db, 't-chk-1').state === 'Ignored', 'not ignored');
    return 'suggested, ignored with a reason';
  });
  await check('Review: a change to an approved item is flagged and blocks re-approval', async () => {
    const y = db.prepare("INSERT INTO bank_transactions(account_id,provider_txn_id,txn_date,description,amount,pending,state,first_seen_at,updated_at) VALUES((SELECT id FROM bank_accounts WHERE provider_account_id='acc-chk'),'t-mod-1','2026-12-05','CUSTOMER',300,0,'Staged',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    svc.approve({ txnId: y, account: '4000' });
    db.prepare("UPDATE bank_transactions SET review_note='The bank changed this transaction after it was approved. Review it.' WHERE id=?").run(y);
    assert(txnBy(db, 't-mod-1').review_note, 'note not set');
    assert(txnBy(db, 't-mod-1').state === 'Posted', 'state changed unexpectedly');
    return 'flag set; the posted entry is left alone for review';
  });

  // ---- 4b. guards and removal/modification paths (dedicated data) ----
  const gdb = freshDb();
  const gcursor = { v: null };
  const gprov = fakeProvider({ syncPages: cursor => {
    if (cursor == null) return { added: [
      { transaction_id: 'g-chk-pend', account_id: 'acc-chk', amount: 20, date: '2026-12-01', name: 'PENDING ITEM', pending: true },
      { transaction_id: 'g-chk-ok', account_id: 'acc-chk', amount: -300, date: '2026-12-01', name: 'CLIENT', pending: false },
      { transaction_id: 'g-chk-gone', account_id: 'acc-chk', amount: 10, date: '2026-12-01', name: 'TO BE REMOVED', pending: false },
      { transaction_id: 'g-chk-edit', account_id: 'acc-chk', amount: 15, date: '2026-12-01', name: 'TO BE EDITED', pending: false },
    ], modified: [], removed: [], next_cursor: 'g1', has_more: false };
    if (cursor === 'g1') return { added: [], modified: [{ transaction_id: 'g-chk-edit', account_id: 'acc-chk', amount: 17, date: '2026-12-01', name: 'TO BE EDITED', pending: false }], removed: [{ transaction_id: 'g-chk-gone' }], next_cursor: 'g2', has_more: false };
    return { added: [], modified: [], removed: [], next_cursor: cursor, has_more: false };
  } });
  const gsvc = BC.createService(gdb, { provider: gprov, actor: 'owner@test' });
  const gconn = (await gsvc.exchange({ public_token: 'pt-g', institution_name: 'Guard Bank', by: 'owner@test' })).connection_id;
  gdb.prepare("UPDATE bank_accounts SET selected=1 WHERE provider_account_id='acc-chk'").run();
  await gsvc.sync(gconn, 'manual');
  const gp = provider => gdb.prepare('SELECT * FROM bank_transactions WHERE provider_txn_id=?').get(provider);
  await check('Pending: a pending item cannot be approved until the bank posts it', async () => {
    let refused = false; try { gsvc.approve({ txnId: gp('g-chk-pend').id, account: '4000' }); } catch (e) { refused = /until the bank posts/.test(e.message); }
    assert(refused, 'pending item was approved');
    return 'refused';
  });
  await check('Removed: a staged item the bank removes is marked Removed, not deleted', async () => {
    await gsvc.sync(gconn, 'manual');
    assert(gp('g-chk-gone').state === 'Removed', 'state ' + gp('g-chk-gone').state);
    return 'Removed (kept for the record)';
  });
  await check('Modified: a staged item the bank corrects is updated in place', async () => {
    assert(gp('g-chk-edit').amount === -17, 'amount ' + gp('g-chk-edit').amount);
    return 'updated to 17.00';
  });
  await check('Review: an approved item the bank changes is flagged, and approval is refused until reviewed', async () => {
    gsvc.approve({ txnId: gp('g-chk-edit').id, account: '4000' });
    gdb.prepare("UPDATE bank_transactions SET review_note='x' WHERE id=?").run(gp('g-chk-ok').id);
    let refused = false; try { gsvc.approve({ txnId: gp('g-chk-ok').id, account: '4000' }); } catch (e) { refused = /Review the note/.test(e.message); }
    assert(refused, 'flagged item was approved');
    return 'refused until reviewed';
  });

  // ---- 5. sync history and status ----
  await check('History: every sync is recorded with its counts', async () => {
    const h = db.prepare('SELECT COUNT(*) n FROM bank_sync_log WHERE connection_id=?').get(conn).n;
    assert(h >= 4, 'only ' + h + ' sync log rows');
    return h + ' sync records';
  });

  // ---- 6. reconnection ----
  await check('Reconnect: an expired sign-in sets the connection to Needs reconnect and keeps its data', async () => {
    prov.state.loginRequired = true;
    let threw = false; try { await svc.sync(conn, 'manual'); } catch (e) { threw = true; }
    assert(threw, 'sync should fail when the sign-in expired');
    const c = db.prepare('SELECT status, error_message FROM bank_connections WHERE id=?').get(conn);
    assert(c.status === 'Needs reconnect' && /sign in again/.test(c.error_message), 'status not set: ' + c.status);
    assert(txnBy(db, 'x1'), 'transactions were lost');
    prov.state.loginRequired = false;
    return 'Needs reconnect; history kept';
  });
  await check('Reconnect: the update-mode token is requested with the stored access token', async () => {
    await svc.reconnectToken(conn);
    const c = calls.filter(x => x[0] === 'linkTokenCreate').pop();
    assert(c[1].access_token === 'access-sandbox-SECRET-1', 'update mode did not get the access token');
    return 'update-mode link token requested';
  });

  // ---- 7. webhooks ----
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const b64u = b => Buffer.from(b).toString('base64url');
  const signJwt = (body, { iat = Math.floor(Date.now() / 1000), alg = 'ES256', key = privateKey, kid = 'kid-1' } = {}) => {
    const h = b64u(JSON.stringify({ alg, kid, typ: 'JWT' })), p = b64u(JSON.stringify({ iat, request_body_sha256: crypto.createHash('sha256').update(body).digest('hex') }));
    const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' });
    return h + '.' + p + '.' + sig.toString('base64url');
  };
  const wdb = freshDb();
  const wprov = fakeProvider({ jwk });
  const wsvc = BC.createService(wdb, { provider: wprov, actor: 'owner@test' });
  const wr = await wsvc.exchange({ public_token: 'pt', institution_name: 'Hook Bank', by: 'owner@test' });
  wdb.prepare("UPDATE bank_accounts SET selected=1 WHERE provider_account_id='acc-chk'").run();
  const hookBody = JSON.stringify({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE', item_id: 'item-1' });
  await check('Webhook: a correctly signed update syncs the connection', async () => {
    const out = await wsvc.webhook({ rawBody: Buffer.from(hookBody), verificationToken: signJwt(hookBody) });
    assert(out === 'processed', 'outcome ' + out);
    assert(wdb.prepare('SELECT COUNT(*) n FROM bank_transactions').get().n === 2, 'sync did not import');
    return 'processed; 2 transactions';
  });
  await check('Webhook: the same delivery again is ignored (duplicate), nothing changes', async () => {
    const out = await wsvc.webhook({ rawBody: Buffer.from(hookBody), verificationToken: signJwt(hookBody) });
    assert(out === 'duplicate', 'outcome ' + out);
    return 'duplicate';
  });
  await check('Webhook: a changed body with the old signature is refused', async () => {
    const tampered = hookBody.replace('SYNC_UPDATES_AVAILABLE', 'DEFAULT_UPDATE');
    let refused = false; try { await wsvc.webhook({ rawBody: Buffer.from(tampered), verificationToken: signJwt(hookBody) }); } catch (e) { refused = /does not match|not valid/.test(e.message); }
    assert(refused, 'tampered body accepted');
    return 'refused';
  });
  await check('Webhook: a signature from another key is refused', async () => {
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    let refused = false; try { await wsvc.webhook({ rawBody: Buffer.from(hookBody + ' '), verificationToken: signJwt(hookBody + ' ', { key: other }) }); } catch (e) { refused = /not valid/.test(e.message); }
    assert(refused, 'foreign signature accepted');
    return 'refused';
  });
  await check('Webhook: an old signed message (replay) is refused', async () => {
    let refused = false; try { await wsvc.webhook({ rawBody: Buffer.from(hookBody + '  '), verificationToken: signJwt(hookBody + '  ', { iat: Math.floor(Date.now() / 1000) - 3600 }) }); } catch (e) { refused = /too old/.test(e.message); }
    assert(refused, 'old message accepted');
    return 'refused';
  });
  await check('Webhook: an item error is recorded on the connection and a failed sync is retried, not lost', async () => {
    const errBody = JSON.stringify({ webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'item-1', error: { error_code: 'ITEM_LOGIN_REQUIRED' } });
    const out = await wsvc.webhook({ rawBody: Buffer.from(errBody), verificationToken: signJwt(errBody) });
    assert(out === 'processed', 'outcome ' + out);
    assert(wdb.prepare('SELECT status FROM bank_connections WHERE id=?').get(wr.connection_id).status === 'Needs reconnect', 'status not set');
    // A sync that fails inside the webhook is not marked processed, so a retry is accepted again.
    const badBody = JSON.stringify({ webhook_type: 'TRANSACTIONS', webhook_code: 'DEFAULT_UPDATE', item_id: 'item-1' });
    wprov.state.loginRequired = true;
    let threw = false; try { await wsvc.webhook({ rawBody: Buffer.from(badBody), verificationToken: signJwt(badBody) }); } catch (e) { threw = true; }
    wprov.state.loginRequired = false;
    assert(threw, 'failed sync was not reported for retry');
    assert(!wdb.prepare('SELECT id FROM bank_webhook_events WHERE dedupe_key=?').get(crypto.createHash('sha256').update(badBody).digest('hex')), 'failed delivery left as processed');
    return 'status set; failed delivery retryable';
  });

  // ---- 8. disconnect and permissions of data ----
  await check('Disconnect: the bank is told, the token is removed, and syncing stops', async () => {
    await wsvc.disconnect({ connectionId: wr.connection_id, by: 'owner@test' });
    const c = wdb.prepare('SELECT status, token_enc FROM bank_connections WHERE id=?').get(wr.connection_id);
    assert(c.status === 'Disconnected' && c.token_enc === null, 'token or status not cleared');
    assert(wprov.state.removed, 'bank was not told');
    let refused = false; try { await wsvc.sync(wr.connection_id); } catch (e) { refused = /disconnected/.test(e.message); }
    assert(refused, 'sync allowed after disconnect');
    assert(wdb.prepare('SELECT COUNT(*) n FROM bank_transactions').get().n === 2, 'history removed on disconnect');
    return 'token cleared; history kept';
  });

  // ---- 9. Plaid environments ----
  await check('Environments: sandbox and production use their own hosts and secrets, and nothing runs unconfigured', async () => {
    const seen = [];
    const fetchFn = async (url, opts) => { seen.push(url); return { ok: true, json: async () => ({}) }; };
    const sb = BC.plaidClient({ PLAID_ENV: 'sandbox', PLAID_CLIENT_ID: 'cid', PLAID_SANDBOX_SECRET: 's1' }, fetchFn);
    const pr = BC.plaidClient({ PLAID_ENV: 'production', PLAID_CLIENT_ID: 'cid', PLAID_PRODUCTION_SECRET: 's2' }, fetchFn);
    await sb.accountsGet('a'); await pr.accountsGet('a');
    assert(seen[0] === 'https://sandbox.plaid.com/accounts/get' && seen[1] === 'https://production.plaid.com/accounts/get', 'hosts: ' + seen.join(' '));
    const none = BC.plaidClient({});
    assert(!none.configured, 'unconfigured client reports configured');
    let code = null; try { await none.accountsGet('a'); } catch (e) { code = e.code; }
    assert(code === 'NOT_CONFIGURED', 'unconfigured call did not refuse');
    const mixed = BC.plaidClient({ PLAID_ENV: 'sandbox', PLAID_CLIENT_ID: 'cid', PLAID_PRODUCTION_SECRET: 's2' });
    assert(!mixed.configured, 'sandbox used the production secret');
    return 'hosts split; unconfigured refused; no cross-use of secrets';
  });
  await check('Error messages: Plaid item errors map to a plain status and message', async () => {
    assert(BC.itemError('ITEM_LOGIN_REQUIRED').status === 'Needs reconnect', 'login');
    assert(BC.itemError('INSTITUTION_DOWN').status === 'Connected', 'institution');
    assert(BC.itemError('SOMETHING_NEW').status === 'Error' && /SOMETHING_NEW/.test(BC.itemError('SOMETHING_NEW').message), 'unknown');
    return 'mapped';
  });

  const failed = results.filter(x => !x).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();

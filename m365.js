const { schedInterval } = require('./sched-guard');
// Microsoft 365 (Outlook) inbox, read-only. Owner connects once with Microsoft sign-in (OAuth 2.0 authorization code);
// the refresh token is stored encrypted. Every few minutes new inbox messages are copied (sender, subject, preview, link)
// and matched to the lead / customer with that email address. Permissions: Mail.Read, User.Read, offline_access only.
const crypto = require('crypto');
module.exports = function mountM365(app, ctx) {
  const { db, auth, logAction, adminEmail } = ctx, now = () => new Date().toISOString();
  db.exec(`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT,
      received_at TEXT, conversation_id TEXT, web_link TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS inbox_from ON inbox_messages(from_addr); CREATE INDEX IF NOT EXISTS inbox_recv ON inbox_messages(received_at);
    CREATE TABLE IF NOT EXISTS sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT,
      sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS sent_to ON sent_messages(to_addr); CREATE INDEX IF NOT EXISTS sent_at ON sent_messages(sent_at);
    CREATE TABLE IF NOT EXISTS mail_index(graph_id TEXT PRIMARY KEY, from_addr TEXT, received_at TEXT);
    CREATE INDEX IF NOT EXISTS mail_index_from ON mail_index(from_addr);
    CREATE TABLE IF NOT EXISTS owner_mail(graph_id TEXT PRIMARY KEY, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, conversation_id TEXT, web_link TEXT, is_read INTEGER NOT NULL DEFAULT 0, synced_at TEXT);
    CREATE INDEX IF NOT EXISTS owner_mail_at ON owner_mail(received_at);`);
  // Outlook's own read flag for each received message (1 = read in Outlook). Outlook is the source of truth for read state.
  try { db.exec('ALTER TABLE inbox_messages ADD COLUMN is_read INTEGER'); } catch (e) { /* already there */ }
  // Who was copied on an inbound message (comma-separated, lower case). Stored only; nothing reads it yet, so no screen changes.
  try { db.exec('ALTER TABLE inbox_messages ADD COLUMN cc_addr TEXT'); } catch (e) { /* already there */ }
  require('./mail-triage').ensureColumns(db); // triage columns, before any screen reads mail
  const cfg = () => ({ id: process.env.MS365_CLIENT_ID || '', secret: process.env.MS365_CLIENT_SECRET || '', tenant: process.env.MS365_TENANT_ID || 'organizations',
    login: (process.env.MS365_LOGIN_BASE || 'https://login.microsoftonline.com').replace(/\/$/, ''), graph: (process.env.MS365_GRAPH_BASE || 'https://graph.microsoft.com').replace(/\/$/, '') });
  const configured = () => !!(cfg().id && cfg().secret);
  const base = () => (process.env.PUBLIC_BASE_URL || 'https://brightclean.net').replace(/\/$/, '');
  const redirect = () => `${base()}/api/m365/callback`;
  // Mail.Send and Mail.ReadWrite let the system send the owner's replies from the Outlook mailbox (so they land in Outlook Sent Items
  // in the same conversation) and move deleted mail to Outlook Deleted Items. Until the owner grants them and reconnects, sends fall
  // back to the system's own mail sender and deletes stay in the system only; nothing else changes.
  const SCOPES = 'offline_access User.Read Mail.Read Mail.Send Mail.ReadWrite';
  db.exec(`CREATE TABLE IF NOT EXISTS email_deleted(key TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, deleted_by TEXT, outlook_moved INTEGER NOT NULL DEFAULT 0);`);
  const getS = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : null; };
  const setS = (k, v) => db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(k, v, now());
  const key = () => crypto.createHash('sha256').update(String(process.env.JWT_SECRET || '') + '|m365').digest();
  const enc = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
  const dec = s => { try { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); } catch { return null; } };
  const tok = () => { const v = getS('m365_token'); return v ? dec(v) : null; };
  const roleOf = req => { const e = String((req.user && req.user.email) || '').toLowerCase(), ow = String(adminEmail || '').toLowerCase(); if (ow && e === ow) return 'owner'; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return (r && r.role) || 'staff'; };
  const states = new Map();
  async function tokenRequest(params) {
    const c = cfg(), r = await fetch(`${c.login}/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, redirect_uri: redirect(), scope: SCOPES, ...params }) });
    const j = await r.json().catch(() => ({})); if (!r.ok || !j.access_token) throw new Error(j.error_description ? String(j.error_description).split('\r\n')[0].slice(0, 200) : 'Microsoft sign-in failed (' + r.status + ')');
    return j;
  }
  async function accessToken() {
    const t = tok(); if (!t) throw new Error('Not connected');
    if (t.at && t.exp > Date.now() + 60000) return t.at;
    // Refresh with only the permissions this token was granted. Asking for newer ones (Mail.Send, Mail.ReadWrite) before the owner
    // consents to them makes Microsoft refuse the refresh and stop the whole inbox sync.
    const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.rt, scope: String(t.scope || '').trim() || 'offline_access User.Read Mail.Read' });
    const nt = { ...t, at: j.access_token, rt: j.refresh_token || t.rt, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    setS('m365_token', enc(nt)); return nt.at;
  }
  // Microsoft throttles with 429 and may answer 503 briefly. Both mean "not processed, try again": wait the Retry-After delay
  // (1 to 30 seconds, 1 if none is given), then try again. At most two retries; the last answer is what the caller sees (Phase 3, item 3).
  const retryWait = r => { const s = Number(r.headers && r.headers.get ? r.headers.get('retry-after') : 0); return Math.min(Math.max(s || 1, 1), 30) * 1000; };
  // Writes (send, move, draft) retry only on 429, which Microsoft sends when a request was not processed. A 503 on a write may
  // have been processed, so it is not retried, to avoid sending the same mail twice.
  const withRetry = async (doFetch, retryOn = [429, 503]) => {
    let r = await doFetch();
    for (let n = 0; n < 2 && retryOn.includes(r.status); n++) { await new Promise(res => setTimeout(res, retryWait(r))); r = await doFetch(); }
    return r;
  };
  const graph = async path => { const at = await accessToken(), r = await withRetry(() => fetch(cfg().graph + path, { headers: { Authorization: 'Bearer ' + at, Prefer: 'outlook.body-content-type="text"' } })); const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Microsoft Graph ' + r.status); e.status = r.status; throw e; } return j; };
  // Write calls (send, move). A 401/403 means the owner has not granted the permission yet; the caller decides what to do.
  const graphWrite = async (method, path, body) => {
    const at = await accessToken();
    const r = await withRetry(() => fetch(cfg().graph + path, { method, headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), [429]);
    if (r.status === 202 || r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Microsoft Graph ' + r.status); e.status = r.status; e.code = j.error && j.error.code; throw e; }
    return j;
  };
  const permissionMissing = e => !!e && (e.status === 401 || e.status === 403);
  // Sends a message from the connected mailbox. A reply to an Outlook message is created inside that conversation, so it threads
  // in Outlook. Attachments: { name, contentType, contentBytes (base64) }.
  async function outlookSend({ to, cc, subject, text, replyGraphId, attachments }) {
    const list = a => (Array.isArray(a) ? a : String(a || '').split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean).map(address => ({ emailAddress: { address } }));
    const toR = list(to), ccR = list(cc);
    if (!toR.length) throw new Error('No recipient.');
    const files = (attachments || []).map(a => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.name, contentType: a.contentType || 'application/octet-stream', contentBytes: a.contentBytes }));
    if (replyGraphId) {
      const draft = await graphWrite('POST', '/v1.0/me/messages/' + encodeURIComponent(replyGraphId) + '/createReply', {});
      await graphWrite('PATCH', '/v1.0/me/messages/' + encodeURIComponent(draft.id), { subject, body: { contentType: 'Text', content: text }, toRecipients: toR, ccRecipients: ccR });
      for (const f of files) await graphWrite('POST', '/v1.0/me/messages/' + encodeURIComponent(draft.id) + '/attachments', f);
      await graphWrite('POST', '/v1.0/me/messages/' + encodeURIComponent(draft.id) + '/send', {});
      return { provider: 'outlook', threaded: true };
    }
    await graphWrite('POST', '/v1.0/me/sendMail', { saveToSentItems: true, message: { subject, body: { contentType: 'Text', content: text }, toRecipients: toR, ccRecipients: ccR, ...(files.length ? { attachments: files } : {}) } });
    return { provider: 'outlook', threaded: false };
  }
  // Moves a message to Outlook Deleted Items (recoverable from there). Nothing is permanently deleted.
  // Read state written back to Outlook (isRead). Needs Mail.ReadWrite. The local copy is updated only when Outlook accepts it.
  async function outlookSetRead(graphId, isRead) {
    await graphWrite('PATCH', '/v1.0/me/messages/' + encodeURIComponent(graphId), { isRead: !!isRead });
    db.prepare('UPDATE inbox_messages SET is_read=? WHERE graph_id=?').run(isRead ? 1 : 0, String(graphId));
  }
  async function outlookMove(graphId) {
    const moved = await graphWrite('POST', '/v1.0/me/messages/' + encodeURIComponent(graphId) + '/move', { destinationId: 'deleteditems' });
    // Outlook gives a moved message a new id. Keep the id it returns, so the next sync still matches the local copy (Phase 3, item 2).
    // Reads keep their current id format: switching them to immutable ids would make every stored id stop matching.
    if (moved && moved.id && String(moved.id) !== String(graphId)) {
      db.prepare('UPDATE inbox_messages SET graph_id=? WHERE graph_id=?').run(String(moved.id), String(graphId));
      db.prepare('UPDATE sent_messages SET graph_id=? WHERE graph_id=?').run(String(moved.id), String(graphId));
    }
    return moved;
  }
  // Mail that was moved out of the Outlook Inbox (by the owner or an Outlook rule) is hidden in the system too.
  // Only runs when the whole recent Inbox list was read; a partial list never hides anything.
  async function reconcileInbox() {
    const since = new Date(Date.now() - 14 * 864e5).toISOString();
    let path = `/v1.0/me/mailFolders/inbox/messages?$top=200&$select=id&$filter=receivedDateTime ge ${since}`;
    const seen = new Map(); let pages = 0;
    while (path && pages < 20) { const j = await graph(path.replace('$select=id&', '$select=id,isRead&')); pages++; for (const m of j.value || []) seen.set(String(m.id), !!m.isRead); path = j['@odata.nextLink'] ? j['@odata.nextLink'].replace(cfg().graph, '') : null; }
    if (path) return { hidden: 0, skipped: 'too many messages to compare' };
    let hidden = 0;
    for (const r of db.prepare('SELECT id, graph_id FROM inbox_messages WHERE received_at >= ?').all(since)) {
      if (seen.has(r.graph_id)) { db.prepare('UPDATE inbox_messages SET is_read=? WHERE id=?').run(seen.get(r.graph_id) ? 1 : 0, r.id); continue; }
      const key = 'in-' + r.id;
      const ins = db.prepare('INSERT OR IGNORE INTO email_deleted(key,deleted_at,deleted_by,outlook_moved) VALUES(?,?,?,1)').run(key, now(), 'Outlook');
      if (ins.changes) hidden++;
    }
    return { hidden };
  }
  function match(addr) {
    const a = String(addr || '').toLowerCase(); if (!a) return {};
    const lead = db.prepare("SELECT id FROM leads WHERE lower(email)=? ORDER BY CASE WHEN status IN ('Won','Lost','Archived') THEN 1 ELSE 0 END, id DESC LIMIT 1").get(a);
    let cu = db.prepare('SELECT id FROM customers WHERE lower(email)=? LIMIT 1').get(a);
    if (!cu) { try { cu = db.prepare('SELECT customer_id id FROM customer_contacts WHERE lower(email)=? LIMIT 1').get(a); } catch { /* table may not exist */ } }
    return { lead_id: lead ? lead.id : null, customer_id: cu ? cu.id : null };
  }
  (app.locals || (app.locals = {})).m365Graph = graph; // the manual "Suggest matches" button reads the email body through the same connection
  // The owner's sent mail, read-only (Mail.Read). Copied so the system can see how the owner writes first emails and follow-ups, and how long they wait.
  // Only the first 180 days on the first run; each later run starts where the last one ended. Preview text only, not full bodies.
  async function syncSent() {
    const since = getS('m365_sent_since') || new Date(Date.now() - 180 * 864e5).toISOString();
    let path = `/v1.0/me/mailFolders/sentitems/messages?$top=100&$orderby=sentDateTime asc&$select=id,subject,toRecipients,sentDateTime,bodyPreview,conversationId&$filter=sentDateTime ge ${since}`;
    let last = since, pages = 0;
    while (path && pages < 30) {
      const j = await graph(path); pages++;
      for (const m of j.value || []) {
        const to = (m.toRecipients && m.toRecipients[0] && m.toRecipients[0].emailAddress) || {}, mm = match(to.address);
        db.prepare('INSERT OR IGNORE INTO sent_messages(graph_id,to_addr,to_name,subject,preview,sent_at,conversation_id,lead_id,customer_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(String(m.id).slice(0, 300), String(to.address || '').toLowerCase().slice(0, 254), String(to.name || '').slice(0, 150), String(m.subject || '').slice(0, 300), String(m.bodyPreview || '').slice(0, 1000), m.sentDateTime, m.conversationId || null, mm.lead_id, mm.customer_id, now());
        if (m.sentDateTime > last) last = m.sentDateTime;
      }
      path = j['@odata.nextLink'] ? j['@odata.nextLink'].replace(cfg().graph, '') : null;
    }
    setS('m365_sent_since', last);
  }
  // Who wrote in, and when, over the last 180 days. Read-only and only recorded: unlike the inbox copy it triggers no replies, drafts, audit entries or work items.
  // Used only to count replies in the follow-up summary. Up to 30 pages a run; each run continues where the last one stopped.
  async function syncIndex() {
    const since = getS('m365_index_since') || new Date(Date.now() - 180 * 864e5).toISOString();
    let path = `/v1.0/me/mailFolders/inbox/messages?$top=100&$orderby=receivedDateTime asc&$select=id,from,receivedDateTime&$filter=receivedDateTime ge ${since}`;
    let last = since, pages = 0;
    while (path && pages < 30) {
      const j = await graph(path); pages++;
      for (const m of j.value || []) {
        const addr = String(((m.from && m.from.emailAddress) || {}).address || '').toLowerCase().slice(0, 254);
        db.prepare('INSERT OR IGNORE INTO mail_index(graph_id,from_addr,received_at) VALUES(?,?,?)').run(String(m.id).slice(0, 300), addr, m.receivedDateTime);
        if (m.receivedDateTime > last) last = m.receivedDateTime;
      }
      path = j['@odata.nextLink'] ? j['@odata.nextLink'].replace(cfg().graph, '') : null;
    }
    setS('m365_index_since', last);
  }
  // ---- Delta sync. Microsoft lists what changed in the Inbox since the last run: read or unread, moved out, or deleted.
  // It has no date window, so read state and removals are right for every message the system holds, not only the last 14 days.
  // New mail is still copied by the dated inbox list in sync(), with its checks; delta never copies new mail in.
  const DELTA_KEY = 'm365_inbox_delta', SUB_KEY = 'm365_subscription', NOTIFY_KEY = 'm365_notify_secret', NOTIFY_PATH = '/api/m365/notify';
  async function deltaInbox(maxPages = 10) {
    let url = getS(DELTA_KEY) || '/v1.0/me/mailFolders/inbox/messages/delta?$top=200&$select=id,isRead';
    let pages = 0, changed = 0, removed = 0, done = false;
    try {
      while (url && pages < maxPages) {
        const j = await graph(url); pages++;
        for (const m of j.value || []) {
          const id = String(m.id || '').slice(0, 300); if (!id) continue;
          const row = db.prepare('SELECT id FROM inbox_messages WHERE graph_id=?').get(id);
          if (!row) continue; // not held yet: the dated inbox list copies it in with its checks
          if (m['@removed']) { if (db.prepare('INSERT OR IGNORE INTO email_deleted(key,deleted_at,deleted_by,outlook_moved) VALUES(?,?,?,1)').run('in-' + row.id, now(), 'Outlook').changes) removed++; continue; }
          db.prepare('UPDATE inbox_messages SET is_read=? WHERE id=?').run(m.isRead ? 1 : 0, row.id); changed++;
        }
        if (j['@odata.nextLink']) url = j['@odata.nextLink'].replace(cfg().graph, '');
        else { setS(DELTA_KEY, j['@odata.deltaLink'] ? j['@odata.deltaLink'].replace(cfg().graph, '') : ''); url = null; done = true; }
      }
      if (!done && url) setS(DELTA_KEY, url); // more pages next run, from the same place
    } catch (e) {
      if (e.status === 410) { setS(DELTA_KEY, ''); return { reset: true }; } // Microsoft no longer has that position: start again next run
      throw e;
    }
    return { pages, changed, removed, done };
  }
  // ---- Change notifications. Microsoft calls the notification address when the Inbox changes, and the next sync runs within seconds.
  // The polling in sync() stays as the safety net; a notification only asks for an early run. Each notification must carry the secret.
  const notifySecret = () => { let s = getS(NOTIFY_KEY); if (!s) { s = crypto.randomBytes(24).toString('hex'); setS(NOTIFY_KEY, s); } return s; };
  const getSub = () => { try { return JSON.parse(getS(SUB_KEY) || 'null'); } catch (e) { return null; } };
  let soonTimer = null, resyncWanted = false;
  function syncSoon() {
    if (syncing) { resyncWanted = true; return; } // a run is already going: it runs once more afterwards
    if (soonTimer) return;
    soonTimer = setTimeout(() => { soonTimer = null; sync().catch(() => {}); }, Number(process.env.MS365_NOTIFY_DEBOUNCE_MS || 2000));
    soonTimer.unref && soonTimer.unref();
  }
  // Renews the subscription well before it runs out, and creates a new one if Microsoft has dropped it.
  // Mail subscriptions can last up to about 70 hours; this asks for 2.9 days and renews when 12 hours are left.
  async function ensureSubscription() {
    if (!tok()) return { skipped: true };
    const cur = getSub();
    if (cur && cur.id && cur.expires && Date.parse(cur.expires) > Date.now() + 12 * 36e5) return { ok: true, id: cur.id, expires: cur.expires };
    const expires = new Date(Date.now() + 4200 * 6e4).toISOString();
    if (cur && cur.id) {
      try { await graphWrite('PATCH', '/v1.0/subscriptions/' + encodeURIComponent(cur.id), { expirationDateTime: expires }); setS(SUB_KEY, JSON.stringify({ id: cur.id, expires })); return { ok: true, renewed: true, expires }; }
      catch (e) { if (e.status !== 404) throw e; } // Microsoft no longer has it: a new one is made below
    }
    const made = await graphWrite('POST', '/v1.0/subscriptions', { changeType: 'created,updated,deleted', notificationUrl: base() + NOTIFY_PATH, lifecycleNotificationUrl: base() + NOTIFY_PATH, resource: "me/mailFolders('inbox')/messages", expirationDateTime: expires, clientState: notifySecret() });
    setS(SUB_KEY, JSON.stringify({ id: made.id, expires: made.expirationDateTime || expires }));
    return { ok: true, created: true, expires: made.expirationDateTime || expires };
  }
  let syncing = false;
  let replyChain = Promise.resolve(); // automatic customer replies run one after another
  let draftChain = Promise.resolve(); // reply drafts for the owner also run one at a time
  let emailMatchChain = Promise.resolve(); // bill and vendor matching runs one email at a time
  let reviewChain = Promise.resolve(); // Today's work review runs one email at a time
  async function sync() {
    if (syncing || !configured() || !tok()) return { skipped: true }; syncing = true;
    try {
      const since = getS('m365_last_received') || new Date(Date.now() - 14 * 864e5).toISOString();
      const q = `/v1.0/me/mailFolders/inbox/messages?$top=50&$orderby=receivedDateTime asc&$select=id,subject,from,receivedDateTime,bodyPreview,conversationId,webLink,isRead,ccRecipients&$filter=receivedDateTime ge ${since}`;
      const j = await graph(q); let added = 0, last = since;
      for (const m of j.value || []) {
        const from = (m.from && m.from.emailAddress) || {}, mm = match(from.address);
        const ccAddr = (m.ccRecipients || []).map(x => String((x.emailAddress && x.emailAddress.address) || '').toLowerCase()).filter(Boolean).join(', ').slice(0, 1000);
        const r = db.prepare('INSERT OR IGNORE INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,web_link,lead_id,customer_id,created_at,is_read,cc_addr) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(String(m.id).slice(0, 300), String(from.address || '').toLowerCase().slice(0, 254), String(from.name || '').slice(0, 150), String(m.subject || '').slice(0, 300), String(m.bodyPreview || '').slice(0, 1000), m.receivedDateTime, m.conversationId || null, /^https:\/\//.test(m.webLink || '') ? m.webLink : null, mm.lead_id, mm.customer_id, now(), m.isRead ? 1 : 0, ccAddr);
        if (!r.changes) db.prepare('UPDATE inbox_messages SET is_read=? WHERE graph_id=?').run(m.isRead ? 1 : 0, String(m.id).slice(0, 300));
        // Triage: a new email is classed as a person, automated or marketing. Only a person's email gets a task, an owner and any reply.
        // A failed triage leaves the message visible as a person's mail and does not stop the sync.
        let tri = null;
        if (r.changes) { try { tri = require('./mail-triage').triageNew(db, r.lastInsertRowid, { from_addr: from.address, from_name: from.name, subject: m.subject, preview: m.bodyPreview, lead_id: mm.lead_id, customer_id: mm.customer_id }); } catch (e) { console.error('mail triage failed', e.message); } }
        const person = !!tri && tri.triage === 'person';
        // The customer has written back: stop the automatic follow-ups on their proposals, so no repeat email goes out after a reply. Manual follow-ups are left for the owner to decide.
        if (r.changes && person && from.address) { try { db.prepare("UPDATE proposal_followups SET status='Cancelled', result='Customer replied' WHERE auto=1 AND status='Scheduled' AND estimate_id IN (SELECT id FROM estimates WHERE lower(email)=lower(?) OR (? IS NOT NULL AND lead_id=?))").run(String(from.address), mm.lead_id || null, mm.lead_id || null); } catch (e) { console.error('follow-up stop on reply failed', e.message); } }
        if (r.changes) { try { require('./ndr-bounce').markBouncedFromNdr(db, from.address, m.subject, m.bodyPreview); } catch (e) { console.error('ndr link failed', e.message); } }
        if (r.changes) { added++; try { require('./emailsuppress').onInbound(db, from.address, m.subject, m.bodyPreview); } catch (e) { console.error('reply tracking failed', e.message); } if (person) db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('Outlook inbox', 'email received', mm.lead_id ? 'lead' : mm.customer_id ? 'customer' : 'email', mm.lead_id || mm.customer_id || 0, `${from.address || ''}: ${String(m.subject || '').slice(0, 120)}`, now()); }
        // Existing customers may get an automatic acknowledgement (owner switch, off by default). Runs in the background; never blocks the sync.
        // Only mail from the last two days, and replies run one at a time, so the daily cap and the 24-hour check see each earlier reply (a first sync looks back 14 days).
        const fresh = Date.parse(m.receivedDateTime) > Date.now() - 2 * 864e5;
        // Bills and vendors: a new email from the last two days is matched in the background. An exact address links;
        // anything else is a suggestion a person confirms. The AI reads the email unless triage marked it marketing.
        if (r.changes && fresh) { const mid = r.lastInsertRowid, readIt = !!(tri && tri.triage !== 'marketing') && !!(app.locals.aiOn && app.locals.aiOn());
          emailMatchChain = emailMatchChain.then(() => require('./email-match').processMessage({ db, messageId: mid, graphId: m.id, person: readIt, graphGet: graph, aiCall: readIt ? (...a) => app.locals.aiCall(...a) : null })).catch(e => console.error('email match failed', e.message)); }
        // Today's work review on new mail from the last two days, with the same guards as the manual run. Background; needs AI on.
        if (r.changes && fresh && !!(app.locals.aiOn && app.locals.aiOn())) { const mid = r.lastInsertRowid;
          reviewChain = reviewChain.then(() => require('./email-review').reviewMessage({ db, messageId: mid, aiCall: (...a) => app.locals.aiCall(...a), readContext: require('./contact-context').readContext, draftFor: app.locals.draftFor ? (args) => app.locals.draftFor(args) : null, applyEmailAction: require('./work-engine').applyEmailAction })).catch(e => console.error('review failed', e.message)); }
        if (r.changes && person && fresh && mm.customer_id && from.address) { const mailer = ctx.getMailer && ctx.getMailer(); const msg = { from_addr: from.address, from_name: from.name, subject: m.subject, preview: m.bodyPreview, customer_id: mm.customer_id };
          replyChain = replyChain.then(() => require('./customer-autoreply').handle({ db, mailer, aiCall: (...a) => app.locals.aiCall && app.locals.aiCall(...a), msg })).catch(e => console.error('customer auto-reply failed', e.message)); }
        // Owner-approval drafts: a known customer or lead gets a drafted reply waiting in the Email Center. Nothing is sent from here.
        if (r.changes && person && fresh && from.address && (mm.customer_id || mm.lead_id)) { const msg = { from_addr: from.address, from_name: from.name, subject: m.subject, preview: m.bodyPreview, customer_id: mm.customer_id, lead_id: mm.lead_id };
          draftChain = draftChain.then(() => require('./reply-drafts').draftFor({ graphId: m.id, aiCall: (...a) => app.locals.aiCall && app.locals.aiCall(...a), msg })).catch(e => console.error('reply draft failed', e.message)); }
        // A new reply on the conversation needs attention now, even if the thread was closed or waiting.
        if (r.changes && person) { try { const leadCust = mm.lead_id ? (db.prepare('SELECT customer_id FROM leads WHERE id=?').get(mm.lead_id) || {}).customer_id : null;
          const key = mm.customer_id || leadCust ? 'cust:' + (mm.customer_id || leadCust) : mm.lead_id ? 'lead:' + mm.lead_id : ('mail:' + String(from.address || '').toLowerCase()); if (from.address) require('./work-engine').conversationNeedsAttention(db, key, 'Outlook inbox'); } catch (e) { console.error('work queue sync failed for email', e.message); } }
        if (m.receivedDateTime > last) last = m.receivedDateTime;
      }
      setS('m365_last_received', last); setS('m365_last_sync', now()); setS('m365_last_error', '');
      try { await syncSent(); } catch (e) { console.error('sent mail sync failed', e.message); }
      try { await syncIndex(); } catch (e) { console.error('mail index sync failed', e.message); }
      try { await deltaInbox(); setS('m365_delta_error', ''); } catch (e) { console.error('delta sync failed', e.message); setS('m365_delta_error', String(e.message).slice(0, 200)); }
      try { await ensureSubscription(); setS('m365_subscription_error', ''); } catch (e) { console.error('subscription failed', e.message); setS('m365_subscription_error', String(e.message).slice(0, 200)); }
      try { await reconcileInbox(); } catch (e) { console.error('inbox reconcile failed', e.message); }
      return { added };
    } catch (e) { setS('m365_last_error', String(e.message).slice(0, 300)); if (ctx.monitoring && ctx.monitoring.recordError) ctx.monitoring.recordError('m365', { message: e.message }); return { error: e.message }; }
    finally { syncing = false; if (resyncWanted) { resyncWanted = false; syncSoon(); } }
  }
  const t = schedInterval(sync, Number(process.env.MS365_SYNC_MS || 180000)); t.unref && t.unref();

  // ---- Owner's own mailbox: a read-only copy of its last 14 days, with its own read state. It never sends, moves, deletes,
  // writes to Outlook, or triggers anything: no triage, customer replies, drafts, tasks or lead links. It is only shown to the owner.
  const OWNER_KEY = 'm365_token_owner';
  const ownerTok = () => { const v = getS(OWNER_KEY); return v ? dec(v) : null; };
  async function ownerAccessToken() {
    const t = ownerTok(); if (!t) throw new Error('Owner mailbox not connected');
    if (t.at && t.exp > Date.now() + 60000) return t.at;
    const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.rt, scope: String(t.scope || '').trim() || 'offline_access User.Read Mail.Read' });
    const nt = { ...t, at: j.access_token, rt: j.refresh_token || t.rt, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    setS(OWNER_KEY, enc(nt)); return nt.at;
  }
  const ownerGraph = async path => { const at = await ownerAccessToken(), r = await fetch(cfg().graph + path, { headers: { Authorization: 'Bearer ' + at, Prefer: 'outlook.body-content-type="text"' } }); const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Microsoft Graph ' + r.status); e.status = r.status; throw e; } return j; };
  let ownerSyncing = false;
  async function ownerSync() {
    if (ownerSyncing || !configured() || !ownerTok()) return { skipped: true }; ownerSyncing = true;
    try {
      const since = new Date(Date.now() - 14 * 864e5).toISOString();
      let path = `/v1.0/me/mailFolders/inbox/messages?$top=100&$orderby=receivedDateTime desc&$select=id,subject,from,receivedDateTime,bodyPreview,conversationId,webLink,isRead&$filter=receivedDateTime ge ${since}`;
      const seen = new Set(); let added = 0, pages = 0;
      while (path && pages < 5) {
        const j = await ownerGraph(path); pages++;
        for (const m of j.value || []) {
          const id = String(m.id || '').slice(0, 300); if (!id) continue;
          const from = (m.from && m.from.emailAddress) || {}; seen.add(id);
          const r = db.prepare('INSERT OR IGNORE INTO owner_mail(graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,web_link,is_read,synced_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
            .run(id, String(from.address || '').toLowerCase().slice(0, 254), String(from.name || '').slice(0, 150), String(m.subject || '').slice(0, 300), String(m.bodyPreview || '').slice(0, 1000), m.receivedDateTime || now(), m.conversationId || null, /^https:\/\//.test(m.webLink || '') ? m.webLink : null, m.isRead ? 1 : 0, now());
          if (r.changes) added++;
          else db.prepare('UPDATE owner_mail SET is_read=?, synced_at=? WHERE graph_id=?').run(m.isRead ? 1 : 0, now(), id);
        }
        path = j['@odata.nextLink'] ? j['@odata.nextLink'].replace(cfg().graph, '') : null;
      }
      // Only when every page was read: a message no longer in the inbox (moved or deleted in Outlook) is hidden here too.
      let hidden = 0;
      if (!path) for (const r of db.prepare('SELECT graph_id FROM owner_mail WHERE received_at >= ?').all(since)) if (!seen.has(r.graph_id)) { db.prepare('DELETE FROM owner_mail WHERE graph_id=?').run(r.graph_id); hidden++; }
      setS('m365_owner_last_sync', now()); setS('m365_owner_last_error', '');
      return { added, hidden, complete: !path };
    } catch (e) { setS('m365_owner_last_error', String(e.message).slice(0, 300)); return { error: e.message }; }
    finally { ownerSyncing = false; }
  }
  const ownerTimer = schedInterval(ownerSync, Number(process.env.MS365_SYNC_MS || 180000)); ownerTimer.unref && ownerTimer.unref();
  app.get('/api/admin/m365/owner/status', auth, (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can see the owner mailbox.' });
    const t = ownerTok();
    res.json({ connected: !!t, account: t ? t.account : null, last_sync: getS('m365_owner_last_sync'), last_error: getS('m365_owner_last_error') || null,
      messages: db.prepare('SELECT COUNT(*) n FROM owner_mail').get().n, unread: db.prepare('SELECT COUNT(*) n FROM owner_mail WHERE is_read=0').get().n });
  });
  app.get('/api/admin/owner-mail', auth, (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can see the owner mailbox.' });
    const rows = db.prepare('SELECT graph_id, from_addr, from_name, subject, preview, received_at, is_read, web_link FROM owner_mail ORDER BY received_at DESC LIMIT 300').all();
    res.json({ connected: !!ownerTok(), unread: rows.filter(r => !r.is_read).length, messages: rows.map(r => ({ ...r, is_read: !!r.is_read })) });
  });
  app.post('/api/admin/m365/owner/connect', auth, (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can connect the owner mailbox.' });
    if (!configured()) return res.status(503).json({ error: 'Microsoft 365 is not set up yet: add MS365_CLIENT_ID, MS365_CLIENT_SECRET and MS365_TENANT_ID in Render.' });
    const state = crypto.randomBytes(24).toString('hex'); states.set(state, { by: req.user && req.user.email, exp: Date.now() + 10 * 60000, slot: 'owner' });
    const c = cfg(), u = `${c.login}/${encodeURIComponent(c.tenant)}/oauth2/v2.0/authorize?` + new URLSearchParams({ client_id: c.id, response_type: 'code', redirect_uri: redirect(), response_mode: 'query', scope: 'offline_access User.Read Mail.Read', state, prompt: 'select_account' });
    res.json({ url: u });
  });
  app.post('/api/admin/m365/owner/sync', auth, async (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can sync the owner mailbox.' });
    if (!ownerTok()) return res.status(409).json({ error: 'The owner mailbox is not connected.' });
    res.json(await ownerSync());
  });
  app.post('/api/admin/m365/owner/disconnect', auth, (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can disconnect the owner mailbox.' });
    db.prepare("DELETE FROM settings WHERE key=?").run(OWNER_KEY); db.prepare('DELETE FROM owner_mail').run();
    logAction(req, 'disconnected owner mailbox', 'settings', 0, ''); res.json({ ok: true });
  });

  app.get('/api/admin/m365/status', auth, (req, res) => {
    const tk = tok();
    res.json({ configured: configured(), connected: !!tk, account: tk ? tk.account : null, last_sync: getS('m365_last_sync'), last_error: getS('m365_last_error') || null,
      messages: db.prepare('SELECT COUNT(*) n FROM inbox_messages').get().n, redirect_uri: redirect(), scopes: SCOPES.split(' '),
      // Whether the owner has granted sending and deleting in Outlook. Until then, sends use the system's sender and deletes stay in the system.
      outlook_send: !!tk && /Mail\.Send/.test(String(tk.scope || '')), outlook_write: !!tk && /Mail\.ReadWrite/.test(String(tk.scope || '')),
      // Real-time state: when Microsoft's change notifications run out, and whether delta sync has its starting point.
      realtime: { subscription_expires: (getSub() || {}).expires || null, delta_ready: !!getS(DELTA_KEY), subscription_error: getS('m365_subscription_error') || null, delta_error: getS('m365_delta_error') || null } });
  });
  // Microsoft's change-notification address. Microsoft calls it without a sign-in, so it answers the validation handshake and checks the secret.
  // A valid notification only asks for an early sync; nothing is trusted from the body beyond that.
  app.post(NOTIFY_PATH, (req, res) => {
    if (req.query && req.query.validationToken) return res.status(200).type('text/plain').send(String(req.query.validationToken));
    const secret = getS(NOTIFY_KEY), items = Array.isArray(req.body && req.body.value) ? req.body.value : [];
    let accepted = 0;
    for (const n of items) {
      if (!secret || !n || n.clientState !== secret) continue;
      accepted++;
      // Lifecycle events: Microsoft wants the subscription renewed, or it has been removed and must be made again.
      if (n.lifecycleEvent === 'reauthorizationRequired') { const cur = getSub(); if (cur && cur.id) setS(SUB_KEY, JSON.stringify({ id: cur.id, expires: '' })); }
      if (n.lifecycleEvent === 'subscriptionRemoved') setS(SUB_KEY, '');
    }
    if (accepted) syncSoon();
    res.status(202).json({ accepted });
  });
  app.post('/api/admin/m365/connect', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can connect the company inbox.' });
    if (!configured()) return res.status(503).json({ error: 'Microsoft 365 is not set up yet: add MS365_CLIENT_ID, MS365_CLIENT_SECRET and MS365_TENANT_ID in Render (see Settings → Microsoft 365 for the steps).' });
    const state = crypto.randomBytes(24).toString('hex'); states.set(state, { by: req.user && req.user.email, exp: Date.now() + 10 * 60000 });
    const c = cfg(), u = `${c.login}/${encodeURIComponent(c.tenant)}/oauth2/v2.0/authorize?` + new URLSearchParams({ client_id: c.id, response_type: 'code', redirect_uri: redirect(), response_mode: 'query', scope: SCOPES, state, prompt: 'select_account' });
    res.json({ url: u });
  });
  app.get('/api/m365/callback', async (req, res) => {
    const st = states.get(String(req.query.state || '')); states.delete(String(req.query.state || ''));
    const back = msg => res.redirect('/admin/#settings' + (msg ? '' : ''));
    if (!st || st.exp < Date.now()) return res.status(400).type('text/plain').send('This sign-in link expired or was already used. Go back to Settings and click Connect Outlook again.');
    const errKey = st.slot === 'owner' ? 'm365_owner_last_error' : 'm365_last_error';
    if (req.query.error) { setS(errKey, String(req.query.error_description || req.query.error).slice(0, 300)); return back(); }
    try {
      const j = await tokenRequest({ grant_type: 'authorization_code', code: String(req.query.code || '') });
      const me = await (await fetch(cfg().graph + '/v1.0/me', { headers: { Authorization: 'Bearer ' + j.access_token } })).json().catch(() => ({}));
      if (st.slot === 'owner') {
        // The owner's own mailbox gets its own token. It never replaces the company inbox connection.
        setS(OWNER_KEY, enc({ at: j.access_token, rt: j.refresh_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, account: me.mail || me.userPrincipalName || 'connected', by: st.by, at_connect: now(), scope: String(j.scope || '') }));
        setS('m365_owner_last_error', '');
        db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(st.by || 'owner', 'connected owner mailbox', 'settings', 0, me.mail || me.userPrincipalName || '', now());
        ownerSync().catch(() => {}); return back();
      }
      setS('m365_token', enc({ at: j.access_token, rt: j.refresh_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, account: me.mail || me.userPrincipalName || 'connected', by: st.by, at_connect: now(), scope: String(j.scope || '') }));
      setS('m365_last_error', '');
      db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(st.by || 'owner', 'connected Outlook inbox', 'settings', 0, me.mail || me.userPrincipalName || '', now());
      sync().catch(() => {}); return back();
    } catch (e) { setS(errKey, String(e.message).slice(0, 300)); return back(); }
  });
  app.post('/api/admin/m365/sync', auth, async (req, res) => { if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected.' }); res.json(await sync()); });
  app.post('/api/admin/m365/disconnect', auth, async (req, res) => {
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can disconnect the company inbox.' });
    const sub = getSub(); if (sub && sub.id) { try { await graphWrite('DELETE', '/v1.0/subscriptions/' + encodeURIComponent(sub.id)); } catch (e) { /* already gone, or the token is no longer valid */ } }
    db.prepare("DELETE FROM settings WHERE key IN ('m365_token','m365_subscription','m365_inbox_delta')").run(); logAction(req, 'disconnected Outlook inbox', 'settings', 0, ''); res.json({ ok: true });
  });
  // What the owner's sent mail shows about follow-ups: how many people were written to again, how long the owner waited, and whether they replied.
  app.get('/api/admin/sent-mail/summary', auth, (req, res) => {
    const rows = db.prepare('SELECT to_addr, subject, preview, sent_at FROM sent_messages ORDER BY sent_at ASC').all();
    const byTo = new Map();
    for (const r of rows) { if (!byTo.has(r.to_addr)) byTo.set(r.to_addr, []); byTo.get(r.to_addr).push(r); }
    const replyStmt = db.prepare('SELECT received_at FROM mail_index WHERE from_addr=? ORDER BY received_at ASC');
    let followedUp = 0, replied = 0; const gaps = [], examples = [];
    for (const [addr, list] of byTo) {
      const first = list[0].sent_at;
      if (replyStmt.all(addr).some(x => x.received_at > first)) replied++;
      if (list.length < 2) continue;
      followedUp++;
      for (let i = 1; i < list.length; i++) gaps.push(Math.round((Date.parse(list[i].sent_at) - Date.parse(list[i - 1].sent_at)) / 864e5 * 10) / 10);
      if (examples.length < 10) examples.push({ to: addr, sent_on: list.map(x => x.sent_at.slice(0, 10)), subjects: list.map(x => x.subject), previews: list.slice(1).map(x => String(x.preview || '').slice(0, 200)) });
    }
    const sorted = [...gaps].sort((a, b) => a - b), median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
    res.json({ messages_sent: rows.length, people_written_to: byTo.size, people_written_to_more_than_once: followedUp, people_who_replied: replied, median_days_between_messages: median, gap_days: gaps, examples,
      last_sent_sync: getS('m365_sent_since'),
      // Replies are counted from the sender index, which covers mail back to this date (it fills in a few pages per sync run).
      replies_counted_from: (db.prepare('SELECT MIN(received_at) m FROM mail_index').get() || {}).m || null });
  });
  app.get('/api/admin/inbox', auth, (req, res) => {
    const w = [], a = []; for (const k of ['lead_id', 'customer_id']) if (req.query[k]) { w.push(`${k}=?`); a.push(Number(req.query[k])); }
    // Deleted emails (Email Center Delete) stay hidden here too, so a message moved to Outlook Deleted Items does not come back in this card.
    w.push("id NOT IN (SELECT CAST(SUBSTR(key,4) AS INTEGER) FROM email_deleted WHERE key LIKE 'in-%')");
    res.json({ messages: db.prepare(`SELECT id, from_addr, from_name, subject, preview, received_at, web_link, lead_id, customer_id FROM ${require('./mail-triage').personMail(db)} ${'WHERE ' + w.join(' AND ')} ORDER BY received_at DESC LIMIT 200`).all(...a) });
  });
  // Attachments are read from Outlook when someone asks for them; nothing is copied to the server.
  const inboxGraphId = id => db.prepare('SELECT graph_id FROM inbox_messages WHERE id=?').get(Number(id));
  app.get('/api/admin/inbox/:id/attachments', auth, async (req, res) => {
    const m = inboxGraphId(req.params.id); if (!m) return res.status(404).json({ error: 'Email not found.' });
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const j = await graph('/v1.0/me/messages/' + encodeURIComponent(m.graph_id) + '/attachments?$select=id,name,contentType,size,isInline');
      res.json({ attachments: (j.value || []).filter(a => !a.isInline).map(a => ({ id: a.id, name: a.name || 'attachment', content_type: a.contentType || 'application/octet-stream', size: a.size || 0 })) });
    } catch (e) { res.status(502).json({ error: 'Could not load the attachments: ' + e.message }); }
  });
  app.get('/api/admin/inbox/:id/attachments/:aid', auth, async (req, res) => {
    const m = inboxGraphId(req.params.id); if (!m) return res.status(404).json({ error: 'Email not found.' });
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const a = await graph('/v1.0/me/messages/' + encodeURIComponent(m.graph_id) + '/attachments/' + encodeURIComponent(req.params.aid));
      if (!a.contentBytes) return res.status(415).json({ error: 'This attachment cannot be downloaded here.' });
      const name = String(a.name || 'attachment').replace(/[^\w.\- ]+/g, '_').slice(0, 150) || 'attachment';
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(a.contentBytes, 'base64'));
    } catch (e) { res.status(502).json({ error: 'Could not download the attachment: ' + e.message }); }
  });
  // Attachments of an email in the Email Center (received, or sent from Outlook). Read from Outlook when someone opens them; nothing is copied to the server.
  const emailGraphId = key => {
    const [kind, idRaw] = String(key).split('-'); const id = Number(idRaw);
    if (kind === 'in') { const r = db.prepare('SELECT graph_id FROM inbox_messages WHERE id=?').get(id); return r ? r.graph_id : null; }
    if (kind === 'osent') { const r = db.prepare('SELECT graph_id FROM sent_messages WHERE id=?').get(id); return r ? r.graph_id : null; }
    return null;
  };
  app.get('/api/admin/email-center/:key/attachments', auth, async (req, res) => {
    const gid = emailGraphId(req.params.key);
    if (!gid) return res.json({ attachments: [], note: 'No attachments are kept for this email.' });
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const j = await graph('/v1.0/me/messages/' + encodeURIComponent(gid) + '/attachments?$select=id,name,contentType,size,isInline');
      res.json({ attachments: (j.value || []).filter(a => !a.isInline).map(a => ({ id: a.id, name: a.name || 'attachment', content_type: a.contentType || 'application/octet-stream', size: a.size || 0 })) });
    } catch (e) { res.status(502).json({ error: 'Could not load the attachments: ' + e.message }); }
  });
  app.get('/api/admin/email-center/:key/attachments/:aid', auth, async (req, res) => {
    const gid = emailGraphId(req.params.key);
    if (!gid) return res.status(404).json({ error: 'No attachments are kept for this email.' });
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const a = await graph('/v1.0/me/messages/' + encodeURIComponent(gid) + '/attachments/' + encodeURIComponent(req.params.aid));
      if (!a.contentBytes) return res.status(415).json({ error: 'This attachment cannot be opened here. Open the email in Outlook to see it.' });
      const name = String(a.name || 'attachment').replace(/[^\w.\- ]+/g, '_').slice(0, 150) || 'attachment';
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(a.contentBytes, 'base64'));
    } catch (e) { res.status(502).json({ error: 'Could not open the attachment: ' + e.message }); }
  });
  // Attachments of one Outlook message, by its Outlook id (used for every message in a conversation).
  app.get('/api/admin/outlook/messages/:gid/attachments', auth, async (req, res) => {
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const j = await graph('/v1.0/me/messages/' + encodeURIComponent(req.params.gid) + '/attachments?$select=id,name,contentType,size,isInline');
      res.json({ attachments: (j.value || []).filter(a => !a.isInline).map(a => ({ id: a.id, name: a.name || 'attachment', content_type: a.contentType || 'application/octet-stream', size: a.size || 0 })) });
    } catch (e) { res.status(502).json({ error: 'Could not load the attachments: ' + e.message }); }
  });
  app.get('/api/admin/outlook/messages/:gid/attachments/:aid', auth, async (req, res) => {
    if (!tok()) return res.status(409).json({ error: 'The Outlook inbox is not connected, so attachments cannot be opened.' });
    try {
      const a = await graph('/v1.0/me/messages/' + encodeURIComponent(req.params.gid) + '/attachments/' + encodeURIComponent(req.params.aid));
      if (!a.contentBytes) return res.status(415).json({ error: 'This attachment cannot be opened here. Open the email in Outlook to see it.' });
      const name = String(a.name || 'attachment').replace(/[^\w.\- ]+/g, '_').slice(0, 150) || 'attachment';
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(a.contentBytes, 'base64'));
    } catch (e) { res.status(502).json({ error: 'Could not open the attachment: ' + e.message }); }
  });
  // The whole conversation behind an email in the Email Center, oldest first, with the full text of each message.
  // When Outlook is connected, the conversation is read from Outlook (every message in it, sent or received, as Outlook shows it).
  // The system's own sends that Outlook does not hold are added from the system's record. Without Outlook, the emails the system
  // has with this person are shown, with their first lines only.
  app.get('/api/admin/email-center/:key/thread', auth, async (req, res) => {
    const key = String(req.params.key), kind = key.split('-')[0], id = Number(key.split('-')[1]);
    const lo = s => String(s || '').trim().toLowerCase();
    let addr = '', cid = null;
    if (kind === 'in') { const r = db.prepare('SELECT from_addr, conversation_id FROM inbox_messages WHERE id=?').get(id); if (!r) return res.status(404).json({ error: 'That email was not found.' }); addr = lo(r.from_addr); cid = r.conversation_id; }
    else if (kind === 'osent') { const r = db.prepare('SELECT to_addr, conversation_id FROM sent_messages WHERE id=?').get(id); if (!r) return res.status(404).json({ error: 'That email was not found.' }); addr = lo(r.to_addr); cid = r.conversation_id; }
    else if (kind === 'out') { const r = db.prepare('SELECT to_addr FROM email_log WHERE id=?').get(id); if (!r) return res.status(404).json({ error: 'That email was not found.' }); addr = lo(String(r.to_addr).split(',')[0]); }
    else return res.status(400).json({ error: 'Only received and sent emails have a conversation.' });
    const box = lo((tok() && tok().account) || '');
    let outlook = null, note = '', fromOutlook = false;
    if (cid && tok()) {
      try {
        const j = await graph('/v1.0/me/messages?$top=100&$filter=' + encodeURIComponent("conversationId eq '" + String(cid).replace(/'/g, "''") + "'") + '&$select=id,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,body,hasAttachments,isDraft');
        const names = list => (list || []).map(r => (r.emailAddress || {}).address).filter(Boolean).join(', ');
        outlook = (j.value || []).filter(m => !m.isDraft).map(m => {
          const f = (m.from && m.from.emailAddress) || {}, fa = lo(f.address);
          return { gid: m.id, source: 'outlook', direction: fa === box ? 'out' : 'in', at: m.sentDateTime || m.receivedDateTime, from: f.name || f.address || '', to: names(m.toRecipients), cc: names(m.ccRecipients),
            subject: m.subject || '(no subject)', body: String((m.body && m.body.content) || '').slice(0, 50000), body_complete: true, has_attachments: !!m.hasAttachments };
        });
        fromOutlook = outlook.length > 0;
      } catch (e) { note = 'The full conversation could not be read from Outlook (' + e.message + '). Showing what the system has.'; }
    }
    // Deleted emails stay out of the conversation, whether Outlook still holds them (Deleted Items) or the system does.
    const deletedKeys = new Set(db.prepare('SELECT key FROM email_deleted').all().map(r => r.key));
    const hiddenGids = new Set([
      ...db.prepare("SELECT graph_id FROM inbox_messages WHERE id IN (SELECT CAST(SUBSTR(key,4) AS INTEGER) FROM email_deleted WHERE key LIKE 'in-%')").all().map(r => r.graph_id),
      ...db.prepare("SELECT graph_id FROM sent_messages WHERE id IN (SELECT CAST(SUBSTR(key,7) AS INTEGER) FROM email_deleted WHERE key LIKE 'osent-%')").all().map(r => r.graph_id)
    ]);
    // Our own address (an internal notice) has no person history: only its own conversation is shown, never every notice sent to it.
    const internalAddr = /@brightclean\.net$/i.test(addr);
    if (!outlook || !outlook.length) {
      // Without Outlook's copy: the emails the system has with this person, first lines only.
      outlook = internalAddr ? [] : [
        ...db.prepare('SELECT graph_id, from_addr, from_name, subject, preview, received_at FROM inbox_messages WHERE LOWER(from_addr)=?').all(addr).map(r => ({ gid: r.graph_id, source: 'outlook', direction: 'in', at: r.received_at, from: r.from_name || r.from_addr, to: box, cc: '', subject: r.subject || '(no subject)', body: r.preview || '', body_complete: false, has_attachments: false })),
        ...db.prepare('SELECT graph_id, to_addr, subject, preview, sent_at FROM sent_messages WHERE LOWER(to_addr)=?').all(addr).map(r => ({ gid: r.graph_id, source: 'outlook', direction: 'out', at: r.sent_at, from: box, to: r.to_addr, cc: '', subject: r.subject || '(no subject)', body: r.preview || '', body_complete: false, has_attachments: false }))
      ];
    }
    outlook = outlook.filter(o => !hiddenGids.has(o.gid));
    // The system's own sends are shown unless Outlook already holds the same message (same subject, same person, within two hours).
    const system = (internalAddr ? [] : db.prepare('SELECT id, to_addr, subject, body, created_at FROM email_log WHERE LOWER(to_addr)=? ORDER BY created_at DESC LIMIT 100').all(addr))
      .filter(s => !deletedKeys.has('out-' + s.id))
      .filter(s => !outlook.some(o => o.direction === 'out' && lo(o.subject) === lo(s.subject) && Math.abs(Date.parse(o.at) - Date.parse(s.created_at)) < 2 * 36e5))
      .map(s => ({ key: 'out-' + s.id, source: 'system', direction: 'out', at: s.created_at, from: 'Bright Clean', to: s.to_addr, cc: '', subject: s.subject || '(no subject)', body: String(s.body || '').slice(0, 50000), body_complete: true, has_attachments: false }));
    const messages = [...outlook, ...system].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    res.json({ address: addr, source: fromOutlook ? 'outlook' : 'system', note, messages });
  });
  ctx.m365Sync = sync;
  // For the mailer and the Email Center: send from Outlook when connected, move mail to Deleted Items, and report the granted permissions.
  app.locals.outlookSend = outlookSend;
  app.locals.outlookMove = outlookMove;
  app.locals.outlookSetRead = outlookSetRead;
  app.locals.outlookConnected = () => !!tok();
  app.locals.outlookPermissionMissing = permissionMissing;
  // The connected Outlook mailbox address, or null when it was not recorded (the sign-in stores 'connected' then).
  app.locals.outlookAccount = () => { const t = tok(); return t && t.account && t.account !== 'connected' ? String(t.account) : null; };
  // The owner's own mailbox is shown only to the owner. The Email Center asks here.
  app.locals.isOwnerRequest = req => roleOf(req) === 'owner';
};

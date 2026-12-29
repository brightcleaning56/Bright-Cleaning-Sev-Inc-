// Checks the owner's own mailbox: a read-only copy that never sends, moves, deletes, writes to Outlook or triggers anything.
// Microsoft Graph is mocked (no real mail is read or changed). The company inbox connection must stay untouched.
// Run: node tests/owner-mailbox-test.js
const assert = require('assert');
const crypto = require('crypto');
process.env.JWT_SECRET = 'owner-mailbox-test-secret';
process.env.MS365_CLIENT_ID = 'test-client';
process.env.MS365_CLIENT_SECRET = 'test-secret';
process.env.MS365_TENANT_ID = 'tenant1';
process.env.MS365_GRAPH_BASE = 'https://graph.test';
process.env.MS365_SYNC_MS = '999999999';
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT);
  CREATE TABLE admin_users(email TEXT, name TEXT, role TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, created_at TEXT);
`);

// The company inbox is connected too. The owner mailbox must never touch this token.
const key = crypto.createHash('sha256').update(process.env.JWT_SECRET + '|m365').digest();
const enc = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
const companyToken = enc({ at: 'AT-company', rt: 'RT-company', exp: Date.now() + 3600e3, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.Read Mail.Send Mail.ReadWrite' });
db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('m365_token', companyToken, new Date().toISOString());

// Mock of Microsoft Graph and the token endpoint. Every call is recorded so the test can prove what was (not) sent.
const calls = [];
const state = { ownerMail: [], tokenScopes: [], refreshFails: false };
const ok = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json });
const when = '2026-12-29T14:00:00Z';
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = (opts.method || 'GET').toUpperCase();
  calls.push({ method, u, body: opts.body });
  if (u.includes('/oauth2/v2.0/token')) {
    const form = new URLSearchParams(String(opts.body || ''));
    state.tokenScopes.push(form.get('scope'));
    if (state.refreshFails) return ok(400, { error: 'invalid_grant', error_description: 'AADSTS65001: consent missing' });
    return ok(200, { access_token: 'OAT-new', refresh_token: 'ORT-2', expires_in: 3600, scope: 'offline_access User.Read Mail.Read' });
  }
  if (!u.startsWith('https://graph.test/')) return ok(404, { error: { message: 'unexpected host ' + u } });
  if (method === 'GET' && u.endsWith('/v1.0/me')) return ok(200, { mail: 'owner@brightclean.net' });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages/delta')) return ok(200, { value: [], '@odata.deltaLink': 'https://graph.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=X' });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages')) return ok(200, { value: state.ownerMail.map(m => ({ ...m })) });
  // Company inbox: nothing new, the company connection is not under test here.
  if (method === 'GET' && u.includes('/mailFolders/sentitems/messages')) return ok(200, { value: [] });
  return ok(404, { error: { message: 'unexpected ' + method + ' ' + u } });
};

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes['GET ' + p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const res = () => { const r = { code: 200, body: null, redirected: null }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; r.type = () => r; r.send = b => { r.body = b; return r; }; r.redirect = u => { r.redirected = u; return r; }; return r; };
const owner = { user: { email: 'owner@test' } }, staff = { user: { email: 'staff@test' } };
const writes = () => calls.filter(c => c.method !== 'GET' && !c.u.includes('/oauth2/v2.0/token'));

(async () => {
  require('../m365')(app, { db, auth, logAction: () => {}, adminEmail: 'owner@test' });

  // 1. Only the owner can connect the owner mailbox. The sign-in asks only for read access.
  const denied = res(); await routes['POST /api/admin/m365/owner/connect']({ ...staff }, denied);
  assert.strictEqual(denied.code, 403, 'staff cannot connect the owner mailbox');
  const conn = res(); await routes['POST /api/admin/m365/owner/connect']({ ...owner }, conn);
  assert.ok(conn.body && conn.body.url, 'owner gets a Microsoft sign-in link');
  const authUrl = new URL(conn.body.url);
  assert.ok(!/Mail\.Send|Mail\.ReadWrite/.test(authUrl.searchParams.get('scope')), 'owner sign-in asks only for read access');
  const st = authUrl.searchParams.get('state');
  console.log('PASS owner connect is owner-only and read-only');

  // 2. The callback stores the owner's own token and leaves the company inbox token alone.
  const cb = res(); await routes['GET /api/m365/callback']({ query: { state: st, code: 'c1' } }, cb);
  assert.ok(cb.redirected && cb.redirected.startsWith('/admin/'), 'callback returns to settings');
  const stored = db.prepare("SELECT value FROM settings WHERE key='m365_token_owner'").get();
  assert.ok(stored, 'owner token stored');
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key='m365_token'").get().value, companyToken, 'company token unchanged');
  console.log('PASS owner callback stores its own token, company token untouched');

  // 3. The owner's mailbox syncs read-only: rows in owner_mail, nothing in the company tables, no Graph writes.
  // The callback starts a first sync on its own (it finds nothing yet); wait for it before the explicit sync below.
  await new Promise(r => setTimeout(r, 300));
  state.ownerMail = [
    { id: 'o-1', subject: 'Dentist appointment', from: { emailAddress: { address: 'clinic@example.test', name: 'Clinic' } }, receivedDateTime: when, bodyPreview: 'Reminder', conversationId: 'oc1', webLink: 'https://outlook.test/o1', isRead: false },
    { id: 'o-2', subject: 'Lunch?', from: { emailAddress: { address: 'friend@example.test', name: 'Friend' } }, receivedDateTime: when, bodyPreview: 'Free Tuesday?', conversationId: 'oc2', webLink: 'https://outlook.test/o2', isRead: true }];
  const s1 = await new Promise(resolve => routes['POST /api/admin/m365/owner/sync']({ ...owner }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.strictEqual(s1.added, 2, 'two owner messages copied');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM owner_mail').get().n, 2);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM owner_mail WHERE is_read=0').get().n, 1, 'one unread');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM email_log').get().n, 0, 'no customer email is sent');
  assert.strictEqual(writes().length, 0, 'the owner mailbox makes no Outlook changes (no writes of any kind)');
  console.log('PASS owner sync copies read-only, with no writes and no automation');

  // 4. Read state changes made in Outlook show up on the next sync.
  state.ownerMail[0].isRead = true;
  await new Promise(resolve => routes['POST /api/admin/m365/owner/sync']({ ...owner }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM owner_mail WHERE is_read=0').get().n, 0, 'read in Outlook shows read here');
  console.log('PASS Outlook read state flows into the owner copy');

  // 5. A message moved or deleted in Outlook is hidden here too (only after every page was read).
  state.ownerMail = state.ownerMail.filter(m => m.id !== 'o-2');
  await new Promise(resolve => routes['POST /api/admin/m365/owner/sync']({ ...owner }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM owner_mail').get().n, 1, 'moved message hidden');
  console.log('PASS mail removed in Outlook is hidden in the owner copy');

  // 6. The list and status are owner-only.
  const listStaff = res(); await routes['GET /api/admin/owner-mail']({ ...staff }, listStaff);
  assert.strictEqual(listStaff.code, 403, 'staff cannot read the owner mailbox');
  const list = res(); await routes['GET /api/admin/owner-mail']({ ...owner }, list);
  assert.strictEqual(list.body.connected, true);
  assert.strictEqual(list.body.messages.length, 1);
  assert.strictEqual(list.body.unread, 0);
  const status = res(); await routes['GET /api/admin/m365/owner/status']({ ...owner }, status);
  assert.strictEqual(status.body.connected, true);
  assert.strictEqual(status.body.account, 'owner@brightclean.net');
  console.log('PASS owner list and status are owner-only and correct');

  // 7. Token refresh asks only for the scope that was granted, so an unconsented scope cannot stop the sync.
  db.prepare("UPDATE settings SET value=? WHERE key='m365_token_owner'").run(enc({ at: 'OAT-old', rt: 'ORT-1', exp: Date.now() - 1000, account: 'owner@brightclean.net', scope: 'offline_access User.Read Mail.Read' }));
  state.tokenScopes = [];
  await new Promise(resolve => routes['POST /api/admin/m365/owner/sync']({ ...owner }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.deepStrictEqual(state.tokenScopes, ['offline_access User.Read Mail.Read'], 'refresh uses the granted scope only');
  console.log('PASS owner refresh uses only the granted scope');

  // 7b. The Email Center shows the owner's copy to the owner only, as its own mailbox, never in company counts.
  require('../emailcenter')(app, { db, auth, getMailer: () => null });
  const ecOwner = res(); await routes['GET /api/admin/email-center'](owner, ecOwner);
  const ownMsgs = ecOwner.body.messages.filter(m => m.own);
  assert.strictEqual(ownMsgs.length, 1, 'owner sees the owner copy in the Email Center');
  assert.strictEqual(ownMsgs[0].category, 'Owner mailbox');
  assert.strictEqual(ecOwner.body.counts['Owner mailbox'], 1);
  assert.strictEqual(ecOwner.body.counts['Inbox'], 0, 'owner copy is not company inbox mail');
  assert.strictEqual(ecOwner.body.counts['All'], 0, 'owner copy is not in All');
  assert.strictEqual(ecOwner.body.unread['Owner mailbox'], 0, 'the one message is already read in Outlook');
  assert.ok(ecOwner.body.mailboxes.includes('Owner mailbox'));
  const ecStaff = res(); await routes['GET /api/admin/email-center'](staff, ecStaff);
  assert.strictEqual(ecStaff.body.messages.filter(m => m.own).length, 0, 'staff never see the owner copy');
  assert.strictEqual(ecStaff.body.counts['Owner mailbox'], 0);
  const det = res(); await routes['GET /api/admin/email-center/:key']({ params: { key: ownMsgs[0].key }, user: { email: 'owner@test' } }, det);
  assert.strictEqual(det.body.message.own, true);
  assert.strictEqual(det.body.message.web_link, 'https://outlook.test/o1');
  const detStaff = res(); await routes['GET /api/admin/email-center/:key']({ params: { key: ownMsgs[0].key }, user: { email: 'staff@test' } }, detStaff);
  assert.strictEqual(detStaff.code, 404, 'staff cannot open the owner copy');
  console.log('PASS Email Center shows the owner copy to the owner only, as its own mailbox');

  // 8. A failed sync reports the error for the owner mailbox and never touches the company error.
  state.refreshFails = true;
  db.prepare("UPDATE settings SET value=? WHERE key='m365_token_owner'").run(enc({ at: 'OAT-old', rt: 'ORT-1', exp: Date.now() - 1000, account: 'owner@brightclean.net', scope: 'offline_access User.Read Mail.Read' }));
  const failed = await new Promise(resolve => routes['POST /api/admin/m365/owner/sync']({ ...owner }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.ok(failed.error, 'the failure is reported');
  assert.ok(db.prepare("SELECT value FROM settings WHERE key='m365_owner_last_error'").get().value.includes('AADSTS65001'));
  const companyErr = db.prepare("SELECT value FROM settings WHERE key='m365_last_error'").get();
  assert.ok(!companyErr || !companyErr.value, 'company error untouched');
  state.refreshFails = false;
  console.log('PASS owner sync failure is reported separately');

  // 9. Disconnect removes the owner token and copy only; the company inbox stays connected.
  const dis = res(); await routes['POST /api/admin/m365/owner/disconnect']({ ...staff }, dis);
  assert.strictEqual(dis.code, 403, 'staff cannot disconnect the owner mailbox');
  await routes['POST /api/admin/m365/owner/disconnect']({ ...owner }, res());
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key='m365_token_owner'").get(), undefined, 'owner token removed');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM owner_mail').get().n, 0, 'owner copy removed');
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key='m365_token'").get().value, companyToken, 'company inbox still connected');
  console.log('PASS disconnect removes only the owner mailbox');

  console.log('owner-mailbox-test: PASS');
  process.exit(0);
})().catch(e => { console.error('owner-mailbox-test FAILED:', e); process.exit(1); });

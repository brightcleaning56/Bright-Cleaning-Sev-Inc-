// Restart during sync: if the process stops partway through an Outlook inbox sync, the next sync must not duplicate mail
// and must still bring the inbox up to date. Mocked Microsoft Graph and an in-memory database; no mail is sent or moved.
// Run: node tests/restart-sync-test.js
const assert = require('assert');
const crypto = require('crypto');
process.env.JWT_SECRET = 'restart-sync-test-secret';
process.env.MS365_CLIENT_ID = 'test-client';
process.env.MS365_CLIENT_SECRET = 'test-secret';
process.env.MS365_TENANT_ID = 'tenant1';
process.env.MS365_GRAPH_BASE = 'https://graph.test';
process.env.MS365_SYNC_MS = '999999999';
process.env.MS365_NOTIFY_DEBOUNCE_MS = '0';
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE admin_users(email TEXT, name TEXT, role TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, created_at TEXT);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`);
const key = crypto.createHash('sha256').update(process.env.JWT_SECRET + '|m365').digest();
const enc = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('m365_token', enc({ at: 'AT-test', rt: 'RT', exp: Date.now() + 3600e3, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.Read Mail.ReadWrite Mail.Send' }), new Date().toISOString());

const inboxMessages = [
  { id: 'g-in-1', subject: 'Schedule question', from: { emailAddress: { address: 'ana@client.test', name: 'Ana Client' } }, receivedDateTime: '2026-12-30T08:00:00Z', bodyPreview: 'When can you start?', conversationId: 'c1', webLink: 'https://outlook.test/1', isRead: false },
  { id: 'g-in-2', subject: 'Quote request', from: { emailAddress: { address: 'bo@client.test', name: 'Bo Client' } }, receivedDateTime: '2026-12-30T09:00:00Z', bodyPreview: 'Can you quote a clean?', conversationId: 'c2', webLink: 'https://outlook.test/2', isRead: false },
];
const state = { listStatus: 200 };
const ok = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json, text: async () => JSON.stringify(json) });
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = (opts.method || 'GET').toUpperCase();
  if (u.includes('/oauth2/v2.0/token')) return ok(200, { access_token: 'AT-new', refresh_token: 'RT2', expires_in: 3600 });
  if (!u.startsWith('https://graph.test/')) return ok(404, { error: { message: 'unexpected host' } });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages/delta')) return ok(200, { value: [], '@odata.deltaLink': 'https://graph.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=D2' });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages') && u.includes('$select=id,subject')) return state.listStatus === 200 ? ok(200, { value: inboxMessages }) : ok(state.listStatus, { error: { message: 'Outlook is busy' } });
  if (method === 'GET' && u.includes('/mailFolders/sentitems/messages')) return ok(200, { value: [] });
  return ok(404, { error: { message: 'unexpected ' + method + ' ' + u } });
};

const routes = {};
const app = { locals: {}, get: () => {}, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const runSync = async () => { let out = null; await routes['POST /api/admin/m365/sync']({}, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; };
const count = () => db.prepare('SELECT COUNT(*) n FROM inbox_messages').get().n;
const countOf = gid => db.prepare('SELECT COUNT(*) n FROM inbox_messages WHERE graph_id=?').get(gid).n;
const cursor = () => (db.prepare("SELECT value FROM settings WHERE key='m365_last_received'").get() || {}).value || null;
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

(async () => {
  require('../m365')(app, { db, auth, logAction: () => {}, adminEmail: 'owner@test' });
  require('../emailsuppress').ensure(db);

  await check('a restarted sync does not duplicate mail the earlier run already stored', async () => {
    // The earlier run stored the first message, then the process stopped before it moved its place forward.
    db.prepare('INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,created_at,is_read) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('g-in-1', 'ana@client.test', 'Ana Client', 'Schedule question', 'When can you start?', '2026-12-30T08:00:00Z', 'c1', new Date().toISOString(), 0);
    assert.strictEqual(cursor(), null, 'the place was not saved before the stop');
    const out = await runSync();
    assert.notStrictEqual(out && out.skipped, true, 'the sync ran');
    assert.strictEqual(countOf('g-in-1'), 1, 'the stored message is not added twice');
    assert.strictEqual(countOf('g-in-2'), 1, 'the message that was missing is added');
  });

  await check('the place is saved after the sync, at the newest message', async () => {
    assert.strictEqual(cursor(), '2026-12-30T09:00:00Z');
  });

  await check('a sync run again adds nothing', async () => {
    const before = count();
    await runSync();
    assert.strictEqual(count(), before, 'no new rows on the second run');
  });

  await check('a sync that fails leaves the place where it was, and the next good run catches up', async () => {
    db.prepare('DELETE FROM inbox_messages').run();
    db.prepare("DELETE FROM settings WHERE key='m365_last_received'").run();
    state.listStatus = 503;
    const failed = await runSync();
    assert.strictEqual(cursor(), null, 'a failed run does not move the place');
    assert.strictEqual(count(), 0, 'a failed run stores nothing');
    state.listStatus = 200;
    await runSync();
    assert.strictEqual(countOf('g-in-1'), 1);
    assert.strictEqual(countOf('g-in-2'), 1);
    assert.strictEqual(cursor(), '2026-12-30T09:00:00Z');
  });

  console.log(`${results.filter(x => x === 'PASS').length} passed, ${results.filter(x => x === 'FAIL').length} failed`);
  process.exit(results.includes('FAIL') ? 1 : 0);
})();

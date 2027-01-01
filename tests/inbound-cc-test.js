// Inbound CC: an Outlook inbox message stores who was copied on it (cc_addr), lower case and comma-separated.
// The sync asks Graph for ccRecipients. A message with no copies stores an empty value. Mocked Graph; no mail is read for real.
// Run: node tests/inbound-cc-test.js
const assert = require('assert');
const crypto = require('crypto');
process.env.JWT_SECRET = 'inbound-cc-test-secret';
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
db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('m365_token', enc({ at: 'AT-test', rt: 'RT', exp: Date.now() + 3600e3, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.Read' }), new Date().toISOString());

const inboxMessages = [
  { id: 'g-cc-1', subject: 'Two copies', from: { emailAddress: { address: 'ana@client.test', name: 'Ana Client' } }, receivedDateTime: '2027-01-01T08:00:00Z', bodyPreview: 'hi', conversationId: 'c1', webLink: 'https://outlook.test/1', isRead: false,
    ccRecipients: [{ emailAddress: { address: 'Bo@Client.test', name: 'Bo' } }, { emailAddress: { address: 'cy@client.test', name: 'Cy' } }] },
  { id: 'g-cc-2', subject: 'No copies', from: { emailAddress: { address: 'ana@client.test', name: 'Ana Client' } }, receivedDateTime: '2027-01-01T09:00:00Z', bodyPreview: 'hello', conversationId: 'c2', webLink: 'https://outlook.test/2', isRead: true, ccRecipients: [] },
];
const seenSelects = [];
const ok = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json, text: async () => JSON.stringify(json) });
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = (opts.method || 'GET').toUpperCase();
  if (u.includes('/oauth2/v2.0/token')) return ok(200, { access_token: 'AT-new', refresh_token: 'RT2', expires_in: 3600 });
  if (!u.startsWith('https://graph.test/')) return ok(404, { error: { message: 'unexpected host' } });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages/delta')) return ok(200, { value: [], '@odata.deltaLink': 'https://graph.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=D1' });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages') && u.includes('$select=id,subject')) { seenSelects.push(u); return ok(200, { value: inboxMessages }); }
  if (method === 'GET' && u.includes('/mailFolders/sentitems/messages')) return ok(200, { value: [] });
  return ok(404, { error: { message: 'unexpected ' + method + ' ' + u } });
};

const routes = {};
const app = { locals: {}, get: () => {}, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const runSync = async () => { let out = null; await routes['POST /api/admin/m365/sync']({}, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; };
const row = gid => db.prepare('SELECT cc_addr FROM inbox_messages WHERE graph_id=?').get(gid);
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

(async () => {
  require('../m365')(app, { db, auth, logAction: () => {}, adminEmail: 'owner@test' });
  require('../emailsuppress').ensure(db);

  await check('the inbox sync asks Graph for the copied recipients', async () => {
    await runSync();
    assert.ok(seenSelects.length > 0, 'the inbox list was requested');
    assert.ok(seenSelects.every(u => u.includes('ccRecipients')), 'ccRecipients is in $select');
  });

  await check('a message with two copies stores both, lower case, comma-separated', async () => {
    assert.strictEqual(row('g-cc-1').cc_addr, 'bo@client.test, cy@client.test');
  });

  await check('a message with no copies stores an empty value', async () => {
    assert.strictEqual(row('g-cc-2').cc_addr, '');
  });

  await check('the message body and sender are still stored as before', async () => {
    const r = db.prepare('SELECT from_addr, subject, is_read FROM inbox_messages WHERE graph_id=?').get('g-cc-1');
    assert.deepStrictEqual({ ...r }, { from_addr: 'ana@client.test', subject: 'Two copies', is_read: 0 });
  });

  console.log(`${results.filter(x => x === 'PASS').length} passed, ${results.filter(x => x === 'FAIL').length} failed`);
  process.exit(results.includes('FAIL') ? 1 : 0);
})();

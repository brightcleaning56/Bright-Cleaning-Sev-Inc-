// Email Phase 3 (items 2, 3, 4, 5, 7): stable Outlook ids after a move, Graph retries on 429/503, bounced sends show Bounced,
// a conversation that needs a reply counts once, and a send the provider accepted (no delivery yet) shows Accepted by provider.
// Mocked Microsoft Graph and an in-memory database; no mail is sent or moved. Run: node tests/email-phase3-test.js
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
process.env.JWT_SECRET = 'email-phase3-test-secret';
process.env.MS365_CLIENT_ID = 'test-client';
process.env.MS365_CLIENT_SECRET = 'test-secret';
process.env.MS365_TENANT_ID = 'tenant1';
process.env.MS365_GRAPH_BASE = 'https://graph.test';
process.env.MS365_SYNC_MS = '999999999';

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE admin_users(email TEXT, name TEXT, role TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER, kind TEXT, created_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT, lead_id INTEGER);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, lead_id INTEGER, customer_id INTEGER, conversation_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT, triage TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);

// ---- Items 4, 5, 7: Email Center rows and counts ----
const routes = {};
const eapp = { locals: {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: () => {}, delete: () => {}, put: () => {}, patch: () => {} };
require(path.join(root, 'emailcenter.js'))(eapp, { db, auth: (req, res, next) => next && next(), getMailer: () => null });
const center = () => { let out = null; routes['/api/admin/email-center']({}, { json: d => { out = d; } }); return out; };
const byKey = (c, k) => c.messages.find(m => m.key === k);
let gid = 0;
const inbound = (from, at, conversation = null) => {
  gid += 1;
  return db.prepare('INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,created_at,triage) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('in' + gid, from, 'Name', 'Question', 'preview', at, conversation, at, 'person').lastInsertRowid;
};
const sysSend = (to, at, extra = {}) => {
  gid += 1;
  return db.prepare('INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id,bounced_at,delivered_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(to, 'Quote ' + gid, 'body', 'sent', at, extra.provider === false ? null : 'pid' + gid, extra.bounced_at || null, extra.delivered_at || null).lastInsertRowid;
};

const results = [];
const check = (name, fn) => { try { fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

const bouncedId = sysSend('bounced@client.test', '2026-12-29T10:00:00Z', { bounced_at: '2026-12-29T10:05:00Z' });
const acceptedId = sysSend('accepted@client.test', '2026-12-29T11:00:00Z');
const deliveredId = sysSend('delivered@client.test', '2026-12-29T12:00:00Z', { delivered_at: '2026-12-29T12:01:00Z' });
inbound('thread@client.test', '2026-12-30T08:00:00Z', 'conv-a');
inbound('thread@client.test', '2026-12-30T09:00:00Z', 'conv-a');
inbound('thread@client.test', '2026-12-30T10:00:00Z', 'conv-a');
inbound('solo@client.test', '2026-12-30T11:00:00Z', null);
const c0 = center();

check('A bounced send shows Bounced, not No reply yet (item 4)', () => {
  const r = byKey(c0, 'out-' + bouncedId);
  assert.strictEqual(r.delivery, 'Bounced');
  assert.strictEqual(r.reply, 'Bounced');
  assert.strictEqual(c0.counts['Awaiting customer'], 2, 'only the accepted and delivered sends await a reply; the bounced one does not: got ' + c0.counts['Awaiting customer']);
});

check('A send the provider accepted, with no delivery yet, shows Accepted by provider (item 7)', () => {
  assert.strictEqual(byKey(c0, 'out-' + acceptedId).delivery, 'Accepted by provider');
  assert.strictEqual(byKey(c0, 'out-' + deliveredId).delivery, 'Delivered', 'a delivered send still shows Delivered');
});

check('Three messages in one conversation that need a reply count as one (item 5)', () => {
  assert.strictEqual(c0.messages.filter(m => m.reply === 'Needs reply' && m.from === 'Name' && m.to === 'Bright Clean').length, 4, 'four rows still need a reply in total');
  assert.strictEqual(c0.counts['Needs reply'], 2, 'the three-message thread is 1, the solo sender is 1: got ' + c0.counts['Needs reply']);
});

check('Answering the conversation clears its one Needs reply', () => {
  sysSend('thread@client.test', '2026-12-30T12:00:00Z');
  const c = center();
  assert.strictEqual(c.counts['Needs reply'], 1, 'only the solo sender is left: got ' + c.counts['Needs reply']);
});

// ---- Items 2 and 3: Outlook ids after a move, and Graph retries ----
const crypto2 = crypto;
const key = crypto2.createHash('sha256').update(process.env.JWT_SECRET + '|m365').digest();
const enc = obj => { const iv = crypto2.randomBytes(12), c = crypto2.createCipheriv('aes-256-gcm', key, iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('m365_token', enc({ at: 'AT-test', rt: 'RT', exp: Date.now() + 3600e3, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.ReadWrite Mail.Send' }), new Date().toISOString());
db.prepare("INSERT INTO inbox_messages(id,graph_id,from_addr,subject,received_at,created_at,triage) VALUES(900,'g-move-1','ana@client.test','Move me',?,?,'person')").run(new Date().toISOString(), new Date().toISOString());

const calls = [];
const plan = { move: [], get: [] };
const okRes = (status, json, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: n => headers[String(n).toLowerCase()] || null }, json: async () => json });
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = (opts.method || 'GET').toUpperCase();
  calls.push({ method, u, at: Date.now() });
  if (u.includes('/oauth2/v2.0/token')) return okRes(200, { access_token: 'AT-new', refresh_token: 'RT2', expires_in: 3600 });
  if (method === 'POST' && u.endsWith('/move')) return okRes(200, { id: 'g-moved-NEW' });
  if (method === 'GET' && u.includes('/v1.0/me/messages/')) {
    const next = plan.get.shift();
    if (next) return okRes(next.status, { error: { message: 'busy' } }, next.headers || {});
    return okRes(200, { id: 'ok-read' });
  }
  return okRes(404, { error: { message: 'unexpected ' + method + ' ' + u } });
};
const realSetTimeout = global.setTimeout;

(async () => {
  require(path.join(root, 'm365.js'))(eapp, { db, auth: (req, res, next) => next && next(), logAction: () => {}, adminEmail: 'owner@test' });
  const L = eapp.locals;

  await (async () => {
    try {
      await L.outlookMove('g-move-1');
      assert.strictEqual(db.prepare('SELECT graph_id FROM inbox_messages WHERE id=900').get().graph_id, 'g-moved-NEW', 'the local copy keeps the id Outlook returned');
      assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM inbox_messages WHERE graph_id='g-move-1'").get().n, 0, 'the old id no longer resolves');
      results.push('PASS'); console.log('PASS  A moved message keeps the new Outlook id (item 2)');
    } catch (e) { results.push('FAIL'); console.log('FAIL  A moved message keeps the new Outlook id (item 2) -> ' + e.message.split('\n')[0]); }
  })();

  await (async () => {
    try {
      plan.get = [{ status: 429, headers: { 'retry-after': '1' } }];
      calls.length = 0;
      const t0 = Date.now();
      const out = await L.m365Graph('/v1.0/me/messages/x');
      assert.strictEqual(out.id, 'ok-read');
      assert.strictEqual(calls.filter(c => c.u.includes('/messages/x')).length, 2, 'one retry after the 429');
      assert.ok(Date.now() - t0 >= 900, 'waited the Retry-After delay');
      results.push('PASS'); console.log('PASS  A 429 is retried after Retry-After, then succeeds (item 3)');
    } catch (e) { results.push('FAIL'); console.log('FAIL  A 429 is retried after Retry-After, then succeeds (item 3) -> ' + e.message.split('\n')[0]); }
  })();

  await (async () => {
    try {
      plan.get = [{ status: 503 }, { status: 503 }, { status: 503 }];
      calls.length = 0;
      let err = null;
      try { await L.m365Graph('/v1.0/me/messages/y'); } catch (e) { err = e; }
      assert.ok(err && err.status === 503, 'the last answer is reported');
      assert.strictEqual(calls.filter(c => c.u.includes('/messages/y')).length, 3, 'at most two retries');
      results.push('PASS'); console.log('PASS  Repeated 503 stops after two retries and reports the failure (item 3)');
    } catch (e) { results.push('FAIL'); console.log('FAIL  Repeated 503 stops after two retries and reports the failure (item 3) -> ' + e.message.split('\n')[0]); }
  })();

  const failed = results.filter(x => x === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

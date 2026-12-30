// Email Center counters, checked against the rows they are computed from. Run: node tests/email-counts-test.js
// Definitions (the owner's spec):
//   Sent: messages that were sent successfully (not failed, not bounced).
//   Failed: messages that failed to send or bounced.
//   Inbox: every received customer or lead message, with no cap on the count.
//   Needs reply: external inbound mail with no reply sent after it.
//   Answered: inbound mail that we replied to (same conversation when known, otherwise same address).
//   Awaiting customer: our outbound mail with no reply from the customer yet.
//   Completed: inbound mail that is answered and no longer needs an action.
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, lead_id INTEGER, customer_id INTEGER, conversation_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT, lead_id INTEGER);
`);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: () => {}, delete: () => {}, put: () => {}, patch: () => {} };
require(path.join(root, 'emailcenter.js'))(app, { db, auth: (req, res, next) => next && next(), getMailer: () => null });
const center = () => { let out = null; routes['/api/admin/email-center']({}, { json: d => { out = d; } }); return out; };

let gid = 0;
const inbound = (from, at, conversation = null, subject = 'Hello', id = null) => {
  gid += 1;
  return db.prepare('INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,created_at,triage) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('in' + gid, from, 'Name', subject, 'preview text', at, conversation, at, 'person').lastInsertRowid;
};
const replyOut = (to, at, conversation = null) => {
  gid += 1;
  return db.prepare('INSERT INTO sent_messages(graph_id,to_addr,subject,preview,sent_at,conversation_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('out' + gid, to, 'Re: Hello', 'reply', at, conversation, at).lastInsertRowid;
};
const sysSend = (to, status, at, extra = {}) => {
  gid += 1;
  return db.prepare('INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id,bounced_at,delivered_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(to, 'Quote ' + gid, 'body', status, at, 'pid' + gid, extra.bounced_at || null, extra.delivered_at || null).lastInsertRowid;
};

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. Failed and bounced sends are not "Sent"; they are "Failed".
ok('failed and bounced sends are counted as Failed, not Sent', () => {
  sysSend('a@x.test', 'sent', '2026-12-01T10:00:00Z', { delivered_at: '2026-12-01T10:01:00Z' });
  sysSend('b@x.test', 'failed', '2026-12-01T10:00:00Z');
  sysSend('c@x.test', 'sent', '2026-12-01T10:00:00Z', { bounced_at: '2026-12-01T11:00:00Z' });
  const c = center().counts;
  assert.strictEqual(c.Sent, 1, 'only the successful send is Sent');
  assert.strictEqual(c.Failed, 2, 'the failed and the bounced send are Failed');
});

// 2. The Inbox total is not capped at the newest 500 rows.
ok('the Inbox total counts every received message, not just the newest 500', () => {
  for (let i = 0; i < 520; i++) inbound('bulk' + i + '@cust.test', '2026-11-' + String(1 + (i % 28)).padStart(2, '0') + 'T08:00:00Z');
  assert.strictEqual(center().counts.Inbox, 520, 'all 520 bulk messages are counted, not the newest 500');
});

// 3. A reply in the same conversation answers that message only; the other message from the same address still needs reply.
ok('a reply answers its own conversation, not every message from the same address', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  const first = inbound('pat@cust.test', '2026-12-10T09:00:00Z', 'conv-A', 'Kitchen');
  const second = inbound('pat@cust.test', '2026-12-11T09:00:00Z', 'conv-B', 'Bathroom');
  replyOut('pat@cust.test', '2026-12-12T09:00:00Z', 'conv-A');
  const rows = center().messages.filter(m => m.source === 'mailbox');
  const byId = id => rows.find(m => m.id === id);
  assert.strictEqual(byId(first).reply, 'Answered', 'conversation A was answered');
  assert.strictEqual(byId(second).reply, 'Needs reply', 'conversation B still needs a reply');
});

// 4. A reply with no conversation id still answers by address (the older rule, kept when the thread is unknown).
ok('a reply with no conversation id answers by address', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  const m = inbound('lee@cust.test', '2026-12-10T09:00:00Z', null, 'Quote');
  replyOut('lee@cust.test', '2026-12-11T09:00:00Z', null);
  assert.strictEqual(center().messages.find(x => x.id === m && x.source === 'mailbox').reply, 'Answered');
});

// 5. Needs reply and Answered count from the same rows, so they add up to the external inbound total.
ok('Needs reply and Answered add up to the external inbound total', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  inbound('p1@cust.test', '2026-12-10T09:00:00Z', 'c1');
  inbound('p2@cust.test', '2026-12-10T09:00:00Z', 'c2');
  replyOut('p1@cust.test', '2026-12-11T09:00:00Z', 'c1');
  const c = center().counts;
  assert.strictEqual(c['Needs reply'], 1);
  assert.strictEqual(c.Replied, 1);
  assert.strictEqual(c['Needs reply'] + c.Replied, c.Inbox);
});

// 6. Awaiting customer: our outbound mail with no reply from the customer yet.
ok('Awaiting customer counts our outbound mail with no customer reply yet', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  db.prepare('DELETE FROM email_log').run();
  sysSend('quiet@cust.test', 'sent', '2026-12-10T09:00:00Z', { delivered_at: '2026-12-10T09:01:00Z' });
  assert.strictEqual(center().counts['Awaiting customer'], 1);
});

// 7. Completed: answered inbound mail (no action left).
ok('Completed counts answered inbound mail', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  db.prepare('DELETE FROM email_log').run();
  inbound('done@cust.test', '2026-12-10T09:00:00Z', 'cd');
  replyOut('done@cust.test', '2026-12-11T09:00:00Z', 'cd');
  assert.strictEqual(center().counts.Completed, 1);
});

// 8. Internal mail never counts as needing a reply.
ok('internal mail is never Needs reply', () => {
  db.prepare('DELETE FROM inbox_messages').run();
  db.prepare('DELETE FROM sent_messages').run();
  db.prepare('DELETE FROM email_log').run();
  inbound('office@brightclean.net', '2026-12-10T09:00:00Z', 'int');
  assert.strictEqual(center().counts['Needs reply'], 0);
});

console.log(`\n${pass} PASS`);

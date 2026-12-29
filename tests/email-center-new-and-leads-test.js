// Checks the Email Center's lead and unread rules: only a real lead record is a Lead inquiry, other mail goes to Other,
// and opening a received email takes it out of the new count.
// Run: node tests/email-center-new-and-leads-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT);
`);
require('../mail-triage').ensureColumns(db);
db.prepare("INSERT INTO leads(id,contact_name,company,email,status) VALUES(1,'Lee Lead','Lead Co','lead@new.test','new')").run();
db.prepare("INSERT INTO customers(id,name,company,email) VALUES(2,'Ana Client','Client Co','ana@client.test')").run();
const ins = (id, from, name, subj, cust) => db.prepare("INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,customer_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
  .run(id, 'g' + id, from, name, subj, 'hello', '2026-12-2' + id + 'T10:00:00Z', cust || null, '2026-12-2' + id + 'T10:00:00Z');
ins(1, 'lead@new.test', 'Lee Lead', 'Can you quote a clean?', null);
ins(2, 'stranger@hartford.test', 'The Hartford', 'We Completed Your Policy Change Request', null);
ins(3, 'ana@client.test', 'Ana Client', 'Schedule question', 2);

const routes = {};
const app = { get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
require('../emailcenter')(app, { db, auth, getMailer: () => null });

function call(fn, req) { let out = null; fn(req, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; }
const list = () => call(routes['/api/admin/email-center'], {});

// 1. A lead is only a lead record. The unknown sender is Other. The customer stays Customer.
let c = list();
const cat = k => c.messages.find(m => m.key === k).category;
assert.strictEqual(cat('in-1'), 'Lead inquiries');
assert.strictEqual(cat('in-2'), 'Other', 'an unknown sender is not a lead');
assert.strictEqual(cat('in-3'), 'Customer');
assert.strictEqual(c.counts['Lead inquiries'], 1);
assert.strictEqual(c.counts['Other'], 1);
assert.ok(c.mailboxes.includes('Other'), 'Other is a mailbox');

// 2. Everything received starts as new.
assert.strictEqual(c.unread['All'], 3);
assert.strictEqual(c.unread['Lead inquiries'], 1);
assert.strictEqual(c.unread['Other'], 1);
assert.strictEqual(c.unread['Customer'], 1);

// 2b. Our own internal notices are counted under Internal only, not in the All new count (the Unread tile).
ins(4, 'info@brightclean.net', 'Bright Clean', 'System notice');
const withInternal = list();
assert.strictEqual(withInternal.unread['All'], 3, 'internal notices are not in the All new count');
assert.strictEqual(withInternal.unread['Internal'], 1, 'internal notice counted under Internal');
db.prepare('DELETE FROM inbox_messages WHERE id=4').run();

// 3. Opening a received email marks it read, and the new count goes down.
const r = call(routes['POST /api/admin/email-center/:key/flags'], { params: { key: 'in-1' }, body: { read: true }, user: { email: 'owner@test' } });
assert.strictEqual(r.read, true);
c = list();
assert.strictEqual(c.unread['All'], 2, 'new count drops when the email is opened');
assert.strictEqual(c.unread['Lead inquiries'], 0);
assert.strictEqual(c.counts['All'], 3, 'the total does not change');

// 4. The detail of an opened email says it is read; an unread one does not.
const d = call(routes['/api/admin/email-center/:key'], { params: { key: 'in-1' }, user: { email: 'owner@test' } });
assert.strictEqual(d.message.read, true);
const d2 = call(routes['/api/admin/email-center/:key'], { params: { key: 'in-2' }, user: { email: 'owner@test' } });
assert.strictEqual(d2.message.read, false);

console.log('email-center-new-and-leads-test: PASS');

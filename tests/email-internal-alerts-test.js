// Email Center: internal system mail is kept apart from customer mail.
// Uses an in-memory database with synthetic addresses only. Exit code 1 on any FAIL.
//   node tests/email-internal-alerts-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const emailcenter = require('../emailcenter');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER, human_opened_at TEXT, human_open_count INTEGER);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, lead_id INTEGER, customer_id INTEGER, conversation_id INTEGER);
  CREATE TABLE email_suppression(address TEXT PRIMARY KEY, reason TEXT);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, status TEXT, email TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, project_name TEXT, status TEXT, email TEXT);
  CREATE TABLE proposal_followups(id INTEGER PRIMARY KEY, due_date TEXT, channel TEXT, message TEXT, estimate_id INTEGER, status TEXT);
`);

// Synthetic data: one internal alert sent to our own inbox and echoed back, one real customer with no reply yet.
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)").run('info@brightclean.net', 'Bright Clean: blocked a scanning address', 'alert', 'sent', '2026-12-27T14:43:00Z');
db.prepare("INSERT INTO inbox_messages(from_addr,from_name,subject,preview,received_at) VALUES(?,?,?,?,?)").run('info@brightclean.net', 'Bright Clean', 'Bright Clean: blocked a scanning address', 'alert echo', '2026-12-27T14:44:00Z');
db.prepare("INSERT INTO inbox_messages(from_addr,from_name,subject,preview,received_at) VALUES(?,?,?,?,?)").run('jane@example.test', 'Jane Test', 'Need a quote', 'Can you quote a clean?', '2026-12-28T09:00:00Z');
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)").run('bob@example.test', 'Following up', 'hello', 'sent', '2026-12-20T10:00:00Z');
db.prepare("INSERT INTO inbox_messages(from_addr,from_name,subject,preview,received_at) VALUES(?,?,?,?,?)").run('bob@example.test', 'Bob Test', 'Re: following up', 'yes please', '2026-12-21T10:00:00Z');

const routes = {};
const fakeApp = { get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; }, post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; }, delete: (p, ...h) => { routes['DELETE ' + p] = h[h.length - 1]; } };
emailcenter(fakeApp, { db, auth: (req, res, next) => next() });
const { messages, counts } = emailcenter.build();

const byKey = k => messages.find(m => m.key === k);
const alertSent = messages.find(m => m.direction === 'out' && m.to === 'info@brightclean.net');
const alertEcho = messages.find(m => m.direction === 'in' && m.from === 'Bright Clean');
const janeIn = messages.find(m => m.direction === 'in' && m.from === 'Jane Test');
const bobSent = messages.find(m => m.direction === 'out' && m.to === 'bob@example.test');
const bobIn = messages.find(m => m.direction === 'in' && m.from === 'Bob Test');

const tests = [
  ['I1', 'internal alert sent to our own inbox is labelled Internal, not Customer', () => { assert.ok(alertSent, 'alert row missing'); assert.strictEqual(alertSent.category, 'Internal'); assert.strictEqual(alertSent.reply, 'Internal'); }],
  ['I2', 'echo of an internal alert is not a customer reply', () => { assert.ok(alertEcho, 'echo row missing'); assert.strictEqual(alertEcho.category, 'Internal'); assert.strictEqual(alertEcho.reply, 'Internal'); }],
  ['I3', 'a real customer who has not replied still needs a reply', () => { assert.ok(janeIn, 'customer row missing'); assert.strictEqual(janeIn.category, 'Other'); /* no lead or customer record: only a real lead is Lead inquiries */ assert.strictEqual(janeIn.reply, 'Needs reply'); }],
  ['I4', 'a real customer reply after our email is shown as Customer replied', () => { assert.ok(bobSent, 'bob sent row missing'); assert.strictEqual(bobSent.reply, 'Customer replied'); assert.ok(bobIn, 'bob inbound row missing'); }],
  ['I5', 'Needs reply counts only real customer mail still unanswered (Jane and Bob), not internal mail', () => { assert.strictEqual(counts['Needs reply'], 2); }],
  ['I6', 'Internal mailbox count covers both internal rows', () => { assert.strictEqual(counts['Internal'], 2); }],
  ['I7', 'Inbox count is no longer zero and counts only non-internal inbound mail', () => { assert.strictEqual(counts['Inbox'], 2); }],
  ['I8', 'Internal is a mailbox in the list', () => { assert.ok(emailcenter.build().mailboxes.includes('Internal')); }],
];

let failed = 0;
for (const [id, name, fn] of tests) {
  try { fn(); console.log(`PASS  ${id} ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${id} ${name} -> ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);

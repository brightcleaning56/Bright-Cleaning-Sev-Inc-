// Checks that a customer's conversation in Client Messages includes its emails: sent emails to the customer's address,
// and received emails from the customer or from a lead linked to it. Emails from other addresses never appear.
// Run: node tests/client-email-thread-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');

db.exec(`
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, phone TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, phone TEXT, email TEXT, address TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE lead_emails(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, email TEXT NOT NULL, label TEXT, created_at TEXT);
  CREATE TABLE customer_contacts(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, email TEXT);
  CREATE TABLE projects(id INTEGER PRIMARY KEY, customer_id INTEGER, site_address TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, created_at TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT);
  CREATE TABLE conversations(id INTEGER PRIMARY KEY, kind TEXT, customer_email TEXT);
  CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, sender_role TEXT, sender_ref TEXT, body TEXT, subject TEXT, reply_to TEXT, created_at TEXT, legacy_ref TEXT);
  CREATE TABLE sms_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, customer_id INTEGER, lead_id INTEGER, to_number TEXT, body TEXT, status TEXT, provider_sid TEXT, error TEXT, created_by TEXT, created_at TEXT, direction TEXT NOT NULL DEFAULT 'out', from_number TEXT);
  CREATE TABLE customer_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, category TEXT, body TEXT, pinned INTEGER, author TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE conversation_state(key TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'Open', owner TEXT, follow_up_date TEXT, last_read_at TEXT, updated_at TEXT NOT NULL);
`);

db.prepare("INSERT INTO customers(id,name,company,phone,email) VALUES(1,'Ana Client','Client Co','5155550101','ana@client.test')").run();
db.prepare("INSERT INTO leads(id,contact_name,company,phone,email,status,customer_id) VALUES(2,'Ben Lead','Lead Co',NULL,'ben@lead.test','New',1)").run();
db.prepare("INSERT INTO lead_emails(lead_id,email,created_at) VALUES(2,'ben.alt@lead.test',?)").run(new Date().toISOString());
// A text so the customer already has a conversation row to show.
db.prepare("INSERT INTO sms_messages(customer_id,to_number,body,status,created_by,created_at,direction) VALUES(1,'5155550101','Hello from text','sent','ana','2026-12-20T10:00:00Z','out')").run();

db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('ana@client.test','Proposal','Sent proposal','sent','2026-12-21T09:00:00Z')").run();
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('ben.alt@lead.test','Lead note','Sent to lead alt','sent','2026-12-22T09:00:00Z')").run();
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('stranger@other.test','Unrelated','Not this customer','sent','2026-12-22T10:00:00Z')").run();
db.prepare("INSERT INTO inbox_messages(from_addr,from_name,subject,preview,received_at) VALUES('ana@client.test','Ana Client','Re: Proposal','Yes, go ahead','2026-12-23T08:00:00Z')").run();
db.prepare("INSERT INTO inbox_messages(from_addr,from_name,subject,preview,received_at) VALUES('vendor@promo.test','Vendor','Promo','Buy now','2026-12-23T09:00:00Z')").run();

// Capture the conversation route from the module, then call it directly.
const routes = {};
const app = { get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: () => {}, put: () => {}, patch: () => {}, delete: () => {} };
const auth = (req, res, next) => next && next();
require('../clientmsgs')(app, { db, auth, logAction: () => {}, clean: v => String(v || '') });
const handler = routes['/api/admin/conversations/:key'];
assert.ok(handler, 'the conversation route is registered');

function getConversation(key) {
  let out = null, status = 200;
  const res = { status(s) { status = s; return this; }, json(v) { out = v; return this; } };
  handler({ params: { key }, user: { email: 'owner@bc.test' }, query: {} }, res);
  return { status, body: out };
}

const r = getConversation('cust:1');
assert.strictEqual(r.status, 200);
const emails = r.body.items.filter(i => i.channel === 'email');
const sentSubjects = emails.filter(i => i.dir === 'out').map(i => i.subject).sort();
const receivedSubjects = emails.filter(i => i.dir === 'in').map(i => i.subject).sort();
assert.deepStrictEqual(sentSubjects, ['Lead note', 'Proposal'], 'sent emails to the customer and its linked lead address appear');
assert.deepStrictEqual(receivedSubjects, ['Re: Proposal'], 'a reply from the customer appears; vendor mail does not');
assert.ok(!emails.some(i => /Unrelated|Promo/.test(i.subject)), 'emails from unrelated addresses never appear');
assert.ok(r.body.items.some(i => i.channel === 'sms'), 'texts still appear');

// Items are in time order across all channels.
const times = r.body.items.map(i => i.at);
assert.deepStrictEqual(times, [...times].sort(), 'items are oldest first');

// Each email carries its address and the record that owns it, so a reply uses the route that accepts that address.
const ownerOf = a => emails.find(i => i.address === a).party;
assert.deepStrictEqual(ownerOf("ana@client.test"), { kind: "cust", id: 1 });
assert.deepStrictEqual(ownerOf("ben.alt@lead.test"), { kind: "lead", id: 2 });
assert.ok(emails.every(i => i.address), "every email item has an address");
assert.strictEqual(emails.find(i => i.dir === "in").address, "ana@client.test");
// A received email keeps the sender's name for display.
const reply = emails.find(i => i.dir === 'in');
assert.strictEqual(reply.from, 'Ana Client');

// The Closed box shows closed conversations without needing the "closed" status checkbox (it was always empty before).
const adminJs = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(adminJs.includes("if (c.status === 'Closed' && !cm.status.closed && cm.box !== 'Closed') return false;"), 'the Closed box is not hidden by the status checkbox');

// A closed conversation reopens when a new inbound message arrives after it was closed, and stays closed otherwise.
const listHandler = routes['/api/admin/conversations'];
assert.ok(listHandler, 'the conversation list route is registered');
function listed(key, box) {
  let out = null;
  const res = { status() { return this; }, json(v) { out = v; return this; } };
  listHandler({ user: { email: 'owner@bc.test' }, query: { box } }, res);
  return out.conversations.find(c => c.key === key) || null;
}
db.prepare("INSERT INTO conversation_state(key,status,updated_at) VALUES('cust:1','Closed','2026-12-22T12:00:00Z')").run();
assert.strictEqual(listed('cust:1', 'All').status, 'Open', 'inbound reply after the close reopens the conversation');
assert.strictEqual(listed('cust:1', 'Closed'), null, 'a reopened conversation leaves the Closed box');
db.prepare("UPDATE conversation_state SET updated_at='2026-12-24T00:00:00Z' WHERE key='cust:1'").run();
assert.strictEqual(listed('cust:1', 'All'), null, 'no inbound message after the close: not in All');
assert.strictEqual(listed('cust:1', 'Closed').status, 'Closed', 'no inbound message after the close: stays closed');

console.log('PASS client conversation includes customer and lead emails, excludes unrelated mail; closed conversations reopen on new inbound mail');

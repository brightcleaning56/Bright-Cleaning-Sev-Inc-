// Checks that the Email Center shows mail the team sent from Outlook itself (the Outlook Sent Items copy), that an Outlook reply
// marks the customer's email as answered, and that a message sent through the system is never shown twice.
// Run: node tests/email-center-outlook-sent-test.js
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

db.prepare("INSERT INTO customers(id,name,company,email) VALUES(1,'Ana Client','Client Co','ana@client.test')").run();
// A person writes in on Dec 23.
db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,customer_id,created_at) VALUES('g-in-1','ana@client.test','Ana Client','Re: Proposal','Yes, go ahead','2026-12-23T08:00:00Z',1,'2026-12-23T08:00:01Z')").run();
// The team answers from Outlook itself on Dec 23 afternoon: only in Sent Items, not in email_log.
db.prepare("INSERT INTO sent_messages(graph_id,to_addr,subject,preview,sent_at,created_at) VALUES('g-out-1','ana@client.test','Re: Proposal','Thanks, starting Monday','2026-12-23T15:00:00Z',?)").run(new Date().toISOString());
// A message sent through the system is in email_log with its Outlook copy in Sent Items: it must show once, from the system.
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES('ana@client.test','Schedule','Schedule attached','sent','2026-12-24T09:00:00Z','g-out-2')").run();
db.prepare("INSERT INTO sent_messages(graph_id,to_addr,subject,preview,sent_at,created_at) VALUES('g-out-2','ana@client.test','Schedule','Schedule attached','2026-12-24T09:00:01Z',?)").run(new Date().toISOString());

const routes = {};
const app = { get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const mod = require('../emailcenter');
mod(app, { db, auth });

const { messages, counts } = mod.build();
const byKey = k => messages.find(m => m.key === k);

// The Outlook-only send shows, from Outlook, and is in Sent.
const osent = byKey('osent-1');
assert(osent, 'the Outlook-only send should be listed');
assert.strictEqual(osent.direction, 'out');
assert.strictEqual(osent.source, 'outlook');
assert.strictEqual(osent.to, 'ana@client.test');

// The same send is not listed twice: the system's copy is kept, the Outlook copy is dropped.
assert.strictEqual(messages.filter(m => m.subject === 'Schedule').length, 1, 'a message sent through the system shows once');
assert(messages.some(m => m.key && m.key.startsWith('out-') && m.subject === 'Schedule'), 'the system copy is the one kept');

// The customer's email is Answered because the team wrote back from Outlook.
const inbound = byKey('in-1');
assert(inbound, 'the customer email should be listed');
assert.strictEqual(inbound.reply, 'Answered', 'an Outlook reply marks the email answered');

// Sent counts include the Outlook-only send and the system send, once each.
assert.strictEqual(counts['Sent'], 2);

// The Outlook message opens with its own details; it says the full text is in Outlook.
const detail = routes['/api/admin/email-center/:key'];
let body = null;
detail({ params: { key: 'osent-1' } }, { json: d => { body = d; }, status: () => ({ json: d => { body = d; } }) });
assert(body && body.message, 'the Outlook message should open');
assert.strictEqual(body.message.source, 'outlook');
assert.match(body.message.note, /Outlook Sent Items/);

// Archive and read flags accept Outlook messages.
const archive = routes['POST /api/admin/email-center/:key/archive'];
let archived = null;
archive({ params: { key: 'osent-1' }, body: {}, user: { email: 'owner@test' } }, { json: d => { archived = d; } });
assert.strictEqual(archived.archived, true);

console.log('email-center-outlook-sent-test: PASS');

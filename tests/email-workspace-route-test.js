// The workspace endpoint counts real unanswered mail from the same rows as the Email Center, and reports zero for an empty inbox.
// Run: node tests/email-workspace-route-test.js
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

const routes = {};
const app = { get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
require('../emailcenter')(app, { db, auth, getMailer: () => null });
function call(fn, req) { let out = null; fn(req, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; }
const workspace = () => call(routes['/api/admin/email-workspace'], {});

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. Empty inbox: every count is zero.
ok('empty inbox reports zero', () => {
  const w = workspace();
  assert.strictEqual(w.needs_response, 0);
  assert.strictEqual(w.urgent, 0);
  assert.strictEqual(w.awaiting_confirmation, 0);
});

// 2. Three real emails the team has not answered.
db.prepare("INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(1,'g1','lead@new.test','Lee Lead','Can you quote a clean?','Hello','2026-12-21T10:00:00Z','2026-12-21T10:00:00Z')").run();
db.prepare("INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,customer_id,created_at) VALUES(2,'g2','ana@client.test','Ana Client','Walkthrough','Can we move the walkthrough to Thursday?','2026-12-22T10:00:00Z',2,'2026-12-22T10:00:00Z')").run();
db.prepare("INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(3,'g3','stranger@other.test','Stranger','URGENT leak','Water leak in the lobby','2026-12-23T10:00:00Z','2026-12-23T10:00:00Z')").run();

ok('counts unanswered real mail by intent', () => {
  const w = workspace();
  assert.strictEqual(w.needs_response, 3);
  assert.strictEqual(w.urgent, 1);
  assert.strictEqual(w.awaiting_confirmation, 1, 'the proposed walkthrough move needs confirmation');
  assert.strictEqual(w.intents.estimate_request, 1);
  assert.strictEqual(w.intents.appointment_change, 1);
  assert.strictEqual(w.intents.general, 1);
});

// 3. Answering an email takes it out of the count. A reply is logged as sent to the same address after it arrived.
db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,sent_by) VALUES('lead@new.test','Re: quote','body','sent','2026-12-24T09:00:00Z','owner')").run();
ok('answered email is no longer counted', () => {
  const w = workspace();
  assert.strictEqual(w.needs_response, 2);
  assert.strictEqual(w.intents.estimate_request, 0);
});

// 4. Awaiting customer on the workspace card is the same number the Email Center shows.
ok('awaiting customer matches the Email Center counter', () => {
  const w = workspace();
  const center = call(routes['/api/admin/email-center'], {});
  assert.strictEqual(w.awaiting_customer, center.counts['Awaiting customer']);
});

console.log(`\n${pass} PASS`);

// Complaints from email: one customer issue per complaint email, found by the complaint intent, never for a non-complaint,
// never without a customer, and never twice for the same email. Supervisors are refused the email routes.
// Run: node tests/email-issue-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const EI = require(path.join(root, 'email-intent.js'));
const EIS = require(path.join(root, 'email-issue.js'));

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, triage TEXT, created_at TEXT);
  CREATE TABLE email_archive(key TEXT PRIMARY KEY, archived_at TEXT NOT NULL, archived_by TEXT);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT);
  CREATE TABLE customer_issues(
    id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, type TEXT NOT NULL, category TEXT, title TEXT NOT NULL, description TEXT,
    property TEXT, priority TEXT NOT NULL DEFAULT 'Normal', status TEXT NOT NULL DEFAULT 'Open', assigned_to TEXT, due_date TEXT,
    required_action TEXT, resolution TEXT, customer_comms TEXT NOT NULL DEFAULT 'Not needed', created_by TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT, source TEXT, reported_by TEXT);
`);
db.prepare("INSERT INTO customers(id,name,company,email) VALUES(2,'Ana Client','Client Co','ana@client.test')").run();

let n = 0;
function email({ from = 'ana@client.test', name = 'Ana', subject, preview, customer = 2, triage = 'person' }) {
  n += 1;
  db.prepare('INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,customer_id,triage,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(n, 'g' + n, from, name, subject, preview, '2026-12-29T09:00:00Z', customer, triage, '2026-12-29T09:00:00Z');
  return n;
}
const issues = () => db.prepare('SELECT COUNT(*) AS c FROM customer_issues').get().c;

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. Intent: a complaint is recognised, a quote request and an appointment are not.
ok('intent: complaints are recognised and sales or visit mail is not', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Kitchen', preview: 'We are not happy with the kitchen, it is still dirty.' }).intent, 'complaint');
  assert.strictEqual(EI.classifyIntent({ subject: 'Quote', preview: 'Can you send us a quote for cleaning our office?' }).intent, 'estimate_request');
  assert.strictEqual(EI.classifyIntent({ subject: 'Visit', preview: 'Can we schedule a site visit on Monday?' }).intent, 'appointment_request');
  assert.ok(EI.INTENTS.includes('complaint'));
});

// 2. A complaint from a linked customer becomes one open complaint issue, with the email as the record.
ok('a complaint email becomes one open complaint issue', () => {
  const id = email({ subject: 'Bathrooms', preview: 'The bathrooms were not cleaned properly last visit.' });
  const r = EIS.createFromMessage(db, id, 'staff@test');
  assert.strictEqual(r.created, true);
  const it = db.prepare('SELECT * FROM customer_issues WHERE id=?').get(r.issue_id);
  assert.strictEqual(it.type, 'complaint');
  assert.strictEqual(it.status, 'Open');
  assert.strictEqual(it.customer_id, 2);
  assert.strictEqual(it.source, 'Email');
  assert.strictEqual(it.customer_comms, 'Needs update');
  assert.strictEqual(it.priority, 'Normal');
  assert.match(it.title, /^Email complaint: Bathrooms/);
  assert.strictEqual(it.created_by, 'staff@test');
});

// 3. The same email never makes a second issue.
ok('the same email never makes a second issue', () => {
  const before = issues();
  const id = n; // the email from test 2
  const again = EIS.createFromMessage(db, id, 'staff@test');
  assert.strictEqual(again.created, false);
  assert.strictEqual(issues(), before);
});

// 4. An urgent complaint is raised to High priority.
ok('an urgent complaint is High priority', () => {
  const id = email({ subject: 'Water', preview: 'Urgent: we have a leak after your crew left, not happy at all.' });
  const r = EIS.createFromMessage(db, id, 'staff@test');
  assert.strictEqual(db.prepare('SELECT priority FROM customer_issues WHERE id=?').get(r.issue_id).priority, 'High');
});

// 5. Mail that is not a complaint is refused, and nothing is written.
ok('a non-complaint email is refused and writes nothing', () => {
  const before = issues();
  const id = email({ subject: 'Invoice 1042', preview: 'Please confirm the payment was received.' });
  assert.throws(() => EIS.createFromMessage(db, id, 'staff@test'), /not a complaint/);
  assert.strictEqual(issues(), before);
});

// 6. A complaint with no customer is refused, so it is never filed without a customer.
ok('a complaint with no customer is refused', () => {
  const before = issues();
  const id = email({ from: 'new@other.test', name: 'New', subject: 'Job', preview: 'Not happy with the job we paid for.', customer: null });
  assert.throws(() => EIS.createFromMessage(db, id, 'staff@test'), /Link this email to a customer first/);
  assert.strictEqual(issues(), before);
});

// 7. The candidate list shows complaint mail, marks what is already an issue, and skips archived mail.
ok('candidates list complaints, mark linked ones, and skip archived mail', () => {
  const linkedId = 1 + 0; // email 2 was linked in test 2
  const archivedId = email({ subject: 'Old', preview: 'Still dirty after the visit.' });
  db.prepare("INSERT INTO email_archive(key, archived_at, archived_by) VALUES(?,?,?)").run('in-' + archivedId, '2026-12-29T10:00:00Z', 'owner');
  const list = EIS.candidates(db);
  const ids = list.map(x => x.id);
  assert.ok(!ids.includes(archivedId), 'archived mail is not listed');
  const linked = list.find(x => x.id === linkedId);
  assert.ok(linked, 'the linked complaint is still listed');
  assert.ok(linked.issue_id, 'and marked as already an issue');
});

// 8. Roles: supervisors cannot use the email complaint routes (they can see issues, not email).
ok('supervisors are refused the email complaint routes', () => {
  const roles = require(path.join(root, 'roles.js'));
  assert.ok(roles.check('supervisor', 'GET', '/api/admin/email-complaints'), 'GET is denied');
  assert.ok(roles.check('supervisor', 'POST', '/api/admin/email-complaints/1/issue'), 'POST is denied');
  assert.strictEqual(roles.check('staff', 'POST', '/api/admin/email-complaints/1/issue'), null, 'staff may');
});

console.log(`\n${pass} PASS`);

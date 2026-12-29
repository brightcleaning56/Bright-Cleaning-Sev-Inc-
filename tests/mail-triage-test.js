// Mail triage: machine and marketing mail is hidden from the queue and gets no task; person mail is routed to the right
// role and assigned automatically; names show for owners. Run: node tests/mail-triage-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const MT = require(path.join(root, 'mail-triage.js'));

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. Classification on the kinds of mail the queue used to fill with.
const cases = [
  [{ from_addr: 'enterprise.protection.outlook.com', subject: '[Preview] Report Domain: brightclean.net', preview: 'Report-ID: 368de' }, 'automated'],
  [{ from_addr: 'noreply-dmarc-support@google.com', subject: 'Report domain: brightclean.net Submitter: google.com' }, 'automated'],
  [{ from_addr: 'noreply@openai.com', subject: 'Your Go access will end soon' }, 'automated'],
  [{ from_addr: 'support@vendor.test', subject: 'Password Successfully Updated' }, 'automated'],
  [{ from_addr: 'myaccount@mail.service.thehartford.com', subject: "You've Successfully Changed Your Password" }, 'automated'],
  [{ from_addr: 'businesscenter@mail.service.thehartford.com', subject: 'Your Account Login Link' }, 'automated'],
  [{ from_addr: 'businesscenter@mail.service.thehartford.com', subject: 'ALERT: Your Online Account Manager Was Changed' }, 'automated'],
  [{ from_addr: 'businesscenter@mail.service.thehartford.com', subject: 'Thanks For Your Payment!' }, 'person'],
  [{ from_addr: 'quarantine@godaddy.com', subject: 'Quarantine List - GoDaddy Advanced Email Security' }, 'automated'],
  [{ from_addr: 'deals@shop.com', subject: 'Spring sale', preview: '30% off this week. Unsubscribe any time.' }, 'marketing'],
  [{ from_addr: 'pat@gmail.com', subject: 'Quote for Mulberry Apartments', preview: 'Can you send pricing?' }, 'person'],
  [{ from_addr: 'notifications@buildingconnected.com', subject: 'Invitation to bid: Warehouse final clean', preview: 'Please submit your bid' }, 'person'],
  [{ from_addr: 'updates@lumber.com', subject: 'Your order has shipped' }, 'person'],
  [{ from_addr: 'jo@acme.com', subject: 'Invoice 1042 payment' }, 'person'],
  [{ from_addr: 'pm@acme.com', subject: 'Reschedule the Tuesday cleaning' }, 'person']
];
ok('machine, marketing and person mail are told apart', () => {
  for (const [msg, want] of cases) assert.strictEqual(MT.classify(msg).triage, want, `${msg.from_addr} / ${msg.subject}`);
});

// A known customer or lead is not hidden as marketing by its words, but a machine sender is still machine mail.
ok('a known contact is not hidden by marketing words, machine senders still are', () => {
  assert.strictEqual(MT.classify({ from_addr: 'pat@gmail.com', subject: 'Special offer on our quote', customer_id: 4 }).triage, 'person');
  assert.strictEqual(MT.classify({ from_addr: 'noreply@acme.com', subject: 'Action Required: Submit Applications for Payment', customer_id: 4 }).triage, 'person', 'a known customer portal notice that needs action stays');
  assert.strictEqual(MT.classify({ from_addr: 'noreply@acme.com', subject: 'Report domain: acme.com', customer_id: 4 }).triage, 'automated');
  assert.strictEqual(MT.classify({ from_addr: 'noreply@acme.com', subject: 'Hello' }).triage, 'automated');
});

// 2. Routing by what the mail is about.
ok('person mail routes to the right role', () => {
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Formal complaint about the job' }).role, 'owner');
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Invoice question' }).role, 'finance');
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Need a bid for a warehouse' }).role, 'sales');
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Move the crew to Friday' }).role, 'manager');
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Hello there' }).role, 'general');
  assert.strictEqual(MT.classify({ from_addr: 'a@x.com', subject: 'Hello there', lead_id: 2 }).role, 'sales');
});

// 3. A database with staff, mail before triage existed, and the work engine's tables.
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT NOT NULL DEFAULT 'x', created_at TEXT NOT NULL DEFAULT '', last_login_at TEXT, role TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT,
    received_at TEXT, conversation_id TEXT, web_link TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL DEFAULT '');
`);
require(path.join(root, 'work-engine.js')).ensureSchema(db);
db.prepare("INSERT INTO admin_users(email,name,role) VALUES('owner@brightclean.net','Eric Moore','owner')").run();
db.prepare("INSERT INTO admin_users(email,name,role) VALUES('mgr@brightclean.net','Dana Manager','manager')").run();
db.prepare("INSERT INTO admin_users(email,name,role) VALUES('sales@brightclean.net','Sam Sales','sales')").run();
const insert = (from, subject, preview = '') => db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,'2026-12-20T10:00:00Z','2026-12-20T10:00:00Z')")
  .run('g' + Math.random(), from, 'Sender', subject, preview).lastInsertRowid;

// Mail that arrived before triage existed: the backfill classes it once.
const oldDmarc = insert('noreply-dmarc-support@google.com', 'Report domain: brightclean.net');
const oldQuote = insert('pat@gmail.com', 'Quote for Mulberry', 'Pricing please');
const oldSpam = insert('deals@shop.com', 'Huge sale', 'Unsubscribe');
ok('backfill classifies existing mail once', () => {
  assert.strictEqual(MT.backfill(db), 3);
  const row = id => db.prepare('SELECT triage, triage_role FROM inbox_messages WHERE id=?').get(id);
  assert.strictEqual(row(oldDmarc).triage, 'automated');
  assert.strictEqual(row(oldQuote).triage, 'person');
  assert.strictEqual(row(oldQuote).triage_role, 'sales');
  assert.strictEqual(row(oldSpam).triage, 'marketing');
  assert.strictEqual(MT.backfill(db), 0, 'a second run changes nothing');
});

// 4. Arriving mail: machine mail gets no owner; person mail is assigned to the routed person.
ok('arriving machine mail is not assigned, arriving sales mail is assigned to sales', () => {
  const dmarcId = insert('dmarc@yahoo.com', 'DMARC report for brightclean.net');
  MT.triageNew(db, dmarcId, { from_addr: 'dmarc@yahoo.com', subject: 'DMARC report for brightclean.net' });
  assert.strictEqual(db.prepare('SELECT triage FROM inbox_messages WHERE id=?').get(dmarcId).triage, 'automated');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM work_items WHERE ref_type='inbox' AND ref_id=?").get(dmarcId).n, 0, 'no work item for machine mail');

  const quoteId = insert('new@gmail.com', 'Quote for a school', 'Need pricing');
  const c = MT.triageNew(db, quoteId, { from_addr: 'new@gmail.com', subject: 'Quote for a school', preview: 'Need pricing' });
  assert.strictEqual(c.role, 'sales');
  const item = db.prepare("SELECT assigned_to FROM work_items WHERE kind='email' AND ref_id=?").get(quoteId);
  assert.ok(item, 'a work item exists for person mail');
  assert.strictEqual(item.assigned_to, 'sales@brightclean.net');
});

// 5. Routing falls back when a role has nobody: finance goes to a manager, then the owner.
ok('finance mail goes to a manager, general mail to office staff or a manager', () => {
  const staff = MT.staffByRole(db);
  assert.strictEqual(MT.pick(staff, 'finance').email, 'mgr@brightclean.net');
  assert.strictEqual(MT.pick(staff, 'general').email, 'mgr@brightclean.net', 'no staff role, so a manager');
  assert.strictEqual(MT.pick(staff, 'owner').email, 'owner@brightclean.net');
});

// 6. Names for the queue, and the suggestion shown on unowned mail.
ok('owners show as names and unowned mail gets a suggestion', () => {
  const names = MT.nameMap(db);
  assert.strictEqual(names['sales@brightclean.net'], 'Sam Sales');
  const sug = MT.suggestions(db);
  assert.strictEqual(sug.sales.name, 'Sam Sales');
  assert.strictEqual(sug.owner.name, 'Eric Moore');
});

console.log(`mail-triage: ${pass} PASS, 0 FAIL`);

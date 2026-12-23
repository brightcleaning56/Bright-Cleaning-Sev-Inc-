// Won-to-conversion: a Won lead stays open until every handoff step succeeds, and retry never duplicates records.
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT,
    status TEXT DEFAULT 'New', stage TEXT DEFAULT 'new', customer_id INTEGER, follow_up_date TEXT, notes TEXT, updated_at TEXT, created_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, status TEXT, customer_id INTEGER, site_address TEXT);
  CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, status TEXT DEFAULT 'Active', signature_status TEXT, customer_id INTEGER, project_id INTEGER, created_at TEXT);
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER, customer_id INTEGER);
`);

const WE = require('../work-engine');
WE.ensureSchema(db);
let customers = 0;
const ops = { upsertCustomer: () => { customers += 1; return 500 + customers; } };
const LC = require('../lead-conversion');
LC.bind({ db, ops, logAction: () => {} });

const lead = db.prepare("INSERT INTO leads(contact_name, company, email, status, stage, updated_at, created_at) VALUES('Ana Ruiz','Ruiz Offices','ana@example.test','In Review','worked',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
const conv = () => db.prepare('SELECT * FROM lead_conversions WHERE lead_id=? ORDER BY id DESC LIMIT 1').get(lead);
const step = name => (db.prepare('SELECT status FROM lead_conversion_steps WHERE conversion_id=? AND step=?').get(conv().id, name) || {}).status;
const exceptions = () => db.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=? AND status IN ('open','in_progress','waiting')").get(lead).n;

// 1. Won with no approved proposal: the lead is Won, the conversion stays open and fails with one management exception.
LC.startFor(lead, 'staff@example.test');
assert.strictEqual(db.prepare('SELECT status FROM leads WHERE id=?').get(lead).status, 'Won', 'the lead is Won');
assert.strictEqual(conv().status, 'failed', 'a missing proposal fails the conversion');
assert.strictEqual(exceptions(), 1, 'one management exception is raised');
assert.strictEqual(db.prepare('SELECT stage FROM leads WHERE id=?').get(lead).stage, 'worked', 'an open conversion keeps the lead open');

// 2. Retry with the same failure does not duplicate the exception or the customer.
LC.startFor(lead, 'staff@example.test');
assert.strictEqual(exceptions(), 1, 'retry does not raise a second exception');
assert.strictEqual(customers, 1, 'retry does not create a second customer');

// 3. Approved proposal, unsigned contract: the conversion waits, no exception is added.
const est = db.prepare("INSERT INTO estimates(lead_id, status) VALUES(?, 'Approved')").run(lead).lastInsertRowid;
LC.retry(lead, 'staff@example.test');
assert.strictEqual(step('link_awarded_work'), 'done', 'the approved proposal is linked');
const k = db.prepare("INSERT INTO contracts(estimate_id, status, signature_status) VALUES(?, 'Active', 'Sent')").run(est).lastInsertRowid;
LC.retry(lead, 'staff@example.test');
assert.strictEqual(step('contract_project'), 'waiting', 'an unsigned contract waits');
assert.strictEqual(conv().status, 'open', 'a waiting conversion is still open');

// 4. Signed contract with a project: the handoff moves on and waits for the operations owner.
db.prepare("UPDATE contracts SET signature_status='Signed' WHERE id=?").run(k);
db.prepare('INSERT INTO projects(contract_id, customer_id) VALUES(?, 501)').run(k);
LC.retry(lead, 'staff@example.test');
assert.strictEqual(step('contract_project'), 'done', 'the signed contract and its project are linked');
assert.strictEqual(step('ops_owner'), 'waiting', 'the operations owner is still needed');
assert.strictEqual(conv().status, 'open', 'no owner means the sales responsibility stays open');

// 5. Naming the owner confirms the handoff: the sales responsibility closes and the exception clears.
LC.setOwner(lead, 'Operations Lead', 'staff@example.test');
assert.strictEqual(conv().status, 'done', 'a confirmed conversion is done');
assert.strictEqual(step('confirm'), 'done', 'the handoff is recorded');
assert.strictEqual(exceptions(), 0, 'the management exception closes on success');
assert.strictEqual(db.prepare('SELECT stage FROM leads WHERE id=?').get(lead).stage, 'converted', 'the lead is converted');

// 6. Running it again after success changes nothing.
const before = customers;
LC.startFor(lead, 'staff@example.test');
assert.strictEqual(customers, before, 'no second customer after success');
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM lead_conversions WHERE lead_id=?").get(lead).n, 1, 'still one conversion');

console.log('lead-conversion: all checks passed');

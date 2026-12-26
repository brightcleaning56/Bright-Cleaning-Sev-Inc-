// Won-to-conversion: a Won lead stays open until every handoff step succeeds, and retry never duplicates records.
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT,
    status TEXT DEFAULT 'New', stage TEXT DEFAULT 'new', customer_id INTEGER, assigned_to TEXT, follow_up_date TEXT, notes TEXT, updated_at TEXT, created_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, status TEXT, site_address TEXT);
  CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, status TEXT DEFAULT 'Active', signature_status TEXT, customer_id INTEGER, project_id INTEGER, created_at TEXT);
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER, customer_id INTEGER);
  CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, match_key TEXT UNIQUE, company TEXT);
`);

const WE = require('../work-engine');
WE.ensureSchema(db);
let customers = 0;
// Stub of ops.js: no customer exists yet, so each new lead gets a new customer (the matching rules are tested in lead-customer-matching-test.js).
const ops = { upsertCustomer: () => { customers += 1; return 500 + customers; }, customerMatches: r => { const both = [], partial = []; for (const c of db.prepare('SELECT id, company FROM customers WHERE match_key=?').all('e:' + String(r.email || '').toLowerCase())) (c.company && r.company && c.company.toLowerCase() === String(r.company).toLowerCase() ? both : partial).push(c); return { both, partial }; }, insertCustomer: () => { customers += 1; return 500 + customers; } };
const LC = require('../lead-conversion');
LC.bind({ db, ops, logAction: () => {} });

const lead = db.prepare("INSERT INTO leads(contact_name, company, email, status, stage, assigned_to, updated_at, created_at) VALUES('Ana Ruiz','Ruiz Offices','ana@example.test','In Review','worked','sales@example.test',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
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

// 5. Naming the owner makes the handoff ready, but does not close the sales responsibility by itself.
LC.setOwner(lead, 'Operations Lead', 'staff@example.test');
assert.strictEqual(conv().status, 'ready', 'all steps pass, so the conversion is ready');
assert.strictEqual(LC.stateFor(lead).can_confirm, true, 'the confirm button is allowed only when the steps really pass');
assert.strictEqual(conv().status === 'done', false, 'naming the owner does not close the sales responsibility');
assert.strictEqual(db.prepare('SELECT assigned_to FROM leads WHERE id=?').get(lead).assigned_to, 'sales@example.test', 'the sales owner is untouched');

// 6. Owner changes are kept in the history with who made them.
LC.setOwner(lead, 'Field Ops Manager', 'manager@example.test');
const owners = LC.stateFor(lead).events.filter(e => e.kind === 'owner');
assert.strictEqual(owners.length, 2, 'the first owner and the change are both recorded');
assert.ok(owners.some(e => /changed from Operations Lead to Field Ops Manager/.test(e.detail) && e.by_user === 'manager@example.test'), 'the change names who made it');

// 7. Confirming closes the sales responsibility and the exception; it re-verifies first.
LC.setNotes(lead, 'Crew starts Monday. Gate code on file.', 'staff@example.test');
LC.confirmFor(lead, 'staff@example.test');
assert.strictEqual(conv().status, 'done', 'a confirmed conversion is done');
assert.strictEqual(step('confirm'), 'done', 'the handoff is recorded');
assert.strictEqual(exceptions(), 0, 'the management exception closes on success');
assert.strictEqual(db.prepare('SELECT stage FROM leads WHERE id=?').get(lead).stage, 'converted', 'the lead is converted');
assert.strictEqual(conv().notes, 'Crew starts Monday. Gate code on file.', 'handoff notes are kept');

// 8. Running it again after success changes nothing.
const before = customers;
LC.startFor(lead, 'staff@example.test');
LC.confirmFor(lead, 'staff@example.test');
assert.strictEqual(customers, before, 'no second customer after success');
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM lead_conversions WHERE lead_id=?").get(lead).n, 1, 'still one conversion');

// 9. Confirm is refused while a step still fails (a second lead with no proposal).
const lead2 = db.prepare("INSERT INTO leads(contact_name, company, email, status, stage, updated_at, created_at) VALUES('Ben Wu','Wu Build','ben@example.test','In Review','worked',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
LC.startFor(lead2, 'staff@example.test');
assert.throws(() => LC.confirmFor(lead2, 'staff@example.test'), /not ready/, 'confirm is refused while a step fails');
assert.strictEqual(db.prepare("SELECT status FROM lead_conversions WHERE lead_id=?").get(lead2).status, 'failed', 'the failed conversion stays open');

// 10. Same email, different company: the existing customer is not merged. The conversion stops with a clear reason.
db.prepare("INSERT INTO customers(id, match_key, company) VALUES(77, 'e:shared@example.test', 'Shared Mail Holdings')").run();
const lead3 = db.prepare("INSERT INTO leads(contact_name, company, email, status, stage, updated_at, created_at) VALUES('Cy Dale','Dale Painting','shared@example.test','In Review','worked',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
const before3 = customers;
LC.startFor(lead3, 'staff@example.test');
const c3 = db.prepare('SELECT * FROM lead_conversions WHERE lead_id=? ORDER BY id DESC LIMIT 1').get(lead3);
assert.strictEqual(c3.status, 'open', 'a shared email with a different company is not converted automatically');
assert.strictEqual(db.prepare("SELECT status FROM lead_conversion_steps WHERE conversion_id=? AND step='verify_customer'").get(c3.id).status, 'review', 'the customer step waits for review');
assert.ok(/#77/.test(c3.failure_reason), 'the reason names the possible customer');
assert.strictEqual(customers, before3, 'no customer is merged or created');
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=? AND status IN ('open','in_progress','waiting')").get(lead3).n, 1, 'one management exception is raised');

console.log('lead-conversion: all checks passed');

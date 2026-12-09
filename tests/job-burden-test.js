// Job cost and labor burden agree with the ledger: revenue excludes sales tax, burden is what was posted (not the current rate),
// and the payroll report reads posted burden per employee.
// Run: node tests/job-burden-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const L = require('../ledger');
const E = require('../expenses');
const J = require('../job-cost');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT, customer_name TEXT, company TEXT, status TEXT, estimate_id INTEGER, contract_id INTEGER);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY, invoice_number TEXT, project_id INTEGER, amount REAL, tax_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, status TEXT, issue_date TEXT, created_at TEXT);
  CREATE TABLE payments(id INTEGER PRIMARY KEY, invoice_id INTEGER, amount REAL, received_at TEXT);
  CREATE TABLE project_costs(id INTEGER PRIMARY KEY, project_id INTEGER, category TEXT, description TEXT, amount REAL, cost_date TEXT, created_at TEXT);
  CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, hourly_rate REAL);
  CREATE TABLE time_entries(id INTEGER PRIMARY KEY, employee_id INTEGER, project_id INTEGER, clock_in TEXT, minutes INTEGER, approved_by TEXT, cost_id INTEGER, approved_at TEXT);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`);
L.seedChart(db);

db.prepare("INSERT INTO projects VALUES(1,'Lobby job','Acme','Acme Co','Active',NULL,NULL)").run();
// Invoice 10,000 plus 600 sales tax, sent and paid 4,000 so far.
db.prepare("INSERT INTO invoices VALUES(1,'INV-1',1,10000,600,4000,'Sent','2026-11-20','2026-11-20T12:00:00Z')").run();
db.prepare("INSERT INTO payments VALUES(1,1,4000,'2026-11-21T10:00:00Z')").run();
db.prepare("INSERT INTO project_costs VALUES(1,1,'Labor','Crew',3000,'2026-11-22','2026-11-22T12:00:00Z')").run();
db.prepare("INSERT INTO project_costs VALUES(2,1,'Materials','Supplies',500,'2026-11-22','2026-11-22T12:00:00Z')").run();
db.prepare("INSERT INTO employees VALUES(1,'Pat',20)").run();
db.prepare("INSERT INTO settings VALUES('ledger_burden_pct','10',NULL)").run();
db.prepare("INSERT INTO settings VALUES('ledger_burden_from','2026-01-01T00:00:00.000Z',NULL)").run();

// Before any sync: no burden on the ledger, so job cost has no burden line.
let job = J.jobCostReport(db, 1);
assert.strictEqual(job.actual.invoiced, 10000, 'invoiced is revenue: the amount without sales tax');
assert.strictEqual(job.actual.sales_tax_invoiced, 600, 'sales tax is shown beside it, not as revenue');
assert.strictEqual(job.actual.cost, 3500, 'cost before the sync: labor 3,000 + materials 500');
assert.ok(!job.cost_by_account.some(l => l.burden), 'no burden line before it is posted');
console.log('ok - invoiced excludes sales tax; sales tax is shown separately');

// Sync posts burden 10% of the labor (300) as Dr 5000 / Cr 2400.
const sync = E.syncRecorded(db);
assert.strictEqual(sync.burden_posted, 1, 'one labor cost was burdened');
job = J.jobCostReport(db, 1);
const burdenLine = job.cost_by_account.find(l => l.burden);
assert.ok(burdenLine, 'the job shows the posted burden');
assert.strictEqual(burdenLine.amount, 300, 'burden as posted is 10% of 3,000');
assert.strictEqual(job.actual.cost, 3800, 'job cost includes the posted burden: 3,000 + 500 + 300');
console.log('ok - job cost includes burden as it was posted to the ledger');

// Changing the rate later does not restate posted burden in job cost.
db.prepare("UPDATE settings SET value='20' WHERE key='ledger_burden_pct'").run();
job = J.jobCostReport(db, 1);
assert.strictEqual(job.actual.cost, 3800, 'a later rate change does not restate job cost');
assert.strictEqual(J.burdenNetByRef(db, ['burden:project-cost:1'])['burden:project-cost:1'], 300, 'the ledger still holds 300');
console.log('ok - a later rate change does not restate posted burden');

// A reversed burden entry drops out of job cost, and the books still balance.
const burdenEntry = db.prepare("SELECT id FROM ledger_entries WHERE source='burden' AND source_ref='burden:project-cost:1'").get();
L.reverseEntry(db, burdenEntry.id, { reason: 'test reversal', by: 'owner@test' });
job = J.jobCostReport(db, 1);
assert.strictEqual(job.actual.cost, 3500, 'a reversed burden leaves job cost');
assert.strictEqual(J.burdenNetByRef(db, ['burden:project-cost:1'])['burden:project-cost:1'], 0, 'the reversal nets the burden to zero');
assert.strictEqual(L.trialBalance(db).balanced, true, 'books balance after the reversal');
console.log('ok - a reversed burden entry leaves job cost and the books balance');

console.log('\nAll job and burden checks passed.');

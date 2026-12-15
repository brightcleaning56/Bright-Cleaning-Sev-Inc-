// Checks the closeout exception rules against small in-memory tables that use the same column names as the app.
// Each rule is checked on both sides: a problem that must be counted, and a near-miss that must not be.
// Run: node tests/closeout-exceptions-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const closeout = require('../closeout-exceptions');

const DATE = '2026-12-15';
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE invoices(id INTEGER PRIMARY KEY, status TEXT, due_date TEXT, amount REAL, paid_amount REAL);
  CREATE TABLE contracts(id INTEGER PRIMARY KEY, signature_status TEXT, end_date TEXT, status TEXT);
  CREATE TABLE visits(id INTEGER PRIMARY KEY, date TEXT, status TEXT);
  CREATE TABLE visit_crew(visit_id INTEGER, employee_id INTEGER);
  CREATE TABLE time_entries(id INTEGER PRIMARY KEY, employee_id INTEGER, visit_id INTEGER, project_id INTEGER, minutes INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, labor_hours REAL);
  CREATE TABLE projects(id INTEGER PRIMARY KEY, estimate_id INTEGER, status TEXT);
`);

// Invoices: 1 counted (past due, balance owed); 2 paid in full; 3 not yet due; 4 draft; 5 void.
db.exec(`INSERT INTO invoices VALUES
  (1,'Sent','2026-12-01',100,0), (2,'Sent','2026-12-01',100,100), (3,'Sent','2026-12-20',100,0),
  (4,'Draft','2026-12-01',100,0), (5,'Void','2026-12-01',100,0)`);
// Contracts: 1 counted (signed, ends in 30 days); 2 ends in 90 days; 3 not signed; 4 archived.
db.exec(`INSERT INTO contracts VALUES
  (1,'Signed','2027-01-14',''), (2,'Signed','2027-03-15',''), (3,'Not sent','2027-01-14',''), (4,'Signed','2027-01-14','Archived')`);
// Visits: 1 on the day, crew 7 never clocked it (counted); 2 crew 8 clocked it (not); 3 cancelled (not); 4 another day (not).
db.exec(`INSERT INTO visits VALUES (1,'${DATE}','Scheduled'), (2,'${DATE}','Scheduled'), (3,'${DATE}','Cancelled'), (4,'2026-12-16','Scheduled')`);
db.exec(`INSERT INTO visit_crew VALUES (1,7), (2,8), (3,9), (4,10)`);
db.exec(`INSERT INTO time_entries VALUES (1,8,2,NULL,240)`);
// Labor: estimate 10 h. Project 1 logged 700 min (11.7 h, over 11 h) -> counted. Project 2 logged 600 min (exactly 10 h) -> not.
// Project 3 is over but complete -> not.
db.exec(`INSERT INTO estimates VALUES (1,10), (2,10), (3,10)`);
db.exec(`INSERT INTO projects VALUES (1,1,'Active'), (2,2,'Active'), (3,3,'Complete')`);
db.exec(`INSERT INTO time_entries VALUES (2,1,NULL,1,700), (3,1,NULL,2,600), (4,1,NULL,3,900)`);

const rows = closeout(db, { date: DATE });
const byKind = Object.fromEntries(rows.map(r => [r.kind, r]));

assert.strictEqual(byKind.overdue_invoices && byKind.overdue_invoices.count, 1, 'only invoice 1 is past due with a balance: ' + JSON.stringify(rows));
assert.strictEqual(byKind.expiring_contracts && byKind.expiring_contracts.count, 1, 'only contract 1 ends within 60 days: ' + JSON.stringify(rows));
assert.strictEqual(byKind.unclocked_staff && byKind.unclocked_staff.count, 1, 'only crew 7 on visit 1 has no time logged: ' + JSON.stringify(rows));
assert.strictEqual(byKind.labor_overrun && byKind.labor_overrun.count, 1, 'only project 1 is over the estimate by more than 10%: ' + JSON.stringify(rows));

// Every rule shows its own text, and a rule with nothing to report is not listed at all.
assert.ok(rows.every(r => typeof r.text === 'string' && r.text.length > 10), 'each exception has readable text');
assert.strictEqual(rows.length, 4, 'four rules fire, no more: ' + JSON.stringify(rows));

// A quiet day: the day-based rules stay silent. Labor overrun is a project-level state (like the overdue counts), so it still shows.
const quiet = closeout(db, { date: '2026-11-02' });
assert.deepStrictEqual(quiet.map(r => r.kind), ['labor_overrun'], 'a quiet day shows only the project-level labor overrun: ' + JSON.stringify(quiet));

// A missing table skips its rule instead of failing the closeout.
const bare = new Database(':memory:');
assert.deepStrictEqual(closeout(bare, { date: DATE }), [], 'no tables: no exceptions and no crash');

// The date must be a business date.
assert.throws(() => closeout(db, { date: 'tomorrow' }), /business date/, 'a bad date is refused');

console.log('closeout exception rules: 4 rules checked, both sides, plus quiet day, missing tables and bad date');

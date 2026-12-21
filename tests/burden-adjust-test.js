// A cost correction on a labor line that has labor burden must not crash (2026-12-21 audit: burdenAdjust used an
// undeclared name). Run: node tests/burden-adjust-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const L = require('../ledger');
const E = require('../expenses');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT, customer_name TEXT, company TEXT, status TEXT, estimate_id INTEGER, contract_id INTEGER);
  CREATE TABLE project_costs(id INTEGER PRIMARY KEY, project_id INTEGER, category TEXT, description TEXT, amount REAL, cost_date TEXT, created_at TEXT);
  CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, hourly_rate REAL);
  CREATE TABLE time_entries(id INTEGER PRIMARY KEY, employee_id INTEGER, project_id INTEGER, clock_in TEXT, minutes INTEGER, approved_by TEXT, cost_id INTEGER, approved_at TEXT);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`);
L.seedChart(db);
db.prepare("INSERT INTO projects VALUES(1,'Lobby job','Acme','Acme Co','Active',NULL,NULL)").run();
db.prepare("INSERT INTO project_costs VALUES(1,1,'Labor','Crew',300,'2026-11-22','2026-11-22T12:00:00Z')").run();
db.prepare("INSERT INTO settings VALUES('ledger_burden_pct','20',NULL)").run();
db.prepare("INSERT INTO settings VALUES('ledger_burden_from','2026-01-01T00:00:00.000Z',NULL)").run();

// Post the burden on the labor line (20% of 300 = 60).
E.syncRecorded(db);
const posted = db.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE source='burden' AND source_ref='burden:project-cost:1'").get().n;
assert.strictEqual(posted, 1, 'burden is posted on the labor line');

// Correcting that labor up by 100 (burden 20 more) and down by 50 (burden 10 back) must both work.
const up = E.burdenAdjust(db, { account: '5000', delta: 100, date: '2026-11-23', ref: 'burden-adj:test:up', memo: 'up', by: 'test', originalRef: 'burden:project-cost:1' });
assert.strictEqual(up, 20, 'a 100 increase adds 20 of burden');
const down = E.burdenAdjust(db, { account: '5000', delta: -50, date: '2026-11-24', ref: 'burden-adj:test:down', memo: 'down', by: 'test', originalRef: 'burden:project-cost:1' });
assert.strictEqual(down, 10, 'a 50 decrease removes 10 of burden');

// A correction without a posted original does nothing (no burden to follow).
assert.strictEqual(E.burdenAdjust(db, { account: '5000', delta: 100, date: '2026-11-25', ref: 'burden-adj:test:none', memo: 'none', by: 'test', originalRef: 'burden:project-cost:999' }), 0, 'no original, no adjustment');

console.log('ok - a labor correction with burden set posts the burden change instead of failing');
console.log('PASS  burden adjustment: corrections on burdened labor post the change, no crash');

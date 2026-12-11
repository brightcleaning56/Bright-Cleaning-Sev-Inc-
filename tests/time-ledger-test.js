// Checks that a correction to approved time posts only the change against what the ledger already holds.
// Before this fix, a correction made before the ledger sync posted the change AND the sync later posted the new cost,
// so the labor was counted twice (2Y-X instead of Y).
// Run: node tests/time-ledger-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const L = require('../ledger');
const E = require('../expenses');
const { correctApproved } = require('../adjust-time');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE project_costs(id INTEGER PRIMARY KEY, project_id INTEGER, category TEXT, description TEXT, amount REAL, cost_date TEXT, created_at TEXT);
    CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, hourly_rate REAL);
    CREATE TABLE time_entries(id INTEGER PRIMARY KEY, employee_id INTEGER, project_id INTEGER, visit_id INTEGER, cost_id INTEGER,
      clock_in TEXT, clock_out TEXT, minutes INTEGER, approved_by TEXT, labor_rate REAL, labor_cost REAL, break_minutes INTEGER,
      overtime_minutes INTEGER, time_flag TEXT);
  `);
  L.seedChart(db);
  db.prepare("INSERT INTO employees VALUES(1,'Pat',20)").run();
  // One approved hour, unassigned to a job, at $20 an hour = $20.
  db.prepare("INSERT INTO time_entries VALUES(1,1,NULL,NULL,NULL,'2026-11-23T08:00:00.000Z','2026-11-23T09:00:00.000Z',60,'owner',NULL,20,0,0,NULL)").run();
  return db;
}

// Net labor on the ledger (account 6100 = payroll not assigned to a job): debits minus credits, in dollars.
const laborOnLedger = db => {
  const r = db.prepare("SELECT COALESCE(SUM(l.debit_cents - l.credit_cents),0) n FROM ledger_lines l WHERE l.account_code='6100'").get();
  return r.n / 100;
};

// Case 1: corrected BEFORE the ledger sync. Nothing is on the ledger yet, so the correction posts nothing and the sync posts once.
{
  const db = fresh();
  const r = correctApproved(db, { id: 1, clock_in: '2026-11-23T08:00:00.000Z', clock_out: '2026-11-23T10:00:00.000Z', reason: 'stayed longer', by: 'owner', today: '2026-11-24' });
  assert.strictEqual(r.status, 200, 'the correction is accepted');
  assert.strictEqual(laborOnLedger(db), 0, 'a correction before the sync posts nothing to the ledger');
  const s = E.syncRecorded(db);
  assert.strictEqual(s.payroll_posted, 1, 'the sync posts the corrected entry once');
  assert.strictEqual(laborOnLedger(db), 40, 'labor on the ledger is the corrected cost (2 h at $20), counted once');
  console.log('ok - correction before sync: ledger holds the corrected cost once');
}

// Case 2: corrected AFTER the ledger sync. The correction posts only the difference (+$20), so the total is the corrected cost.
{
  const db = fresh();
  E.syncRecorded(db);
  assert.strictEqual(laborOnLedger(db), 20, 'the sync posted the original $20');
  const r = correctApproved(db, { id: 1, clock_in: '2026-11-23T08:00:00.000Z', clock_out: '2026-11-23T10:00:00.000Z', reason: 'stayed longer', by: 'owner', today: '2026-11-24' });
  assert.strictEqual(r.status, 200, 'the correction is accepted');
  assert.strictEqual(r.delta, 20, 'the correction posts the $20 difference');
  assert.strictEqual(laborOnLedger(db), 40, 'labor on the ledger is the corrected cost, not the original plus the full corrected cost');
  const again = E.syncRecorded(db);
  assert.strictEqual(again.payroll_posted, 0, 'a second sync does not post the entry again');
  assert.strictEqual(laborOnLedger(db), 40, 'the second sync leaves the ledger unchanged');
  console.log('ok - correction after sync: only the difference is posted, and sync does not repeat it');
}

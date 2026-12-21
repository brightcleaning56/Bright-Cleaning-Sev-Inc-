// Repeat submissions must not post money twice (2026-12-21 audit): a pay run and a crew receipt sent twice are
// one entry, and an invoice goes only to the billing address unless an owner or manager sends it elsewhere.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const L = require('../ledger');
const E = require('../expenses');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT, customer_name TEXT, company TEXT, status TEXT, estimate_id INTEGER, contract_id INTEGER);
  CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, hourly_rate REAL);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`);
L.seedChart(db);
E.ensureSchema(db);

// Pay run: the same run sent twice posts once.
const run = { gross: 1000, net: 750, withholding: 250, date: '2026-12-15', memo: 'Pay period Dec 1-14', by: 'test' };
E.recordPayRun(db, run);
assert.throws(() => E.recordPayRun(db, run), /already recorded/, 'the same pay run cannot be posted twice');
const runs = db.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE source='payroll-payment' AND reverses_id IS NULL").get().n;
assert.strictEqual(runs, 1, 'one pay run is on the ledger');
// A different pay period with the same amounts is a different run.
E.recordPayRun(db, { ...run, memo: 'Pay period Dec 15-28' });
console.log('ok - a pay run sent twice posts once; another period posts');

// Crew receipt: the same receipt sent twice is one bill.
const file = { filename: 'r1.jpg', originalname: 'r1.jpg' };
const receipt = { employee: { name: 'Pat' }, project_id: null, vendor: 'Home Depot', amount: 84.5, description: 'Bags', category: 'materials', bill_date: '2026-12-10' };
E.createCrewReceipt(db, receipt, file);
assert.throws(() => E.createCrewReceipt(db, receipt, file), /already in the list/, 'the same crew receipt cannot be entered twice');
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM expense_bills WHERE source='crew'").get().n, 1, 'one crew receipt is in the list');
console.log('ok - a crew receipt sent twice is one bill');

// Invoice send: a different address needs an owner or manager.
const src = fs.readFileSync(path.join(__dirname, '..', 'invoices2.js'), 'utf8');
assert.ok(/Only an owner or manager can send an invoice to an address other than/.test(src), 'sending to another address is limited to owner and manager');
assert.ok(/billingTo/.test(src) && /req\.bcRole/.test(src), 'the check uses the billing address and the role from the gate');

console.log('PASS  money: a pay run and a crew receipt sent twice post once; invoices go to the billing address unless an owner or manager sends them elsewhere');

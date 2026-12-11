// End-to-end accounting integrity: invoices, payments, refunds, credit notes, advance billing, voids and reports
// must agree with each other. Each check is a number the owner would rely on (tax owed, cash, receivables, P&L).
// Run: node tests/accounting-integrity-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const L = require('../ledger');
const IL = require('../invoice-ledger');
const R = require('../ledger-reports');
const RC = require('../receivables');

function fresh() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE invoices(id INTEGER PRIMARY KEY, invoice_number TEXT, amount REAL, status TEXT, issue_date TEXT, created_at TEXT, due_date TEXT);
    CREATE TABLE payments(id INTEGER PRIMARY KEY, invoice_id INTEGER, amount REAL, received_at TEXT);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
  `);
  IL.ensureTaxColumn(db);
  L.seedChart(db);
  return db;
}
const inv = (db, id, o) => db.prepare('INSERT INTO invoices(id,invoice_number,amount,status,issue_date,created_at,tax_amount,billing_kind) VALUES(?,?,?,?,?,?,?,?)')
  .run(id, 'INV-' + id, o.amount, o.status || 'Sent', o.issue_date || '2026-11-05', null, o.tax || 0, o.kind || 'arrears');
const pay = (db, id, invoiceId, amount, date) => db.prepare('INSERT INTO payments(id,invoice_id,amount,received_at) VALUES(?,?,?,?)').run(id, invoiceId, amount, date + 'T12:00:00Z');
const acct = (db, code) => L.trialBalance(db).accounts.find(a => a.code === code).balance;

// 1. A taxed invoice: revenue is the net amount, sales tax goes to 2100, and the receivable is the total.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  IL.syncAll(db);
  assert.strictEqual(acct(db, '4000'), 100, 'revenue is the net amount');
  assert.strictEqual(acct(db, '2100'), 6, 'sales tax payable is the tax');
  assert.strictEqual(acct(db, '1100'), 106, 'receivable is amount plus tax');
  const tr = L.trialBalance(db);
  assert.strictEqual(tr.balanced, true, 'trial balance balances');
  console.log('ok - taxed invoice: revenue 100, tax 6, receivable 106');
}

// 2. Payment in full, then the tax report agrees with the sales-tax ledger account.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  pay(db, 1, 1, 106, '2026-11-10');
  IL.syncAll(db);
  assert.strictEqual(acct(db, '1000'), 106, 'cash received');
  assert.strictEqual(acct(db, '1100'), 0, 'receivable cleared');
  const tie = IL.tieOut(db);
  assert.strictEqual(tie.tied_out, true, 'receivables tie out to invoices owed');
  const tr2 = R.taxReport(db, {});
  assert.strictEqual(tr2.tax_collected, 6, 'tax report collected matches ledger');
  assert.strictEqual(tr2.tax_liability, 6, 'tax report liability matches sales tax payable');
  console.log('ok - payment clears receivable and ties out');
}

// 3. Credit note on a taxed invoice must also reduce the sales tax owed, in proportion. (Gap found by audit.)
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  IL.syncAll(db);
  RC.recordCredit(db, { invoiceId: 1, amount: 53, date: '2026-11-12', reason: 'Re-clean', by: 'test' });
  IL.syncAll(db);
  // 53 of the 106 owed is credited: 53/106 of the 6 tax is 3 of tax, 50 of revenue.
  assert.strictEqual(acct(db, '2100'), 3, 'sales tax owed reduces by the tax part of the credit');
  assert.strictEqual(acct(db, '1100'), 53, 'receivable reduced by the full credit');
  assert.strictEqual(L.trialBalance(db).balanced, true);
  console.log('ok - credit note splits tax from revenue');
}

// 4. Refund on a paid invoice: cash and receivable move together and the tie-out still holds.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  pay(db, 1, 1, 106, '2026-11-10');
  IL.syncAll(db);
  RC.recordRefund(db, { invoiceId: 1, amount: 20, date: '2026-11-15', reason: 'Missed room', by: 'test' });
  IL.syncAll(db);
  assert.strictEqual(acct(db, '1000'), 86, 'cash after refund');
  assert.strictEqual(acct(db, '1100'), 20, 'receivable reopens by the refund');
  assert.strictEqual(IL.tieOut(db).tied_out, true, 'tie-out holds after refund');
  console.log('ok - refund moves cash and receivable together');
}

// 5. Void an invoice with no payments: everything it posted is reversed, including tax.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  IL.syncAll(db);
  db.prepare("UPDATE invoices SET status='Void' WHERE id=1").run();
  IL.syncAll(db);
  assert.strictEqual(acct(db, '4000'), 0, 'voided revenue is zero');
  assert.strictEqual(acct(db, '2100'), 0, 'voided tax is zero');
  assert.strictEqual(acct(db, '1100'), 0, 'voided receivable is zero');
  console.log('ok - void reverses revenue, tax and receivable');
}

// 6. Advance billing: the amount is a deposit (liability), not revenue, until earned.
{
  const db = fresh();
  inv(db, 1, { amount: 500, tax: 0, kind: 'advance' });
  IL.syncAll(db);
  assert.strictEqual(acct(db, '4000'), 0, 'no revenue on an advance invoice');
  assert.strictEqual(acct(db, '2200'), 500, 'held as customer deposit');
  IL.earnDeposit(db, { invoiceId: 1, amount: 200, date: '2026-11-20', note: 'Week 1', by: 'test' });
  assert.strictEqual(acct(db, '4000'), 200, 'earned part is revenue');
  assert.strictEqual(acct(db, '2200'), 300, 'deposit left');
  assert.strictEqual(L.trialBalance(db).balanced, true);
  console.log('ok - advance billing holds deposit until earned');
}

// 7. The statements agree: balance sheet balances, and the cash-flow ending cash equals the cash account.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 6 });
  inv(db, 2, { amount: 300, tax: 18 });
  pay(db, 1, 1, 106, '2026-11-10');
  pay(db, 2, 2, 100, '2026-11-11');
  IL.syncAll(db);
  RC.recordRefund(db, { invoiceId: 2, amount: 25, date: '2026-11-14', reason: 'Late', by: 'test' });
  IL.syncAll(db);
  const bs = R.balanceSheet(db, {});
  assert.strictEqual(bs.balances, true, 'balance sheet balances');
  const cf = R.cashFlowStatement(db, {});
  assert.strictEqual(cf.ending_cash, acct(db, '1000'), 'cash-flow ending cash equals cash on the ledger');
  console.log('ok - balance sheet balances and cash-flow ending cash equals cash');
}

// 8. Ledger rules: a rounding-sensitive amount still balances.
{
  const db = fresh();
  L.postEntry(db, { date: '2026-11-05', memo: 'Rounding', source: 'invoice', sourceRef: 'invoice:r', lines: [{ account: '1100', debit: 1.005 }, { account: '4000', credit: 1.005 }] });
  assert.strictEqual(L.trialBalance(db).balanced, true, 'half-cent amounts still balance');
  console.log('ok - half-cent amounts balance');
}

// 9. Dating: an evening card payment (stored in UTC) is dated on the business day, Central time, not tomorrow.
{
  const db = fresh();
  inv(db, 1, { amount: 100, tax: 0 });
  db.prepare('INSERT INTO payments(id,invoice_id,amount,received_at) VALUES(?,?,?,?)').run(1, 1, 100, '2026-11-21T02:30:00.000Z'); // 8:30 pm Central, Nov 20
  IL.syncAll(db);
  const entry = db.prepare("SELECT entry_date FROM ledger_entries WHERE source='payment'").get();
  assert.strictEqual(entry.entry_date, '2026-11-20', 'evening payment is dated on the business day');
  console.log('ok - evening card payment dated on the Central business day');
}

// 10. A credit on an advance invoice takes back the held deposit first; the rest reduces revenue.
{
  const db = fresh();
  inv(db, 1, { amount: 500, tax: 0, kind: 'advance' });
  IL.syncAll(db);
  RC.recordCredit(db, { invoiceId: 1, amount: 100, date: '2026-11-12', reason: 'Skipped visit', by: 'test' });
  assert.strictEqual(acct(db, '2200'), 400, 'credit takes the deposit back');
  assert.strictEqual(acct(db, '4900'), 0, 'no revenue reduction while deposit covers it');
  IL.earnDeposit(db, { invoiceId: 1, amount: 200, date: '2026-11-20', note: 'Week 1', by: 'test' });
  RC.recordCredit(db, { invoiceId: 1, amount: 300, date: '2026-11-22', reason: 'Re-clean', by: 'test' });
  assert.strictEqual(acct(db, '2200'), 0, 'deposit fully used');
  assert.strictEqual(acct(db, '4900'), -100, 'the part beyond the deposit is a revenue reduction (contra revenue shows as a debit)');
  assert.strictEqual(acct(db, '4000'), 200, 'earned revenue unchanged');
  assert.strictEqual(L.trialBalance(db).balanced, true);
  assert.strictEqual(IL.tieOut(db).tied_out, true, 'receivables still tie out');
  console.log('ok - advance-invoice credits use the deposit first');
}

// 11. Command Center: a payment received at 8:30 pm Central on the 20th is collected that day, and a payment
// the day before is not counted in the same period's window.
{
  const bz = require('../bizdate');
  const [a, b] = bz.window('2026-11-20', '2026-11-20');
  assert.ok('2026-11-21T02:30:00.000Z' >= a && '2026-11-21T02:30:00.000Z' < b, 'evening payment is inside its business day window');
  assert.ok('2026-11-20T12:00:00.000Z' >= a && '2026-11-20T12:00:00.000Z' < b, 'noon UTC manual payment is inside the same day');
  console.log('ok - payment windows follow the business day');
}

// 12. Pay run: gross wages clear accrued payroll, net pay goes to cash, withholdings are owed until remitted.
{
  const db = fresh();
  const E = require('../expenses');
  // Work accrued first: 1,000 of wages earned (labor expense, accrued payroll).
  L.postEntry(db, { date: '2026-11-05', memo: 'Wages earned', source: 'payroll', sourceRef: 'time:1', lines: [{ account: '6100', debit: 1000 }, { account: '2300', credit: 1000 }] });
  E.recordPayRun(db, { gross: 1000, net: 760, withholding: 240, date: '2026-11-07', memo: 'Pay period Nov 1-7' });
  assert.strictEqual(acct(db, '2300'), 0, 'accrued payroll cleared by the gross');
  assert.strictEqual(acct(db, '1000'), -760, 'cash paid out is net pay only');
  assert.strictEqual(acct(db, '2400'), 240, 'withholdings owed until remitted');
  E.recordPayrollPayment(db, { kind: 'taxes', amount: 240, date: '2026-11-15', memo: 'Nov 1-7 withholdings' });
  assert.strictEqual(acct(db, '2400'), 0, 'remitting clears payroll taxes payable');
  assert.strictEqual(L.trialBalance(db).balanced, true, 'books balance after the pay run');
  assert.throws(() => E.recordPayRun(db, { gross: 1000, net: 700, withholding: 240, date: '2026-11-07', memo: 'x' }), /must equal/);
  console.log('ok - pay run clears gross accrual; withholdings are owed until remitted');
}

console.log('accounting-integrity: all checks passed');

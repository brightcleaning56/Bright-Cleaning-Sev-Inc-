// Checks the pay register import: any provider's CSV is parsed, checked row by row, previewed, and posted once as a pay run.
// Run: node tests/payroll-import-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const L = require('../ledger');
const PI = require('../payroll-import');

const db = new Database(':memory:');
db.exec('CREATE TABLE audit_log(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT)');
L.seedChart(db);
const bal = code => L.trialBalance(db).accounts.find(a => a.code === code).balance;

// Wages earned first, as the time system posts them: 2,600 of accrued payroll.
L.postEntry(db, { date: '2026-11-07', memo: 'Wages earned', source: 'payroll', sourceRef: 'time:x', lines: [{ account: '6100', debit: 2600 }, { account: '2300', credit: 2600 }] });

// A provider export: quoted names with commas, $ and thousands separators, a total row, and CRLF line endings. Byte-order mark at the start.
const csv = '\uFEFF' + [
  'Employee,Gross Pay,Net Pay,Employee Withholding',
  '"Doe, Jane","$1,200.00","$900.00","$300.00"',
  'Smith John,"1,400.00",1000.00,400.00',
  'Total,"2,600.00","1,900.00","700.00"',
].join('\r\n');
const mapping = { gross: 'Gross Pay', net: 'Net Pay', withholding: 'Employee Withholding', employee: 'Employee' };

// 1. Parsing and totals: the provider's total row is skipped, amounts read with $ and commas.
{
  const a = PI.analyze(csv, mapping);
  assert.strictEqual(a.rows, 2, 'two employees, total row not added again');
  assert.strictEqual(a.gross, 2600);
  assert.strictEqual(a.net, 1900);
  assert.strictEqual(a.withholding, 700);
  assert.deepStrictEqual(a.errors, []);
  assert.strictEqual(a.balanced, true);
  console.log('ok - provider file parsed: 2 employees, gross 2,600, net 1,900, withholding 700');
}

// 2. Row check: a row where gross is not net plus withholding is reported by row number, and the file cannot post.
{
  const bad = 'Employee,Gross,Net,Withholding\nA,100,80,15\nB,50,40,10';
  const a = PI.analyze(bad, { gross: 'Gross', net: 'Net', withholding: 'Withholding', employee: 'Employee' });
  assert.ok(a.errors.some(e => /Row 2/.test(e)), 'row 2 is reported');
  assert.throws(() => PI.commit(db, { text: bad, mapping: { gross: 'Gross', net: 'Net', withholding: 'Withholding' }, provider: 'Gusto', date: '2026-11-07', memo: 'x', by: 'o@t' }), /Fix the file/);
  console.log('ok - a row that does not add up is reported by row number and blocks posting');
}

// 3. A missing column is named in the error, with the columns that were found.
{
  assert.throws(() => PI.analyze(csv, { gross: 'Gross', net: 'Net Pay' }), /no column named "Gross"/);
  console.log('ok - a wrong column name is reported with the columns found');
}

// 4. Commit posts one pay run from the server's own totals: wages off accrued payroll, net to cash, withholdings owed.
{
  const r = PI.commit(db, { text: csv, mapping, provider: 'ADP', date: '2026-11-07', memo: 'Nov 1-7', by: 'owner@test' });
  assert.strictEqual(bal('2300'), 0, 'accrued payroll cleared by gross');
  assert.strictEqual(bal('1000'), -1900, 'cash paid is net pay');
  assert.strictEqual(bal('2400'), 700, 'withholdings owed until remitted');
  assert.strictEqual(L.trialBalance(db).balanced, true, 'books balance');
  assert.ok(r.entry > 0);
  console.log('ok - pay register posts one pay run: gross off accrual, net to cash, withholdings owed');
}

// 5. The same file cannot be posted twice.
{
  assert.throws(() => PI.commit(db, { text: csv, mapping, provider: 'ADP', date: '2026-11-07', memo: 'again', by: 'owner@test' }), /already imported/);
  assert.strictEqual(bal('1000'), -1900, 'nothing posted by the refused second import');
  console.log('ok - a file already imported is refused');
}

// 6. The column mapping is saved per provider for the next pay register.
{
  assert.strictEqual(PI.analyze(csv, mapping).rows, 2);
  // Read back through the same saved key the route uses.
  const row = db.prepare("SELECT value FROM settings WHERE key='payroll_map:adp'").get();
  assert.deepStrictEqual(JSON.parse(row.value).gross, 'Gross Pay');
  console.log('ok - mapping saved for the provider');
}

console.log('payroll-import: all checks passed');

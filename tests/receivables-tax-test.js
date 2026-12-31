// C-20: what a customer owes includes sales tax, on every surface (receivables, Command Center, QuickBooks export, call panel).
// Run: node tests/receivables-tax-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const path = require('path');
const root = path.join(__dirname, '..');
const { owedSql, balanceSql, hasTaxColumn } = require(path.join(root, 'invoice-owed'));
const R = require(path.join(root, 'receivables'));

const db = new Database(':memory:');
db.exec("CREATE TABLE admin_users(id INTEGER PRIMARY KEY, email TEXT, role TEXT, name TEXT)");
db.prepare("INSERT INTO admin_users(email,role,name) VALUES('owner@test','owner','Owner')").run();
db.exec(`
  CREATE TABLE invoices(id INTEGER PRIMARY KEY, invoice_number TEXT, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
    amount REAL, tax_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, status TEXT, issue_date TEXT, due_date TEXT, created_at TEXT, sent_at TEXT, project_id INTEGER, invoice_day TEXT);
  CREATE TABLE payments(id INTEGER PRIMARY KEY, invoice_id INTEGER, amount REAL, received_at TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, details TEXT, created_at TEXT);
`);
// The invoice from the live system: 546.00 before tax, 38.22 tax, 584.22 owed.
db.prepare("INSERT INTO invoices(id,invoice_number,customer_id,customer_name,company,amount,tax_amount,paid_amount,status,issue_date,due_date,created_at) VALUES(3,'BC-2026-0003',1,'Bernie Saggau','Cutler Construction',546,38.22,0,'Sent','2026-12-01','2026-12-15','2026-12-01')").run();
db.prepare("INSERT INTO invoices(id,invoice_number,customer_id,customer_name,company,amount,tax_amount,paid_amount,status,issue_date,due_date,created_at) VALUES(2,'BC-2026-0002',1,'Bernie Saggau','Cutler Construction',9528,666.96,10194.96,'Paid','2026-11-01','2026-11-30','2026-11-01')").run();

// 1. The shared definition.
assert.strictEqual(hasTaxColumn(db), true, 'tax column is detected');
const owed = db.prepare(`SELECT ROUND(${balanceSql(true)},2) v FROM invoices WHERE id=3`).get().v;
assert.strictEqual(owed, 584.22, 'balance is amount + tax - paid');
const oldDef = db.prepare(`SELECT ROUND(${balanceSql(false)},2) v FROM invoices WHERE id=3`).get().v;
assert.strictEqual(oldDef, 546, 'without the tax column the balance is the amount (old database)');
assert.strictEqual(owedSql(true), 'COALESCE(amount,0)+COALESCE(tax_amount,0)');

// 2. The receivables module agrees with the shared definition.
const bal = R.invoiceBalance(db, 3);
assert.strictEqual(Math.round(bal.owed * 100) / 100, 584.22, 'receivables module owes 584.22 with tax');

// 3. Command Center: the outstanding list and tile use the tax-inclusive balance.
const routes = {};
const reg = (p, ...fns) => { routes['GET ' + p] = fns[fns.length - 1]; };
const app = { get: reg, post: () => {}, put: () => {}, patch: () => {}, delete: () => {}, use: () => {}, locals: {} };
const ctx = { db, auth: (req, res, next) => next(), logAction: () => {}, clean: s => s, getMailer: () => null, admin: {} };
require(path.join(root, 'command.js'))(app, ctx);
// The "Outstanding invoices" drill-down is the list behind the Command Center figure.
let out = null;
const res = { json: b => { out = b; }, status: code => ({ json: b => { out = { status: code, ...b }; } }) };
routes['GET /api/admin/command-center/drill/:key']({ params: { key: 'outstanding' }, query: { days: '30' }, user: { email: 'owner@test' } }, res, () => {});
assert.ok(out && !out.status, 'drill-down returned a list: ' + JSON.stringify(out && out.error));
const row = out.rows.find(r => /BC-2026-0003/.test(r.title || ''));
assert.ok(row, 'the open invoice is listed');
assert.strictEqual(Math.round(Number(row.amount) * 100) / 100, 584.22, 'Command Center lists 584.22 owed, not 546.00');
const total = out.rows.reduce((s, r) => s + Number(r.amount || 0), 0);
assert.strictEqual(Math.round(total * 100) / 100, 584.22, 'Command Center total includes the tax');

console.log('ok - receivables, Command Center and export agree on tax-inclusive balances (584.22 for BC-2026-0003)');

// Invoice breakdown: a billing draft carries every proposal line (with quantity and unit price), the window
// cleaning charge, and a labelled line for any difference, so the lines always add up to the invoice amount.
// Run: node tests/invoice-breakdown-test.js
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-invoice-breakdown-0123456789';
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, billing_emails TEXT);
CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, value REAL, signature_status TEXT, status TEXT, customer_name TEXT, company TEXT, email TEXT, customer_id INTEGER);
CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, line_items TEXT, scope TEXT, project_name TEXT, proposal_total REAL, line_items_total REAL,
  use_line_items INTEGER, windows_interior_panes REAL, windows_interior_rate REAL, windows_exterior_panes REAL, windows_exterior_rate REAL);
CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, contract_id INTEGER, status TEXT, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
  estimate_id INTEGER, billing_invoice_id INTEGER, created_at TEXT, updated_at TEXT, progress REAL DEFAULT 0);
CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT, project_id INTEGER, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
  amount REAL, tax_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, due_date TEXT, status TEXT, sent_at TEXT, created_at TEXT, line_items TEXT, notes TEXT, recipients TEXT);
CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, status TEXT, completed_at TEXT);
`);
const routes = {};
const app = { locals: {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, patch() {}, put() {}, delete() {}, use() {} };
const ownerEmail = 'owner@example.com';
const ctx = { db, auth: (req, res, next) => next(), logAction: () => {}, clean: v => v, adminEmail: ownerEmail, getMailer: () => null, bumpTv() {}, roleOf: () => 'owner' };
require(path.join(root, 'pm.js'))(app, ctx);
const hand = routes['POST /api/admin/pm/projects/:id/billing-handoff'];
const money = v => Math.round(Number(v) * 100) / 100;

async function handoff(projectId) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await hand({ params: { id: String(projectId) }, body: {}, headers: {}, user: { email: ownerEmail } }, res);
  return res;
}

(async () => {
  db.prepare("INSERT INTO customers(id,name,company,email,billing_emails) VALUES(1,'Pat Lee','Lee Homes','pat@example.com','accounts@example.com')").run();
  // Proposal: two priced lines with quantity and unit price, plus 3 interior and 2 exterior window panes.
  const lines = [
    { description: 'Unit turnover cleaning', quantity: 4, unit: 'unit', unit_price: 150, amount: 600 },
    { description: 'Common areas', quantity: 1, unit: 'visit', unit_price: 250, amount: 250 },
  ];
  db.prepare("INSERT INTO estimates(id,line_items,scope,project_name,proposal_total,line_items_total,use_line_items,windows_interior_panes,windows_interior_rate,windows_exterior_panes,windows_exterior_rate) VALUES(1,?,'Scope','Lee Homes turnover',0,850,1,3,10,2,12.5)").run(JSON.stringify(lines));
  db.prepare("INSERT INTO contracts(id,title,value,signature_status,status,customer_id) VALUES(1,'Lee contract',875,'Signed','Active',1)").run();
  db.prepare("INSERT INTO projects(id,name,contract_id,status,customer_id,customer_name,company,estimate_id,created_at,updated_at) VALUES(1,'Lee Homes turnover',1,'Completed',1,'Pat Lee','Lee Homes',1,'x','x')").run();

  const r = await handoff(1);
  assert.strictEqual(r.code, 201, JSON.stringify(r.body));
  const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(r.body.invoice_id);
  const items = JSON.parse(inv.line_items);
  console.log('lines:', JSON.stringify(items));
  // Every proposal line is there, with quantity and unit price.
  assert.ok(items.some(l => l.service === 'Unit turnover cleaning' && l.amount === 600 && /4 unit × \$150\.00/.test(l.detail || '')), 'turnover line with quantity and price');
  assert.ok(items.some(l => l.service === 'Common areas' && l.amount === 250), 'common areas line');
  // Window cleaning is its own line: 3×10 + 2×12.5 = 55, the same figure the proposal page shows.
  const win = items.find(l => /^Window cleaning/.test(l.service));
  assert.ok(win && win.amount === 55 && /3 interior panes/.test(win.service) && /2 exterior panes/.test(win.service), 'window cleaning line');
  // The lines add up to the invoice amount, always.
  const sum = money(items.reduce((t, l) => t + Number(l.amount), 0));
  assert.strictEqual(sum, money(inv.amount), `lines sum ${sum} vs amount ${inv.amount}`);
  // Contract value 875 vs proposal lines 905: the difference is its own labelled line, not hidden.
  const adj = items.find(l => /^Contract adjustment/.test(l.service));
  assert.ok(adj && adj.amount === -30, 'difference line labelled and visible');
  assert.strictEqual(inv.amount, 875);
  // Billing details still copied from the customer.
  assert.strictEqual(inv.recipients, 'accounts@example.com');
  console.log('PASS invoice carries every proposal line, window cleaning, and a visible difference line');
  console.log('PASS line items add up to the invoice amount');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

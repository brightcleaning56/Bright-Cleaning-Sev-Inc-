// Checks paid revenue by lead source on /api/admin/insights: a paid invoice counts once, under the origin of the lead it came
// from; unpaid invoices are not counted; leads with no source are "Not set"; and a database without invoices returns null.
// Run: node tests/insights-revenue-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const mount = require('../insights');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY, origin TEXT, created_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, lead_id INTEGER, status TEXT, scope_category TEXT, proposal_total REAL, sent_at TEXT, decided_at TEXT, archived_at TEXT);
  CREATE TABLE contracts(id INTEGER PRIMARY KEY, estimate_id INTEGER);
  CREATE TABLE projects(id INTEGER PRIMARY KEY, contract_id INTEGER);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY, project_id INTEGER, amount REAL, status TEXT);
  CREATE TABLE admin_users(email TEXT, role TEXT);
`);
const now = new Date().toISOString();
db.prepare("INSERT INTO leads(id,origin,created_at) VALUES(1,'Website',?),(2,'Referral',?),(3,NULL,?)").run(now, now, now);
db.prepare("INSERT INTO estimates(id,lead_id,status,sent_at) VALUES(10,1,'Approved',?),(11,2,'Approved',?),(12,3,'Approved',?)").run(now, now, now);
db.prepare('INSERT INTO contracts(id,estimate_id) VALUES(100,10),(101,11),(102,12)').run();
db.prepare('INSERT INTO projects(id,contract_id) VALUES(1000,100),(1001,101),(1002,102)').run();
db.prepare("INSERT INTO invoices(id,project_id,amount,status) VALUES(1,1000,500,'Paid'),(2,1000,300,'Paid'),(3,1001,2000,'Sent'),(4,1001,700,'Paid'),(5,1002,250,'Paid')").run();

let handler;
mount({ get: (path, mw, h) => { if (path === '/api/admin/insights') handler = h; } }, { db, auth: (req, res, next) => next(), adminEmail: 'owner@example.com' });
function call() {
  let out;
  const req = { user: { email: 'owner@example.com' }, query: { months: '12' } };
  const res = { status(c) { this.code = c; return this; }, json(b) { out = b; return this; } };
  handler(req, res);
  return out;
}

const body = call();
const rev = Object.fromEntries(body.revenue_by_source.map(g => [g.name, g]));
assert.strictEqual(rev['Website'].paid_revenue, 800, 'two paid invoices on the Website lead: 500 + 300');
assert.strictEqual(rev['Website'].invoices, 2);
assert.strictEqual(rev['Referral'].paid_revenue, 700, 'the unpaid 2000 invoice is not counted');
assert.strictEqual(rev['Not set'].paid_revenue, 250, 'a lead with no source is grouped as Not set');
assert.strictEqual(body.revenue_by_source[0].name, 'Website', 'sorted by paid revenue, largest first');
console.log('PASS  paid revenue by lead source, unpaid invoices excluded, no-source leads grouped');

// A second estimate on the same lead must not count an invoice twice: the invoice belongs to one project.
db.prepare('INSERT INTO estimates(id,lead_id,status,sent_at) VALUES(13,1,\'Approved\',?)').run(now);
db.prepare('INSERT INTO contracts(id,estimate_id) VALUES(103,13)').run();
db.prepare('INSERT INTO projects(id,contract_id) VALUES(1003,103)').run();
db.prepare("INSERT INTO invoices(id,project_id,amount,status) VALUES(6,1003,100,'Paid')").run();
const again = Object.fromEntries(call().revenue_by_source.map(g => [g.name, g]));
assert.strictEqual(again['Website'].paid_revenue, 900, 'a new paid invoice on a second job of the same lead is added once');
console.log('PASS  each invoice counted once');

// A database with no invoices table returns null, not an error.
const bare = new Database(':memory:');
bare.exec('CREATE TABLE leads(id INTEGER PRIMARY KEY, origin TEXT, created_at TEXT); CREATE TABLE estimates(id INTEGER PRIMARY KEY, lead_id INTEGER, status TEXT, scope_category TEXT, proposal_total REAL, sent_at TEXT, decided_at TEXT, archived_at TEXT); CREATE TABLE admin_users(email TEXT, role TEXT);');
let h2;
mount({ get: (p, m, h) => { if (p === '/api/admin/insights') h2 = h; } }, { db: bare, auth: (q, s, n) => n(), adminEmail: 'owner@example.com' });
let out2;
h2({ user: { email: 'owner@example.com' }, query: { months: '12' } }, { status() { return this; }, json(b) { out2 = b; return this; } });
assert.strictEqual(out2.revenue_by_source, null, 'no invoices table: null');
console.log('PASS  no invoices table: null');
console.log('insights-revenue: all checks passed');

// The Reports screen shows the table when the API returns it.
const adminSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(adminSrc.includes('Paid revenue by lead source') && adminSrc.includes('x.revenue_by_source'), 'the insights screen renders revenue by lead source');
console.log('PASS  insights screen renders revenue by lead source');

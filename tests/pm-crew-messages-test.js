// Project detail: crew and office messages and the crew list are returned only to the roles that may read the crew inbox
// (owner, manager, supervisor). Sales and office staff can open the project but get no message or crew data.
// Run: node tests/pm-crew-messages-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, billing_emails TEXT, match_key TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, value REAL, customer_name TEXT, company TEXT, email TEXT, customer_id INTEGER, signature_status TEXT, status TEXT, created_at TEXT, archived_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, line_items TEXT, scope TEXT, project_name TEXT, proposal_total REAL, status TEXT);
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT, contract_id INTEGER, estimate_id INTEGER,
    status TEXT, progress REAL DEFAULT 0, billing_invoice_id INTEGER, created_at TEXT, updated_at TEXT, service TEXT, property_id INTEGER);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT, project_id INTEGER, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
    amount REAL, paid_amount REAL DEFAULT 0, status TEXT, due_date TEXT, created_at TEXT, line_items TEXT, recipients TEXT);
  CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT, date TEXT, start_time TEXT);
  CREATE TABLE visit_crew(visit_id INTEGER, employee_id INTEGER);
  CREATE TABLE visit_units(id INTEGER PRIMARY KEY AUTOINCREMENT, visit_id INTEGER NOT NULL, unit_number TEXT, status TEXT);
  CREATE TABLE visit_unit_crew(visit_unit_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, PRIMARY KEY(visit_unit_id, employee_id));
  CREATE TABLE employees(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, active INTEGER DEFAULT 1);
  CREATE TABLE conversations(id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER);
  CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER, sender_role TEXT, body TEXT, visit_id INTEGER, project_id INTEGER, created_at TEXT);
  CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT);
  CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);
  CREATE TABLE time_entries(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER);
  CREATE TABLE project_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT DEFAULT 'Open', approved INTEGER DEFAULT 1, weight REAL DEFAULT 1, sort INTEGER DEFAULT 0, created_at TEXT);
  CREATE TABLE project_costs(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, category TEXT, amount REAL, cost_date TEXT, created_at TEXT);
  CREATE TABLE inspections(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, passed INTEGER, date TEXT, area TEXT, score REAL, inspector TEXT, status TEXT, signed_at TEXT, exception_waiver_by TEXT);
  CREATE TABLE project_milestones(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT, due_date TEXT, created_at TEXT);
  CREATE TABLE project_updates(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, body TEXT, created_at TEXT);
  CREATE TABLE customer_issues(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, type TEXT, title TEXT, priority TEXT, status TEXT, due_date TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO projects(id,name,status,created_at,updated_at) VALUES(8,'Goldfinch Lofts','In Progress','2026-11-01','2026-11-01');
  INSERT INTO employees(id,name) VALUES(3,'Crew Member');
  INSERT INTO admin_users(email,role) VALUES('manager@x.test','manager'),('supervisor@x.test','supervisor'),('sales@x.test','sales'),('staff@x.test','staff');
  INSERT INTO visits(id,project_id,title,status,date,start_time) VALUES(20,8,'Pre-clean','Scheduled','2026-12-10','08:00');
  INSERT INTO visit_crew(visit_id,employee_id) VALUES(20,3);
  INSERT INTO conversations(id,employee_id) VALUES(1,3);
  INSERT INTO conversation_messages(id,conversation_id,sender_role,body,visit_id,project_id,created_at) VALUES(1,1,'crew','Gate code is 4471',20,NULL,'2026-12-08T09:00:00Z');
`);
const handlers = {};
const app = { locals: {}, get: (p, ...f) => { handlers['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { handlers['POST ' + p] = f[f.length - 1]; },
  delete: (p, ...f) => { handlers['DELETE ' + p] = f[f.length - 1]; }, patch: (p, ...f) => { handlers['PATCH ' + p] = f[f.length - 1]; }, put() {}, use() {} };
const ctx = { db, auth: (req, res, next) => next(), logAction() {}, clean: v => (v == null ? '' : String(v).trim()),
  adminEmail: 'owner@x.test', getMailer: () => null, bumpTv() {}, roleOf: req => req.role || 'owner' };
require(path.join(root, 'pm.js'))(app, ctx);

const GET = handlers['GET /api/admin/pm/projects/:id'];
assert.ok(GET, 'the project detail route is registered');

const EMAIL = { owner: 'owner@x.test', manager: 'manager@x.test', supervisor: 'supervisor@x.test', sales: 'sales@x.test', staff: 'staff@x.test' };
function call(role) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return Promise.resolve(GET({ params: { id: '8' }, body: {}, query: {}, headers: {}, user: { email: EMAIL[role] } }, res)).then(() => res);
}

(async () => {
  for (const role of ['owner', 'manager', 'supervisor']) {
    const r = await call(role);
    assert.strictEqual(r.code, 200, role + ' can open the project');
    assert.strictEqual(r.body.messages.length, 1, role + ' sees the crew message');
    assert.strictEqual(r.body.project_crew.length, 1, role + ' sees the crew list');
  }
  console.log('PASS  owner, manager and supervisor see crew messages and the crew list');

  for (const role of ['sales', 'staff']) {
    const r = await call(role);
    assert.strictEqual(r.code, 200, role + ' can still open the project');
    assert.deepStrictEqual(r.body.messages, [], role + ' gets no crew messages');
    assert.deepStrictEqual(r.body.project_crew, [], role + ' gets no crew list');
    assert.ok(r.body.project && r.body.project.id === 8, role + ' still gets the project itself');
  }
  console.log('PASS  sales and office staff open the project without crew messages or the crew list');
  console.log('\nall project crew message checks passed');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

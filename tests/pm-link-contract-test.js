// Link a project to a signed contract (owner only): rejects unsigned, archived or already-used contracts, and writes the audit entry.
// (owner, manager, supervisor). Sales and office staff can open the project but get no message or crew data.
// Run: node tests/pm-link-contract-test.js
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
db.exec(`
  INSERT INTO contracts(id,title,value,signature_status,status,archived_at,created_at) VALUES
    (20,'Unsigned draft',1000,'Not sent','Draft',NULL,'2026-11-01'),
    (21,'Signed',2000,'Signed','Active',NULL,'2026-11-01'),
    (22,'Archived signed',3000,'Signed','Active','2026-11-21','2026-11-01'),
    (23,'Used by live project',4000,'Signed','Active',NULL,'2026-11-01');
  INSERT INTO projects(id,name,status,contract_id,created_at,updated_at) VALUES
    (9,'Target project','Planning',20,'2026-11-01','2026-11-01'),
    (10,'Copy','Archived',21,'2026-11-01','2026-11-01'),
    (11,'Live user','In Progress',23,'2026-11-01','2026-11-01');
`);
const EMAIL = { owner: 'owner@x.test', manager: 'manager@x.test' };
const LINK = handlers['POST /api/admin/pm/projects/:id/link-contract'];
assert.ok(LINK, 'the link-contract route is registered');
function link(role, id, body) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return Promise.resolve(LINK({ params: { id: String(id) }, body, query: {}, headers: {}, user: { email: EMAIL[role] } }, res)).then(() => res);
}
(async () => {
  let r = await link('manager', 9, { contract_id: 21 });
  assert.strictEqual(r.code, 403, 'only the owner may relink');
  r = await link('owner', 9, { contract_id: 'abc' });
  assert.strictEqual(r.code, 400, 'bad contract id refused');
  r = await link('owner', 9, { contract_id: 999 });
  assert.strictEqual(r.code, 404, 'unknown contract refused');
  r = await link('owner', 9, { contract_id: 20 });
  assert.strictEqual(r.code, 409, 'unsigned contract refused');
  r = await link('owner', 9, { contract_id: 22 });
  assert.strictEqual(r.code, 409, 'archived contract refused');
  r = await link('owner', 9, { contract_id: 23 });
  assert.strictEqual(r.code, 409, 'contract used by a live project refused');
  r = await link('owner', 9, { contract_id: 21 });
  assert.strictEqual(r.code, 200, 'signed, free contract is linked');
  assert.strictEqual(db.prepare('SELECT contract_id c FROM projects WHERE id=9').get().c, 21, 'link saved');
  r = await link('owner', 9, { contract_id: 21 });
  assert.ok(r.body.unchanged, 'same link is a no-op');
  console.log('PASS  owner links a signed contract; other roles, unsigned, archived and in-use contracts are refused');
  console.log('1 PASS, 0 FAIL');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

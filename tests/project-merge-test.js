// Project merge: a duplicate project's records move to the target in one step; the duplicate is archived and linked to the
// target; a preview changes nothing; merging twice or into an archived project is refused.
// Run: node tests/project-merge-test.js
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
  CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT);
  CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT);
  CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);
  INSERT INTO admin_users(email,role) VALUES('crew@x.test','crew');
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO projects(id,name,status,created_at,updated_at) VALUES(8,'Goldfinch Lofts','Completed','x','x'),(10,'Goldfinch Lofts (copy)','Contracted','x','x');
  INSERT INTO visits(project_id,title,status) VALUES(8,'Visit A','Done'),(10,'Visit B','Scheduled');
  INSERT INTO documents(project_id,title) VALUES(10,'Scope copy');
  INSERT INTO invoices(id,project_id,amount,status,created_at,invoice_number) VALUES(4,8,14329.44,'Sent','x','BC-1');
`);
const handlers = {};
const app = { locals: {}, get: (p, ...f) => { handlers['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { handlers['POST ' + p] = f[f.length - 1]; }, patch() {}, put() {}, delete() {}, use() {} };
const logs = [];
const ctx = { db, auth: (req, res, next) => next(), logAction: (req, action, entity, id, detail) => logs.push({ action, entity, id, detail }),
  clean: v => (v == null ? '' : String(v)), adminEmail: 'owner@x.test', getMailer: () => null, bumpTv() {}, roleOf: req => req.role || 'owner' };
require(path.join(root, 'pm.js'))(app, ctx);
const merge = handlers['POST /api/admin/pm/projects/:id/merge'];
assert.ok(merge, 'merge route is registered');

function call(id, body, email) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return Promise.resolve(merge({ params: { id: String(id) }, body, headers: {}, user: { email: email || 'owner@x.test' } }, res)).then(() => res);
}

(async () => {
  // A manager or owner can preview; a crew role cannot.
  const denied = await call(10, { target_id: 8 }, 'crew@x.test');
  assert.strictEqual(denied.code, 403, 'crew cannot merge');

  // Preview changes nothing and lists what would move.
  const preview = await call(10, { target_id: 8, dry_run: true });
  assert.strictEqual(preview.code, 200);
  assert.strictEqual(preview.body.total, 2, 'two records would move (one visit, one document)');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM visits WHERE project_id=10").get().n, 1, 'preview did not move anything');
  assert.strictEqual(db.prepare("SELECT status FROM projects WHERE id=10").get().status, 'Contracted', 'preview did not archive the duplicate');

  // Real merge moves the records, archives the duplicate, and links it to the target.
  const done = await call(10, { target_id: 8 });
  assert.strictEqual(done.code, 200, JSON.stringify(done.body));
  assert.strictEqual(done.body.moved, 2);
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM visits WHERE project_id=8").get().n, 2, 'both visits are on the target');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM documents WHERE project_id=8").get().n, 1, 'document moved');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM visits WHERE project_id=10").get().n, 0, 'nothing left on the duplicate');
  const src = db.prepare('SELECT status, merged_into_id FROM projects WHERE id=10').get();
  assert.strictEqual(src.status, 'Archived');
  assert.strictEqual(src.merged_into_id, 8);
  assert.strictEqual(db.prepare('SELECT amount FROM invoices WHERE id=4').get().amount, 14329.44, 'the target invoice is untouched');
  assert.ok(logs.some(l => l.action === 'merged project' && /PJT|copy|record/.test(l.detail) || /record\(s\) moved/.test(l.detail)), 'merge is logged');

  // Merging again, or into an archived project, is refused.
  const again = await call(10, { target_id: 8 });
  assert.strictEqual(again.code, 409, 'already merged');
  db.prepare("INSERT INTO projects(id,name,status,created_at,updated_at) VALUES(11,'Old','Archived','x','x')").run();
  const intoArchived = await call(8, { target_id: 11 });
  assert.strictEqual(intoArchived.code, 409, 'cannot merge into an archived project');
  const self = await call(8, { target_id: 8 });
  assert.strictEqual(self.code, 400, 'cannot merge a project into itself');

  console.log('PASS preview lists the moves and changes nothing');
  console.log('PASS merge moves visits and documents to the target, archives and links the duplicate');
  console.log('PASS a merged project cannot be merged again, and nothing merges into an archived project');
  console.log('\n3 project merge groups passed');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

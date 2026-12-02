// Project next action: one date, one type, an owner and a note. Set, cleared or completed by hand; every change is logged.
// A bad date is refused, an unknown type is kept as Other, and completing needs a next action to exist.
// Run: node tests/project-next-action-test.js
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
  CREATE TABLE time_entries(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER);
  CREATE TABLE project_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT DEFAULT 'Open', approved INTEGER DEFAULT 1, weight REAL DEFAULT 1, created_at TEXT);
  CREATE TABLE project_costs(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, category TEXT, amount REAL, cost_date TEXT, created_at TEXT);
  CREATE TABLE inspections(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, passed INTEGER, date TEXT, area TEXT, score REAL, inspector TEXT, status TEXT, signed_at TEXT, exception_waiver_by TEXT);
  CREATE TABLE project_milestones(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT, status TEXT, due_date TEXT, created_at TEXT);
  CREATE TABLE project_updates(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, body TEXT, created_at TEXT);
  CREATE TABLE customer_issues(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, type TEXT, title TEXT, priority TEXT, status TEXT, due_date TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO projects(id,name,status,created_at,updated_at) VALUES(8,'Goldfinch Lofts','In Progress','2026-11-01','2026-11-01');
`);
const handlers = {};
const app = { locals: {}, get: (p, ...f) => { handlers['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { handlers['POST ' + p] = f[f.length - 1]; },
  delete: (p, ...f) => { handlers['DELETE ' + p] = f[f.length - 1]; }, patch() {}, put() {}, use() {} };
const logs = [];
const ctx = { db, auth: (req, res, next) => next(), logAction: (req, action, entity, id, detail) => logs.push({ action, entity, id, detail }),
  clean: v => (v == null ? '' : String(v).trim()), adminEmail: 'owner@x.test', getMailer: () => null, bumpTv() {}, roleOf: req => req.role || 'owner' };
require(path.join(root, 'pm.js'))(app, ctx);

const SET = handlers['POST /api/admin/pm/projects/:id/next-action'];
const CLEAR = handlers['DELETE /api/admin/pm/projects/:id/next-action'];
const DONE = handlers['POST /api/admin/pm/projects/:id/next-action/complete'];
assert.ok(SET && CLEAR && DONE, 'next-action routes are registered');

function call(handler, id, body) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return Promise.resolve(handler({ params: { id: String(id) }, body: body || {}, headers: {}, user: { email: 'owner@x.test' } }, res)).then(() => res);
}
const row = () => db.prepare('SELECT * FROM projects WHERE id=8').get();

(async () => {
  // Set: the date, type, owner and note are stored and the change is logged.
  let r = await call(SET, 8, { date: '2026-12-10', type: 'Call', owner: 'crew@x.test', note: 'Confirm access for Monday' });
  assert.strictEqual(r.code, 200, 'a valid next action is saved');
  assert.strictEqual(row().next_action_date, '2026-12-10');
  assert.strictEqual(row().next_action_type, 'Call');
  assert.strictEqual(row().next_action_owner, 'crew@x.test');
  assert.strictEqual(row().next_action_note, 'Confirm access for Monday');
  assert.ok(logs.some(l => l.action === 'set next action' && l.id === 8), 'setting is logged');
  assert.ok(r.body.project && r.body.project.next_action_date === '2026-12-10', 'the saved project comes back with the next action');

  // A date that is not a date is refused and nothing changes.
  r = await call(SET, 8, { date: 'next week', type: 'Call' });
  assert.strictEqual(r.code, 400, 'a non-date is refused');
  assert.strictEqual(row().next_action_date, '2026-12-10', 'a refused save leaves the next action as it was');

  // An unknown type is kept as Other, not stored as typed.
  r = await call(SET, 8, { date: '2026-12-11', type: 'Carrier pigeon' });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(row().next_action_type, 'Other', 'an unknown type falls back to Other');
  assert.strictEqual(row().next_action_owner, null, 'no owner given stays empty');

  // Complete: needs a next action; with one, it clears and the result is logged.
  r = await call(DONE, 8, { note: 'Access confirmed' });
  assert.strictEqual(r.code, 200, 'completing a set next action works');
  assert.strictEqual(row().next_action_date, null, 'completing clears the next action');
  assert.ok(logs.some(l => l.action === 'completed next action' && /Access confirmed/.test(l.detail)), 'completion is logged with what was done');

  r = await call(DONE, 8, { note: 'again' });
  assert.strictEqual(r.code, 409, 'nothing to complete when no next action is set');

  // Clear: removes a set next action and logs it.
  await call(SET, 8, { date: '2026-12-15', type: 'Visit', note: 'Walk the site' });
  r = await call(CLEAR, 8, {});
  assert.strictEqual(r.code, 200);
  assert.strictEqual(row().next_action_date, null, 'clearing removes the date');
  assert.strictEqual(row().next_action_note, null, 'clearing removes the note');
  assert.ok(logs.some(l => l.action === 'cleared next action' && l.id === 8), 'clearing is logged');

  // An unknown project is not found.
  r = await call(SET, 999, { date: '2026-12-10', type: 'Call' });
  assert.strictEqual(r.code, 404, 'an unknown project is not found');

  console.log('project next action: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });

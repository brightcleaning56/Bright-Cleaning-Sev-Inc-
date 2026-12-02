// Customer next action: one date, one type, an owner and a note. Set, cleared or completed by hand; every change is logged.
// A bad date is refused, an unknown type is kept as Other, and completing needs a next action to exist.
// Run: node tests/customer-next-action-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, match_key TEXT UNIQUE NOT NULL, name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, source TEXT, notes TEXT, billing_emails TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  INSERT INTO customers(id,match_key,name,company,created_at,updated_at) VALUES(88,'cutler','Bernie Saggau','Cutler Construction','2026-11-01','2026-11-01');
`);
const handlers = {};
const app = { locals: {}, get: (p, ...f) => { handlers['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { handlers['POST ' + p] = f[f.length - 1]; },
  delete: (p, ...f) => { handlers['DELETE ' + p] = f[f.length - 1]; }, patch() {}, put() {}, use() {} };
const logs = [];
const ctx = { db, auth: (req, res, next) => next(), logAction: (req, action, entity, id, detail) => logs.push({ action, entity, id, detail }),
  clean: v => (v == null ? '' : String(v).trim()), isEmail: () => true, adminEmail: 'owner@x.test', roleOf: () => 'owner' };
require(path.join(root, 'crm.js'))(app, ctx);

const SET = handlers['POST /api/admin/customers/:id/next-action'];
const CLEAR = handlers['DELETE /api/admin/customers/:id/next-action'];
const DONE = handlers['POST /api/admin/customers/:id/next-action/complete'];
assert.ok(SET && CLEAR && DONE, 'customer next-action routes are registered');

function call(handler, id, body) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  return Promise.resolve(handler({ params: { id: String(id) }, body: body || {}, headers: {}, user: { email: 'owner@x.test' } }, res)).then(() => res);
}
const row = () => db.prepare('SELECT * FROM customers WHERE id=88').get();

(async () => {
  let r = await call(SET, 88, { date: '2026-12-10', type: 'Call', owner: 'crew@x.test', note: 'Ask about the Goldfinch invoice' });
  assert.strictEqual(r.code, 200, 'a valid next action is saved');
  assert.strictEqual(row().next_action_date, '2026-12-10');
  assert.strictEqual(row().next_action_type, 'Call');
  assert.strictEqual(row().next_action_owner, 'crew@x.test');
  assert.strictEqual(row().next_action_note, 'Ask about the Goldfinch invoice');
  assert.ok(logs.some(l => l.action === 'set next action' && l.id === 88), 'setting is logged');

  r = await call(SET, 88, { date: 'soon', type: 'Call' });
  assert.strictEqual(r.code, 400, 'a non-date is refused');
  assert.strictEqual(row().next_action_date, '2026-12-10', 'a refused save leaves the next action as it was');

  r = await call(SET, 88, { date: '2026-12-11', type: 'Fax machine' });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(row().next_action_type, 'Other', 'an unknown type falls back to Other');
  assert.strictEqual(row().next_action_owner, null, 'no owner given stays empty');

  r = await call(DONE, 88, { note: 'Invoice reviewed with Bernie' });
  assert.strictEqual(r.code, 200, 'completing a set next action works');
  assert.strictEqual(row().next_action_date, null, 'completing clears the next action');
  assert.ok(logs.some(l => l.action === 'completed next action' && /Invoice reviewed/.test(l.detail)), 'completion is logged with what was done');

  r = await call(DONE, 88, { note: 'again' });
  assert.strictEqual(r.code, 409, 'nothing to complete when no next action is set');

  await call(SET, 88, { date: '2026-12-15', type: 'Visit', note: 'Walk the site' });
  r = await call(CLEAR, 88, {});
  assert.strictEqual(r.code, 200);
  assert.strictEqual(row().next_action_date, null, 'clearing removes the date');
  assert.ok(logs.some(l => l.action === 'cleared next action' && l.id === 88), 'clearing is logged');

  r = await call(SET, 999, { date: '2026-12-10', type: 'Call' });
  assert.strictEqual(r.code, 404, 'an unknown customer is not found');

  console.log('customer next action: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });

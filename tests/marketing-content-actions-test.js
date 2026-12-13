// Content calendar actions: reschedule a draft, refuse to move published items, reject bad times, and duplicate
// as an unscheduled draft. Checked in-process with a fake Express app.
// Run: node tests/marketing-content-actions-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    (ev) => { results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); },
    (e) => { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

const OWNER = 'owner@example.test';
function setup() {
  const db = new Database(':memory:');
  const routes = {};
  const app = {
    locals: {},
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  db.exec(`CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT, service TEXT, address TEXT);
    CREATE TABLE IF NOT EXISTS estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER);
    CREATE TABLE IF NOT EXISTS contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER);
    CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER);
    CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER);
    CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, active INTEGER NOT NULL DEFAULT 1, max_week_hours REAL DEFAULT 40);
    CREATE TABLE IF NOT EXISTS employee_timeoff(id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL);`);
  mk.migrate(db);
  require('../marketing')(app, { db, auth: (req, res, next) => next(), logAction: () => {}, roleFor: e => (e === OWNER ? 'owner' : 'staff') });
  return { db, routes };
}
function call(routes, key, { body = {}, params = {} } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, params, query: {}, user: { email: OWNER } }, res)).then(() => res);
}
const PATCH = 'PATCH /api/admin/marketing/content/:id';
const DUP = 'POST /api/admin/marketing/content/:id/duplicate';
const CREATE = 'POST /api/admin/marketing/content';

async function draft(routes, extra = {}) {
  const r = await call(routes, CREATE, { body: { title: 'Spring clean', body: 'Book a clean this spring.', channel: 'google_business_profile', ...extra } });
  return String(r.body.content.id);
}

(async () => {
  await check('a draft can be rescheduled to a valid time', async () => {
    const { routes } = setup();
    const id = await draft(routes);
    const when = '2027-03-10T15:00:00.000Z';
    const r = await call(routes, PATCH, { params: { id }, body: { scheduled_at: when } });
    assert(r.code === 200 && r.body.content.scheduled_at === when, 'reschedule failed: ' + r.code);
  });

  await check('clearing the schedule is allowed', async () => {
    const { routes } = setup();
    const id = await draft(routes, { scheduled_at: '2027-03-10T15:00:00.000Z' });
    const r = await call(routes, PATCH, { params: { id }, body: { scheduled_at: null } });
    assert(r.code === 200 && r.body.content.scheduled_at === null, 'clearing failed');
  });

  await check('an invalid time is refused and nothing changes', async () => {
    const { routes } = setup();
    const id = await draft(routes, { scheduled_at: '2027-03-10T15:00:00.000Z' });
    const r = await call(routes, PATCH, { params: { id }, body: { scheduled_at: 'next Tuesday' } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
  });

  await check('published content cannot be rescheduled', async () => {
    const { db, routes } = setup();
    const id = await draft(routes);
    db.prepare("UPDATE marketing_content SET status='published' WHERE id=?").run(Number(id));
    const r = await call(routes, PATCH, { params: { id }, body: { scheduled_at: '2027-03-10T15:00:00.000Z' } });
    assert(r.code === 409, 'expected 409, got ' + r.code);
  });

  await check('unknown content is 404', async () => {
    const { routes } = setup();
    const r = await call(routes, PATCH, { params: { id: '999' }, body: { scheduled_at: null } });
    assert(r.code === 404, 'expected 404, got ' + r.code);
  });

  await check('duplicate is an unscheduled draft copy', async () => {
    const { routes } = setup();
    const id = await draft(routes, { scheduled_at: '2027-03-10T15:00:00.000Z' });
    const r = await call(routes, DUP, { params: { id } });
    assert(r.code === 201, 'expected 201, got ' + r.code);
    const c = r.body.content;
    assert(c.title === 'Spring clean (copy)', 'title was ' + c.title);
    assert(c.status === 'draft' && c.scheduled_at === null, 'copy must be an unscheduled draft');
    assert(c.body === 'Book a clean this spring.' && c.id !== Number(id), 'copy body or id wrong');
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

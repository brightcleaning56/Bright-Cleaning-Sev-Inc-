// AI Autopilot insights and campaign briefs, checked in-process with a fake Express app.
// Covers: insights count requests by service and by service area (matched by ZIP in the address),
// opportunities come only from stored records, a brief is saved as a draft from an open opportunity,
// an unknown opportunity is refused, and nothing is published or spent.
// Run: node tests/marketing-autopilot-test.js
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
function setup(db = new Database(':memory:')) {
  const routes = {};
  const app = {
    locals: {},
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  db.exec(`CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, company TEXT, phone TEXT, project_name TEXT, status TEXT, created_at TEXT, service TEXT, address TEXT, square_footage REAL, bid_due_date TEXT, start_date TEXT, walkthrough TEXT, frequency TEXT);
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

const SA = '/api/admin/marketing/service-areas';
const AP = '/api/admin/marketing/autopilot';

// Adds an active Iowa territory with ZIP 50309 and three requests from its ZIP in the last ten days.
async function seeded() {
  const { db, routes } = setup();
  const made = await call(routes, 'POST ' + SA, { body: { name: 'Des Moines metro', state: 'Iowa', services: 'Construction cleaning', zip_codes: '50309' } });
  const id = String(made.body.service_area.id);
  await call(routes, 'PATCH ' + SA + '/:id', { params: { id }, body: { status: 'pending_approval' } });
  const act = await call(routes, 'PATCH ' + SA + '/:id', { params: { id }, body: { status: 'active' } });
  assert(act.code === 200, 'could not activate the test area: ' + act.code);
  const when = new Date(Date.now() - 2 * 864e5).toISOString();
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO leads(kind,contact_name,status,created_at,service,address) VALUES('bid','Test',?,?,?,?)").run('New', when, 'Construction cleaning', '100 Main St, Des Moines, IA 50309');
  return { db, routes };
}

(async () => {
  await check('insights count requests by service and match them to the service area by ZIP', async () => {
    const { routes } = await seeded();
    const r = await call(routes, 'GET ' + AP + '/insights');
    assert(r.code === 200, 'insights returned ' + r.code);
    const svc = r.body.byService.find(s => s.svc === 'Construction cleaning');
    assert(svc && svc.recent === 3 && svc.prior === 0, 'service counts wrong: ' + JSON.stringify(svc));
    const area = r.body.areas.find(a => a.name === 'Des Moines metro');
    assert(area && area.leads30 === 3, 'area leads wrong: ' + JSON.stringify(area));
    assert(area.page === 'iowa.html', 'expected the Iowa location page to be found');
    assert(Array.isArray(r.body.daily) && r.body.daily.length === 30, 'daily series should have 30 days');
    const total = r.body.daily.reduce((s, d) => s + d.leads, 0);
    assert(total === 3, 'daily requests should add up to 3, got ' + total);
    return r.body.opportunities.length + ' opportunity(ies)';
  });

  await check('an expanding service becomes an opportunity with evidence', async () => {
    const { routes } = await seeded();
    const r = await call(routes, 'GET ' + AP + '/insights');
    const o = r.body.opportunities.find(x => x.key === 'service:Construction cleaning');
    assert(o, 'expected an expand-service opportunity');
    assert(/3 request/.test(o.why), 'evidence should quote the request count');
  });

  await check('a campaign brief is saved as a draft from an open opportunity', async () => {
    const { routes } = await seeded();
    const made = await call(routes, 'POST ' + AP + '/briefs', { body: { key: 'service:Construction cleaning' } });
    assert(made.code === 201, 'expected 201, got ' + made.code + ' ' + JSON.stringify(made.body));
    assert(made.body.brief.service === 'Construction cleaning', 'service not carried into the brief');
    assert(made.body.brief.budget.indexOf('Owner') === 0, 'budget must be left for the owner');
    const list = await call(routes, 'GET ' + AP + '/briefs');
    assert(list.body.briefs.length === 1 && list.body.briefs[0].status === 'draft', 'brief not listed as draft');
    return 'brief ' + made.body.id + ' saved as draft';
  });

  await check('a brief for an opportunity that is no longer open is refused', async () => {
    const { routes } = await seeded();
    const r = await call(routes, 'POST ' + AP + '/briefs', { body: { key: 'service:Nothing here' } });
    assert(r.code === 404, 'expected 404, got ' + r.code);
    const list = await call(routes, 'GET ' + AP + '/briefs');
    assert(list.body.briefs.length === 0, 'a refused brief must not be saved');
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

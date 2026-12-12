// Service-area registry for Local SEO, checked in-process with a fake Express app.
// Covers: an area is recorded with a name and optional state, duplicates (same name and state, any case) are refused,
// status can only be set to active or paused, unknown ids return 404, and recording an area does not publish anything.
// Run: node tests/marketing-service-areas-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    (ev) => { results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); },
    (e) => { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function setup() {
  const routes = {};
  const app = {
    locals: {},
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT, service TEXT);
    CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER);
    CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER);
    CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER);`);
  mk.migrate(db);
  require('../marketing')(app, { db, auth: (req, res, next) => next(), logAction: () => {} });
  return { db, routes };
}

function call(routes, key, { body = {}, params = {} } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, params, user: { email: 'owner@example.test' } }, res)).then(() => res);
}

const POST = 'POST /api/admin/marketing/service-areas';
const PATCH = 'PATCH /api/admin/marketing/service-areas/:id';
const GET = 'GET /api/admin/marketing/service-areas';

(async () => {
  await check('an area is recorded with name, state and active status', async () => {
    const { db, routes } = setup();
    const r = await call(routes, POST, { body: { name: 'Des Moines metro', state: 'Iowa', notes: 'Core territory' } });
    assert(r.code === 201, 'expected 201, got ' + r.code);
    assert(r.body.service_area.status === 'active', 'default status should be active');
    assert(r.body.service_area.state === 'Iowa', 'state not stored');
    const row = db.prepare('SELECT COUNT(*) n FROM marketing_service_areas').get();
    assert(row.n === 1, 'expected one row');
    return 'id ' + r.body.service_area.id;
  });

  await check('name is required', async () => {
    const { routes } = setup();
    const r = await call(routes, POST, { body: { name: '   ' } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
  });

  await check('duplicate name and state is refused, ignoring case', async () => {
    const { routes } = setup();
    await call(routes, POST, { body: { name: 'Ames', state: 'Iowa' } });
    const r = await call(routes, POST, { body: { name: 'AMES', state: 'iowa' } });
    assert(r.code === 409, 'expected 409, got ' + r.code);
  });

  await check('same name in a different state is allowed', async () => {
    const { routes } = setup();
    await call(routes, POST, { body: { name: 'Springfield', state: 'Illinois' } });
    const r = await call(routes, POST, { body: { name: 'Springfield', state: 'Missouri' } });
    assert(r.code === 201, 'expected 201, got ' + r.code);
  });

  await check('status can be paused and reactivated; other values are refused', async () => {
    const { routes } = setup();
    const made = await call(routes, POST, { body: { name: 'West Des Moines' } });
    const id = made.body.service_area.id;
    const p = await call(routes, PATCH, { params: { id: String(id) }, body: { status: 'paused' } });
    assert(p.body.service_area.status === 'paused', 'should be paused');
    const bad = await call(routes, PATCH, { params: { id: String(id) }, body: { status: 'deleted' } });
    assert(bad.code === 400, 'expected 400 for bad status, got ' + bad.code);
    const a = await call(routes, PATCH, { params: { id: String(id) }, body: { status: 'active' } });
    assert(a.body.service_area.status === 'active', 'should be active again');
  });

  await check('unknown id returns 404', async () => {
    const { routes } = setup();
    const r = await call(routes, PATCH, { params: { id: '999' }, body: { status: 'paused' } });
    assert(r.code === 404, 'expected 404, got ' + r.code);
  });

  await check('list returns recorded areas', async () => {
    const { routes } = setup();
    await call(routes, POST, { body: { name: 'Ankeny', state: 'Iowa' } });
    await call(routes, POST, { body: { name: 'Urbandale', state: 'Iowa', status: 'paused' } });
    const r = await call(routes, GET);
    assert(r.body.service_areas.length === 2, 'expected 2 areas');
    return '2 areas listed';
  });

  await check('recording an area changes no leads or other marketing records', async () => {
    const { db, routes } = setup();
    await call(routes, POST, { body: { name: 'Johnston', state: 'Iowa' } });
    const n = db.prepare("SELECT (SELECT COUNT(*) FROM marketing_content) c, (SELECT COUNT(*) FROM marketing_campaigns) k").get();
    assert(n.c === 0 && n.k === 0, 'no other records should be created');
  });

  await check('ZIP codes are kept as five-digit numbers, de-duplicated and sorted', async () => {
    const { routes } = setup();
    const r = await call(routes, POST, { body: { name: 'Urbandale', state: 'Iowa', zip_codes: '50322, 50131 x 1234 50322' } });
    assert(r.body.service_area.zip_codes === '50131, 50322', 'got ' + r.body.service_area.zip_codes);
    return r.body.service_area.zip_codes;
  });

  await check('ZIP codes can be changed on an existing area, and an empty PATCH is refused', async () => {
    const { routes } = setup();
    const made = await call(routes, POST, { body: { name: 'Clive', state: 'Iowa' } });
    const id = String(made.body.service_area.id);
    const z = await call(routes, PATCH, { params: { id }, body: { zip_codes: '50325' } });
    assert(z.body.service_area.zip_codes === '50325', 'zip not saved');
    const none = await call(routes, PATCH, { params: { id }, body: {} });
    assert(none.code === 400, 'expected 400 for empty change, got ' + none.code);
  });

  await check('Local SEO summary counts active areas, location pages from the site, and leads from service-area pages', async () => {
    const { db, routes } = setup();
    await call(routes, POST, { body: { name: 'Ankeny', state: 'Iowa' } });
    await call(routes, POST, { body: { name: 'Ames', state: 'Iowa', status: 'paused' } });
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service) VALUES(1,'bid','Test','New','2026-12-01T00:00:00Z','Cleaning')").run();
    db.prepare("INSERT INTO marketing_attribution(lead_id,first_landing_path,created_at,updated_at) VALUES(?,?,?,?)").run(1, '/service-areas/iowa.html', 'x', 'x');
    const r = await call(routes, 'GET /api/admin/marketing/local-seo/summary');
    assert(r.body.active_areas === 1 && r.body.paused_areas === 1, 'area counts wrong');
    assert(r.body.local_leads === 1, 'local leads wrong: ' + r.body.local_leads);
    assert(Array.isArray(r.body.location_pages) && r.body.location_pages.length >= 1, 'no location pages found');
    return r.body.location_pages.length + ' location pages, ' + r.body.local_leads + ' local lead';
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

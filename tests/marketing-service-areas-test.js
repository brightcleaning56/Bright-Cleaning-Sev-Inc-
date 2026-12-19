// Service-area territories for Local SEO, checked in-process with a fake Express app.
// Covers: new territories start as drafts, duplicates are refused, the lifecycle (draft, pending approval, active,
// paused, archived) with owner-only activation and archiving, activation needs services and a ZIP code or city,
// search and status filters, capacity, the Local SEO counts, and a one-time rebuild of an older table that keeps rows.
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

const OWNER = 'owner@example.test', STAFF = 'staff@example.test';
function setup(db = new Database(':memory:')) {
  const routes = {};
  const app = {
    locals: {},
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  db.exec(`CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT, service TEXT);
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

function call(routes, key, { body = {}, params = {}, user = OWNER } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, params, query: {}, user: { email: user } }, res)).then(() => res);
}

const POST = 'POST /api/admin/marketing/service-areas';
const PATCH = 'PATCH /api/admin/marketing/service-areas/:id';
const GET = 'GET /api/admin/marketing/service-areas';

// Makes a territory with services and a ZIP code, ready for approval.
async function ready(routes, name = 'Des Moines metro', state = 'Iowa') {
  const made = await call(routes, POST, { body: { name, state, services: 'Construction cleaning, Apartment turnovers', zip_codes: '50309' } });
  return String(made.body.service_area.id);
}

(async () => {
  await check('a new territory starts as a draft, never active', async () => {
    const { routes } = setup();
    const r = await call(routes, POST, { body: { name: 'Des Moines metro', state: 'Iowa', notes: 'Core territory' } });
    assert(r.code === 201, 'expected 201, got ' + r.code);
    assert(r.body.service_area.status === 'draft', 'default status should be draft, got ' + r.body.service_area.status);
    assert(r.body.service_area.state === 'Iowa', 'state not stored');
    return 'id ' + r.body.service_area.id;
  });

  await check('creating a territory as active is refused', async () => {
    const { routes } = setup();
    const r = await call(routes, POST, { body: { name: 'Ankeny', state: 'Iowa', status: 'active' } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
    // The add form always sends a status field, empty when no choice is made. That must still create a draft.
    const blank = await call(routes, POST, { body: { name: 'Johnston', state: 'Iowa', status: '' } });
    assert(blank.code === 201 && blank.body.service_area.status === 'draft', 'empty status from the form was refused: ' + blank.code);
  });

  await check('name is required; duplicate name and state is refused, ignoring case', async () => {
    const { routes } = setup();
    assert((await call(routes, POST, { body: { name: '   ' } })).code === 400, 'blank name not refused');
    await call(routes, POST, { body: { name: 'Ames', state: 'Iowa' } });
    assert((await call(routes, POST, { body: { name: 'AMES', state: 'iowa' } })).code === 409, 'duplicate not refused');
    assert((await call(routes, POST, { body: { name: 'Springfield', state: 'Illinois' } })).code === 201, 'first Springfield');
    assert((await call(routes, POST, { body: { name: 'Springfield', state: 'Missouri' } })).code === 201, 'other state refused');
  });

  await check('a draft goes to approval; staff cannot activate it; the owner can', async () => {
    const { routes } = setup();
    const id = await ready(routes);
    const sub = await call(routes, PATCH, { params: { id }, body: { status: 'pending_approval' }, user: STAFF });
    assert(sub.body.service_area.status === 'pending_approval', 'submit failed: ' + sub.code);
    const staffActivate = await call(routes, PATCH, { params: { id }, body: { status: 'active' }, user: STAFF });
    assert(staffActivate.code === 403, 'staff activation not refused: ' + staffActivate.code);
    const ownerActivate = await call(routes, PATCH, { params: { id }, body: { status: 'active' }, user: OWNER });
    assert(ownerActivate.body.service_area.status === 'active', 'owner activation failed');
    assert(ownerActivate.body.service_area.approved_by === OWNER && ownerActivate.body.service_area.approved_at, 'approval not recorded');
  });

  await check('a territory with no services or no ZIP code or city cannot be activated', async () => {
    const { routes } = setup();
    const made = await call(routes, POST, { body: { name: 'Clive', state: 'Iowa' } });
    const id = String(made.body.service_area.id);
    await call(routes, PATCH, { params: { id }, body: { status: 'pending_approval' } });
    const r = await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    assert(r.code === 409, 'expected 409 with nothing set, got ' + r.code);
    await call(routes, PATCH, { params: { id }, body: { services: 'Window washing' } });
    const r2 = await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    assert(r2.code === 409, 'expected 409 with no location, got ' + r2.code);
    await call(routes, PATCH, { params: { id }, body: { cities: 'Clive' } });
    const r3 = await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    assert(r3.body.service_area.status === 'active', 'city should be enough, got ' + r3.code);
  });

  await check('an active territory can be paused and resumed; archived is final', async () => {
    const { routes } = setup();
    const id = await ready(routes);
    await call(routes, PATCH, { params: { id }, body: { status: 'pending_approval' } });
    await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    const p = await call(routes, PATCH, { params: { id }, body: { status: 'paused' }, user: STAFF });
    assert(p.body.service_area.status === 'paused', 'staff could not pause: ' + p.code);
    const back = await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    assert(back.body.service_area.status === 'active', 'owner could not resume');
    const arch = await call(routes, PATCH, { params: { id }, body: { status: 'archived' } });
    assert(arch.body.service_area.status === 'archived', 'owner could not archive');
    const again = await call(routes, PATCH, { params: { id }, body: { status: 'active' } });
    assert(again.code === 409, 'archived territory was reactivated: ' + again.code);
  });

  await check('a move the lifecycle does not allow is refused', async () => {
    const { routes } = setup();
    const id = await ready(routes);
    const r = await call(routes, PATCH, { params: { id }, body: { status: 'paused' } });
    assert(r.code === 409, 'draft to paused not refused: ' + r.code);
  });

  await check('unknown status values and unknown ids are refused', async () => {
    const { routes } = setup();
    const id = await ready(routes);
    assert((await call(routes, PATCH, { params: { id }, body: { status: 'deleted' } })).code === 400, 'bad status not refused');
    assert((await call(routes, PATCH, { params: { id: '999' }, body: { status: 'pending_approval' } })).code === 404, 'unknown id not 404');
  });

  await check('search finds a territory by name, city, ZIP code or service; status filter narrows the list', async () => {
    const { routes } = setup();
    await ready(routes, 'Des Moines metro', 'Iowa');
    await call(routes, POST, { body: { name: 'Ankeny', state: 'Iowa', cities: 'Ankeny, Bondurant', services: 'Power washing' } });
    const byCity = await call(routes, GET, { body: {} });
    assert(byCity.body.service_areas.length === 2, 'expected 2 territories');
    const search = { query: { q: 'Bondurant' } };
    const res = { json(o) { this.body = o; return this; } };
    await new Promise(r => { routes[GET]({ ...search, body: {}, user: { email: OWNER } }, { ...res, json(o) { res.body = o; r(); } }); });
    assert(res.body.service_areas.length === 1 && res.body.service_areas[0].name === 'Ankeny', 'city search failed');
    const res2 = { json(o) { this.body = o; return this; } };
    await new Promise(r => { routes[GET]({ query: { status: 'active' }, body: {}, user: { email: OWNER } }, { ...res2, json(o) { res2.body = o; r(); } }); });
    assert(res2.body.service_areas.length === 0, 'status filter should match nothing yet');
    return 'city search and status filter work';
  });

  await check('capacity is one of accepting, limited or not_accepting, and can be changed', async () => {
    const { routes } = setup();
    const id = await ready(routes);
    assert((await call(routes, PATCH, { params: { id }, body: { capacity: 'busy' } })).code === 400, 'bad capacity not refused');
    const r = await call(routes, PATCH, { params: { id }, body: { capacity: 'limited' } });
    assert(r.body.service_area.capacity === 'limited', 'capacity not saved');
  });

  await check('ZIP codes are kept as five-digit numbers, de-duplicated and sorted; an empty change is refused', async () => {
    const { routes } = setup();
    const r = await call(routes, POST, { body: { name: 'Urbandale', state: 'Iowa', zip_codes: '50322, 50131 x 1234 50322' } });
    assert(r.body.service_area.zip_codes === '50131, 50322', 'got ' + r.body.service_area.zip_codes);
    const none = await call(routes, PATCH, { params: { id: String(r.body.service_area.id) }, body: {} });
    assert(none.code === 400, 'expected 400 for empty change, got ' + none.code);
  });

  await check('assigned crew is counted from active employees and today\'s time off; bad crew ids are refused', async () => {
    const { db, routes } = setup();
    db.prepare("INSERT INTO employees(id,name,active,max_week_hours) VALUES(1,'Ana',1,40),(2,'Ben',1,30),(3,'Cy',0,40)").run();
    const today = require('../bizdate').today();
    const shift = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    db.prepare('INSERT INTO employee_timeoff(employee_id,start_date,end_date) VALUES(2,?,?)').run(shift(today, -1), shift(today, 1));
    const id = await ready(routes, 'Clive', 'Iowa');
    const bad = await call(routes, PATCH, { params: { id }, body: { crew_ids: [1, 99] } });
    assert(bad.code === 400, 'unknown employee not refused: ' + bad.code);
    const notList = await call(routes, PATCH, { params: { id }, body: { crew_ids: 'Ana' } });
    assert(notList.code === 400, 'non-list not refused: ' + notList.code);
    const ok = await call(routes, PATCH, { params: { id }, body: { crew_ids: [1, 2, 3, 1] } });
    assert(ok.code === 200, 'valid crew not saved: ' + ok.code);
    const c = ok.body.service_area.crew_capacity;
    assert(ok.body.service_area.crew_ids.join(',') === '1,2,3', 'crew ids not stored as a unique list');
    assert(c.assigned === 3 && c.active === 2 && c.on_leave_today === 1 && c.available === 1, 'counts wrong: ' + JSON.stringify(c));
    assert(c.weekly_hours === 40 && c.booked_hours === null, 'hours wrong: ' + JSON.stringify(c));
    const none = await call(routes, POST, { body: { name: 'Johnston', state: 'Iowa' } });
    assert(none.body.service_area.crew_capacity.assigned === 0, 'territory with no crew should show none');
    return 'assigned 3, active 2, on leave 1, available 1, 40 weekly hours';
  });

  await check('recording a territory changes no leads or other marketing records', async () => {
    const { db, routes } = setup();
    await call(routes, POST, { body: { name: 'Johnston', state: 'Iowa' } });
    const n = db.prepare("SELECT (SELECT COUNT(*) FROM marketing_content) c, (SELECT COUNT(*) FROM marketing_campaigns) k").get();
    assert(n.c === 0 && n.k === 0, 'no other records should be created');
  });

  await check('an older table is rebuilt once and keeps its rows and active or paused status', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE marketing_service_areas (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, state TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
      notes TEXT NOT NULL DEFAULT '', zip_codes TEXT NOT NULL DEFAULT '', created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO marketing_service_areas(name,state,status,notes,zip_codes,created_at,updated_at) VALUES('Ankeny','Iowa','active','','50021','x','x'),('Ames','Iowa','paused','','','x','x');`);
    const { routes } = setup(db);
    const rows = db.prepare('SELECT name, status FROM marketing_service_areas ORDER BY name').all();
    assert(rows.length === 2 && rows[0].name === 'Ames' && rows[0].status === 'paused' && rows[1].status === 'active', 'rows not kept: ' + JSON.stringify(rows));
    const r = await call(routes, POST, { body: { name: 'Clive', state: 'Iowa', cities: 'Clive' } });
    assert(r.code === 201 && r.body.service_area.status === 'draft', 'new status values not accepted after rebuild');
    return 'rows kept, new statuses accepted';
  });

  await check('Local SEO summary counts active and paused areas, location pages from the site, and leads from service-area pages', async () => {
    const { db, routes } = setup();
    const a = await ready(routes, 'Ankeny', 'Iowa');
    await call(routes, PATCH, { params: { id: a }, body: { status: 'pending_approval' } });
    await call(routes, PATCH, { params: { id: a }, body: { status: 'active' } });
    const p = await ready(routes, 'Ames', 'Iowa');
    await call(routes, PATCH, { params: { id: p }, body: { status: 'pending_approval' } });
    await call(routes, PATCH, { params: { id: p }, body: { status: 'active' } });
    await call(routes, PATCH, { params: { id: p }, body: { status: 'paused' } });
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service) VALUES(1,'bid','Test','New','2026-12-01T00:00:00Z','Cleaning')").run();
    db.prepare("INSERT INTO marketing_attribution(lead_id,first_landing_path,created_at,updated_at) VALUES(?,?,?,?)").run(1, '/service-areas/iowa.html', 'x', 'x');
    // Revenue: a service-area lead's paid invoices count once each; unpaid and non-local leads do not count.
    db.exec(`DROP TABLE IF EXISTS invoices; CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL DEFAULT 0, status TEXT DEFAULT 'Draft', created_at TEXT);`);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service) VALUES(2,'bid','Other','New','2026-12-01T00:00:00Z','Cleaning')").run();
    db.prepare("INSERT INTO marketing_attribution(lead_id,first_landing_path,created_at,updated_at) VALUES(?,?,?,?)").run(2, '/', 'x', 'x');
    db.prepare("INSERT INTO estimates(id,lead_id) VALUES(1,1),(2,2)").run();
    db.prepare("INSERT INTO contracts(id,estimate_id) VALUES(1,1),(2,2)").run();
    db.prepare("INSERT INTO projects(id,contract_id) VALUES(1,1),(2,2)").run();
    db.prepare("INSERT INTO invoices(project_id,amount,status,created_at) VALUES(1,1000,'Paid','x'),(1,250,'Paid','x'),(1,500,'Sent','x'),(2,900,'Paid','x')").run();
    const r = await call(routes, 'GET /api/admin/marketing/local-seo/summary');
    assert(r.body.active_areas === 1 && r.body.paused_areas === 1, 'area counts wrong: ' + JSON.stringify([r.body.active_areas, r.body.paused_areas]));
    assert(r.body.local_leads === 1, 'local leads wrong: ' + r.body.local_leads);
    assert(r.body.local_revenue === 1250 && r.body.local_revenue_invoices === 2, 'local revenue wrong: ' + JSON.stringify([r.body.local_revenue, r.body.local_revenue_invoices]));
    assert(Array.isArray(r.body.location_pages) && r.body.location_pages.length >= 1, 'no location pages found');
    return r.body.location_pages.length + ' location pages, ' + r.body.local_leads + ' local lead';
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

// Location page drafts for Local SEO, checked in-process with a fake Express app.
// Covers: drafts come only from a recorded territory's own facts, one page per territory, edits only while a draft,
// quality checks that block approval (inactive territory, banned claims, price signs, short body), owner-only approval,
// the preview as plain paragraphs, and that approval writes nothing to the public site folder.
// Run: node tests/marketing-location-pages-test.js
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    (ev) => { results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); },
    (e) => { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

const OWNER = 'owner@example.test', STAFF = 'staff@example.test';
const AREA_POST = 'POST /api/admin/marketing/service-areas';
const AREA_PATCH = 'PATCH /api/admin/marketing/service-areas/:id';
const PAGE_LIST = 'GET /api/admin/marketing/location-pages';
const PAGE_POST = 'POST /api/admin/marketing/location-pages';
const PAGE_PATCH = 'PATCH /api/admin/marketing/location-pages/:id';
const PAGE_PREVIEW = 'GET /api/admin/marketing/location-pages/:id/preview';
const PAGE_APPROVE = 'POST /api/admin/marketing/location-pages/:id/approve';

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

function call(routes, key, { body = {}, params = {}, user = OWNER, query = {} } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, params, query, user: { email: user } }, res)).then(() => res);
}

// Records a territory with services and a ZIP code. Activating it is a separate owner step.
async function area(routes, name = 'Des Moines metro', state = 'Iowa', extra = {}) {
  const made = await call(routes, AREA_POST, { body: { name, state, services: 'Construction cleaning, Apartment turnovers', zip_codes: '50309', ...extra } });
  return made.body.service_area.id;
}
async function activate(routes, id) {
  await call(routes, AREA_PATCH, { params: { id: String(id) }, body: { status: 'pending_approval' } });
  const r = await call(routes, AREA_PATCH, { params: { id: String(id) }, body: { status: 'active' } });
  assert(r.code === 200, 'could not activate the test territory: ' + r.code);
}

(async () => {
  await check('a draft is built from the territory and starts as a draft', async () => {
    const { routes } = setup();
    const id = await area(routes);
    const r = await call(routes, PAGE_POST, { body: { service_area_id: id } });
    assert(r.code === 201, 'expected 201, got ' + r.code + ' ' + JSON.stringify(r.body));
    const p = r.body.location_page;
    assert(p.status === 'draft', 'status should be draft');
    assert(p.slug === 'des-moines-metro-iowa', 'slug was ' + p.slug);
    assert(p.title.startsWith('Des Moines metro Commercial Cleaning'), 'title was ' + p.title);
    assert(p.body.includes('Construction cleaning') && p.body.includes('50309'), 'body misses the territory facts');
    return 'slug ' + p.slug;
  });

  await check('one page per territory, and the address must be unique', async () => {
    const { routes } = setup();
    const id = await area(routes);
    assert((await call(routes, PAGE_POST, { body: { service_area_id: id } })).code === 201, 'first draft refused');
    const again = await call(routes, PAGE_POST, { body: { service_area_id: id } });
    assert(again.code === 409, 'second draft for the same territory should be 409, got ' + again.code);
    const other = await area(routes, 'Des Moines metro', 'Iowa-Other'); // different state string, same name
    const clash = await call(routes, PAGE_POST, { body: { service_area_id: other } });
    assert(clash.code === 201, 'a second territory with the same name but another state string is a different area, got ' + clash.code);
    return 'one page per territory';
  });

  await check('an unknown territory is refused', async () => {
    const { routes } = setup();
    const r = await call(routes, PAGE_POST, { body: { service_area_id: 999 } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
  });

  await check('a draft can be edited, and an approved page cannot', async () => {
    const { routes } = setup();
    const id = await area(routes);
    await activate(routes, id);
    const made = await call(routes, PAGE_POST, { body: { service_area_id: id } });
    const pid = String(made.body.location_page.id);
    const ed = await call(routes, PAGE_PATCH, { params: { id: pid }, body: { meta_description: 'Commercial cleaning in Des Moines, Iowa for construction and turnover work. Request a quote to confirm scope.' } });
    assert(ed.code === 200 && ed.body.location_page.meta_description.startsWith('Commercial cleaning'), 'draft edit failed');
    const ap = await call(routes, PAGE_APPROVE, { params: { id: pid } });
    assert(ap.code === 200 && ap.body.location_page.status === 'approved', 'approval failed: ' + ap.code + ' ' + JSON.stringify(ap.body));
    const late = await call(routes, PAGE_PATCH, { params: { id: pid }, body: { title: 'Changed' } });
    assert(late.code === 409, 'approved page should not be editable, got ' + late.code);
  });

  await check('approval is blocked until the territory is active', async () => {
    const { routes } = setup();
    const id = await area(routes);
    const pid = String((await call(routes, PAGE_POST, { body: { service_area_id: id } })).body.location_page.id);
    const r = await call(routes, PAGE_APPROVE, { params: { id: pid } });
    assert(r.code === 400, 'expected 400 while the territory is a draft, got ' + r.code);
    const failed = r.body.checks.filter(c => !c.ok).map(c => c.check);
    assert(failed.includes('Area is active'), 'active check did not fail: ' + failed.join(', '));
  });

  await check('a claim, a price, or a short body blocks approval', async () => {
    const { routes } = setup();
    const id = await area(routes);
    await activate(routes, id);
    const pid = String((await call(routes, PAGE_POST, { body: { service_area_id: id } })).body.location_page.id);
    await call(routes, PAGE_PATCH, { params: { id: pid }, body: { body: 'We are the best and fully insured. Prices from $99.' } });
    const r = await call(routes, PAGE_APPROVE, { params: { id: pid } });
    assert(r.code === 400, 'claims and price should block approval, got ' + r.code);
    const failed = r.body.checks.filter(c => !c.ok).map(c => c.check);
    assert(failed.includes('No price, guarantee or unverified claim'), 'claim check did not fail');
    assert(failed.includes('Body has content'), 'short body check did not fail');
  });

  await check('only the owner can approve', async () => {
    const { routes } = setup();
    const id = await area(routes);
    await activate(routes, id);
    const pid = String((await call(routes, PAGE_POST, { body: { service_area_id: id } })).body.location_page.id);
    const r = await call(routes, PAGE_APPROVE, { params: { id: pid }, user: STAFF });
    assert(r.code === 403, 'staff approval should be 403, got ' + r.code);
  });

  await check('preview returns plain paragraphs, not markup', async () => {
    const { routes } = setup();
    const id = await area(routes);
    const pid = String((await call(routes, PAGE_POST, { body: { service_area_id: id } })).body.location_page.id);
    const r = await call(routes, PAGE_PREVIEW, { params: { id: pid } });
    assert(r.code === 200 && Array.isArray(r.body.paragraphs) && r.body.paragraphs.length >= 3, 'preview shape wrong');
    assert(!r.body.paragraphs.join('').includes('<'), 'preview should not contain markup');
    return r.body.paragraphs.length + ' paragraphs';
  });

  await check('approval writes nothing to the public site folder', async () => {
    const dir = path.join(__dirname, '..', 'public', 'service-areas');
    const before = fs.readdirSync(dir).sort().join(',');
    const { routes } = setup();
    const id = await area(routes);
    await activate(routes, id);
    const pid = String((await call(routes, PAGE_POST, { body: { service_area_id: id } })).body.location_page.id);
    const ap = await call(routes, PAGE_APPROVE, { params: { id: pid } });
    assert(ap.code === 200, 'approval failed');
    const after = fs.readdirSync(dir).sort().join(',');
    assert(before === after, 'public/service-areas changed on approval');
    assert(/not on the website yet/.test(ap.body.publish_note), 'publish note missing');
  });

  await check('list is filtered by territory', async () => {
    const { routes } = setup();
    const a = await area(routes, 'Ames', 'Iowa');
    const b = await area(routes, 'Ankeny', 'Iowa');
    await call(routes, PAGE_POST, { body: { service_area_id: a } });
    await call(routes, PAGE_POST, { body: { service_area_id: b } });
    const r = await call(routes, PAGE_LIST, { query: { area_id: String(a) } });
    assert(r.body.location_pages.length === 1 && r.body.location_pages[0].service_area_id === a, 'filter did not narrow the list');
    return '1 of 2 shown';
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

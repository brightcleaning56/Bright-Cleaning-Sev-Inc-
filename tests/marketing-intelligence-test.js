// Marketing Intelligence overview: counts leads from the last 30 days, places them from lead address text
// (ZIP code, or the longest matching city named in a service area), computes cost per campaign lead from recorded
// spend, and leaves impressions, reach, visits and clicks null until their sources are connected.
// Run: node tests/marketing-intelligence-test.js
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

function call(routes, key, { query = {} } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body: {}, params: {}, query, user: { email: OWNER } }, res)).then(() => res);
}

const KEY = 'GET /api/admin/marketing/intelligence';
const now = new Date().toISOString();

(async () => {
  await check('counts recent leads, places them, and leaves unconnected sources empty', async () => {
    const { db, routes } = setup();
    const ins = db.prepare('INSERT INTO leads(id,kind,contact_name,status,created_at,service,address) VALUES(?,?,?,?,?,?,?)');
    ins.run(1, 'bid', 'A', 'New', now, 'Cleaning', '100 Main St, Ankeny, IA 50021');
    ins.run(2, 'bid', 'B', 'New', now, 'Cleaning', '900 Grand Ave, West Des Moines, IA 50266');
    ins.run(3, 'bid', 'C', 'New', now, 'Cleaning', '');
    ins.run(4, 'bid', 'D', 'New', now, 'Cleaning', '11400 Mills Civic Pkwy, Des Moines, IA 50309');
    ins.run(5, 'bid', 'Old', 'New', '2000-01-01T00:00:00.000Z', 'Cleaning', 'Ames, IA 50010');
    db.prepare("INSERT INTO marketing_service_areas(name,state,status,cities,created_at,updated_at) VALUES('Metro','Iowa','active','Des Moines, West Des Moines, Ankeny',?,?)").run(now, now);
    const r = await call(routes, KEY, { query: { days: '30' } });
    assert(r.code === 200, 'expected 200, got ' + r.code);
    const h = r.body.headline;
    assert(h.leads_generated === 4, 'leads in 30 days should be 4, got ' + h.leads_generated);
    assert(h.impressions === null && h.reach === null && h.website_visits === null && h.ad_clicks === null, 'unconnected sources must be null');
    assert(r.body.unplaced_leads === 1, 'one lead has no place, got ' + r.body.unplaced_leads);
    const places = Object.fromEntries(r.body.geography.map(g => [g.location, g.leads]));
    assert(places['Ankeny 50021'] === 1, 'Ankeny lead not placed: ' + JSON.stringify(places));
    assert(places['West Des Moines 50266'] === 1, 'longest city match should win: ' + JSON.stringify(places));
    assert(places['Des Moines 50309'] === 1, 'Des Moines lead not placed: ' + JSON.stringify(places));
    return JSON.stringify(places);
  });

  await check('cost per lead uses recorded spend over campaign-attributed leads', async () => {
    const { db, routes } = setup();
    const ins = db.prepare('INSERT INTO leads(id,kind,contact_name,status,created_at,service,address) VALUES(?,?,?,?,?,?,?)');
    ins.run(1, 'bid', 'A', 'New', now, 'Cleaning', 'Ankeny 50021');
    ins.run(2, 'bid', 'B', 'New', now, 'Cleaning', 'Ankeny 50021');
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,created_at,updated_at) VALUES(7,'Search','google_ads',?,?)").run(now, now);
    db.prepare("INSERT INTO marketing_attribution(lead_id,first_campaign_id,first_landing_path,created_at,updated_at) VALUES(1,7,'/','x','x'),(2,7,'/','x','x')").run();
    db.prepare("INSERT INTO marketing_spend(provider,campaign_id,spend_date,provider_record_id,amount,currency,created_at) VALUES('google_ads','7',?,'r1',100,'USD',?)").run(now.slice(0, 10), now);
    const r = await call(routes, KEY, { query: { days: '30' } });
    assert(r.body.headline.spend === 100, 'spend should be 100, got ' + r.body.headline.spend);
    assert(r.body.headline.cost_per_lead === 50, 'cost per lead should be 50, got ' + r.body.headline.cost_per_lead);
  });

  await check('no spend or no attributed leads gives no cost per lead', async () => {
    const { routes } = setup();
    const r = await call(routes, KEY, { query: { days: '30' } });
    assert(r.body.headline.cost_per_lead === null, 'cost per lead should be null with no data');
    assert(Array.isArray(r.body.services), 'services list missing');
    assert(r.body.geography.length === 0, 'no leads means no places');
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

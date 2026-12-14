// Performance & ROI revenue: fully paid invoices on jobs from leads whose first touch is the campaign,
// the same basis as Autopilot ROAS. Partial payments are not revenue here; cash collected stays separate.
// Run: node tests/marketing-paid-revenue-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { results.push('PASS'); console.log('PASS  ' + name); },
    (e) => { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function fixture(invoiceColumns) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT);
    CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER);
    CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER);
    CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER);
    CREATE TABLE IF NOT EXISTS project_costs(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL);
    CREATE TABLE invoices(${invoiceColumns});`);
  mk.migrate(db);
  return db;
}

function mount(db) {
  const routes = {};
  const app = {
    locals: {},
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  require('../marketing')(app, { db, auth: (req, res, next) => next(), logAction: () => {} });
  return routes;
}

function fetchResults(routes) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes['GET /api/admin/marketing/results']({ params: {}, user: {} }, res)).then(() => res.body);
}

(async () => {
  await check('Performance & ROI uses fully paid invoices for the campaign: partial invoices are not counted, gross profit and ROI follow', async () => {
    const t = '2026-12-01T10:00:00Z';
    const db = fixture('id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL, status TEXT');
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'active',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(2,'Empty','google_ads',0,'draft',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,created_at) VALUES(1,'manual','2026-12-01',300,?)").run(t);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(1,'bid','Won lead','Won',?)").run(t);
    mk.recordTouch(db, 1, { utm_source: 'google', utm_campaign: 'spring', campaign_id: 1 }, t);
    db.prepare('INSERT INTO estimates(id,lead_id) VALUES(1,1)').run();
    db.prepare('INSERT INTO contracts(id,estimate_id) VALUES(1,1)').run();
    db.prepare('INSERT INTO projects(id,contract_id) VALUES(1,1)').run();
    db.prepare("INSERT INTO invoices(id,project_id,amount,status) VALUES(1,1,500,'Paid')").run();
    db.prepare("INSERT INTO invoices(id,project_id,amount,status) VALUES(2,1,200,'Partially Paid')").run();
    db.prepare('INSERT INTO project_costs(project_id,amount) VALUES(1,100)').run();
    const b = await fetchResults(mount(db));
    const spring = b.campaigns.find(c => c.id === 1), empty = b.campaigns.find(c => c.id === 2);
    assert(spring.paid_invoice_revenue === 500, 'paid invoice revenue should be 500, got ' + spring.paid_invoice_revenue);
    assert(spring.direct_cost === 100 && spring.gross_profit === 400, 'gross profit 500 - 100 = 400, got ' + JSON.stringify(spring));
    assert(spring.roi_pct === 33.3, 'ROI (400 - 300) / 300 = 33.3%, got ' + spring.roi_pct);
    assert(spring.revenue_paid === 0, 'cash collected stays separate, got ' + spring.revenue_paid);
    assert(empty.paid_invoice_revenue === 0 && empty.gross_profit === null && empty.roi_pct === null, 'empty campaign shows no ROI: ' + JSON.stringify(empty));
    assert(b.total.paid_invoice_revenue === 500 && b.total.gross_profit === 400 && b.total.roi_pct === 33.3, 'totals ' + JSON.stringify(b.total));
    assert(b.definitions.paid_invoice_revenue && b.definitions.revenue_paid, 'definitions present');
  });

  await check('without invoice amount and status columns the paid invoice figure is null, not zero', async () => {
    const db = fixture('id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER');
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'active','t','t')").run();
    const b = await fetchResults(mount(db));
    assert(b.campaigns[0].paid_invoice_revenue === null && b.total.paid_invoice_revenue === null, 'expected null');
    assert(b.campaigns[0].gross_profit === null && b.campaigns[0].roi_pct === null, 'no gross profit or ROI without the figure');
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  if (failed) process.exit(1);
})();

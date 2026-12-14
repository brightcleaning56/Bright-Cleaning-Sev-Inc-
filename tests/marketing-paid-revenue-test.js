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
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT, service TEXT, address TEXT);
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

  await check('Overview summary: every figure follows the period (leads, unattributed, spend), so the numbers agree on one screen', async () => {
    const db = fixture('id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL, status TEXT');
    const now = new Date();
    const recent = now.toISOString(), old = '2020-01-01T00:00:00.000Z';
    const recentDay = recent.slice(0, 10), oldDay = '2020-01-01';
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'active',?,?)").run(old, old);
    db.prepare("INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,created_at) VALUES(1,'google_ads',?,100,?)").run(oldDay, old);
    db.prepare("INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,created_at) VALUES(1,'google_ads',?,30,?)").run(recentDay, recent);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(1,'bid','Old lead','New',?)").run(old);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(2,'bid','New lead, campaign','Won',?)").run(recent);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(3,'bid','New lead, no campaign','New',?)").run(recent);
    mk.recordTouch(db, 1, { utm_source: 'google', utm_campaign: 'spring', campaign_id: 1 }, old);
    mk.recordTouch(db, 2, { utm_source: 'google', utm_campaign: 'spring', campaign_id: 1 }, recent);
    mk.recordTouch(db, 3, { utm_source: 'direct' }, recent);
    const routes = mount(db);
    const summary = (q) => {
      const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
      return Promise.resolve(routes['GET /api/admin/marketing/summary']({ params: {}, user: {}, query: q }, res)).then(() => res.body);
    };
    const d30 = await summary({ days: '30' });
    assert(d30.spend === 30 && d30.window_days === 30, 'last 30 days spend should be 30, got ' + JSON.stringify(d30));
    assert(d30.crm_leads === 2 && d30.attributed_leads === 1 && d30.unattributed_leads === 1, 'last 30 days leads wrong: ' + JSON.stringify(d30));
    assert(d30.crm_leads === d30.attributed_leads + d30.unattributed_leads, 'leads must add up: crm = attributed + unattributed');
    const all = await summary({});
    assert(all.spend === 130 && all.crm_leads === 3 && all.attributed_leads === 2 && all.unattributed_leads === 1 && all.period === 'All time', 'all time wrong: ' + JSON.stringify(all));
    assert(all.crm_leads === all.attributed_leads + all.unattributed_leads, 'all-time leads must add up');
  });

  await check('Every Autopilot recommendation carries evidence: source, analysis time, counted figures and verified or derived', async () => {
    const db = fixture('id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL, status TEXT');
    const t = new Date().toISOString();
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'active',?,?)").run(t, t);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(1,'bid','No campaign lead','New',?)").run(t);
    const routes = mount(db);
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await Promise.resolve(routes['POST /api/admin/marketing/autopilot/run']({ params: {}, body: {}, user: { email: 'owner@example.test' } }, res));
    const recs = res.body.recommendations;
    assert(recs.length >= 1, 'expected at least one recommendation');
    for (const r of recs) {
      const e = r.evidence;
      assert(e && e.data_source && e.analysed_at && (e.kind === 'verified' || e.kind === 'derived'), 'missing evidence on ' + r.type + ': ' + JSON.stringify(e));
      assert(Array.isArray(e.figures) && e.figures.length > 0 && e.figures.every(f => f.label && f.value !== undefined), 'figures missing on ' + r.type);
    }
    const attr = recs.find(r => r.type === 'attribution_review');
    assert(attr && attr.evidence.figures.find(f => f.label === 'CRM leads').value === 1, 'attribution evidence should count the CRM lead: ' + JSON.stringify(attr));
  });

  await check('A UTM campaign that is the Google campaign ID, or the exact campaign name, links the lead to that campaign', async () => {
    const db = fixture('id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, amount REAL, status TEXT');
    const t = new Date().toISOString();
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,provider,provider_campaign_id,created_at,updated_at) VALUES(7,'BC Search - Des Moines metro','google_ads',0,'active','google_ads','24600345559',?,?)").run(t, t);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service,address) VALUES(1,'bid','By Google id','New',?,NULL,NULL)").run(t);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service,address) VALUES(2,'bid','By name','New',?,NULL,NULL)").run(t);
    db.prepare("INSERT INTO leads(id,kind,contact_name,status,created_at,service,address) VALUES(3,'bid','Unknown campaign','New',?,NULL,NULL)").run(t);
    mk.recordTouch(db, 1, { utm_source: 'google', utm_medium: 'cpc', utm_campaign: '24600345559' }, t);
    mk.recordTouch(db, 2, { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'bc search - des moines metro' }, t);
    mk.recordTouch(db, 3, { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'some other campaign' }, t);
    const first = id => db.prepare('SELECT first_campaign_id c FROM marketing_attribution WHERE lead_id=?').get(id).c;
    assert(first(1) === 7, 'lead 1 should link by Google campaign id, got ' + first(1));
    assert(first(2) === 7, 'lead 2 should link by exact name, got ' + first(2));
    assert(first(3) === null, 'an unknown campaign must not be attributed, got ' + first(3));
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  if (failed) process.exit(1);
})();

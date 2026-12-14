// Campaign draft generator and campaign cost metrics, checked in-process with a fake Express app.
// Covers: AI draft used when available, template fallback, objective whitelist, spend cap respected,
// drafts never active and never budgeted, and cost-per-lead maths. Run: node tests/marketing-campaign-draft-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    (ev) => { results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); },
    (e) => { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function setup(extra = {}) {
  const routes = {};
  const app = {
    locals: { ...extra.locals },
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
    patch: (p, ...h) => { routes['PATCH ' + p] = h[h.length - 1]; },
    put: () => {}, delete: () => {}, use: () => {},
  };
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_name TEXT, status TEXT, created_at TEXT);
    CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER);
    CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER);
    CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER);`);
  mk.migrate(db);
  const ctx = { db, auth: (req, res, next) => next(), logAction: () => {} };
  require('../marketing')(app, ctx);
  return { app, db, routes };
}

function call(routes, key, body, user = { email: 'owner@example.test' }, params = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, user, params }, res)).then(() => res);
}

const GEN = 'POST /api/admin/marketing/campaigns/generate';
const base = { service_label: 'Move-out cleaning', service_key: 'move_out', channel: 'google_ads', target_locations: ['Naperville'] };

(async () => {
  await check('template draft when AI is off: budget 0, pending approval, draft status', async () => {
    const { routes } = setup();
    const r = await call(routes, GEN, base);
    assert(r.code === 201, 'expected 201, got ' + r.code);
    assert(r.body.source === 'template', 'source should be template');
    const c = r.body.campaign;
    assert(c.status === 'draft' && c.approval_status === 'pending_owner', 'wrong state ' + c.status + '/' + c.approval_status);
    assert(Number(c.budget_amount) === 0, 'budget must be 0');
    assert(c.starts_at == null && c.ends_at == null, 'dates must be empty');
    assert(/Naperville/.test(c.name), 'template name should carry the location');
    return 'name: ' + c.name;
  });

  await check('AI draft is used and an unknown objective falls back to lead_generation', async () => {
    let seen = null;
    const { routes } = setup({ locals: {
      aiOn: () => true, aiSpendOk: () => true,
      aiCall: async (msgs, sys) => { seen = { msgs, sys }; return 'Here you go: {"name":"Naperville move-out push","objective":"world_domination","audience":"Renters finishing a lease in Naperville."}'; } } });
    const r = await call(routes, GEN, base);
    assert(r.body.source === 'ai', 'source should be ai');
    assert(r.body.campaign.name === 'Naperville move-out push', 'name not taken from AI');
    assert(r.body.campaign.objective === 'lead_generation', 'objective not whitelisted');
    assert(seen && /never include prices/i.test(seen.sys), 'system prompt must forbid prices');
    return 'objective: ' + r.body.campaign.objective;
  });

  await check('AI reply without usable JSON uses the template instead', async () => {
    const { routes } = setup({ locals: { aiOn: () => true, aiSpendOk: () => true, aiCall: async () => 'sorry, I cannot help' } });
    const r = await call(routes, GEN, base);
    assert(r.body.source === 'template', 'should fall back to template');
    assert(r.code === 201, 'should still create a draft');
  });

  await check('spend cap reached: AI is not called and a template draft is made', async () => {
    let called = false;
    const { routes } = setup({ locals: { aiOn: () => true, aiSpendOk: () => false, aiCall: async () => { called = true; return '{}'; } } });
    const r = await call(routes, GEN, base);
    assert(!called, 'AI must not be called past the cap');
    assert(r.body.source === 'template', 'template expected');
  });

  await check('AI throwing does not block the draft', async () => {
    const { routes } = setup({ locals: { aiOn: () => true, aiSpendOk: () => true, aiCall: async () => { throw new Error('AI is paused'); } } });
    const r = await call(routes, GEN, base);
    assert(r.code === 201 && r.body.source === 'template', 'should still create a template draft');
  });

  await check('missing service and bad channel are refused, nothing created', async () => {
    const { routes, db } = setup();
    const a = await call(routes, GEN, { ...base, service_label: '' });
    const b = await call(routes, GEN, { ...base, channel: 'tiktok_ads' });
    assert(a.code === 400 && b.code === 400, 'expected 400s');
    const n = db.prepare('SELECT COUNT(*) n FROM marketing_campaigns').get().n;
    assert(n === 0, 'no campaign should be created');
  });

  await check('generated draft cannot be activated until approved and budgeted', async () => {
    const { routes, db } = setup();
    const r = await call(routes, GEN, base);
    const id = r.body.campaign.id;
    const act = await call(routes, 'PATCH /api/admin/marketing/campaigns/:id', { status: 'active' }, { email: 'owner@example.test' }, { id: String(id) });
    assert(act.code === 409 || act.code === 400, 'activation should be refused, got ' + act.code);
    const status = db.prepare('SELECT status FROM marketing_campaigns WHERE id=?').get(id).status;
    assert(status === 'draft', 'campaign must stay draft');
  });

  await check('metrics: cost per attributed and qualified lead, nulls when nothing to divide', async () => {
    const { routes, db } = setup();
    const t = new Date().toISOString();
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'draft',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(2,'Empty','meta_ads',0,'draft',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,created_at) VALUES(1,'manual','2026-12-01',300,?)").run(t);
    const leads = [['Won'], ['Proposal Sent'], ['New'], ['Lost']];
    leads.forEach(([status], i) => {
      db.prepare('INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(?,?,?,?,?)').run(i + 1, 'bid', 'L' + i, status, t);
      mk.recordTouch(db, i + 1, { utm_source: 'google', utm_campaign: 'spring', campaign_id: 1 }, t);
    });
    const handler = routes['GET /api/admin/marketing/campaigns/:id/metrics'];
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await handler({ params: { id: '1' }, user: {} }, res);
    const b = res.body;
    assert(b.attributed_leads === 4, 'attributed ' + b.attributed_leads);
    assert(b.qualified_leads === 2, 'qualified should be Won + Proposal Sent, got ' + b.qualified_leads);
    assert(b.won_leads === 1, 'won ' + b.won_leads);
    assert(b.cost_per_attributed_lead === 75, 'cost per attributed ' + b.cost_per_attributed_lead);
    assert(b.cost_per_qualified_lead === 150, 'cost per qualified ' + b.cost_per_qualified_lead);
    const res2 = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await handler({ params: { id: '2' }, user: {} }, res2);
    assert(res2.body.cost_per_qualified_lead === null && res2.body.cost_per_attributed_lead === null, 'nulls expected with no leads');
  });

  await check('results: every campaign in one list, with totals that match the rows', async () => {
    const { routes, db } = setup();
    const t = new Date().toISOString();
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(1,'Spring','google_ads',0,'draft',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_campaigns(id,name,channel,budget_amount,status,created_at,updated_at) VALUES(2,'Empty','meta_ads',0,'draft',?,?)").run(t, t);
    db.prepare("INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,created_at) VALUES(1,'manual','2026-12-01',300,?)").run(t);
    [['Won'], ['Proposal Sent'], ['New'], ['Lost']].forEach(([status], i) => {
      db.prepare('INSERT INTO leads(id,kind,contact_name,status,created_at) VALUES(?,?,?,?,?)').run(i + 1, 'bid', 'L' + i, status, t);
      mk.recordTouch(db, i + 1, { utm_source: 'google', utm_campaign: 'spring', campaign_id: 1 }, t);
    });
    const handler = routes['GET /api/admin/marketing/results'];
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await handler({ params: {}, user: {} }, res);
    const b = res.body;
    assert(b.campaigns.length === 2, 'one row per campaign, got ' + b.campaigns.length);
    const spring = b.campaigns.find(c => c.id === 1), empty = b.campaigns.find(c => c.id === 2);
    assert(spring.attributed === 4 && spring.qualified === 2 && spring.won === 1, 'counts ' + JSON.stringify(spring));
    assert(spring.cost_per_qualified_lead === 150 && spring.cost_per_attributed_lead === 75, 'per-lead ' + JSON.stringify(spring));
    assert(empty.spend === null && empty.cost_per_attributed_lead === null, 'empty campaign shows no spend (dash, not zero) ' + JSON.stringify(empty));
    assert(b.total.spend === 300 && b.total.attributed === 4 && b.total.qualified === 2, 'totals ' + JSON.stringify(b.total));
    assert(b.total.cost_per_attributed_lead === 75, 'total cost per lead ' + b.total.cost_per_attributed_lead);
    assert(b.financials === 'paid_basis', 'financials flag');
    // No payments in this fixture: revenue is zero, and gross profit and ROI are not shown.
    assert(spring.revenue_paid === 0 && spring.gross_profit === null && spring.roi_pct === null, 'money without payments ' + JSON.stringify(spring));
  });

  await check('AI draft with a price, percentage, discount or guarantee is discarded for the template', async () => {
    const bad = [
      { name: 'Spring special: $250 move-out clean', audience: 'Homeowners', objective: 'lead_generation' },
      { name: 'Move-out cleaning', audience: 'Renters who want 20% off', objective: 'lead_generation' },
      { name: 'Move-out cleaning', audience: 'Guaranteed deposit back', objective: 'lead_generation' },
      { name: 'Move-out cleaning', audience: 'Best discount in town', objective: 'lead_generation' },
    ];
    for (const d of bad) {
      const { routes } = setup({ locals: { aiOn: () => true, aiCall: async () => JSON.stringify(d) } });
      const r = await call(routes, GEN, base);
      assert(r.code === 201 && r.body.source === 'template', 'expected template for ' + JSON.stringify(d) + ', got ' + r.body.source);
      assert(!/\$|%|discount|guarantee/i.test(r.body.campaign.name + ' ' + r.body.campaign.audience), 'claim leaked into template text');
    }
  });

  await check('AI draft without claims is kept as the AI draft', async () => {
    const good = { name: 'Move-out cleaning for Naperville rentals', audience: 'Property managers and renters preparing to leave a unit.', objective: 'lead_generation' };
    const { routes } = setup({ locals: { aiOn: () => true, aiCall: async () => JSON.stringify(good) } });
    const r = await call(routes, GEN, base);
    assert(r.body.source === 'ai', 'expected ai, got ' + r.body.source);
    assert(r.body.campaign.name === good.name, 'name kept');
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

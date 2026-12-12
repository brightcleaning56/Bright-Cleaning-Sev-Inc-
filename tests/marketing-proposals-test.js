// Daily content proposals from the last 30 days of requests, checked in-process with a fake Express app.
// Covers: drafts are created for a service that is growing or has stopped, a general draft when the monthly goal is
// missed, drafts are never published or approved, draft text has no prices or claims, the same day's run does not
// duplicate drafts or review tasks, and the review task links to the drafts. Run: node tests/marketing-proposals-test.js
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

function call(routes, key, body = {}, user = { email: 'owner@example.test' }) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, user, params: {} }, res)).then(() => res);
}

const DAY = 24 * 60 * 60 * 1000;
const at = (daysAgo) => new Date(Date.now() - daysAgo * DAY - 60 * 60 * 1000).toISOString();
function seedLead(db, service, daysAgo) {
  db.prepare("INSERT INTO leads(kind,contact_name,status,created_at,service) VALUES('inquiry','Test',  'New', ?, ?)").run(at(daysAgo), service);
}

(async () => {
  await check('proposals are drafted for a growing and a stopped service, plus a general draft under goal', async () => {
    const { db, routes } = setup();
    // Carpet cleaning grows: 0 in days 15-27 ago, 3 in the last 14 days.
    [1, 3, 5].forEach(d => seedLead(db, 'Carpet cleaning', d));
    // Window washing stops: 2 in days 15-27 ago, none in the last 14 days.
    [16, 20].forEach(d => seedLead(db, 'Window washing', d));
    const r = await call(routes, 'POST /api/admin/marketing/autopilot/run');
    assert(r.code === 201, 'run failed with ' + r.code);
    const drafts = db.prepare("SELECT title,body,status,created_by,channel FROM marketing_content WHERE created_by='system (daily proposal)' ORDER BY id").all();
    const titles = drafts.map(d => d.title);
    assert(titles.includes('Window washing: bring back requests'), 'no restart draft for Window washing: ' + titles.join(' | '));
    assert(titles.includes('Carpet cleaning: show the work'), 'no reinforce draft for Carpet cleaning: ' + titles.join(' | '));
    assert(titles.includes('Bright Clean: request a quote'), 'no general draft under goal: ' + titles.join(' | '));
    assert(drafts.length <= 3, 'more than 3 drafts in one run: ' + drafts.length);
    return drafts.length + ' drafts: ' + titles.join('; ');
  });

  await check('drafts are never approved or published, and carry no prices or claims', async () => {
    const { db, routes } = setup();
    [1, 2, 3].forEach(d => seedLead(db, 'Carpet cleaning', d));
    await call(routes, 'POST /api/admin/marketing/autopilot/run');
    const drafts = db.prepare("SELECT body,status,campaign_id FROM marketing_content WHERE created_by='system (daily proposal)'").all();
    assert(drafts.length > 0, 'no drafts created');
    for (const d of drafts) {
      assert(d.status === 'draft', 'draft not in draft status: ' + d.status);
      assert(d.campaign_id === null, 'draft attached to a campaign');
      assert(!/\$|%|discount|guarantee|percent/i.test(d.body), 'draft has a price or claim: ' + d.body);
      assert(d.body.includes('brightclean.net'), 'draft lacks the website');
    }
    return drafts.length + ' drafts, all draft, all clean';
  });

  await check('a second run the same day adds no drafts and no duplicate review task', async () => {
    const { db, routes } = setup();
    [1, 3, 5].forEach(d => seedLead(db, 'Carpet cleaning', d));
    await call(routes, 'POST /api/admin/marketing/autopilot/run');
    const n1 = db.prepare("SELECT COUNT(*) n FROM marketing_content WHERE created_by='system (daily proposal)'").get().n;
    const t1 = db.prepare("SELECT COUNT(*) n FROM marketing_jobs WHERE job_type='autopilot:content_proposal'").get().n;
    await call(routes, 'POST /api/admin/marketing/autopilot/run');
    const n2 = db.prepare("SELECT COUNT(*) n FROM marketing_content WHERE created_by='system (daily proposal)'").get().n;
    const t2 = db.prepare("SELECT COUNT(*) n FROM marketing_jobs WHERE job_type='autopilot:content_proposal'").get().n;
    assert(n1 > 0 && n1 === n2, 'drafts changed on rerun: ' + n1 + ' -> ' + n2);
    assert(t1 === 1 && t2 === 1, 'review task count: ' + t1 + ' -> ' + t2);
    return n1 + ' drafts, 1 task, stable on rerun';
  });

  await check('the review task lists what was drafted and why', async () => {
    const { db, routes } = setup();
    [16, 20].forEach(d => seedLead(db, 'Window washing', d));
    await call(routes, 'POST /api/admin/marketing/autopilot/run');
    const job = db.prepare("SELECT payload_json FROM marketing_jobs WHERE job_type='autopilot:content_proposal'").get();
    assert(job, 'no content_proposal task');
    const p = JSON.parse(job.payload_json);
    assert(Array.isArray(p.content_ids) && p.content_ids.length >= 1, 'task has no content ids');
    assert(/Window washing/.test(p.description), 'reason missing from task: ' + p.description);
    assert(p.description.includes('not published'), 'task does not say drafts are unpublished');
    return 'task links ' + p.content_ids.length + ' draft(s)';
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

// Lead detail (activity, quotes, contracts) and AI drafts for marketing. The AI call is a stub, so no key is needed.
// Run: node tests/marketing-ops-ai-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { results.push('PASS'); console.log('PASS  ' + name); },
    (e) => { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); });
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
  db.exec(`CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL DEFAULT 'bid', contact_name TEXT, company TEXT, address TEXT, status TEXT NOT NULL DEFAULT 'New', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT, actor TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, project_name TEXT, status TEXT, proposal_total REAL DEFAULT 0, created_at TEXT);
    CREATE TABLE IF NOT EXISTS contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, title TEXT, status TEXT DEFAULT 'Draft', signature_status TEXT DEFAULT 'Not sent', value REAL DEFAULT 0, created_at TEXT);`);
  mk.migrate(db);
  require('../marketing')(app, { db, auth: (req, res, next) => next(), logAction: () => {}, roleFor: e => (e === OWNER ? 'owner' : 'staff'), upload: { array: () => (req, res, next) => next() }, uploadDir: require('os').tmpdir() });
  return { db, app, routes };
}
function call(routes, key, { body = {}, params = {} } = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  return Promise.resolve(routes[key]({ body, params, query: {}, user: { email: OWNER } }, res)).then(() => res);
}
const DETAIL = 'GET /api/admin/marketing/leads/:id/detail';
const DRAFT = 'POST /api/admin/marketing/ai/draft';

(async () => {
  await check('detail for an unknown lead is 404', async () => {
    const { routes } = setup();
    const r = await call(routes, DETAIL, { params: { id: '404' } });
    assert(r.code === 404, 'expected 404, got ' + r.code);
  });

  await check('detail returns activity newest first, quotes and contracts for that lead only', async () => {
    const { db, routes } = setup();
    db.prepare("INSERT INTO leads(id, contact_name, company, status, created_at) VALUES(1,'Ana','Hall Co','New','2027-01-01')").run();
    db.prepare("INSERT INTO leads(id, contact_name, company, status, created_at) VALUES(2,'Other','X','New','2027-01-01')").run();
    db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at) VALUES(1,'note','First call','staff','2027-01-02T10:00:00Z')").run();
    db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at) VALUES(1,'note','Walkthrough booked','staff','2027-01-05T10:00:00Z')").run();
    db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at) VALUES(2,'note','Not this lead','staff','2027-01-05T10:00:00Z')").run();
    db.prepare("INSERT INTO estimates(id, lead_id, project_name, status, proposal_total, created_at) VALUES(10,1,'Office clean','Sent',1200,'2027-01-03')").run();
    db.prepare("INSERT INTO contracts(estimate_id, title, status, signature_status, value, created_at) VALUES(10,'Service agreement','Draft','Not sent',1200,'2027-01-04')").run();
    const r = await call(routes, DETAIL, { params: { id: '1' } });
    assert(r.code === 200, 'expected 200, got ' + r.code);
    assert(r.body.lead.contact_name === 'Ana', 'wrong lead');
    assert(r.body.activity.length === 2 && r.body.activity[0].summary === 'Walkthrough booked', 'activity order or scope wrong');
    assert(r.body.quotes.length === 1 && r.body.quotes[0].proposal_total === 1200, 'quotes wrong');
    assert(r.body.contracts.length === 1 && r.body.contracts[0].title === 'Service agreement', 'contract not linked through its quote');
  });

  await check('draft is refused with 503 when AI has no key', async () => {
    const { routes } = setup();
    const r = await call(routes, DRAFT, { body: { kind: 'content', brief: 'Spring window cleaning, 10% off with a walkthrough.' } });
    assert(r.code === 503, 'expected 503, got ' + r.code);
    assert(/ANTHROPIC_API_KEY/.test(r.body.error), 'message should say how to turn AI on');
  });

  await check('content draft needs a real brief', async () => {
    const { app, routes } = setup();
    app.locals.aiCall = async () => '{}';
    const r = await call(routes, DRAFT, { body: { kind: 'content', brief: 'hi' } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
  });

  await check('location page improve needs existing text', async () => {
    const { app, routes } = setup();
    app.locals.aiCall = async () => '{}';
    const r = await call(routes, DRAFT, { body: { kind: 'location_page', title: 'Ankeny' } });
    assert(r.code === 400, 'expected 400, got ' + r.code);
  });

  await check('content draft returns title, body and meta from the AI, and saves nothing', async () => {
    const { app, db, routes } = setup();
    let seen = null;
    app.locals.aiCall = async (messages, system) => { seen = { messages, system }; return 'Here you go: {"title":"Spring windows","body":"Book a walkthrough this spring.","meta_description":"Window cleaning in Des Moines."}'; };
    const r = await call(routes, DRAFT, { body: { kind: 'content', asset: 'Facebook post', brief: 'Spring window cleaning, free walkthrough.' } });
    assert(r.code === 200, 'expected 200, got ' + r.code);
    assert(r.body.draft.title === 'Spring windows' && r.body.draft.body.startsWith('Book a walkthrough'), 'draft fields wrong');
    assert(seen.messages[0].content.includes('Spring window cleaning'), 'brief not sent to the model');
    assert(/guarantee/.test(seen.system) && /never/i.test(seen.system), 'claim rules missing from the system prompt');
    const n = db.prepare('SELECT COUNT(*) AS n FROM marketing_content').get().n;
    assert(n === 0, 'a draft must not be saved; rows=' + n);
  });

  await check('a non-JSON AI answer with no text is 502, not a blank draft', async () => {
    const { app, routes } = setup();
    app.locals.aiCall = async () => 'Sorry, I cannot help with that.';
    const r = await call(routes, DRAFT, { body: { kind: 'content', brief: 'Carpet cleaning special for the spring season.' } });
    assert(r.code === 502, 'expected 502, got ' + r.code);
  });

  await check('lead files: upload saves a row per file and the list shows it', async () => {
    const { db, routes } = setup();
    db.prepare("INSERT INTO leads(id, contact_name, status, created_at) VALUES(5,'Bo','New','2027-01-01')").run();
    const postKey = 'POST /api/admin/marketing/leads/:id/files';
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await Promise.resolve(routes[postKey]({ params: { id: '5' }, files: [{ filename: 'a1.pdf', originalname: 'Site plan.pdf', size: 12, path: '/nonexistent/a1.pdf' }, { filename: 'b2.png', originalname: 'Photo.png', size: 7, path: '/nonexistent/b2.png' }], user: { email: OWNER } }, res));
    assert(res.code === 201 && res.body.saved === 2, 'upload failed: ' + res.code);
    const list = await call(routes, 'GET /api/admin/marketing/leads/:id/files', { params: { id: '5' } });
    assert(list.body.files.length === 2 && list.body.files.some(f => f.original_name === 'Site plan.pdf'), 'list wrong');
  });

  await check('lead files: unknown lead is 404 on list and upload', async () => {
    const { routes } = setup();
    const list = await call(routes, 'GET /api/admin/marketing/leads/:id/files', { params: { id: '999' } });
    assert(list.code === 404, 'list expected 404');
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    await Promise.resolve(routes['POST /api/admin/marketing/leads/:id/files']({ params: { id: '999' }, files: [], user: { email: OWNER } }, res));
    assert(res.code === 404, 'upload expected 404, got ' + res.code);
  });

  await check('lead files: download serves the stored file under its original name', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-lead-files-'));
    fs.writeFileSync(path.join(dir, 'stored123.pdf'), 'plan');
    const { db, app, routes } = setup();
    db.prepare("INSERT INTO leads(id, contact_name, status, created_at) VALUES(6,'Cy','New','2027-01-01')").run();
    db.prepare("INSERT INTO lead_files(id, lead_id, file, original_name, size, uploaded_by, created_at) VALUES(1,6,'stored123.pdf','Quote plan.pdf',4,'x','2027-01-01')").run();
    let sent = null;
    const res = { code: 200, status(c) { this.code = c; return this; }, json() { return this; }, download(p, name) { sent = { p, name }; } };
    // Re-mount with the real upload folder so the download route knows where files live.
    const { db: db2 } = { db };
    require('../marketing')(app, { db: db2, auth: (q, s, n) => n(), logAction: () => {}, roleFor: () => 'owner', upload: { array: () => (q, s, n) => n() }, uploadDir: dir });
    routes['GET /api/admin/marketing/leads/:id/files/:fid'](
      { params: { id: '6', fid: '1' }, user: { email: OWNER } }, res);
    assert(sent && sent.name === 'Quote plan.pdf' && sent.p === path.join(dir, 'stored123.pdf'), 'download wrong: ' + JSON.stringify(sent));
  });

  const failed = results.filter(x => x === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

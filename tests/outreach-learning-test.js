// Learning from outcomes and outreach: a reason is recorded on won, lost and open estimates (and only from its list),
// outreach is compared by angle with replies counted within the window, small samples show no rate, and the report
// only suggests — it never changes data.
// Run: node tests/outreach-learning-test.js
const Database = require('better-sqlite3');
const SL = require('../sales-learning');
const OL = require('../outreach-learning');
const LL = require('../leadlog');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { results.push('PASS'); console.log('PASS  ' + name); },
    (e) => { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE estimates(id INTEGER PRIMARY KEY, status TEXT, proposal_total REAL, area_sqft REAL, margin_pct REAL, created_by TEXT, sent_at TEXT, viewed_at TEXT, view_count INTEGER, decided_at TEXT, decline_reason TEXT, outcome_reason TEXT, outcome_note TEXT, outcome_by TEXT, outcome_at TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
    CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, received_at TEXT);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT, actor TEXT, created_at TEXT NOT NULL, angle TEXT);`);
  return db;
}

// A fake Express app that keeps each route's handler so the test can call it directly.
function fakeApp() {
  const routes = {};
  return { routes, get: (p, ...fns) => { routes['GET ' + p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; } };
}
function fakeRes() {
  const r = { code: 200, body: null };
  r.status = c => { r.code = c; return r; };
  r.json = b => { r.body = b; return r; };
  return r;
}
const handle = (res, fn) => { try { fn(); } catch (e) { res.status(500).json({ error: e.message }); } };

(async () => {
  await check('a reason is recorded on a won estimate and the list is enforced', () => {
    const db = fixture();
    db.prepare("INSERT INTO estimates(id,status,proposal_total,area_sqft) VALUES(1,'Approved',4000,10000)").run();
    const app = fakeApp();
    require('../outcome-reason')(app, { db, auth: (q, s, n) => n && n(), handle });
    const post = app.routes['POST /api/admin/sales/estimates/:id/outcome-reason'];
    const bad = fakeRes(); post({ params: { id: '1' }, body: { reason: 'Because I said so' }, user: { email: 'o@x' } }, bad);
    assert(bad.code === 400 && Array.isArray(bad.body.options), 'a reason outside the list was accepted');
    const ok = fakeRes(); post({ params: { id: '1' }, body: { reason: 'Price fit', note: 'Matched the bid' }, user: { email: 'o@x' } }, ok);
    assert(ok.body && ok.body.ok === true, 'valid reason refused: ' + JSON.stringify(ok.body));
    const row = db.prepare('SELECT outcome_reason, outcome_note, outcome_by FROM estimates WHERE id=1').get();
    assert(row.outcome_reason === 'Price fit' && row.outcome_note === 'Matched the bid' && row.outcome_by === 'o@x', 'not saved: ' + JSON.stringify(row));
  });

  await check('a draft estimate cannot take an outcome reason; a missing one is 404', () => {
    const db = fixture();
    db.prepare("INSERT INTO estimates(id,status) VALUES(2,'Draft')").run();
    const app = fakeApp();
    require('../outcome-reason')(app, { db, auth: (q, s, n) => n && n(), handle });
    const post = app.routes['POST /api/admin/sales/estimates/:id/outcome-reason'];
    const r1 = fakeRes(); post({ params: { id: '2' }, body: { reason: 'Other' }, user: {} }, r1);
    assert(r1.code === 409, 'draft accepted, code ' + r1.code);
    const r2 = fakeRes(); post({ params: { id: '99' }, body: { reason: 'Other' }, user: {} }, r2);
    assert(r2.code === 404, 'missing estimate not 404, code ' + r2.code);
  });

  await check('won, lost and open reasons are counted and missing ones are reported', () => {
    const rows = [
      { id: 1, status: 'Approved', proposal_total: 4000, area_sqft: 10000, outcome_reason: 'Price fit', sent_at: '2026-11-01', decided_at: '2026-11-05' },
      { id: 2, status: 'Approved', proposal_total: 3000, area_sqft: 10000, outcome_reason: '', sent_at: '2026-11-01', decided_at: '2026-11-05' },
      { id: 3, status: 'Declined', proposal_total: 9000, area_sqft: 10000, decline_reason: 'Too much', sent_at: '2026-11-01', decided_at: '2026-11-09' },
      { id: 4, status: 'Sent', proposal_total: 5000, area_sqft: 10000, outcome_reason: 'Waiting on customer', sent_at: '2026-12-01' },
    ];
    const r = SL.review(rows);
    assert(r.reasons.won['Price fit'] === 1, 'won reason not counted');
    assert(r.reasons.open['Waiting on customer'] === 1, 'open reason not counted');
    assert(r.reasons_missing.won === 1, 'missing won reason not reported: ' + r.reasons_missing.won);
    assert(r.reasons_missing.lost === 0, 'declined with a free-text reason should not be missing');
  });

  await check('outreach is compared by angle and replies count only inside the window', () => {
    const db = fixture();
    const ins = db.prepare('INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at,angle) VALUES(?,?,?,?,?,?)');
    // Five sends under "Price question": 2 get a reply within 7 days (lead 1 by text, lead 3 by email).
    // Lead 2 replies after the window, so it does not count.
    for (let i = 1; i <= 5; i++) ins.run(i, 'email_out', 'Email sent: quote ' + i, 'a', `2026-12-0${i}T10:00:00Z`, 'Price question');
    ins.run(1, 'text_in', 'Text received', 'c', '2026-12-03T10:00:00Z', null);
    ins.run(2, 'text_in', 'Text received', 'c', '2026-12-20T10:00:00Z', null);
    db.prepare('INSERT INTO inbox_messages(lead_id,received_at) VALUES(3,?)').run('2026-12-05T12:00:00Z');
    // Five sends under "Scheduling": 1 reply.
    for (let i = 6; i <= 10; i++) ins.run(i, 'text_out', 'Text sent: book ' + i, 'a', `2026-12-0${i - 5}T09:00:00Z`, 'Scheduling');
    ins.run(6, 'text_in', 'Text received', 'c', '2026-12-02T09:00:00Z', null);
    // A failed send is not counted as outreach.
    ins.run(11, 'text_out', 'Text not sent: err', 'a', '2026-12-01T09:00:00Z', 'Scheduling');
    const outreach = db.prepare("SELECT id, lead_id, kind, summary, angle, created_at FROM lead_activity WHERE kind IN ('email_out','text_out') ORDER BY created_at").all();
    const inbound = [
      ...db.prepare("SELECT lead_id, created_at AS at, 'text' AS kind FROM lead_activity WHERE kind='text_in'").all(),
      ...db.prepare("SELECT lead_id, received_at AS at, 'email' AS kind FROM inbox_messages").all(),
    ];
    const { by_angle } = OL.replyRates({ outreach, inbound });
    const price = by_angle.find(a => a.angle === 'Price question');
    const sched = by_angle.find(a => a.angle === 'Scheduling');
    assert(price.sent === 5 && price.replied === 2, 'price: ' + JSON.stringify(price));
    assert(price.reply_rate === 0.4, 'rate wrong: ' + price.reply_rate);
    assert(sched.sent === 5 && sched.replied === 1, 'scheduling counted failed send or missed reply: ' + JSON.stringify(sched));
  });

  await check('an angle with fewer than five sends shows no rate', () => {
    const outreach = [{ id: 1, lead_id: 1, kind: 'email_out', summary: 'x', angle: 'Introduction', created_at: '2026-12-01T10:00:00Z' }];
    const { by_angle } = OL.replyRates({ outreach, inbound: [] });
    assert(by_angle[0].sent === 1 && by_angle[0].reply_rate === null && by_angle[0].enough === false, 'small sample showed a rate');
  });

  await check('untagged outreach is reported and suggestions name the numbers', () => {
    const by = [
      { angle: 'Price question', sent: 10, replied: 6, reply_rate: 0.6, enough: true },
      { angle: 'Scheduling', sent: 10, replied: 2, reply_rate: 0.2, enough: true },
    ];
    const s = OL.outreachSuggestions(by, 20, 0);
    const best = s.find(x => x.kind === 'outreach');
    assert(best && best.title.includes('Price question') && best.evidence.includes('6 of 10'), 'angle suggestion missing numbers');
    const d = OL.outreachSuggestions([], 10, 8).find(x => x.kind === 'data');
    assert(d && d.evidence.includes('8 of 10'), 'untagged suggestion missing');
  });

  await check('the report says it is suggestions only and does not change data', () => {
    const db = fixture();
    db.prepare("INSERT INTO estimates(id,status,proposal_total,area_sqft) VALUES(1,'Approved',4000,10000)").run();
    db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at,angle) VALUES(1,'email_out','Email sent: q','a','2026-12-01T10:00:00Z','Manual email')").run();
    const before = JSON.stringify(db.prepare('SELECT * FROM estimates').all()) + JSON.stringify(db.prepare('SELECT * FROM lead_activity').all());
    const app = fakeApp();
    OL(app, { db, auth: (q, s, n) => n && n(), handle });
    const res = fakeRes();
    app.routes['GET /api/admin/sales/learning-report']({}, res);
    assert(res.body && /Suggestions only/.test(res.body.approval), 'approval line missing');
    assert(res.body.outreach.sent === 1 && res.body.outreach.by_angle[0].angle === 'Manual email', 'outreach not in report');
    const after = JSON.stringify(db.prepare('SELECT * FROM estimates').all()) + JSON.stringify(db.prepare('SELECT * FROM lead_activity').all());
    assert(before === after, 'the report changed data');
  });

  await check('an automated AI intro or follow-up email is tagged with its own angle', () => {
    const db = fixture();
    LL.record(db, 7, 'email_out', 'Intro email sent: hi', 'System', undefined, undefined, 'AI intro email');
    LL.record(db, 7, 'email_out', 'Follow-up email sent: hi again', 'System', undefined, undefined, 'AI follow-up email');
    LL.record(db, 7, 'email_out', 'Email sent: manual', 'a@x', undefined, undefined, 'Not a real angle');
    const rows = db.prepare('SELECT angle FROM lead_activity ORDER BY id').all().map(r => r.angle);
    assert(rows[0] === 'AI intro email' && rows[1] === 'AI follow-up email', 'AI angles not stored: ' + rows);
    assert(rows[2] === null, 'an angle outside the list was stored');
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

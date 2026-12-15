// Runs the real lead work route (POST /api/admin/leads/:id/work) through four no-answer completions and checks the lead,
// its next step and its history after each one. Run: node tests/lead-sequence-route-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const bizdate = require('../bizdate');
const lp = require('../leadlog');
const WE = require('../work-engine');

const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, ai TEXT, status TEXT DEFAULT 'New', customer_id INTEGER, assigned_to TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, notes TEXT, follow_up_date TEXT, follow_up_note TEXT, follow_up_issue_id INTEGER, stage TEXT NOT NULL DEFAULT 'new');
  INSERT INTO leads(id,contact_name,company,status,follow_up_date,assigned_to) VALUES (1,'A','Ridge Dental','In Review','2026-12-10','ana@bc.test');
  CREATE TABLE app_migrations(name TEXT PRIMARY KEY, at TEXT NOT NULL);
  INSERT INTO app_migrations(name,at) VALUES ('followups_spread_dec2026_v1','test'), ('followups_spread_dec2026_v2','test');`);

// Capture the routes instead of starting a server.
const routes = {};
const app = { locals: {}, get() {}, delete() {}, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; } };
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => (x == null ? '' : String(x).trim()), roleOf: () => 'owner', ops: {} });
lp.record(db, 0, 'note', 'creates lead_activity', 'test'); // leadlog creates its history table on first use
const handler = routes['POST /api/admin/leads/:id/work'];
assert.ok(handler, 'the work route is registered');

// Calls the route the way Express would, returning the status and body it sent.
function call(leadId, body) {
  let status = 200, out = null;
  const req = { params: { id: String(leadId) }, body, user: { email: 'ana@bc.test' } };
  const res = { status(s) { status = s; return this; }, json(o) { out = o; return this; } };
  handler(req, res);
  return { status, body: out };
}

const today = bizdate.today();
const expected = [2, 3, 5].map(n => lp.addBusinessDays(today, n));
const attempts = () => db.prepare("SELECT COUNT(*) n FROM lead_activity WHERE lead_id=1 AND kind='no_answer'").get().n;
const exhausted = () => db.prepare("SELECT COUNT(*) n FROM lead_activity WHERE lead_id=1 AND kind='sequence_exhausted'").get().n;
const lead = () => db.prepare('SELECT status, stage, follow_up_date FROM leads WHERE id=1').get();

// A no-answer with no note is refused, and nothing changes.
let r = call(1, { action: 'complete', outcome: 'no_answer' });
assert.strictEqual(r.status, 400, 'a note is required');
assert.strictEqual(attempts(), 0);

// Attempts 1-3 each set the next try on the cadence and record the attempt.
for (let i = 0; i < 3; i++) {
  r = call(1, { action: 'complete', outcome: 'no_answer', note: 'Called, no answer ' + (i + 1) });
  assert.strictEqual(r.status, 200, 'attempt ' + (i + 1) + ' accepted: ' + JSON.stringify(r.body));
  assert.strictEqual(attempts(), i + 1, 'attempt ' + (i + 1) + ' recorded');
  assert.strictEqual(lead().follow_up_date, expected[i], 'attempt ' + (i + 1) + ' sets the next try');
  assert.strictEqual(WE.leadState(db, 1).due, expected[i], 'the work queue shows the same next try');
  assert.strictEqual(WE.leadState(db, 1).item_status, 'open', 'one open next step');
  assert.strictEqual(lead().status, 'In Review', 'the lead stays In Review');
}
// The next-step history keeps every completed step, and only one is open.
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='lead' AND ref_id=1 AND status IN ('open','in_progress','waiting')").get().n, 1, 'only one open step');

// Attempt 4 uses up the sequence: no new date, and a manager flag is recorded.
r = call(1, { action: 'complete', outcome: 'no_answer', note: 'Called, no answer 4' });
assert.strictEqual(r.status, 200);
assert.strictEqual(attempts(), 4);
assert.strictEqual(exhausted(), 1, 'the sequence is flagged once');
assert.strictEqual(lead().follow_up_date, null, 'no new date after four tries');
assert.strictEqual(WE.leadState(db, 1), null, 'no open next step after four tries');

// A real conversation resets the count, so the next no-answer starts again at attempt 1.
db.prepare("INSERT INTO lead_activity(lead_id, kind, summary, actor, created_at) VALUES(1,'conversation','Spoke with customer','test','2026-12-14T12:00:00Z')").run();
// The conversation row is newer than the last no_answer rows, so the next no-answer is attempt 1 again.
r = call(1, { action: 'complete', outcome: 'no_answer', note: 'Called again after the talk' });
assert.strictEqual(r.status, 200, JSON.stringify(r.body));
assert.strictEqual(lead().follow_up_date, expected[0], 'after a conversation the next try is attempt 1 again');
assert.strictEqual(exhausted(), 1, 'no new flag');

console.log('PASS  no-answer route: cadence 2, 3, 5 business days, then flagged for a manager');
console.log('PASS  a real conversation resets the count');
console.log('lead-sequence-route: all checks passed');

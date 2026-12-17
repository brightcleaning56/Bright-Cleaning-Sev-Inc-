// The call queue keeps the system's own automatic calls out of staff work: a missed automatic callback is not a callback for
// staff, and an answered one is history. A callback the AI really asked for still comes back to staff. Manual missed calls
// still land in Missed / callbacks.
// Run: node tests/automatic-queue-test.js
const assert = require('assert');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
db.exec(`CREATE TABLE calls(id INTEGER PRIMARY KEY, direction TEXT, phone TEXT, contact_name TEXT, company TEXT, outcome TEXT, handling TEXT, summary TEXT,
  follow_up_date TEXT, follow_up_done INTEGER NOT NULL DEFAULT 0, assigned_to TEXT, handled_at TEXT, handled_by TEXT, lead_id INTEGER, customer_id INTEGER,
  created_at TEXT, source TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, phone TEXT, email TEXT, status TEXT, created_at TEXT, customer_id INTEGER);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, phone TEXT, email TEXT);
  CREATE TABLE do_not_call(digits TEXT);
  CREATE TABLE work_items(id INTEGER PRIMARY KEY, kind TEXT, ref_type TEXT, ref_id INTEGER);`);
const today = require('../bizdate').today(); // the same business day the queue uses
const yesterday = new Date(Date.now() - 864e5 * 2).toISOString().slice(0, 10);
db.prepare(`INSERT INTO leads(id,contact_name,company,phone,created_at) VALUES (1,'Dana','Dana Co','+15155550201','${yesterday}T10:00:00Z')`).run();
const ins = db.prepare(`INSERT INTO calls(id,direction,phone,lead_id,outcome,summary,follow_up_date,follow_up_done,created_at,source) VALUES (?,?,?,?,?,?,?,0,?,?)`);
ins.run(1, 'Outbound', '+15155550201', 1, 'Missed', 'Automatic callback', null, `${today}T15:00:00Z`, 'Automatic callback');
ins.run(2, 'Outbound', '+15155550201', 1, 'Answered', 'Automatic callback', null, `${today}T15:10:00Z`, 'Automatic callback');
ins.run(3, 'Outbound', '+15155550201', 1, 'Missed', 'AI callback', today, `${today}T15:20:00Z`, 'Automatic callback');
ins.run(4, 'Inbound', '+15155550202', null, 'Missed', 'Missed call', null, `${today}T15:30:00Z`, 'Twilio');
ins.run(5, 'Outbound', '+15155550201', 1, 'Vendor', 'Vendor', null, `${today}T15:40:00Z`, 'Vendor outreach');

// Capture the calls-center route the same way the server registers it.
const routes = {};
const fakeApp = { get: (p, _auth, h) => { routes[p] = h; }, post: () => {} };
require('../callcenter')(fakeApp, { db, auth: (req, res, next) => next(), logAction: () => {}, clean: x => x });
const res = { body: null, json(b) { this.body = b; return this; } };
routes['/api/admin/calls-center']({ user: { email: 'owner@bc.test' } }, res);
const rows = Object.fromEntries(res.body.calls.map(c => [c.id, c]));

assert.strictEqual(rows[1].queue, 'Completed', 'a missed automatic callback is history, not a staff callback');
assert.strictEqual(rows[1].callback_open, false, 'a missed automatic callback is not an open callback');
assert.strictEqual(rows[2].queue, 'Completed', 'an answered automatic callback leaves the lead queues');
assert.strictEqual(rows[5].queue, 'Completed', 'an automatic vendor call is history too');
assert.strictEqual(rows[3].queue, 'Missed / callbacks', 'an open callback the AI asked for still comes back to staff');
assert.strictEqual(rows[3].callback_open, true);
assert.strictEqual(rows[4].queue, 'Missed / callbacks', 'a manual missed call still goes to Missed / callbacks');
assert.strictEqual(rows[4].callback_open, true);
const dbRow1 = db.prepare('SELECT follow_up_date FROM calls WHERE id=1').get();
assert.strictEqual(dbRow1.follow_up_date, null, 'the sweep does not give an automatic miss a staff follow-up date');
assert.strictEqual(res.body.queue_counts['Missed / callbacks'], 2, 'only the AI callback and the manual miss are counted for staff');

console.log('automatic queue: all checks passed');

// Legacy data: automatic calls placed before the fix. The start-up cleanup clears only the system's own follow-ups and
// the callback request on leads already reached; a callback the AI asked for, or a callback task, is kept. Running it again changes nothing.
{
  const Database2 = require('better-sqlite3');
  const udb = new Database2(':memory:');
  udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
    CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, phone TEXT, contact_name TEXT, company TEXT, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, follow_up_done INTEGER DEFAULT 0, handling TEXT, source TEXT, lead_id INTEGER, customer_id INTEGER, created_by TEXT, created_at TEXT, duration_s INTEGER, live_status TEXT);
    CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, phone TEXT, email TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
  const t = new Date().toISOString(), today2 = require('../bizdate').today();
  udb.prepare("INSERT INTO leads(id,phone,stage,callback_requested,created_at) VALUES (1,'5155550301','new',1,?),(2,'5155550302','new',1,?),(3,'5155550303','new',1,?)").run(t, t, t);
  const ins = udb.prepare("INSERT INTO calls(id,provider_sid,direction,phone,outcome,source,lead_id,follow_up_date,follow_up_done,created_at) VALUES (?,?,'Outbound',?,?,?,?,?,0,?)");
  ins.run(1, 'CAlegacyAnswered', '+15155550301', 'Answered', 'Automatic callback', 1, today2, t);   // reached: request cleared; its own follow-up date cleared
  ins.run(2, 'CAlegacyMiss', '+15155550302', 'Missed', 'Automatic callback', 2, today2, t);        // no AI callback: follow-up cleared, request kept (not reached)
  ins.run(3, 'CAlegacyAiCb', '+15155550303', 'Missed', 'Automatic callback', 3, today2, t);        // the AI asked for a callback: kept
  ins.run(4, 'CAlegacyManual', '+15155550304', 'Missed', 'Twilio', null, today2, t);                 // a manual call: untouched
  udb.exec("CREATE TABLE IF NOT EXISTS ai_call_sessions(call_sid TEXT PRIMARY KEY, caller TEXT, customer_id INTEGER, reason TEXT, messages TEXT NOT NULL DEFAULT '[]', turns INTEGER DEFAULT 0, silences INTEGER DEFAULT 0, lead_id INTEGER, issue_id INTEGER, callback TEXT, transferred INTEGER DEFAULT 0, status TEXT DEFAULT 'active', error TEXT, summary TEXT, started_at TEXT, ended_at TEXT, finalized INTEGER DEFAULT 0)");
  udb.prepare("INSERT INTO ai_call_sessions(call_sid, lead_id, callback, started_at) VALUES ('CAlegacyAiCb', 3, 'Please call Thursday', ?)").run(t);
  const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: () => {}, patch: () => {}, delete: () => {} };
  require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
  const leads = () => Object.fromEntries(udb.prepare('SELECT id, callback_requested FROM leads').all().map(r => [r.id, r.callback_requested]));
  const dates = () => Object.fromEntries(udb.prepare('SELECT id, follow_up_date FROM calls').all().map(r => [r.id, r.follow_up_date]));
  let L = leads(), D = dates();
  assert.strictEqual(L[1], 0, 'a lead already reached by an automatic call stops being called');
  assert.strictEqual(L[2], 1, 'a lead not yet reached keeps its request');
  assert.strictEqual(L[3], 1, 'a lead whose AI asked for a callback keeps its request');
  assert.strictEqual(D[1], null, 'the system\'s own follow-up on a reached call is cleared');
  assert.strictEqual(D[2], null, 'the system\'s own follow-up on a missed automatic call is cleared');
  assert.strictEqual(D[3], today2, 'an AI callback keeps its follow-up');
  assert.strictEqual(D[4], today2, 'a manual call keeps its follow-up');
  const before = JSON.stringify([leads(), dates()]);
  // Running the start-up again changes nothing.
  require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
  assert.strictEqual(JSON.stringify([leads(), dates()]), before, 'the cleanup is idempotent');
  console.log('automatic queue cleanup: all checks passed');
}

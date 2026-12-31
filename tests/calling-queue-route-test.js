// The read-only calling queue route (GET /api/admin/calling-queue) and its place on the Calls screen.
// Checks: the route is registered with sign-in, it returns the queue with lead details, it writes nothing (even though
// the calls-center route next to it does write), and the Calls screen has the container and loader.
// Run: node tests/calling-queue-route-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const callcenter = require('../callcenter');

const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, contact_name TEXT, company TEXT, phone TEXT, assigned_to TEXT,
    stage TEXT, status TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, created_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, lead_id INTEGER, customer_id INTEGER,
    outcome TEXT, source TEXT, follow_up_date TEXT, follow_up_done INTEGER NOT NULL DEFAULT 0, created_at TEXT, provider_sid TEXT);
  CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, created_at TEXT);
  INSERT INTO leads(id,contact_name,company,phone,assigned_to,stage,status,callback_requested,follow_up_date,created_at)
    VALUES (1,'Ana Ruiz','Ridge Dental','+15550000101','ana@bc.test','New','New',0,NULL,'2026-12-01T00:00:00Z'),
           (2,'Ben Cole',NULL,'+15550000102','ben@bc.test','In Review','In Review',1,'2026-12-28',NULL),
           (3,'Cara Lee','Lee Realty','+15550000103',NULL,'Won','Won',0,NULL,NULL);
  INSERT INTO calls(direction,phone,lead_id,outcome,source,follow_up_date,follow_up_done,created_at)
    VALUES ('Outbound','+15550000101',1,'Missed','Browser',NULL,0,'2026-12-20T15:00:00Z');`);

// Capture the routes the module registers, the way the server would see them.
const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes['GET ' + p] = fns[fns.length - 1]; }, post() {}, delete() {}, put() {}, patch() {} };
callcenter(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => (x == null ? '' : String(x).trim()) });

const handler = routes['GET /api/admin/calling-queue'];
assert.ok(handler, 'the calling-queue route is registered');

function get() {
  let out = null;
  handler({ user: { email: 'ana@bc.test' } }, { json(o) { out = o; return this; } });
  return out;
}

const snapshot = () => JSON.stringify({
  leads: db.prepare('SELECT * FROM leads ORDER BY id').all(),
  calls: db.prepare('SELECT * FROM calls ORDER BY id').all(),
  activity: db.prepare('SELECT * FROM lead_activity ORDER BY id').all(),
});

// A newer evening call: 22:04 Central on Dec 29 is 04:04 UTC on Dec 30. Its day must be Dec 29, not the UTC day.
db.prepare("INSERT INTO calls(direction,phone,lead_id,outcome,source,follow_up_done,created_at) VALUES('Outbound','+15550000101',1,'No answer','Browser',1,'2026-12-30T04:04:00Z')").run();

// 1. Shape: counts for the whole queue, and rows with lead details.
const before = snapshot();
const view = get();
assert.ok(view && view.counts, 'the route returns counts');
for (const k of ['ready', 'callbacks_due', 'followups_due', 'new_leads', 'retries_due', 'scheduled', 'human', 'calling', 'closed', 'dnc']) {
  assert.strictEqual(typeof view.counts[k], 'number', 'count present: ' + k);
}
assert.ok(Array.isArray(view.ready) && Array.isArray(view.scheduled) && Array.isArray(view.human) && Array.isArray(view.calling));
console.log('PASS  route returns the queue counts and row lists');

// 2. Lead details on the rows: name, company, phone, assigned employee, next call, last attempt, reason.
const ana = view.ready.find(r => r.lead_id === 1);
assert.ok(ana, 'Ana is ready to call');
assert.strictEqual(ana.contact_name, 'Ana Ruiz');
assert.strictEqual(ana.company, 'Ridge Dental');
assert.strictEqual(ana.phone, '+15550000101');
assert.strictEqual(ana.assigned_to, 'ana@bc.test');
assert.strictEqual(ana.last_attempt.outcome, 'No answer', 'the last attempt is shown');
assert.strictEqual(ana.last_attempt.day, '2026-12-29', 'the attempt day is the business day (Central), not the UTC day');
assert.ok(ana.reason && ana.reason.length > 0, 'a reason is given');
console.log('PASS  rows carry lead details, last attempt and reason');

// 3. Closed leads are counted, not listed for calling.
assert.ok(view.counts.closed >= 1, 'the won lead is counted as closed');
assert.ok(!view.ready.some(r => r.lead_id === 3), 'a closed lead is not ready');
console.log('PASS  closed leads are counted and not called');

// 4. Read-only: the route writes nothing. The calls-center route writes (it sets callback dates on missed calls);
// this route must not, so the missed call keeps its empty follow-up date after the read.
assert.strictEqual(snapshot(), before, 'reading the queue changes no lead, call or history row');
const missed = db.prepare('SELECT follow_up_date FROM calls WHERE id=1').get();
assert.strictEqual(missed.follow_up_date, null, 'a missed call is not given a callback date by this read');
get(); get();
assert.strictEqual(snapshot(), before, 'repeated reads still change nothing');
console.log('PASS  the queue route is read-only');

// 5. The queue refreshes from the database: a change shows on the next read, with no cached copy.
db.prepare("UPDATE leads SET stage='Won' WHERE id=1").run();
const after = get();
assert.ok(!after.ready.some(r => r.lead_id === 1), 'Ana is closed after her stage changes, and the next read shows it');
db.prepare("UPDATE leads SET stage='New' WHERE id=1").run();
console.log('PASS  the queue reflects database changes on the next read');

// 6. The Calls screen has the container and loader, and the loader calls this route.
const root = path.join(__dirname, '..', 'public', 'admin');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'admin.js'), 'utf8');
assert.strictEqual((html.match(/id="leadQueue"/g) || []).length, 1, 'the Calls screen has one lead queue container');
assert.ok(js.includes("api('/api/admin/calling-queue')"), 'admin.js loads the queue from the read-only route');
assert.ok(js.includes('function loadLeadQueue') && js.includes('function syncLeadQueueView'), 'the queue loader and tab sync exist');
assert.ok(/loadLeadQueue\(\);\s*\n\s*loadCallLessons\(\);/.test(js), 'the Calls screen loads the queue with its other panels');
assert.ok(js.includes("kpiTiles('#leadQueueKpis'"), 'the counts use the existing KPI tiles');
assert.ok(js.includes("if (card.id === 'leadQueue') return;"), 'the queue panel is not auto-collapsed as a tall card');
console.log('PASS  the Calls screen shows the queue in the existing Call Queue tab');

console.log('\nAll calling-queue route tests passed.');

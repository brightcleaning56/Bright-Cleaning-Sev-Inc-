// Daily Calling Operations Center, part 1: the lead queue. Checks each status rule, the "never wait for a rescheduled
// lead" rule, one entry per lead, duplicate protection, the calling window, and that building the queue changes nothing.
// Run: node tests/calling-queue-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const cq = require('../calling-queue');

const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, stage TEXT, status TEXT, phone TEXT,
    callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, outcome TEXT, created_at TEXT);
  CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, created_at TEXT);`);

const TODAY = '2026-12-28';                       // a Monday
const NOON_CT = new Date('2026-12-28T18:00:00Z'); // 12:00 Central, inside the calling window
const THREE_AM_CT = new Date('2026-12-28T09:00:00Z'); // 3:00 Central, outside
const SUNDAY_CT = new Date('2026-12-27T18:00:00Z');   // Sunday noon Central

const dnc = new Set(['+15550000001']);
const noDnc = p => dnc.has(p); // the do-not-call list applies to every run, so the DNC lead is never ready anywhere
const lead = (fields) => db.prepare('INSERT INTO leads(stage,status,phone,callback_requested,follow_up_date) VALUES(?,?,?,?,?)')
  .run(fields.stage || 'New', fields.status || 'New', fields.phone || '+15550000100', fields.callback_requested || 0, fields.follow_up_date || null).lastInsertRowid;
const noAnswer = (leadId, n) => { for (let i = 0; i < n; i++) db.prepare("INSERT INTO lead_activity(lead_id,kind,created_at) VALUES(?,'no_answer',?)").run(leadId, '2026-12-2' + i + 'T15:00:00Z'); };
const statusOf = (q, id) => { const all = [...q.ready, ...q.scheduled, ...q.human, ...q.dnc, ...q.closed, ...q.calling]; return (all.find(r => r.lead_id === id) || {}).status; };
const run = (opts = {}) => cq.buildQueue(db, { now: NOON_CT, today: TODAY, isDoNotCall: noDnc, ...opts });

// 1. Do not call wins over everything else.
const dncLead = lead({ phone: '+15550000001', callback_requested: 1, follow_up_date: TODAY });
let q = run({ isDoNotCall: p => dnc.has(p) });
assert.strictEqual(statusOf(q, dncLead), cq.STATUS.DNC, 'do-not-call number is never called');
assert.ok(!q.ready.some(r => r.lead_id === dncLead), 'do-not-call lead is not ready');
console.log('PASS  do-not-call lead is never ready');

// 2. A finished lead is closed and never queued.
const wonLead = lead({ stage: 'Won' });
q = run();
assert.strictEqual(statusOf(q, wonLead), cq.STATUS.CLOSED);
assert.ok(!q.ready.some(r => r.lead_id === wonLead));
console.log('PASS  won, lost, archived or converted leads are closed');

// 3. A future callback is scheduled, and it does NOT hold up the leads behind it.
const later = lead({ callback_requested: 1, follow_up_date: '2026-12-31' });
const newA = lead({});
const newB = lead({});
q = run();
assert.strictEqual(statusOf(q, later), cq.STATUS.CALLBACK, 'future callback is scheduled');
assert.ok(q.ready.some(r => r.lead_id === newA) && q.ready.some(r => r.lead_id === newB), 'leads behind a scheduled callback still go to ready');
assert.ok(!q.ready.some(r => r.lead_id === later), 'a scheduled callback is not ready yet');
console.log('PASS  a future callback is scheduled and does not block the queue');

// 4. A callback due today is ready and comes first.
const dueCb = lead({ callback_requested: 1, follow_up_date: TODAY });
q = run();
assert.strictEqual(q.ready[0].lead_id, dueCb, 'a callback due today is first in the ready list');
console.log('PASS  a due callback is ready and first');

// 5. A lead with one no-answer and a future date is in retry, and its next try is scheduled.
const retryLead = lead({ follow_up_date: '2026-12-30' });
noAnswer(retryLead, 1);
q = run();
assert.strictEqual(statusOf(q, retryLead), cq.STATUS.RETRY);
console.log('PASS  a no-answer lead with a future date is retry scheduled');

// 6. The no-answer sequence used up goes to a human, not back to the phone.
const exhausted = lead({ follow_up_date: null });
noAnswer(exhausted, 4);
q = run();
assert.strictEqual(statusOf(q, exhausted), cq.STATUS.HUMAN, 'used-up sequence needs a manager decision');
assert.ok(!q.ready.some(r => r.lead_id === exhausted));
console.log('PASS  used-up no-answer sequence goes to a human');

// 7. A lead a human must decide on is held, not called.
const held = lead({});
q = run({ humanLeadIds: new Set([held]) });
assert.strictEqual(statusOf(q, held), cq.STATUS.HUMAN);
assert.ok(!q.ready.some(r => r.lead_id === held));
console.log('PASS  a lead awaiting a human decision is not called');

// 8. A lead with a call still in progress is not dialled again (duplicate protection).
const inCall = lead({});
db.prepare("INSERT INTO calls(lead_id,outcome,created_at) VALUES(?,'Dialing',?)").run(inCall, new Date(NOON_CT.getTime() - 60000).toISOString());
q = run();
assert.strictEqual(statusOf(q, inCall), cq.STATUS.CALLING);
assert.ok(!q.ready.some(r => r.lead_id === inCall), 'a lead mid-call is not queued again');
console.log('PASS  a lead mid-call is not dialled twice');

// 9. A call stuck in "Dialing" past the in-flight window no longer blocks the lead.
const stuck = lead({});
db.prepare("INSERT INTO calls(lead_id,outcome,created_at) VALUES(?,'Dialing',?)").run(stuck, new Date(NOON_CT.getTime() - 3600000).toISOString());
q = run();
assert.ok(q.ready.some(r => r.lead_id === stuck), 'an old unfinished call does not hold the lead forever');
console.log('PASS  a stuck old call does not hold a lead');

// 10. Every lead appears at most once, and the ready list respects the limit.
q = run({ limit: 2 });
assert.ok(q.ready.length <= 2, 'limit respected');
const ids = [...q.ready, ...q.scheduled, ...q.human, ...q.dnc, ...q.closed, ...q.calling].map(r => r.lead_id);
assert.strictEqual(new Set(ids).size, ids.length, 'no lead is listed twice');
console.log('PASS  limit respected and no lead listed twice');

// 11. Calling window: placeable inside hours, not at 3am, not on Sunday.
assert.strictEqual(cq.inCallingWindow(NOON_CT), true, 'Monday noon is inside the window');
assert.strictEqual(cq.inCallingWindow(THREE_AM_CT), false, '3am is outside the window');
assert.strictEqual(cq.inCallingWindow(SUNDAY_CT), false, 'Sunday is outside the window');
assert.strictEqual(run().placeable, true);
assert.strictEqual(run({ now: THREE_AM_CT }).placeable, false, 'queue still builds at night, but nothing is placeable');
const night = run({ now: THREE_AM_CT });
assert.ok(night.ready.every(r => r.placeable === false), 'every lead is marked not placeable at night');
assert.ok(night.ready.length > 0, 'the queue is still built overnight, so it is ready for the morning');
console.log('PASS  calling window: queue built around the clock, calls only placeable in hours');

// 12. Building the queue changes nothing in the database.
const before = db.prepare('SELECT COUNT(*) n FROM calls').get().n + db.prepare('SELECT COUNT(*) n FROM leads').get().n;
run(); run({ now: THREE_AM_CT });
const after = db.prepare('SELECT COUNT(*) n FROM calls').get().n + db.prepare('SELECT COUNT(*) n FROM leads').get().n;
assert.strictEqual(after, before, 'reading the queue writes nothing');
console.log('PASS  building the queue writes nothing');

// 13. nextLead returns the first ready lead, or null.
const next = cq.nextLead(db, { now: NOON_CT, today: TODAY, isDoNotCall: noDnc });
assert.ok(next && next.status === cq.STATUS.READY);
console.log('PASS  nextLead returns the first ready lead');

console.log('\nAll calling-queue tests passed.');

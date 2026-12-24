// Work Center gaps: a call-linked task needs a call outcome, task next actions keep their time, and owner changes keep history.
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE customer_issues(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, type TEXT NOT NULL DEFAULT 'Follow-up', category TEXT,
    title TEXT NOT NULL, description TEXT, property TEXT, priority TEXT NOT NULL DEFAULT 'Normal', status TEXT NOT NULL DEFAULT 'Open',
    assigned_to TEXT, due_date TEXT, required_action TEXT, resolution TEXT, customer_comms TEXT NOT NULL DEFAULT 'Not needed', created_by TEXT,
    created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z', resolved_at TEXT, verified_by TEXT, verified_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT NOT NULL DEFAULT 'Inbound', phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT NOT NULL DEFAULT 'Answered', purpose TEXT NOT NULL DEFAULT 'New business', summary TEXT, follow_up_date TEXT, follow_up_done INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00Z', callback_issue_id INTEGER, handling TEXT, handled_at TEXT, handled_by TEXT, assigned_to TEXT);
`);
const WE = require('../work-engine');
WE.ensureSchema(db);
const task = (title) => db.prepare("INSERT INTO customer_issues(title, status, assigned_to) VALUES(?, 'Open', 'first@example.test')").run(title).lastInsertRowid;
const status = id => db.prepare('SELECT status, resolution FROM customer_issues WHERE id=?').get(id);

// 1. A plain task still completes with a note alone.
const plain = task('Send the quote');
WE.applyIssueAction(db, plain, { action: 'complete', note: 'Sent' }, 'staff@example.test');
assert.strictEqual(status(plain).status, 'Resolved', 'a plain task completes with a note');

// 2. A task that came from a call needs an outcome; a note alone is refused and the task stays open.
const fromCall = task('Call back about the bid');
db.prepare('INSERT INTO calls(callback_issue_id, direction, outcome) VALUES(?, ?, ?)').run(fromCall, 'Outbound', 'Callback Requested');
assert.throws(() => WE.applyIssueAction(db, fromCall, { action: 'complete', note: 'Spoke' }, 'staff@example.test'), /choose what happened/, 'a call task refuses a note alone');
assert.strictEqual(status(fromCall).status, 'Open', 'the refused call task stays open');

// 3. An unknown outcome is refused too.
assert.throws(() => WE.applyIssueAction(db, fromCall, { action: 'complete', note: 'Spoke', outcome: 'Maybe' }, 'staff@example.test'), /choose what happened/, 'an unknown outcome is refused');

// 4. A structured outcome completes the call task and is saved with the note.
WE.applyIssueAction(db, fromCall, { action: 'complete', note: 'Bid accepted', outcome: 'Connected' }, 'staff@example.test');
assert.strictEqual(status(fromCall).status, 'Resolved', 'the call task completes with an outcome');
assert.match(status(fromCall).resolution, /Outcome: Connected\. Bid accepted/, 'the outcome is saved with the note');

// 5. Next action keeps the date and time; a bad time is refused.
const next = task('Walkthrough follow-up');
WE.applyIssueAction(db, next, { action: 'schedule', date: '2027-01-05', time: '14:30' }, 'staff@example.test');
const row = db.prepare('SELECT due_date, due_time FROM customer_issues WHERE id=?').get(next);
assert.deepStrictEqual(row, { due_date: '2027-01-05', due_time: '14:30' }, 'date and time are saved');
assert.throws(() => WE.applyIssueAction(db, next, { action: 'schedule', date: '2027-01-06', time: '25:99' }, 'staff@example.test'), /valid time/, 'a bad time is refused');
assert.strictEqual(db.prepare('SELECT due_date FROM customer_issues WHERE id=?').get(next).due_date, '2027-01-05', 'a refused time changes nothing');

// 6. Transfer to another owner is recorded in the task history.
WE.applyIssueAction(db, next, { action: 'assign', assigned_to: 'second@example.test' }, 'manager@example.test');
assert.strictEqual(db.prepare('SELECT assigned_to FROM customer_issues WHERE id=?').get(next).assigned_to, 'second@example.test', 'the owner changed');
const events = db.prepare("SELECT e.action FROM work_item_events e JOIN work_items w ON w.id=e.item_id WHERE w.ref_type='issue' AND w.ref_id=?").all(next).map(x => x.action);
assert.ok(events.includes('reassigned'), 'the owner change is in the history');

console.log('popup-gaps: all checks passed');

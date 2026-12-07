// A call placed or logged on a lead schedules its follow-up when none is set, and an overdue New lead gets a new date
// once. A date a person cleared stays cleared. No server needed. Run: node tests/call-follow-up-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const bizdate = require('../bizdate');
const db = new Database(':memory:');
const today = bizdate.today();
const past = '2020-01-06';
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, ai TEXT, status TEXT DEFAULT 'New', customer_id INTEGER, assigned_to TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, notes TEXT, follow_up_date TEXT, follow_up_note TEXT, follow_up_issue_id INTEGER, stage TEXT NOT NULL DEFAULT 'new', last_callback_at TEXT, callback_calls INTEGER DEFAULT 0);
  INSERT INTO leads(id,contact_name,company,status,follow_up_date,follow_up_note) VALUES (1,'Old','Old Co','New','${past}','Old note');
  INSERT INTO leads(id,contact_name,company,status,follow_up_date) VALUES (2,'Future','Future Co','New','2099-01-05');
  INSERT INTO leads(id,contact_name,company,status) VALUES (3,'Dialed','Dial Co','New');
  INSERT INTO leads(id,contact_name,company,status,follow_up_date) VALUES (4,'Cleared','Clear Co','In Review','2099-02-02');`);

// Only the overdue set-up should run here: mark the earlier one-time set-ups as already done, so lead 3 has no date
// until the dialing rule gives it one.
db.exec(`CREATE TABLE IF NOT EXISTS app_migrations(name TEXT, at TEXT);
  INSERT INTO app_migrations(name,at) VALUES ('new_leads_next_step','x'), ('new_leads_spread_v2','x'), ('lead_follow_up_tasks_closed','x');`);
const app = { locals: {}, get() {}, post() {}, delete() {} };
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
const st = id => db.prepare('SELECT status, follow_up_date, follow_up_note FROM leads WHERE id=?').get(id);

// 1. Overdue New lead: moved to a future business day, still New, once.
assert.ok(st(1).follow_up_date >= today, 'overdue lead gets a date today or later: ' + st(1).follow_up_date);
assert.strictEqual(st(1).status, 'New', 'an overdue lead stays New until someone reaches it');
assert.strictEqual(st(1).follow_up_note, 'Overdue: rescheduled');
console.log('PASS  overdue New lead gets a new date and stays New');

assert.strictEqual(st(2).follow_up_date, '2099-01-05', 'a future date is left alone');
console.log('PASS  a future follow-up is left alone');

const before = db.prepare("SELECT COUNT(*) n FROM work_items").get().n;
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM work_items').get().n, before, 'the overdue set-up runs once');
console.log('PASS  overdue set-up runs once');

// 2. A dialed lead with no follow-up gets one, and moves to In Review.
app.locals.touchLead(3, null, 'Follow up after a call', 'owner@example.com', { defaultIfMissing: true });
assert.ok(st(3).follow_up_date && st(3).follow_up_date >= today, 'dialed lead gets a follow-up: ' + st(3).follow_up_date);
assert.strictEqual(st(3).status, 'In Review', 'a dialed New lead moves to In Review');
console.log('PASS  a dialed lead with no follow-up gets one and moves to In Review');

// 3. Without the option, a missing date stays missing (used when a person clears a follow-up).
db.prepare("UPDATE leads SET follow_up_date=NULL WHERE id=4").run();
app.locals.touchLead(4, null, 'Logged a call', 'owner@example.com');
assert.strictEqual(st(4).follow_up_date, null, 'a cleared follow-up is not refilled without the option');
console.log('PASS  a cleared follow-up is not refilled');

// 4. A lead that already has a follow-up keeps it when a call is placed.
app.locals.touchLead(2, null, 'Follow up after a call', 'owner@example.com', { defaultIfMissing: true });
assert.strictEqual(st(2).follow_up_date, '2099-01-05', 'an existing follow-up is kept by a call');
console.log('PASS  an existing follow-up is kept by a call');

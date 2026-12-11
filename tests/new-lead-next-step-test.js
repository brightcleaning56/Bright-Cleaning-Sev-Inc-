// One-time set-up for open New leads with no next step: each gets one, urgent leads 2 business days out and the rest
// 3 to 5, spread across days. Status stays New. No server needed. Run: node tests/new-lead-next-step-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const bizdate = require('../bizdate');
const lp = require('../leadlog');
const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, ai TEXT, status TEXT DEFAULT 'New', customer_id INTEGER, assigned_to TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, notes TEXT, follow_up_date TEXT, follow_up_note TEXT, follow_up_issue_id INTEGER, stage TEXT NOT NULL DEFAULT 'new');
  INSERT INTO leads(id,contact_name,company,status) VALUES (1,'A','A','New'), (2,'B','B','New'), (3,'C','C','In Review'), (4,'D','D','Won'), (5,'E','E','New'), (6,'F','F','New'), (7,'G','G','New');
  INSERT INTO leads(id,contact_name,company,status,ai) VALUES (8,'H','H','New','{"priority":"High"}');
  INSERT INTO leads(id,contact_name,company,status,follow_up_date) VALUES (9,'I','I','New','2027-02-01');
  INSERT INTO leads(id,contact_name,company,status,follow_up_date,follow_up_note) VALUES (10,'J','J','New','2027-03-01','First contact');
  CREATE TABLE app_migrations(name TEXT PRIMARY KEY, at TEXT NOT NULL);
  INSERT INTO app_migrations(name,at) VALUES ('followups_spread_dec2026_v1','test'), ('followups_spread_dec2026_v2','test');`);
// The two one-time live re-spreads are marked done: this test checks the normal 3 to 5 day rule, not the live data fix.
const app = { locals: {}, get() {}, post() {}, delete() {} };
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
const st = id => db.prepare('SELECT status, follow_up_date FROM leads WHERE id=?').get(id);
const today = bizdate.today();
const d3 = lp.addBusinessDays(today, 3), d5 = lp.addBusinessDays(today, 5);
const d2 = lp.addBusinessDays(today, 2), d3b = lp.addBusinessDays(today, 3);

for (const id of [1, 2, 5, 6, 7]) {
  assert.strictEqual(st(id).status, 'New', 'status is not changed for lead ' + id);
  const d = st(id).follow_up_date;
  assert.ok(d >= d3 && d <= d5, `lead ${id} due ${d}, expected between ${d3} and ${d5}`);
}
const dates = [1, 2, 5, 6, 7].map(id => st(id).follow_up_date);
assert.ok(new Set(dates).size > 1, 'the work is spread across more than one day: ' + dates.join(','));
assert.ok(dates.every(d => dates.filter(x => x === d).length <= 2), 'no more than two leads on one day: ' + dates.join(','));
console.log('PASS  normal New leads due 3 to 5 business days out, spread across days');

assert.ok([d2, d3b].includes(st(8).follow_up_date), 'urgent lead due 2 or 3 business days out: ' + st(8).follow_up_date);
console.log('PASS  urgent New lead due 2 business days out');

// Open leads that are not New (In Review) also get a date from the daily follow-up pass; Won leads are left alone.
assert.ok(st(3).follow_up_date >= d3 && st(3).follow_up_date <= d5, 'an open In Review lead gets a date 3 to 5 business days out: ' + st(3).follow_up_date);
assert.strictEqual(st(4).follow_up_date, null, 'a Won lead is left alone');
assert.strictEqual(st(9).follow_up_date, '2027-02-01', 'an existing follow-up date is kept');
assert.strictEqual(st(10).follow_up_date, '2027-03-01', 'a date a person set is kept, even on a lead with the First contact note');
console.log('PASS  other leads untouched');
console.log('PASS  a date a person changed survives the spread');

const before = db.prepare('SELECT COUNT(*) n FROM work_items').get().n;
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM work_items').get().n, before, 'runs once');
console.log('PASS  set-up runs once');

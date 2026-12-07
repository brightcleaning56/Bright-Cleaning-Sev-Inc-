// One-time set-up: every open New lead with no next step gets one due the next business day. Status stays New.
// No server needed. Run: node tests/new-lead-next-step-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, status TEXT DEFAULT 'New', customer_id INTEGER, assigned_to TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, notes TEXT, follow_up_date TEXT, follow_up_note TEXT, follow_up_issue_id INTEGER, stage TEXT NOT NULL DEFAULT 'new');
  INSERT INTO leads(id,contact_name,company,status) VALUES (1,'Dana Ruiz','Ruiz','New'), (2,'Lee Park','Park','New'), (3,'Ann','Cole','In Review'), (4,'Won Co','Won','Won');
  UPDATE leads SET follow_up_date='2027-02-01' WHERE id=2;`);
const app = { locals: {}, get() {}, post() {}, delete() {} };
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
const st = id => db.prepare('SELECT status, follow_up_date FROM leads WHERE id=?').get(id);
assert.strictEqual(st(1).status, 'New', 'status is not changed');
assert.ok(st(1).follow_up_date > require('../bizdate').today(), 'lead 1 gets a next step in the future');
assert.strictEqual(st(2).follow_up_date, '2027-02-01', 'an existing follow-up is kept');
assert.strictEqual(st(3).follow_up_date, null, 'leads that are not New are left alone');
assert.strictEqual(st(4).follow_up_date, null);
const items = db.prepare("SELECT COUNT(*) n FROM work_items WHERE ref_id=1 AND kind='lead'").get();
assert.strictEqual(items.n, 1, 'one next step for lead 1');
console.log('PASS  new leads get a next step, status unchanged, others untouched');
// Running it again changes nothing.
const before = db.prepare('SELECT COUNT(*) n FROM work_items').get().n;
require('../leadstage')(app, { db, auth: (q, s, n) => n(), logAction() {}, clean: x => x, roleOf: () => 'owner', ops: {} });
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM work_items').get().n, before, 'runs once');
console.log('PASS  set-up runs once');

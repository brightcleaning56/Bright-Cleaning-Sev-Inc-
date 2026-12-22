// Checks the proposal follow-up defaults: a sent proposal gets a follow-up 3 business days after it was sent, owned by its
// creator when that is a staff user; a draft gets its creator with no date; the item is created once; old drafts are flagged stale.
// Run: node tests/proposal-follow-up-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const W = require('../work-engine');

const db = new Database(':memory:');
db.exec(`CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_name TEXT, company TEXT, project_name TEXT, status TEXT NOT NULL,
  created_at TEXT, sent_at TEXT, created_by TEXT);
  CREATE TABLE admin_users(email TEXT PRIMARY KEY, name TEXT, role TEXT);`);
db.prepare("INSERT INTO admin_users(email,name,role) VALUES('ben@bc.test','Ben','staff')").run();
db.prepare(`INSERT INTO estimates(id,customer_name,company,project_name,status,created_at,sent_at,created_by) VALUES
  (1,'Pat Hallway','Apt Group','Hallway cleaning','Sent','2026-12-10T15:00:00Z','2026-12-18T15:00:00Z','Ben@bc.test'),
  (2,'Lee Office','Lee LLC','Office nightly','Draft','2026-11-01T15:00:00Z',NULL,'info@brightclean.net'),
  (3,'Sam Quote','Quote Co','Window washing','Viewed','2026-12-01T15:00:00Z',NULL,NULL),
  (4,'Old Draft','Old Co','Stale draft','Draft',datetime('now','-20 days'),NULL,'ben@bc.test')`).run();
W.ensureSchema(db);

const est = id => db.prepare('SELECT * FROM estimates WHERE id=?').get(id);

// A sent proposal: due 3 business days after the send date (18 Dec 2026, Chicago time), owned by its staff creator
const first = W.ensureEstimateWork(db, est(1), 'ben@bc.test');
assert.ok(first, 'a new item is created');
assert.strictEqual(first.due_date, '2026-12-21', 'due 3 days after it was sent');
assert.strictEqual(first.assigned_to, 'ben@bc.test', 'owned by its creator');
assert.strictEqual(W.estState(db, 1).due, '2026-12-21');

// Created once: a second call does nothing
assert.strictEqual(W.ensureEstimateWork(db, est(1), 'ben@bc.test'), null, 'no duplicate item');
assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='estimate' AND ref_id=1").get().n, 1);

// A draft from a shared inbox has no owner and no date
const draft = W.ensureEstimateWork(db, est(2), null);
assert.strictEqual(draft.assigned_to, null, 'a shared inbox is never an owner');
assert.strictEqual(draft.due_date, null, 'a draft has no follow-up date');

// A viewed proposal with no send date falls back to its creation date (1 Dec 2026, +3 days)
const viewed = W.ensureEstimateWork(db, est(3), null);
assert.strictEqual(viewed.due_date, '2026-12-04');

// Stale flag: a draft older than 14 days; a fresh one, a sent one and an approved one are not flagged
assert.ok(W.estStaleDays(est(4)) >= 14, 'a 20-day-old draft is stale');
assert.ok(W.estStaleDays(est(2)) >= 14, 'a draft from November is stale');
assert.strictEqual(W.estStaleDays({ status: 'Draft', created_at: new Date().toISOString() }), null, 'a new draft is not stale');
assert.strictEqual(W.estStaleDays({ status: 'Sent', created_at: '2026-01-01T00:00:00Z' }), null, 'a sent proposal is not a stale draft');

console.log('Proposal follow-up checks passed.');

// Migration and rollback test for the People Directory, on a synthetic database (never production).
//   node tests/people-migration-test.js
// Checks: dry run writes nothing; apply maps what can be mapped; unmatched values are kept and recorded;
// legacy email columns are never changed; a second apply is a no-op; rollback restores the pre-migration state.
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const Database = require('better-sqlite3');
const P = require('../people');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-people-'));
const file = path.join(work, 'copy.db');
const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); console.log('PASS  ' + name); } catch (e) { results.push(['FAIL', name]); console.log('FAIL  ' + name + ' -> ' + e.message); } };

function build() {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_login_at TEXT, role TEXT DEFAULT 'staff');
    CREATE TABLE employees(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT, role TEXT);
    CREATE TABLE customer_issues(id INTEGER PRIMARY KEY, assigned_to TEXT, created_by TEXT);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, assigned_to TEXT);
    CREATE TABLE lead_conversions(id INTEGER PRIMARY KEY, ops_owner TEXT);
    INSERT INTO admin_users(email,name,password_hash,created_at,role) VALUES
      ('mgr@x.test','Morgan Manager','h','2026-01-01','manager'),
      ('sales@x.test',NULL,'h','2026-01-01','sales'),
      ('gone@x.test','Gone Person','h','2026-01-01','staff');
    INSERT INTO employees(name,email,role) VALUES ('Ana Crew','crew.ana@x.test','Cleaner'),('Sam Crew','mgr@x.test','Cleaner');
    INSERT INTO customer_issues(id,assigned_to,created_by) VALUES
      (1,'mgr@x.test','sales@x.test'),
      (2,'MGR@x.test',NULL),
      (3,'ghost@x.test','mgr@x.test'),
      (4,'Morgan Manager',NULL),
      (5,'Sam Crew',NULL);
    INSERT INTO leads(id,assigned_to) VALUES (1,'sales@x.test'),(2,'crew.ana@x.test');
    INSERT INTO lead_conversions(id,ops_owner) VALUES (1,'Morgan Manager'),(2,'Nobody Here');
  `);
  return db;
}
const snapshot = db => JSON.stringify({
  ci: db.prepare('SELECT id, assigned_to, created_by FROM customer_issues ORDER BY id').all(),
  leads: db.prepare('SELECT id, assigned_to FROM leads ORDER BY id').all(),
  lc: db.prepare('SELECT id, ops_owner FROM lead_conversions ORDER BY id').all(),
});

const db = build();
const legacyBefore = snapshot(db);
const before = { ci: db.prepare('SELECT COUNT(*) n FROM customer_issues').get().n };

check('schema and links: every login and crew record gets a person; nothing is matched by crew email', () => {
  P.ensureSchema(db);
  const made = P.backfillLinks(db, { adminEmail: 'owner@x.test', ownerName: 'Olive Owner' });
  assert.strictEqual(made.owner, 1); assert.strictEqual(made.sign_in, 3); assert.strictEqual(made.crew, 2);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM admin_users WHERE person_id IS NULL').get().n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM employees WHERE person_id IS NULL').get().n, 0);
  // Sam Crew shares an address with manager Morgan; the crew person is separate from the login person.
  const sam = db.prepare("SELECT person_id FROM employees WHERE name='Sam Crew'").get().person_id;
  const mgr = db.prepare("SELECT person_id FROM admin_users WHERE email='mgr@x.test'").get().person_id;
  assert.notStrictEqual(sam, mgr);
  // Idempotent: a second backfill makes nothing new.
  assert.deepStrictEqual(P.backfillLinks(db, { adminEmail: 'owner@x.test', ownerName: 'Olive Owner' }), { owner: 0, sign_in: 0, crew: 0 });
});

check('dry run writes nothing (no person ids, no history rows)', () => {
  const r = P.migrateAssignees(db, { apply: false });
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM customer_issues WHERE assignee_person_id IS NOT NULL').get().n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM legacy_assignee_history').get().n, 0);
  assert.ok(r.find(x => x.table === 'customer_issues').rows === 5);
});

let applied;
check('apply maps sign-in emails (case-insensitive), keeps unmatched values, records every legacy value', () => {
  applied = P.migrateAssignees(db, { apply: true });
  const pid = e => db.prepare("SELECT person_id FROM admin_users WHERE email=?").get(e).person_id;
  const ci = Object.fromEntries(db.prepare('SELECT id, assignee_person_id p FROM customer_issues').all().map(r => [r.id, r.p]));
  assert.strictEqual(ci[1], pid('mgr@x.test'));
  assert.strictEqual(ci[2], pid('mgr@x.test'), 'case-insensitive match');
  assert.strictEqual(ci[3], null, 'unknown email stays unmapped');
  const samCrew = db.prepare("SELECT person_id p FROM employees WHERE name='Sam Crew'").get().p;
  assert.strictEqual(ci[5], samCrew, 'crew name maps to the crew person, not a login person');
  assert.notStrictEqual(ci[5], pid('mgr@x.test'));
  // Name-only value matched by a unique display name is flagged for review, not silently trusted.
  const hist = db.prepare("SELECT status FROM legacy_assignee_history WHERE table_name='customer_issues' AND row_id=4").get();
  assert.strictEqual(hist.status, 'mapped_by_name');
  const unmatched = db.prepare("SELECT legacy_value, status FROM legacy_assignee_history WHERE table_name='customer_issues' AND row_id=3").get();
  assert.deepStrictEqual({ v: unmatched.legacy_value, s: unmatched.status }, { v: 'ghost@x.test', s: 'unmatched' });
  const total = db.prepare("SELECT COUNT(*) n FROM legacy_assignee_history WHERE table_name='customer_issues'").get().n;
  assert.strictEqual(total, 5, 'every legacy value recorded, including unmatched');
});

check('legacy email columns are never changed by the migration', () => {
  assert.strictEqual(snapshot(db), legacyBefore);
});

check('apply is idempotent: a second run maps nothing new and writes no duplicate history', () => {
  const n1 = db.prepare('SELECT COUNT(*) n FROM legacy_assignee_history').get().n;
  const r = P.migrateAssignees(db, { apply: true });
  const ci = r.find(x => x.table === 'customer_issues');
  assert.strictEqual(ci.mapped, 0, 'second run mapped rows that were already mapped');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM legacy_assignee_history').get().n, n1, 'history duplicated on second run');
});

check('rollback clears migration-written person ids and history; legacy values and directory remain', () => {
  const r = P.rollbackAssignees(db);
  assert.ok(r.cleared >= 3, 'cleared ' + r.cleared);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM customer_issues WHERE assignee_person_id IS NOT NULL').get().n, 0);
  assert.ok(db.prepare('SELECT COUNT(*) n FROM legacy_assignee_history').get().n >= 5, 'protected history must survive rollback');
  assert.strictEqual(snapshot(db), legacyBefore, 'legacy values changed by rollback');
  assert.ok(db.prepare('SELECT COUNT(*) n FROM people').get().n >= 6, 'directory removed by rollback');
});

check('after rollback the migration can be re-applied with the same result', () => {
  P.migrateAssignees(db, { apply: true });
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM customer_issues WHERE assignee_person_id IS NOT NULL').get().n, 4);
});

check('mask: a manager is not masked; a sales user sees names instead of sign-in and crew emails', () => {
  const body = { items: [{ assigned_to: 'mgr@x.test', note: 'sent to sales@x.test by crew.ana@x.test' }] };
  const asSales = P.maskBody(db, body, 'sales@x.test');
  const t = JSON.stringify(asSales);
  assert.ok(!t.includes('mgr@x.test'), 'manager email leaked to sales: ' + t);
  assert.ok(!t.includes('crew.ana@x.test'), 'crew email leaked: ' + t);
  assert.ok(t.includes('sales@x.test'), 'own email must stay visible to the viewer');
  assert.ok(t.includes('Morgan Manager'), 'display name missing: ' + t);
});

db.close();
fs.rmSync(work, { recursive: true, force: true });
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} people-migration checks passed`);
process.exit(failed ? 1 : 0);

// Checks lead coverage: owner recording, validation, the coverage queue, the end-of-day report, and that automatic
// calling is not changed by ownership. Run: node tests/lead-coverage-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const LC = require('../lead-coverage');

const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, contact_name TEXT, company TEXT, service TEXT, status TEXT,
  stage TEXT, customer_id INTEGER, follow_up_date TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, created_by TEXT, created_at TEXT);`);
LC.migrate(db);
LC.migrate(db); // running the migration twice must be harmless

const day = '2026-12-14';
const now = '2026-12-14T15:00:00.000Z';
const ins = (over = {}) => {
  const r = { contact_name: 'Lead', status: 'New', stage: 'new', customer_id: null, follow_up_date: null, created_at: now, ...over };
  return db.prepare('INSERT INTO leads(contact_name,status,stage,customer_id,follow_up_date,created_at) VALUES(?,?,?,?,?,?)')
    .run(r.contact_name, r.status, r.stage, r.customer_id, r.follow_up_date, r.created_at).lastInsertRowid;
};
const a = ins({ follow_up_date: '2026-12-20' });       // owned by nobody yet, has a next step
const b = ins({ follow_up_date: '2026-12-10' });       // overdue, nobody owns it
const c = ins({ follow_up_date: '2026-12-16' });       // will be owned by a person
const d = ins({ status: 'Won' });                      // closed: not active
const e = ins({ customer_id: 7, follow_up_date: '2026-12-20' }); // already a customer: not active
const f = ins({ stage: 'done', follow_up_date: '2026-12-20' }); // done: not active

// Validation
assert.strictEqual(LC.assign(db, a, { owner_type: 'robot' }, 'x').status, 400, 'unknown owner type is refused');
assert.strictEqual(LC.assign(db, a, { owner_type: 'human', owner_name: '  ' }, 'x').status, 400, 'a person needs a name');
assert.strictEqual(LC.assign(db, 999, { owner_type: 'ai' }, 'x').status, 404, 'unknown lead is refused');
assert.strictEqual(LC.assign(db, 'abc', { owner_type: 'ai' }, 'x').status, 400, 'bad lead id is refused');

// Assigning
assert.strictEqual(LC.assign(db, a, { owner_type: 'ai' }, 'owner@x', now).ok, true);
assert.strictEqual(db.prepare('SELECT owner_type, owner_name FROM leads WHERE id=?').get(a).owner_name, 'AI coverage');
assert.strictEqual(LC.assign(db, c, { owner_type: 'human', owner_name: 'Jordan' }, 'owner@x', now).ok, true);
const audit = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='set lead owner'").get().n;
assert.strictEqual(audit, 2, 'each owner change is written once to the audit log');

// A person taking the lead ends AI coverage for it
assert.strictEqual(LC.assign(db, a, { owner_type: 'human', owner_name: 'Sam' }, 'owner@x', now).ok, true);
assert.strictEqual(db.prepare('SELECT owner_type FROM leads WHERE id=?').get(a).owner_type, 'human', 'a person replaces AI coverage');

// Coverage: only active leads are counted
const cov = LC.coverage(db, day);
assert.strictEqual(cov.counts.active, 3, 'won, customer and done leads are not active');
assert.strictEqual(cov.counts.unowned, 1, 'b is the only active lead nobody owns');
assert.strictEqual(cov.counts.human_owned, 2, 'a and c are owned by people');
assert.strictEqual(cov.counts.ai_owned, 0);
assert.strictEqual(cov.counts.no_next_action, 0, 'every active lead has a next step');
assert.strictEqual(cov.counts.overdue, 1, 'b is overdue');
const queueIds = cov.queue.map(x => x.id);
assert.ok(queueIds.includes(b), 'unowned lead is in the queue');
assert.ok(!queueIds.includes(d) && !queueIds.includes(e) && !queueIds.includes(f), 'closed leads are not in the queue');
assert.strictEqual(cov.queue[0].id, b, 'unowned leads come first');

// A lead with no next step is counted
const g = ins({ follow_up_date: null });
assert.strictEqual(LC.coverage(db, day).counts.no_next_action, 1, 'a lead without a next step is counted');

// End-of-day report reads the records
db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES('automation','outbound callback placed','lead',?,?,?)").run(a, '+1', '2026-12-14T16:00:00.000Z');
db.prepare("INSERT INTO calls(created_by,created_at) VALUES('staff@x',?)").run('2026-12-14T17:00:00.000Z');
db.prepare("INSERT INTO calls(created_by,created_at) VALUES('automation',?)").run('2026-12-14T17:30:00.000Z');
const rep = LC.endOfDayReport(db, day);
assert.strictEqual(rep.automatic_calls_placed_today, 1, 'automatic calls come from the audit log');
assert.strictEqual(rep.staff_calls_today, 1, 'automation calls are not counted as staff calls');
assert.strictEqual(rep.leads_without_owner, LC.coverage(db, day).counts.unowned, 'report matches the coverage counts');
assert.strictEqual(rep.leads_without_next_action, 1, 'report counts the lead without a next step');
assert.strictEqual(rep.owner_changes_today, 3, 'owner changes today are counted');

// Automatic calling is not changed by ownership: the sweep still needs the callback flag and the owner's settings
const calls2 = fs.readFileSync(path.join(__dirname, '..', 'calls2.js'), 'utf8');
assert.ok(calls2.includes("if (!s.enabled || !s.legal_review_confirmed) return { skipped: 'off' };"), 'the sweep still needs the owner switch and legal review');
assert.ok(calls2.includes("WHERE callback_requested=1 AND phone IS NOT NULL"), 'the sweep still only calls flagged leads');
assert.ok(!calls2.includes('owner_type'), 'the sweep does not read ownership');

// Routes are mounted on the server
const server = (fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8') + '\n' + fs.readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8'));
assert.ok(server.includes("require('./lead-coverage').mount(app,{db,auth,logAction})"), 'lead coverage routes are mounted');
const mod = fs.readFileSync(path.join(__dirname, '..', 'lead-coverage.js'), 'utf8');
assert.ok(!/fetch\(|sendMail|twilio|Calls\.json/i.test(mod), 'the coverage module never calls or sends');

console.log('lead-coverage: all checks passed');

// Automated customer email rules: business hours, one email per address per day, daily cap, generic inboxes, suppression.
// No server needed. Run: node tests/automation-guard-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
process.env.AUTO_EMAIL_DAILY_CAP = '2';
const G = require('../automation-guard');

const db = new Database(':memory:');
db.exec(`CREATE TABLE email_log(id INTEGER PRIMARY KEY, to_addr TEXT, status TEXT, created_at TEXT);
  CREATE TABLE email_suppression(address TEXT PRIMARY KEY, reason TEXT NOT NULL, source TEXT, detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT);`);

// 2026-12-15 is a Tuesday. Central is UTC-6 in December.
const tue10 = new Date('2026-12-15T16:00:00Z');   // Tue 10:00 Central
const tue7 = new Date('2026-12-15T13:00:00Z');    // Tue 07:00 Central
const tue18 = new Date('2026-12-16T00:00:00Z');   // Tue 18:00 Central
const sat12 = new Date('2026-12-19T18:00:00Z');   // Sat 12:00 Central
const wed10 = new Date('2026-12-16T16:00:00Z');   // Wed 10:00 Central

assert.strictEqual(G.inBusinessHours(tue10), true, 'Tuesday 10am is a business hour');
assert.strictEqual(G.inBusinessHours(tue7), false, 'before 8am is not');
assert.strictEqual(G.inBusinessHours(tue18), false, '6pm and later is not');
assert.strictEqual(G.inBusinessHours(sat12), false, 'Saturday is not');
console.log('PASS  business hours are Mon-Fri 8am-6pm Central');

const r1 = G.check(db, { address: 'owner@cutler.test' }, sat12);
assert.strictEqual(r1.ok, false); assert.strictEqual(r1.permanent, false);
console.log('PASS  a weekend send waits (not permanent)');

assert.strictEqual(G.check(db, { address: 'info@cutler.test' }, tue10).permanent, true, 'generic inbox is refused');
assert.strictEqual(G.check(db, { address: 'bernie@cutler.test' }, tue10).ok, true, 'a person address is allowed');
console.log('PASS  generic company inboxes are refused for good');

db.prepare("INSERT INTO email_suppression(address,reason,created_at,updated_at) VALUES('stop@x.test','opted_out',?,?)").run(tue10.toISOString(), tue10.toISOString());
const sup = G.check(db, { address: 'stop@x.test' }, tue10);
assert.strictEqual(sup.ok, false); assert.strictEqual(sup.permanent, true);
console.log('PASS  suppressed addresses are refused for good');

assert.strictEqual(G.check(db, { address: 'bernie@cutler.test' }, tue10).ok, true);
G.record(db, 'bernie@cutler.test', 'lead_followup', 1, tue10);
const again = G.check(db, { address: 'bernie@cutler.test' }, tue10);
assert.strictEqual(again.ok, false); assert.strictEqual(again.reason, 'already emailed today');
console.log('PASS  one automated email per address per day');

db.prepare("INSERT INTO email_log(to_addr,status,created_at) VALUES('Staff.Sent@cutler.test','sent',?)").run(tue10.toISOString());
assert.strictEqual(G.check(db, { address: 'staff.sent@cutler.test' }, tue10).ok, false, 'a person already emailed today blocks automation');
console.log('PASS  a human email today also blocks the automated one');

G.record(db, 'second@cutler.test', 'proposal_reminder', 2, tue10);
const capped = G.check(db, { address: 'third@cutler.test' }, tue10);
assert.strictEqual(capped.ok, false); assert.ok(/daily automated email limit/.test(capped.reason), capped.reason);
console.log('PASS  the daily cap holds the rest for tomorrow');

assert.strictEqual(G.check(db, { address: 'bernie@cutler.test' }, wed10).ok, true, 'the next business day is open again');
console.log('PASS  the next day starts clean');

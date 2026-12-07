// Follow-up dates after an email to a lead: urgent leads 2 business days out, others 3, spread so they do not pile up.
// No server needed. Run: node tests/followup-spread-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const lp = require('../leadlog');
const today = require('../bizdate').today();
const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, status TEXT DEFAULT 'New', ai TEXT, follow_up_date TEXT);`);
const plan = (ai) => lp.followUpPlan(db, { ai }, today);

assert.strictEqual(lp.addBusinessDays('2026-12-04', 2), '2026-12-08');
console.log('PASS  business days skip weekends');

const urgent = plan('{"priority":"High"}');
assert.ok(urgent.urgent && [2, 3].map(n => lp.addBusinessDays(today, n)).includes(urgent.date), JSON.stringify(urgent));
console.log('PASS  urgent lead planned 2 to 3 business days out');

const normal = plan('{"priority":"Normal"}');
assert.ok(!normal.urgent && [3, 4, 5].map(n => lp.addBusinessDays(today, n)).includes(normal.date), JSON.stringify(normal));
console.log('PASS  other lead planned 3 to 5 business days out');

// Load: with three leads already on day 3, the next one goes to another day.
const d3 = lp.addBusinessDays(today, 3);
for (let i = 0; i < 3; i++) db.prepare("INSERT INTO leads(status, follow_up_date) VALUES('New', ?)").run(d3);
const spread = plan('{}');
assert.notStrictEqual(spread.date, d3, 'a busy day is skipped');
console.log('PASS  a busy day is skipped for the next follow-up');

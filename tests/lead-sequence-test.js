// Checks the lead no-answer sequence: 2, 3, 5 business days after attempts 1-3, then exhausted; a real conversation resets it;
// weekends are skipped; another lead is not affected; and the lead complete action uses it.
// Run: node tests/lead-sequence-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const LL = require('../leadlog');
const SEQ = require('../lead-sequence');

const db = new Database(':memory:');
// leadlog creates lead_activity itself on first use (init). record() also moves a New lead, so a leads table is needed.
db.exec("CREATE TABLE leads(id INTEGER PRIMARY KEY, status TEXT)");
db.exec("INSERT INTO leads(id,status) VALUES(1,'New'),(2,'New')");
LL.record(db, 1, 'note', 'setup', 'test');

// Friday 2026-12-11: two business days out is Tuesday 2026-12-15.
assert.strictEqual(LL.addBusinessDays('2026-12-11', 2), '2026-12-15', 'weekends are skipped');

const today = '2026-12-14'; // a Monday
// Attempt 1 → +2 business days (Wed 16), attempt 2 → +3 (Thu 17), attempt 3 → +5 (Mon 21), attempt 4 → exhausted.
const expected = ['2026-12-16', '2026-12-17', '2026-12-21'];
for (let i = 0; i < expected.length; i++) {
  const plan = SEQ.planNoAnswer(db, 1, today);
  assert.strictEqual(plan.attempt, i + 1, 'attempt number ' + (i + 1));
  assert.strictEqual(plan.exhausted, false);
  assert.strictEqual(plan.date, expected[i], 'attempt ' + (i + 1) + ' date');
  LL.record(db, 1, 'no_answer', 'No answer ' + (i + 1), 'test');
}
const fourth = SEQ.planNoAnswer(db, 1, today);
assert.strictEqual(fourth.attempt, 4);
assert.strictEqual(fourth.exhausted, true, 'the fourth no-answer uses up the sequence');
assert.strictEqual(fourth.date, null, 'no new date once exhausted');
assert.strictEqual(SEQ.MAX_ATTEMPTS, 4);

// A real conversation resets the count.
LL.record(db, 1, 'conversation', 'Spoke with the customer', 'test');
const afterTalk = SEQ.planNoAnswer(db, 1, today);
assert.strictEqual(afterTalk.attempt, 1, 'a conversation resets the attempts');
assert.strictEqual(afterTalk.date, expected[0]);

// Another lead starts at attempt 1.
assert.strictEqual(SEQ.planNoAnswer(db, 2, today).attempt, 1, 'other leads are counted separately');

// The lead complete action in leadstage.js uses this sequence and records the outcome.
const src = fs.readFileSync(path.join(__dirname, '..', 'leadstage.js'), 'utf8');
assert.ok(src.includes("'no_answer'"), 'leadstage reads the no_answer outcome');
assert.ok(src.includes("require('./lead-sequence')"), 'leadstage uses lead-sequence');
assert.ok(src.includes("'sequence_exhausted'"), 'leadstage records sequence_exhausted');
assert.ok(/OUTREACH = \[[^\]]*'no_answer'/.test(fs.readFileSync(path.join(__dirname, '..', 'leadlog.js'), 'utf8')), 'no_answer counts as outreach');

// The work queue shows a "No answer" button on a lead's next step and sends it as a no_answer completion.
const adm = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(adm.includes("btn('no_answer', 'No answer'"), 'the lead next step has a No answer button');
assert.ok(adm.includes("act === 'no_answer'") && adm.includes("outcome: 'no_answer'"), 'the No answer button sends outcome no_answer');

console.log('lead-sequence: all checks passed');

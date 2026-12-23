// Checks the lead work rules from the Work Center spec: Complete records an outcome and a note, a non-Connected outcome
// needs a next date, Waiting needs a reason and a date, and notes on a lead reach the lead's own timeline.
// Run: node tests/lead-complete-outcome-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ls = fs.readFileSync(path.join(__dirname, '..', 'leadstage.js'), 'utf8');
const wq = fs.readFileSync(path.join(__dirname, '..', 'workqueue.js'), 'utf8');
const adm = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');

assert.ok(ls.includes("const { CALL_OUTCOMES } = require('./call-outcomes');"), 'the lead route uses the seven call outcomes');
assert.ok(ls.includes("'To complete this next step, add a completion note.'"), 'Complete still needs a note');
assert.ok(ls.includes("'Choose what happened: '"), 'Complete refuses a missing or unknown outcome');
assert.ok(ls.includes("!['Connected', 'No Answer', 'Not Interested'].includes(outcome) && !/^\\d{4}-\\d{2}-\\d{2}$/.test(date)"), 'a non-Connected, non-No Answer outcome needs a next date');
assert.ok(ls.includes("'next_step_done'"), 'every completion is written to the lead timeline');
assert.ok(ls.includes("'Say what the lead is waiting on (what, or who).'"), 'Waiting needs a reason');
assert.ok(wq.includes("if (dept === 'leads') require('./leadlog').record(db, Number(id), 'note'"), 'a note on a lead reaches the lead timeline');
assert.ok(adm.includes("{ name: 'outcome', label: 'What happened', type: 'select', options: OUTCOMES, wide: true }"), 'the lead Complete form asks what happened');
assert.ok(adm.includes("{ name: 'date', label: 'Review on (required)', type: 'date' }"), 'the lead Waiting form asks for a review date');

assert.ok(ls.includes("if (outcome === 'Not Interested') db.prepare(\"UPDATE leads SET status='Lost', stage='done'"), 'Not Interested closes the lead as lost');

console.log('lead-complete-outcome: all checks passed');

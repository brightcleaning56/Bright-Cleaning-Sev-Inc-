// Review rule: every active lead needs a next step. Checks the rule in the work queue:
// a qualified lead with no follow-up or open step is flagged; a lead with a due follow-up, an open engine step,
// a first contact still due, or a won/closed lead is not. Run: node tests/lead-next-step-rule-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { leadNeedsNextStep } = require('../workqueue');

const cases = [
  // [label, row, bucket, hasStep, expected]
  ['qualified lead, no step', { stage: 'new', status: 'Proposal Sent', follow_up_date: null }, 'qualified', false, true],
  ['qualified lead, follow-up date set', { stage: 'followup', status: 'Proposal Sent', follow_up_date: '2027-01-05' }, 'qualified', true, false],
  ['qualified lead, open engine step', { stage: 'new', status: 'Site Walkthrough', follow_up_date: null }, 'qualified', true, false],
  ['waiting lead with no check-back', { stage: 'waiting', status: 'Proposal Sent', follow_up_date: null }, 'waiting', false, true],
  ['waiting lead with check-back', { stage: 'waiting', status: 'Proposal Sent', follow_up_date: '2027-01-05' }, 'waiting', true, false],
  ['new lead awaiting first contact', { stage: 'new', status: 'New', follow_up_date: null }, 'contact_today', false, false],
  ['new lead, first contact overdue', { stage: 'new', status: 'New', follow_up_date: null }, 'overdue', false, false],
  ['worked lead with no date (old rule)', { stage: 'worked', status: 'In Review', follow_up_date: null }, 'followup', false, true],
  ['won (converted) lead', { stage: 'converted', status: 'Won', follow_up_date: null }, 'converted', false, false],
  ['closed lead', { stage: 'done', status: 'Lost', follow_up_date: null }, 'closed', false, false],
];

for (const [label, row, bucket, hasStep, expected] of cases) {
  assert.strictEqual(leadNeedsNextStep(row, bucket, hasStep), expected, 'rule wrong for: ' + label);
}

// The queue uses the rule for every lead row, with the engine step and the follow-up date both counted.
const src = fs.readFileSync(path.join(__dirname, '..', 'workqueue.js'), 'utf8');
assert.ok(/needs_next_action:\s*leadNeedsNextStep\(r,\s*bucket,\s*!!st\s*\|\|\s*validDate\(r\.follow_up_date\)\)/.test(src),
  'the leads row does not use the next-step rule with the engine step and follow-up date');
assert.ok(/assistant[\s\S]*untouched = c\.leads\.list\.filter\(x => x\.needs_next_action/.test(src),
  'the assistant does not count leads that need a next step');

console.log('lead next-step rule: ' + cases.length + ' cases pass, queue wiring confirmed');

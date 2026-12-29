// Email intent: what an email asks for, and the work counts. A proposed new time is never treated as agreed, and counts come
// only from the rows given (an empty inbox is zero). Run: node tests/email-intent-test.js
const assert = require('assert');
const path = require('path');
const root = path.join(__dirname, '..');
const EI = require(path.join(root, 'email-intent.js'));

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. Intent from the subject and preview.
const cases = [
  [{ subject: 'Walkthrough tomorrow at 10', preview: 'Can we schedule a property walkthrough for tomorrow at 10 AM?' }, 'appointment_request'],
  [{ subject: 'Re: walkthrough', preview: 'Can we move the walkthrough to Thursday at 2 PM?' }, 'appointment_change'],
  [{ subject: 'Re: walkthrough', preview: 'Confirmed, see you then on Thursday.' }, 'appointment_confirmation'],
  [{ subject: 'Estimate for Mulberry Apartments', preview: 'How much for a move-out clean?' }, 'estimate_request'],
  [{ subject: 'Your proposal', preview: 'We reviewed the proposal and have questions.' }, 'proposal_response'],
  [{ subject: 'Signed agreement', preview: 'Attached is the signed contract.' }, 'contract'],
  [{ subject: 'Invoice 1042', preview: 'Please confirm the balance is paid.' }, 'invoice'],
  [{ subject: 'Hello', preview: 'We are interested in a new project.' }, 'new_inquiry'],
  [{ subject: 'Question', preview: 'Do you offer carpet cleaning?' }, 'question'],
  [{ subject: 'Hi', preview: 'Thanks.' }, 'general'],
];
ok('intent from subject and preview', () => {
  for (const [msg, want] of cases) assert.strictEqual(EI.classifyIntent(msg).intent, want, JSON.stringify(msg));
});

// 2. A proposed time needs confirmation and is never agreed; a confirmation does not.
ok('proposed time needs confirmation', () => {
  const c = EI.classifyIntent({ subject: 'Walkthrough', preview: 'Could we reschedule the walkthrough to Thursday?' });
  assert.strictEqual(c.intent, 'appointment_change');
  assert.strictEqual(c.needs_confirmation, true);
});
ok('confirmed time does not need confirmation', () => {
  const c = EI.classifyIntent({ subject: 'Walkthrough', preview: 'Confirmed for Thursday at 2, see you there.' });
  assert.strictEqual(c.intent, 'appointment_confirmation');
  assert.strictEqual(c.needs_confirmation, false);
});

// 3. Urgency is flagged separately from intent.
ok('urgent flag', () => {
  const c = EI.classifyIntent({ subject: 'URGENT', preview: 'We have a water leak in unit 4.' });
  assert.strictEqual(c.urgent, true);
});

// 4. A lead row (matched by address in the Email Center) is a new inquiry when nothing else matches.
ok('lead row is a new inquiry', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Hello', preview: 'Thanks.', link: { type: 'lead' } }).intent, 'new_inquiry');
});

// 5. Counts: only inbound company mail the team has not answered, and empty input gives zero.
ok('empty inbox is all zero', () => {
  const c = EI.workspaceCounts([]);
  assert.strictEqual(c.needs_response, 0);
  assert.strictEqual(c.urgent, 0);
  assert.strictEqual(c.awaiting_confirmation, 0);
  for (const k of EI.INTENTS) assert.strictEqual(c.intents[k], 0);
});
ok('counts exclude answered, internal, own, archived and outbound mail', () => {
  const rows = [
    { direction: 'in', reply: 'Needs reply', subject: 'Walkthrough', preview: 'Can we schedule a walkthrough tomorrow?' },
    { direction: 'in', reply: 'Answered', subject: 'Walkthrough', preview: 'Can we schedule a walkthrough?' },
    { direction: 'in', reply: 'Needs reply', internal: true, subject: 'Alert', preview: 'urgent leak' },
    { direction: 'in', reply: 'Needs reply', own: true, subject: 'Mine', preview: 'urgent' },
    { direction: 'in', reply: 'Needs reply', archived: true, subject: 'Old', preview: 'urgent' },
    { direction: 'out', reply: 'No reply yet', subject: 'Out', preview: 'urgent' },
    { direction: 'in', reply: 'Needs reply', subject: 'Leak', preview: 'urgent water leak' },
  ];
  const c = EI.workspaceCounts(rows);
  assert.strictEqual(c.needs_response, 2);
  assert.strictEqual(c.urgent, 1);
  assert.strictEqual(c.awaiting_confirmation, 1);
  assert.strictEqual(c.intents.appointment_request, 1);
  assert.strictEqual(c.intents.general, 1);
});

// 6. Regressions found in review.
ok('a request for a proposal is an estimate request, not a proposal response', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Request for a proposal', preview: 'Please send us a bid for the lobby.' }).intent, 'estimate_request');
  assert.strictEqual(EI.classifyIntent({ subject: 'Proposal', preview: 'Please send us the proposal for the office.' }).intent, 'estimate_request');
});
ok('accepting a proposal is a proposal response even when it mentions an estimate', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Re: proposal', preview: 'We accept the proposal; the estimate looks good.' }).intent, 'proposal_response');
});
ok('the word "terms" alone is not a contract', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Hi', preview: 'Let us discuss the terms of the schedule.' }).intent, 'general');
});
ok('"damage deposit" is not urgent', () => {
  assert.strictEqual(EI.classifyIntent({ subject: 'Damage deposit', preview: 'What is the damage deposit for a studio?' }).urgent, false);
});
ok('a move-of-time request without a change verb still needs confirmation', () => {
  const c = EI.classifyIntent({ subject: 'Walkthrough', preview: 'Let us push the walkthrough to Friday.' });
  assert.strictEqual(c.needs_confirmation, true);
});

// 7. Who may read the workspace and the Email Center API: supervisors and inspectors are refused, staff and sales are allowed.
const ROLES = require(path.join(root, 'roles.js'));
ok('email workspace and email center are refused to supervisors and inspectors, allowed to staff and sales', () => {
  for (const p of ['/api/admin/email-workspace', '/api/admin/email-center']) {
    assert.ok(ROLES.check('supervisor', 'GET', p), 'supervisor should be refused ' + p);
    assert.ok(ROLES.check('inspector', 'GET', p), 'inspector should be refused ' + p);
    assert.strictEqual(ROLES.check('staff', 'GET', p), null, 'staff allowed ' + p);
    assert.strictEqual(ROLES.check('sales', 'GET', p), null, 'sales allowed ' + p);
  }
});

console.log(`\n${pass} PASS`);

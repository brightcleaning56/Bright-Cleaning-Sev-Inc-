// Sales learning: outcomes, loss reasons and suggestions from past proposals. Pure checks, no server.
// Run: node tests/sales-learning-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const { review, outcome, MIN_SAMPLE } = require('../sales-learning');

const DAY = 864e5;
const iso = daysAgo => new Date(Date.now() - daysAgo * DAY).toISOString();
const est = (id, status, o = {}) => ({ id, status, proposal_total: 5000, area_sqft: 2500, margin_pct: 25, created_by: 'sales@x.test', sent_at: iso(20), viewed_at: iso(19), view_count: 1, decided_at: null, decline_reason: null, ...o });

// 1. Outcomes: each status maps to the right bucket; drafts and withdrawn are not counted as sent.
const won = outcome(est(1, 'Approved', { decided_at: iso(10) }));
assert.ok(won.won && !won.lost && won.days_to_decide === 10);
const lost = outcome(est(2, 'Declined', { decided_at: iso(12), decline_reason: 'Price too high' }));
assert.ok(lost.lost && lost.reason === 'Price too high');
assert.strictEqual(outcome(est(3, 'Sent')).open, true);
const empty = review([est(4, 'Draft'), est(5, 'Withdrawn'), est(6, 'Superseded')]);
assert.strictEqual(empty.counts.sent, 0, 'drafts, withdrawn and superseded are not sent proposals');
console.log('PASS  each status lands in the right bucket; drafts and withdrawn are not counted as sent');

// 2. Below the sample size there are no suggestions except the "not enough yet" note.
const few = review([est(10, 'Approved', { decided_at: iso(3) }), est(11, 'Declined', { decided_at: iso(3), proposal_total: 9000 })]);
assert.strictEqual(few.suggestions.length, 1);
assert.strictEqual(few.suggestions[0].kind, 'sample');
assert.ok(few.warning, 'a warning when the sample is small');
console.log('PASS  a small sample gives no pricing suggestion, only a note that more is needed');

// 3. Lost proposals priced clearly higher than won ones: a price suggestion with the medians shown.
const wonRows = Array.from({ length: 6 }, (_, i) => est(100 + i, 'Approved', { decided_at: iso(5), proposal_total: 5000 })); // $2.00/sqft
const lostRows = Array.from({ length: 6 }, (_, i) => est(200 + i, 'Declined', { decided_at: iso(5), proposal_total: 7500, decline_reason: 'Too expensive' })); // $3.00/sqft
const priced = review([...wonRows, ...lostRows]);
const priceTip = priced.suggestions.find(s => s.kind === 'price' && s.priority === 'high');
assert.ok(priceTip, 'a high-priority price suggestion');
assert.ok(priceTip.evidence.includes('$2') && priceTip.evidence.includes('$3'), 'evidence shows the medians');
assert.ok(/by hand/.test(priceTip.try), 'the suggestion never changes a price by itself');
console.log('PASS  lost proposals priced higher than won ones get a suggestion with the numbers behind it');

// 4. Declined without reasons is flagged, and the reasons that exist are listed.
const noReason = review([...wonRows, ...lostRows.map(r => ({ ...r, decline_reason: null }))]);
assert.ok(noReason.suggestions.some(s => s.kind === 'data'), 'missing reasons flagged');
assert.strictEqual(noReason.decline_reasons.length, 0);
assert.ok(priced.decline_reasons.length === 6, 'recorded reasons are listed');
console.log('PASS  declined proposals without a reason are flagged; recorded reasons are listed');

// 5. Open proposals waiting 7+ days and proposals never opened get follow-up and delivery suggestions.
const waiting = Array.from({ length: 4 }, (_, i) => est(300 + i, 'Sent', { sent_at: iso(9), viewed_at: null, view_count: 0 }));
const w = review(waiting);
assert.ok(w.suggestions.some(s => s.kind === 'follow_up'), 'follow-up suggestion for old open proposals');
assert.ok(w.suggestions.some(s => s.kind === 'delivery'), 'delivery suggestion for proposals never opened');
console.log('PASS  old open proposals and unopened proposals get follow-up and delivery suggestions');

// 6. Sales people: win rate only once there are five decided proposals for that person.
const byPerson = review([...wonRows.slice(0, 3), ...lostRows.slice(0, 1)].map(r => ({ ...r, created_by: 'pat@x.test' })));
const pat = byPerson.by_salesperson.find(p => p.sales === 'pat@x.test');
assert.strictEqual(pat.enough, false, 'five decided proposals are needed for a win rate');
assert.strictEqual(pat.win_rate, null);
const fullPerson = review([...wonRows.slice(0, 3), ...lostRows.slice(0, 2)].map(r => ({ ...r, created_by: 'sam@x.test' })));
assert.strictEqual(fullPerson.by_salesperson.find(p => p.sales === 'sam@x.test').win_rate, 0.6);
console.log('PASS  a salesperson gets a win rate only with five decided proposals');

// 7. The module only reads and does not send, and the route is limited to owner and manager.
const src = fs.readFileSync(path.join(ROOT, 'sales-learning.js'), 'utf8');
assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP)\b/.test(src), 'no SQL writes');
assert.ok(!/sendMail|mailer|sendSms|twilio|dial|anthropic/i.test(src), 'no sending and no AI calls');
const server = (fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') + '\n' + fs.readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8'));
assert.ok(server.includes("(pricing\\/review|sales\\/learning|sales\\/learning-report)"), 'role rule covers the route');
console.log('PASS  read-only, no sending, no AI calls, owner and manager only');

console.log('\nall sales learning checks passed (sample size ' + MIN_SAMPLE + ')');

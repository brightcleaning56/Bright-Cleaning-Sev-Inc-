// Read-only pricing review of past proposals. Pure checks, no server. Run: node tests/pricing-review-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const { review } = require('../pricing-review');

const row = (id, status, total, area, margin = 20, prod = 2000, rate = 40) => ({ id, status, proposal_total: total, area_sqft: area, margin_pct: margin, production_rate: prod, labor_rate: rate });

// 1. Empty history gives no numbers and says so.
const none = review([]);
assert.strictEqual(none.counts.proposals, 0);
assert.strictEqual(none.win_rate, null);
assert.strictEqual(none.conclusion_ready, false);
assert.ok(none.warning, 'a warning when there is too little history');
console.log('PASS  empty history: no win rate, and a warning');

// 2. Wins, losses, open and other statuses are counted separately; win rate uses decided proposals only.
const rows = [
  row(1, 'Approved', 4000, 2000),   // $2.00/sqft won
  row(2, 'Approved', 6000, 3000),   // $2.00/sqft won
  row(3, 'Declined', 9000, 3000),   // $3.00/sqft lost
  row(4, 'Sent', 5000, 2500),       // open
  row(5, 'Viewed', 5000, 2500),     // open
  row(6, 'Expired', 5000, 2500),    // other
  row(7, 'Draft', 5000, 2500),      // other
];
const r = review(rows);
assert.deepStrictEqual(r.counts, { proposals: 7, won: 2, lost: 1, open: 2, expired_or_other: 2 });
assert.strictEqual(r.win_rate, 0.667, 'win rate = 2 won of 3 decided');
assert.strictEqual(r.decided, 3);
assert.strictEqual(r.price_per_sqft.won_median, 2, 'median $/sqft of won proposals');
assert.strictEqual(r.price_per_sqft.lost_median, 3, 'median $/sqft of lost proposals');
assert.strictEqual(r.conclusion_ready, false, 'fewer than 10 decided is not a conclusion');
console.log('PASS  counts, win rate on decided only, and $/sqft medians');

// 3. Size buckets: boundaries are inclusive at the top of each range.
const sized = review([row(10, 'Approved', 4000, 5000), row(11, 'Declined', 4000, 5001), row(12, 'Approved', 30000, 20000)]);
const byLabel = Object.fromEntries(sized.by_size.map(b => [b.size, b]));
assert.strictEqual(byLabel['Under 5,000 sq ft'].proposals, 1, '5,000 sq ft is in the first bucket');
assert.strictEqual(byLabel['5,000 to 15,000 sq ft'].proposals, 1, 'just over 5,000 is in the middle bucket');
assert.strictEqual(byLabel['Over 15,000 sq ft'].won, 1);
assert.ok(byLabel['Under 5,000 sq ft'].note, 'small buckets say they are too small to conclude');
console.log('PASS  size buckets split at 5,000 and 15,000 sq ft and flag small samples');

// 4. Missing square footage does not break the per-sqft numbers.
const noArea = review([row(20, 'Approved', 4000, null), row(21, 'Declined', null, 3000)]);
assert.strictEqual(noArea.price_per_sqft.won_median, null);
assert.strictEqual(noArea.price_per_sqft.lost_median, null);
console.log('PASS  missing area or total gives no per-sqft figure, not an error');

// 5. Ten decided proposals is enough to state a conclusion.
const ten = review(Array.from({ length: 10 }, (_, i) => row(100 + i, i < 6 ? 'Approved' : 'Declined', 5000, 2500)));
assert.strictEqual(ten.conclusion_ready, true);
assert.strictEqual(ten.warning, null);
console.log('PASS  ten decided proposals are enough for a conclusion');

// 6. The module only reads: no writes, no sending, no price changes.
const src = fs.readFileSync(path.join(ROOT, 'pricing-review.js'), 'utf8');
assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP)\b/.test(src), 'no SQL writes');
assert.ok(!/sendMail|mailer|sendSms|twilio|dial/i.test(src), 'no sending');
console.log('PASS  the review contains no writes and no sending code');

// 7. The owner-and-manager rule is in place for the route.
const server = (fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') + '\n' + fs.readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8'));
assert.ok(server.includes("/^GET$/,p:/^\\/api\\/admin\\/(pricing\\/review|sales\\/learning|sales\\/learning-report)$/,roles:['owner','manager']"), 'role rule for pricing review and sales learning');
console.log('PASS  the route is limited to owner and manager');

console.log('\nall pricing review checks passed');

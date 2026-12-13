// Lead intent scoring, checked without the server. Covers: a complete quote request scores hot,
// a bare inquiry scores cold, repeat visits and a quote page add points with reasons, the score is
// capped at 100, the same lead always scores the same, and every point has a stated reason.
// Run: node tests/lead-intent-test.js
const { scoreLead, tierFor } = require('../lead-intent');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  try { const ev = fn(); results.push('PASS'); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}

const full = {
  id: 1, kind: 'bid', company: 'Acme Property', phone: '515-555-0100', service: 'Commercial Cleaning',
  address: '100 Main St, Ankeny, IA', square_footage: 12000, bid_due_date: '2027-01-15', start_date: '',
  walkthrough: 'yes', frequency: 'weekly',
};
const bare = { id: 2, kind: 'inquiry', company: '', phone: '', service: '', address: '', square_footage: 0, walkthrough: '', frequency: '' };

check('a full quote request with a visit to the quote page scores hot', () => {
  const r = scoreLead(full, [{ landing_path: '/quote' }, { landing_path: '/services' }]);
  assert(r.tier === 'hot', 'expected hot, got ' + r.tier + ' at ' + r.score);
  assert(r.score >= 60, 'score ' + r.score);
  return r.score + ' points: ' + r.reasons.map((x) => x.id).join(', ');
});

check('a bare general inquiry scores cold', () => {
  const r = scoreLead(bare, []);
  assert(r.tier === 'cold', 'expected cold, got ' + r.tier + ' at ' + r.score);
  return r.score + ' points';
});

check('repeat visits add points and name the reason', () => {
  const once = scoreLead(bare, [{ landing_path: '/' }]);
  const twice = scoreLead(bare, [{ landing_path: '/' }, { landing_path: '/services' }]);
  assert(twice.score === once.score + 10, 'expected +10 for return visits');
  assert(twice.reasons.some((x) => x.id === 'return_visits'), 'return visit reason missing');
});

check('a quote or pricing page visit adds points', () => {
  const without = scoreLead(bare, [{ landing_path: '/about' }]);
  const with_ = scoreLead(bare, [{ landing_path: '/quote' }]);
  assert(with_.score === without.score + 5, 'expected +5 for a quote page');
});

check('score is capped at 100', () => {
  const r = scoreLead(full, [{ landing_path: '/quote' }, { landing_path: '/quote' }]);
  assert(r.score <= 100, 'score over 100: ' + r.score);
});

check('the same lead always gets the same score', () => {
  const a = scoreLead(full, [{ landing_path: '/quote' }]);
  const b = scoreLead(full, [{ landing_path: '/quote' }]);
  assert(JSON.stringify(a) === JSON.stringify(b), 'scores differ between runs');
});

check('every point carries a reason', () => {
  const r = scoreLead(full, [{ landing_path: '/quote' }, { landing_path: '/x' }]);
  const sum = r.reasons.reduce((n, x) => n + x.points, 0);
  assert(r.score === Math.min(100, sum), 'score should be the reasons capped at 100: sum ' + sum + ', score ' + r.score);
  assert(r.reasons.every((x) => x.label && x.label.length > 0), 'a reason has no label');
});

check('tier boundaries: 35 is warm, 34 is cold, 60 is hot, 59 is warm', () => {
  assert(tierFor(35) === 'warm' && tierFor(34) === 'cold', 'lower boundary');
  assert(tierFor(60) === 'hot' && tierFor(59) === 'warm', 'upper boundary');
});

const failed = results.filter((x) => x === 'FAIL').length;
console.log('\n' + (results.length - failed) + ' PASS, ' + failed + ' FAIL');
if (failed) process.exit(1);

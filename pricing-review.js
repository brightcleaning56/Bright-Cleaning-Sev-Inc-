'use strict';
// Read-only review of how past proposals were priced and what happened to them. It shows what won and lost at each
// price per square foot, margin and size, so the owner can decide on pricing. It never changes a price, a proposal
// or a rule, and it sends nothing. Owner and manager only (see the role rules in server.js).

const WON = ['Approved'];          // the client approved it online
const LOST = ['Declined'];         // the client declined it
const OPEN = ['Sent', 'Viewed'];   // waiting on the client
const SIZE = [
  { key: 'under_5k', label: 'Under 5,000 sq ft', max: 5000 },
  { key: 'mid', label: '5,000 to 15,000 sq ft', max: 15000 },
  { key: 'large', label: 'Over 15,000 sq ft', max: Infinity },
];
const MIN_FOR_CONCLUSION = 10; // fewer decided proposals than this: say so, do not draw a conclusion

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
function median(xs) {
  const a = xs.filter(x => x !== null).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
const round = (v, d = 2) => (v === null || v === undefined) ? null : Math.round(v * 10 ** d) / 10 ** d;
const rate = (won, lost) => (won + lost) ? round(won / (won + lost), 3) : null;

// Takes plain proposal rows (estimates table) and returns the review. Pure: no database, no writes.
function review(rows) {
  const priced = rows.map(r => {
    const total = num(r.proposal_total), area = num(r.area_sqft);
    return {
      id: r.id, status: r.status, total, area,
      per_sqft: total && area ? total / area : null,
      margin: num(r.margin_pct),
      production_rate: num(r.production_rate),
      labor_rate: num(r.labor_rate),
    };
  });
  const isWon = r => WON.includes(r.status), isLost = r => LOST.includes(r.status);
  const won = priced.filter(isWon), lost = priced.filter(isLost), open = priced.filter(r => OPEN.includes(r.status));
  const bucketOf = area => (SIZE.find(s => area !== null && area <= s.max) || SIZE[SIZE.length - 1]);
  const bySize = SIZE.map(s => {
    const inBucket = priced.filter(r => r.area !== null && bucketOf(r.area).key === s.key);
    const w = inBucket.filter(isWon), l = inBucket.filter(isLost);
    return {
      size: s.label, proposals: inBucket.length, won: w.length, lost: l.length,
      win_rate: rate(w.length, l.length),
      median_per_sqft_won: round(median(w.map(r => r.per_sqft))),
      median_per_sqft_lost: round(median(l.map(r => r.per_sqft))),
      note: (w.length + l.length) < MIN_FOR_CONCLUSION ? 'Too few decided proposals in this size to conclude.' : null,
    };
  }).filter(b => b.proposals > 0);
  const decided = won.length + lost.length;
  return {
    counts: { proposals: priced.length, won: won.length, lost: lost.length, open: open.length, expired_or_other: priced.length - won.length - lost.length - open.length },
    win_rate: rate(won.length, lost.length),
    decided,
    conclusion_ready: decided >= MIN_FOR_CONCLUSION,
    price_per_sqft: {
      won_median: round(median(won.map(r => r.per_sqft))),
      lost_median: round(median(lost.map(r => r.per_sqft))),
    },
    margin_pct: {
      won_median: round(median(won.map(r => r.margin)), 1),
      lost_median: round(median(lost.map(r => r.margin)), 1),
    },
    how_we_price: {
      production_rate_median: round(median(priced.map(r => r.production_rate)), 0),
      labor_rate_median: round(median(priced.map(r => r.labor_rate)), 2),
      explain: 'Labor hours = area / production rate. Labor cost = hours x labor rate. Overhead and margin are added on top. The total is the proposal price.',
    },
    by_size: bySize,
    warning: decided < MIN_FOR_CONCLUSION ? `Only ${decided} decided proposals so far. Treat these numbers as a starting point, not a rule.` : null,
  };
}

function mount(app, { db, auth, handle }) {
  app.get('/api/admin/pricing/review', auth, (req, res) => handle(res, () => {
    const rows = db.prepare('SELECT id,status,proposal_total,area_sqft,margin_pct,production_rate,labor_rate FROM estimates').all();
    res.json(review(rows));
  }));
}

module.exports = mount;
module.exports.review = review;
module.exports.WON = WON;
module.exports.LOST = LOST;

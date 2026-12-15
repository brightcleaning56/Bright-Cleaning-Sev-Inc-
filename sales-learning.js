'use strict';
// Sales learning from past proposals. Read-only: it looks at what was sent, viewed, won, lost or expired, and says what
// to try next, with the numbers behind each suggestion. It never changes a price, a proposal, a campaign or a rule, and it
// sends nothing. It does not depend on the AI service. Owner and manager only (see role rules in server.js).

const MIN_SAMPLE = 10;   // fewer decided proposals than this: report the numbers, but no suggestion is made from them

// The reasons an owner or manager can pick for each outcome. Kept short so the answers can be counted.
const OUTCOME_REASONS = {
  won: ['Price fit', 'Scope clear', 'Fast response', 'Trust or reviews', 'Referral', 'Timing', 'Other'],
  lost: ['Price too high', 'Chose another company', 'No response', 'Postponed', 'Scope mismatch', 'Other'],
  open: ['Waiting on customer', 'Waiting on budget', 'Needs site visit', 'Other'],
};
const outcomeKind = status => status === 'Approved' ? 'won' : status === 'Declined' ? 'lost' : ['Sent', 'Viewed'].includes(status) ? 'open' : null;
const DAY = 864e5;
const days = (a, b) => (a && b) ? Math.round((Date.parse(b) - Date.parse(a)) / DAY) : null;
const round = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v)) ? null : Math.round(v * 10 ** d) / 10 ** d;
const median = xs => { const a = xs.filter(x => x !== null && Number.isFinite(x)).sort((p, q) => p - q); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

// Turns a row from the estimates table into what the analysis needs.
function outcome(r) {
  const status = r.status || '';
  const won = status === 'Approved', lost = status === 'Declined';
  const expired = status === 'Expired';
  const viewed = !!r.viewed_at || Number(r.view_count) > 0;
  return {
    id: r.id, status, won, lost, expired,
    open: ['Sent', 'Viewed'].includes(status),
    viewed,
    total: Number(r.proposal_total) || 0,
    area: Number(r.area_sqft) || 0,
    margin: Number(r.margin_pct),
    reason: String(r.decline_reason || '').trim(),
    chosen: String(r.outcome_reason || '').trim(),
    days_to_view: days(r.sent_at, r.viewed_at),
    days_to_decide: days(r.sent_at, r.decided_at),
    days_open: r.sent_at && !r.decided_at ? days(r.sent_at, new Date().toISOString()) : null,
    sales: r.created_by || null,
  };
}

function review(rows) {
  const all = rows.map(outcome);
  const sent = all.filter(p => p.status && p.status !== 'Draft' && p.status !== 'Ready' && p.status !== 'Withdrawn' && p.status !== 'Superseded');
  const won = sent.filter(p => p.won), lost = sent.filter(p => p.lost), expired = sent.filter(p => p.expired), open = sent.filter(p => p.open);
  const decided = won.length + lost.length;
  const winRate = decided ? round(won.length / decided, 3) : null;
  const lostNoReason = lost.filter(p => !p.reason);
  const stale = open.filter(p => p.days_open !== null && p.days_open >= 7);
  const neverViewed = sent.filter(p => !p.viewed && !p.won && !p.lost && p.days_open !== null && p.days_open >= 3);

  // Price per sq ft and margin: where won and lost differ.
  const perSqft = p => p.area > 0 && p.total > 0 ? p.total / p.area : null;
  const wonPsf = median(won.map(perSqft)), lostPsf = median(lost.map(perSqft));
  const wonMargin = median(won.map(p => p.margin)), lostMargin = median(lost.map(p => p.margin));
  const wonDecide = median(won.map(p => p.days_to_decide)), lostDecide = median(lost.map(p => p.days_to_decide));

  // Reasons given for each outcome. A declined proposal's reason may be the old free-text decline reason or the new pick.
  const reasonCounts = { won: {}, lost: {}, open: {} };
  for (const p of sent) {
    const kind = outcomeKind(p.status);
    if (!kind || !p.chosen) continue;
    reasonCounts[kind][p.chosen] = (reasonCounts[kind][p.chosen] || 0) + 1;
  }
  const missing = { won: won.filter(p => !p.chosen).length, lost: lost.filter(p => !p.chosen && !p.reason).length, open: open.filter(p => !p.chosen).length };

  const suggestions = [];
  const enough = decided >= MIN_SAMPLE;
  if (won.length >= 3 && missing.won / won.length >= 0.5) {
    suggestions.push({ kind: 'data', priority: 'high', title: 'Most won proposals have no win reason recorded',
      evidence: `${missing.won} of ${won.length} won proposals have no reason.`,
      try: 'Pick a win reason on each won proposal. Without it, the review cannot say why we win.' });
  }
  if (enough && wonPsf !== null && lostPsf !== null && lostPsf > wonPsf * 1.1) {
    suggestions.push({ kind: 'price', priority: 'high', title: 'Lost proposals are priced higher than won ones',
      evidence: `Won median $${round(wonPsf, 2)} per sq ft (${won.length}); lost median $${round(lostPsf, 2)} (${lost.length}).`,
      try: 'Review the labor rate and margin on the next few proposals in this price range. Change nothing automatically; decide by hand.' });
  }
  if (enough && wonPsf !== null && lostPsf !== null && lostPsf < wonPsf * 0.9) {
    suggestions.push({ kind: 'price', priority: 'medium', title: 'Lost proposals are priced lower than won ones',
      evidence: `Won median $${round(wonPsf, 2)} per sq ft; lost median $${round(lostPsf, 2)}.`,
      try: 'Price is not the reason for losses here. Look at follow-up speed and proposal clarity instead.' });
  }
  if (enough && wonMargin !== null && lostMargin !== null && lostMargin > wonMargin + 3) {
    suggestions.push({ kind: 'margin', priority: 'medium', title: 'Lost proposals carry higher margin than won ones',
      evidence: `Won median margin ${round(wonMargin)}%; lost median ${round(lostMargin)}%.`,
      try: 'Test a lower margin on one segment and track the win rate for a season before changing the default.' });
  }
  if (lost.length >= 3 && lostNoReason.length / lost.length >= 0.5) {
    suggestions.push({ kind: 'data', priority: 'high', title: 'Most declined proposals have no reason recorded',
      evidence: `${lostNoReason.length} of ${lost.length} declined proposals have no decline reason.`,
      try: 'Ask for a reason when a proposal is marked Declined. Without it, the next season\'s review cannot say why we lose.' });
  }
  if (stale.length >= 3) {
    suggestions.push({ kind: 'follow_up', priority: 'high', title: 'Proposals sit undecided for a week or more',
      evidence: `${stale.length} sent proposals have had no answer for 7 days or more.`,
      try: 'Schedule a follow-up call or email at day 3 and day 7 for each open proposal (owner or sales decides the wording).' });
  }
  if (neverViewed.length >= 3) {
    suggestions.push({ kind: 'delivery', priority: 'medium', title: 'Sent proposals are not being opened',
      evidence: `${neverViewed.length} proposals were sent 3+ days ago and never viewed.`,
      try: 'Check the email address, ask the customer by phone whether they received it, and resend from the proposal page.' });
  }
  if (enough && wonDecide !== null && lostDecide !== null && lostDecide > wonDecide * 2) {
    suggestions.push({ kind: 'speed', priority: 'medium', title: 'Losses take much longer to decide than wins',
      evidence: `Won decided in a median ${round(wonDecide, 0)} days; lost in ${round(lostDecide, 0)} days.`,
      try: 'Long undecided proposals are usually lost. Set a decision date on each proposal and follow up before it passes.' });
  }
  if (!enough) suggestions.push({ kind: 'sample', priority: 'info', title: 'Not enough decided proposals to suggest pricing changes yet',
    evidence: `${decided} decided so far; ${MIN_SAMPLE} are needed before a suggestion is made from them.`,
    try: 'Keep sending and recording outcomes. Each won or declined proposal counts.' });

  // Sales people: their win rates, shown only with enough decided proposals for each person.
  const people = {};
  for (const p of sent) {
    if (!p.sales) continue;
    people[p.sales] = people[p.sales] || { sales: p.sales, sent: 0, won: 0, lost: 0 };
    people[p.sales].sent++;
    if (p.won) people[p.sales].won++;
    if (p.lost) people[p.sales].lost++;
  }
  const byPerson = Object.values(people).map(x => ({ ...x, win_rate: (x.won + x.lost) >= 5 ? round(x.won / (x.won + x.lost), 3) : null, enough: (x.won + x.lost) >= 5 }));

  return {
    counts: { sent: sent.length, won: won.length, lost: lost.length, open: open.length, expired: expired.length },
    win_rate: winRate,
    decided,
    price_per_sqft: { won_median: round(wonPsf, 2), lost_median: round(lostPsf, 2) },
    margin_pct: { won_median: round(wonMargin), lost_median: round(lostMargin) },
    decline_reasons: lost.filter(p => p.reason).map(p => ({ id: p.id, reason: p.reason })).slice(0, 50),
    reasons: reasonCounts,
    reasons_missing: missing,
    open_over_7_days: stale.length,
    by_salesperson: byPerson,
    suggestions,
    warning: decided < MIN_SAMPLE ? `Only ${decided} decided proposals. Suggestions are held until there are ${MIN_SAMPLE}.` : null,
    note: 'Read-only. Nothing here changes a price, a proposal, a campaign or a rule.',
  };
}
function mount(app, { db, auth, handle }) {
  app.get('/api/admin/sales/learning', auth, (req, res) => handle(res, () => {
    const rows = db.prepare('SELECT id,status,proposal_total,area_sqft,margin_pct,created_by,sent_at,viewed_at,view_count,decided_at,decline_reason,outcome_reason FROM estimates').all();
    res.json(review(rows));
  }));
}

module.exports = mount;
module.exports.review = review;
module.exports.outcome = outcome;
module.exports.MIN_SAMPLE = MIN_SAMPLE;
module.exports.OUTCOME_REASONS = OUTCOME_REASONS;
module.exports.outcomeKind = outcomeKind;

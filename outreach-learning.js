'use strict';
// Outreach learning: which outreach angles get replies, and the weekly learning report for the owner.
// Read-only. It looks at outreach already on each lead's history and at the replies that came back, and it says what to
// try next with the numbers behind it. It changes no price, proposal, template, campaign or rule, and it sends nothing.
// Owner and manager only (the route uses the same auth as the other sales routes).

const DAY = 864e5;
const REPLY_WINDOW_DAYS = 7;   // a reply counts if it arrives within this many days after the outreach
const MIN_SAMPLE = 5;          // fewer outreach sends than this for an angle: report the count, show no rate
const OUTREACH_KINDS = ['email_out', 'text_out'];
const INBOUND_KINDS = ['text_in'];
const DEFAULT_ANGLE = 'Not tagged';

const round = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v)) ? null : Math.round(v * 10 ** d) / 10 ** d;
const pct = v => v === null ? null : Math.round(v * 100);
const sentOk = summary => !/^(Text not sent|Email not sent)/i.test(String(summary || ''));

// Every outreach on a lead, with its angle, and every reply that came back, per lead. Pure: takes the rows.
function replyRates({ outreach, inbound, days = REPLY_WINDOW_DAYS, minSample = MIN_SAMPLE }) {
  const windowMs = days * DAY;
  const inboundByLead = {};
  for (const r of inbound) {
    (inboundByLead[r.lead_id] = inboundByLead[r.lead_id] || []).push({ at: Date.parse(r.at), kind: r.kind });
  }
  const groups = {};
  const examples = [];
  for (const o of outreach) {
    if (!OUTREACH_KINDS.includes(o.kind) || !sentOk(o.summary)) continue;
    const angle = o.angle || DEFAULT_ANGLE;
    const g = groups[angle] = groups[angle] || { angle, sent: 0, replied: 0 };
    g.sent++;
    const sentAt = Date.parse(o.created_at);
    const reply = (inboundByLead[o.lead_id] || []).filter(x => x.at > sentAt && x.at - sentAt <= windowMs).sort((a, b) => a.at - b.at)[0];
    if (reply) {
      g.replied++;
      if (examples.length < 20) examples.push({ lead_id: o.lead_id, angle, outreach: o.kind, sent_at: o.created_at, reply_at: new Date(reply.at).toISOString(), reply_kind: reply.kind });
    }
  }
  const list = Object.values(groups).map(g => ({
    angle: g.angle, sent: g.sent, replied: g.replied,
    reply_rate: g.sent >= minSample ? round(g.replied / g.sent) : null,
    enough: g.sent >= minSample,
  })).sort((a, b) => b.sent - a.sent);
  return { by_angle: list, examples };
}

// Suggestions from the reply rates. Each names the numbers behind it. Nothing is changed automatically.
function outreachSuggestions(by_angle, totalSent, untaggedSent) {
  const out = [];
  const tagged = by_angle.filter(a => a.enough && a.angle !== DEFAULT_ANGLE && a.reply_rate !== null);
  if (tagged.length >= 2) {
    const best = tagged.reduce((x, y) => (y.reply_rate > x.reply_rate ? y : x));
    const worst = tagged.reduce((x, y) => (y.reply_rate < x.reply_rate ? y : x));
    if (best.reply_rate - worst.reply_rate >= 0.15) {
      out.push({ kind: 'outreach', priority: 'medium',
        title: `"${best.angle}" gets replies more often than "${worst.angle}"`,
        evidence: `${best.angle}: ${best.replied} of ${best.sent} replied (${pct(best.reply_rate)}%). ${worst.angle}: ${worst.replied} of ${worst.sent} (${pct(worst.reply_rate)}%). Replies counted within ${REPLY_WINDOW_DAYS} days.`,
        try: `Use "${best.angle}" more on similar leads, and review "${worst.angle}" wording by hand. Change no template automatically.` });
    }
  }
  if (totalSent >= MIN_SAMPLE && untaggedSent / totalSent >= 0.5) {
    out.push({ kind: 'data', priority: 'high', title: 'Most outreach has no angle recorded',
      evidence: `${untaggedSent} of ${totalSent} outreach sends are not tagged with an angle, so replies cannot be compared by angle.`,
      try: 'Pick an angle when sending a manual email or text. The AI intro and follow-up emails are tagged automatically.' });
  }
  return out;
}

function build(db, review) {
  const outreach = db.prepare("SELECT id, lead_id, kind, summary, angle, created_at FROM lead_activity WHERE kind IN ('email_out','text_out') ORDER BY created_at").all();
  const textIn = db.prepare("SELECT lead_id, created_at AS at, 'text' AS kind FROM lead_activity WHERE kind IN ('text_in') AND lead_id IS NOT NULL").all();
  // Replies from people only (automated and marketing mail are not replies).
  const emailIn = db.prepare("SELECT lead_id, received_at AS at, 'email' AS kind FROM " + require('./mail-triage').personMail(db) + " WHERE lead_id IS NOT NULL AND received_at IS NOT NULL").all();
  const { by_angle, examples } = replyRates({ outreach, inbound: [...textIn, ...emailIn] });
  const sentRows = outreach.filter(o => sentOk(o.summary));
  const untagged = sentRows.filter(o => !o.angle).length;
  const suggestions = [...(review ? review.suggestions : []), ...outreachSuggestions(by_angle, sentRows.length, untagged)];
  // The owner's edits to AI-written lead replies: what the AI drafted, and what was actually sent.
  let corrections = { counts: { sent_as_drafted: 0, edited: 0 }, recent: [] };
  try {
    const since = new Date(Date.now() - 90 * 864e5).toISOString();
    for (const r of db.prepare("SELECT outcome, COUNT(*) n FROM ai_outcomes WHERE kind='lead_reply' AND created_at>=? GROUP BY outcome").all(since)) corrections.counts[r.outcome] = r.n;
    corrections.recent = db.prepare("SELECT ref_id AS lead_id, created_at, outcome, draft, final FROM ai_outcomes WHERE kind='lead_reply' AND outcome='edited' ORDER BY id DESC LIMIT 20").all();
  } catch { /* the outcome log is optional */ }
  return {
    generated_at: new Date().toISOString(),
    corrections,
    approval: 'Suggestions only. Nothing changes until the owner approves it. No price, template, campaign or rule is changed here.',
    reply_window_days: REPLY_WINDOW_DAYS,
    outreach: { sent: sentRows.length, untagged, by_angle },
    reply_examples: examples,
    proposals: review ? { counts: review.counts, win_rate: review.win_rate, decided: review.decided, price_per_sqft: review.price_per_sqft, margin_pct: review.margin_pct, reasons: review.reasons, reasons_missing: review.reasons_missing } : null,
    suggestions,
  };
}

function mount(app, { db, auth, handle }) {
  app.get('/api/admin/sales/learning-report', auth, (req, res) => handle(res, () => {
    const { review } = require('./sales-learning');
    const rows = db.prepare('SELECT id,status,proposal_total,area_sqft,margin_pct,created_by,sent_at,viewed_at,view_count,decided_at,decline_reason,outcome_reason FROM estimates').all();
    res.json(build(db, review(rows)));
  }));
}

module.exports = mount;
module.exports.replyRates = replyRates;
module.exports.outreachSuggestions = outreachSuggestions;
module.exports.build = build;
module.exports.REPLY_WINDOW_DAYS = REPLY_WINDOW_DAYS;
module.exports.MIN_SAMPLE = MIN_SAMPLE;

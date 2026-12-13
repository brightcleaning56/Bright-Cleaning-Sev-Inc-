// Intent score for each lead, from fields the lead already has and its recorded visits.
// Rule-based and deterministic: the same lead always gets the same score, and every point has a reason.
// No model call, so it costs nothing to run and can be re-run on every page view.
//
// Tiers: hot (60+), warm (35 to 59), cold (under 35). Scores are a ranking aid, not a forecast.

const RULES = [
  // [id, points, label, test(lead, visits)]
  ['bid_request', 30, 'Asked for a quote with project details', (l) => l.kind === 'bid'],
  ['inquiry', 10, 'General inquiry (no project details)', (l) => l.kind !== 'bid'],
  ['timing', 15, 'Gave a bid due or start date', (l) => !!(l.bid_due_date || l.start_date)],
  ['site_known', 10, 'Gave a site address', (l) => !!(l.address && String(l.address).trim())],
  ['size_known', 10, 'Gave square footage', (l) => Number(l.square_footage) > 0],
  ['walkthrough', 15, 'Asked for a walkthrough', (l) => !!(l.walkthrough && String(l.walkthrough).toLowerCase() !== 'no')],
  ['phone', 10, 'Left a phone number', (l) => !!(l.phone && String(l.phone).trim())],
  ['company', 5, 'Gave a company name', (l) => !!(l.company && String(l.company).trim())],
  ['recurring', 5, 'Asked for recurring service', (l) => !!(l.frequency && String(l.frequency).trim())],
  ['service_named', 5, 'Named a service', (l) => !!(l.service && String(l.service).trim())],
  ['return_visits', 10, 'Visited the site more than once before asking', (l, v) => v.length > 1],
  ['pricing_page', 5, 'Came from a quote or pricing page', (l, v) => v.some((t) => /quote|estimate|pricing|bid/i.test(t.landing_path || ''))],
];

function tierFor(score) {
  if (score >= 60) return 'hot';
  if (score >= 35) return 'warm';
  return 'cold';
}

// Pure function: no database access. `visits` is the list of touchpoints for the lead, oldest first.
function scoreLead(lead, visits = []) {
  const reasons = [];
  let score = 0;
  for (const [id, points, label, test] of RULES) {
    let hit = false;
    try { hit = Boolean(test(lead, visits)); } catch { hit = false; }
    if (hit) { score += points; reasons.push({ id, points, label }); }
  }
  score = Math.min(100, score);
  return { lead_id: lead.id, score, tier: tierFor(score), reasons };
}

// Scores the most recent leads in a window. Reads only; writes nothing.
function scoreRecent(db, { days = 30, limit = 50 } = {}) {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const leads = db.prepare(`SELECT id, kind, contact_name, company, project_name, service, address, square_footage,
      bid_due_date, start_date, walkthrough, frequency, phone, status, created_at
    FROM leads WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?`).all(since, limit);
  if (!leads.length) return [];
  const ids = leads.map((l) => l.id);
  const marks = ids.map(() => '?').join(',');
  const visitsByLead = new Map();
  for (const t of db.prepare(`SELECT lead_id, landing_path, occurred_at FROM marketing_touchpoints WHERE lead_id IN (${marks}) ORDER BY occurred_at, id`).all(...ids)) {
    if (!visitsByLead.has(t.lead_id)) visitsByLead.set(t.lead_id, []);
    visitsByLead.get(t.lead_id).push(t);
  }
  return leads.map((l) => {
    const s = scoreLead(l, visitsByLead.get(l.id) || []);
    return { ...s, name: l.contact_name || l.project_name || 'Lead ' + l.id, service: l.service || '', created_at: l.created_at, status: l.status || '' };
  }).sort((a, b) => b.score - a.score || (a.created_at < b.created_at ? 1 : -1));
}

module.exports = { scoreLead, scoreRecent, tierFor, RULES };

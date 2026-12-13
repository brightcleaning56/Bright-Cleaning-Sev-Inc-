// Speed to lead: how long a new lead waits for its first contact by a person on our team.
// Built from the lead history (lead_activity), which is append-only and already timestamps every contact.
// Automated entries (System, the customer's own messages, opening a lead) are not contact and are not counted.
// No schema change, no model call, and nothing is written.

// Entries that count as a person reaching out to the lead.
const CONTACT_KINDS = ['call', 'call_attempt', 'conversation', 'voicemail', 'text_out', 'email', 'email_out', 'meeting'];
// Actors that are not a person on the team.
const NOT_A_PERSON = ['system', 'customer', 'unknown', 'call log', 'email center'];

function isPersonContact(row) {
  if (!CONTACT_KINDS.includes(row.kind)) return false;
  const actor = String(row.actor || '').trim().toLowerCase();
  return actor !== '' && !NOT_A_PERSON.includes(actor) && !actor.startsWith('system');
}

function minutesBetween(from, to) {
  const a = Date.parse(from), b = Date.parse(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.round(((b - a) / 60000) * 10) / 10;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10;
}

// Pure summary: takes leads with their first person contact time (or null) and the target in minutes.
function summarize(leads, targetMinutes) {
  const answered = leads.filter((l) => l.minutes !== null);
  const within = answered.filter((l) => l.minutes <= targetMinutes);
  return {
    leads: leads.length,
    answered: answered.length,
    not_contacted: leads.length - answered.length,
    median_minutes: median(answered.map((l) => l.minutes)),
    within_target: within.length,
    within_target_pct: answered.length ? Math.round((within.length / answered.length) * 1000) / 10 : null,
    target_minutes: targetMinutes,
  };
}

// Reads the lead history for leads created in the window and finds each lead's first person contact.
function speedToLead(db, { days = 30, targetMinutes = 60 } = {}) {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  let leads;
  try {
    leads = db.prepare('SELECT id, created_at, kind FROM leads WHERE created_at >= ? ORDER BY created_at DESC').all(since);
  } catch { return summarize([], targetMinutes); }
  if (!leads.length) return summarize([], targetMinutes);
  const ids = leads.map((l) => l.id);
  const marks = ids.map(() => '?').join(',');
  let rows = [];
  try {
    rows = db.prepare(`SELECT lead_id, kind, actor, created_at FROM lead_activity WHERE lead_id IN (${marks}) ORDER BY created_at, id`).all(...ids);
  } catch { rows = []; }
  const firstContact = new Map();
  for (const r of rows) {
    if (firstContact.has(r.lead_id) || !isPersonContact(r)) continue;
    firstContact.set(r.lead_id, r.created_at);
  }
  const perLead = leads.map((l) => {
    const at = firstContact.get(l.id) || null;
    return { lead_id: l.id, created_at: l.created_at, first_contact_at: at, minutes: at ? minutesBetween(l.created_at, at) : null };
  });
  return summarize(perLead, targetMinutes);
}

module.exports = { speedToLead, summarize, isPersonContact, minutesBetween, median, CONTACT_KINDS };

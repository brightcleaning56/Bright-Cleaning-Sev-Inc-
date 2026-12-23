// Speed to lead: how long a new lead waits for its first contact by a person on our team.
// Contact comes from three stored records, all append-only or already timestamped:
//   - lead_activity: calls, texts and emails a person logged on the lead
//   - calls: phone calls tied to the lead. An outbound call is a team member dialing; an inbound call counts once answered
//   - email_log: sent email to the lead's address, counted only when a person (an email address) sent it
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

const marksFor = (ids) => ids.map(() => '?').join(',');

// Calls tied to a lead. Outbound means a team member dialed; inbound counts only once someone answered it.
function callContacts(db, ids) {
  try {
    return db.prepare(`SELECT lead_id, direction, outcome, created_at FROM calls WHERE lead_id IN (${marksFor(ids)})`).all(...ids)
      .filter((c) => c.direction === 'Outbound' || ['Answered', 'Connected'].includes(c.outcome))
      .map((c) => ({ lead_id: c.lead_id, created_at: c.created_at }));
  } catch { return []; }
}

// Sent email to the lead's address (exact address in the recipient list), counted only when a person sent it.
function emailContacts(db, leads, ids) {
  let extra = [];
  try { extra = db.prepare(`SELECT lead_id, email FROM lead_emails WHERE lead_id IN (${marksFor(ids)})`).all(...ids); } catch { extra = []; }
  const out = [];
  for (const l of leads) {
    const addrs = [l.email, ...extra.filter((x) => x.lead_id === l.id).map((x) => x.email)]
      .map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
    for (const a of new Set(addrs)) {
      let mail = [];
      try {
        mail = db.prepare("SELECT to_addr, created_at, sent_by FROM email_log WHERE status='sent' AND lower(to_addr) LIKE ?").all('%' + a + '%');
      } catch { mail = []; }
      for (const m of mail) {
        const recipients = String(m.to_addr || '').toLowerCase().split(/[\s,;]+/);
        if (recipients.includes(a) && String(m.sent_by || '').includes('@')) out.push({ lead_id: l.id, created_at: m.created_at });
      }
    }
  }
  return out;
}

// Reads leads created in the window and finds each lead's first person contact across the three records.
function speedToLead(db, { days = 30, targetMinutes = 60 } = {}) {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  let leads;
  try {
    leads = db.prepare('SELECT id, created_at, kind, email FROM leads WHERE created_at >= ? ORDER BY created_at DESC').all(since);
  } catch { return summarize([], targetMinutes); }
  if (!leads.length) return summarize([], targetMinutes);
  const ids = leads.map((l) => l.id);
  let rows = [];
  try {
    rows = db.prepare(`SELECT lead_id, kind, actor, created_at FROM lead_activity WHERE lead_id IN (${marksFor(ids)}) ORDER BY created_at, id`).all(...ids);
  } catch { rows = []; }
  const contacts = [
    ...rows.filter(isPersonContact).map((r) => ({ lead_id: r.lead_id, created_at: r.created_at })),
    ...callContacts(db, ids),
    ...emailContacts(db, leads, ids),
  ].sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at));
  const firstContact = new Map();
  for (const c of contacts) if (!firstContact.has(c.lead_id)) firstContact.set(c.lead_id, c.created_at);
  const perLead = leads.map((l) => {
    const at = firstContact.get(l.id) || null;
    return { lead_id: l.id, created_at: l.created_at, first_contact_at: at, minutes: at ? minutesBetween(l.created_at, at) : null };
  });
  return summarize(perLead, targetMinutes);
}

module.exports = { speedToLead, summarize, isPersonContact, minutesBetween, median, CONTACT_KINDS };

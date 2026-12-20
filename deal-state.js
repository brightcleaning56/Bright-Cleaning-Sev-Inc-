'use strict';
// Where a lead or deal stands in the process, read from the records themselves: the lead, its outreach, the replies
// that came back, and its proposal (estimate) and how the customer has handled it. Read-only.
//
// Used in two places:
//  - automatic emails (intro and follow-up) ask automaticHold() first. If it returns a reason, the email is not sent and
//    the reason is recorded, so a person can act on it.
//  - the lead's "Where this stands" notice shows the same facts in plain words, with the steps done and the next step.

const DAY = 864e5;
const REPLY_HOLD_FOREVER = true;     // any reply from the customer holds automatic email: a person answers it
const VIEWED_RECENT_DAYS = 2;        // a proposal viewed this recently is not chased automatically

const when = t => t ? String(t).slice(0, 10) : null;
const daysSince = t => t ? Math.floor((Date.now() - Date.parse(t)) / DAY) : null;

// Reads the facts for one lead. Pure reads; the caller passes the db.
// Reads that tolerate an older schema: a missing table or column is treated as no records, never as an error that
// would stop an automatic email from being decided.
function rows(db, sql, ...args) {
  try { return db.prepare(sql).all(...args); } catch { return []; }
}
function facts(db, leadId) {
  const lead = (() => { try { return db.prepare('SELECT * FROM leads WHERE id=?').get(leadId); } catch { return null; } })();
  if (!lead) return null;
  lead.customer_id = lead.customer_id || null;
  const outreach = rows(db, "SELECT kind, summary, created_at, angle FROM lead_activity WHERE lead_id=? AND kind IN ('email_out','text_out','call_attempt','call','voicemail','meeting') AND summary NOT LIKE 'Text not sent%' ORDER BY created_at", leadId);
  const textIn = rows(db, "SELECT created_at AS at FROM lead_activity WHERE lead_id=? AND kind='text_in' ORDER BY created_at", leadId).map(r => r.at);
  const emailIn = lead.email
    ? rows(db, 'SELECT received_at AS at FROM ' + require('./mail-triage').personMail(db) + ' WHERE lead_id=? OR lower(from_addr)=lower(?) ORDER BY received_at', leadId, lead.email).map(r => r.at)
    : rows(db, 'SELECT received_at AS at FROM ' + require('./mail-triage').personMail(db) + ' WHERE lead_id=? ORDER BY received_at', leadId).map(r => r.at);
  const replies = [...textIn, ...emailIn].filter(Boolean).sort();
  const estimates = rows(db, 'SELECT id, status, proposal_total, sent_at, viewed_at, view_count, decided_at, version, root_id FROM estimates WHERE lead_id=? ORDER BY id DESC', leadId);
  // The latest proposal in the chain is the one that counts: a revision replaces the earlier version.
  const current = estimates.find(e => !['Withdrawn', 'Superseded'].includes(e.status)) || null;
  // Replies by email only reach the system through the connected Outlook inbox. Without it, a reply cannot be seen.
  const inbox = rows(db, "SELECT key FROM settings WHERE key='m365_token'").length > 0;
  return { lead, outreach, replies, estimates, current, inbox };
}

const STEPS = ['Lead received', 'Contacted', 'Proposal drafted', 'Proposal sent', 'Proposal viewed', 'Customer replied', 'Decided', 'Customer'];

// The state, with the holds and the plain-language summary.
function dealState(db, leadId) {
  const f = facts(db, leadId);
  if (!f) return null;
  const { lead, outreach, replies, current, inbox } = f;
  const cur = current || null;
  const sent = !!(cur && cur.sent_at || (cur && ['Sent', 'Viewed', 'Approved', 'Declined', 'Expired'].includes(cur.status)));
  const viewed = !!(cur && (cur.viewed_at || Number(cur.view_count) > 0));
  const lastReply = replies[replies.length - 1] || null;
  const decided = !!(cur && ['Approved', 'Declined', 'Expired'].includes(cur.status)) || !!lead.customer_id;

  const done = {
    'Lead received': true,
    'Contacted': outreach.length > 0 || lead.status !== 'New',
    'Proposal drafted': !!cur,
    'Proposal sent': sent,
    'Proposal viewed': viewed,
    'Customer replied': replies.length > 0,
    'Decided': decided,
    'Customer': !!lead.customer_id,
  };

  let stage;
  if (lead.customer_id || (cur && cur.status === 'Approved')) stage = 'Won';
  else if (cur && cur.status === 'Declined') stage = 'Lost';
  else if (cur && cur.status === 'Expired') stage = 'Expired';
  else if (replies.length) stage = 'Customer replied';
  else if (viewed) stage = 'Proposal viewed';
  else if (sent) stage = 'Proposal sent';
  else if (cur) stage = 'Proposal drafted';
  else if (outreach.length || lead.status !== 'New') stage = 'Contacted';
  else stage = 'New lead';

  // Holds: a reason here means automatic email must not go, and a person decides.
  const holds = [];
  if (decided && cur) holds.push(`The proposal was ${cur.status.toLowerCase()}${cur.decided_at ? ' on ' + when(cur.decided_at) : ''}. Automatic follow-up is off.`);
  else if (lead.customer_id) holds.push('This is already a customer. Automatic follow-up is off.');
  if (cur && sent && !decided) holds.push(`A proposal is open (${cur.status.toLowerCase()}, sent ${when(cur.sent_at) || 'recently'}${viewed ? ', viewed ' + (cur.view_count || 1) + ' time(s)' : ', not viewed yet'}). A generic follow-up would not fit it, so a person follows up.`);
  if (outreach.length && !inbox) holds.push('The company inbox is not connected, so replies to our emails cannot be seen. A person checks for replies before any automatic email.');
  if (replies.length && REPLY_HOLD_FOREVER) holds.push(`The customer replied on ${when(lastReply)}. A person answers the reply before any automatic email.`);
  if (['Won', 'Lost', 'Archived'].includes(lead.status)) holds.push(`The lead is ${lead.status}. No automatic email.`);

  // The plain-language summary: what has happened, and where it stands.
  const parts = [];
  parts.push(outreach.length ? `We have reached out ${outreach.length} time(s), last on ${when(outreach[outreach.length - 1].created_at)}.` : 'We have not reached out yet.');
  if (cur) parts.push(`Proposal ${cur.id} is ${cur.status.toLowerCase()}${cur.sent_at ? ', sent ' + when(cur.sent_at) : ''}${viewed ? ', and the customer has opened it ' + (cur.view_count || 1) + ' time(s), last ' + when(cur.viewed_at) : sent ? ', not opened yet' : ''}.`);
  if (replies.length) parts.push(`They replied on ${when(lastReply)}.`);
  const summary = parts.join(' ');

  let next;
  if (holds.length) next = 'A person acts next: ' + holds[0];
  else if (lead.follow_up_date) next = `An automatic check-in is allowed on ${lead.follow_up_date} if nothing changes.`;
  else next = 'No follow-up date is set. Set one, or the automatic check-in will not run.';

  return {
    lead_id: lead.id, stage, stage_position: STEPS.indexOf(stageStep(stage)) + 1,
    steps: STEPS.map(name => ({ name, done: !!done[name], current: name === stageStep(stage) })),
    facts: {
      outreach_count: outreach.length, last_outreach_at: outreach.length ? outreach[outreach.length - 1].created_at : null,
      replies: replies.length, last_reply_at: lastReply,
      proposal: cur ? { id: cur.id, status: cur.status, total: cur.proposal_total, sent_at: cur.sent_at, viewed_at: cur.viewed_at, view_count: cur.view_count || 0, decided_at: cur.decided_at, days_since_sent: daysSince(cur.sent_at) } : null,
      viewed_recently: !!(cur && cur.viewed_at && daysSince(cur.viewed_at) <= VIEWED_RECENT_DAYS),
    },
    holds: holds.map(reason => ({ reason })),
    automatic_allowed: holds.length === 0,
    summary, next_step: next,
    checked_at: new Date().toISOString(),
    note: 'Read from the lead, its outreach, the replies received, and its proposal. Read-only.',
  };
}

// The stage name, mapped to the step that is the current one in the steps list.
function stageStep(stage) {
  return ({
    'Won': 'Customer', 'Lost': 'Decided', 'Expired': 'Decided', 'Customer replied': 'Customer replied',
    'Proposal viewed': 'Proposal viewed', 'Proposal sent': 'Proposal sent', 'Proposal drafted': 'Proposal drafted',
    'Contacted': 'Contacted', 'New lead': 'Lead received',
  })[stage] || 'Lead received';
}

// The holds for an automatic email to this lead: null when it may go, otherwise the reason it must wait for a person.
function automaticHold(db, leadId) {
  const s = dealState(db, leadId);
  if (!s) return 'Lead not found.';
  return s.holds.length ? s.holds[0].reason : null;
}

// GET /api/admin/leads/:id/deal-status — the "Where this stands" notice for one lead. Read-only.
function mount(app, { db, auth, handle }) {
  app.get('/api/admin/leads/:id/deal-status', auth, (req, res) => handle(res, () => {
    const s = dealState(db, Number(req.params.id));
    if (!s) return res.status(404).json({ error: 'Lead not found.' });
    res.json(s);
  }));
}

module.exports = { mount, dealState, automaticHold, facts, STEPS, VIEWED_RECENT_DAYS };

// Lead history: who worked a lead, what happened, and when. It is append-only: the database refuses to
// change or delete a history entry, so nobody can quietly rewrite it.
//
// Recorded here: received, viewed, notes, emails, meetings, status changes, assignments, follow-ups, conversion.
// Read from their own records (not copied): calls (calls.lead_id) and estimates (estimates.lead_id).
//
// Accountability rule: opening a lead ('viewed') is recorded but is NOT counted as work. Only the meaningful kinds
// below count toward "last worked" and "days since contact".
const MEANINGFUL = ['note', 'email', 'meeting', 'status', 'follow_up', 'call', 'call_attempt', 'conversation', 'voicemail', 'text_out', 'text_in', 'estimate', 'converted'];
const READY = new WeakSet();

function init(db) {
  if (READY.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS lead_activity(
    id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
    detail TEXT, actor TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS lead_activity_lead ON lead_activity(lead_id, created_at);
    CREATE TRIGGER IF NOT EXISTS lead_activity_no_update BEFORE UPDATE ON lead_activity BEGIN SELECT RAISE(ABORT, 'Lead history cannot be changed.'); END;
    CREATE TRIGGER IF NOT EXISTS lead_activity_no_delete BEFORE DELETE ON lead_activity BEGIN SELECT RAISE(ABORT, 'Lead history cannot be deleted.'); END;`);
  try { db.exec('ALTER TABLE lead_activity ADD COLUMN angle TEXT'); } catch { /* already there */ }
  READY.add(db);
}

// The outreach angles or templates an owner can pick for a manual email or text. Anything else is stored as not tagged.
const ANGLES = ['Manual email', 'Manual text', 'Estimate follow-up', 'Introduction', 'Scheduling', 'Price question', 'Referral follow-up', 'AI intro email', 'AI follow-up email'];
const angleOf = v => ANGLES.includes(String(v || '').trim()) ? String(v).trim() : null;

// Outreach moves a brand-new lead out of "New": once we have reached out (a call, text, email, meeting,
// voicemail or conversation), it shows as "In Review" (the Contacting step), so it is not left looking untouched.
const OUTREACH = ['call', 'call_attempt', 'conversation', 'voicemail', 'text_out', 'email', 'email_out', 'meeting', 'no_answer'];
function advanceOnOutreach(db, leadId) {
  if (!Number(leadId)) return;
  db.prepare("UPDATE leads SET status='In Review' WHERE id=? AND status='New'").run(Number(leadId));
}

// Adds business days to a YYYY-MM-DD date, skipping Saturday and Sunday.
function addBusinessDays(day, n) {
  const d = new Date(String(day) + 'T12:00:00Z');
  let added = 0;
  while (added < n) { d.setUTCDate(d.getUTCDate() + 1); const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) added++; }
  return d.toISOString().slice(0, 10);
}

// Picks the follow-up date for a lead. Urgent leads (the AI read them as High priority) are due 2 business days out;
// everything else 3 business days out. To keep the work from piling onto one day, the date is the least-loaded day
// among the candidates: urgent leads choose between day 2 and day 3, the rest between day 3 and day 5.
function followUpPlan(db, lead, today) {
  let urgent = false;
  try { urgent = /^high$/i.test(String((JSON.parse(lead.ai || '{}') || {}).priority || '')); } catch { urgent = false; }
  const base = urgent ? 2 : 3, span = urgent ? 1 : 2;
  const candidates = [];
  for (let k = 0; k <= span; k++) candidates.push(addBusinessDays(today, base + k));
  const load = d => db.prepare("SELECT COUNT(*) n FROM leads WHERE follow_up_date=? AND status NOT IN ('Won','Lost','Archived')").get(d).n;
  let best = candidates[0], bestN = Infinity;
  for (const d of candidates) { const n = load(d); if (n < bestN) { best = d; bestN = n; } }
  return { date: best, urgent };
}

// Called whenever the system (or a person in the admin) emails a lead. It logs the email in the lead's history, moves a
// New lead to In Review, and sets a follow-up date so the lead comes back on its own. If a follow-up date is already set
// (a person chose it), that date is kept. The email has already gone out when this runs, so a failure here is logged
// and never reported as a failed send.
function markContacted(db, app, leadId, summary, actor, angle) {
  const n = Number(leadId);
  if (!n) return;
  try { record(db, n, 'email_out', summary, actor || 'System', undefined, undefined, angle); }
  catch (e) { console.error('lead history not saved:', e.message); }
  scheduleAfterOutreach(db, app, n, summary, actor);
}

// Sets the next follow-up for a lead after any outreach (email, text or call) when no follow-up date is set yet.
// A date a person already chose is kept. Used by every outreach path so no send leaves a lead without a next step.
function scheduleAfterOutreach(db, app, leadId, summary, actor) {
  const n = Number(leadId);
  if (!n) return;
  try {
    const lead = db.prepare('SELECT id, status, follow_up_date, ai FROM leads WHERE id=?').get(n);
    const touch = app && app.locals && app.locals.touchLead;
    if (touch && lead && !lead.follow_up_date && !['Won', 'Lost', 'Archived'].includes(lead.status)) {
      const plan = followUpPlan(db, lead, require('./bizdate').today());
      touch(n, plan.date, 'Follow up after: ' + String(summary).slice(0, 200), actor || 'System');
    }
  } catch (e) { console.error('lead follow-up not set:', e.message); }
}

// Records one entry. actor is the signed-in person's email, or 'System'.
function record(db, leadId, kind, summary, actor, detail, at, angle) {
  if (OUTREACH.includes(kind)) advanceOnOutreach(db, leadId);
  init(db);
  if (!Number(leadId)) return;
  db.prepare('INSERT INTO lead_activity(lead_id, kind, summary, detail, actor, created_at, angle) VALUES(?,?,?,?,?,?,?)')
    .run(Number(leadId), kind, String(summary || '').slice(0, 500), detail ? String(detail).slice(0, 2000) : null, actor || 'System', at || new Date().toISOString(), angleOf(angle));
}

// The full history of a lead, oldest first, with the summary fields the screen needs.
function timeline(db, lead, today, opts) {
  // Customer-link entries (previous and new customer IDs, the decision and who made it) are shown to Owner and Manager only.
  const showLinks = !!(opts && opts.customerLinks);
  init(db);
  // Email sent from the lead's own compose box is stored as 'email_out'; it shows as an email like the rest.
  const recorded = db.prepare('SELECT id, kind, summary, detail, actor, created_at FROM lead_activity WHERE lead_id=? ORDER BY created_at, id').all(lead.id)
    .map(r => ({ ...r, kind: r.kind === 'email_out' ? 'email' : r.kind, source: 'history' }))
    .filter(r => showLinks || r.kind !== 'customer_link')
    // A converted entry names the customer number ("Converted to customer #3"). Owner and Manager keep it; others see "customer".
    .map(r => showLinks || r.kind !== 'converted' ? r : { ...r, summary: String(r.summary || '').replace(/customer #\d+/i, 'customer') });
  const calls = db.prepare("SELECT id, direction, outcome, summary, contact_name, created_at FROM calls WHERE lead_id=?").all(lead.id)
    .map(c => ({ id: 'call-' + c.id, kind: 'call', summary: `${c.direction || ''} call: ${c.outcome || 'logged'}`.trim(), detail: c.summary || null, actor: 'Call log', created_at: c.created_at, source: 'call', outcome: c.outcome || null }));
  const estimates = db.prepare('SELECT id, version, status, proposal_total, created_at FROM estimates WHERE lead_id=?').all(lead.id)
    .map(e => ({ id: 'estimate-' + e.id, kind: 'estimate', summary: `Estimate #${e.id} (${e.status || 'draft'}) $${Number(e.proposal_total || 0).toFixed(2)}`, detail: null, actor: 'Estimates', created_at: e.created_at, source: 'estimate' }));
  // Emails are matched by address, because the mail log does not record which lead an email was about.
  // Mail sent before the sender was recorded shows "Email Center" as the sender.
  const address = String(lead.email || '').trim().toLowerCase();
  // Every address on the lead (main and extra), so mail to a second address also shows. A send to several
  // recipients is stored as one comma-separated list, so the match looks inside that list too.
  let addrs = address ? [address] : [];
  try { addrs = addrs.concat(db.prepare('SELECT email FROM lead_emails WHERE lead_id=?').all(lead.id).map(x => String(x.email || '').trim().toLowerCase())); } catch { /* no extra addresses table yet */ }
  addrs = [...new Set(addrs.filter(Boolean))];
  const sentById = new Map();
  for (const a of addrs) {
    try {
      for (const m of db.prepare("SELECT id, subject, status, created_at, sent_by FROM email_log WHERE status='sent' AND (lower(to_addr)=? OR lower(to_addr) LIKE ?) ORDER BY created_at").all(a, '%' + a + '%'))
        sentById.set(m.id, m);
    } catch { /* mail log unavailable */ }
  }
  let sent = [...sentById.values()].sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)));
  // The lead's own send is already in history as an email; do not list the same send twice.
  const loggedHere = recorded.filter(e => e.kind === 'email');
  sent = sent.filter(m => !loggedHere.some(e => String(e.summary).includes(m.subject || '') && Math.abs(Date.parse(e.created_at) - Date.parse(m.created_at)) < 300000));
  let received = [];
  try { received = db.prepare('SELECT id, subject, received_at AS created_at FROM ' + require('./mail-triage').personMail(db) + ' WHERE lead_id=? OR (? <> \'\' AND lower(from_addr)=?) ORDER BY received_at').all(lead.id, address, address); } catch { received = []; }
  const emails = [
    ...sent.map(m => ({ id: 'email-out-' + m.id, kind: 'email', summary: 'Email sent: ' + (m.subject || '(no subject)'), detail: null, actor: m.sent_by || 'Email Center', created_at: m.created_at, source: 'email' })),
    ...received.map(m => ({ id: 'email-in-' + m.id, kind: 'email_in', summary: 'Email received: ' + (m.subject || '(no subject)'), detail: null, actor: 'Customer', created_at: m.received_at, source: 'email' }))
  ];
  const entries = [...recorded, ...calls, ...estimates, ...emails].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const meaningful = entries.filter(e => MEANINGFUL.includes(e.kind));
  const last = meaningful[meaningful.length - 1] || null;
  const lastAt = last ? last.created_at : null;
  const days = lastAt ? Math.floor((Date.parse(today + 'T23:59:59Z') - Date.parse(lastAt)) / 86400000) : null;
  const open = !['Won', 'Lost', 'Archived', 'converted'].includes(lead.status) && !lead.customer_id;
  const overdue = !!(open && lead.follow_up_date && lead.follow_up_date < today);
  // What the team has actually recorded. A call attempt is not a conversation: only a logged conversation, or a call
  // that was answered, counts as one. Promises and objections are shown only when someone wrote them down.
  const isConv = e => e.kind === 'conversation' || (e.kind === 'call' && ['Answered', 'Connected'].includes(e.outcome));
  const isAttempt = e => e.kind === 'call_attempt' || e.kind === 'call';
  const isVm = e => e.kind === 'voicemail' || (e.kind === 'call' && /voicemail/i.test(String(e.outcome || '')));
  const conversations = entries.filter(isConv);
  const lastConv = conversations[conversations.length - 1] || null;
  const attempts = entries.filter(isAttempt).length;
  let next = null;
  if (!entries.length) next = 'Make the first contact.';
  else if (open && overdue) next = 'The follow-up is overdue: contact the lead today.';
  else if (open && attempts > 0 && !conversations.length) next = 'No conversation yet. Try again at another time, or send a short email.';
  else if (open && lead.follow_up_date) next = 'Next follow-up on ' + lead.follow_up_date + '.';
  else if (open) next = 'Set the next follow-up date.';
  const briefing = {
    source_entries: entries.length, attempts, conversations: conversations.length, voicemails: entries.filter(isVm).length,
    emails_sent: entries.filter(e => e.kind === 'email').length,
    last_conversation: lastConv ? { at: lastConv.created_at, text: lastConv.summary, detail: lastConv.detail || null, by: lastConv.actor } : null,
    notes: entries.filter(e => e.kind === 'note').slice(-3).map(e => ({ at: e.created_at, text: e.summary, detail: e.detail || null, by: e.actor })),
    next_action: next,
    note: 'Built only from the records logged for this lead. Nothing is inferred. Promises and objections appear only if someone wrote them down.'
  };
  return {
    briefing,
    lead: {
      id: lead.id, status: lead.status, assignee_person_id: lead.assignee_person_id ?? null, assigned_name: lead.assignee_person_id != null ? require('./people').displayName(db, lead.assignee_person_id) : null,
      follow_up_date: lead.follow_up_date || null, follow_up_overdue: overdue,
      last_activity_at: lastAt, last_worked_by: last ? last.actor : null, days_since_contact: days,
      no_work_yet: !last
    },
    entries
  };
}

// Mounts the lead history routes. touchLead (from leadstage) creates follow-up tasks in Today's Work.
function mount(app, { db, auth, roleOf, touchLead, logAction }) {
  init(db);
  const today = () => require('./bizdate').today();
  const who = req => (req.user && req.user.email) || 'Unknown';
  const canSeeLinks = req => ['owner', 'manager'].includes(roleOf(req.user && req.user.email));

  app.get('/api/admin/leads/:id/activity', auth, (req, res) => {
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    // Opening the lead is recorded once per person per hour; it is not counted as work.
    const recent = db.prepare("SELECT 1 FROM lead_activity WHERE lead_id=? AND kind='viewed' AND actor=? AND created_at > ? LIMIT 1").get(lead.id, who(req), new Date(Date.now() - 3600000).toISOString());
    if (!recent) record(db, lead.id, 'viewed', `Opened by ${who(req)}`, who(req));
    if (!db.prepare("SELECT 1 FROM lead_activity WHERE lead_id=? AND kind='received' LIMIT 1").get(lead.id)) record(db, lead.id, 'received', 'Lead received', 'System', null, lead.created_at);
    res.json(timeline(db, lead, today(), { customerLinks: canSeeLinks(req) }));
  });

  // Manual entries: a note, an email you sent, or a meeting. Each is stamped with who wrote it and when.
  app.post('/api/admin/leads/:id/activity', auth, (req, res) => {
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    const b = req.body || {};
    const kind = ['note', 'email', 'meeting', 'call_attempt', 'conversation', 'voicemail', 'text_out'].includes(b.kind) ? b.kind : null;
    const summary = String(b.summary || '').trim();
    if (!kind) return res.status(400).json({ error: 'Choose what happened: a note, email, meeting, call attempt, voicemail or conversation.' });
    if (summary.length < 3) return res.status(400).json({ error: 'Describe what happened (a few words).' });
    record(db, lead.id, kind, summary.slice(0, 500), who(req), b.detail ? String(b.detail) : null);
    if (b.follow_up_date && /^\d{4}-\d{2}-\d{2}$/.test(b.follow_up_date) && touchLead) touchLead(lead.id, b.follow_up_date, 'Next step: ' + summary.slice(0, 200), who(req));
    logAction && logAction(req, 'logged ' + kind, 'lead', lead.id, summary.slice(0, 200));
    res.json(timeline(db, db.prepare('SELECT * FROM leads WHERE id=?').get(lead.id), today(), { customerLinks: canSeeLinks(req) }));
  });
}

module.exports = { ANGLES, angleOf, mount, record, timeline, MEANINGFUL, advanceOnOutreach, markContacted, scheduleAfterOutreach, addBusinessDays, followUpPlan };

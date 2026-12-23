const { schedInterval } = require('./sched-guard');
const { CALL_OUTCOMES } = require('./call-outcomes');
// Lead stages and follow-ups. A lead is in exactly one stage:
//   new        nobody has touched it yet
//   worked     someone added a note, changed the status, called it, or sent a reply
//   waiting    questions or a reply have gone to the customer; waiting for them
//   followup   a follow-up date is set; hidden from the open list until that date, and a task is created in Issues & tasks
//   converted  it is now a customer (still linked to its quotes)
//   done       won, lost or archived
// Stage changes are made by the system at each action, so nobody has to remember to update them.
const FOLLOW_ROLES = ['owner', 'manager', 'staff', 'sales'];

module.exports = function (app, { db, auth, logAction, clean, roleOf, ops }) {
  const WE = require('./work-engine');
  // The start-up jobs below read leads.ai (through followUpPlan). This module mounts before ai.js, which adds that
  // column, so on a fresh database the column must be added here first. Same guarded ALTER as ai.js; a no-op after that.
  if (!db.prepare('PRAGMA table_info(leads)').all().some(c => c.name === 'ai')) db.exec('ALTER TABLE leads ADD COLUMN ai TEXT');
  const cols = db.prepare('PRAGMA table_info(leads)').all().map(c => c.name);
  for (const [c, t] of [['stage', "TEXT NOT NULL DEFAULT 'new'"], ['follow_up_date', 'TEXT'], ['follow_up_note', 'TEXT'], ['follow_up_issue_id', 'INTEGER'], ['customer_id', 'INTEGER'], ['intake', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE leads ADD COLUMN ${c} ${t}`);
  }
  // Where each lead came from. 'website' = they filled in a form; 'inbound_call' = they called us; 'portal' = a customer
  // sent it from the client portal; 'outbound' = staff added this contact to reach out to. The AI uses this to write the right email.
  if (!db.prepare('PRAGMA table_info(leads)').all().some(c => c.name === 'origin')) db.exec('ALTER TABLE leads ADD COLUMN origin TEXT');
  db.exec(`CREATE TRIGGER IF NOT EXISTS leads_origin_set AFTER INSERT ON leads WHEN NEW.origin IS NULL BEGIN
    UPDATE leads SET origin = CASE
      WHEN NEW.details LIKE 'Source: Phone call%' THEN 'inbound_call'
      WHEN NEW.details LIKE 'Source: client portal%' THEN 'portal'
      WHEN NEW.intake IS NOT NULL THEN 'website'
      ELSE 'outbound' END WHERE id = NEW.id;
  END`);
  // Leads from before this change: same rules.
  db.exec(`UPDATE leads SET origin = CASE
      WHEN details LIKE 'Source: Phone call%' THEN 'inbound_call'
      WHEN details LIKE 'Source: client portal%' THEN 'portal'
      WHEN intake IS NOT NULL THEN 'website'
      ELSE 'outbound' END WHERE origin IS NULL`);

  // Contact-form messages were filed as 'added by staff' before origins were set on insert. The audit log records each one.
  try { db.exec("UPDATE leads SET origin='website' WHERE origin='outbound' AND id IN (SELECT entity_id FROM audit_log WHERE entity='contact message' AND action='received')"); } catch { /* audit log not present yet */ }

  try { db.exec("UPDATE leads SET origin='api' WHERE origin='website' AND intake LIKE 'API: %'"); } catch { /* leads table not ready */ }

  // One-time backfill for leads that existed before stages: anything touched is "worked", closed ones are "done".
  if (!cols.includes('stage')) {
    db.exec(`UPDATE leads SET stage = CASE
      WHEN status IN ('Won','Lost','Archived') THEN 'done'
      WHEN status <> 'New' OR (notes IS NOT NULL AND notes <> '') THEN 'worked'
      ELSE 'new' END`);
  }

  const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));

  // Recalculates a lead's stage from its state (used after notes, status, bulk or follow-up changes).
  const recompute = id => db.prepare(`UPDATE leads SET stage = CASE
      WHEN status IN ('Lost','Archived') THEN 'done'
      WHEN customer_id IS NOT NULL THEN 'converted'
      WHEN status = 'Won' THEN 'done'
      WHEN follow_up_date IS NOT NULL AND follow_up_date <> '' THEN 'followup'
      WHEN stage = 'waiting' THEN 'waiting'
      ELSE 'worked' END WHERE id=?`).run(Number(id));
  // Marks a lead as waiting on the customer (a reply or questions were emailed).
  const setWaiting = id => db.prepare(`UPDATE leads SET stage = 'waiting' WHERE id=? AND stage NOT IN ('done','followup')`).run(Number(id));
  app.locals.recomputeLeadStage = recompute;
  app.locals.setLeadWaiting = setWaiting;

  // One place that sets a follow-up: the lead leaves the open list until the date, and one task shows in Issues & tasks.
  // Any earlier follow-up task for this lead is closed, so there is never more than one.
  const scheduleFollowUp = (lead, date, note, who) => {
    const t = new Date().toISOString();
    WE.leadSchedule(db, lead.id, date, who || 'admin'); // the work queue's next step follows the same date
    // A lead's follow-up lives in the lead and its next step on the work queue. It is not copied into Issues & tasks.
    if (lead.follow_up_issue_id) db.prepare("UPDATE customer_issues SET status='Closed', resolved_at=?, updated_at=? WHERE id=?").run(t, t, lead.follow_up_issue_id);
    db.prepare('UPDATE leads SET follow_up_date=?, follow_up_note=?, follow_up_issue_id=NULL, updated_at=? WHERE id=?').run(date, note, t, lead.id);
    // Scheduling the next step means the last step was done: a New lead moves to In Review. It comes back on the due date.
    require('./leadlog').advanceOnOutreach(db, lead.id);
    recompute(lead.id);
    return null;
  };
  // Once: lead follow-up tasks copied into Issues & tasks before this change are closed; the lead's queue carries them now.
  try {
    db.exec('CREATE TABLE IF NOT EXISTS app_migrations(name TEXT PRIMARY KEY, at TEXT NOT NULL)');
    const done = db.prepare("SELECT 1 FROM app_migrations WHERE name='lead_follow_up_tasks_closed'").get();
    if (!done && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='customer_issues'").get()) {
      const t = new Date().toISOString();
      const n = db.prepare(`UPDATE customer_issues SET status='Closed', resolved_at=?, updated_at=?, resolution=? WHERE type='follow_up' AND title LIKE 'Follow up: %' AND status NOT IN ('Resolved','Verified','Closed')`)
        .run(t, t, 'Moved to the lead next-step queue').changes;
      db.prepare("INSERT INTO app_migrations(name,at) VALUES('lead_follow_up_tasks_closed',?)").run(t);
      if (n) console.log(`Lead follow-up tasks moved to the lead queue: ${n} closed.`);
    }
  } catch (e) { console.error('lead follow-up task clean-up failed:', e.message); }
  // Once: every open New lead with no next step gets one, due the next business day, so the work queue picks it up.
  // The lead's status is NOT changed: nobody has contacted it yet, so it stays New until someone does.
  try {
    const done = db.prepare("SELECT 1 FROM app_migrations WHERE name='new_leads_next_step'").get();
    if (!done) {
      const t = new Date().toISOString();
      const due = require('./leadlog').addBusinessDays(require('./bizdate').today(), 1);
      const rows = db.prepare("SELECT id FROM leads WHERE status='New' AND customer_id IS NULL AND (follow_up_date IS NULL OR follow_up_date='')").all();
      for (const r of rows) {
        WE.leadSchedule(db, r.id, due, 'system');
        db.prepare("UPDATE leads SET follow_up_date=?, follow_up_note=?, updated_at=? WHERE id=?").run(due, 'First contact', t, r.id);
        recompute(r.id);
      }
      db.prepare("INSERT INTO app_migrations(name,at) VALUES('new_leads_next_step',?)").run(t);
      if (rows.length) console.log(`New leads given a next step: ${rows.length}, due ${due}.`);
    }
  } catch (e) { console.error('new lead next-step set-up failed:', e.message); }
  // Once: the first set-up put every New lead on the same day. Spread them: urgent leads 2 business days out, the rest 3 to 5.
  try {
    const done = db.prepare("SELECT 1 FROM app_migrations WHERE name='new_leads_spread_v2'").get();
    if (!done) {
      const t = new Date().toISOString(), today = require('./bizdate').today();
      const lp = require('./leadlog');
      // Only touch leads still on the date the first set-up gave them. A date a person changed is kept.
      const first = db.prepare("SELECT at FROM app_migrations WHERE name='new_leads_next_step'").get();
      const firstDue = first ? lp.addBusinessDays(require('./bizdate').today(new Date(first.at)), 1) : null;
      const rows = firstDue
        ? db.prepare("SELECT id, ai FROM leads WHERE status='New' AND customer_id IS NULL AND follow_up_note='First contact' AND follow_up_date=?").all(firstDue)
        : [];
      for (const r of rows) {
        const plan = lp.followUpPlan(db, r, today);
        WE.leadSchedule(db, r.id, plan.date, 'system');
        db.prepare("UPDATE leads SET follow_up_date=?, updated_at=? WHERE id=?").run(plan.date, t, r.id);
        recompute(r.id);
      }
      db.prepare("INSERT INTO app_migrations(name,at) VALUES('new_leads_spread_v2',?)").run(t);
      if (rows.length) console.log(`New lead next steps spread across days: ${rows.length}.`);
    }
  } catch (e) { console.error('new lead next-step spread failed:', e.message); }
  // Once: a New lead whose follow-up date has already passed was never picked up. Give it a new date the same way.
  // It stays New: nobody has reached it yet.
  try {
    const done = db.prepare("SELECT 1 FROM app_migrations WHERE name='new_leads_overdue_v1'").get();
    if (!done) {
      const t = new Date().toISOString(), today = require('./bizdate').today();
      const lp = require('./leadlog');
      const rows = db.prepare("SELECT id, ai FROM leads WHERE status='New' AND customer_id IS NULL AND follow_up_date IS NOT NULL AND follow_up_date <> '' AND follow_up_date < ?").all(today);
      for (const r of rows) {
        const plan = lp.followUpPlan(db, r, today);
        WE.leadSchedule(db, r.id, plan.date, 'system');
        db.prepare("UPDATE leads SET follow_up_date=?, follow_up_note=?, updated_at=? WHERE id=?").run(plan.date, 'Overdue: rescheduled', t, r.id);
        recompute(r.id);
      }
      db.prepare("INSERT INTO app_migrations(name,at) VALUES('new_leads_overdue_v1',?)").run(t);
      if (rows.length) console.log(`Overdue New leads given a new follow-up date: ${rows.length}.`);
    }
  } catch (e) { console.error('overdue New lead set-up failed:', e.message); }
  // One place that clears a follow-up: the lead returns to its normal stage and its task is closed.
  const clearFollowUp = (lead, who) => {
    const t = new Date().toISOString();
    WE.leadCancel(db, lead.id, 'Next step cleared', who || 'system');
    if (lead.follow_up_issue_id) db.prepare("UPDATE customer_issues SET status='Closed', resolved_at=?, updated_at=? WHERE id=?").run(t, t, lead.follow_up_issue_id);
    db.prepare('UPDATE leads SET follow_up_date=NULL, follow_up_note=NULL, follow_up_issue_id=NULL, updated_at=? WHERE id=?').run(t, lead.id);
    recompute(lead.id);
  };

  // Any call, reply or callback touches the lead ("new" becomes "worked"). A follow-up date from a call uses the same
  // follow-up as the lead drawer, so it hides the lead and creates the task.
  // opts.defaultIfMissing: when the lead has no follow-up yet, schedule one (the same spread rule as an emailed lead).
  // Used by outreach a person or the system makes (dialing, callbacks, logged calls with no date), so the lead comes back.
  const touchLead = (id, followUp, note, who, opts) => {
    const n = Number(id); if (!n) return;
    const t = new Date().toISOString();
    db.prepare("UPDATE leads SET stage = CASE WHEN stage = 'new' THEN 'worked' ELSE stage END, updated_at=? WHERE id=? AND status NOT IN ('Won','Lost','Archived')").run(t, n);
    // A call, reply or callback is outreach: a New lead shows as In Review, the same as a logged call attempt.
    require('./leadlog').advanceOnOutreach(db, n);
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(n);
    if (lead && validDate(followUp) && lead.follow_up_date !== followUp) scheduleFollowUp(lead, followUp, clean(note, 300) || 'Follow up after a call', who);
    else if (lead && !validDate(followUp) && opts && opts.defaultIfMissing && !lead.follow_up_date && !['Won', 'Lost', 'Archived'].includes(lead.status)) {
      const plan = require('./leadlog').followUpPlan(db, lead, require('./bizdate').today());
      scheduleFollowUp(lead, plan.date, clean(note, 300) || 'Follow up after a call', who);
    }
    else recompute(n);
  };
  // Clearing a call's follow-up clears the lead's follow-up too, but only when it is the same date (so a later follow-up is kept).
  const clearIfSameDate = (id, date) => {
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(id));
    if (lead && lead.follow_up_date && lead.follow_up_date === date) clearFollowUp(lead);
  };
  app.locals.touchLead = touchLead;
  app.locals.clearLeadFollowUpIfSameDate = clearIfSameDate;

  // Turn a lead into a customer. The customer is matched on email or company first, so the same business is never listed twice.
  // The lead keeps its quote history and stays linked; it moves to "converted" and leaves the open list.
  app.post('/api/admin/leads/:id/convert', auth, (req, res) => {
    if (!FOLLOW_ROLES.includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot convert leads.' });
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    if (lead.customer_id) return res.json({ ok: true, customer_id: lead.customer_id, already: true });
    if (!ops || !ops.upsertCustomer) return res.status(500).json({ error: 'Customer records are not available right now.' });
    const cid = ops.upsertCustomer({ name: lead.contact_name, company: lead.company, email: lead.email, phone: lead.phone, address: lead.address }, 'converted lead #' + lead.id);
    if (!cid) return res.status(400).json({ error: 'Add a name, company, email or phone to the lead before converting it.' });
    // Converting an open lead means the business is now a customer, so the lead is marked Won. Lost and Archived leads keep their status.
    db.prepare("UPDATE leads SET customer_id=?, status=CASE WHEN status IN ('New','In Review','Site Walkthrough','Proposal in Progress','Proposal Sent') THEN 'Won' ELSE status END, updated_at=? WHERE id=?").run(cid, new Date().toISOString(), lead.id);
    recompute(lead.id);
    require('./leadlog').record(db, lead.id, 'converted', 'Converted to customer #' + cid, (req.user && req.user.email) || 'admin');
    logAction(req, 'converted lead to customer', 'lead', lead.id, `customer #${cid}`);
    res.json({ ok: true, customer_id: cid });
  });

  // Set a follow-up from the lead drawer.
  app.post('/api/admin/leads/:id/follow-up', auth, (req, res) => {
    if (!FOLLOW_ROLES.includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot schedule follow-ups.' });
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    const b = req.body || {};
    if (!validDate(b.date)) return res.status(400).json({ error: 'Choose a follow-up date.' });
    const note = clean(b.note, 500) || 'Follow up on this lead';
    const issueId = scheduleFollowUp(lead, b.date, note, (req.user && req.user.email) || 'admin');
    require('./leadlog').record(db, lead.id, 'follow_up', 'Follow-up set for ' + b.date + ': ' + note, (req.user && req.user.email) || 'admin');
    logAction(req, 'scheduled follow-up', 'lead', lead.id, `${b.date}: ${note}`);
    res.json({ ok: true, issue_id: issueId });
  });

  // Clear a follow-up from the lead drawer.
  app.delete('/api/admin/leads/:id/follow-up', auth, (req, res) => {
    if (!FOLLOW_ROLES.includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot change follow-ups.' });
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    clearFollowUp(lead, (req.user && req.user.email) || 'admin');
    logAction(req, 'cleared follow-up', 'lead', lead.id, '');
    res.json({ ok: true });
  });

  // Next step from the work queue: complete it (note required), or put it on hold until a date (what for, and when).
  app.post('/api/admin/leads/:id/work', auth, (req, res) => {
    if (!FOLLOW_ROLES.includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot change follow-ups.' });
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    const b = req.body || {}, action = clean(b.action, 30), who = (req.user && req.user.email) || 'admin';
    try {
      if (action === 'complete') {
        const note = clean(b.note, 2000);
        if (!note) return res.status(400).json({ error: 'To complete this next step, add a completion note.' });
        // Every completion records what happened. The outcome uses the seven call outcomes; "no_answer" is the older name.
        let outcome = clean(b.outcome, 40);
        if (outcome === 'no_answer') outcome = 'No Answer';
        const LEAD_OUTCOMES = [...CALL_OUTCOMES, 'Not Interested'];
        if (!LEAD_OUTCOMES.includes(outcome)) return res.status(400).json({ error: 'Choose what happened: ' + LEAD_OUTCOMES.join(', ') + '.' });
        // Connected and No Answer do not need a date typed here (No Answer follows the cadence below). Every other outcome needs the next step's date.
        const date = clean(b.date, 10);
        if (!['Connected', 'No Answer', 'Not Interested'].includes(outcome) && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Choose the next follow-up date (YYYY-MM-DD) for this outcome.' });
        // An attempt that got no answer follows the no-answer cadence (lead-sequence.js) instead of the generic rule.
        const noAnswer = outcome === 'No Answer';
        const seq = noAnswer ? require('./lead-sequence') : null;
        const plan = noAnswer ? seq.planNoAnswer(db, lead.id, require('./bizdate').today()) : null;
        if (WE.activeLeadItem(db, lead.id)) WE.leadComplete(db, lead.id, note, who);
        clearFollowUp(lead, who);
        require('./leadlog').record(db, lead.id, 'next_step_done', `${outcome}: ${note}`, who);
        // Not interested closes the lead by its recorded outcome: it leaves Needs Attention and the open lists.
        if (outcome === 'Not Interested') db.prepare("UPDATE leads SET status='Lost', stage='done', updated_at=? WHERE id=?").run(new Date().toISOString(), lead.id);
        if (noAnswer) {
          require('./leadlog').record(db, lead.id, 'no_answer', `No answer (attempt ${plan.attempt} of ${seq.MAX_ATTEMPTS}): ${note.slice(0, 300)}`, who);
          if (plan.date) scheduleFollowUp(lead, plan.date, `No answer, try again (attempt ${plan.attempt + 1} of ${seq.MAX_ATTEMPTS})`, who);
          else require('./leadlog').record(db, lead.id, 'sequence_exhausted', `No answer after ${plan.attempt} attempts. No new date set; a manager decides the next step.`, who);
        } else if (date) {
          scheduleFollowUp(lead, date, `${outcome}: ${note.slice(0, 200)}`, who);
        }
        logAction(req, 'completed next step', 'lead', lead.id, `${outcome}: ${note.slice(0, 180)}`);
      } else if (action === 'wait' || action === 'waiting') {
        const waitingOn = clean(b.waiting_on, 300);
        if (!waitingOn) return res.status(400).json({ error: 'Say what the lead is waiting on (what, or who).' });
        WE.leadWait(db, lead.id, waitingOn, b.date, who);
        setWaiting(lead.id);
        scheduleFollowUp(lead, b.date, 'Waiting on: ' + waitingOn, who);
        logAction(req, 'waiting on next step', 'lead', lead.id, `${waitingOn}, ${b.date}`);
      } else return res.status(400).json({ error: 'Unknown lead action.' });
    } catch (e) { return res.status(400).json({ error: e.message }); }
    res.json({ ok: true });
  });

  // ---------- Follow-ups that keep moving ----------
  // Every open lead should have a next step date. A lead with no date, or whose date has passed, gets a new date 3 to 5
  // business days out (2 when the AI priority is High), spread across days so one day does not pile up. A note already
  // on the lead (for example "Waiting on: ...") is kept. This only moves the lead to the day it is due for a person to act.
  // It does not email the customer.
  const runFollowUps = () => {
    const today = require('./bizdate').today();
    const lp = require('./leadlog');
    const rows = db.prepare(`SELECT id, ai, follow_up_date, follow_up_note FROM leads
      WHERE customer_id IS NULL AND status NOT IN ('Won','Lost','Archived') AND stage NOT IN ('done','converted')
        AND (follow_up_date IS NULL OR follow_up_date = '' OR follow_up_date < ?)`).all(today);
    const t = new Date().toISOString();
    let done = 0;
    for (const r of rows) {
      try {
        const plan = lp.followUpPlan(db, r, today);
        const note = String(r.follow_up_note || '').trim() ? r.follow_up_note : (r.follow_up_date ? 'Follow-up due: rescheduled' : 'Follow-up scheduled');
        WE.leadSchedule(db, r.id, plan.date, 'system');
        db.prepare('UPDATE leads SET follow_up_date=?, follow_up_note=?, updated_at=? WHERE id=?').run(plan.date, note, t, r.id);
        recompute(r.id);
        done++;
      } catch (e) { console.error('follow-up not scheduled for lead', r.id + ':', e.message); }
    }
    return done;
  };
  app.locals.runFollowUps = runFollowUps;
  // Once a day (the first time the server sees a new business day), then hourly checks for the day change.
  const dailyFollowUps = () => {
    const name = 'followups_daily:' + require('./bizdate').today();
    if (db.prepare('SELECT 1 FROM app_migrations WHERE name=?').get(name)) return 0;
    const n = runFollowUps();
    db.prepare('INSERT INTO app_migrations(name,at) VALUES(?,?)').run(name, new Date().toISOString());
    if (n) console.log(`Follow-ups scheduled for open leads: ${n}.`);
    return n;
  };
  try { dailyFollowUps(); } catch (e) { console.error('daily follow-ups failed:', e.message); }
  const followUpTimer = schedInterval(() => { try { dailyFollowUps(); } catch (e) { console.error('daily follow-ups failed:', e.message); } }, 60 * 60e3);
  followUpTimer.unref();

  // Once: the two bunched days (Dec 11 and Dec 14, 2026: 89 leads each) are spread over the next 3 to 7 business days.
  // Each lead goes to the least-loaded of those days. A lead with a "Waiting on" note keeps its date.
  try {
    const name = 'followups_spread_dec2026_v1';
    if (!db.prepare('SELECT 1 FROM app_migrations WHERE name=?').get(name)) {
      const lp = require('./leadlog'), today = require('./bizdate').today(), t = new Date().toISOString();
      const rows = db.prepare(`SELECT id, ai, follow_up_date, follow_up_note FROM leads
        WHERE customer_id IS NULL AND status NOT IN ('Won','Lost','Archived') AND stage NOT IN ('done','converted')
          AND follow_up_date IN ('2026-12-11','2026-12-14') AND COALESCE(follow_up_note,'') NOT LIKE 'Waiting on:%'`).all();
      const load = d => db.prepare("SELECT COUNT(*) n FROM leads WHERE follow_up_date=? AND status NOT IN ('Won','Lost','Archived')").get(d).n;
      for (const r of rows) {
        let urgent = false;
        try { urgent = /^high$/i.test(String((JSON.parse(r.ai || '{}') || {}).priority || '')); } catch { urgent = false; }
        const days = []; for (let k = urgent ? 2 : 3; k <= (urgent ? 4 : 7); k++) days.push(lp.addBusinessDays(today, k));
        let best = days[0], bestN = Infinity;
        for (const d of days) { const n = load(d); if (n < bestN) { best = d; bestN = n; } }
        WE.leadSchedule(db, r.id, best, 'system');
        db.prepare('UPDATE leads SET follow_up_date=?, follow_up_note=?, updated_at=? WHERE id=?').run(best, r.follow_up_note && r.follow_up_note.trim() ? r.follow_up_note : 'Follow-up spread', t, r.id);
        recompute(r.id);
      }
      db.prepare('INSERT INTO app_migrations(name,at) VALUES(?,?)').run(name, t);
      if (rows.length) console.log(`Bunched follow-ups spread across business days: ${rows.length}.`);
    }
  } catch (e) { console.error('follow-up spread failed:', e.message); }
  // Once: the 64-a-day block (Dec 15 to 22, 2026) from the first spread is spread over 10 business days (3 to 12; urgent 2 to 11).
  try {
    const name = 'followups_spread_dec2026_v2';
    if (!db.prepare('SELECT 1 FROM app_migrations WHERE name=?').get(name)) {
      const lp = require('./leadlog'), today = require('./bizdate').today(), t = new Date().toISOString();
      const rows = db.prepare(`SELECT id, ai, follow_up_date, follow_up_note FROM leads
        WHERE customer_id IS NULL AND status NOT IN ('Won','Lost','Archived') AND stage NOT IN ('done','converted')
          AND follow_up_date BETWEEN '2026-12-15' AND '2026-12-22' AND COALESCE(follow_up_note,'') NOT LIKE 'Waiting on:%'`).all();
      const load = d => db.prepare("SELECT COUNT(*) n FROM leads WHERE follow_up_date=? AND status NOT IN ('Won','Lost','Archived')").get(d).n;
      for (const r of rows) {
        let urgent = false;
        try { urgent = /^high$/i.test(String((JSON.parse(r.ai || '{}') || {}).priority || '')); } catch { urgent = false; }
        const days = []; for (let k = urgent ? 2 : 3; k <= (urgent ? 11 : 12); k++) days.push(lp.addBusinessDays(today, k));
        let best = days[0], bestN = Infinity;
        for (const d of days) { const n = load(d); if (n < bestN) { best = d; bestN = n; } }
        WE.leadSchedule(db, r.id, best, 'system');
        db.prepare('UPDATE leads SET follow_up_date=?, updated_at=? WHERE id=?').run(best, t, r.id);
        recompute(r.id);
      }
      db.prepare('INSERT INTO app_migrations(name,at) VALUES(?,?)').run(name, t);
      if (rows.length) console.log(`Follow-ups re-spread over 10 business days: ${rows.length}.`);
    }
  } catch (e) { console.error('follow-up re-spread failed:', e.message); }

  // Runs the follow-up pass now (the same pass the daily job runs). Returns how many leads were given a date.
  app.post('/api/admin/leads/follow-ups/run', auth, (req, res) => {
    if (!FOLLOW_ROLES.includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot change follow-ups.' });
    try { const n = runFollowUps(); logAction(req, 'scheduled follow-ups', 'lead', 0, `${n} leads`); res.json({ scheduled: n }); }
    catch (e) { console.error('follow-up run failed:', e.message); res.status(500).json({ error: 'Could not schedule follow-ups. Try again.' }); }
  });
};

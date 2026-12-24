// Unified daily work queue. It does not copy or hide records: it reads the existing emails, calls, leads and tasks,
// and sorts each one into a view by its next action and date. Full history stays in each module.
//
// Buckets (the same names for every department):
//   new        needs a first look or a next action
//   missed     missed call that still needs action (calls only)
//   today      due today
//   overdue    due before today and not finished
//   waiting    waiting on the customer or a third party
//   scheduled  due after today; stays out of Today until its date
//   completed  finished (emails handled, calls handled, tasks resolved)
//   closed     lead lost, archived or converted
// Dates use the business time zone (BUSINESS_TZ), via bizdate.js.
const { today: bizToday, TZ } = require('./bizdate');

const DEPTS = ['emails', 'calls', 'leads', 'tasks', 'sent', 'messages', 'inspections', 'invoices', 'estimates', 'maintenance', 'work'];
const MISSED = ['Missed', 'Voicemail', 'No answer', 'No-answer', 'No Answer', 'Left Voicemail'];
const ISSUE_CLOSED = ['Resolved', 'Verified', 'Closed'];
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));
const nowIso = () => new Date().toISOString();

// Pure: decides the bucket for one item from its own dates and states. Exported for tests.
function dateBucket(due, today) {
  if (!validDate(due)) return null;
  if (due > today) return 'scheduled';
  if (due === today) return 'today';
  return 'overdue';
}

// [start, end) of a business day in the business time zone, as UTC ISO strings.
function dayBounds(d, tz = TZ) {
  const probe = new Date(d + 'T12:00:00Z');
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(probe).map(x => [x.type, x.value]));
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - probe.getTime();
  const start = Date.parse(d + 'T00:00:00Z') - offset;
  return [new Date(start).toISOString(), new Date(start + 86400000).toISOString()];
}

// A client conversation: needs a reply, waiting on the customer, follow-up date, or answered.
function messageBucket(r, today) {
  if (r.status === 'Closed') return 'closed';
  if (r.needs_reply) return 'new';
  if (r.status === 'Waiting on customer') return 'waiting';
  if (r.follow_up_date) return r.follow_up_date < today ? 'overdue' : r.follow_up_date === today ? 'today' : 'scheduled';
  return 'completed';
}

function emailBucket(row, state, today, now) {
  if (state && state.status === 'completed') return 'completed';
  if (state && state.status === 'waiting') return 'waiting';
  if (state && state.snooze_until && state.snooze_until > now) return 'scheduled';
  if (state && validDate(state.follow_up_date)) return dateBucket(state.follow_up_date, today);
  return 'new';
}

function callBucket(row, today) {
  if (row.follow_up_done === 1 || row.handled_at) return 'completed';
  // Our own outbound calls create no to-do: a call we placed is history. Only a follow-up a person scheduled (handling Callback or Waiting) shows.
  // The follow-up date that the dialer sets after a missed or unanswered call is not a scheduled follow-up.
  // A callback the person asked for is a to-do with its date, even on a call we placed. It closes when handled.
  if (row.direction === 'Outbound' && row.outcome === 'Callback Requested' && validDate(row.follow_up_date)) return dateBucket(row.follow_up_date, today);
  if (row.direction === 'Outbound') {
    if (row.handling === 'Waiting') return 'waiting';
    if (row.handling === 'Callback' && validDate(row.follow_up_date)) return dateBucket(row.follow_up_date, today);
    return 'completed';
  }
  if (validDate(row.follow_up_date)) return dateBucket(row.follow_up_date, today);
  if (row.handling === 'Waiting') return 'waiting';
  if (MISSED.includes(row.outcome)) return 'missed';
  return 'new';
}

// Every active lead needs a next step: a due follow-up, an open step on the work engine, or a waiting check-back.
// A lead still awaiting its first contact already has that step, so it is not flagged again here.
function leadNeedsNextStep(row, bucket, hasStep) {
  if (['converted', 'closed'].includes(bucket)) return false;
  if (bucket === 'contact_today' || bucket === 'overdue') return false;
  return !hasStep;
}

// Leads. "contact_today" = never contacted and received today; an untouched lead from an earlier day is "overdue".
// Qualified = a site walkthrough or proposal is in progress. Converted = now a customer (or won). Lost/archived = closed.
function leadBucket(row, today, bizDayOf) {
  // A Won lead whose conversion is not yet confirmed stays in Needs Attention: the sales responsibility is still open.
  if (row.conv_open) return 'new';
  if (row.stage === 'converted' || row.customer_id || row.status === 'Won') return 'converted';
  if (row.status === 'Lost' || row.status === 'Archived' || row.stage === 'done') return 'closed';
  if (row.stage === 'followup' && validDate(row.follow_up_date)) return dateBucket(row.follow_up_date, today);
  if (row.stage === 'waiting') return 'waiting';
  if (['Site Walkthrough', 'Proposal in Progress', 'Proposal Sent'].includes(row.status)) return 'qualified';
  if (row.stage === 'new') return bizDayOf(row.created_at) === today ? 'contact_today' : 'overdue';
  return 'new';
}

// Business-day date (YYYY-MM-DD) of an ISO timestamp.
const bizDayOf = iso => {
  const d = new Date(iso);
  return isNaN(d) ? '' : new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
};

// A missed call is escalated once nobody has returned it within the threshold (minutes; default 60, set MISSED_CALL_ESCALATE_MINUTES).
const ESCALATE_MIN = Number(process.env.MISSED_CALL_ESCALATE_MINUTES) || 60;
function isEscalated(row, nowMs = Date.now(), minutes = ESCALATE_MIN) {
  return MISSED.includes(row.outcome) && !row.handled_at && row.follow_up_done !== 1 && !validDate(row.follow_up_date)
    && row.handling !== 'Waiting' && Date.parse(row.created_at) < nowMs - minutes * 60000;
}

function taskBucket(row, today) {
  if (ISSUE_CLOSED.includes(row.status)) return 'completed';
  if (validDate(row.due_date)) return dateBucket(row.due_date, today);
  return 'new';
}

module.exports = function (app, { db, auth, logAction, clean, getMailer }) {
  require('./email-match').ensureSchema(db);
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_state(message_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open', follow_up_date TEXT,
    snooze_until TEXT, assigned_to TEXT, note TEXT, updated_by TEXT, updated_at TEXT NOT NULL)`);
  for (const [t, c] of [['calls', 'assigned_to'], ['calls', 'handled_at'], ['calls', 'handled_by'], ['leads', 'assigned_to'], ['customer_issues', 'assigned_to'], ['inbox_state', 'task_id'], ['inbox_state', 'project_id']]) {
    if (!cols(t).includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT`);
  }
  const today = () => bizToday();
  // Mail triage: classify mail that arrived before triage existed (once; later mail is classed on arrival).
  try { require('./mail-triage').backfill(db); } catch (e) { console.error('mail triage backfill failed', e.message); }

  // ---- Items, sorted into buckets ----
  let viewerFinance = false; // set by the queue routes before they build a list
  let viewerSales = false, viewerEmail = ''; // sales see only the proposals they created or were assigned

  // The creator as an owner, only when that address is a staff user (a shared inbox is never an owner).
  function staffEmailOf(email) {
    const em = String(email || '').trim().toLowerCase();
    if (!em) return null;
    const row = db.prepare('SELECT email FROM admin_users WHERE lower(email)=?').get(em);
    return row ? row.email.toLowerCase() : null;
  }

  function items(dept) {
    const t = today(), now = nowIso();
    if (dept === 'emails') {
      // The state of each email comes from the work engine (one lifecycle for all work). Project links stay on the email's own record.
      const WE = require('./work-engine'), MT = require('./mail-triage');
      const suggest = MT.suggestions(db);
      // Automated and marketing mail never reaches the queue (it stays in the record; see mail-triage.js).
      // Archived mail (Email Center) leaves the queue. Same table and columns as emailcenter.js, created here too so the queue works on its own.
      db.exec('CREATE TABLE IF NOT EXISTS email_archive(key TEXT PRIMARY KEY, archived_at TEXT NOT NULL, archived_by TEXT)');
      return db.prepare(`SELECT m.id, m.from_name, m.from_addr, m.subject, m.preview, m.received_at, m.lead_id, m.customer_id, m.web_link, m.triage_role,
          (SELECT project_id FROM inbox_state WHERE message_id = m.id) AS project_id
        FROM inbox_messages m
        WHERE m.from_addr NOT LIKE '%@brightclean.net' AND COALESCE(m.triage, 'person') = 'person'
          AND NOT EXISTS (SELECT 1 FROM email_archive a WHERE a.key = 'in-' || m.id)
        ORDER BY m.received_at DESC LIMIT 1000`).all().map(r => {
          const st = WE.emailState(db, r.id);
          const sug = r.triage_role && suggest[r.triage_role] ? { role: r.triage_role, email: suggest[r.triage_role].email, name: suggest[r.triage_role].name } : null;
          return {
            dept, id: r.id, title: r.subject || '(no subject)', who: r.from_name || r.from_addr, when: r.received_at,
            assigned_to: st ? st.assigned_to : null, lead_id: r.lead_id, customer_id: r.customer_id, project_id: r.project_id || null,
            due: st && st.follow_up_date ? st.follow_up_date : null, web_link: r.web_link || null,
            suggested: st && st.assigned_to ? null : sug,
            bucket: emailBucket(r, st, t, now), note: st ? st.note : null
          };
        });
    }
    if (dept === 'sent') {
      // Outgoing emails. A reply from the same address after sending means the email is answered.
      // Handled by a person (Mark handled) or answered by the customer: both finish the item.
      return db.prepare(`SELECT e.id, e.to_addr, e.subject, e.status, e.error, e.created_at, e.handled_at, e.handled_by,
          (SELECT MIN(m.received_at) FROM ${require('./mail-triage').personMail(db)} m WHERE LOWER(m.from_addr) = LOWER(e.to_addr) AND m.received_at > e.created_at) AS replied_at
        FROM email_log e ORDER BY e.created_at DESC LIMIT 1000`).all().map(r => {
          const done = !!r.handled_at || !!r.replied_at;
          return {
            dept, id: r.id, title: r.subject || '(no subject)', who: r.to_addr || '', when: r.created_at,
            assigned_to: null, lead_id: null, customer_id: null, due: null,
            // Only a failed send needs us. A sent email is history: it is Completed (Replied, Handled, or Sent with no to-do).
            bucket: r.status === 'failed' && !r.handled_at ? 'new' : 'completed',
            note: r.handled_at ? 'Handled' + (r.handled_by ? ' by ' + r.handled_by : '') : r.replied_at ? 'Replied' : r.status === 'failed' ? (r.error || 'Not delivered') : 'Sent, no to-do'
          };
        });
    }
    if (dept === 'calls') {
      const WE = require('./work-engine');
      return db.prepare(`SELECT id, direction, phone, contact_name, company, customer_id, lead_id, outcome, handling, summary, follow_up_date, follow_up_done,
          assigned_to, handled_at, created_at FROM calls ORDER BY created_at DESC LIMIT 1000`).all().map(r => {
          // A call with a work item takes its state from the engine; a call without one keeps the rules it always had.
          const st = WE.callState(db, r.id);
          let bucket, due = r.follow_up_date || null, owner = r.assigned_to;
          if (st) {
            due = st.due; owner = st.assigned_to;
            const finished = st.item_status === 'completed' || st.item_status === 'cancelled';
            // An outbound call's follow-up that the system seeded from the dialer (created_by migration) is not a person's to-do.
            const dialerSeeded = r.direction === 'Outbound' && st.created_by === 'migration' && st.item_status !== 'waiting';
            bucket = finished || dialerSeeded ? 'completed' : st.item_status === 'waiting' ? 'waiting' : validDate(due) ? dateBucket(due, t) : (MISSED.includes(r.outcome) ? 'missed' : 'new');
          } else bucket = callBucket(r, t);
          return {
            dept, id: r.id, title: `${r.direction || 'Call'} · ${r.outcome || ''}`.trim(), who: r.contact_name || r.company || r.phone || 'Unknown caller',
            when: r.created_at, assigned_to: owner, lead_id: r.lead_id, customer_id: r.customer_id, due: due || null,
            bucket, note: r.summary || '', escalated: bucket === 'missed' && Date.parse(r.created_at) < Date.now() - ESCALATE_MIN * 60000
          };
        });
    }
    if (dept === 'leads') {
      return db.prepare(`SELECT id, kind, contact_name, company, email, phone, status, stage, follow_up_date, follow_up_note, customer_id, assigned_to, created_at,
          (SELECT COUNT(*) FROM lead_conversions c WHERE c.lead_id = leads.id AND c.status <> 'done') AS conv_open
          FROM leads WHERE status <> 'Archived' ORDER BY COALESCE(follow_up_date,'9999'), id DESC LIMIT 1000`).all().map(r => {
          // A lead's next step comes from the work engine when it has one. Converted and closed leads keep their own state.
          const st = require('./work-engine').leadState(db, r.id);
          let bucket = leadBucket(r, t, bizDayOf), due = r.follow_up_date || null;
          if (st && !['converted', 'closed'].includes(bucket)) {
            due = st.due;
            if (st.item_status === 'waiting') bucket = 'waiting';
            else if (validDate(st.due)) bucket = dateBucket(st.due, t);
          }
          return {
            dept, id: r.id, stage: r.status, title: r.company || r.contact_name || `Lead #${r.id}`, who: r.contact_name || r.email || r.phone || '', when: r.created_at,
            assigned_to: r.assigned_to, lead_id: r.id, customer_id: r.customer_id, due: due || null,
            bucket, note: r.follow_up_note || '', needs_next_action: leadNeedsNextStep(r, bucket, !!st || validDate(r.follow_up_date))
          };
        });
    }
    if (dept === 'maintenance') return require('./maintenance').queueRows(db, t);
    // Every engine work item whose kind has no department of its own (project tasks, general tasks, and any future kind).
    if (dept === 'work') return require('./work-engine').queueRowsOutside(db, t);
    if (dept === 'estimates') {
      // Proposals: owners and managers see every one; sales see the ones they created or were assigned. Set by the route before this runs.
      if (!viewerFinance && !viewerSales) return [];
      // Open proposals: drafts to send, and sent ones waiting on the customer. Nothing here prices, sends or approves.
      const WE = require('./work-engine');
      const open = db.prepare("SELECT id, customer_name, company, project_name, status, created_at, sent_at, created_by FROM estimates WHERE status IN ('Draft','Ready','Sent','Viewed') ORDER BY id DESC LIMIT 500").all();
      // Every open proposal gets its follow-up item once: owned by its creator when that is a staff user, and due after it is sent.
      for (const r of open) WE.ensureEstimateWork(db, r, staffEmailOf(r.created_by));
      // An item left on an estimate that is no longer open is finished (the estimate's own status is the source of truth).
      const openIds = new Set(open.map(x => x.id));
      for (const a of db.prepare("SELECT DISTINCT ref_id FROM work_items WHERE kind='estimate' AND ref_type='estimate' AND status IN ('open','in_progress','waiting')").all()) {
        if (openIds.has(a.ref_id)) continue;
        const e = db.prepare('SELECT status FROM estimates WHERE id=?').get(a.ref_id);
        if (!e || !WE.ESTIMATE_OPEN.includes(e.status)) WE.closeEstimateWork(db, a.ref_id, 'No longer open', 'system');
      }
      const byName = require('./mail-triage').nameMap(db);
      return open.filter(r => viewerFinance || r.created_by === viewerEmail || (WE.estState(db, r.id) || {}).assigned_to === viewerEmail).map(r => {
        const st = WE.estState(db, r.id);
        const due = (st && st.due) || null;
        const bucket = st && st.item_status === 'waiting' ? 'waiting' : validDate(due) ? dateBucket(due, t) : (r.status === 'Draft' || r.status === 'Ready') ? 'new' : 'waiting';
        return { dept, id: r.id, title: `Proposal #${r.id} · ${r.project_name || r.customer_name || r.company || ''}`, who: r.customer_name || r.company || '',
          when: r.created_at, assigned_to: st ? st.assigned_to : null, lead_id: null, customer_id: null, due, bucket, note: (r.created_by ? r.status + ' · by ' + (byName[String(r.created_by).toLowerCase()] || r.created_by) : r.status) + (WE.estStaleDays(r) != null ? ' · Stale: ' + WE.estStaleDays(r) + ' days since it was created' : ''), status: r.status };
      });
    }
    if (dept === 'invoices') {
      // Unpaid invoices and their follow-up. Owner and manager only (set by the route before this runs).
      if (!viewerFinance) return [];
      const WE = require('./work-engine'), R = require('./receivables');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='invoices'").get()) return [];
      const rows = db.prepare(`SELECT id, invoice_number, customer_name, company, status, due_date, issue_date, created_at FROM invoices WHERE status NOT IN ('Draft') ORDER BY id DESC LIMIT 1000`).all();
      const out = [];
      for (const r of rows) {
        const owed = R.invoiceBalance(db, r.id).owed;
        const finished = !(owed > 0.005) || r.status === 'Void';
        const st = WE.invoiceState(db, r.id);
        // Paid or void invoices need no follow-up: close any open item (the invoice's balance is the source of truth).
        if (finished) { if (st) WE.closeInvoiceWork(db, r.id, finished && r.status === 'Void' ? 'Invoice void' : 'Paid in full', 'system'); continue; }
        const due = (st && st.due) || r.due_date || null;
        const bucket = st && st.item_status === 'waiting' ? 'waiting' : validDate(due) ? dateBucket(due, t) : 'new';
        out.push({ dept, id: r.id, title: `${r.invoice_number || 'Invoice #' + r.id}${r.customer_name || r.company ? ' · ' + (r.customer_name || r.company) : ''}`,
          who: r.company || r.customer_name || '', when: r.created_at, assigned_to: st ? st.assigned_to : null, lead_id: null, customer_id: null,
          due: due || null, bucket, note: `Owed ${owed.toFixed(2)} · ${r.status || ''}`, status: r.status });
      }
      // Drafts made when a project completed: ready to review and send (nothing is sent by the queue).
      for (const r of db.prepare(`SELECT i.id, i.invoice_number, i.customer_name, i.company, i.amount, i.created_at, p.name AS project_name FROM invoices i JOIN projects p ON p.id = i.project_id WHERE i.status = 'Draft' AND p.status = 'Completed' ORDER BY i.id DESC`).all()) {
        out.push({ dept, id: r.id, title: `${r.invoice_number || 'Invoice #' + r.id}${r.customer_name || r.company ? ' · ' + (r.customer_name || r.company) : ''}`,
          who: r.project_name || r.company || '', when: r.created_at, assigned_to: null, lead_id: null, customer_id: null, due: null,
          bucket: 'ready', note: `Ready to bill · $${Number(r.amount || 0).toFixed(2)} · open the invoice to review and send`, status: 'Draft' });
      }
      return out;
    }
    if (dept === 'inspections') {
      // Inspections with work left: signing, corrective work, reinspection or customer acceptance. Finished ones are Completed.
      const WE = require('./work-engine');
      return db.prepare(`SELECT id, area, status, date, inspector, itype, customer_id, project_id, score, passed, created_at FROM inspections
          ORDER BY id DESC LIMIT 1000`).all().map(r => {
          const open = WE.INSPECTION_OPEN.includes(r.status);
          const st = open ? WE.inspState(db, r.id) : null;
          const due = (st && st.due) || null, owner = st ? st.assigned_to : null;
          let bucket = !open ? 'completed' : (r.status === 'Corrective action' || r.status === 'Awaiting customer') ? 'waiting'
            : validDate(due) ? dateBucket(due, t) : 'new';
          return { dept, id: r.id, title: r.area || `Inspection #${r.id}`, who: r.itype || '', when: r.created_at, assigned_to: owner,
            lead_id: null, customer_id: r.customer_id || null, due, bucket, note: r.status || '', status: r.status };
        });
    }
    if (dept === 'tasks') {
      // Follow-up tasks that belong to a lead or call are shown on that record, not twice.
      const WE = require('./work-engine');
      return db.prepare(`SELECT i.id, i.type, i.title, i.status, i.priority, i.assigned_to, i.due_date, i.customer_id, i.created_at
          FROM customer_issues i
          WHERE i.id NOT IN (SELECT follow_up_issue_id FROM leads WHERE follow_up_issue_id IS NOT NULL)
            AND i.id NOT IN (SELECT callback_issue_id FROM calls WHERE callback_issue_id IS NOT NULL)
            AND NOT (i.type='follow_up' AND i.title LIKE 'Follow up: %')
          ORDER BY COALESCE(NULLIF(i.due_date,''),'9999'), i.id DESC LIMIT 1000`).all().map(r => {
          // A task's queue state comes from its work item when it has one; the task's own status still decides when it is finished.
          const st = WE.issueState(db, r.id);
          let bucket = taskBucket(r, t), due = r.due_date || null, owner = r.assigned_to;
          if (st && !ISSUE_CLOSED.includes(r.status)) {
            due = st.due || due; owner = st.assigned_to;
            if (st.item_status === 'waiting') bucket = 'waiting';
            else if (validDate(st.due)) bucket = dateBucket(st.due, t);
          }
          const cust = r.customer_id ? db.prepare('SELECT name, company FROM customers WHERE id=?').get(r.customer_id) : null;
          return { dept, id: r.id, title: r.title, who: cust ? (cust.company || cust.name || '') : '', when: r.created_at, assigned_to: owner, lead_id: null, customer_id: r.customer_id,
            due: due || null, bucket, priority: r.priority };
        });
    }
    if (dept === 'messages') {
      const inbox = require('./clientmsgs').inbox;
      const WE = require('./work-engine');
      return inbox().map(r => {
        // A conversation's owner, date and waiting state come from its work item when it has one; a new message still needs a reply.
        const st = WE.convState(db, r.key);
        let bucket = messageBucket(r, t), due = r.follow_up_date || null, owner = r.owner || null;
        if (st && r.status !== 'Closed') {
          due = st.due || due; owner = st.assigned_to || null;
          // Waiting on the customer takes the conversation out of Needs reply. A message from the customer after the wait was set brings it back.
          const waitingNow = st.item_status === 'waiting' && !(r.last_dir === 'in' && String(r.last_at) > String(st.updated_at));
          if (waitingNow) bucket = 'waiting';
          else if (!r.needs_reply) bucket = validDate(st.due) ? dateBucket(st.due, t) : bucket;
        }
        return {
          dept, id: r.key, title: r.company ? r.type + ' · ' + r.company : r.type, who: r.name, when: r.last_at,
          assigned_to: owner, lead_id: r.key.startsWith('lead:') ? Number(r.key.slice(5)) : null,
          customer_id: r.key.startsWith('cust:') ? Number(r.key.slice(5)) : null, due,
          bucket, note: (r.needs_reply ? 'Needs reply: ' : '') + (r.last_text || '')
        };
      });
    }
    throw new Error('unknown department');
  }

  // Sort: overdue first, then today, new, waiting, scheduled, then history.
  const ORDER = { overdue: 0, contact_today: 1, today: 1, missed: 2, new: 3, waiting: 4, qualified: 5, scheduled: 6, converted: 7, completed: 8, closed: 9 };
  // Escalated missed calls first, then by bucket, then by due date.
  const sortItems = list => list.sort((a, b) => (b.escalated ? 1 : 0) - (a.escalated ? 1 : 0) || (ORDER[a.bucket] ?? 99) - (ORDER[b.bucket] ?? 99) || String(a.due || '9999').localeCompare(String(b.due || '9999')));

  // Who may see money on the queue: the owner and managers. Set synchronously before the queue is built.
  // Sent emails: a person can mark one handled (for example a test email or one that needs no reply), or reopen it.
  try { db.exec('ALTER TABLE email_log ADD COLUMN handled_at TEXT'); } catch (e) { /* already there */ }
  try { db.exec('ALTER TABLE email_log ADD COLUMN handled_by TEXT'); } catch (e) { /* already there */ }
  app.post('/api/admin/work-queue/sent/:id/work', auth, (req, res) => {
    const id = Number(req.params.id), action = String((req.body || {}).action || ''), who = (req.user && req.user.email) || 'admin';
    const row = db.prepare('SELECT id FROM email_log WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (action === 'handle') db.prepare('UPDATE email_log SET handled_at=?, handled_by=? WHERE id=?').run(new Date().toISOString(), who, id);
    else if (action === 'reopen') db.prepare('UPDATE email_log SET handled_at=NULL, handled_by=NULL WHERE id=?').run(id);
    else return res.status(400).json({ error: 'Unknown sent action.' });
    logAction(req, action === 'handle' ? 'marked handled' : 'reopened', 'sent email', id, '');
    res.json({ ok: true });
  });
  // Who is looking: owners and managers see everything; sales see their own proposals.
  const roleOfViewer = req => { const em = String((req.user && req.user.email) || '').toLowerCase(); if (process.env.ADMIN_EMAIL && em === String(process.env.ADMIN_EMAIL).toLowerCase()) return 'owner'; const row = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(em); return (row && row.role) || 'staff'; };
  function setViewer(req) { viewerEmail = String((req.user && req.user.email) || '').toLowerCase(); const role = roleOfViewer(req); viewerFinance = ['owner', 'manager'].includes(role); viewerSales = role === 'sales'; }
  const financeViewer = req => { const em = String((req.user && req.user.email) || '').toLowerCase(); if (process.env.ADMIN_EMAIL && em === String(process.env.ADMIN_EMAIL).toLowerCase()) return true; const row = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(em); return !!row && ['owner', 'manager'].includes(row.role); };

  app.get('/api/admin/work-queue', auth, (req, res) => {
    const dept = String(req.query.dept || 'tasks');
    // 'all' is the mixed list: every department the viewer may see, in one queue.
    setViewer(req);
    if (dept === 'invoices' && !viewerFinance) return res.status(403).json({ error: 'Only an owner or manager can see invoices on the work queue.' });
    if (dept === 'estimates' && !viewerFinance && !viewerSales) return res.status(403).json({ error: 'Only owners, managers and sales can see proposals on the work queue.' });
    if (dept !== 'all' && !DEPTS.includes(dept)) return res.status(400).json({ error: 'Unknown department.' });
    const bucket = req.query.bucket ? String(req.query.bucket) : null;
    const assignee = req.query.assigned_to ? String(req.query.assigned_to) : null;
    const viewable = DEPTS.filter(k => (k !== 'invoices' || viewerFinance) && (k !== 'estimates' || viewerFinance || viewerSales));
    let list = dept === 'all' ? viewable.flatMap(k => items(k).map(x => ({ ...x, dept: x.dept || k }))) : items(dept);
    if (bucket && bucket !== 'all') list = list.filter(x => x.bucket === bucket);
    const priority = req.query.priority ? String(req.query.priority) : null;
    if (priority && (dept === 'tasks' || dept === 'all')) list = list.filter(x => x.dept !== 'tasks' || String(x.priority || '').toLowerCase() === priority.toLowerCase());
    if (assignee === 'unassigned') list = list.filter(x => !x.assigned_to);
    else if (assignee) list = list.filter(x => x.assigned_to === assignee);
    // View only: show the items due on one day. The buckets and counts still follow today.
    const dueOn = req.query.due_on ? String(req.query.due_on) : null;
    if (dueOn && validDate(dueOn)) list = list.filter(x => x.due === dueOn);
    // Owners show as names on the queue; the stored owner stays the staff email the work item uses.
    const names = require('./mail-triage').nameMap(db);
    res.json({ dept, bucket: bucket || 'all', today: today(), timezone: TZ, items: sortItems(list).slice(0, 500).map(x => x.assigned_to ? { ...x, assigned_name: names[String(x.assigned_to).toLowerCase()] || x.assigned_to } : x) });
  });

  // Work detail for the Today's work popup: one queue item as the list shows it, its contact, and its saved notes.
  // Same visibility rules as the list route. Notes are kept here, on the work queue, and never change the record itself.
  db.exec(`CREATE TABLE IF NOT EXISTS work_queue_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, dept TEXT NOT NULL, ref_id TEXT NOT NULL, body TEXT NOT NULL, by_user TEXT, created_at TEXT NOT NULL)`);
  const contactOf = (dept, row) => {
    let c = null;
    if (row.lead_id) c = db.prepare('SELECT contact_name AS name, company, email, phone FROM leads WHERE id=?').get(row.lead_id);
    if (!c && dept === 'leads') c = db.prepare('SELECT contact_name AS name, company, email, phone FROM leads WHERE id=?').get(row.id);
    if (!c && row.customer_id) c = db.prepare('SELECT name, company, email, phone FROM customers WHERE id=?').get(row.customer_id);
    if (!c && dept === 'emails' && row.from_addr) c = { name: row.from_name || '', company: '', email: row.from_addr, phone: '' };
    return c ? { name: c.name || '', company: c.company || '', email: c.email || '', phone: c.phone || '' } : null;
  };
  app.get('/api/admin/work-queue/detail', auth, (req, res) => {
    const dept = String(req.query.dept || '');
    const id = String(req.query.id || '');
    setViewer(req);
    if (!DEPTS.includes(dept)) return res.status(400).json({ error: 'Unknown department.' });
    if (dept === 'invoices' && !viewerFinance) return res.status(403).json({ error: 'Only an owner or manager can see invoices on the work queue.' });
    if (dept === 'estimates' && !viewerFinance && !viewerSales) return res.status(403).json({ error: 'Only owners, managers and sales can see proposals on the work queue.' });
    const row = items(dept).find(x => String(x.id) === id);
    if (!row) return res.status(404).json({ error: 'That item is no longer on the work queue.' });
    const names = require('./mail-triage').nameMap(db);
    const item = { ...row, dept, assigned_name: row.assigned_to ? (names[String(row.assigned_to).toLowerCase()] || row.assigned_to) : null };
    // A task that came from a call must be finished with a call outcome.
    if (dept === 'tasks') item.from_call = !!db.prepare('SELECT 1 FROM calls WHERE callback_issue_id=?').get(Number(id));
    const notes = db.prepare('SELECT id, body, by_user, created_at FROM work_queue_notes WHERE dept=? AND ref_id=? ORDER BY id DESC LIMIT 200').all(dept, id);
    res.json({ item, contact: contactOf(dept, { ...row, id: row.id }), notes });
  });
  // Full timeline for a work item's contact: lead history, calls, texts, emails, task changes and notes, newest first.
  app.get('/api/admin/work-queue/timeline', auth, (req, res) => {
    const dept = String(req.query.dept || '');
    const id = String(req.query.id || '');
    setViewer(req);
    if (!DEPTS.includes(dept)) return res.status(400).json({ error: 'Unknown department.' });
    const row = items(dept).find(x => String(x.id) === id);
    if (!row) return res.status(404).json({ error: 'That item is no longer on the work queue.' });
    const out = [];
    const add = (at, kind, summary, detail, who) => out.push({ at: at || '', kind, summary: summary || '', detail: detail || '', actor: who || '' });
    const leadId = dept === 'leads' ? Number(id) : (row.lead_id ? Number(row.lead_id) : null);
    const custId = row.customer_id ? Number(row.customer_id) : null;
    // Addresses this contact uses, so their emails show even when they were not linked by id.
    const addrs = new Set();
    if (leadId) { const l = db.prepare('SELECT email FROM leads WHERE id=?').get(leadId); if (l && l.email) addrs.add(String(l.email).toLowerCase()); }
    if (custId) { const c = db.prepare('SELECT email FROM customers WHERE id=?').get(custId); if (c && c.email) addrs.add(String(c.email).toLowerCase()); }
    if (row.email) addrs.add(String(row.email).toLowerCase());
    if (leadId) for (const r of db.prepare('SELECT email FROM lead_emails WHERE lead_id=?').all(leadId)) { if (r.email) addrs.add(String(r.email).toLowerCase()); }
    const addrList = [...addrs];
    if (leadId) for (const e of db.prepare('SELECT created_at, kind, summary, detail, actor FROM lead_activity WHERE lead_id=? ORDER BY id DESC LIMIT 300').all(leadId)) add(e.created_at, e.kind, e.summary, e.detail, e.actor);
    if (leadId || custId) {
      for (const c of db.prepare('SELECT created_at, direction, outcome, purpose, summary, contact_name FROM calls WHERE (lead_id=? AND ?) OR (customer_id=? AND ?) ORDER BY id DESC LIMIT 300').all(leadId || 0, leadId ? 1 : 0, custId || 0, custId ? 1 : 0))
        add(c.created_at, 'call', (c.direction || 'Call') + ' call: ' + (c.outcome || 'no outcome'), [c.purpose, c.summary].filter(Boolean).join(' · '), c.contact_name || '');
    }
    if (custId) {
      try { for (const m of db.prepare('SELECT created_at, body, status, created_by FROM sms_messages WHERE customer_id=? ORDER BY id DESC LIMIT 300').all(custId)) add(m.created_at, 'text', 'Text (' + (m.status || 'sent') + ')', m.body, m.created_by); } catch { /* texts not set up on this database */ }
    }
    if (addrList.length) {
      const q = addrList.map(() => '?').join(',');
      for (const e of db.prepare(`SELECT created_at, to_addr, subject, body, status, error FROM email_log WHERE LOWER(to_addr) IN (${q}) ORDER BY id DESC LIMIT 300`).all(...addrList))
        add(e.created_at, 'email', 'Email to ' + e.to_addr + ' (' + (e.status || 'sent') + ')', [e.subject, e.error ? 'Not sent: ' + e.error : ''].filter(Boolean).join(' · '), '');
    }
    if (dept === 'tasks') {
      try { for (const c of db.prepare('SELECT created_at, body, author FROM issue_comments WHERE issue_id=? ORDER BY id DESC LIMIT 300').all(Number(id))) add(c.created_at, 'comment', 'Comment', c.body, c.author); } catch { /* no comments table yet */ }
      const wi = db.prepare("SELECT id FROM work_items WHERE ref_type='issue' AND ref_id=?").all(Number(id)).map(x => x.id);
      for (const w of wi) for (const e of db.prepare('SELECT at, action, from_status, to_status, by FROM work_item_events WHERE item_id=? ORDER BY id DESC LIMIT 300').all(w))
        add(e.at, 'task', 'Task ' + e.action + (e.to_status ? ' → ' + e.to_status : ''), e.from_status ? 'was ' + e.from_status : '', e.by);
    }
    for (const n of db.prepare('SELECT created_at, body, by_user FROM work_queue_notes WHERE dept=? AND ref_id=? ORDER BY id DESC LIMIT 300').all(dept, id)) add(n.created_at, 'note', 'Note', n.body, n.by_user);
    out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    res.json({ entries: out });
  });
  app.post('/api/admin/work-queue/:dept/:id/note', auth, (req, res) => {
    const dept = String(req.params.dept || '');
    const id = String(req.params.id || '');
    const body = String((req.body || {}).body || '').trim();
    const who = (req.user && req.user.email) || 'admin';
    if (!DEPTS.includes(dept)) return res.status(400).json({ error: 'Unknown department.' });
    if (!body) return res.status(400).json({ error: 'Write a note first.' });
    if (body.length > 2000) return res.status(400).json({ error: 'Notes are limited to 2000 characters.' });
    setViewer(req);
    if (!items(dept).some(x => String(x.id) === id)) return res.status(404).json({ error: 'That item is no longer on the work queue.' });
    // The same note from the same person on the same item within 30 seconds is one note (a double click or a retry).
    const recent = db.prepare("SELECT id FROM work_queue_notes WHERE dept=? AND ref_id=? AND body=? AND by_user=? AND created_at >= ? ORDER BY id DESC LIMIT 1").get(dept, id, body.slice(0, 2000), who, new Date(Date.now() - 30000).toISOString());
    if (recent) return res.json({ ok: true, duplicate: true });
    db.prepare('INSERT INTO work_queue_notes(dept, ref_id, body, by_user, created_at) VALUES(?,?,?,?,?)').run(dept, id, body.slice(0, 2000), who, new Date().toISOString());
    // A note on a lead also goes on the lead's own timeline, so it shows on the lead record and in its history.
    if (dept === 'leads') require('./leadlog').record(db, Number(id), 'note', body.slice(0, 2000), who);
    logAction(req, 'added a note', 'work queue ' + dept, id, '');
    res.json({ ok: true });
  });

  // Counts for the command center: one number per department and bucket. Counts come from the same rules as the lists.
  // assignee: same rule as the list route ('unassigned' or an email). Counts follow the owner filter the page is showing.
  function summary(assignee) {
    const out = {};
    for (const d of DEPTS) {
      if (d === 'invoices' && !viewerFinance) continue;
      if (d === 'estimates' && !viewerFinance && !viewerSales) continue;
      let list = items(d);
      if (assignee === 'unassigned') list = list.filter(x => !x.assigned_to);
      else if (assignee) list = list.filter(x => x.assigned_to === assignee);
      const c = { all: list.length };
      // open: what still needs doing (not completed or closed). The tab count shows this.
      // Open = what needs doing now. Scheduled items (future dates) and finished, closed or converted items are not counted.
      const NEEDS_ACTION = ['new', 'missed', 'contact_today', 'today', 'overdue', 'waiting', 'qualified', 'in_progress'];
      c.open = list.filter(x => NEEDS_ACTION.includes(x.bucket)).length;
      for (const x of list) c[x.bucket] = (c[x.bucket] || 0) + 1;
      c.unassigned = list.filter(x => !x.assigned_to && !['completed', 'closed'].includes(x.bucket)).length;
      out[d] = c;
    }
    return out;
  }
  // Today's schedule: visits on the day, and follow-ups due that day or earlier that are still open.
  app.get('/api/admin/work-queue/schedule', auth, (req, res) => {
    const day = validDate(req.query.date) ? String(req.query.date) : today();
    const visits = db.prepare("SELECT id, title, type, date, start_time, end_time, address, customer_id, lead_id, assigned_to, status FROM visits WHERE date=? AND status NOT IN ('Cancelled') ORDER BY COALESCE(start_time,'99:99'), id").all(day);
    const fuLeads = db.prepare("SELECT id, contact_name, company, follow_up_date, follow_up_note, assigned_to FROM leads WHERE follow_up_date IS NOT NULL AND follow_up_date<>'' AND follow_up_date<=? AND status NOT IN ('Won','Lost','Archived') ORDER BY follow_up_date, id LIMIT 200").all(day);
    // Callbacks due today or earlier, from the call queue (engine state), so a finished or waiting call is not listed twice.
    const fuCalls = items('calls').filter(c => c.bucket !== 'completed' && validDate(c.due) && c.due <= day).sort((a, b) => String(a.due).localeCompare(String(b.due)) || a.id - b.id).slice(0, 200)
      .map(c => ({ id: c.id, company: null, contact_name: c.who, phone: null, follow_up_date: c.due, summary: c.note, assigned_to: c.assigned_to }));
    const fuTasks = db.prepare("SELECT id, title, type, due_date, assigned_to, customer_id FROM customer_issues WHERE due_date IS NOT NULL AND due_date<>'' AND due_date<=? AND status NOT IN ('Resolved','Verified','Closed') ORDER BY due_date, id LIMIT 200").all(day);
    const follow_ups = [
      ...fuLeads.map(l => ({ kind: 'lead', id: l.id, date: l.follow_up_date, who: l.company || l.contact_name || 'Lead #' + l.id, what: l.follow_up_note || 'Lead follow-up', owner: l.assigned_to || null, overdue: l.follow_up_date < day })),
      ...fuCalls.map(c => ({ kind: 'callback', id: c.id, date: c.follow_up_date, who: c.company || c.contact_name || c.phone || 'Caller', what: (/^callback/i.test(c.summary || '') ? '' : 'Callback: ') + (c.summary || '').slice(0, 80), owner: c.assigned_to || null, overdue: c.follow_up_date < day })),
      ...fuTasks.map(k => ({ kind: 'task', id: k.id, date: k.due_date, who: ({ follow_up: 'Follow-up', callback: 'Callback', task: 'Task' })[k.type] || String(k.type || 'Task').replace(/_/g, ' '), what: k.title, owner: k.assigned_to || null, overdue: k.due_date < day }))
    ].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    res.json({ date: day, appointments: visits, follow_ups });
  });

  // Assistant: suggestions only. Each one is counted from the same rules as the lists and opens that list. Nothing is changed.
  app.get('/api/admin/work-queue/assistant', auth, (req, res) => {
    const c = {};
    for (const d of ['messages', 'tasks', 'leads', 'calls']) { const list = items(d); c[d] = { list, count: (b) => list.filter(x => x.bucket === b).length }; }
    const out = [];
    const msgs = c.messages.count('new');
    if (msgs) out.push({ text: 'Reply to ' + msgs + ' customer message' + (msgs === 1 ? '' : 's') + ' that ' + (msgs === 1 ? 'is' : 'are') + ' waiting for an answer.', count: msgs, dept: 'messages', bucket: 'new' });
    const overdueTasks = c.tasks.count('overdue');
    if (overdueTasks) out.push({ text: overdueTasks + ' task' + (overdueTasks === 1 ? ' is' : 's are') + ' overdue. Complete or reschedule them.', count: overdueTasks, dept: 'tasks', bucket: 'overdue' });
    const untouched = c.leads.list.filter(x => x.needs_next_action || x.bucket === 'new').length;
    if (untouched) out.push({ text: untouched + ' lead' + (untouched === 1 ? ' needs' : 's need') + ' a first contact or a next step.', count: untouched, dept: 'leads', bucket: 'new' });
    const missed = c.calls.count('missed');
    if (missed) out.push({ text: 'Call back ' + missed + ' missed call' + (missed === 1 ? '' : 's') + '.', count: missed, dept: 'calls', bucket: 'missed' });
    const overdueLeads = c.leads.count('overdue');
    if (overdueLeads) out.push({ text: overdueLeads + ' new lead' + (overdueLeads === 1 ? ' has' : 's have') + ' not been contacted since an earlier day.', count: overdueLeads, dept: 'leads', bucket: 'overdue' });
    res.json({ today: today(), suggestions: out, note: 'Suggestions only. Nothing is changed until a person acts on an item.' });
  });

  app.post('/api/admin/work-queue/invoices/:id/work', auth, (req, res) => {
    if (!financeViewer(req)) return res.status(403).json({ error: 'Only an owner or manager can work invoices on the queue.' });
    const b = req.body || {}, who = (req.user && req.user.email) || 'admin';
    try {
      const item = require('./work-engine').applyInvoiceAction(db, Number(req.params.id), b, who);
      logAction(req, `invoice ${String(b.action || '')}`, 'invoice', Number(req.params.id), b.action === 'assign' ? 'assigned ' + (b.assigned_to || 'none') : (b.date || '') + (b.waiting_on ? ' ' + b.waiting_on : ''));
      res.json({ ok: true, item });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  // One queue action on a client conversation: assign, follow-up date, waiting on the customer, close (with a note) or reopen (with a reason).
  app.post('/api/admin/work-queue/conversations/:key/work', auth, (req, res) => {
    const key = String(req.params.key), b = req.body || {}, who = (req.user && req.user.email) || 'admin';
    if (!require('./clientmsgs').inbox().some(r => r.key === key)) return res.status(404).json({ error: 'That conversation was not found.' });
    try {
      const WE = require('./work-engine');
      const item = WE.applyConversationAction(db, key, b, who);
      // Conversation status and owner are saved on the conversation (the same record its screen uses).
      const st = db.prepare('SELECT * FROM conversation_state WHERE key=?').get(key);
      logAction(req, `conversation ${String(b.action || '')}`, 'conversation', null, key + (b.date ? ' follow-up ' + b.date : '') + (b.reason || b.note ? ' — ' + String(b.reason || b.note).slice(0, 150) : ''));
      res.json({ ok: true, item, status: st ? st.status : null });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  // One queue action on an estimate: assign, set the follow-up date, or wait on the customer until a date.
  app.post('/api/admin/work-queue/estimates/:id/work', auth, (req, res) => {
    setViewer(req);
    if (!viewerFinance) {
      // Sales work only the proposals they created or were assigned.
      const pid = Number(req.params.id), row = db.prepare('SELECT created_by FROM estimates WHERE id=?').get(pid), st = require('./work-engine').estState(db, pid);
      const mine = viewerSales && !!row && (row.created_by === viewerEmail || (st && st.assigned_to === viewerEmail));
      if (!mine) return res.status(403).json({ error: 'You can only work proposals you created or were assigned.' });
    }
    const b = req.body || {}, who = (req.user && req.user.email) || 'admin', id = Number(req.params.id);
    try {
      const item = require('./work-engine').applyEstimateAction(db, id, b, who);
      logAction(req, `estimate ${String(b.action || '')}`, 'estimate', id, b.action === 'assign' ? 'assigned ' + (b.assigned_to || 'none') : (b.date || '') + (b.waiting_on ? ' ' + b.waiting_on : ''));
      res.json({ ok: true, item });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.get('/api/admin/work-queue/summary', auth, (req, res) => { setViewer(req); const assignee = req.query.assigned_to ? String(req.query.assigned_to) : null; res.json({ today: today(), timezone: TZ, assigned_to: assignee, counts: summary(assignee) }); });

  // ---- Actions (each one is audited) ----
  // Emails: handle, wait, schedule (follow-up date or snooze), or assign. Opening an email never changes its state.
  app.post('/api/admin/inbox/:id/state', auth, (req, res) => {
    const id = Number(req.params.id);
    const m = db.prepare('SELECT id, subject FROM inbox_messages WHERE id=?').get(id);
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    // Every email action goes through the work engine, which enforces the rules: a note to complete, a reason to cancel or reopen,
    // a reason and follow-up date to wait. The engine's history records who did it and when.
    const b = req.body || {};
    const action = clean(b.action, 30);
    const who = (req.user && req.user.email) || 'admin';
    const WE = require('./work-engine');
    try {
      const item = WE.applyEmailAction(db, id, { ...b, action }, who);
      logAction(req, `email ${action}`, 'inbox_message', id, `${m.subject || ''}${item.due_date ? ' → ' + item.due_date : ''}${b.reason || b.note ? ' — ' + clean(b.reason || b.note, 200) : ''}`);
      res.json({ ok: true, status: item.status === 'completed' || item.status === 'cancelled' ? 'completed' : item.status === 'waiting' ? 'waiting' : 'open', item_status: item.status });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  // Link an email to a lead, customer and/or project. Only records that exist can be linked.
  app.post('/api/admin/inbox/:id/link', auth, (req, res) => {
    const id = Number(req.params.id);
    const m = db.prepare('SELECT id, subject FROM inbox_messages WHERE id=?').get(id);
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    const b = req.body || {};
    const lead = b.lead_id ? Number(b.lead_id) : null, customer = b.customer_id ? Number(b.customer_id) : null, project = b.project_id ? Number(b.project_id) : null;
    if (lead && !db.prepare('SELECT id FROM leads WHERE id=?').get(lead)) return res.status(400).json({ error: 'That lead does not exist.' });
    if (customer && !db.prepare('SELECT id FROM customers WHERE id=?').get(customer)) return res.status(400).json({ error: 'That customer does not exist.' });
    if (project && !db.prepare('SELECT id FROM projects WHERE id=?').get(project)) return res.status(400).json({ error: 'That project does not exist.' });
    if (!lead && !customer && !project) return res.status(400).json({ error: 'Choose a lead, customer or project to link.' });
    const t = nowIso(), who = (req.user && req.user.email) || 'admin';
    if (lead) db.prepare('UPDATE inbox_messages SET lead_id=? WHERE id=?').run(lead, id);
    if (customer) db.prepare('UPDATE inbox_messages SET customer_id=? WHERE id=?').run(customer, id);
    if (project) db.prepare(`INSERT INTO inbox_state(message_id,status,project_id,updated_by,updated_at) VALUES(?,'open',?,?,?)
      ON CONFLICT(message_id) DO UPDATE SET project_id=excluded.project_id, updated_by=excluded.updated_by, updated_at=excluded.updated_at`).run(id, project, who, t);
    logAction(req, 'linked email', 'inbox_message', id, [lead && 'lead #' + lead, customer && 'customer #' + customer, project && 'project #' + project].filter(Boolean).join(', '));
    res.json({ ok: true });
  });

  // The conversation with one address: every email received from it and every email we sent to it, oldest first.
  // Attachments are not stored by the inbox sync yet, so they are not included.
  app.get('/api/admin/inbox/:id/thread', auth, (req, res) => {
    const m = db.prepare('SELECT id, from_addr FROM inbox_messages WHERE id=?').get(Number(req.params.id));
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    const addr = String(m.from_addr || '').toLowerCase();
    const received = db.prepare('SELECT id, from_name, from_addr, subject, preview, received_at AS at FROM ' + require('./mail-triage').personMail(db) + ' WHERE LOWER(from_addr)=? ORDER BY received_at').all(addr)
      .map(r => ({ kind: 'received', id: r.id, who: r.from_name || r.from_addr, subject: r.subject, text: r.preview, at: r.at }));
    const sent = db.prepare('SELECT id, to_addr, subject, body, status, created_at AS at FROM email_log WHERE LOWER(to_addr)=? ORDER BY created_at').all(addr)
      .map(r => ({ kind: 'sent', id: r.id, who: r.to_addr, subject: r.subject, text: r.body, status: r.status, at: r.at }));
    // The email that was opened always shows, even when triage filed it as automated (an invoice from a vendor system, for example).
    const self = db.prepare('SELECT id, from_name, from_addr, subject, preview, received_at AS at, vendor_id FROM inbox_messages WHERE id=?').get(m.id);
    const shown = self && !received.some(x => x.id === self.id) ? [...received, { kind: 'received', id: self.id, who: self.from_name || self.from_addr, subject: self.subject, text: self.preview, at: self.at }] : received;
    const em = require('./email-match');
    res.json({ address: addr, messages: [...shown, ...sent].sort((a, b) => String(a.at).localeCompare(String(b.at))), vendor_id: self ? self.vendor_id : null, suggestions: em.listSuggestions(db, m.id) });
  });

  // Reply to an email from Today's work. Same guards as a lead reply: a real address, a subject and a message,
  // and no prices (pricing goes through a proposal). The mailer logs the sent reply, so it shows in the conversation.
  app.post('/api/admin/inbox/:id/reply', auth, async (req, res) => {
    const m = db.prepare('SELECT id, from_addr, subject FROM inbox_messages WHERE id=?').get(Number(req.params.id));
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    const to = String(m.from_addr || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: 'This email has no valid sender address.' });
    const b = req.body || {};
    const subject = clean(b.subject || ('Re: ' + (m.subject || 'your email')), 200);
    const body = clean(b.body, 8000);
    if (!subject || !body) return res.status(400).json({ error: 'Write a subject and a message.' });
    if (/\$\s?\d/.test(body)) return res.status(400).json({ error: 'Replies from here cannot include prices. Send pricing through a proposal so approval rules apply.' });
    const mailer = getMailer && getMailer();
    if (!mailer) return res.status(503).json({ error: 'Email is not set up yet, so the reply could not be sent.' });
    const em = String((req.user && req.user.email) || '').toLowerCase();
    const who = db.prepare('SELECT name, role FROM admin_users WHERE lower(email)=?').get(em) || {};
    const sender = who.name ? who.name + (who.role ? ', ' + who.role : '') : (em || 'the Bright Clean team');
    let r;
    try { r = await mailer.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || 'info@brightclean.net', to, subject, text: `${body}\n\nSent by ${sender}, Bright Cleaning Sev Inc.` }); }
    catch (e) { return res.status(502).json({ error: 'Not sent: ' + e.message }); }
    if (r && r.suppressed) return res.status(409).json({ error: 'Not sent: ' + (r.reason || 'this address is blocked') });
    logAction(req, 'replied to email', 'inbox_message', m.id, subject.slice(0, 200));
    res.json({ ok: true });
  });

  // Matching for one email, on demand: the rules, plus the AI reading when AI is on. Suggestions only; a person confirms each one.
  app.post('/api/admin/inbox/:id/suggest', auth, async (req, res) => {
    const id = Number(req.params.id);
    const m = db.prepare('SELECT id, graph_id FROM inbox_messages WHERE id=?').get(id);
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    try {
      const aiOn = !!(app.locals.aiOn && app.locals.aiOn());
      const out = await require('./email-match').processMessage({ db, messageId: id, graphId: m.graph_id, person: aiOn, graphGet: app.locals.m365Graph, aiCall: aiOn ? (...a) => app.locals.aiCall(...a) : null });
      res.json(out);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  // Today's work review: the AI reads open emails with their earlier record. It closes only what needs no reply (and we have
  // answered), drafts replies for the owner to approve, and leaves money, legal, complaint and unclear mail for the owner.
  // Needs AI on. Background, one email at a time, each email reviewed once, newest first, at most 40.
  app.post('/api/admin/inbox/review-today', auth, (req, res) => {
    const ai = !!(app.locals.aiOn && app.locals.aiOn());
    if (!ai) return res.status(400).json({ error: 'AI is off, so the emails were not reviewed. Turn AI on, then run this again.' });
    const since = new Date(Date.now() - 120 * 864e5).toISOString(); // older open items too; each email is reviewed once
    require('./email-review').ensureSchema(db); // the query below reads email_reviews, so make sure it exists first
    // reset: forget the earlier "left for the owner" decisions so those emails are reviewed again under the current rules.
    if (req.body && req.body.reset === true) db.prepare("DELETE FROM email_reviews WHERE decision='owner' AND applied='left for the owner'").run();
    const hasTriage = cols('inbox_messages').includes('triage');
    const rows = db.prepare(`SELECT m.id FROM inbox_messages m LEFT JOIN work_items w ON w.kind='email' AND w.ref_type='inbox' AND w.ref_id=m.id
      WHERE m.received_at >= ? AND COALESCE(w.status,'open') NOT IN ('completed','cancelled')${hasTriage ? " AND COALESCE(m.triage,'person') <> 'marketing'" : ''}
      AND NOT EXISTS (SELECT 1 FROM email_reviews r WHERE r.message_id=m.id) ORDER BY m.received_at DESC LIMIT 40`).all(since);
    const er = require('./email-review');
    const WE = require('./work-engine');
    const aiCall = (...a) => app.locals.aiCall(...a);
    let chain = Promise.resolve();
    for (const r of rows) {
      chain = chain.then(() => er.reviewMessage({ db, messageId: r.id, aiCall, readContext: require('./contact-context').readContext, draftFor: app.locals.draftFor ? (args) => app.locals.draftFor(args) : null, applyEmailAction: WE.applyEmailAction }))
        .catch(e => console.error('review failed', r.id, e.message));
    }
    logAction(req, "reviewed today's work emails", 'inbox_message', null, `${rows.length} emails`);
    res.json({ ok: true, queued: rows.length, note: "Reviewing in the background, one email at a time. Closed emails show a note in Completed; drafts wait for your approval in Email Center." });
  });

  // Read-only: what the Today's work review decided, newest first, so the owner can see each close, draft and held email.
  app.get('/api/admin/inbox/reviews', auth, (req, res) => {
    require('./email-review').ensureSchema(db);
    const rows = db.prepare(`SELECT r.id, r.message_id, r.decision, r.reason, r.applied, r.answered, r.created_at, m.from_addr, m.from_name, m.subject
      FROM email_reviews r LEFT JOIN inbox_messages m ON m.id=r.message_id ORDER BY r.id DESC LIMIT 200`).all();
    const tally = db.prepare('SELECT decision, COUNT(*) AS n FROM email_reviews GROUP BY decision').all();
    res.json({ tally, reviews: rows });
  });

  // Backfill: reads recent mail that has not been matched yet (last 14 days, newest first, at most 30, marketing skipped).
  // Needs AI on, so nothing is written as an empty result when AI is off. Runs in the background, one email at a time.
  app.post('/api/admin/inbox/match-recent', auth, (req, res) => {
    const ai = !!(app.locals.aiOn && app.locals.aiOn());
    if (!ai) return res.status(400).json({ error: 'AI is off, so the recent mail was not read. Turn AI on, then run this again.' });
    const since = new Date(Date.now() - 14 * 864e5).toISOString();
    const hasTriage = cols('inbox_messages').includes('triage');
    const rows = db.prepare(`SELECT id, graph_id FROM inbox_messages WHERE received_at >= ? AND ai_extract IS NULL${hasTriage ? " AND COALESCE(triage,'person') <> 'marketing'" : ''} ORDER BY received_at DESC LIMIT 30`).all(since);
    const em = require('./email-match');
    let chain = Promise.resolve();
    for (const r of rows) {
      chain = chain.then(() => em.processMessage({ db, messageId: r.id, graphId: r.graph_id, person: true, graphGet: app.locals.m365Graph, aiCall: (...a) => app.locals.aiCall(...a) }))
        .catch(e => console.error('backfill match failed', r.id, e.message));
    }
    logAction(req, 'matched recent mail', 'inbox_message', null, `${rows.length} emails`);
    res.json({ ok: true, queued: rows.length, note: 'Matching runs in the background, one email at a time. Open an email to see its Matches.' });
  });

  // A person confirms a suggestion. Confirming a bill creates an OPEN bill for approval; nothing is approved or paid here.
  app.post('/api/admin/inbox/:id/suggestions/:sid/confirm', auth, (req, res) => {
    try {
      const expenses = require('./expenses');
      const out = require('./email-match').confirm({ db, createBill: expenses.createBill, findDuplicates: expenses.findDuplicates, messageId: Number(req.params.id), suggestionId: Number(req.params.sid), who: (req.user && req.user.email) || 'admin' });
      logAction(req, 'confirmed email match', 'inbox_message', Number(req.params.id), `${out.kind} #${out.target_id || ''}`);
      res.json(out);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/admin/inbox/:id/suggestions/:sid/dismiss', auth, (req, res) => {
    try {
      const out = require('./email-match').dismiss({ db, messageId: Number(req.params.id), suggestionId: Number(req.params.sid), who: (req.user && req.user.email) || 'admin' });
      logAction(req, 'dismissed email match', 'inbox_message', Number(req.params.id), '');
      res.json(out);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Create a task from an email. Pressing it again returns the same open task (no duplicates).
  app.post('/api/admin/inbox/:id/task', auth, (req, res) => {
    const id = Number(req.params.id);
    const m = db.prepare('SELECT * FROM inbox_messages WHERE id=?').get(id);
    if (!m) return res.status(404).json({ error: 'Email not found.' });
    // Automated and marketing mail is not a conversation: no task is made from it.
    if (m.triage && m.triage !== 'person') return res.status(422).json({ error: 'This is automated or marketing mail, so no task is made from it.' });
    const st = db.prepare('SELECT * FROM inbox_state WHERE message_id=?').get(id);
    if (st && st.task_id) {
      const open = db.prepare("SELECT id FROM customer_issues WHERE id=? AND status NOT IN ('Resolved','Verified','Closed')").get(st.task_id);
      if (open) return res.json({ ok: true, task_id: open.id, existing: true });
    }
    const b = req.body || {}, t = nowIso(), who = (req.user && req.user.email) || 'admin';
    const due = validDate(b.due_date) ? b.due_date : null;
    // No owner chosen: the task goes to the person the email routes to.
    const routed = m.triage_role ? require('./mail-triage').suggestions(db)[m.triage_role] : null;
    const owner = clean(b.assigned_to, 120) || (routed ? routed.email : null) || null;
    const title = clean(`Reply: ${m.subject || m.from_name || m.from_addr}`, 200);
    const tid = db.prepare("INSERT INTO customer_issues(type,title,description,priority,status,assigned_to,due_date,customer_comms,created_by,created_at,updated_at,customer_id) VALUES('task',?,?,?,?,?,?,?,?,?,?,?)")
      .run(title, clean(`From email from ${m.from_name || ''} <${m.from_addr || ''}>\n${m.preview || ''}`, 1500), 'Normal', 'Open', owner, due, 'Not needed', who, t, t, m.customer_id || null).lastInsertRowid;
    db.prepare(`INSERT INTO inbox_state(message_id,status,task_id,updated_by,updated_at) VALUES(?,'open',?,?,?)
      ON CONFLICT(message_id) DO UPDATE SET task_id=excluded.task_id, updated_by=excluded.updated_by, updated_at=excluded.updated_at`).run(id, tid, who, t);
    logAction(req, 'created task from email', 'inbox_message', id, `task #${tid}`);
    res.json({ ok: true, task_id: tid, existing: false });
  });

  // Calls: complete (note required), wait (what for, and when to follow up), cancel or reopen (reason), schedule a callback, or assign.
  // Every move goes through the work engine, so the rules and the history are the same as for emails.
  app.post('/api/admin/calls/:id/work', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!db.prepare('SELECT id FROM calls WHERE id=?').get(id)) return res.status(404).json({ error: 'Call not found.' });
    const b = req.body || {}, action = clean(b.action, 30), who = (req.user && req.user.email) || 'admin';
    try {
      const item = require('./work-engine').applyCallAction(db, id, { ...b, action }, who);
      logAction(req, `call ${action}`, 'call', id, b.date ? `callback ${b.date}` : (b.assigned_to ? `assigned to ${b.assigned_to}` : (b.note || b.reason || '')).slice(0, 200));
      res.json({ ok: true, item });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Leads: assign an owner. Scheduling a lead's next action stays on the existing lead follow-up.
  app.post('/api/admin/leads/:id/assign', auth, (req, res) => {
    const id = Number(req.params.id);
    const l = db.prepare('SELECT id FROM leads WHERE id=?').get(id);
    if (!l) return res.status(404).json({ error: 'Lead not found.' });
    const who = clean((req.body || {}).assigned_to, 120) || null;
    const by = (req.user && req.user.email) || 'admin';
    // The lead's next step moves with it. Checked first, so a refused change leaves the lead as it was.
    const before = db.prepare('SELECT assigned_to FROM leads WHERE id=?').get(id).assigned_to || null;
    try { require('./work-engine').leadReassign(db, id, who, by); }
    catch (e) { return res.status(400).json({ error: 'This lead has an open next step, so it needs an owner. ' + e.message }); }
    // The next step's move already wrote its own history line; only record here when it did not.
    const after = db.prepare('SELECT assigned_to FROM leads WHERE id=?').get(id).assigned_to || null;
    if (before !== (who || null) && after !== (who || null)) require('./leadlog').record(db, id, 'assigned', 'Assigned to ' + (who || 'nobody'), by);
    db.prepare('UPDATE leads SET assigned_to=?, updated_at=? WHERE id=?').run(who, nowIso(), id);
    logAction(req, 'assigned lead', 'lead', id, who || 'unassigned');
    res.json({ ok: true });
  });

  // Tasks: assign, or set the due date (scheduling moves it out of Today).
  app.post('/api/admin/tasks/:id/work', auth, async (req, res) => {
    const id = Number(req.params.id);
    const tk = db.prepare('SELECT id, title, assigned_to FROM customer_issues WHERE id=?').get(id);
    if (!tk) return res.status(404).json({ error: 'Task not found.' });
    const b = { ...(req.body || {}) };
    // Old bulk shape: assigned_to and/or due_date in one request. Each part is one queue action; the date is checked first.
    const steps = b.action ? [clean(b.action, 30)] : [];
    if (!b.action) { if (b.assigned_to !== undefined) steps.push('assign'); if (b.due_date !== undefined) steps.push('schedule'); }
    if (!steps.length) return res.status(400).json({ error: 'Nothing to change.' });
    if (steps.includes('schedule') && !b.action && b.due_date && !validDate(b.due_date)) return res.status(400).json({ error: 'Choose a valid date.' });
    // The assignee must be a person with access to Bright Clean (the same rule as issues).
    let assignee;
    if (steps.includes('assign') || b.action === 'assign') {
      assignee = clean(b.assigned_to, 254).toLowerCase();
      const known = typeof app.locals.issueUsers === 'function' ? app.locals.issueUsers() : [];
      if (assignee && !known.includes(assignee)) return res.status(400).json({ error: 'Assign to someone who has access to Bright Clean.' });
    }
    const who = (req.user && req.user.email) || 'admin', WE = require('./work-engine');
    try {
      for (const action of steps) {
        const body = action === 'schedule' ? { action, date: b.date || b.due_date, time: b.time || undefined } : action === 'assign' ? { action, assigned_to: assignee } : { ...b, action };
        res.locals.item = WE.applyIssueAction(db, id, body, who);
        logAction(req, `task ${action}`, 'issue', id, action === 'schedule' ? 'due ' + (b.date || b.due_date) : action === 'assign' ? 'assigned ' + (assignee || 'none') : (b.note || b.reason || b.waiting_on || '').slice(0, 200));
      }
    } catch (e) { return res.status(400).json({ error: e.message }); }
    // Tell the new assignee, as the issue route does (not when unassigned, or when they assign it to themselves).
    const by = String((req.user && req.user.email) || '').toLowerCase();
    if (assignee && assignee !== String(tk.assigned_to || '').toLowerCase() && assignee !== by && typeof app.locals.issueNotify === 'function') {
      await app.locals.issueNotify(assignee, `Assigned to you: ${tk.title}`, `${by || 'Someone'} assigned you a task: ${tk.title}\n\nOpen Bright Clean: https://brightclean.net/admin/#issues`);
    }
    res.json({ ok: true, item: res.locals.item });
  });

  // Conversation with a set of addresses (a customer's contacts, or a lead's email): mail we sent, and replies we received.
  // Replies only arrive when the Outlook inbox is connected; the response says so.
  function conversationFor(addresses, customerId) {
    const list = [...new Set(addresses.map(a => String(a || '').trim().toLowerCase()).filter(a => a.includes('@')))];
    const cid = Number(customerId) || 0;
    if (!list.length && !cid) return { addresses: [], inbox_connected: inboxConnected(), messages: [] };
    // An address with no matches still lets the customer's linked emails show (linked by hand or matched on arrival).
    const q = list.length ? list.map(() => '?').join(',') : "''";
    // Open tracking columns are read separately so an older schema still lists the sent emails.
    const opens = {};
    try { for (const r of db.prepare(`SELECT id, open_token, open_count, opened_at, human_open_count, human_opened_at FROM email_log WHERE LOWER(to_addr) IN (${q})`).all(...list)) opens[r.id] = r; } catch { /* columns not there yet */ }
    const { openLabel } = require('./email-tracking');
    const sent = db.prepare(`SELECT id, to_addr, subject, body, status, error, created_at AS at FROM email_log WHERE LOWER(to_addr) IN (${q}) ORDER BY created_at DESC LIMIT 500`).all(...list)
      .map(r => { const o = opens[r.id] || {}; return { kind: 'sent', id: r.id, who: r.to_addr, subject: r.subject, text: r.body, status: r.status, error: r.error, at: r.at,
        tracked: !!o.open_token, open_label: openLabel(o) || null }; });
    const received = db.prepare(`SELECT id, from_addr, from_name, subject, preview, received_at AS at FROM ${require('./mail-triage').personMail(db)} WHERE (LOWER(from_addr) IN (${q})${cid ? ' OR customer_id=?' : ''}) ORDER BY received_at DESC LIMIT 500`).all(...list, ...(cid ? [cid] : []))
      .map(r => ({ kind: 'reply', id: r.id, who: r.from_name || r.from_addr, subject: r.subject, text: r.preview, at: r.at }));
    return { addresses: list, inbox_connected: inboxConnected(), messages: [...sent, ...received].sort((a, b) => String(b.at).localeCompare(String(a.at))) };
  }
  function inboxConnected() {
    const r = db.prepare("SELECT value FROM settings WHERE key='m365_token'").get();
    return !!(r && r.value);
  }
  app.get('/api/admin/conversation', auth, (req, res) => {
    const addresses = String(req.query.addresses || '').split(',').slice(0, 20);
    res.json(conversationFor(addresses, req.query.customer_id));
  });
  module.exports.conversationFor = conversationFor;

  // ---- End-of-day closeout for one business day (business time zone, not UTC) ----
  app.get('/api/admin/closeout', auth, (req, res) => {
    const d = String(req.query.date || today());
    if (!validDate(d)) return res.status(400).json({ error: 'Choose a valid date.' });
    const [from, to] = dayBounds(d);
    const win = [from, to];
    const one = (sql, ...a) => (db.prepare(sql).get(...a) || {}).n || 0;
    const t = today();
    const s = summary();
    const report = {
      date: d, timezone: TZ,
      new_leads_received: one('SELECT COUNT(*) n FROM leads WHERE created_at >= ? AND created_at < ?', ...win),
      calls_handled: one('SELECT COUNT(*) n FROM calls WHERE handled_at >= ? AND handled_at < ?', ...win),
      emails_handled: one("SELECT COUNT(*) n FROM work_items WHERE kind='email' AND status='completed' AND completed_at >= ? AND completed_at < ?", ...win),
      follow_ups_completed: one('SELECT COUNT(*) n FROM calls WHERE follow_up_done=1 AND handled_at >= ? AND handled_at < ?', ...win),
      tasks_completed: one("SELECT COUNT(*) n FROM customer_issues WHERE status IN ('Resolved','Verified','Closed') AND COALESCE(resolved_at,updated_at) >= ? AND COALESCE(resolved_at,updated_at) < ?", ...win),
      activities_rescheduled: one("SELECT COUNT(*) n FROM audit_log WHERE created_at >= ? AND created_at < ? AND (action IN ('email schedule','email snooze','call schedule','updated task schedule'))", ...win),
      overdue_now: (s.emails.overdue || 0) + (s.calls.overdue || 0) + (s.leads.overdue || 0) + (s.tasks.overdue || 0),
      awaiting_customer: (s.emails.waiting || 0) + (s.calls.waiting || 0) + (s.leads.waiting || 0),
      unassigned_open: (s.emails.unassigned || 0) + (s.calls.unassigned || 0) + (s.leads.unassigned || 0) + (s.tasks.unassigned || 0),
      missed_calls_escalated: items('calls').filter(x => x.escalated).length,
      needs_attention_now: (s.emails.new || 0) + (s.calls.new || 0) + (s.calls.missed || 0) + (s.leads.contact_today || 0) + (s.leads.new || 0),
      exceptions: []
    };
    if (report.overdue_now) report.exceptions.push(report.overdue_now + ' item(s) overdue');
    if (report.unassigned_open) report.exceptions.push(report.unassigned_open + ' open item(s) with no owner');
    if (report.missed_calls_escalated) report.exceptions.push(report.missed_calls_escalated + ' missed call(s) not returned within ' + ESCALATE_MIN + ' minutes');
    if (d === t && report.calls_handled === 0) report.exceptions.push('No calls handled yet today');
    // Business rules the closeout checks for this day (overdue invoices, expiring contracts, unclocked crew, labor overruns).
    for (const x of require('./closeout-exceptions')(db, { date: d })) report.exceptions.push(x.text);
    if (d < t) report.note = 'Past day: overdue and needs-attention counts show the current state, not the state on that day.';
    res.json(report);
  });

  return { summary, items, dateBucket };
};

module.exports.dateBucket = dateBucket;
module.exports.emailBucket = emailBucket;
module.exports.callBucket = callBucket;
module.exports.leadBucket = leadBucket;
module.exports.leadNeedsNextStep = leadNeedsNextStep;
module.exports.isEscalated = isEscalated;
module.exports.bizDayOf = bizDayOf;
module.exports.taskBucket = taskBucket;

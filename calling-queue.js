// Daily Calling Operations Center, part 1: the lead calling queue.
//
// This module only DECIDES. It reads lead records and returns, for each lead, one status and the reason for it.
// It places no calls, sends nothing and changes nothing. The live AI calling engine is separate and stays off until
// legal review, consent and calling limits are confirmed.
//
// The queue is computed from the database on every read, so nothing is held in memory. A restart or interruption
// therefore loses no lead: the next read puts every lead back in the state its records say it is in.
//
// Statuses (one per lead):
//   Do not call | Closed | Awaiting human intervention | Calling | Callback scheduled | Retry scheduled | Ready to call
//
// Ordering of the ready list: a callback the customer asked for and is due comes first, then overdue follow-ups,
// then new leads, then retries that are due. A lead with a future date never blocks the leads behind it.
//
// Calling hours: the queue is built around the clock, but each ready lead carries placeable=true only inside the
// permitted window (Mon-Fri, start_hour to end_hour in the business time zone). The window defaults to 9:00-17:00 and
// must be confirmed by the owner and counsel before any customer call is placed.

const bizdate = require('./bizdate');

const STATUS = {
  DNC: 'Do not call',
  CLOSED: 'Closed',
  HUMAN: 'Awaiting human intervention',
  CALLING: 'Calling',
  CALLBACK: 'Callback scheduled',
  RETRY: 'Retry scheduled',
  READY: 'Ready to call',
};

// Stages that mean the lead is finished (won, lost, archived, or converted to a customer).
const TERMINAL_STAGES = new Set(['won', 'lost', 'archived', 'done', 'converted']);

// A call still marked "Dialing" this long after it was placed is treated as ended, so a crashed call cannot block a lead forever.
const IN_FLIGHT_MINUTES = 15;

const DEFAULT_WINDOW = { startHour: 9, endHour: 17 };

// Business-clock hour and weekday for an instant, in the business time zone.
function businessClock(now) {
  const tz = bizdate.TZ;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(now).map(p => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const weekday = parts.weekday; // 'Mon', 'Tue', ...
  return { hour, weekday };
}

// True when a customer call may be placed at this instant.
function inCallingWindow(now = new Date(), window = DEFAULT_WINDOW) {
  const { hour, weekday } = businessClock(now);
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  return hour >= window.startHour && hour < window.endHour;
}

// Attempts since the lead last had a real conversation. Reads the lead-sequence rules when the history table exists.
function attemptsSinceConversation(db, leadId) {
  try {
    return require('./lead-sequence').noAnswerCount(db, leadId);
  } catch {
    return 0;
  }
}

// Leads with a call still in progress (placed, not yet ended) within the in-flight window.
function callsInFlight(db, now) {
  const since = new Date(now.getTime() - IN_FLIGHT_MINUTES * 60000).toISOString();
  try {
    return new Set(db.prepare("SELECT DISTINCT lead_id FROM calls WHERE lead_id IS NOT NULL AND outcome='Dialing' AND created_at>=?")
      .all(since).map(r => Number(r.lead_id)));
  } catch {
    return new Set();
  }
}

// Decide one lead's status. Pure: all inputs are passed in.
// ctx: { today, dnc, inFlight, humanWaiting, attempts, maxAttempts }
function classify(lead, ctx) {
  const stage = String(lead.stage || lead.status || '').toLowerCase();
  const followUp = lead.follow_up_date ? String(lead.follow_up_date).slice(0, 10) : '';
  const due = !followUp || followUp <= ctx.today;
  const hasCallback = Number(lead.callback_requested) === 1;

  if (ctx.dnc) return { status: STATUS.DNC, reason: 'Customer asked not to be called, or number is on the do-not-call list' };
  if (TERMINAL_STAGES.has(stage)) return { status: STATUS.CLOSED, reason: 'Lead is ' + stage };
  if (ctx.humanWaiting) return { status: STATUS.HUMAN, reason: 'A monitor or manager must decide before the next call' };
  if (ctx.inFlight) return { status: STATUS.CALLING, reason: 'A call to this lead is in progress' };
  if (ctx.attempts >= ctx.maxAttempts) return { status: STATUS.HUMAN, reason: 'No-answer sequence used up; manager decides next step' };
  if (hasCallback && !due) return { status: STATUS.CALLBACK, reason: 'Customer asked for a callback on ' + followUp };
  if (hasCallback) return { status: STATUS.READY, reason: 'Customer asked for a callback' , priority: 1 };
  if (!due && ctx.attempts > 0) return { status: STATUS.RETRY, reason: 'Retry on ' + followUp + ' (attempt ' + (ctx.attempts + 1) + ')' };
  if (!due) return { status: STATUS.CALLBACK, reason: 'Follow-up on ' + followUp };
  if (ctx.attempts > 0) return { status: STATUS.READY, reason: 'Retry is due (attempt ' + (ctx.attempts + 1) + ')', priority: 4 };
  if (followUp) return { status: STATUS.READY, reason: 'Follow-up is due', priority: 2 };
  return { status: STATUS.READY, reason: 'New lead, not yet called', priority: 3 };
}

// Build the whole queue. Returns counts per status, the ready list (one entry per lead, ordered, capped by limit),
// and whether calls may be placed right now.
// opts: { now, today, limit, window, isDoNotCall(db, phone), humanLeadIds (Set of lead ids awaiting a human), maxAttempts }
function buildQueue(db, opts = {}) {
  const now = opts.now || new Date();
  const today = opts.today || bizdate.today(now);
  const limit = Number.isFinite(opts.limit) ? opts.limit : 100;
  const window = opts.window || DEFAULT_WINDOW;
  const maxAttempts = opts.maxAttempts || require('./lead-sequence').MAX_ATTEMPTS;
  const humanIds = opts.humanLeadIds || new Set();
  const inFlight = callsInFlight(db, now);
  const isDnc = opts.isDoNotCall || (phone => {
    try { return require('./work-engine').isDoNotCall(db, phone); } catch { return false; }
  });
  const placeable = inCallingWindow(now, window);

  const leads = db.prepare("SELECT id, stage, status, phone, callback_requested, follow_up_date FROM leads WHERE COALESCE(phone,'')<>''").all();
  const groups = { ready: [], scheduled: [], human: [], dnc: [], closed: [], calling: [] };
  const seen = new Set();

  for (const lead of leads) {
    const id = Number(lead.id);
    if (seen.has(id)) continue; // one entry per lead, always
    seen.add(id);
    const ctx = {
      today,
      dnc: !!isDnc(lead.phone),
      inFlight: inFlight.has(id),
      humanWaiting: humanIds.has(id),
      attempts: attemptsSinceConversation(db, id),
      maxAttempts,
    };
    const c = classify(lead, ctx);
    const row = { lead_id: id, status: c.status, reason: c.reason, follow_up_date: lead.follow_up_date || null, attempts: ctx.attempts, priority: c.priority || 0 };
    if (c.status === STATUS.READY) groups.ready.push(row);
    else if (c.status === STATUS.CALLBACK || c.status === STATUS.RETRY) groups.scheduled.push(row);
    else if (c.status === STATUS.HUMAN) groups.human.push(row);
    else if (c.status === STATUS.DNC) groups.dnc.push(row);
    else if (c.status === STATUS.CLOSED) groups.closed.push(row);
    else if (c.status === STATUS.CALLING) groups.calling.push(row);
  }

  groups.ready.sort((a, b) => (a.priority - b.priority) || (a.lead_id - b.lead_id));
  const ready = groups.ready.slice(0, limit).map(r => ({ ...r, placeable }));

  const counts = {};
  for (const key of Object.keys(groups)) counts[key] = groups[key].length;
  return { today, now: now.toISOString(), placeable, counts, ready, scheduled: groups.scheduled, human: groups.human, dnc: groups.dnc, closed: groups.closed, calling: groups.calling };
}

// The next lead to work: the first ready lead. Null when nothing is ready.
function nextLead(db, opts = {}) {
  const q = buildQueue(db, { ...opts, limit: 1 });
  return q.ready[0] || null;
}

// Lead details for the queue rows: name, company, phone, assigned employee and the last call attempt. Read-only.
function leadDetails(db, ids) {
  const out = new Map();
  const list = [...new Set(ids.map(Number))].filter(Number.isFinite);
  if (!list.length) return out;
  const ph = list.map(() => '?').join(',');
  for (const l of db.prepare(`SELECT id, contact_name, company, phone, assigned_to FROM leads WHERE id IN (${ph})`).all(...list)) {
    out.set(Number(l.id), { contact_name: l.contact_name || '', company: l.company || '', phone: l.phone || '', assigned_to: l.assigned_to || '', last_attempt: null });
  }
  try {
    const last = db.prepare(`SELECT c.lead_id, c.outcome, c.created_at FROM calls c
      JOIN (SELECT lead_id, MAX(id) mid FROM calls WHERE lead_id IN (${ph}) GROUP BY lead_id) m ON c.id = m.mid`).all(...list);
    for (const r of last) {
      const d = out.get(Number(r.lead_id));
      // day is the business-time date of the call, so an evening call is shown on the day it was made.
      if (d) d.last_attempt = { outcome: r.outcome || '', at: r.created_at || '', day: r.created_at ? bizdate.today(new Date(r.created_at)) : '' };
    }
  } catch { /* no calls table yet: no attempts to show */ }
  return out;
}

// What the Calls screen shows: counts for the whole queue, and the first rows of each group with their details.
// Read-only. It reads leads and calls; it writes nothing. rowLimit caps the rows returned per group, not the counts.
function screenView(db, opts = {}) {
  const rowLimit = Number.isFinite(opts.rowLimit) ? opts.rowLimit : 50;
  const q = buildQueue(db, { ...opts, limit: 1e9 });
  const byPriority = p => q.ready.filter(r => r.priority === p).length;
  const counts = {
    ready: q.ready.length,
    callbacks_due: byPriority(1),
    followups_due: byPriority(2),
    new_leads: byPriority(3),
    retries_due: byPriority(4),
    scheduled: q.scheduled.length,
    human: q.human.length,
    calling: q.calling.length,
    closed: q.closed.length,
    dnc: q.dnc.length,
  };
  const capped = list => list.slice(0, rowLimit);
  const shown = [...capped(q.ready), ...capped(q.scheduled), ...capped(q.human), ...capped(q.calling)];
  const details = leadDetails(db, shown.map(r => r.lead_id));
  const add = r => ({ ...r, ...(details.get(r.lead_id) || { contact_name: '', company: '', phone: '', assigned_to: '', last_attempt: null }) });
  return {
    today: q.today,
    now: q.now,
    placeable: q.placeable,
    window: { ...DEFAULT_WINDOW, business_tz: bizdate.TZ },
    counts,
    ready: capped(q.ready).map(add),
    scheduled: capped(q.scheduled).map(add),
    human: capped(q.human).map(add),
    calling: capped(q.calling).map(add),
  };
}

module.exports = { STATUS, TERMINAL_STAGES, DEFAULT_WINDOW, IN_FLIGHT_MINUTES, inCallingWindow, classify, buildQueue, nextLead, leadDetails, screenView };

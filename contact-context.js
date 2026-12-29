// Read before contact. Before the system places a call or sends or drafts an email to someone, it reads that person's notes,
// earlier calls and earlier emails (both directions) and builds a briefing from them.
//
// Stop requests: when a note, an earlier call, or the person's own earlier email asks us to stop (do not call, unsubscribe,
// not interested, wrong number), NO email goes to that person for ONE YEAR from the date of that request, and owner-typed
// email is held too. When the year passes, contact resumes on its own. A newer stop request starts a new year.
// The window is CONTACT_STOP_DAYS (default 365).
//
// Other holds: a call or automated email is held when the notes or earlier mail could not be read (a real database error,
// not an empty history). Owner-typed email is not held for an unreadable record; it is held only for a stop request.
//
// The briefing is also given to the AI that writes the email or runs the call, so it answers in light of what was already said.
// Code can check that the reading happened and what it said; it cannot check how well the model understood it.

const STOP_RE = /\b(do not (call|contact|e-?mail|text|message)|don'?t (call|contact|e-?mail|text|message)|stop (calling|contacting|emailing|texting|sending|messaging)|unsubscribe|remove (me|us) from|not interested|wrong number|do not disturb|take (me|us) off)\b/i;
const STOP_DAYS = Number(process.env.CONTACT_STOP_DAYS) || 365;
const DAY_MS = 864e5;
const digitsOf = p => String(p || '').replace(/\D/g, '').slice(-10);

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// A comparable time. An unknown or unreadable date counts as now, so a stop with no date is still honoured.
function whenMs(at) {
  const t = new Date(at).getTime();
  return Number.isNaN(t) ? Date.now() : t;
}

// Reads everything known about one person. Returns { ok: true, ... } or { ok: false, reason } when a read failed.
// The stop check scans ALL notes, calls and messages for this person, not only the ones shown in the briefing.
function readContext(db, { email = '', phone = '', customerId = null, leadId = null, now = Date.now() } = {}) {
  let addr = String(email || '').trim().toLowerCase();
  let cid = customerId || null;
  const dn = digitsOf(phone);
  const out = { ok: true, notes: [], thread: [], calls: [], stop: null, stopAt: null, stopUntil: null, briefing: '' };
  const step = (what, fn) => {
    try { return fn(); } catch (e) { throw Object.assign(new Error(`could not read ${what}: ${e.message}`), { contextRead: true }); }
  };
  const scan = []; // every note, call summary and message to check for a stop request
  try {
    let lead = null;
    if (hasTable(db, 'leads')) {
      if (leadId) lead = step('lead', () => db.prepare('SELECT * FROM leads WHERE id=?').get(leadId));
      if (!lead && addr) lead = step('lead', () => db.prepare('SELECT * FROM leads WHERE lower(email)=? ORDER BY id DESC LIMIT 1').get(addr));
      if (!lead && dn) lead = step('lead', () => db.prepare("SELECT * FROM leads WHERE substr(replace(replace(replace(replace(COALESCE(phone,''),' ',''),'-',''),'(',''),')',''),-10)=? ORDER BY id DESC LIMIT 1").get(dn));
    }
    if (lead) {
      if (!addr && lead.email) addr = String(lead.email).trim().toLowerCase();
      if (!cid && lead.customer_id) cid = lead.customer_id;
      if (lead.follow_up_note) out.notes.push({ source: 'lead follow-up note', at: lead.updated_at || lead.created_at, text: String(lead.follow_up_note) });
      if (lead.details) out.notes.push({ source: 'lead details', at: lead.created_at, text: String(lead.details).slice(0, 1500) });
      if (lead.status && /lost|archiv|do not/i.test(lead.status)) out.notes.push({ source: 'lead status', at: lead.updated_at || lead.created_at, text: 'Lead status: ' + lead.status });
    }
    // Notes on the customer: the linked customer, or a customer with this email.
    if (!cid && addr && hasTable(db, 'customers')) { const c = step('customer', () => db.prepare('SELECT id FROM customers WHERE lower(email)=? ORDER BY id LIMIT 1').get(addr)); if (c) cid = c.id; }
    if (cid && hasTable(db, 'customer_notes')) {
      step('customer notes', () => db.prepare('SELECT body, created_at FROM customer_notes WHERE customer_id=? ORDER BY id DESC').all(cid))
        .forEach(n => out.notes.push({ source: 'customer note', at: n.created_at, text: String(n.body || '') }));
    }
    // Earlier emails, both directions. All of them are scanned; the briefing shows the newest 15.
    if (addr) {
      if (hasTable(db, 'inbox_messages')) step('inbox', () => db.prepare('SELECT subject, preview, received_at AS at FROM inbox_messages WHERE lower(from_addr)=? ORDER BY received_at DESC').all(addr))
        .forEach(m => { out.thread.push({ dir: 'from them', at: m.at, subject: m.subject || '', text: String(m.preview || '') }); scan.push({ at: m.at, text: String(m.preview || ''), source: 'their email' }); });
      if (hasTable(db, 'sent_messages')) step('sent mail', () => db.prepare('SELECT subject, preview, COALESCE(sent_at, created_at) AS at FROM sent_messages WHERE lower(to_addr)=? ORDER BY COALESCE(sent_at, created_at) DESC').all(addr))
        .forEach(m => out.thread.push({ dir: 'to them', at: m.at, subject: m.subject || '', text: String(m.preview || '') }));
      out.thread.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      out.thread = out.thread.slice(0, 15);
    }
    // Earlier calls with a summary. All of them are scanned.
    if (dn && hasTable(db, 'calls')) {
      step('calls', () => db.prepare("SELECT created_at, outcome, direction, summary FROM calls WHERE substr(replace(replace(replace(replace(COALESCE(phone,''),' ',''),'-',''),'(',''),')',''),-10)=? AND COALESCE(summary,'')<>'' ORDER BY id DESC").all(dn))
        .forEach(c => { const text = `${c.direction || ''} call, ${c.outcome || 'no outcome'}: ${String(c.summary).slice(0, 400)}`; out.calls.push({ at: c.created_at, text }); scan.push({ at: c.created_at, text, source: 'earlier call' }); });
    }
  } catch (e) {
    if (e.contextRead) return { ok: false, reason: e.message };
    return { ok: false, reason: 'could not read notes and earlier mail: ' + e.message };
  }
  for (const n of out.notes) scan.push({ at: n.at, text: n.text, source: n.source });
  // Stop request: the newest matching one decides the year. Past its year, contact may resume.
  const hits = scan.filter(h => STOP_RE.test(String(h.text || '')));
  if (hits.length) {
    const newest = hits.reduce((a, b) => (whenMs(b.at) > whenMs(a.at) ? b : a));
    const at = whenMs(newest.at), until = at + STOP_DAYS * DAY_MS;
    if (now < until) {
      out.stopAt = new Date(at).toISOString();
      out.stopUntil = new Date(until).toISOString();
      out.stop = `they asked us to stop contacting them (${newest.source}, ${out.stopAt.slice(0, 10)}); no contact until ${out.stopUntil.slice(0, 10)}`;
    }
  }
  out.briefing = briefing(out);
  return out;
}

function briefing(ctx) {
  const lines = [];
  if (ctx.stop) lines.push(`STOP REQUEST: ${ctx.stop}. Do not contact them.`);
  if (ctx.notes.length) lines.push('NOTES ON THIS PERSON (read before you write or speak):', ...ctx.notes.slice(0, 20).map(n => `- ${n.source}${n.at ? ' (' + String(n.at).slice(0, 10) + ')' : ''}: ${String(n.text).replace(/\s+/g, ' ').slice(0, 500)}`));
  if (ctx.calls.length) lines.push('EARLIER CALLS:', ...ctx.calls.slice(0, 8).map(c => `- ${String(c.at || '').slice(0, 10)} ${c.text.replace(/\s+/g, ' ')}`));
  if (ctx.thread.length) lines.push('EARLIER EMAILS, newest first (read these so you do not repeat, contradict or ignore them):', ...ctx.thread.map(t => `- ${String(t.at || '').slice(0, 10)} ${t.dir}: "${t.subject}" ${String(t.text).replace(/\s+/g, ' ').slice(0, 300)}`));
  if (!lines.length) lines.push('No earlier notes, calls or emails for this person.');
  return lines.join('\n');
}

// Gate for calls and automated sends: { ok: true, context } or { ok: false, reason }. Nothing is sent when ok is false.
function checkBeforeContact(db, target) {
  const ctx = readContext(db, target);
  if (!ctx.ok) return { ok: false, reason: 'held: ' + ctx.reason };
  if (ctx.stop) return { ok: false, reason: 'held: ' + ctx.stop };
  return { ok: true, context: ctx };
}

// Wraps the app's mailer so email to a person goes through the read-first check.
// - Stop request inside its year: holds ALL email to that person, automated and owner-typed.
// - Unreadable record: holds automated email only.
// A held automated email returns { suppressed: true, reason }, the shape the existing senders handle, so nothing is sent.
// A held owner-typed email throws "Not sent: ...", so the owner sees the reason instead of a false "sent".
// Every hold is written to the audit log.
// Global email pause (off by default). CONTACT_EMAIL_PAUSE=1 holds all mail to anyone outside the office's own
// addresses, automated and owner-typed alike, until the switch is turned off again.
const OFFICE_EMAIL_ENV = ['NOTIFY_EMAIL', 'ADMIN_EMAIL', 'FROM_EMAIL', 'SMTP_USER', 'ALERT_EMAIL'];
const pauseOn = () => /^(1|true|yes|on)$/i.test(String(process.env.CONTACT_EMAIL_PAUSE || '').trim());
function pausedFor(to) {
  if (!pauseOn()) return null;
  const office = new Set(['info@brightclean.net']);
  for (const k of OFFICE_EMAIL_ENV) if (process.env[k]) office.add(String(process.env[k]).trim().toLowerCase());
  const addrs = String(to || '').toLowerCase().match(/[^\s<>,;]+@[^\s<>,;]+/g) || [];
  if (addrs.length && addrs.every(a => office.has(a))) return null; // our own inboxes still get mail
  return 'email pause is on (CONTACT_EMAIL_PAUSE); no mail goes to outside addresses';
}

function guardMailer(raw, db) {
  if (!raw || typeof raw.sendMail !== 'function') return raw;
  const guarded = Object.create(raw);
  guarded.sendMail = async (msg) => {
    if (!msg || !msg.to) return raw.sendMail(msg);
    // Every recipient counts: to, cc and bcc. A hold on any one address holds the whole message.
    const everyone = [msg.to, msg.cc, msg.bcc].filter(Boolean).join(', ');
    const paused = pausedFor(everyone);
    if (paused) {
      try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(msg.automated ? 'automation' : 'owner', msg.automated ? 'automated email held' : 'email held', 'email', null, `${String(msg.to || '').slice(0, 200)} | ${paused}`.slice(0, 400), new Date().toISOString()); } catch { /* log is best effort */ }
      if (msg.automated) return { suppressed: true, reason: paused };
      throw new Error('Not sent: ' + paused);
    }
    const addrs = [...new Set(String(everyone).toLowerCase().match(/[^\s<>,;]+@[^\s<>,;]+/g) || [])];
    let gate = { ok: true };
    for (const a of addrs) { const g = checkBeforeContact(db, { email: a }); if (!g.ok) { gate = g; break; } }
    if (!gate.ok) {
      const isStop = /asked us to stop/.test(gate.reason);
      if (!msg.automated && !isStop) return raw.sendMail(msg); // owner-typed, record unreadable: not held (only a stop request holds owner mail)
      const reason = gate.reason.replace(/^held: /, '');
      try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(msg.automated ? 'automation' : 'owner', msg.automated ? 'automated email held' : 'email held', 'email', null, `${String(msg.to || '').slice(0, 200)} | ${reason}`.slice(0, 400), new Date().toISOString()); } catch { /* log is best effort */ }
      if (msg.automated) return { suppressed: true, reason };
      throw new Error('Not sent: ' + reason);
    }
    return raw.sendMail(msg);
  };
  return guarded;
}

module.exports = { readContext, briefing, checkBeforeContact, guardMailer, STOP_RE, STOP_DAYS, digitsOf };

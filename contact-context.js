// Read before contact. Before the system places a call or sends or drafts an email to someone, it reads that person's notes,
// earlier calls and earlier emails (both directions) and builds a briefing from them. A call or automated email is held when:
//   - the notes or earlier mail could not be read (a real database error, not an empty history), or
//   - the notes or the person's own earlier messages ask us to stop (do not call, unsubscribe, not interested, wrong number).
// The briefing is also given to the AI that writes the email or runs the call, so it answers in light of what was already said.
// Code can check that the reading happened and what it said; it cannot check how well the model understood it.

const STOP_RE = /\b(do not (call|contact|e-?mail|text|message)|don'?t (call|contact|e-?mail|text|message)|stop (calling|contacting|emailing|texting|sending|messaging)|unsubscribe|remove (me|us) from|not interested|wrong number|do not disturb|take (me|us) off)\b/i;
const digitsOf = p => String(p || '').replace(/\D/g, '').slice(-10);

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// Reads everything known about one person. Returns { ok: true, ... } or { ok: false, reason } when a read failed.
function readContext(db, { email = '', phone = '', customerId = null, leadId = null } = {}) {
  let addr = String(email || '').trim().toLowerCase();
  let cid = customerId || null;
  const dn = digitsOf(phone);
  const out = { ok: true, notes: [], thread: [], calls: [], stop: null, briefing: '' };
  const step = (what, fn) => {
    try { return fn(); } catch (e) { throw Object.assign(new Error(`could not read ${what}: ${e.message}`), { contextRead: true }); }
  };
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
      step('customer notes', () => db.prepare('SELECT body, created_at FROM customer_notes WHERE customer_id=? ORDER BY id DESC LIMIT 30').all(cid))
        .forEach(n => out.notes.push({ source: 'customer note', at: n.created_at, text: String(n.body || '') }));
    }
    // Earlier emails, both directions, newest first.
    if (addr) {
      if (hasTable(db, 'inbox_messages')) step('inbox', () => db.prepare('SELECT subject, preview, received_at AS at FROM inbox_messages WHERE lower(from_addr)=? ORDER BY received_at DESC LIMIT 15').all(addr))
        .forEach(m => out.thread.push({ dir: 'from them', at: m.at, subject: m.subject || '', text: String(m.preview || '') }));
      if (hasTable(db, 'sent_messages')) step('sent mail', () => db.prepare('SELECT subject, preview, COALESCE(sent_at, created_at) AS at FROM sent_messages WHERE lower(to_addr)=? ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 15').all(addr))
        .forEach(m => out.thread.push({ dir: 'to them', at: m.at, subject: m.subject || '', text: String(m.preview || '') }));
      out.thread.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      out.thread = out.thread.slice(0, 15);
    }
    // Earlier calls with a summary.
    if (dn && hasTable(db, 'calls')) {
      step('calls', () => db.prepare("SELECT created_at, outcome, direction, summary FROM calls WHERE substr(replace(replace(replace(replace(COALESCE(phone,''),' ',''),'-',''),'(',''),')',''),-10)=? AND COALESCE(summary,'')<>'' ORDER BY id DESC LIMIT 8").all(dn))
        .forEach(c => out.calls.push({ at: c.created_at, text: `${c.direction || ''} call, ${c.outcome || 'no outcome'}: ${String(c.summary).slice(0, 400)}` }));
    }
  } catch (e) {
    if (e.contextRead) return { ok: false, reason: e.message };
    return { ok: false, reason: 'could not read notes and earlier mail: ' + e.message };
  }
  // Stop requests: in a note, a call summary, or the person's own message.
  const hit = [...out.notes.map(n => n.text), ...out.calls.map(c => c.text), ...out.thread.filter(t => t.dir === 'from them').map(t => t.text)].find(t => STOP_RE.test(t));
  if (hit) out.stop = 'the notes or their earlier message ask us to stop contacting them';
  out.briefing = briefing(out);
  return out;
}

function briefing(ctx) {
  const lines = [];
  if (ctx.notes.length) lines.push('NOTES ON THIS PERSON (read before you write or speak):', ...ctx.notes.slice(0, 20).map(n => `- ${n.source}${n.at ? ' (' + String(n.at).slice(0, 10) + ')' : ''}: ${String(n.text).replace(/\s+/g, ' ').slice(0, 500)}`));
  if (ctx.calls.length) lines.push('EARLIER CALLS:', ...ctx.calls.map(c => `- ${String(c.at || '').slice(0, 10)} ${c.text.replace(/\s+/g, ' ')}`));
  if (ctx.thread.length) lines.push('EARLIER EMAILS, newest first (read these so you do not repeat, contradict or ignore them):', ...ctx.thread.map(t => `- ${String(t.at || '').slice(0, 10)} ${t.dir}: "${t.subject}" ${String(t.text).replace(/\s+/g, ' ').slice(0, 300)}`));
  if (!lines.length) lines.push('No earlier notes, calls or emails for this person.');
  return lines.join('\n');
}

// Gate for automated sends: returns { ok: true, context } or { ok: false, reason }. Nothing is sent when ok is false.
function checkBeforeContact(db, target) {
  const ctx = readContext(db, target);
  if (!ctx.ok) return { ok: false, reason: 'held: ' + ctx.reason };
  if (ctx.stop) return { ok: false, reason: 'held: ' + ctx.stop };
  return { ok: true, context: ctx };
}

// Wraps the app's mailer so every automated email goes through the read-first check. Owner-typed mail is not automated and is not changed.
// A held email returns { suppressed: true, reason }, the same shape the existing senders already handle, so nothing is sent.
function guardMailer(raw, db) {
  if (!raw || typeof raw.sendMail !== 'function') return raw;
  const guarded = Object.create(raw);
  guarded.sendMail = async (msg) => {
    if (!msg || !msg.automated) return raw.sendMail(msg);
    const gate = checkBeforeContact(db, { email: msg.to });
    if (!gate.ok) {
      try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'automated email held', 'email', null, `${String(msg.to || '').slice(0, 200)} | ${gate.reason}`.slice(0, 400), new Date().toISOString()); } catch { /* log is best effort */ }
      return { suppressed: true, reason: gate.reason };
    }
    return raw.sendMail(msg);
  };
  return guarded;
}

module.exports = { readContext, briefing, checkBeforeContact, guardMailer, STOP_RE, digitsOf };

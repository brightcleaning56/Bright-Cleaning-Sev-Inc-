// Customer replies: when an EXISTING customer writes in, the AI sends a short acknowledgement from the app's mailer.
// OFF until the owner turns on "Reply to customer emails automatically" in AI settings (ai_settings key auto_customer_reply).
// Prospects, outreach, and anything about money, scheduling, complaints or damage always stay with a person.
// Sending goes through the app's mailer (Postmark/SMTP), not the read-only Outlook connection in m365.js.
const DAILY_CAP = 5;
const SKIP_SENDER = /no-?reply|do-?not-?reply|mailer-daemon|postmaster/i;
const SKIP_SUBJECT = /automatic reply|auto-?reply|out of office|undeliver|delivery (status|failure)|read receipt/i;
const NEEDS_PERSON = /complain|damage|lawsuit|attorney|lawyer|refund|cancel|unhappy|angry|terrible|disappoint|broken|injur|claim|dispute|overcharg|invoice|price|pricing|how much|quote|estimate|cost|\brate\b|\$|schedul|reschedul|availab|when can|contract/i;
const PRICE_RE = /\$\s*\d|\d[\d,.]*\s*(dollars?|bucks|cents?|percent|%)|\bper\s+(sq|square|hour|hr|month|visit)\b|\/\s*(sq|square|hr|hour|month|visit)\b/i;
const SYSTEM = `You write replies for Bright Cleaning Sev Inc., a cleaning company in Des Moines, Iowa (phone +1 (515) 303-3024).
Reply to an existing customer's email in two to four plain sentences. Thank them, say a team member will follow up, and invite them to reply or call.
Never state or estimate prices, never promise dates, crews or availability, never approve or change work, never sign with a person's name.
Output only the email body.`;

// Pure decision: returns the reason to skip, or null when the reply may be sent.
function decide(s) {
  if (!s.enabled) return 'switch is off';
  if (!s.aiReady) return 'AI is off';
  if (!s.customer) return 'not an existing customer (prospects are never answered automatically)';
  if (SKIP_SENDER.test(s.from || '') || SKIP_SUBJECT.test(s.subject || '')) return 'automatic mail';
  if (NEEDS_PERSON.test(`${s.subject || ''} ${s.preview || ''}`)) return 'needs a person';
  if (s.repliedRecently) return 'already replied to this customer in the last 24 hours';
  if (s.sentToday >= DAILY_CAP) return 'daily limit reached';
  return null;
}

// msg: { from_addr, from_name, subject, preview, customer_id }. aiCall and mailer are passed in so this can be tested.
async function handle({ db, aiCall, mailer, msg, from = process.env.FROM_EMAIL || 'info@brightclean.net' }) {
  // Automatic replies wait for business hours (Mon-Fri 8am-6pm Central). The draft for the owner is still made.
  if (!require('./automation-guard').inBusinessHours(new Date()) && process.env.AUTO_EMAIL_ANYTIME !== '1') return;
  const enabled = (db.prepare("SELECT value FROM ai_settings WHERE key='auto_customer_reply'").get() || {}).value === '1';
  const since = new Date(Date.now() - 864e5).toISOString();
  const repliedRecently = !!db.prepare("SELECT 1 FROM audit_log WHERE action='sent automatic customer reply' AND entity_id=? AND created_at>=?").get(msg.customer_id, since);
  const sentToday = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='sent automatic customer reply' AND created_at>=?").get(since).n;
  const reason = decide({ enabled, aiReady: typeof aiCall === 'function' && !!mailer, customer: !!msg.customer_id, from: msg.from_addr, subject: msg.subject, preview: msg.preview, repliedRecently, sentToday });
  if (reason) return { sent: false, reason };
  // Read the notes and earlier emails first. An unreadable record, or a request to stop, holds the reply.
  const ctx = require('./contact-context').readContext(db, { email: msg.from_addr, customerId: msg.customer_id });
  if (!ctx.ok || ctx.stop) return { sent: false, reason: 'held: ' + (ctx.reason || ctx.stop) };
  const text = await aiCall([{ role: 'user', content: `Customer email.\nFrom: ${msg.from_name || 'customer'}\nSubject: ${msg.subject || ''}\nMessage:\n"""${String(msg.preview || '').slice(0, 1000)}"""\n\n${ctx.briefing}\n\nWrite the reply.` }], SYSTEM, 300);
  const body = String(text || '').trim();
  if (body.length < 20 || PRICE_RE.test(body)) return { sent: false, reason: 'draft was not safe to send' };
  const subject = /^re:/i.test(msg.subject || '') ? msg.subject : 'Re: ' + (msg.subject || 'your message');
  const r = await mailer.sendMail({ from, to: msg.from_addr, subject: subject.slice(0, 200), text: body + '\n\nBright Cleaning Sev Inc.', automated: true });
  if (r && r.suppressed) return { sent: false, reason: 'blocked: ' + r.reason };
  db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'sent automatic customer reply', 'customer', msg.customer_id, subject.slice(0, 200), new Date().toISOString());
  try { db.prepare('INSERT INTO ai_outcomes(created_at,kind,ref_id,outcome,draft,final) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), 'customer_reply', msg.customer_id, 'auto_sent', body, body); } catch { /* outcome log is optional */ }
  return { sent: true };
}

module.exports = { decide, handle, DAILY_CAP, PRICE_RE, SYSTEM };

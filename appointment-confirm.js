const { schedInterval } = require('./sched-guard');
// Appointment confirmations: a customer with a Scheduled visit in the next two days gets ONE confirmation email with the
// date, time and address. Plain template, no AI. OFF until the owner turns on "Send appointment confirmations automatically"
// (ai_settings key auto_appointment_confirm). Tentative, cancelled or done visits are never confirmed.
const WINDOW_DAYS = 2, MAX_PER_RUN = 20;

function fmtDate(iso) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
function fmtTime(v) {
  if (!v.start_time) return 'to be confirmed';
  return v.end_time ? `${v.start_time} to ${v.end_time}` : v.start_time;
}
function body(v) {
  const first = String(v.name || '').trim().split(/\s+/)[0] || 'there';
  return `Hello ${first},\n\nThis confirms your Bright Clean visit:\n\n${v.title}\nDate: ${fmtDate(v.date)}\nTime: ${fmtTime(v)}\nAddress: ${v.address || 'to be confirmed'}\n\nIf anything has changed, reply to this email or call +1 (515) 303-3024.\n\nBright Cleaning Sev Inc.`;
}

// Visits due now: Scheduled, dated today through the window, with a customer email, and not confirmed before.
function due(db, today) {
  const end = new Date(Date.parse(today + 'T12:00:00Z') + WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  return db.prepare(`SELECT v.id, v.title, v.date, v.start_time, v.end_time, v.address, c.email, c.name
    FROM visits v JOIN customers c ON c.id = v.customer_id
    WHERE v.status = 'Scheduled' AND v.date >= ? AND v.date <= ? AND c.email IS NOT NULL AND c.email <> ''
      AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'sent appointment confirmation' AND a.entity_id = v.id)
    ORDER BY v.date, v.id LIMIT ?`).all(today, end, MAX_PER_RUN);
}

// One sweep. Returns how many confirmations were sent. mailer and today are passed in so this can be tested.
async function runOnce({ db, mailer, today, from = process.env.FROM_EMAIL || 'info@brightclean.net' }) {
  const on = (db.prepare("SELECT value FROM ai_settings WHERE key='auto_appointment_confirm'").get() || {}).value === '1';
  if (!on || !mailer) return 0;
  // Confirmations go out in business hours only; the sweep runs again later and picks up what is still due.
  if (!require('./automation-guard').inBusinessHours(new Date()) && process.env.AUTO_EMAIL_ANYTIME !== '1') return 0;
  let n = 0;
  for (const v of due(db, today)) {
    // One failed send must not stop the rest of the sweep; this visit is tried again on the next run.
    let r;
    try { r = await mailer.sendMail({ from, to: v.email, subject: `Your Bright Clean visit on ${fmtDate(v.date)}`, text: body(v), automated: true }); }
    catch (e) { console.error('appointment confirmation failed for visit', v.id, e.message); continue; }
    if (r && r.suppressed) continue;
    db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'sent appointment confirmation', 'visit', v.id, v.title, new Date().toISOString());
    n++;
  }
  return n;
}

// Background sweep every 30 minutes (never blocks the server).
function start(db, getMailer) {
  const t = schedInterval(() => {
    runOnce({ db, mailer: getMailer && getMailer(), today: require('./bizdate').today() }).catch(e => console.error('appointment confirmations failed', e.message));
  }, Number(process.env.APPOINTMENT_CONFIRM_MS) || 1800000);
  t.unref && t.unref();
  return t;
}

module.exports = { runOnce, due, body, start, WINDOW_DAYS };

// One rule book for every automated customer email: introductions, lead follow-ups, proposal follow-ups and reminders,
// and invoice reminders. Each sender asks check() before it sends and calls record() after a successful send.
//  - Business hours only: Monday to Friday, 8am to 6pm Central. Outside them the send waits for a later sweep.
//  - One email of any kind per address per calendar day (Central), so one customer never gets two in a day.
//  - A daily cap on automated sends (AUTO_EMAIL_DAILY_CAP, default 40). Once it is reached the rest wait for tomorrow.
//  - Generic company inboxes (info@, office@, sales@ and similar) never get automated email: a person follows up.
//  - Suppressed addresses (opted out, bounced, declined) are never emailed (emailsuppress).
// "permanent" refusals will not change by waiting; the others are retried on a later sweep.
const ES = require('./emailsuppress');
const bizdate = require('./bizdate');

const DAILY_CAP = () => Number(process.env.AUTO_EMAIL_DAILY_CAP) || 40;
const GENERIC = /^(info|office|sales|admin|hello|contact|support|noreply|no-reply|donotreply|billing|accounts?|accounting|mail|team|hr|jobs?|careers|bids?|estimates?|service|help|webmaster)@/i;

function ensure(db) {
  // Same table emailsuppress.js creates, so the check works even before that module has run.
  db.exec(`CREATE TABLE IF NOT EXISTS email_suppression(
    address TEXT PRIMARY KEY, reason TEXT NOT NULL, source TEXT, detail TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS automation_sends(id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT NOT NULL, kind TEXT NOT NULL, ref_id INTEGER, created_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS automation_sends_addr ON automation_sends(address, created_at)');
}

// Hour (0-23) and weekday in Central time.
function centralParts(d) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false });
  const p = {}; for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { wd: p.weekday, hour: Number(p.hour) % 24 };
}
function inBusinessHours(d) {
  const { wd, hour } = centralParts(d);
  return !['Sat', 'Sun'].includes(wd) && hour >= 8 && hour < 18;
}

// May this automated email go to this address now? { ok: true } or { ok: false, reason, permanent }.
function check(db, { address, generic_ok = false } = {}, now = new Date()) {
  ensure(db);
  const a = String(address || '').trim().toLowerCase();
  if (!a) return { ok: false, permanent: true, reason: 'no email address' };
  if (ES.isSuppressed(db, a)) return { ok: false, permanent: true, reason: 'address is suppressed (opted out, bounced or declined)' };
  if (!generic_ok && GENERIC.test(a)) return { ok: false, permanent: true, reason: 'generic company inbox: a person follows up' };
  // AUTO_EMAIL_ANYTIME=1 is for the test suite only, which runs reminders at simulated times. Never set it on the live site.
  if (!inBusinessHours(now) && process.env.AUTO_EMAIL_ANYTIME !== '1') return { ok: false, permanent: false, reason: 'outside business hours (Mon-Fri 8am-6pm Central)' };
  const dayStart = bizdate.startUTC(bizdate.today(now));
  if (db.prepare("SELECT 1 FROM email_log WHERE lower(to_addr)=? AND status='sent' AND created_at>=? LIMIT 1").get(a, dayStart)) return { ok: false, permanent: false, reason: 'already emailed today' };
  if (db.prepare('SELECT 1 FROM automation_sends WHERE address=? AND created_at>=? LIMIT 1').get(a, dayStart)) return { ok: false, permanent: false, reason: 'already emailed today' };
  const used = db.prepare('SELECT COUNT(*) n FROM automation_sends WHERE created_at>=?').get(dayStart).n;
  if (used >= DAILY_CAP()) return { ok: false, permanent: false, reason: `daily automated email limit (${DAILY_CAP()}) reached; the rest wait for tomorrow` };
  return { ok: true };
}

// Counts a successful automated send against today's limits.
function record(db, address, kind, refId, now = new Date()) {
  ensure(db);
  db.prepare('INSERT INTO automation_sends(address,kind,ref_id,created_at) VALUES(?,?,?,?)').run(String(address || '').trim().toLowerCase(), kind, refId || null, now.toISOString());
}

module.exports = { check, record, inBusinessHours, GENERIC, DAILY_CAP };

// Mail triage: decides what kind of email each message is, and who should own it.
//  - person:    a real email from a person. It gets a task on the work queue and an owner.
//  - automated: system mail (DMARC reports, quarantine notices, delivery reports, account and security notices, vendor
//               "access will end" notices, no-reply senders). It never reaches the queue, gets no task and no automatic reply.
//  - marketing: newsletters, promotions and webinars. Same handling as automated.
// Hidden mail stays in the database (so duplicates are still caught and the record is kept); the queue simply never shows it.
// Routing, for person mail only: owner, finance, sales, manager or general. The owner is the person with that role on the
// staff list (admin_users). Nothing here sends mail or changes a customer record.
// Senders that only machines use. Automated for anyone we do not know; a known customer's portal notice can need action, so it stays.
const STRONG_SENDER = /^(no-?reply[\w.+-]*|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?|dmarc[\w.+-]*)$/i;
// Senders that are often machines but also used by real companies (bid platforms send bid invitations from notifications@).
// They are hidden only when the text is also a notice or a promotion, and never for a known contact.
const WEAK_SENDER = /^(notifications?|notify|alerts?|automated|system|reports?|digest|newsletters?|marketing|promo(tions?)?|updates?|news|offers?)$/i;
// Machine notices in the subject or preview. Strong ones hide mail from anyone.
const AUTO_TEXT = /\b(dmarc|report domain|report-id|quarantine list|delivery (status )?(notification|failure)|undeliverable|mail delivery|out of office|automatic reply|auto-?reply|verification code|one-time (code|passcode)|password reset|password (successfully )?(updated|changed)|changed (your )?password|reset your password|account login link|login link|account manager (was |has been )?changed|security alert|new sign-?in|two-factor|will end soon)\b/i;
// Weaker notice wording. Hides mail only from people we do not know.
const AUTO_TEXT_WEAK = /\b((your|the) (\w+ ){0,2}(access|trial|subscription|account|plan) (will|has) (end|expire|been|ended|expired)\w*|renewal (notice|reminder)|receipt for your)\b/i;
// Newsletters, promotions and webinars. Hidden only from people we do not know.
const MARKETING_TEXT = /\b(unsubscribe|manage (your )?preferences|view (this |in )?(email|browser|online)|webinar|newsletter|limited[- ]time|\d{1,2}% off|sale ends|special offer|exclusive offer|act now|free trial|don'?t miss|last chance|promo(tion)? code|coupon|flash sale|shop now|register now|book now and save)\b/i;

// Who should own a person's email. Owner first, then finance, sales, manager, general.
const OWNER_RE = /\b(lawyer|attorney|legal|lawsuit|sue|insurance claim|complaint|complain\w*|dispute|cancel (my|our|the) (contract|service)|terminat\w+|speak (to|with) (the )?owner|escalat\w*)\b/i;
const FINANCE_RE = /\b(invoices?|payments?|paid|receipts?|billing|bills?|refunds?|accounting|accountant|bookkeep\w*|funding|loans?|financ\w*|bank|tax(es)?|w-?9|1099|payroll|remittance|credit card|quickbooks|past due|overdue)\b/i;
const SALES_RE = /\b(quotes?|estimates?|proposals?|bids?|bidding|pricing|prices?|rfps?|rfqs?|walk-?through|site visit|interested|new project|service request|request for (a )?(quote|proposal|bid|estimate)|vendor registration|prequalif\w*)\b/i;
const MANAGER_RE = /\b(schedul\w*|crews?|appointments?|cleaning|damage[sd]?|punch list|inspections?|reinspections?|keys?|quality|late|missed)\b/i;

const ROUTES = {
  owner: ['owner'],
  finance: ['manager', 'owner'],
  sales: ['sales', 'manager', 'owner'],
  manager: ['manager', 'owner'],
  general: ['staff', 'manager', 'owner']
};

// Pure: { triage, role, reason }. A known contact is a lead or customer: their mail is hidden only for strong notices (for example a DMARC report).
function classify(msg = {}) {
  const from = String(msg.from_addr || '').trim().toLowerCase();
  const local = from.split('@')[0] || '';
  const domain = from.split('@')[1] || '';
  const text = `${msg.subject || ''} ${msg.preview || ''}`;
  const known = !!(msg.lead_id || msg.customer_id);
  if (!from) return { triage: 'automated', role: null, reason: 'no sender address' };
  if (/dmarc/.test(domain) || (!known && STRONG_SENDER.test(local))) return { triage: 'automated', role: null, reason: 'machine sender' };
  if (AUTO_TEXT.test(text)) return { triage: 'automated', role: null, reason: 'system notice' };
  if (!known && AUTO_TEXT_WEAK.test(text)) return { triage: 'automated', role: null, reason: 'system notice' };
  if (!known && MARKETING_TEXT.test(text)) return { triage: 'marketing', role: null, reason: 'newsletter or promotion' };
  if (OWNER_RE.test(text)) return { triage: 'person', role: 'owner', reason: 'owner matter' };
  if (FINANCE_RE.test(text)) return { triage: 'person', role: 'finance', reason: 'accounting or payment' };
  if (SALES_RE.test(text) || msg.lead_id) return { triage: 'person', role: 'sales', reason: msg.lead_id && !SALES_RE.test(text) ? 'lead email' : 'sales request' };
  if (MANAGER_RE.test(text) || msg.customer_id) return { triage: 'person', role: 'manager', reason: msg.customer_id && !MANAGER_RE.test(text) ? 'customer email' : 'operations' };
  return { triage: 'person', role: 'general', reason: 'general' };
}

// The source for person mail: a subquery that drops automated and marketing mail. It is built from the table as it is, so it
// works in every database (a database without the triage columns reads all mail, as it did before triage existed).
function personMail(db) {
  const cols = db.prepare('PRAGMA table_info(inbox_messages)').all().map(c => c.name);
  if (!cols.includes('triage')) return 'inbox_messages';
  return "(SELECT * FROM inbox_messages WHERE COALESCE(triage, 'person') = 'person')";
}

// Every received email, including automated and marketing mail, so the Email Center never hides a message because of its type.
// Each row keeps its triage, and the Email Center files automated and marketing mail under its own category.
function visibleMail(db) {
  const cols = db.prepare('PRAGMA table_info(inbox_messages)').all().map(c => c.name);
  if (!cols.includes('triage')) return "(SELECT *, 'person' AS triage_kind FROM inbox_messages)";
  return "(SELECT *, COALESCE(triage, 'person') AS triage_kind FROM inbox_messages)";
}

function ensureColumns(db) {
  const cols = db.prepare('PRAGMA table_info(inbox_messages)').all().map(c => c.name);
  for (const [c, t] of [['triage', 'TEXT'], ['triage_role', 'TEXT'], ['triage_reason', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE inbox_messages ADD COLUMN ${c} ${t}`);
  }
}

// Staff by role, for routing. The owner account from the environment counts when it is not on the staff list.
function staffByRole(db) {
  const out = {};
  for (const r of db.prepare('SELECT email, name, role FROM admin_users ORDER BY id').all()) {
    const role = r.role || 'staff';
    if (!out[role]) out[role] = { email: String(r.email).toLowerCase(), name: r.name || r.email };
  }
  const env = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (env && !out.owner) out.owner = { email: env, name: 'Owner' };
  return out;
}

// Name for every staff email (used on the queue, so names show instead of addresses).
function nameMap(db) {
  const m = {};
  for (const r of db.prepare('SELECT email, name FROM admin_users').all()) m[String(r.email).toLowerCase()] = r.name || r.email;
  const env = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (env && !m[env]) m[env] = 'Owner';
  return m;
}

// The person a role routes to. Null when nobody holds that role.
function pick(staff, role) {
  for (const r of ROUTES[role] || []) if (staff[r]) return staff[r];
  return null;
}

// Classifies one arriving email and records the result. Returns the triage. Automatic owner for person mail is set
// through the work engine, the same way a person would assign it.
function triageNew(db, messageId, msg) {
  ensureColumns(db);
  const c = classify(msg);
  db.prepare('UPDATE inbox_messages SET triage=?, triage_role=?, triage_reason=? WHERE id=?').run(c.triage, c.role, c.reason, Number(messageId));
  // Appointment proposals are recorded before routing, so a routing problem cannot skip them.
  if (c.triage === 'person') { try { require('./appointment-proposals').recordFromMessage(db, messageId, {}); } catch (e) { console.error('appointment proposal failed', e.message); } }
  if (c.triage === 'person') {
    const who = pick(staffByRole(db), c.role);
    if (who) {
      try { require('./work-engine').applyEmailAction(db, Number(messageId), { action: 'assign', assigned_to: who.email }, 'auto-triage'); }
      catch (e) { console.error('auto-assign of email failed', e.message); }
    }
  }
  return c;
}

// Rules version. When the rules change, existing mail is classed again once (owners are not changed).
const RULES_VERSION = '4';
// Existing mail that was never classified, or was classed under older rules, is classed here.
function backfill(db) {
  ensureColumns(db);
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  const v = db.prepare("SELECT value FROM settings WHERE key='mail_triage_rules'").get();
  const all = !v || v.value !== RULES_VERSION;
  const rows = db.prepare(all ? 'SELECT id, from_addr, from_name, subject, preview, lead_id, customer_id FROM inbox_messages'
    : 'SELECT id, from_addr, from_name, subject, preview, lead_id, customer_id FROM inbox_messages WHERE triage IS NULL').all();
  const up = db.prepare('UPDATE inbox_messages SET triage=?, triage_role=?, triage_reason=? WHERE id=?');
  for (const r of rows) { const c = classify(r); up.run(c.triage, c.role, c.reason, r.id); }
  if (all) db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('mail_triage_rules',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(RULES_VERSION, new Date().toISOString());
  return rows.length;
}

// Suggested person per role, shown on mail that has no owner yet.
function suggestions(db) {
  const staff = staffByRole(db);
  const out = {};
  for (const role of Object.keys(ROUTES)) { const w = pick(staff, role); if (w) out[role] = w; }
  return out;
}

module.exports = { classify, triageNew, backfill, ensureColumns, personMail, visibleMail, staffByRole, nameMap, suggestions, pick, ROUTES, AUTO_TEXT, AUTO_TEXT_WEAK, MARKETING_TEXT };

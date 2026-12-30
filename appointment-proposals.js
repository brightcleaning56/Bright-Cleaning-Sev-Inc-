// Appointment proposals: an email that asks for a visit or a time change becomes one open proposal for the team to decide.
// A proposal is never an agreed appointment. Confirming one records the team's decision and opens one internal work item
// to book the visit. Nothing is written to the calendar, nothing is sent to the customer, and no existing event is moved.
// Calendar writes wait for Outlook write access.
// Duplicate guard: one open proposal per email conversation (or per sender when the conversation id is missing).
const { classifyIntent } = require('./email-intent');

const PROPOSAL_INTENTS = ['appointment_request', 'appointment_change'];
const OPEN = 'proposed';
const DECIDE = { confirm: 'confirmed', dismiss: 'dismissed' };

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS appointment_proposals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inbox_message_id INTEGER UNIQUE NOT NULL,
    conversation_id TEXT,
    from_addr TEXT,
    from_name TEXT,
    intent TEXT NOT NULL,
    summary TEXT,
    status TEXT NOT NULL DEFAULT '${OPEN}',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT
  )`);
}

const isInternal = s => /@brightclean\.net$/i.test(String(s || '').trim());

// Records a proposal for an arriving person email when it asks for an appointment. Returns the proposal, or null when the
// email does not ask for one. An existing open proposal for the same conversation is returned instead of making a second one.
function recordFromMessage(db, messageId, msg = {}, at = new Date().toISOString()) {
  ensureTables(db);
  const row = db.prepare('SELECT id, from_addr, from_name, subject, preview, conversation_id, lead_id, customer_id FROM inbox_messages WHERE id=?').get(Number(messageId));
  if (!row) return null;
  const from = String(row.from_addr || '').trim().toLowerCase();
  if (!from || isInternal(from)) return null;
  const c = classifyIntent({ ...row, link: msg.link || (row.lead_id ? { type: 'lead' } : null) });
  if (!PROPOSAL_INTENTS.includes(c.intent)) return null;
  const existing = row.conversation_id
    ? db.prepare("SELECT * FROM appointment_proposals WHERE status=? AND conversation_id=? ORDER BY id LIMIT 1").get(OPEN, row.conversation_id)
    : db.prepare("SELECT * FROM appointment_proposals WHERE status=? AND conversation_id IS NULL AND from_addr=? ORDER BY id LIMIT 1").get(OPEN, from);
  if (existing) return existing;
  const summary = String(row.preview || row.subject || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  db.prepare('INSERT OR IGNORE INTO appointment_proposals(inbox_message_id, conversation_id, from_addr, from_name, intent, summary, status, created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(row.id, row.conversation_id || null, from, row.from_name || null, c.intent, summary, OPEN, at);
  return db.prepare('SELECT * FROM appointment_proposals WHERE inbox_message_id=?').get(row.id);
}

function list(db, { status = OPEN, limit = 100 } = {}) {
  ensureTables(db);
  // Each proposal carries the customer or lead its email is linked to (from the inbox row), so the team sees whose visit it is.
  const rows = db.prepare(`SELECT p.*, m.customer_id, m.lead_id,
      c.name AS customer_name, c.company AS customer_company,
      l.contact_name AS lead_name, l.company AS lead_company
    FROM appointment_proposals p
    LEFT JOIN inbox_messages m ON m.id = p.inbox_message_id
    LEFT JOIN customers c ON c.id = m.customer_id
    LEFT JOIN leads l ON l.id = m.lead_id
    WHERE p.status=? ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).all(status, Math.min(Number(limit) || 100, 500));
  // The customer's open projects, so the visit can be matched to the job it is for. Read-only.
  const EP = require('./email-projects');
  // The open estimates for the sender or lead, so the team sees the price the visit relates to. Read-only.
  const EE = require('./email-estimates');
  return rows.map(r => ({ ...r, open_projects: EP.openProjectsFor(db, r.customer_id), open_estimates: EE.openEstimatesFor(db, { email: r.from_addr, leadId: r.lead_id }) }));
}

// The team's decision on one proposal. Only an open proposal can be decided, and only once.
function decide(db, id, action, by = null, at = new Date().toISOString()) {
  ensureTables(db);
  const next = DECIDE[action];
  if (!next) throw new Error('Choose confirm or dismiss.');
  const cur = db.prepare('SELECT * FROM appointment_proposals WHERE id=?').get(Number(id));
  if (!cur) throw new Error('That proposal was not found.');
  if (cur.status !== OPEN) throw new Error('This proposal was already ' + cur.status + '.');
  db.prepare('UPDATE appointment_proposals SET status=?, decided_at=?, decided_by=? WHERE id=? AND status=?').run(next, at, by, cur.id, OPEN);
  return db.prepare('SELECT * FROM appointment_proposals WHERE id=?').get(cur.id);
}

function openCount(db) {
  ensureTables(db);
  return db.prepare('SELECT COUNT(*) AS n FROM appointment_proposals WHERE status=?').get(OPEN).n;
}

// A confirmed proposal opens one work item so the team books the visit. The work item is internal: no calendar write, no mail.
// The work engine joins an active item for the same proposal, so a repeat never makes a second one.
function createVisitTask(db, p, by = null) {
  const we = require('./work-engine');
  const name = p.from_name || p.from_addr || 'customer';
  const r = we.create(db, { kind: 'message', ref_type: 'appointment_proposal', ref_id: p.id, title: ('Book visit: ' + name).slice(0, 200), detail: p.summary || null, by });
  return r.id;
}

module.exports = { ensureTables, recordFromMessage, list, decide, openCount, createVisitTask, PROPOSAL_INTENTS, OPEN };

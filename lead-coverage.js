// Lead coverage: every active lead has an accountable owner (a person, or the AI coverage queue), and every active lead
// has a next step. This module only records ownership and reports on it. It never places a call or sends a message:
// automatic outbound calling stays under the outbound_callbacks settings (owner-controlled, legal review gated).
// Run: node tests/lead-coverage-test.js
const bizdate = require('./bizdate');

const OWNER_TYPES = ['human', 'ai'];
const ACTIVE_SQL = "customer_id IS NULL AND COALESCE(status,'') NOT IN ('Won','Lost','Archived') AND COALESCE(stage,'') NOT IN ('done','converted')";

function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(leads)').all().map(c => c.name);
  for (const [c, t] of [['owner_type', 'TEXT'], ['owner_name', 'TEXT'], ['owner_set_at', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE leads ADD COLUMN ${c} ${t}`);
  }
}

// Counts and queues for the coverage view. "today" is the business-local date.
function coverage(db, today = bizdate.today()) {
  const n = (sql, ...args) => (db.prepare(sql).get(...args) || {}).n || 0;
  const counts = {
    active: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL}`),
    unowned: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL} AND (owner_type IS NULL OR owner_type='')`),
    ai_owned: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL} AND owner_type='ai'`),
    human_owned: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL} AND owner_type='human'`),
    no_next_action: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL} AND (follow_up_date IS NULL OR follow_up_date='')`),
    overdue: n(`SELECT COUNT(*) n FROM leads WHERE ${ACTIVE_SQL} AND follow_up_date IS NOT NULL AND follow_up_date<>'' AND follow_up_date<?`, today),
  };
  const queue = db.prepare(`SELECT id, contact_name, company, service, status, stage, owner_type, owner_name, follow_up_date, created_at
    FROM leads WHERE ${ACTIVE_SQL} AND (owner_type IS NULL OR owner_type='' OR follow_up_date IS NULL OR follow_up_date='' OR follow_up_date<?)
    ORDER BY (owner_type IS NULL OR owner_type='') DESC, created_at ASC LIMIT 200`).all(today);
  return { today, counts, queue };
}

// Records who owns a lead. A person taking the lead ('human') ends AI coverage for it. Nothing else changes.
function assign(db, leadId, { owner_type, owner_name }, actor, at = new Date().toISOString()) {
  const id = Number(leadId);
  if (!Number.isInteger(id) || id < 1) return { error: 'Lead id is not valid.', status: 400 };
  if (!OWNER_TYPES.includes(owner_type)) return { error: 'Owner must be a person ("human") or the AI coverage queue ("ai").', status: 400 };
  const name = owner_type === 'ai' ? 'AI coverage' : String(owner_name || '').trim().slice(0, 120);
  if (owner_type === 'human' && !name) return { error: 'Name the person who owns this lead.', status: 400 };
  const lead = db.prepare('SELECT id, owner_type, owner_name FROM leads WHERE id=?').get(id);
  if (!lead) return { error: 'Lead not found.', status: 404 };
  db.prepare('UPDATE leads SET owner_type=?, owner_name=?, owner_set_at=? WHERE id=?').run(owner_type, name, at, id);
  db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)')
    .run(actor || 'admin', 'set lead owner', 'lead', id, `${lead.owner_type || 'none'} → ${owner_type}: ${name}`.slice(0, 300), at);
  return { ok: true, id, owner_type, owner_name: name };
}

// End-of-day figures, from the records themselves. Automatic calls are read from the audit log.
function endOfDayReport(db, day = bizdate.today()) {
  const start = bizdate.startUTC(day);
  const one = (sql, ...args) => (db.prepare(sql).get(...args) || {}).n || 0;
  const cov = coverage(db, day);
  return {
    date: day,
    leads_active: cov.counts.active,
    leads_new_today: one('SELECT COUNT(*) n FROM leads WHERE created_at>=?', start),
    leads_without_owner: cov.counts.unowned,
    leads_ai_covered: cov.counts.ai_owned,
    leads_human_owned: cov.counts.human_owned,
    leads_without_next_action: cov.counts.no_next_action,
    leads_overdue: cov.counts.overdue,
    automatic_calls_placed_today: one("SELECT COUNT(*) n FROM audit_log WHERE action='outbound callback placed' AND created_at>=?", start),
    staff_calls_today: one("SELECT COUNT(*) n FROM calls WHERE created_by<>'automation' AND created_at>=?", start),
    owner_changes_today: one("SELECT COUNT(*) n FROM audit_log WHERE action='set lead owner' AND created_at>=?", start),
  };
}

function mount(app, { db, auth, logAction }) {
  migrate(db);
  app.get('/api/admin/lead-coverage', auth, (req, res) => res.json(coverage(db)));
  app.get('/api/admin/lead-coverage/report', auth, (req, res) => {
    const d = String(req.query.date || '');
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
    res.json(endOfDayReport(db, d || undefined));
  });
  // assign() writes the audit_log row itself, so the route does not add another.
  app.post('/api/admin/lead-coverage/:id/owner', auth, (req, res) => {
    const b = req.body || {};
    const r = assign(db, req.params.id, { owner_type: b.owner_type, owner_name: b.owner_name }, req.user && req.user.email);
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(r);
  });
}

module.exports = { OWNER_TYPES, migrate, coverage, assign, endOfDayReport, mount };

// Bright Clean People Directory.
//
// One permanent identity per person (people.id = person_id). A person may have a login account (admin_users),
// a crew record (employees), both, or neither. Assignments reference person_id, never an email address.
// Authentication permissions and workforce permissions stay separate: this module only links records.
//
// Everything here is idempotent. Schema and backfill run at startup; the migration of existing assignee
// emails is a separate, explicit step (scripts/people-migrate.js) that works on a copy first.

const ASSIGNEE_COLUMNS = [
  // [table, column, what the value is]
  ['customer_issues', 'assigned_to', 'email'],
  ['quality_complaints', 'assigned_manager', 'email'],
  ['quality_complaints', 'supervisor', 'email', 'supervisor_person_id'],
  ['quality_complaint_actions', 'assigned_to', 'email'],
  ['ops_actions', 'owner', 'email'],
  ['conversations', 'assigned_to', 'email'],
  ['conversation_state', 'owner', 'email'],
  ['call_next_action_history', 'next_action_owner', 'email'],
  ['leads', 'assigned_to', 'email'],
  ['work_items', 'assigned_to', 'email'],
  ['inbox_state', 'assigned_to', 'email'],
  ['maintenance_items', 'assigned_to', 'email'],
  ['project_tasks', 'assigned_to', 'email'],
  ['projects', 'manager', 'email'],
  ['inspections', 'inspector', 'email'],
  ['lead_conversions', 'ops_owner', 'name'],
];

const tableHas = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const colHas = (db, t, c) => tableHas(db, t) && db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
const now = () => new Date().toISOString();
const lc = s => String(s || '').trim().toLowerCase();

function addColumn(db, table, def) {
  const name = def.split(' ')[0];
  if (tableHas(db, table) && !colHas(db, table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
}

// ---- Schema (idempotent) -------------------------------------------------------------------------
function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS people(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS people_email_links(
      email TEXT PRIMARY KEY,
      person_id INTEGER NOT NULL,
      kind TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS person_assignments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_type TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'assignee',
      person_id INTEGER NOT NULL,
      assigned_at TEXT NOT NULL,
      assigned_by_person_id INTEGER,
      ended_at TEXT,
      note TEXT);
    CREATE INDEX IF NOT EXISTS ix_person_assignments_item ON person_assignments(item_type, item_id);
    CREATE TABLE IF NOT EXISTS legacy_assignee_history(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      column_name TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      legacy_value TEXT NOT NULL,
      person_id INTEGER,
      status TEXT NOT NULL,
      note TEXT,
      recorded_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ix_legacy_history_row ON legacy_assignee_history(table_name, row_id);
    CREATE TABLE IF NOT EXISTS assignment_history(id INTEGER PRIMARY KEY AUTOINCREMENT, record_type TEXT NOT NULL, record_id INTEGER NOT NULL,
      previous_person_id INTEGER, new_person_id INTEGER, actor_person_id INTEGER, reason TEXT, changed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ix_assignment_history_record ON assignment_history(record_type, record_id);`);
  if (tableHas(db, 'admin_users')) addColumn(db, 'admin_users', 'person_id INTEGER');
  if (tableHas(db, 'employees')) addColumn(db, 'employees', 'person_id INTEGER');
  if (tableHas(db, 'admin_users')) db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_admin_users_person ON admin_users(person_id) WHERE person_id IS NOT NULL');
  if (tableHas(db, 'employees')) db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_employees_person ON employees(person_id) WHERE person_id IS NOT NULL');
  for (const [t, , , target] of ASSIGNEE_COLUMNS) if (tableHas(db, t)) addColumn(db, t, `${target || 'assignee_person_id'} INTEGER`);
}

// ---- Backfill: link existing login and crew records to people (idempotent) -------------------------
// Owner account: the owner is configured by environment, not stored in admin_users. It gets a person and a link.
function backfillLinks(db, { adminEmail, ownerName } = {}) {
  const made = { owner: 0, sign_in: 0, crew: 0 };
  const t = now();
  if (adminEmail && !db.prepare('SELECT 1 FROM people_email_links WHERE email=?').get(lc(adminEmail))) {
    const name = ownerName || process.env.ADMIN_NAME || 'Owner';
    const id = db.prepare("INSERT INTO people(display_name,active,source,created_at,updated_at) VALUES(?,1,'owner',?,?)").run(name, t, t).lastInsertRowid;
    db.prepare("INSERT INTO people_email_links(email,person_id,kind) VALUES(?,?,'sign_in')").run(lc(adminEmail), id);
    made.owner++;
  }
  if (tableHas(db, 'admin_users')) {
    for (const u of db.prepare('SELECT id, email, name FROM admin_users WHERE person_id IS NULL').all()) {
      const email = lc(u.email);
      let pid = (db.prepare('SELECT person_id FROM people_email_links WHERE email=?').get(email) || {}).person_id;
      if (!pid) {
        pid = db.prepare("INSERT INTO people(display_name,active,source,created_at,updated_at) VALUES(?,1,'sign_in',?,?)").run(u.name || email.split('@')[0], t, t).lastInsertRowid;
        db.prepare("INSERT INTO people_email_links(email,person_id,kind) VALUES(?,?,'sign_in')").run(email, pid);
        made.sign_in++;
      }
      db.prepare('UPDATE admin_users SET person_id=? WHERE id=? AND person_id IS NULL').run(pid, u.id);
    }
  }
  if (tableHas(db, 'employees')) {
    for (const e of db.prepare('SELECT id, name FROM employees WHERE person_id IS NULL').all()) {
      // Crew records are never matched to sign-in accounts by email: the same address can belong to a different person.
      const pid = db.prepare("INSERT INTO people(display_name,active,source,created_at,updated_at) VALUES(?,1,'crew',?,?)").run(e.name || ('Crew member ' + e.id), t, t).lastInsertRowid;
      db.prepare('UPDATE employees SET person_id=? WHERE id=? AND person_id IS NULL').run(pid, e.id);
      made.crew++;
    }
  }
  return made;
}

// Display name for a person id, from the People Directory (never from an email).
const displayName = (db, pid) => { const r = db.prepare('SELECT display_name FROM people WHERE id=?').get(pid); return r ? r.display_name : null; };

// Sign-in or crew email -> person, for legacy values. Sign-in accounts win; crew records are not used for assignee emails.
const personForSignInEmail = (db, email) => { ready(db); const r = db.prepare("SELECT person_id FROM people_email_links WHERE email=? AND kind='sign_in'").get(lc(email)); return r ? r.person_id : null; };

// ---- Migration of legacy assignee values (dry-run by default) ---------------------------------------
// For each legacy value: map it, or record it as unmatched. Original value is always kept (legacy column is not changed,
// and every legacy value is copied into legacy_assignee_history). Re-running is safe: only NULL person ids are filled.
function migrateAssignees(db, { apply = false } = {}) {
  const report = [];
  const names = new Map(db.prepare("SELECT lower(display_name) n, id FROM people WHERE active=1").all().map(r => [r.n, r.id]));
  const nameCount = new Map();
  for (const r of db.prepare("SELECT lower(display_name) n FROM people WHERE active=1").all()) nameCount.set(r.n, (nameCount.get(r.n) || 0) + 1);
  for (const [table, column, kind, target] of ASSIGNEE_COLUMNS) {
    // Each legacy field maps to its own person column (one table can hold two assignee fields, e.g. a manager and a supervisor).
    const tc = target || 'assignee_person_id';
    if (!colHas(db, table, column) || !colHas(db, table, tc)) { report.push({ table, column, skipped: 'not present' }); continue; }
    const rows = db.prepare(`SELECT id, ${column} v, ${tc} p FROM ${table} WHERE ${column} IS NOT NULL AND trim(${column})<>''`).all();
    const out = { table, column, rows: rows.length, mapped: 0, already: 0, unmatched: 0, unmatched_values: [] };
    const tx = db.transaction(() => {
      for (const r of rows) {
        if (r.p) { out.already++; continue; }
        const raw = String(r.v).trim();
        let pid = null, status = 'unmatched', note = null;
        if (kind === 'email' && raw.includes('@')) {
          pid = personForSignInEmail(db, raw);
          status = pid ? 'mapped' : 'unmatched';
          if (!pid) note = 'no sign-in account or person link for this email';
        } else if (kind === 'name' || !raw.includes('@')) {
          const k = lc(raw);
          if (nameCount.get(k) === 1) { pid = names.get(k); status = 'mapped_by_name'; note = 'matched by unique display name; check it'; }
          else note = nameCount.get(k) > 1 ? 'several people share this name' : 'no person with this name';
        }
        if (apply) {
          // One history row per legacy value: a re-run never duplicates it.
          if (!db.prepare('SELECT 1 FROM legacy_assignee_history WHERE table_name=? AND column_name=? AND row_id=?').get(table, column, r.id)) db.prepare('INSERT INTO legacy_assignee_history(table_name,column_name,row_id,legacy_value,person_id,status,note,recorded_at) VALUES(?,?,?,?,?,?,?,?)').run(table, column, r.id, raw, pid, status, note, now());
          if (pid) db.prepare(`UPDATE ${table} SET ${tc}=? WHERE id=? AND ${tc} IS NULL`).run(pid, r.id);
        }
        if (pid) out.mapped++;
        else { out.unmatched++; if (out.unmatched_values.length < 50) out.unmatched_values.push({ id: r.id, value: raw, note }); }
      }
    });
    if (apply) tx(); else { /* dry run: count only */ rows.forEach(r => { if (!r.p) { const raw = String(r.v).trim(); const pid = (kind === 'email' && raw.includes('@')) ? personForSignInEmail(db, raw) : null; if (pid) out.mapped++; else out.unmatched++; } else out.already++; }); }
    report.push(out);
  }
  return report;
}

// Roll back: clear the person ids the migration wrote. History rows are kept (they are the protected record of every
// original value); the legacy columns were never changed, so nothing is lost.
function rollbackAssignees(db) {
  let cleared = 0;
  const tx = db.transaction(() => {
    for (const h of db.prepare('SELECT * FROM legacy_assignee_history WHERE person_id IS NOT NULL').all()) {
      if (!colHas(db, h.table_name, 'assignee_person_id')) continue;
      cleared += db.prepare(`UPDATE ${h.table_name} SET assignee_person_id=NULL WHERE id=? AND assignee_person_id=?`).run(h.row_id, h.person_id).changes;
    }
  });
  tx();
  return { cleared };
}

// ---- Assignee list for dropdowns: id and display name only ----------------------------------------
function assignableMembers(db) {
  return db.prepare('SELECT id AS person_id, display_name FROM people WHERE active=1 ORDER BY display_name COLLATE NOCASE, id').all();
}

// ---- Response safety net: sign-in and crew emails never reach a role that may not see them ----------
// Owners and managers are not masked. Everyone else sees the person's display name where an email would appear,
// except their own sign-in email. Applies to every /api/admin JSON response (nested responses included).
function knownEmails(db) {
  const rows = [];
  for (const r of db.prepare("SELECT email FROM people_email_links WHERE kind='sign_in'").all()) rows.push(r.email);
  if (tableHas(db, 'employees') && colHas(db, 'employees', 'email')) for (const r of db.prepare("SELECT lower(email) email FROM employees WHERE email IS NOT NULL AND email<>''").all()) rows.push(r.email);
  return [...new Set(rows.map(lc))].sort((a, b) => b.length - a.length);
}
function maskBody(db, body, viewerEmail) {
  const emails = knownEmails(db).filter(e => e !== lc(viewerEmail));
  if (!emails.length) return body;
  let text = JSON.stringify(body);
  if (text === undefined || !text.includes('@')) return body;
  const nameFor = new Map();
  for (const e of emails) {
    const link = db.prepare('SELECT p.display_name n FROM people_email_links l JOIN people p ON p.id=l.person_id WHERE l.email=?').get(e)
      || db.prepare('SELECT p.display_name n FROM employees x JOIN people p ON p.id=x.person_id WHERE lower(x.email)=?').get(e);
    nameFor.set(e, link ? link.n : 'Team member');
  }
  for (const e of emails) {
    const re = new RegExp(e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    text = text.replace(re, JSON.stringify(nameFor.get(e)).slice(1, -1));
  }
  try { return JSON.parse(text); } catch { return body; }
}
function linkNew(db) { try { backfillLinks(db, { adminEmail: process.env.ADMIN_EMAIL || '', ownerName: process.env.ADMIN_NAME || '' }); } catch (e) { console.error('people link failed:', e.message); } }
function responseMask(db) {
  return (req, res, next) => {
    // Every write may create login or crew records: link them to people once the response is sent.
    if (req.method !== 'GET') res.on('finish', () => linkNew(db));
    const role = req.bcRole;
    if (role === 'owner' || role === 'manager') return next();
    const json = res.json.bind(res);
    // req.user is set by the route's auth step, which runs after this middleware: read the viewer when the response is sent.
    res.json = body => json(maskBody(db, body, (req.user && req.user.email) || ''));
    next();
  };
}

// ---- Routes ---------------------------------------------------------------------------------------
function mount(app, { db, auth }) {
  app.get('/api/admin/assignees', auth, (req, res) => {
    linkNew(db); // a login or crew record created outside the usual path still gets a person before the list is built
    res.json({ people: assignableMembers(db) });
  });
}

// ---- Workflow helpers (used by issues and the work engine) ----------------------------------------
// Each helper makes sure the people tables exist on the handle it is given (idempotent, once per handle).
const READY = new WeakSet();
function ready(db) { if (!READY.has(db)) { ensureSchema(db); READY.add(db); } return db; }
// Sign-in address for a person, when the person has an account. Crew-only people have none, so they cannot get email.
function loginEmailFor(db, pid) {
  if (pid == null) return null; ready(db);
  const a = tableHas(db, 'admin_users') ? db.prepare('SELECT email FROM admin_users WHERE person_id=?').get(pid) : null;
  if (a && a.email) return String(a.email).toLowerCase();
  const l = db.prepare("SELECT email FROM people_email_links WHERE person_id=? AND kind='sign_in' LIMIT 1").get(pid);
  return l ? String(l.email).toLowerCase() : null;
}
// A person who can be assigned work: must exist and be active. Returns { id, display_name } or null.
function activePerson(db, pid) {
  if (pid === '' || pid == null || !Number.isInteger(Number(pid))) return null; ready(db);
  return db.prepare('SELECT id, display_name FROM people WHERE id=? AND active=1').get(Number(pid)) || null;
}
// One row per change of assignee on a record, including unassignment (previous or new is null then).
function recordAssignment(db, { record_type, record_id, previous = null, next = null, actor = null, reason = null, at }) {
  ready(db);
  db.prepare('INSERT INTO assignment_history(record_type,record_id,previous_person_id,new_person_id,actor_person_id,reason,changed_at) VALUES(?,?,?,?,?,?,?)')
    .run(record_type, Number(record_id), previous, next, actor, reason ? String(reason).slice(0, 300) : null, at);
}
function assignmentHistory(db, record_type, record_id) {
  ready(db);
  return db.prepare(`SELECT h.id, h.previous_person_id, h.new_person_id, h.actor_person_id, h.reason, h.changed_at,
      p1.display_name AS previous_name, p2.display_name AS new_name, p3.display_name AS actor_name
    FROM assignment_history h LEFT JOIN people p1 ON p1.id=h.previous_person_id LEFT JOIN people p2 ON p2.id=h.new_person_id LEFT JOIN people p3 ON p3.id=h.actor_person_id
    WHERE h.record_type=? AND h.record_id=? ORDER BY h.id`).all(record_type, Number(record_id));
}

module.exports = { ASSIGNEE_COLUMNS, ensureSchema, backfillLinks, migrateAssignees, rollbackAssignees, assignableMembers, personForSignInEmail, displayName, maskBody, responseMask, mount, knownEmails,
  loginEmailFor, activePerson, recordAssignment, assignmentHistory };

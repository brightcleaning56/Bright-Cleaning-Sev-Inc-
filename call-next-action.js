// Next action on a call: a structured date, time and time zone, plus type, owner and status.
// Every change is kept in call_next_action_history, so rescheduling does not lose the earlier times.
const TZ_DEFAULT = process.env.BUSINESS_TZ || 'America/Chicago';
const COLS = [
  ['next_action_date', 'TEXT'], ['next_action_time', 'TEXT'], ['next_action_timezone', 'TEXT'],
  ['next_action_type', 'TEXT'], ['next_action_owner', 'TEXT'], ['next_action_status', 'TEXT'],
];
const FIELDS = COLS.map(([c]) => c);

function migrate(db) {
  const have = db.prepare('PRAGMA table_info(calls)').all().map(c => c.name);
  for (const [c, t] of COLS) if (!have.includes(c)) db.exec(`ALTER TABLE calls ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_next_action_history(
    id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL,
    next_action_date TEXT, next_action_time TEXT, next_action_timezone TEXT,
    next_action_type TEXT, next_action_owner TEXT, next_action_status TEXT,
    changed_by TEXT, changed_at TEXT NOT NULL)`);
}

function validTimezone(z) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; }
}

// Checks the fields in a request. Returns { values } with only the fields that were sent, or { error }.
function checkNextAction(b) {
  const values = {};
  if ('next_action_date' in b) {
    const d = b.next_action_date;
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(String(d))) return { error: 'The next action date must be a date.' };
    values.next_action_date = d || null;
  }
  if ('next_action_time' in b) {
    const t = b.next_action_time;
    if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t))) return { error: 'The next action time must look like 09:30.' };
    values.next_action_time = t || null;
  }
  if ('next_action_timezone' in b) {
    const z = b.next_action_timezone || TZ_DEFAULT;
    if (!validTimezone(z)) return { error: 'Choose a valid time zone.' };
    values.next_action_timezone = z;
  }
  for (const k of ['next_action_type', 'next_action_owner', 'next_action_status']) {
    if (k in b) values[k] = b[k] ? String(b[k]).slice(0, 120) : null;
  }
  return { values };
}

// Writes the next action as it now stands, after a change, into the history.
function recordNextAction(db, callId, who, now) {
  const r = db.prepare(`SELECT ${FIELDS.join(',')} FROM calls WHERE id=?`).get(callId);
  if (!r) return;
  db.prepare(`INSERT INTO call_next_action_history(call_id,${FIELDS.join(',')},changed_by,changed_at) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(callId, r.next_action_date, r.next_action_time, r.next_action_timezone, r.next_action_type, r.next_action_owner, r.next_action_status, who || null, now);
}

// Calls whose next step is open and due: the date has passed, or it is today and its time has passed (business time zone).
// Calls with no time are due for the whole day. Done or cancelled steps are not counted.
function pastDueCount(db, today, nowHM) {
  return db.prepare(`SELECT COUNT(*) n FROM calls WHERE next_action_status='Open' AND next_action_date IS NOT NULL
    AND (next_action_date < ? OR (next_action_date = ? AND (next_action_time IS NULL OR next_action_time <= ?)))`).get(today, today, nowHM).n;
}

module.exports = { migrate, checkNextAction, recordNextAction, pastDueCount, TZ_DEFAULT };

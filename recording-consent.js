// Call recording consent: what was announced, what the caller answered, who may hear a recording, and how long it is kept.
// Recording itself stays off unless CALL_RECORDING_ENABLED=true. Nothing here starts a recording.
// Counsel review is required before recording goes live. Until then the defaults hold: opt-in consent, 30-day retention.
//   - A declined call is never played, and its recording link is cleared at once.
//   - Only the owner and managers may play a recording. Every attempt, allowed or refused, is logged.
//   - Recordings past the retention limit are removed from the phone provider and cleared here.
const STATUSES = ['not_asked', 'announced', 'consented', 'declined'];
const PLAY_ROLES = ['owner', 'manager'];
const DEFAULT_RETENTION = 30;

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS call_recording_consent(call_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'not_asked',
    notice TEXT, announced_at TEXT, decided_at TEXT, decided_by TEXT, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_recording_access(id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER, who TEXT, role TEXT,
    action TEXT NOT NULL, allowed INTEGER NOT NULL, reason TEXT, at TEXT NOT NULL)`);
}

const mode = () => (process.env.RECORDING_CONSENT_MODE === 'announce' ? 'announce' : 'opt-in');
const retentionDays = () => { const n = Number(process.env.RECORDING_RETENTION_DAYS); return Number.isFinite(n) && n >= 7 && n <= 365 ? Math.floor(n) : DEFAULT_RETENTION; };
const canPlay = role => PLAY_ROLES.includes(String(role || ''));

function getConsent(db, callId) {
  return db.prepare('SELECT * FROM call_recording_consent WHERE call_id=?').get(callId) || { call_id: callId, status: 'not_asked' };
}

// Records what happened on the call. Only the four known statuses are accepted.
function setConsent(db, callId, status, who, now = new Date().toISOString()) {
  if (!STATUSES.includes(status)) throw Object.assign(new Error('Unknown consent status.'), { status: 400 });
  const cur = getConsent(db, callId);
  const announced = status === 'announced' ? now : cur.announced_at || null;
  db.prepare(`INSERT INTO call_recording_consent(call_id,status,announced_at,decided_at,decided_by,created_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(call_id) DO UPDATE SET status=excluded.status, announced_at=excluded.announced_at, decided_at=excluded.decided_at, decided_by=excluded.decided_by`)
    .run(callId, status, announced, status === 'consented' || status === 'declined' ? now : null, String(who || 'staff').slice(0, 120), now);
  if (status === 'declined') clearRecording(db, callId, 'declined');
  return getConsent(db, callId);
}

// Whether a recording may be kept and played for this call under the current mode.
function mayKeep(db, callId) {
  const c = getConsent(db, callId);
  if (c.status === 'declined') return false;
  if (mode() === 'announce') return c.status === 'announced' || c.status === 'consented';
  return c.status === 'consented';
}

function logAccess(db, { callId, who, role, action, allowed, reason }) {
  db.prepare('INSERT INTO call_recording_access(call_id,who,role,action,allowed,reason,at) VALUES(?,?,?,?,?,?,?)')
    .run(callId || null, String(who || '').slice(0, 120), String(role || '').slice(0, 40), action, allowed ? 1 : 0, reason || null, new Date().toISOString());
}

// Decides whether this person may play this call's recording. Returns { ok, reason }. Logs the attempt either way.
function checkPlay(db, { callId, who, role }) {
  const c = db.prepare('SELECT recording_url FROM calls WHERE id=?').get(callId);
  if (!canPlay(role)) { logAccess(db, { callId, who, role, action: 'play', allowed: false, reason: 'role' }); return { ok: false, status: 403, reason: 'Only the owner or a manager can play call recordings.' }; }
  if (!c || !c.recording_url) { logAccess(db, { callId, who, role, action: 'play', allowed: false, reason: 'none' }); return { ok: false, status: 404, reason: 'No recording on this call.' }; }
  if (getConsent(db, callId).status === 'declined') { logAccess(db, { callId, who, role, action: 'play', allowed: false, reason: 'declined' }); return { ok: false, status: 403, reason: 'The caller declined recording, so this recording is not kept.' }; }
  logAccess(db, { callId, who, role, action: 'play', allowed: true });
  return { ok: true };
}

// Clears the local link. The phone-provider copy is removed by purgeExpired (or by the caller passing a cfg).
function clearRecording(db, callId, reason) {
  const c = db.prepare('SELECT recording_url FROM calls WHERE id=?').get(callId);
  if (!c || !c.recording_url) return false;
  db.prepare('UPDATE calls SET recording_url=NULL WHERE id=?').run(callId);
  logAccess(db, { callId, who: 'system', role: 'system', action: 'clear', allowed: true, reason });
  return true;
}

// Removes recordings older than the retention limit, and any the caller declined. The provider copy is deleted when cfg is given.
async function purgeExpired(db, { now = new Date(), cfg = null, deleteRemote = null } = {}) {
  const cutoff = new Date(now.getTime() - retentionDays() * 86400000).toISOString();
  const rows = db.prepare(`SELECT id, recording_url FROM calls WHERE recording_url IS NOT NULL AND
    (created_at < ? OR id IN (SELECT call_id FROM call_recording_consent WHERE status='declined'))`).all(cutoff);
  let removed = 0;
  for (const r of rows) {
    if (cfg && deleteRemote) {
      const sid = (String(r.recording_url).match(/Recordings\/(RE[0-9a-f]{32})/i) || [])[1];
      if (sid) { try { await deleteRemote(cfg, sid); } catch (err) { logAccess(db, { callId: r.id, who: 'system', role: 'system', action: 'purge', allowed: false, reason: 'provider: ' + err.message }); continue; } }
    }
    db.prepare('UPDATE calls SET recording_url=NULL WHERE id=?').run(r.id);
    logAccess(db, { callId: r.id, who: 'system', role: 'system', action: 'purge', allowed: true, reason: 'retention' });
    removed++;
  }
  return { removed };
}

module.exports = { migrate, setConsent, getConsent, mayKeep, checkPlay, logAccess, clearRecording, purgeExpired, mode, retentionDays, canPlay, STATUSES };

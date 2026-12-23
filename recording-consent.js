// Call recording consent. Recording is off by default and never starts on its own.
// A recording may start only when all of these hold (see startBlock): CALL_RECORDING_ENABLED=true, the caller's consent is
// recorded as "consented" with a method and evidence, the call is live, and it is not an AI-handled or conference call.
// A consent answer is not proof by itself: it must name how consent was obtained and point to the supporting evidence.
// Counsel must approve the recording and AI-call consent wording before recording or automated calls go live.
//   - Declined or withdrawn consent clears the recording link and stops an active recording.
//   - Only the owner and managers may play a recording. Every attempt, allowed or refused, is logged.
//   - Recordings past the retention limit (default 30 days) are removed from the phone provider and cleared here.
const STATUSES = ['not_asked', 'consented', 'declined', 'withdrawn'];
const METHODS = ['verbal_on_call', 'written_email', 'written_text', 'web_form', 'ai_call_transcript'];
const PLAY_ROLES = ['owner', 'manager'];
const DEFAULT_RETENTION = 30;

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS call_recording_consent(call_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'not_asked',
    method TEXT, evidence TEXT, decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_consent_history(id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL, phone_key TEXT,
    status TEXT NOT NULL, method TEXT, evidence TEXT, by_user TEXT, at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS contact_consent(phone_key TEXT PRIMARY KEY, status TEXT NOT NULL, method TEXT, evidence TEXT,
    by_user TEXT, at TEXT NOT NULL, call_id INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_recording_state(call_id INTEGER PRIMARY KEY, recording_sid TEXT, state TEXT NOT NULL DEFAULT 'off',
    started_by TEXT, started_at TEXT, stopped_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_recording_access(id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER, who TEXT, role TEXT,
    action TEXT NOT NULL, allowed INTEGER NOT NULL, reason TEXT, at TEXT NOT NULL)`);
}

const retentionDays = () => { const n = Number(process.env.RECORDING_RETENTION_DAYS); return Number.isFinite(n) && n >= 7 && n <= 365 ? Math.floor(n) : DEFAULT_RETENTION; };
const canPlay = role => PLAY_ROLES.includes(String(role || ''));
const recordingEnabled = () => process.env.CALL_RECORDING_ENABLED === 'true';

// Phone numbers are matched on their last ten digits, so +1 (515) 555-0100 and 5155550100 are the same contact.
const phoneKey = p => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };

function getConsent(db, callId) {
  return db.prepare('SELECT * FROM call_recording_consent WHERE call_id=?').get(callId) || { call_id: callId, status: 'not_asked', method: null, evidence: null, decided_by: null, decided_at: null };
}

function getContact(db, phone) {
  const k = phoneKey(phone);
  return k ? db.prepare('SELECT * FROM contact_consent WHERE phone_key=?').get(k) || null : null;
}

function getHistory(db, callId, limit = 20) {
  return db.prepare('SELECT status, method, evidence, by_user, at FROM call_consent_history WHERE call_id=? ORDER BY id DESC LIMIT ?').all(callId, limit);
}

// Validates and records a consent answer. Every change is appended to the history, and the contact record is updated.
// Returns { consent, previous } so the caller can stop an active recording when consent was declined or withdrawn.
function setConsent(db, callId, { status, method, evidence, by, phone }, now = new Date().toISOString()) {
  if (!STATUSES.includes(status) || status === 'not_asked') throw Object.assign(new Error('Choose consented, declined or withdrawn.'), { status: 400 });
  if (!METHODS.includes(method)) throw Object.assign(new Error('Say how consent was obtained.'), { status: 400 });
  const ev = String(evidence || '').trim();
  if (ev.length < 3 || ev.length > 300) throw Object.assign(new Error('Enter the evidence: for example the email message id, the time in the call recording, or the form reference (3 to 300 characters).'), { status: 400 });
  const who = String(by || 'staff').slice(0, 120);
  const previous = getConsent(db, callId);
  const key = phoneKey(phone) || null;
  db.prepare(`INSERT INTO call_recording_consent(call_id,status,method,evidence,decided_by,decided_at,created_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(call_id) DO UPDATE SET status=excluded.status, method=excluded.method, evidence=excluded.evidence, decided_by=excluded.decided_by, decided_at=excluded.decided_at`)
    .run(callId, status, method, ev.slice(0, 300), who, now, now);
  db.prepare('INSERT INTO call_consent_history(call_id,phone_key,status,method,evidence,by_user,at) VALUES(?,?,?,?,?,?,?)').run(callId, key, status, method, ev.slice(0, 300), who, now);
  if (key) db.prepare(`INSERT INTO contact_consent(phone_key,status,method,evidence,by_user,at,call_id) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(phone_key) DO UPDATE SET status=excluded.status, method=excluded.method, evidence=excluded.evidence, by_user=excluded.by_user, at=excluded.at, call_id=excluded.call_id`)
    .run(key, status, method, ev.slice(0, 300), who, now, callId);
  if (status === 'declined' || status === 'withdrawn') clearRecording(db, callId, status);
  return { consent: getConsent(db, callId), previous };
}

// Whether a recording may be kept and played for this call: consent recorded as given, and not later declined or withdrawn.
function mayKeep(db, callId) {
  return getConsent(db, callId).status === 'consented';
}

// The reason a recording cannot start now, or null when it may start. Checked in the same order the staff member can act on.
function startBlock(db, { callId, aiHandled = false, conference = false, live = true, enabled = recordingEnabled() }) {
  if (!enabled) return 'Recording is off. The owner turns it on (CALL_RECORDING_ENABLED) after counsel approves the wording.';
  const st = getConsent(db, callId).status;
  if (st === 'not_asked') return 'Record the customer\u2019s consent before recording.';
  if (st === 'declined') return 'The caller declined recording, so it cannot start.';
  if (st === 'withdrawn') return 'The caller withdrew consent, so recording cannot start.';
  if (conference) return 'Recording is not yet available on calls that use the conference (phone controls).';
  if (aiHandled) return 'AI-handled calls are not recorded.';
  if (!live) return 'The call is not live, so there is nothing to record.';
  return null;
}

function recordingState(db, callId) {
  return db.prepare('SELECT * FROM call_recording_state WHERE call_id=?').get(callId) || { call_id: callId, state: 'off', recording_sid: null };
}

function markRecording(db, callId, { state, recordingSid = null, by = null, now = new Date().toISOString() }) {
  if (state === 'active') {
    db.prepare(`INSERT INTO call_recording_state(call_id,recording_sid,state,started_by,started_at) VALUES(?,?,?,?,?)
      ON CONFLICT(call_id) DO UPDATE SET recording_sid=excluded.recording_sid, state='active', started_by=excluded.started_by, started_at=excluded.started_at, stopped_at=NULL`)
      .run(callId, recordingSid, 'active', String(by || '').slice(0, 120), now);
  } else {
    db.prepare("INSERT INTO call_recording_state(call_id,state,stopped_at) VALUES(?,?,?) ON CONFLICT(call_id) DO UPDATE SET state='stopped', stopped_at=excluded.stopped_at").run(callId, 'stopped', now);
  }
  logAccess(db, { callId, who: by || 'system', role: by ? '' : 'system', action: 'recording:' + state, allowed: true });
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
  if (!mayKeep(db, callId)) { logAccess(db, { callId, who, role, action: 'play', allowed: false, reason: 'no consent' }); return { ok: false, status: 403, reason: 'Consent for this recording is not recorded as given, so it cannot be played.' }; }
  logAccess(db, { callId, who, role, action: 'play', allowed: true });
  return { ok: true };
}

// Clears the local link. The provider copy is removed by purgeExpired, or by the caller when it stops a recording.
function clearRecording(db, callId, reason) {
  const c = db.prepare('SELECT recording_url FROM calls WHERE id=?').get(callId);
  if (!c || !c.recording_url) return false;
  db.prepare('UPDATE calls SET recording_url=NULL WHERE id=?').run(callId);
  logAccess(db, { callId, who: 'system', role: 'system', action: 'clear', allowed: true, reason });
  return true;
}

// Removes recordings older than the retention limit, and any whose consent is no longer given. The provider copy is deleted first when cfg is given.
async function purgeExpired(db, { now = new Date(), cfg = null, deleteRemote = null } = {}) {
  const cutoff = new Date(now.getTime() - retentionDays() * 86400000).toISOString();
  const rows = db.prepare(`SELECT id, recording_url FROM calls WHERE recording_url IS NOT NULL AND
    (created_at < ? OR id NOT IN (SELECT call_id FROM call_recording_consent WHERE status='consented'))`).all(cutoff);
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

module.exports = { migrate, setConsent, getConsent, getContact, getHistory, mayKeep, startBlock, recordingState, markRecording, recordingEnabled,
  checkPlay, logAccess, clearRecording, purgeExpired, retentionDays, canPlay, phoneKey, STATUSES, METHODS };

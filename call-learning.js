'use strict';
// Call learning with approval. After an AI-handled call ends, the AI writes one short lesson from the transcript: a rule
// for next time. The lesson is stored as PENDING. Nothing it says reaches the AI receptionist until an owner or manager
// approves it. Rejected lessons are kept for the record and never used. Owner and manager only (see roles.js).

const MAX_LESSON = 300;
const MIN_TRANSCRIPT = 80;   // shorter calls (a hang-up, a wrong number) have nothing worth learning

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS call_learning(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    call_id INTEGER,
    provider_sid TEXT,
    phone TEXT,
    lesson TEXT NOT NULL,
    what_went_well TEXT,
    what_went_wrong TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    UNIQUE(call_id))`);
  // Why a call produced no lesson (skipped) or failed. Added after the table existed, so it is added only when missing.
  try { db.exec('ALTER TABLE call_learning ADD COLUMN note TEXT'); } catch { /* already there */ }
}

const LESSON_PROMPT = (transcript, purpose) => `You review one phone call handled by the AI receptionist for Bright Cleaning Sev Inc. (commercial and construction cleaning, Iowa).
Call purpose logged: ${purpose || 'Other'}.
Transcript:
"""${transcript.slice(0, 20000)}"""
Write ONE rule the receptionist should follow next time, based only on what happened in this call. Be specific and short.
Return ONLY JSON: {"lesson":"one rule, under 280 characters","what_went_well":"short","what_went_wrong":"short or empty"}
Never invent facts. Never include a customer's name, phone number or address in the lesson. If the call holds nothing worth learning, return {"lesson":""}.`;

function parse(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Records why a call produced no lesson, so the Calls page shows it instead of failing silently. Status: skipped or failed.
function recordOutcome(db, c, status, note) {
  db.prepare('INSERT OR IGNORE INTO call_learning(call_id, provider_sid, phone, lesson, status, note, created_at) VALUES(?,?,?,?,?,?,?)')
    .run(c.id, c.provider_sid, '', '', status, String(note).slice(0, 300), new Date().toISOString());
}

// Ask the AI for a lesson from one finished AI call and store it as pending. Safe to call more than once per call.
async function proposeLesson(db, callAI, callId) {
  ensureTable(db);
  const c = db.prepare('SELECT id, provider_sid, phone, purpose, transcript FROM calls WHERE id=?').get(Number(callId));
  if (!c) return { ok: false, reason: 'call not found' };
  if (db.prepare('SELECT id FROM call_learning WHERE call_id=?').get(c.id)) return { ok: false, reason: 'already reviewed' };
  const transcript = String(c.transcript || '').trim();
  if (transcript.length < MIN_TRANSCRIPT) { recordOutcome(db, c, 'skipped', 'Too short to learn from (the caller said little or the line dropped)'); return { ok: false, reason: 'transcript too short' }; }
  let text;
  try { text = await callAI([{ role: 'user', content: LESSON_PROMPT(transcript, c.purpose) }], 'You review phone calls for a cleaning contractor. You never invent facts.', 500); }
  catch (e) { recordOutcome(db, c, 'failed', 'AI error: ' + String(e.message || e).slice(0, 200)); throw e; }
  const r = parse(text) || {};
  const lesson = String(r.lesson || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LESSON);
  if (!lesson) { recordOutcome(db, c, 'skipped', 'AI found nothing to learn from this call'); return { ok: false, reason: 'nothing to learn' }; }
  db.prepare('INSERT INTO call_learning(call_id, provider_sid, phone, lesson, what_went_well, what_went_wrong, status, created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(c.id, c.provider_sid, '', lesson, String(r.what_went_well || '').slice(0, 300), String(r.what_went_wrong || '').slice(0, 300), 'pending', new Date().toISOString());
  return { ok: true };
}

// Approved lessons for the AI receptionist (all lessons are general rules, never about one caller).
function approvedFor(db) {
  try {
    ensureTable(db);
    return db.prepare("SELECT lesson FROM call_learning WHERE status='approved' ORDER BY decided_at DESC LIMIT 15").all().map(x => x.lesson);
  } catch { return []; }
}

function list(db, status) {
  ensureTable(db);
  const where = status ? 'WHERE status=?' : '';
  return db.prepare(`SELECT id, call_id, lesson, what_went_well, what_went_wrong, status, note, created_at, decided_by, decided_at FROM call_learning ${where} ORDER BY id DESC LIMIT 100`).all(...(status ? [status] : []));
}

function decide(db, id, status, by) {
  ensureTable(db);
  const row = db.prepare('SELECT id, status FROM call_learning WHERE id=?').get(Number(id));
  if (!row) return { ok: false, code: 404, error: 'Lesson not found.' };
  if (row.status !== 'pending') return { ok: false, code: 409, error: 'This lesson was already decided.' };
  db.prepare('UPDATE call_learning SET status=?, decided_by=?, decided_at=? WHERE id=?').run(status, String(by || '').slice(0, 200), new Date().toISOString(), row.id);
  return { ok: true };
}

module.exports = { proposeLesson, approvedFor, list, decide, ensureTable };

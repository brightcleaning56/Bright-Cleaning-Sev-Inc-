const { schedInterval } = require('./sched-guard');
// Nightly review of AI-handled calls. It READS the day's AI call sessions and writes SUGGESTIONS to an owner review list.
// It never changes the live AI instructions, the callback schedule, or any customer record. Owner only. Off by default.
//   - Flags: AI fell back, pricing questions, questions the AI kept deferring, silent calls, callbacks, complaints.
//   - Optional AI step (only when ANTHROPIC_API_KEY is set): proposes up to 5 wording changes from the flagged excerpts.
//   - Every suggestion is stored as "pending". Only the owner can mark one approved or rejected. Approval records the decision;
//     it does not apply anything. Applying a change is a separate, owner-reviewed step.
//   - Retention: transcript text (AI session messages and excerpts) is cleared after the retention limit (default 30 days, 7 to 365).
const bizdate = require('./bizdate');

const DEFAULT_RETENTION = 30;
const PRICE_RE = /\b(price|prices|pricing|how much|cost|costs|quote|rate|rates)\b/i;
const DEFER_RE = /(team member will confirm|will follow up|i'?m not sure|I can't say|cannot say)/i;
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS call_review_items(id INTEGER PRIMARY KEY AUTOINCREMENT, review_date TEXT NOT NULL, call_sid TEXT, kind TEXT NOT NULL,
    summary TEXT NOT NULL, suggestion TEXT, excerpt TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT,
    UNIQUE(review_date, call_sid, kind, summary));
    CREATE TABLE IF NOT EXISTS call_review_runs(review_date TEXT PRIMARY KEY, ran_at TEXT NOT NULL, sessions INTEGER NOT NULL, items INTEGER NOT NULL, ai_used INTEGER NOT NULL DEFAULT 0);`);
}
const getS = (db, k) => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : ''; };
const setS = (db, k, v) => db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(k, v, new Date().toISOString());
function getSettings(db) {
  let s = {}; try { s = JSON.parse(getS(db, 'call_review') || '{}'); } catch { s = {}; }
  const r = Number(s.retention_days);
  return { enabled: !!s.enabled, retention_days: Number.isInteger(r) && r >= 7 && r <= 365 ? r : DEFAULT_RETENTION };
}

// Flags one AI session from its saved messages. Returns items with a short summary and a suggestion (no full transcript).
function flagSession(sess) {
  const items = [], msgs = (() => { try { return JSON.parse(sess.messages || '[]'); } catch { return []; } })();
  const callerLines = [], aiLines = [];
  for (const m of msgs) {
    if (typeof m.content === 'string') callerLines.push(m.content);
    else for (const p of m.content || []) if (p.type === 'text' && p.text) aiLines.push(p.text);
  }
  const callerText = callerLines.join(' | '), excerpt = clip(callerText, 300);
  const add = (kind, summary, suggestion) => items.push({ call_sid: sess.call_sid, kind, summary: clip(summary, 200), suggestion: suggestion ? clip(suggestion, 400) : null, excerpt });
  if (sess.status === 'fallback') add('ai_fell_back', 'AI could not answer and the call went to the phones', `Check the error and the fallback path: ${clip(sess.error, 150)}`);
  if (PRICE_RE.test(callerText)) add('pricing_question', 'Caller asked about price', 'Review how the AI handled the price question and confirm the transfer-to-salesperson path worked.');
  const deferred = aiLines.filter(t => DEFER_RE.test(t)).length;
  if (deferred >= 2) add('question_deferred', `AI deferred a question ${deferred} times`, 'Consider adding a clear answer for this question to the service guide the AI uses.');
  if (!callerLines.length && !sess.transferred) add('no_response', 'Caller did not speak during the AI call', null);
  if (sess.callback) add('callback_requested', `Callback requested: ${clip(sess.callback, 150)}`, null);
  if (sess.issue_id) add('complaint', 'Complaint logged during the AI call', null);
  return items;
}

// Optional AI step: turns the flagged excerpts into at most 5 concrete wording suggestions. Returns [] on any failure.
async function aiSuggestions(flagged, { aiKey, fetchImpl = fetch, apiUrl = 'https://api.anthropic.com', model = 'claude-haiku-5-5' }) {
  if (!aiKey || !flagged.length) return { list: [], used: false };
  const material = flagged.slice(0, 20).map(f => `[${f.kind}] ${f.summary}${f.excerpt ? ' | caller said: ' + f.excerpt : ''}`).join('\n');
  try {
    const r = await fetchImpl(apiUrl.replace(/\/$/, '') + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': aiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 500, system: 'You review phone calls handled by an AI receptionist for a cleaning company. Suggest at most 5 concrete wording changes to its instructions that would have helped. Never suggest stating prices. Reply with a JSON array of strings only.', messages: [{ role: 'user', content: material }] }) });
    if (!r.ok) return { list: [], used: false };
    const j = await r.json(), text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    return { list: arr.filter(x => typeof x === 'string').slice(0, 5).map(x => clip(x, 400)), used: true };
  } catch { return { list: [], used: false }; }
}

// Reviews one business day. Returns counts. Safe to run again: the same item is not stored twice.
async function runCallReview(db, { date, aiKey, fetchImpl, apiUrl, model } = {}) {
  ensureTables(db);
  const day = date || bizdate.today(new Date(Date.now() - 86400000));
  const [from, to] = bizdate.window(day, day);
  const sessions = db.prepare("SELECT * FROM ai_call_sessions WHERE started_at>=? AND started_at<?").all(from, to);
  let flagged = [];
  for (const s of sessions) flagged = flagged.concat(flagSession(s));
  const ai = await aiSuggestions(flagged, { aiKey, fetchImpl, apiUrl, model });
  const t = new Date().toISOString(), ins = db.prepare('INSERT OR IGNORE INTO call_review_items(review_date, call_sid, kind, summary, suggestion, excerpt, created_at) VALUES(?,?,?,?,?,?,?)');
  let stored = 0;
  for (const f of flagged) { const r = ins.run(day, f.call_sid, f.kind, f.summary, f.suggestion, f.excerpt, t); stored += r.changes; }
  ai.list.forEach((s, i) => { const r = ins.run(day, 'ai-' + day, 'ai_suggestion', s, s, null, t); stored += r.changes; });
  db.prepare('INSERT OR REPLACE INTO call_review_runs(review_date, ran_at, sessions, items, ai_used) VALUES(?,?,?,?,?)').run(day, t, sessions.length, stored, ai.used ? 1 : 0);
  db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES('call review','ran call review','calls',0,?,?)").run(`${day}: ${sessions.length} AI calls, ${stored} suggestions`, t);
  return { date: day, sessions: sessions.length, items: stored, ai_used: ai.used };
}

// Transcript retention (owner decision, 2026-12-25). Clears transcript TEXT older than the retention limit, wherever it is stored.
// Runs on every scheduler tick, whether or not call review is on: the switch must never disable retention enforcement.
// Keeps the call records, summaries, suggestions and audit trail. Never writes transcript text into the audit log: counts, cut-off and outcome only.
const PURGE_TARGETS = [
  { table: 'ai_call_sessions', col: 'messages', dateCol: 'started_at', where: "messages<>'[]'", clear: "'[]'" },
  { table: 'call_review_items', col: 'excerpt', dateCol: 'created_at', where: 'excerpt IS NOT NULL', clear: 'NULL' },
  { table: 'calls', col: 'transcript', dateCol: 'created_at', where: "transcript IS NOT NULL AND transcript<>''", clear: 'NULL' },
  { table: 'quality_complaints', col: 'transcript', dateCol: 'reported_at', where: "transcript IS NOT NULL AND transcript<>''", clear: 'NULL' },
];
const hasTable = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
function writePurgeAudit(db, actor, details) {
  try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(actor, 'transcript purge', 'transcript', null, JSON.stringify(details), new Date().toISOString()); } catch { /* the audit write must not stop the purge itself */ }
}
function purgeTranscripts(db, { retentionDays = DEFAULT_RETENTION, now = new Date(), actor = 'system:transcript-retention' } = {}) {
  const cutoff = new Date(now.getTime() - retentionDays * 864e5).toISOString();
  const counts = {};
  try {
    for (const t of PURGE_TARGETS) {
      if (!hasTable(db, t.table)) { counts[t.table + '.' + t.col] = 0; continue; }
      counts[t.table + '.' + t.col] = db.prepare(`UPDATE ${t.table} SET ${t.col}=${t.clear} WHERE ${t.dateCol}<? AND ${t.where}`).run(cutoff).changes;
    }
    if (hasTable(db, 'call_transcript_parts')) counts['call_transcript_parts'] = db.prepare('DELETE FROM call_transcript_parts WHERE at<?').run(cutoff).changes;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    // A quiet day gets one success row; a day with purges, or any failure, always gets a row.
    const last = (() => { try { return db.prepare("SELECT created_at FROM audit_log WHERE action='transcript purge' ORDER BY id DESC LIMIT 1").get(); } catch { return null; } })();
    const recent = last && now.getTime() - Date.parse(last.created_at) < 23 * 3600e3;
    if (total > 0 || !recent) writePurgeAudit(db, actor, { outcome: 'success', retention_days: retentionDays, cutoff, purged_at: now.toISOString(), process: actor, counts, total });
    return { ok: true, cutoff, counts, total };
  } catch (e) {
    writePurgeAudit(db, actor, { outcome: 'failed', retention_days: retentionDays, cutoff, purged_at: now.toISOString(), process: actor, error: String(e.message || e).slice(0, 200) });
    return { ok: false, error: String(e.message || e), cutoff };
  }
}
// Kept for callers and tests: same cut-off rule, reports the two original counts plus the rest.
function purgeOld(db, retentionDays) {
  const r = purgeTranscripts(db, { retentionDays });
  return { sessions_cleared: r.counts['ai_call_sessions.messages'] || 0, excerpts_cleared: r.counts['call_review_items.excerpt'] || 0, ...r };
}

function mount(app, { db, auth, roleOf, logAction }) {
  ensureTables(db);
  const owner = req => roleOf(req.user && req.user.email) === 'owner';
  const deny = res => res.status(403).json({ error: 'Only the owner can see or change call review.' });
  app.get('/api/admin/call-review', auth, (req, res) => {
    if (!owner(req)) return deny(res);
    const items = db.prepare("SELECT id, review_date, call_sid, kind, summary, suggestion, excerpt, status, created_at, decided_at, decided_by FROM call_review_items ORDER BY (status='pending') DESC, id DESC LIMIT 200").all();
    const runs = db.prepare('SELECT * FROM call_review_runs ORDER BY review_date DESC LIMIT 14').all();
    res.json({ settings: getSettings(db), runs, items, note: 'Suggestions only. Nothing here changes the live AI instructions until the owner approves a specific change and it is applied separately.' });
  });
  app.put('/api/admin/call-review/settings', auth, (req, res) => {
    if (!owner(req)) return deny(res);
    const cur = getSettings(db), b = req.body || {}, next = { ...cur };
    if (b.enabled !== undefined) next.enabled = !!b.enabled;
    if (b.retention_days !== undefined) { const v = Number(b.retention_days); if (!Number.isInteger(v) || v < 7 || v > 365) return res.status(400).json({ error: 'Retention must be 7 to 365 days.' }); next.retention_days = v; }
    setS(db, 'call_review', JSON.stringify(next));
    if (logAction) logAction(req, 'changed call review settings', 'settings', 0, JSON.stringify(next));
    res.json({ ok: true, settings: next });
  });
  app.post('/api/admin/call-review/run', auth, async (req, res) => {
    if (!owner(req)) return deny(res);
    const date = (req.body || {}).date;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
    try {
      const out = await runCallReview(db, { date: date || undefined, aiKey: process.env.ANTHROPIC_API_KEY || '' });
      res.json({ ok: true, ...out });
    } catch (e) { res.status(500).json({ error: 'Review failed: ' + e.message }); }
  });
  app.put('/api/admin/call-review/items/:id', auth, (req, res) => {
    if (!owner(req)) return deny(res);
    const status = (req.body || {}).status;
    if (!['approved', 'rejected', 'pending'].includes(status)) return res.status(400).json({ error: 'Status must be approved, rejected or pending.' });
    const who = String((req.user && req.user.email) || 'owner').toLowerCase(), t = new Date().toISOString();
    const r = db.prepare('UPDATE call_review_items SET status=?, decided_at=?, decided_by=? WHERE id=?').run(status, status === 'pending' ? null : t, status === 'pending' ? null : who, Number(req.params.id) || 0);
    if (!r.changes) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
  });
}

// Hourly check: when the switch is on, review yesterday once and purge old transcript text. Never touches live settings.
// One scheduler pass. Retention purge first, always. The nightly review runs only when its switch is on.
async function tickOnce(db, { aiKey, now = new Date() } = {}) {
  const s = getSettings(db);
  const purge = purgeTranscripts(db, { retentionDays: s.retention_days, now });
  if (!s.enabled) return { skipped: 'off', purge };
  const day = bizdate.today(new Date(now.getTime() - 86400000));
  if (db.prepare('SELECT 1 FROM call_review_runs WHERE review_date=?').get(day)) return { skipped: 'already ran', purge };
  return { ...(await runCallReview(db, { date: day, aiKey })), purge };
}
function startScheduler(db, { aiKey }) {
  const tick = () => tickOnce(db, { aiKey });
  tick().catch(e => console.error('call review failed:', e.message));
  return schedInterval(() => { tick().catch(e => console.error('call review failed:', e.message)); }, 60 * 60 * 1000).unref?.();
}

module.exports = { mount, runCallReview, flagSession, purgeOld, purgeTranscripts, tickOnce, getSettings, startScheduler, DEFAULT_RETENTION, PURGE_TARGETS };

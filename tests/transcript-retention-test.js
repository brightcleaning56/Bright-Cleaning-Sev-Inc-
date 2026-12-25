// Call transcript retention and access (owner decisions, 2026-12-25).
//  A. Purge: runs whether or not call review is on; clears transcript text only past the retention cut-off;
//     writes one audit row per run with counts, cut-off, time, process and outcome, and never the text; failures are recorded.
//  B. Access: owner and manager read transcript text (each read audited); other roles get none through the calls routes,
//     and the transcript-only routes are refused to them.
// Run: node tests/transcript-retention-test.js
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const cr = require(path.join(ROOT, 'call-review.js'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); }
  catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const MARK = 'TRANSCRIPT-MARKER-7f3a';
const iso = d => new Date(d).toISOString();
const DAY = 864e5;

function schemaFor(db) {
  db.exec(`CREATE TABLE ai_call_sessions(call_sid TEXT PRIMARY KEY, caller TEXT, messages TEXT NOT NULL DEFAULT '[]', started_at TEXT, status TEXT);
    CREATE TABLE call_review_items(id INTEGER PRIMARY KEY AUTOINCREMENT, review_date TEXT, call_sid TEXT, kind TEXT, summary TEXT, excerpt TEXT, status TEXT DEFAULT 'pending', created_at TEXT, UNIQUE(review_date, call_sid, kind, summary));
    CREATE TABLE call_review_runs(review_date TEXT PRIMARY KEY, ran_at TEXT, sessions INTEGER, items INTEGER, ai_used INTEGER DEFAULT 0);
    CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, created_at TEXT, transcript TEXT);
    CREATE TABLE quality_complaints(id INTEGER PRIMARY KEY AUTOINCREMENT, reported_at TEXT, transcript TEXT);
    CREATE TABLE call_transcript_parts(id INTEGER PRIMARY KEY AUTOINCREMENT, call_sid TEXT, seq INTEGER, track TEXT, text TEXT, at TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);`);
}

(async () => {
  // ---------- A. purge ----------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-transcript-'));
  const db = new Database(path.join(dir, 'a.db'));
  schemaFor(db);
  const now = new Date('2026-12-25T12:00:00Z');
  const old = iso(now.getTime() - 60 * DAY), recent = iso(now.getTime() - 2 * DAY), edge = iso(now.getTime() - 29 * DAY);
  const msgs = JSON.stringify([{ role: 'user', content: MARK + ' caller said hello' }]);
  db.prepare("INSERT INTO ai_call_sessions VALUES('CAold','+1',?,?,'completed')").run(msgs, old);
  db.prepare("INSERT INTO ai_call_sessions VALUES('CArecent','+1',?,?,'completed')").run(msgs, recent);
  db.prepare("INSERT INTO ai_call_sessions VALUES('CAedge','+1',?,?,'completed')").run(msgs, edge);
  db.prepare("INSERT INTO call_review_items(review_date,call_sid,kind,summary,excerpt,created_at) VALUES('2026-11-01','CAold','k','s',?,?)").run(MARK + ' excerpt', old);
  db.prepare("INSERT INTO calls(provider_sid,created_at,transcript) VALUES('CAold',?,?)").run(old, MARK + ' live transcript');
  db.prepare("INSERT INTO calls(provider_sid,created_at,transcript) VALUES('CArecent',?,?)").run(recent, MARK + ' recent transcript');
  db.prepare("INSERT INTO quality_complaints(reported_at,transcript) VALUES(?,?)").run(old, MARK + ' complaint transcript');
  db.prepare("INSERT INTO call_transcript_parts(call_sid,seq,track,text,at) VALUES('CAold',1,'inbound',?,?)").run(MARK + ' part', old);

  await check('A1 Purge runs with call review OFF (default settings), without deleting in-window transcripts', async () => {
    const r = await cr.tickOnce(db, { aiKey: '', now });
    assert(r.skipped === 'off' && r.purge.ok, JSON.stringify(r).slice(0, 200));
    const oldMsg = db.prepare("SELECT messages FROM ai_call_sessions WHERE call_sid='CAold'").get().messages;
    const recMsg = db.prepare("SELECT messages FROM ai_call_sessions WHERE call_sid='CArecent'").get().messages;
    const edgeMsg = db.prepare("SELECT messages FROM ai_call_sessions WHERE call_sid='CAedge'").get().messages;
    assert(oldMsg === '[]', 'old session not cleared');
    assert(recMsg.includes(MARK) && edgeMsg.includes(MARK), 'in-window session was purged early');
    const oldCall = db.prepare("SELECT transcript FROM calls WHERE provider_sid='CAold'").get().transcript;
    const recCall = db.prepare("SELECT transcript FROM calls WHERE provider_sid='CArecent'").get().transcript;
    assert(oldCall === null && recCall && recCall.includes(MARK), 'call transcript purge wrong');
    assert(db.prepare("SELECT transcript FROM quality_complaints").get().transcript === null, 'complaint transcript not purged');
    assert(db.prepare("SELECT COUNT(*) n FROM call_transcript_parts").get().n === 0, 'live parts not purged');
    assert(db.prepare("SELECT excerpt FROM call_review_items").get().excerpt === null, 'excerpt not purged');
    return 'old cleared; 2-day and 29-day kept';
  });
  await check('A2 Audit row per run: counts, cut-off, time, process, success; no transcript text', async () => {
    const row = db.prepare("SELECT * FROM audit_log WHERE action='transcript purge' ORDER BY id DESC LIMIT 1").get();
    assert(row, 'no audit row');
    const d = JSON.parse(row.details);
    assert(d.outcome === 'success' && d.process === 'system:transcript-retention' && d.cutoff && d.purged_at && d.counts && d.total > 0, row.details);
    assert(!row.details.includes(MARK) && !JSON.stringify(row).includes(MARK), 'transcript text leaked into audit');
    return 'total ' + d.total + ', cutoff ' + d.cutoff.slice(0, 10);
  });
  await check('A3 A second run on the same day with nothing to purge writes no extra row (quiet day)', async () => {
    const before = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='transcript purge'").get().n;
    const later = new Date(now.getTime() + 3600e3);
    await cr.tickOnce(db, { aiKey: '', now: later });
    const after = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='transcript purge'").get().n;
    assert(after === before, 'quiet run wrote a row');
    return 'no extra row';
  });
  await check('A4 Failure is recorded: outcome failed, no transcript text', async () => {
    const bad = new Database(path.join(dir, 'b.db'));
    schemaFor(bad);
    bad.exec('DROP TABLE calls; CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, created_at TEXT);');
    const r = cr.purgeTranscripts(bad, { retentionDays: 30, now });
    assert(!r.ok, 'expected failure');
    const row = bad.prepare("SELECT details FROM audit_log WHERE action='transcript purge' ORDER BY id DESC LIMIT 1").get();
    assert(row && JSON.parse(row.details).outcome === 'failed', 'failure not recorded');
    bad.close();
    return 'failed row written';
  });
  db.close();

  // ---------- B. access (real server) ----------
  const PORT = 5200 + Math.floor(Math.random() * 40), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-transcript-srv-'));
  const OWNER = 'owner@brightclean.test', OPW = 'owner-password-1234';
  const USERS = { manager: 'manager.tr@brightclean.test', supervisor: 'supervisor.tr@brightclean.test', staff: 'staff.tr@brightclean.test', sales: 'sales.tr@brightclean.test' };
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await require('bcryptjs').hash(OPW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', DISABLE_SCHEDULER: '1' };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => { }); child.stderr.on('data', () => { });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => {
    const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-BC-CSRF': '1', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j !== undefined ? JSON.stringify(j) : undefined });
    let data = {}; try { data = await r.json(); } catch { }
    return { status: r.status, data, text: JSON.stringify(data) };
  };
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbq = (sql, ...a) => { const d = new Database(dbFile, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
  const dbw = (sql, ...a) => { const d = new Database(dbFile); try { return d.prepare(sql).run(...a); } finally { d.close(); } };
  const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
  const mint = (email, mfa = true) => { const jti = crypto.randomUUID(); dbw('INSERT INTO admin_sessions(jti,email,created_at,exp) VALUES(?,?,?,?)', jti, email.toLowerCase(), new Date().toISOString(), Math.floor(Date.now() / 1000) + 8 * 3600); return jwt.sign({ role: 'admin', email, tv: 0, mfa, jti }, env.JWT_SECRET, { expiresIn: '8h' }); };
  try {
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t))(OWNER, OPW);
    for (const [role, email] of Object.entries(USERS)) {
      const m = await api('POST', '/api/admin/users', { email, name: role + ' TR', password: 'round7-temp-password-1234', role }, T);
      assert(m.status === 200 || m.status === 201, 'create ' + role + ': ' + m.status);
    }
    const TK = { owner: T, manager: mint(USERS.manager), supervisor: mint(USERS.supervisor, false), staff: mint(USERS.staff, false), sales: mint(USERS.sales, false) };
    dbw("INSERT INTO calls(direction,phone,outcome,created_at,transcript,provider_sid) VALUES('Inbound','+15155550111','Answered',?,?,'CATRTEST1')", new Date().toISOString(), MARK + ' live call text');
    const callId = dbq("SELECT id FROM calls WHERE provider_sid='CATRTEST1'")[0].id;

    await check('B1 Owner reads transcript text on the call; the read is audited', async () => {
      const r = await api('GET', '/api/admin/calls/' + callId + '/detail', undefined, TK.owner);
      assert(r.status === 200 && r.text.includes(MARK), 'owner did not get transcript: ' + r.status + ' ' + r.text.slice(0, 120));
      const a = dbq("SELECT actor FROM audit_log WHERE action='viewed transcript' AND entity_id=?", callId);
      assert(a.length >= 1 && a[0].actor === OWNER, 'read not audited');
      return 'owner sees text; audited';
    });
    await check('B2 Manager reads transcript text', async () => {
      const r = await api('GET', '/api/admin/calls/' + callId + '/detail', undefined, TK.manager);
      assert(r.status === 200 && r.text.includes(MARK), 'manager did not get transcript: ' + r.status);
      return 'manager sees text';
    });
    for (const role of ['supervisor', 'staff', 'sales']) {
      await check('B3 ' + role + ' gets no transcript text from the call detail or the live list', async () => {
        const d = await api('GET', '/api/admin/calls/' + callId + '/detail', undefined, TK[role]);
        const l = await api('GET', '/api/admin/calls/live', undefined, TK[role]);
        assert(!d.text.includes(MARK), role + ' sees text in detail: ' + d.status);
        assert(!l.text.includes(MARK), role + ' sees text in live list: ' + l.status);
        return 'detail ' + d.status + ', live ' + l.status + ', no text';
      });
    }
    await check('B4 Transcript-only routes refused to non-owner and non-manager roles', async () => {
      const notes = await api('POST', '/api/admin/calls/' + callId + '/ai-notes', {}, TK.staff);
      const intel = await api('GET', '/api/admin/calls-intel', undefined, TK.sales);
      const log = await api('GET', '/api/admin/calls/live/CATRTEST1/log', undefined, TK.supervisor);
      const tr = await api('PATCH', '/api/admin/calls/' + callId + '/transcript', { transcript: 'x' }, TK.staff);
      assert(notes.status === 403 && intel.status === 403 && log.status === 403 && tr.status === 403, [notes.status, intel.status, log.status, tr.status].join(','));
      const kept = dbq('SELECT transcript FROM calls WHERE id=?', callId)[0].transcript;
      assert(kept === MARK + ' live call text', 'transcript changed by a refused write');
      return '403 x4, transcript unchanged';
    });
    await check('B5 Manager may still use the transcript-only routes', async () => {
      const intel = await api('GET', '/api/admin/calls-intel', undefined, TK.manager);
      assert(intel.status === 200, 'manager calls-intel ' + intel.status);
      return 'manager 200';
    });
  } catch (e) {
    console.log('ERROR ' + e.message);
    results.push({ name: 'setup B', status: 'FAIL' });
  } finally {
    child.kill(); await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`\ntranscript retention and access checks: ${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})();

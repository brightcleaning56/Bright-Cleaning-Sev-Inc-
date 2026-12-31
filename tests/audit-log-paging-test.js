// C-27, C-28: the activity log can page back past the newest 250, and "since" returns every event from a time on (so today's counts are complete).
// Real server, temporary database, real HTTP. Run: node tests/audit-log-paging-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 8300 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-auditlog-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
}

(async () => {
  const bcrypt = require('bcryptjs');
  const env = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { const r = await fetch(B + '/health'); if (r.ok) up = true; } catch {} if (!up) await sleep(200); }
  if (!up) { console.log('FAIL  server did not start\n' + log.slice(0, 1500)); child.kill(); process.exit(1); }
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const ins = db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)');
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const dayStart = today.toISOString();
    ins.run('old@x.test', 'viewed', 'lead', 1, 'long ago', '2020-01-01T00:00:00.000Z');
    const nowIso = new Date(Date.now() - 60 * 1000).toISOString(); // a minute ago, so it is inside today (unless run just after midnight)
    for (let i = 0; i < 300; i++) ins.run(i === 150 ? 'owner@brightclean.test' : 'system', i === 150 ? 'signed in' : 'viewed', 'lead', i, 'row ' + i, nowIso);

    await check('The table shows the newest 250 by default (C-27)', async () => {
      const r = await req('GET', '/api/admin/audit-log', { token: OT });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.events.length, 250, 'got ' + r.data.events.length);
    });

    await check('Events from today are all returned with since, so the sign-in count is complete (C-28)', async () => {
      const r = await req('GET', '/api/admin/audit-log?limit=1000&since=' + encodeURIComponent(dayStart), { token: OT });
      assert.equal(r.status, 200, r.text);
      const signIns = r.data.events.filter(e => /signed in/.test(e.action));
      assert.ok(signIns.length >= 1, 'the sign-in from today is in the list (not pushed out by newer rows)');
      assert.ok(!r.data.events.some(e => e.created_at.startsWith('2020')), 'the 2020 event is not in today');
      assert.ok(r.data.events.length >= 300, 'all 300 of today’s rows are there, got ' + r.data.events.length);
    });

    await check('Paging back with before returns older events and no repeats (C-27)', async () => {
      const first = await req('GET', '/api/admin/audit-log', { token: OT });
      const lastId = first.data.events[first.data.events.length - 1].id;
      const second = await req('GET', '/api/admin/audit-log?limit=250&before=' + lastId, { token: OT });
      assert.equal(second.status, 200, second.text);
      assert.ok(second.data.events.length >= 1, 'older events exist');
      assert.ok(second.data.events.every(e => e.id < lastId), 'every older event is before the last one shown');
      const ids = new Set(first.data.events.map(e => e.id));
      assert.ok(!second.data.events.some(e => ids.has(e.id)), 'no event is shown twice');
    });

    await check('A bad since value is ignored, not passed to the database (C-27)', async () => {
      const r = await req('GET', "/api/admin/audit-log?since=1'%20OR%201=1", { token: OT });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.events.length, 250, 'falls back to the default page');
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | '));
    results.push('FAIL');
  } finally {
    child.kill();
    const failed = results.filter(x => x === 'FAIL').length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();

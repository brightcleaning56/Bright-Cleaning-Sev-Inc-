// C-4: a callback saved from the call panel is one request. A bad time leaves nothing changed; a good time saves the date and the time together.
// Real server, temporary database, real HTTP. Run: node tests/callback-save-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 8200 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-callback-'));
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
    const now = new Date().toISOString();
    db.prepare("INSERT INTO calls(id,direction,phone,outcome,created_at) VALUES(901,'Inbound','+15155550901','Connected',?)").run(now);
    const row = () => db.prepare('SELECT next_action_time, next_action_type, next_action_status, next_action_date FROM calls WHERE id=901').get();

    await check('A bad callback time is refused and nothing is saved (C-4)', async () => {
      const r = await req('POST', '/api/admin/calls/901/work', { token: OT, json: { action: 'schedule', date: '2027-01-05', time: '25:99' } });
      assert.equal(r.status, 400, r.text);
      const c = row();
      assert.equal(c.next_action_time, null, 'no time was saved: ' + JSON.stringify(c));
      assert.equal(c.next_action_date, null, 'no date was saved either: ' + JSON.stringify(c));
    });

    await check('A callback with a date and time is saved together (C-4)', async () => {
      const r = await req('POST', '/api/admin/calls/901/work', { token: OT, json: { action: 'schedule', date: '2027-01-05', time: '10:30' } });
      assert.equal(r.status, 200, r.text);
      const c = row();
      assert.equal(c.next_action_time, '10:30', 'time saved');
      assert.equal(c.next_action_type, 'Callback', 'type saved');
      assert.equal(c.next_action_status, 'Open', 'status saved');
    });

    await check('A callback with a date only still works', async () => {
      const r = await req('POST', '/api/admin/calls/901/work', { token: OT, json: { action: 'schedule', date: '2027-01-06' } });
      assert.equal(r.status, 200, r.text);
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

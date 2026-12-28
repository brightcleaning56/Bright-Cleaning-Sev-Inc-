// C2 acceptance tests (origin intake and conversion policy), with the C3 dependency (no key-holder link on create-new).
// Isolated temp database; synthetic accounts; no production data. Exit code 1 on any FAIL.
//   node tests/c2-origin-policy-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 8200 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-c2-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test';
const OWNER_PASS = crypto.randomBytes(12).toString('hex') + 'Aa1!';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (id, name, fn) => fn().then(() => { results.push([id, 'PASS']); console.log(`PASS  ${id} ${name}`); },
  e => { results.push([id, 'FAIL']); console.log(`FAIL  ${id} ${name} -> ${e.message}`); });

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
  const Database = require('better-sqlite3');
  const baseEnv = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PASS, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_USER: 'probe@test.invalid', SMTP_PASS: 'probe', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  delete baseEnv.TWILIO_AUTH_TOKEN; delete baseEnv.ANTHROPIC_API_KEY; delete baseEnv.ANTHROPIC_API_URL;
  const start = async () => {
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; global.__srvlog = () => log; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
    let up = false;
    for (let i = 0; i < 80 && !up; i++) { try { if ((await fetch(B + '/health')).ok) up = true; } catch {} if (!up) await sleep(200); }
    if (!up) { child.kill(); throw new Error('server did not start: ' + log.slice(0, 400)); }
    return child;
  };
  const stop = child => new Promise(r => { if (!child) return r(); child.once('exit', r); child.kill(); });

  let child = null, db = null, tok = null;
  try {
    child = await start();
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    tok = await signIn(OWNER, OWNER_PASS);
    db = new Database(path.join(dataDir, 'brightclean.db'));
    // ---- a failed email send is recorded in the audit log (SMTP is pointed at a closed port) ----
    await check('EFL1', 'Failed email send writes an "email failed" audit entry', async () => {
      const before = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='email failed'").get().n;
      const r = await req('POST', '/api/inquiries', { json: { name: 'Mail Probe', company: 'Mail Probe Co', email: 'probe@mail.test', message: 'Test inquiry for the email log check' } });
      assert.equal(r.status, 201, 'inquiry status ' + r.status + ' ' + r.text.slice(0, 120));
      await sleep(3000);
      const after = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='email failed'").get().n;
      assert.ok(after > before, 'no "email failed" entry was written (before ' + before + ', after ' + after + ')');
    });
  } finally {
    if (db) db.close();
    await stop(child);
    fs.rmSync(work, { recursive: true, force: true });
  }
  const fails = results.filter(r => r[1] === 'FAIL').length;
  console.log(`\n${results.length - fails} PASS, ${fails} FAIL`);
  if (fails) console.log('--- server log ---\n' + global.__srvlog().slice(-1500));
  process.exit(fails ? 1 : 0);
})();

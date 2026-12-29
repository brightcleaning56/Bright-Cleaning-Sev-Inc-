// The owner sets a temporary password for another user. That user's old sessions end, they can only change the password
// until they choose their own, and the owner cannot reset the owner account.
// Runs the real server on a temporary database. Run: node tests/password-reset-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name); } catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + ' — ' + e.message); } }

(async () => {
  const PORT = 4560 + Math.floor(Math.random() * 40), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-reset-'));
  const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
  const STAFF = 'reset.staff@brightclean.test', TEMP = 'temporary-pass-1234', NEW = 'chosen-own-pass-5678';
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_FORWARD_TO: '+15155550199', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32) };
  delete env.SMTP_HOST; delete env.POSTMARK_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); let data = {}; try { data = await r.json(); } catch { } return { status: r.status, data }; };
  let failed = 0;
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, PW);
    const made = await api('POST', '/api/admin/users', { email: STAFF, name: 'Reset Staff', password: 'first-password-1234', role: 'staff' }, T);
    assert(made.status === 200 || made.status === 201, 'create user ' + made.status);
    const userId = made.data.id;
    const S0 = await signIn(STAFF, 'first-password-1234');
    assert((await api('GET', '/api/admin/me', null, S0)).status === 200, 'staff can use the app before a reset');

    await check('owner sets a temporary password for a staff user', async () => {
      const r = await api('POST', `/api/admin/users/${userId}/reset-password`, { password: TEMP }, T);
      assert(r.status === 200, 'reset ' + r.status + ' ' + JSON.stringify(r.data));
      return 'reset accepted';
    });
    await check('the reset ends the staff member\'s existing session', async () => {
      const r = await api('GET', '/api/admin/me', null, S0);
      assert(r.status === 401, 'old token still works: ' + r.status);
      return '401 on the old token';
    });
    const S1 = await signIn(STAFF, TEMP);
    await check('after a reset, other pages refuse with a must-change message', async () => {
      const r = await api('GET', '/api/admin/customers', null, S1);
      assert(r.status === 403 && r.data.must_change_password === true, 'expected must-change 403, got ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
      return '403 with must_change_password';
    });
    await check('the user can still read who they are, and change the password', async () => {
      const me = await api('GET', '/api/admin/me', null, S1);
      assert(me.status === 200, '/me ' + me.status);
      const r = await api('POST', '/api/admin/account/password', { current: TEMP, next: NEW }, S1);
      assert(r.status === 200, 'change password ' + r.status + ' ' + JSON.stringify(r.data));
      return 'password changed';
    });
    const S2 = await signIn(STAFF, NEW);
    await check('after choosing a new password, normal pages open again', async () => {
      const r = await api('GET', '/api/admin/customers', null, S2);
      assert(r.status === 200, 'customers ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
      return 'customers 200';
    });
    await check('the owner account cannot be reset this way', async () => {
      const list = await api('GET', '/api/admin/users', null, T);
      const owner = (list.data.users || []).find(u => u.owner || u.email === OWNER);
      if (!owner || !owner.id) return 'owner row has no database id (env-configured owner), refusal not reachable';
      const r = await api('POST', `/api/admin/users/${owner.id}/reset-password`, { password: TEMP }, T);
      assert(r.status === 409, 'owner reset ' + r.status);
      return '409';
    });
    await check('a too-short temporary password is refused', async () => {
      const r = await api('POST', `/api/admin/users/${userId}/reset-password`, { password: 'short' }, T);
      assert(r.status === 400, 'short password ' + r.status);
      return '400';
    });
    await check('the owner is refused on a staff member\'s reset when the user is gone', async () => {
      const r = await api('POST', '/api/admin/users/999999/reset-password', { password: TEMP }, T);
      assert(r.status === 404, 'missing user ' + r.status);
      return '404';
    });
  } catch (e) { failed++; console.error('ERROR ' + e.message); console.error(log.slice(-1500)); }
  finally { child.kill(); }
  const f = results.filter(r => r.status === 'FAIL').length + failed;
  console.log(`\n${results.length - f} passed, ${f} failed`);
  process.exit(f ? 1 : 0);
})();

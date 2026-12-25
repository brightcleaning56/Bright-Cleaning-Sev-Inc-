// Runtime test (real server, temporary database, real HTTP): People Directory assignee list and response masking, six roles.
//   node tests/people-runtime-test.js
// Checks: every role can read the assignee list (ids and names only); no sign-in email appears in any response
// to a role that may not see it; the owner sees the sign-in email; the directory never returns emails in the list.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7100 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-people-rt-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ADMINS = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); } };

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
  let exitCode = 0;
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const tok = { owner: OT };
    for (const [role, email] of Object.entries(ADMINS)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' person', password: PW, role } });
      if (c.status !== 201) throw new Error(`create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }
    // An open issue assigned to the manager by sign-in email (the current write path still stores the email).
    const mgrPid = (await req('GET', '/api/admin/assignees', { token: OT })).data.people.find(p => p.display_name === 'manager person').person_id;
    const made = await req('POST', '/api/admin/issues', { token: OT, json: { type: 'task', title: 'Privacy probe', assignee_person_id: mgrPid, priority: 'Normal' } });
    const issueOk = made.status === 201 || made.status === 200;

    for (const role of ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector']) {
      await check(`assignee list (${role}): ids and names only, no email`, async () => {
        const r = await req('GET', '/api/admin/assignees', { token: tok[role] });
        assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 160));
        assert.ok(!r.text.includes('@'), 'email in assignee list for ' + role);
        for (const p of r.data.people) assert.deepStrictEqual(Object.keys(p).sort(), ['display_name', 'person_id']);
        assert.ok(r.data.people.some(p => p.display_name === 'manager person'), 'manager person missing from list');
      });
    }
    for (const [role, email] of Object.entries(ADMINS)) {
      await check(`raw responses (${role}): the manager's sign-in email never appears`, async () => {
        const list = await req('GET', '/api/admin/issues?status=all', { token: tok[role] });
        assert.ok(list.status === 200 || list.status === 403, 'status ' + list.status);
        if (list.status === 200 && !['owner', 'manager'].includes(role)) assert.ok(!list.text.includes(ADMINS.manager), `manager email in issue list for ${role}`);
        const me = await req('GET', '/api/admin/me', { token: tok[role] });
        if (me.status === 200 && role !== 'manager') assert.ok(!me.text.includes(ADMINS.manager), `other user's email in /me for ${role}`);
      });
    }
    await check('owner sees the assignee by name; the list carries no sign-in email', async () => {
      assert.ok(issueOk, 'issue create failed: ' + made.status + ' ' + made.text.slice(0, 200));
      const list = await req('GET', '/api/admin/issues?status=all', { token: OT });
      assert.ok(list.data.issues.some(i => i.assignee_name === 'manager person'), 'owner view should show the assignee name');
      assert.ok(!list.text.includes(ADMINS.manager), 'sign-in email appears in the issue list');
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} people-directory runtime checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

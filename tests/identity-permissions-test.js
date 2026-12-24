// Runtime test (real server, temporary database, real HTTP) for employee identity and role permissions.
// Owner decision 2026-12-24: name, phone, email, role of an employee are changed by owner or manager only.
// Staff, sales, supervisor and inspector are refused on the API (not only hidden in the UI).
// Role changes are owner-only and audited. A user cannot raise their own role.
//   node tests/identity-permissions-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const PORT = 6800 + Math.floor(Math.random() * 150);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-identity-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push({ name, status: 'PASS', ev }); console.log(`PASS  ${name}  (${ev})`); };
const fail = (name, e) => { results.push({ name, status: 'FAIL', ev: e.message }); console.log(`FAIL  ${name}  -> ${e.message}`); };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : null;
  return { status: r.status, data };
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
    // Owner signs in (no MFA on the owner account in the test environment).
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);

    // Create one user per role. Roles: manager, supervisor, inspector, sales, staff.
    const roles = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', inspector: 'insp@brightclean.test', sales: 'sales@brightclean.test', staff: 'staff@brightclean.test' };
    for (const [role, email] of Object.entries(roles)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role, password: PW, role } });
      assert.strictEqual(c.status, 201, `create ${role}: ${c.status}`);
    }
    const tok = {};
    for (const [role, email] of Object.entries(roles)) {
      tok[role] = await signIn(email, PW);
    }
    tok.owner = OT;

    // An employee record to edit.
    const emp = await req('POST', '/api/admin/employees', { token: OT, json: { name: 'Jordan Test', phone: '515-555-0100', email: 'jordan.test@example.test', role: 'Cleaner' } });
    assert.strictEqual(emp.status, 201, 'owner creates employee ' + emp.status + ' ' + JSON.stringify(emp.data));
    const EID = emp.data.employee.id;

    const denyRoles = ['staff', 'sales', 'supervisor', 'inspector'];
    const allowRoles = ['owner', 'manager'];

    // 1. Identity edit by direct API, each role. Refused roles get 403 and no change; allowed roles get 200.
    for (const role of denyRoles) {
      try {
        const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok[role], json: { name: 'Hacked ' + role } });
        assert.strictEqual(r.status, 403, `${role} name edit should be 403, got ${r.status}`);
        pass(`employee name: ${role} refused on the API`, `403 ${r.data && r.data.error ? r.data.error.slice(0, 60) : ''}`);
      } catch (e) { fail(`employee name: ${role} refused on the API`, e); exitCode = 1; }
    }
    for (const role of allowRoles) {
      try {
        const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok[role], json: { phone: '515-555-01' + (role === 'owner' ? '01' : '02') } });
        assert.strictEqual(r.status, 200, `${role} phone edit should be 200, got ${r.status} ${JSON.stringify(r.data)}`);
        pass(`employee phone: ${role} allowed`, '200');
      } catch (e) { fail(`employee phone: ${role} allowed`, e); exitCode = 1; }
    }
    // Refused edits left the record unchanged (name still the original).
    try {
      const g = await req('GET', '/api/admin/employees', { token: OT });
      const me = (g.data.employees || []).find(x => x.id === EID);
      assert.ok(me && me.name === 'Jordan Test', 'name changed by a refused role: ' + (me && me.name));
      pass('refused identity edits left no change', 'name still "Jordan Test"');
    } catch (e) { fail('refused identity edits left no change', e); exitCode = 1; }

    // 2. Creating an employee with identity fields: refused for staff and sales.
    for (const role of ['staff', 'sales']) {
      try {
        const r = await req('POST', '/api/admin/employees', { token: tok[role], json: { name: 'New ' + role, phone: '515-555-0199', email: `new.${role}@example.test`, role: 'Cleaner' } });
        assert.strictEqual(r.status, 403, `${role} create should be 403, got ${r.status}`);
        pass(`employee create: ${role} refused on the API`, '403');
      } catch (e) { fail(`employee create: ${role} refused on the API`, e); exitCode = 1; }
    }

    // 3. Role changes: owner only. Staff tries to raise their own role to owner: refused.
    const users = (await req('GET', '/api/admin/users', { token: OT })).data.users;
    const idOf = email => users.find(u => u.email === email).id;
    for (const role of ['manager', 'staff', 'sales', 'supervisor', 'inspector']) {
      try {
        const r = await req('PATCH', `/api/admin/users/${idOf(roles.staff)}/role`, { token: tok[role], json: { role: 'owner' } });
        assert.strictEqual(r.status, 403, `${role} role change should be 403, got ${r.status}`);
        pass(`role change to owner: ${role} refused (self or other)`, '403');
      } catch (e) { fail(`role change to owner: ${role} refused (self or other)`, e); exitCode = 1; }
    }
    try {
      const r = await req('PATCH', `/api/admin/users/${idOf(roles.staff)}/role`, { token: OT, json: { role: 'sales' } });
      assert.strictEqual(r.status, 200, 'owner role change ' + r.status);
      pass('owner changes a role', '200 staff -> sales');
    } catch (e) { fail('owner changes a role', e); exitCode = 1; }

    // 4. Audit: identity change and role change are written with actor and old/new values; refusals are written too.
    const db = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    try {
      const idRows = db.prepare("SELECT actor, details FROM audit_log WHERE action='changed employee identity' AND entity_id=?").all(EID);
      assert.ok(idRows.some(r => r.actor === 'owner@brightclean.test' && /phone: /.test(r.details)), 'identity change audit row missing: ' + JSON.stringify(idRows));
      pass('employee identity change is audited (actor and old -> new)', idRows[0].details.slice(0, 80));
    } catch (e) { fail('employee identity change is audited', e); exitCode = 1; }
    try {
      // Refusals by the route (staff, supervisor) log entity 'employee'; refusals by the central role gate (sales, inspector) log entity 'access'.
      const byRoute = db.prepare("SELECT actor FROM audit_log WHERE action='permission denied' AND entity='employee'").all();
      const byGate = db.prepare("SELECT actor, details FROM audit_log WHERE action='permission denied' AND entity='access' AND details LIKE '%/api/admin/employees%'").all();
      assert.ok(byRoute.length >= 3, 'route refusals logged: ' + byRoute.length);
      assert.ok(byGate.length >= 3, 'gate refusals logged for sales/inspector: ' + byGate.length);
      pass('refused identity edits are audited (route and gate)', byRoute.length + ' route rows, ' + byGate.length + ' gate rows');
    } catch (e) { fail('refused identity edits are audited', e); exitCode = 1; }
    try {
      const rc = db.prepare("SELECT actor, details FROM audit_log WHERE action='changed role' ORDER BY id DESC LIMIT 1").get();
      assert.ok(rc && rc.actor === OWNER && /staff.*sales/.test(rc.details), 'role change audit missing: ' + JSON.stringify(rc));
      pass('role change is audited (who, old -> new)', rc.details);
    } catch (e) { fail('role change is audited', e); exitCode = 1; }
    // 5. Event stream needs sign-in (D-06): no token is refused.
    try {
      const ev = await fetch(B + '/api/admin/events', { redirect: 'manual' });
      assert.strictEqual(ev.status, 401, 'events without sign-in should be 401, got ' + ev.status);
      pass('event stream refuses a request with no sign-in (D-06)', '401');
    } catch (e) { fail('event stream refuses a request with no sign-in (D-06)', e); exitCode = 1; }
    // 6. Removing a user clears their sign-in factor, so a re-added user does not inherit it (D-08).
    try {
      const salesEmail = roles.sales;
      const dbw = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const before = dbw.prepare('SELECT COUNT(*) n FROM mfa_factors WHERE email=?').get(salesEmail).n; dbw.close();
      assert.ok(before >= 1, 'sales user should have an enrolled factor before removal (got ' + before + ')');
      const del = await req('DELETE', `/api/admin/users/${idOf(salesEmail)}`, { token: OT });
      assert.strictEqual(del.status, 200, 'owner removes sales user ' + del.status);
      const dba = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const after = dba.prepare('SELECT COUNT(*) n FROM mfa_factors WHERE email=?').get(salesEmail).n; dba.close();
      assert.strictEqual(after, 0, 'factor row left after removal: ' + after);
      pass('removing a user clears their sign-in factor (D-08)', before + ' -> 0 factor rows');
    } catch (e) { fail('removing a user clears their sign-in factor (D-08)', e); exitCode = 1; }
    db.close();
  } catch (e) {
    fail('setup', e); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r.status === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} identity and permission checks passed`);
    if (failed) console.log('Server log tail:\n' + log.slice(-800));
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  }
})();

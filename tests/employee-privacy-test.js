// Runtime test (real server, temporary database, real HTTP) for the employee information access policy
// (owner decision 2026-12-25). Checks what each role can actually RETRIEVE from every route, field by field,
// not only the HTTP status. Sentinel values are seeded so any leak is visible in the raw response body.
//   Owner:      name, role, availability, phone, email, pay rate, max hours, payroll file number
//   Manager:    as owner, except payroll file number
//   Supervisor: name, role, availability (no phone, email, pay, payroll)
//   Staff:      name, role, availability (no phone, email, pay, payroll)
//   Sales, Inspector: name and role only
//   node tests/employee-privacy-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const PORT = 6950 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-empprivacy-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push({ name, status: 'PASS', ev }); console.log(`PASS  ${name}  (${ev || ''})`); };
const fail = (name, e) => { results.push({ name, status: 'FAIL', ev: e.message }); console.log(`FAIL  ${name}  -> ${e.message}`); };

// Sentinel values that must never appear for roles outside the policy.
const S = { phone: '515-555-0177', email: 'crew.sentinel@example.test', rate: '37.77', hours: '41.5', payroll: 'PAYROLL-SENT-9' };
const ROLES = ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector'];
const ADMIN_EMAILS = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', inspector: 'insp@brightclean.test', sales: 'sales@brightclean.test', staff: 'staff@brightclean.test' };
// Expected sentinel categories per role, from the policy.
const OM = ['phone', 'email', 'rate', 'hours'];
const ALLOWED = {
  owner: [...OM, 'payroll'], manager: OM, supervisor: [], staff: [], sales: [], inspector: [],
};
// Expected employee-list fields (the record keys each role may receive).
const EXPECT_EMP_KEYS = {
  owner: ['phone', 'email', 'hourly_rate', 'max_week_hours', 'payroll_id', 'work_days', 'available', 'week_hours', 'jobs_on_date', 'crew_link'],
  manager: ['phone', 'email', 'hourly_rate', 'max_week_hours', 'work_days', 'available', 'week_hours', 'jobs_on_date', 'crew_link'],
  supervisor: ['work_days', 'available', 'week_hours', 'jobs_on_date', 'crew_link'],
  staff: ['work_days', 'available', 'week_hours', 'jobs_on_date'],
  sales: [], inspector: [],
};
const BASE_KEYS = ['id', 'name', 'role', 'crew', 'active', 'created_at', 'updated_at'];

const matrix = {}; // route -> role -> sentinel categories actually present in the response body
const record = (route, role, present) => { (matrix[route] = matrix[route] || {})[role] = present; };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const text = await r.text();
  let data = null; if (ct.includes('json')) { try { data = JSON.parse(text); } catch {} }
  return { status: r.status, data, text };
}
const catsIn = text => { const out = []; if (text.includes(S.phone)) out.push('phone'); if (text.includes(S.email)) out.push('email'); if (text.includes(S.rate)) out.push('rate'); if (text.includes(S.hours)) out.push('hours'); if (text.includes(S.payroll)) out.push('payroll'); return out; };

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
  const check = async (name, fn) => { try { await fn(); pass(name, 'checked'); } catch (e) { fail(name, e); exitCode = 1; } };
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const tok = { owner: OT };
    for (const [role, email] of Object.entries(ADMIN_EMAILS)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' user', password: PW, role } });
      assert.strictEqual(c.status, 201, `create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }

    // Seed: one employee with every sensitive field set, one customer, one visit with crew, time entries (open and approved).
    const emp = await req('POST', '/api/admin/employees', { token: OT, json: { name: 'Jordan Privacy', phone: S.phone, email: S.email, role: 'Cleaner', crew: 'Sentinel Crew', hourly_rate: 37.77, max_week_hours: 41.5, payroll_id: S.payroll, work_days: '1,2,3,4,5,6,7', active: 1 } });
    assert.strictEqual(emp.status, 201, 'owner creates employee: ' + emp.status + ' ' + JSON.stringify(emp.data));
    const EID = emp.data.employee.id;
    const cust = await req('POST', '/api/admin/customers', { token: OT, json: { name: 'Privacy Customer', email: 'customer.privacy@example.test', phone: '515-555-0199' } });
    assert.strictEqual(cust.status, 201, 'create customer: ' + cust.status + ' ' + JSON.stringify(cust.data));
    const CID = cust.data.id;
    const today = new Date().toISOString().slice(0, 10);
    const weekAgo = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10), weekAhead = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
    const dbw = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const vid = dbw.prepare("INSERT INTO visits(title,type,date,start_time,end_time,customer_id,address,status,created_by,created_at,updated_at) VALUES('Privacy job','Site visit',?,'08:00','12:00',?,'1 Test St','Scheduled','owner@brightclean.test',?,?)").run(today, CID, now, now).lastInsertRowid;
    dbw.prepare('INSERT INTO visit_crew(visit_id,employee_id,assigned_at) VALUES(?,?,?)').run(vid, EID, now);
    const clockIn = new Date(Date.now() - 3 * 36e5).toISOString();
    dbw.prepare("INSERT INTO time_entries(employee_id,visit_id,clock_in,clock_out,minutes,source,approved_by,approved_at,created_at) VALUES(?,?,?,?,?,'crew','owner@brightclean.test',?,?)").run(EID, vid, clockIn, new Date(Date.now() - 36e5).toISOString(), 120, now, now);
    dbw.close();

    // ---- 1. Employee directory: field by field.
    const directory = {};
    for (const role of ROLES) {
      const r = await req('GET', `/api/admin/employees?date=${today}`, { token: tok[role] });
      directory[role] = r;
      await check(`employee directory (${role}): fields retrieved match policy`, async () => {
        assert.strictEqual(r.status, 200, `status ${r.status}`);
        const e = r.data.employees.find(x => x.id === EID);
        assert.ok(e, 'seeded employee missing');
        const keys = Object.keys(e);
        for (const k of BASE_KEYS) assert.ok(keys.includes(k), `base field ${k} missing`);
        for (const k of ['token', 'pin_hash', 'crew_session_v', 'last_login_at']) assert.ok(!keys.includes(k), `internal field ${k} leaked`);
        const want = EXPECT_EMP_KEYS[role];
        const sensitive = ['phone', 'email', 'hourly_rate', 'max_week_hours', 'payroll_id', 'work_days', 'available', 'week_hours', 'jobs_on_date', 'crew_link'];
        for (const k of sensitive) assert.strictEqual(keys.includes(k), want.includes(k), `${k}: expected ${want.includes(k) ? 'present' : 'absent'} for ${role}`);
        assert.strictEqual(e.phone === undefined, !want.includes('phone'));
        const present = catsIn(r.text);
        for (const c of ['phone', 'email', 'rate', 'hours', 'payroll']) if (!ALLOWED[role].includes(c)) assert.ok(!present.includes(c), `${c} leaked to ${role}`);
        for (const c of ALLOWED[role]) assert.ok(present.includes(c), `${c} missing for ${role}`);
        record('GET /api/admin/employees', role, present);
      });
    }

    // ---- 2. Time entries (pay-derived fields).
    for (const role of ROLES) {
      const r = await req('GET', `/api/admin/time?from=${weekAgo}&to=${weekAhead}`, { token: tok[role] });
      await check(`time entries (${role}): pay fields only for owner and manager`, async () => {
        // Decided 2026-12-27: sales, inspector and supervisor (team access BLOCKED, no assignment model) cannot read time entries. Staff see own entries only.
        if (['inspector', 'sales', 'supervisor'].includes(role)) { assert.strictEqual(r.status, 403, role + ' is not allowed time entries: ' + r.status); record('GET /api/admin/time', role, 'refused (403, decided policy)'); return; }
        assert.strictEqual(r.status, 200, `status ${r.status}`);
        const present = catsIn(r.text);
        const rows = r.data.rows || r.data.entries || r.data.time || [];
        const row = rows.find(x => x.employee_id === EID) || rows[0];
        const om = ALLOWED[role].includes('rate');
        if (row) {
          for (const k of ['hourly_rate', 'labor_cost', 'cost']) assert.strictEqual(row[k] !== undefined, om, `${k} ${om ? 'missing' : 'leaked'} for ${role}`);
        }
        for (const c of ['phone', 'email', 'payroll']) assert.ok(!present.includes(c), `${c} leaked on time entries to ${role}`);
        assert.strictEqual(present.includes('rate'), om, `pay rate ${om ? 'missing' : 'leaked'} for ${role}`);
        record('GET /api/admin/time', role, present);
      });
    }

    // ---- 3. Dispatch board: crew contact details never appear; crew availability only for availability roles.
    for (const role of ROLES) {
      const r = await req('GET', `/api/admin/dispatch/board?date=${today}`, { token: tok[role] });
      await check(`dispatch board (${role}): no contact or pay on crew; availability per policy`, async () => {
        assert.strictEqual(r.status, 200, `status ${r.status}`);
        const present = catsIn(r.text);
        assert.deepStrictEqual(present, [], `contact or pay leaked on dispatch board to ${role}: ${present}`);
        const av = ALLOWED[role] !== undefined && ['owner', 'manager', 'supervisor', 'staff'].includes(role);
        assert.strictEqual(r.data.kpis.available !== null, av, `kpis.available for ${role}`);
        if (!av) assert.deepStrictEqual(r.data.conflicts, [], `availability conflicts leaked to ${role}`);
        record('GET /api/admin/dispatch/board', role, present);
      });
    }

    // ---- 4. Crew candidates for a job: availability roles only.
    for (const role of ROLES) {
      const r = await req('GET', `/api/admin/dispatch/visits/${vid}/candidates`, { token: tok[role] });
      await check(`crew candidates (${role}): availability roles only, no contact or pay`, async () => {
        const av = ['owner', 'manager', 'supervisor', 'staff'].includes(role);
        if (!av) { assert.ok(r.status === 403 || r.status === 401, `expected refusal, got ${r.status}`); record('GET /api/admin/dispatch/visits/:id/candidates', role, 'refused (' + r.status + ')'); return; }
        assert.strictEqual(r.status, 200, `status ${r.status}`);
        const present = catsIn(r.text);
        assert.deepStrictEqual(present, [], `contact or pay leaked in candidates to ${role}`);
        record('GET /api/admin/dispatch/visits/:id/candidates', role, present);
      });
    }

    // ---- 5. Customer profile: no sign-in emails and roles, for any role that can open the customer.
    for (const role of ROLES) {
      const r = await req('GET', `/api/admin/customers/${CID}/profile`, { token: tok[role] });
      await check(`customer profile (${role}): no sign-in emails or roles`, async () => {
        if (role === 'inspector') { assert.ok(r.status === 403 || r.status === 200, 'status ' + r.status); }
        if (r.status !== 200) { record('GET /api/admin/customers/:id/profile', role, 'refused (' + r.status + ')'); return; }
        assert.ok(!('users' in r.data), 'users list still in profile');
        for (const [who, em] of Object.entries(ADMIN_EMAILS)) assert.ok(!r.text.includes(em), `sign-in email of ${who} in profile for ${role}`);
        const present = catsIn(r.text);
        assert.deepStrictEqual(present, [], `contact or pay leaked in profile to ${role}`);
        record('GET /api/admin/customers/:id/profile', role, present);
      });
    }

    // ---- 6. Payroll exports.
    for (const role of ROLES) {
      const t = await req('GET', `/api/admin/exports/payroll/time?from=${weekAgo}&to=${weekAhead}`, { token: tok[role] });
      const s = await req('GET', `/api/admin/exports/payroll/summary?from=${weekAgo}&to=${weekAhead}`, { token: tok[role] });
      await check(`payroll exports (${role}): pay for owner and manager, file numbers for owner only`, async () => {
        const om = ['owner', 'manager'].includes(role), own = role === 'owner';
        assert.strictEqual(t.status === 200, om, `time export status ${t.status} for ${role}`);
        assert.strictEqual(s.status === 200, own, `summary export status ${s.status} for ${role}`);
        if (t.status === 200) assert.ok(!t.text.includes(S.payroll), 'payroll number in time export');
        if (s.status === 200) assert.ok(s.text.includes(S.payroll), 'owner summary should carry the payroll file number');
        record('GET /api/admin/exports/payroll/time', role, t.status === 200 ? catsIn(t.text) : 'refused (' + t.status + ')');
        record('GET /api/admin/exports/payroll/summary', role, s.status === 200 ? catsIn(s.text) : 'refused (' + s.status + ')');
      });
    }

    // ---- 7. Writes: pay rate owner and manager; payroll file number owner only; denied writes change nothing.
    await check('manager cannot change a pay rate (view only); owner can', async () => {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok.manager, json: { hourly_rate: 38.5 } });
      assert.strictEqual(r.status, 403, `manager pay-rate write: ${r.status}`);
      const o = await req('PATCH', `/api/admin/employees/${EID}`, { token: OT, json: { hourly_rate: 38.5 } });
      assert.strictEqual(o.status, 200, `owner pay-rate write: ${o.status}`);
      const g = await req('GET', `/api/admin/employees?date=${today}`, { token: tok.manager });
      assert.strictEqual(g.data.employees.find(x => x.id === EID).hourly_rate, 38.5, 'manager cannot read the owner-set rate');
    });
    await check('manager cannot change max weekly hours', async () => {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok.manager, json: { max_week_hours: 50 } });
      assert.strictEqual(r.status, 403, `status ${r.status}`);
    });
    await check('manager cannot change payroll file number (denied, not changed)', async () => {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok.manager, json: { payroll_id: 'HIJACK-1' } });
      assert.strictEqual(r.status, 403, `status ${r.status}`);
      const g = await req('GET', `/api/admin/employees?date=${today}`, { token: OT });
      const e = g.data.employees.find(x => x.id === EID);
      assert.strictEqual(e.payroll_id, S.payroll, 'payroll number changed by a refused write');
    });
    await check('staff cannot change a pay rate', async () => {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: tok.staff, json: { hourly_rate: 1 } });
      assert.strictEqual(r.status, 403, `status ${r.status}`);
    });

    // ---- 8. Audit records.
    await check('audit: sensitive employee reads and denials are recorded', async () => {
      const a = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const viewed = a.prepare("SELECT actor, entity_id, details, created_at FROM audit_log WHERE action='viewed employee information' AND entity_id=?").all(EID);
      assert.ok(viewed.some(r => r.actor === OWNER), 'owner directory read not logged');
      assert.ok(viewed.every(r => r.created_at), 'audit row without time');
      const denied = a.prepare("SELECT actor, details FROM audit_log WHERE action='permission denied' AND actor=?").all(ADMIN_EMAILS.sales);
      assert.ok(denied.some(r => /crew availability/.test(r.details)), 'sales candidates refusal not logged');
      const payDenied = a.prepare("SELECT actor, details FROM audit_log WHERE action='permission denied' AND actor=?").all(ADMIN_EMAILS.manager);
      assert.ok(payDenied.some(r => /payroll/i.test(r.details)), 'manager payroll-number refusal not logged');
      const payView = a.prepare("SELECT actor FROM audit_log WHERE action='viewed employee pay' AND actor=?").all(OWNER);
      assert.ok(payView.length >= 1, 'owner pay-rate read on time entries not logged');
      const exp = a.prepare("SELECT actor FROM audit_log WHERE action='exported payroll hours' AND actor=?").all(ADMIN_EMAILS.manager);
      assert.ok(exp.length >= 1, 'manager payroll export not logged');
      a.close();
    });
  } catch (e) {
    fail('setup', e); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r.status === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} employee-privacy checks passed`);
    console.log('\nROUTE MATRIX (sensitive categories actually present in each response body):');
    console.log(JSON.stringify(matrix, null, 2));
    if (failed) console.log('Server log tail:\n' + log.slice(-800));
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  }
})();

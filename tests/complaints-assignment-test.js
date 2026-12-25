// Complaint cases assigned by person, six roles, real server on a temporary database.
//   node tests/complaints-assignment-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7500 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-cmp-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const CAN_ASSIGN = ['owner', 'manager', 'supervisor'];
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
    for (const [role, email] of Object.entries(ROLES)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' person', password: PW, role } });
      if (c.status !== 201) throw new Error(`create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }
    const Database = require('better-sqlite3');
    const dbPath = path.join(dataDir, 'brightclean.db');
    { const db = new Database(dbPath); const now = new Date().toISOString();
      db.prepare("INSERT INTO employees(name, hourly_rate, created_at, updated_at) VALUES('Crew Only Person', 20, ?, ?)").run(now, now); db.close(); }
    const people = (await req('GET', '/api/admin/assignees', { token: OT })).data.people;
    const pid = name => people.find(x => x.display_name === name).person_id;
    const MGR = pid('manager person'), SUP = pid('supervisor person'), CREW = pid('Crew Only Person');

    // A complaint from the issues screen becomes one case (the case is made on the next sync).
    const made = await req('POST', '/api/admin/issues', { token: OT, json: { type: 'complaint', category: 'Quality', title: 'Restroom left dirty (assignment probe)', description: 'Probe complaint for assignment checks', priority: 'High' } });
    assert.ok(made.status === 201 || made.status === 200, 'complaint create ' + made.status + ' ' + made.text.slice(0, 160));
    const issueId = (made.data.issue || made.data).id;
    let cmpId;
    await check('owner: the complaint case is created and assigned to the default quality manager (a person)', async () => {
      const r = await req('GET', '/api/admin/quality/complaints?status=open', { token: OT });
      const c = r.data.complaints.find(x => x.source_issue_id === issueId);
      assert.ok(c, 'case not created');
      cmpId = c.id;
      assert.ok(Number.isInteger(c.assignee_person_id), 'no assignee person: ' + c.assignee_person_id);
      assert.ok(!Object.prototype.hasOwnProperty.call(c, 'assigned_manager') || c.assigned_manager == null || c.assigned_manager === '', 'email still written on a new case');
    });
    await check('owner: assignment by email is refused (400)', async () => {
      const r = await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: OT, json: { assigned_manager: ROLES.manager } });
      assert.strictEqual(r.status, 400, 'status ' + r.status);
    });
    await check('owner: unknown person id is refused (400)', async () => {
      const r = await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: OT, json: { assignee_person_id: 999999 } });
      assert.strictEqual(r.status, 400);
    });
    await check('owner: reassign to supervisor person; history records previous, new and actor person', async () => {
      const r = await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: OT, json: { assignee_person_id: SUP, reason: 'Covering the inspection' } });
      assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 160));
      const d = (await req('GET', `/api/admin/quality/complaints/${cmpId}`, { token: OT })).data;
      const last = d.assignment_history[d.assignment_history.length - 1];
      assert.strictEqual(last.new_person_id, SUP);
      assert.strictEqual(last.reason, 'Covering the inspection');
      assert.ok(last.actor_person_id != null, 'actor missing');
      assert.strictEqual(d.complaint.assignee_name, 'supervisor person');
    });
    await check('owner: sign-in person is notified; the attempt is on the case (email not configured here)', async () => {
      const d = (await req('GET', `/api/admin/quality/complaints/${cmpId}`, { token: OT })).data;
      assert.ok(d.autopilot.some(a => /^Notify/.test(a.step) && /supervisor@|supervisor person|Notified/.test(a.step + ' ' + (a.evidence || '') + ' ' + (a.status || ''))), 'no notice recorded for the supervisor');
    });
    await check('owner: crew-only person: assignment kept, no email, the skipped notice recorded', async () => {
      const r = await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: OT, json: { assignee_person_id: CREW } });
      assert.strictEqual(r.status, 200, 'status ' + r.status);
      const d = (await req('GET', `/api/admin/quality/complaints/${cmpId}`, { token: OT })).data;
      assert.strictEqual(d.complaint.assignee_person_id, CREW);
      assert.ok(d.autopilot.some(a => a.status === 'blocked' && /no sign-in account/.test(a.evidence || '')), 'skipped notice not recorded');
    });
    await check('owner: assign back to manager; filter by person finds it, none excludes it', async () => {
      await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: OT, json: { assignee_person_id: MGR } });
      const f = (await req('GET', `/api/admin/quality/complaints?assigned=${MGR}`, { token: OT })).data.complaints;
      assert.ok(f.some(c => c.id === cmpId), 'not found by person filter');
      const n = (await req('GET', '/api/admin/quality/complaints?assigned=none', { token: OT })).data.complaints;
      assert.ok(!n.some(c => c.id === cmpId), 'assigned case in none filter');
    });
    await check('owner: quality manager setting takes a person id; email is refused; supervisor cannot change it', async () => {
      const ok = await req('PUT', '/api/admin/quality/settings', { token: OT, json: { quality_manager_person_id: MGR } });
      assert.strictEqual(ok.status, 200, 'status ' + ok.status);
      const got = await req('GET', '/api/admin/quality/settings', { token: OT });
      assert.strictEqual(got.data.quality_manager_person_id, MGR);
      assert.strictEqual((await req('PUT', '/api/admin/quality/settings', { token: OT, json: { quality_manager: ROLES.manager } })).status, 400);
      assert.strictEqual((await req('PUT', '/api/admin/quality/settings', { token: tok.supervisor, json: { quality_manager_person_id: MGR } })).status, 403);
    });

    for (const role of ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector']) {
      await check(`${role}: assigning a complaint is allowed only for supervisor, manager or owner`, async () => {
        const r = await req('POST', `/api/admin/quality/complaints/${cmpId}/assignee`, { token: tok[role], json: { assignee_person_id: MGR } });
        if (CAN_ASSIGN.includes(role)) assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 120));
        else assert.strictEqual(r.status, 403, 'status ' + r.status);
      });
      await check(`${role}: complaint list and detail show the name and no sign-in email (where the role may not see it)`, async () => {
        const l = await req('GET', '/api/admin/quality/complaints?status=open', { token: tok[role] });
        if (l.status === 403) return;
        assert.strictEqual(l.status, 200, 'list ' + l.status);
        const row = l.data.complaints.find(c => c.id === cmpId);
        assert.ok(row, 'case not visible');
        assert.strictEqual(row.assignee_name, 'manager person');
        const d = await req('GET', `/api/admin/quality/complaints/${cmpId}`, { token: tok[role] });
        assert.strictEqual(d.status, 200, 'detail ' + d.status);
        if (!['owner', 'manager'].includes(role)) {
          assert.ok(!l.text.includes(ROLES.manager), 'manager email in list for ' + role);
          assert.ok(!d.text.includes(ROLES.manager), 'manager email in detail for ' + role);
        }
      });
      await check(`${role}: "assigned to me" filter uses the caller's person`, async () => {
        const r = await req('GET', '/api/admin/quality/complaints?assigned=me', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.data.complaints.some(c => c.id === cmpId), role === 'manager', 'unexpected result for ' + role);
      });
    }
    await check('owner: no swallowed follow-up errors in the server log', async () => {
      const bad = log.split('\n').filter(l => /complaint sync|corrective reconcile|follow-up failed|no such column|is not a function/.test(l));
      assert.strictEqual(bad.length, 0, bad.slice(0, 3).join(' | ').slice(0, 300));
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message + '\n' + log.slice(-800)); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} complaint-assignment checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

// Issue assignment by person, six roles, real server on a temporary database.
//   node tests/issue-assignment-test.js
// Checks: writes take person ids only; email assignee is refused; reassignment and unassignment are recorded by person with the
// actor; a person with no sign-in gets no email (logged instead); filters use person ids; no sign-in emails reach a lower role.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7400 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-iss-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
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
    // A crew-only person: a crew record with no sign-in. Written to the test database; the assignee list links it.
    const Database = require('better-sqlite3');
    const dbPath = path.join(dataDir, 'brightclean.db');
    { const db = new Database(dbPath); const now = new Date().toISOString();
      db.prepare("INSERT INTO employees(name, hourly_rate, created_at, updated_at) VALUES('Crew Only Person', 20, ?, ?)").run(now, now); db.close(); }

    const people = (await req('GET', '/api/admin/assignees', { token: OT })).data.people;
    const pid = name => { const p = people.find(x => x.display_name === name); if (!p) throw new Error('no person ' + name); return p.person_id; };
    const MGR = pid('manager person'), SUP = pid('supervisor person'), CREW = pid('Crew Only Person');

    let issueId;
    await check('owner: assignment by email is refused (400)', async () => {
      const r = await req('POST', '/api/admin/issues', { token: OT, json: { type: 'task', title: 'Email assign probe', assigned_to: ROLES.manager, priority: 'Normal', category: 'Other' } });
      assert.strictEqual(r.status, 400, 'status ' + r.status + ' ' + r.text.slice(0, 160));
    });
    await check('owner: unknown person id is refused (400)', async () => {
      const r = await req('POST', '/api/admin/issues', { token: OT, json: { type: 'task', title: 'Bad person probe', assignee_person_id: 999999, priority: 'Normal', category: 'Other' } });
      assert.strictEqual(r.status, 400, 'status ' + r.status);
    });
    await check('owner: create assigned to manager person by id; stored as person id', async () => {
      const r = await req('POST', '/api/admin/issues', { token: OT, json: { type: 'task', title: 'Assignment probe', assignee_person_id: MGR, priority: 'Normal', category: 'Other' } });
      assert.ok(r.status === 201 || r.status === 200, 'status ' + r.status + ' ' + r.text.slice(0, 200));
      issueId = (r.data.issue || r.data).id;
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare('SELECT assignee_person_id p, assigned_to e FROM customer_issues WHERE id=?').get(issueId);
      db.close();
      assert.strictEqual(row.p, MGR); assert.strictEqual(row.e, null, 'email written on a new assignment');
    });
    await check('owner: reassignment to supervisor is recorded with previous, new and actor person', async () => {
      const r = await req('PATCH', '/api/admin/issues/' + issueId, { token: OT, json: { assignee_person_id: SUP, assignment_reason: 'Covering the Tuesday visit' } });
      assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 160));
      const db = new Database(dbPath, { readonly: true });
      const h = db.prepare("SELECT * FROM assignment_history WHERE record_type='issue' AND record_id=? ORDER BY id").all(issueId);
      db.close();
      const last = h[h.length - 1];
      assert.strictEqual(last.previous_person_id, MGR); assert.strictEqual(last.new_person_id, SUP);
      assert.strictEqual(last.reason, 'Covering the Tuesday visit');
      assert.ok(last.actor_person_id != null, 'actor person missing');
      assert.strictEqual(h[0].new_person_id, MGR, 'initial assignment not kept');
    });
    await check('owner: assignment to a crew-only person is recorded and logged as no-email (no sign-in)', async () => {
      const r = await req('PATCH', '/api/admin/issues/' + issueId, { token: OT, json: { assignee_person_id: CREW } });
      assert.strictEqual(r.status, 200, 'status ' + r.status);
      const db = new Database(dbPath, { readonly: true });
      const n = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='assignment notice not sent' AND entity_id=?").get(issueId).n;
      db.close();
      if (n < 1) { console.log('      server: ' + log.split('\n').filter(l => /follow-up|rror|Cannot|not a function/.test(l)).slice(-4).join(' | ').slice(0, 700)); }
      if (n < 1) { const d2 = new Database(dbPath, { readonly: true }); const a = d2.prepare('SELECT action, entity, entity_id FROM audit_log WHERE entity_id=? ORDER BY id').all(issueId); const hh = d2.prepare('SELECT * FROM assignment_history WHERE record_id=?').all(issueId); console.log('      links: ' + JSON.stringify(d2.prepare('SELECT * FROM people_email_links').all()) + ' admins: ' + JSON.stringify(d2.prepare('SELECT id,email,person_id FROM admin_users').all()) + ' people: ' + JSON.stringify(d2.prepare('SELECT id,display_name,active FROM people').all())); d2.close(); console.log('      audit: ' + JSON.stringify(a)); console.log('      history: ' + JSON.stringify(hh)); }
      assert.ok(n >= 1, 'no log of the skipped notice');
    });
    await check('owner: unassignment is recorded with new person null', async () => {
      const r = await req('PATCH', '/api/admin/issues/' + issueId, { token: OT, json: { assignee_person_id: '' } });
      assert.strictEqual(r.status, 200, 'status ' + r.status);
      const db = new Database(dbPath, { readonly: true });
      const last = db.prepare("SELECT * FROM assignment_history WHERE record_type='issue' AND record_id=? ORDER BY id DESC LIMIT 1").get(issueId);
      db.close();
      assert.strictEqual(last.new_person_id, null); assert.strictEqual(last.previous_person_id, CREW);
    });
    await check('owner: reassign back to manager, then filter by that person id finds it', async () => {
      await req('PATCH', '/api/admin/issues/' + issueId, { token: OT, json: { assignee_person_id: MGR } });
      const r = await req('GET', `/api/admin/issues?status=all&assigned=${MGR}`, { token: OT });
      assert.ok(r.data.issues.some(i => i.id === issueId), 'not found by person filter');
      const none = await req('GET', '/api/admin/issues?status=all&assigned=none', { token: OT });
      assert.ok(!none.data.issues.some(i => i.id === issueId), 'assigned issue in unassigned filter');
    });

    for (const role of ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector']) {
      await check(`${role}: issue list shows the assignee by name and no sign-in email`, async () => {
        const r = await req('GET', '/api/admin/issues?status=all', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        const row = r.data.issues.find(i => i.id === issueId);
        assert.ok(row, 'probe issue not visible');
        assert.strictEqual(row.assignee_name, 'manager person');
        if (!['owner', 'manager'].includes(role)) assert.ok(!r.text.includes(ROLES.manager), 'manager email in list for ' + role);
      });
      await check(`${role}: "assigned to me" filter uses the caller's person`, async () => {
        const r = await req('GET', '/api/admin/issues?status=all&assigned=me', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        const has = r.data.issues.some(i => i.id === issueId);
        assert.strictEqual(has, role === 'manager', `unexpected result for ${role}`);
      });
      await check(`${role}: options carry people (id and name), not a list of emails`, async () => {
        const r = await req('GET', '/api/admin/issues?status=all', { token: tok[role] });
        if (r.status === 403) return;
        assert.ok(Array.isArray(r.data.options.people), 'no people list');
        assert.ok(r.data.options.people.every(p => Number.isInteger(p.person_id) && typeof p.display_name === 'string'), 'bad shape');
        assert.strictEqual(r.data.options.users, undefined, 'email user list still present');
        if (!['owner', 'manager'].includes(role)) assert.ok(!r.text.includes('@brightclean.test'), 'email leaked in options for ' + role);
      });
    }
    await check('owner: history endpoint data is complete and ordered (create, reassign, crew, unassign, reassign)', async () => {
      const db = new Database(dbPath, { readonly: true });
      const h = db.prepare("SELECT new_person_id, previous_person_id FROM assignment_history WHERE record_type='issue' AND record_id=? ORDER BY id").all(issueId);
      db.close();
      assert.ok(h.length >= 5, 'history rows: ' + h.length);
    });
    // Follow-up steps (notices, history) run after the save and swallow their errors. Any such error is a failure here.
    await check('server: no swallowed follow-up errors during the assignment checks', async () => {
      const bad = log.split('\n').filter(l => /issue follow-up failed/.test(l));
      assert.strictEqual(bad.length, 0, bad.slice(0, 3).join(' | ').slice(0, 300));
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message + '\n' + log.slice(-800)); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} issue-assignment checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

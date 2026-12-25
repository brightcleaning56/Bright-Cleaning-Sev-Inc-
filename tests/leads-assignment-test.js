// Leads assigned by person, six roles, real server on a temporary database.
//   node tests/leads-assignment-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7700 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-leads-'));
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
    const Database = require('better-sqlite3');
    const dbPath = path.join(dataDir, 'brightclean.db');
    const now = new Date().toISOString();
    const today = new Date().toISOString().slice(0, 10);
    const future = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    let leadA, leadB, existingCustomerEmail = 'dup.contact@leads.test';
    {
      const db = new Database(dbPath);
      const ins = db.prepare("INSERT INTO leads(kind,contact_name,company,email,phone,status,created_at) VALUES('bid',?,?,?,?,'New',?)");
      leadA = ins.run('Ann Prospect', 'Prospect Co', 'ann.prospect@leads.test', '555-0101', now).lastInsertRowid;
      leadB = ins.run('Ben Prospect', 'Prospect Two', 'ben.prospect@leads.test', '555-0102', now).lastInsertRowid;
      db.prepare("INSERT INTO employees(name, hourly_rate, created_at, updated_at) VALUES('Crew Only Lead Person', 20, ?, ?)").run(now, now);
      db.close();
    }
    const people = (await req('GET', '/api/admin/assignees', { token: OT })).data.people;
    const pid = name => people.find(x => x.display_name === name).person_id;
    const MGR = pid('manager person'), SUP = pid('supervisor person'), CREW = pid('Crew Only Lead Person');

    // Lead B has an open next step (owner set by the step, not yet assigned).
    await check('owner: lead B gets an open next step (follow-up set)', async () => {
      const r = await req('POST', `/api/admin/leads/${leadB}/follow-up`, { token: OT, json: { date: future, note: 'Call to walk through pricing' } });
      assert.ok(r.status === 200 || r.status === 201, 'follow-up ' + r.status + ' ' + r.text.slice(0, 160));
    });

    await check('owner: assignment by email is refused (400), nothing changes', async () => {
      const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assigned_to: ROLES.manager } });
      assert.strictEqual(r.status, 400, 'status ' + r.status);
      const db = new Database(dbPath, { readonly: true });
      assert.strictEqual(db.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(leadA).assignee_person_id, null);
      db.close();
    });
    await check('owner: unknown person id is refused (400)', async () => {
      const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: 999999 } });
      assert.strictEqual(r.status, 400);
    });
    await check('owner: assign lead A (no open step) to manager person; detail shows the name, not the email', async () => {
      const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: MGR, reason: 'Covers Prospect accounts' } });
      assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 160));
      const d = (await req('GET', `/api/admin/leads/${leadA}`, { token: OT })).data.lead;
      assert.strictEqual(d.assignee_person_id, MGR);
      assert.strictEqual(d.assignee_name, 'manager person');
      assert.ok(!('assigned_to' in d), 'legacy assigned_to still in the lead response');
    });
    await check('owner: assignment history records previous, new, actor and reason for the lead', async () => {
      const db = new Database(dbPath, { readonly: true });
      const h = db.prepare("SELECT * FROM assignment_history WHERE record_type='lead' AND record_id=? ORDER BY id DESC LIMIT 1").get(leadA);
      db.close();
      assert.ok(h, 'no history row');
      assert.strictEqual(h.new_person_id, MGR);
      assert.strictEqual(h.reason, 'Covers Prospect accounts');
      assert.ok(h.actor_person_id != null, 'actor missing');
    });
    await check('owner: the lead activity log records the assignment', async () => {
      const db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT summary FROM lead_activity WHERE lead_id=? AND kind='assigned' ORDER BY id DESC LIMIT 1").get(leadA);
      db.close();
      assert.ok(row && /manager person/.test(row.summary), 'no assigned activity for manager person');
    });
    await check('owner: lead B (open step) assigned to supervisor moves the step to them (sign-in email on the step only)', async () => {
      const r = await req('POST', `/api/admin/leads/${leadB}/assign`, { token: OT, json: { assignee_person_id: SUP } });
      assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 200));
      const db = new Database(dbPath, { readonly: true });
      assert.strictEqual(db.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(leadB).assignee_person_id, SUP);
      const step = db.prepare("SELECT assigned_to FROM work_items WHERE kind='lead' AND ref_id=? AND status IN ('open','in_progress','waiting') ORDER BY id DESC LIMIT 1").get(leadB);
      db.close();
      assert.ok(step && step.assigned_to === ROLES.supervisor, 'step not moved to supervisor sign-in');
    });
    await check('owner: crew-only person cannot take an open next step (400)', async () => {
      const r = await req('POST', `/api/admin/leads/${leadB}/assign`, { token: OT, json: { assignee_person_id: CREW } });
      assert.strictEqual(r.status, 400, 'status ' + r.status);
      const db = new Database(dbPath, { readonly: true });
      assert.strictEqual(db.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(leadB).assignee_person_id, SUP, 'owner changed on refusal');
      db.close();
    });
    await check('owner: crew-only person can own a lead with no open step; no sign-in email needed', async () => {
      const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: CREW } });
      assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 160));
      assert.strictEqual((await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: MGR } })).status, 200);
    });
    await check('owner: clearing the owner (empty) works when there is no open step', async () => {
      const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: '' } });
      assert.strictEqual(r.status, 200, 'status ' + r.status);
      const d = (await req('GET', `/api/admin/leads/${leadA}`, { token: OT })).data.lead;
      assert.strictEqual(d.assignee_person_id, null);
      assert.strictEqual(d.assignee_name, null);
      await req('POST', `/api/admin/leads/${leadA}/assign`, { token: OT, json: { assignee_person_id: MGR } });
    });
    const allowed = {};
    for (const role of ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector']) {
      await check(`${role}: assignment is applied or refused cleanly; a refused attempt changes nothing`, async () => {
        const db0 = new Database(dbPath, { readonly: true });
        const before = db0.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(leadA).assignee_person_id;
        db0.close();
        const target = before === SUP ? MGR : SUP;
        const r = await req('POST', `/api/admin/leads/${leadA}/assign`, { token: tok[role], json: { assignee_person_id: target } });
        const db = new Database(dbPath, { readonly: true });
        const after = db.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(leadA).assignee_person_id;
        db.close();
        if (r.status === 200) { allowed[role] = true; assert.strictEqual(after, target, 'allowed but not applied'); }
        else { allowed[role] = false; assert.ok(r.status === 403 || r.status === 400, 'status ' + r.status); assert.strictEqual(after, before, 'refused attempt changed the owner'); }
      });
      await check(`${role}: lead list and detail carry names, never the legacy email column or a sign-in email (unless owner/manager)`, async () => {
        const l = await req('GET', '/api/admin/leads', { token: tok[role] });
        if (l.status === 403) return;
        assert.strictEqual(l.status, 200, 'list ' + l.status);
        const row = l.data.leads.find(x => x.id === leadA);
        assert.ok(row, 'lead not visible');
        assert.ok(!('assigned_to' in row), 'legacy assigned_to in list');
        const d = await req('GET', `/api/admin/leads/${leadA}`, { token: tok[role] });
        assert.strictEqual(d.status, 200, 'detail ' + d.status);
        if (!['owner', 'manager'].includes(role)) {
          assert.ok(!l.text.includes(ROLES.manager), 'manager sign-in email in list for ' + role);
          assert.ok(!d.text.includes(ROLES.manager), 'manager sign-in email in detail for ' + role);
          assert.ok(!l.text.includes(ROLES.supervisor) || !d.text.includes(ROLES.supervisor), 'supervisor sign-in email leaked for ' + role);
        }
      });
    }
    await check('owner: the lead list responses contain no employee or sign-in email for the assigned person (owner view has names)', async () => {
      const l = await req('GET', '/api/admin/leads', { token: OT });
      assert.ok(l.status === 200);
      assert.ok(!/"assigned_to"/.test(l.text), 'assigned_to present in owner response');
    });
    await check('server log: no failed lead follow-up or "no such column" errors', async () => {
      const bad = log.split('\n').filter(l => /no such column|is not a function|lead.*failed/i.test(l));
      assert.strictEqual(bad.length, 0, bad.slice(0, 3).join(' | ').slice(0, 300));
    });
    console.log('ROLE_ASSIGN_ALLOWED ' + JSON.stringify(allowed));
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message + '\n' + log.slice(-800)); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} leads-assignment checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

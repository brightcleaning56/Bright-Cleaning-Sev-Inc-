// Runtime checks (real server, temporary database, real HTTP) for three 2026-12-21 audit items that were
// fixed in code but had no runtime evidence:
//   D-03  project contract link: only the owner may change which contract a project uses (manager and staff get 403)
//   D-04  complaint customer acceptance: only the owner may record "accepted" (manager and staff get 403)
// Owner and manager may still record a rejection (accepted:false); owner acceptance still works.
//   node tests/audit-items-runtime-test.js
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
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-audit-items-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push({ status: 'PASS' }); console.log(`PASS  ${name}  (${ev})`); };
const fail = (name, e) => { results.push({ status: 'FAIL' }); console.log(`FAIL  ${name}  -> ${e.message}`); };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : null };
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
    const users = { manager: 'mgr2@brightclean.test', staff: 'staff2@brightclean.test' };
    for (const [role, email] of Object.entries(users)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role, password: PW, role } });
      assert.strictEqual(c.status, 201, `create ${role}: ${c.status}`);
    }
    const tok = { owner: OT, manager: await signIn(users.manager, PW), staff: await signIn(users.staff, PW) };

    // Fixtures written straight into the temporary database (the server keeps running; WAL allows the second connection).
    const w = new Database(path.join(dataDir, 'brightclean.db'));
    const t = new Date().toISOString();
    const cid = w.prepare(`INSERT INTO quality_complaints(source_type,source_key,reported_at,category,severity,description,status,created_at,updated_at) VALUES('manual',?,?, 'Cleaning quality','Medium','audit fixture','CORRECTIVE_ACTION',?,?)`).run('audit-fixture-' + crypto.randomBytes(4).toString('hex'), t, t, t).lastInsertRowid;
    const pid = w.prepare(`INSERT INTO projects(name, created_at) VALUES('Audit fixture project', ?)`).run(t).lastInsertRowid;
    w.close();

    // D-04: customer acceptance
    for (const role of ['manager', 'staff']) {
      try {
        const r = await req('POST', `/api/admin/quality/complaints/${cid}/customer-contact`, { token: tok[role], json: { channel: 'phone', message: 'Customer said it is fine', accepted: true } });
        assert.strictEqual(r.status, 403, `${role} accepted should be 403, got ${r.status}`);
        pass(`D-04 complaint: ${role} cannot record customer acceptance`, '403');
      } catch (e) { fail(`D-04 complaint: ${role} cannot record customer acceptance`, e); exitCode = 1; }
    }
    try {
      const rc = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const row = rc.prepare('SELECT customer_accepted FROM quality_complaints WHERE id=?').get(cid); rc.close();
      assert.ok(row.customer_accepted !== 1, 'acceptance was written by a refused role: ' + row.customer_accepted);
      pass('D-04 complaint: refused acceptance wrote nothing', `customer_accepted=${row.customer_accepted}`);
    } catch (e) { fail('D-04 complaint: refused acceptance wrote nothing', e); exitCode = 1; }
    try {
      const r = await req('POST', `/api/admin/quality/complaints/${cid}/customer-contact`, { token: tok.manager, json: { channel: 'phone', message: 'Customer rejected the fix', accepted: false } });
      assert.strictEqual(r.status, 201, 'manager rejection should be 201, got ' + r.status);
      pass('D-04 complaint: manager can still record a rejection', '201');
    } catch (e) { fail('D-04 complaint: manager can still record a rejection', e); exitCode = 1; }
    try {
      const r = await req('POST', `/api/admin/quality/complaints/${cid}/customer-contact`, { token: OT, json: { channel: 'phone', message: 'Customer confirmed the fix', accepted: true } });
      assert.strictEqual(r.status, 201, 'owner acceptance should be 201, got ' + r.status);
      const rc = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const row = rc.prepare('SELECT customer_accepted FROM quality_complaints WHERE id=?').get(cid); rc.close();
      assert.strictEqual(row.customer_accepted, 1, 'owner acceptance not stored');
      pass('D-04 complaint: owner acceptance is recorded', 'customer_accepted=1');
    } catch (e) { fail('D-04 complaint: owner acceptance is recorded', e); exitCode = 1; }

    // D-03: project contract link
    for (const role of ['manager', 'staff']) {
      try {
        const r = await req('PATCH', `/api/admin/pm/projects/${pid}`, { token: tok[role], json: { contract_id: 999 } });
        assert.strictEqual(r.status, 403, `${role} contract link should be 403, got ${r.status} ${JSON.stringify(r.data)}`);
        pass(`D-03 project: ${role} cannot change the linked contract`, '403');
      } catch (e) { fail(`D-03 project: ${role} cannot change the linked contract`, e); exitCode = 1; }
    }
    try {
      const r = await req('PATCH', `/api/admin/pm/projects/${pid}`, { token: OT, json: { contract_id: 999 } });
      // The owner passes the role check; the contract (999) does not exist, so the request is refused for that reason, not for role.
      assert.strictEqual(r.status, 400, `owner contract link should reach validation (400), got ${r.status} ${JSON.stringify(r.data)}`);
      assert.ok(/not found/.test(r.data.error || ''), 'owner refusal should be the contract check: ' + JSON.stringify(r.data));
      pass('D-03 project: owner reaches the contract check (role allowed)', '400 "contract was not found"');
    } catch (e) { fail('D-03 project: owner reaches the contract check', e); exitCode = 1; }
    // D-01: a proposal approval with no valid signer must not change the chosen option or the total (nothing is written before the refusal).
    try {
      const w2 = new Database(path.join(dataDir, 'brightclean.db'));
      const tt = new Date().toISOString(), token = 'audit-prop-' + crypto.randomBytes(6).toString('hex');
      const eid = w2.prepare(`INSERT INTO estimates(customer_name,scope,proposal_total,public_token,status,created_at,updated_at) VALUES('Audit Customer','Audit scope',500,?,'Sent',?,?)`).run(token, tt, tt).lastInsertRowid;
      const o1 = w2.prepare('INSERT INTO estimate_options(estimate_id,position,label,created_at,updated_at) VALUES(?,0,?,?,?)').run(eid, 'Option A', tt, tt).lastInsertRowid;
      const o2 = w2.prepare('INSERT INTO estimate_options(estimate_id,position,label,created_at,updated_at) VALUES(?,1,?,?,?)').run(eid, 'Option B', tt, tt).lastInsertRowid;
      w2.close();
      const bad = await req('POST', '/api/proposal/' + token + '/respond', { json: { decision: 'approve', option_id: o2, signer_name: '', agree: false } });
      assert.strictEqual(bad.status, 400, 'approval with no signer should be 400, got ' + bad.status);
      const r3 = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const after = r3.prepare('SELECT selected_option_id, proposal_total, status FROM estimates WHERE id=?').get(eid); r3.close();
      assert.strictEqual(after.selected_option_id, null, 'option written by a refused approval: ' + after.selected_option_id);
      assert.strictEqual(after.proposal_total, 500, 'total written by a refused approval: ' + after.proposal_total);
      assert.strictEqual(after.status, 'Sent', 'status changed by a refused approval: ' + after.status);
      pass('D-01 proposal: approval without a signer is refused and writes nothing', '400; option null; total 500; status Sent');
    } catch (e) { fail('D-01 proposal: approval without a signer writes nothing', e); exitCode = 1; }
  } catch (e) {
    fail('setup', e); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r.status === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} audit-item runtime checks passed`);
    if (failed) console.log('Server log tail:\n' + log.slice(-800));
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  }
})();

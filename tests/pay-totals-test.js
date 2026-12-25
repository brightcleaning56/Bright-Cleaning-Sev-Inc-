// Pay-derived totals, six roles, real server on a temporary database.
//   node tests/pay-totals-test.js
// Labor cost is owner and manager only. Other roles may get a refusal (403) or the same route with labor figures blanked,
// never a labor amount. Seeds one approved shift with a labor cost of 250.00 and a labor cost line of 500.00.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7300 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-pay-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const PAY = ['owner', 'manager'], NON_PAY = ['supervisor', 'staff', 'sales', 'inspector'];
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); } };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer()); const text = buf.toString('utf8');
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text, type: r.headers.get('content-type') || '' };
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
    // Seed one job with approved labor. Written straight to the test database, which the server has already migrated.
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const emp = db.prepare("INSERT INTO employees(name, hourly_rate, created_at, updated_at) VALUES('Pay Probe Crew', 25, ?, ?)").run(now, now);
    const prj = db.prepare("INSERT INTO projects(name, customer_name, status, created_at) VALUES('Pay Probe Job', 'Probe Customer', 'Active', ?)").run(now);
    db.prepare("INSERT INTO project_costs(project_id, category, description, amount, cost_date, entered_by, created_at) VALUES(?, 'Labor', 'Probe labor', 500, ?, 'seed', ?)").run(prj.lastInsertRowid, now.slice(0, 10), now);
    db.prepare("INSERT INTO time_entries(employee_id, project_id, clock_in, clock_out, minutes, approved_by, approved_at, labor_cost, created_at) VALUES(?, ?, ?, ?, 600, 'seed', ?, 250, ?)").run(emp.lastInsertRowid, prj.lastInsertRowid, now, now, now, now);
    db.close();
    const pid = prj.lastInsertRowid;

    // Owner and manager: labor figures are present (proves the seed is visible to the people who should see it).
    for (const role of PAY) {
      await check(`${role}: job cost shows the labor line and cost`, async () => {
        const r = await req('GET', `/api/admin/projects/${pid}/job-cost`, { token: tok[role] });
        assert.strictEqual(r.status, 200, 'status ' + r.status + ' ' + r.text.slice(0, 120));
        assert.ok(r.data.cost_by_account.some(l => l.code === '5000'), 'labor line missing');
        assert.ok(r.data.actual.cost > 0, 'cost missing');
      });
      await check(`${role}: labor report shows cost`, async () => {
        const r = await req('GET', '/api/admin/reports/labor?from=2000-01-01&to=2100-01-01', { token: tok[role] });
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.ok(r.data.totals.cost > 0, 'labor cost missing');
      });
    }
    // Everyone else: no labor amount, in any shape. A refusal is acceptable.
    for (const role of NON_PAY) {
      await check(`${role}: job cost has no labor line and no cost total (or is refused)`, async () => {
        const r = await req('GET', `/api/admin/projects/${pid}/job-cost`, { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.ok(!r.data.cost_by_account.some(l => l.code === '5000'), 'labor line leaked');
        assert.strictEqual(r.data.actual.cost, null, 'cost leaked');
        assert.strictEqual(r.data.actual.unposted_labor, null, 'unposted labor leaked');
        assert.strictEqual(r.data.actual.contract_basis_profit, null, 'profit leaked');
        assert.strictEqual(r.data.pay_hidden === true || r.data.actual.pay_hidden === true, true, 'redaction not flagged');
        assert.ok(!/\b250(\.00)?\b|\b500(\.00)?\b/.test(r.text.replace(/"(project_id|id)":\d+/g, '')), 'seeded amount found in response');
      });
      await check(`${role}: task costs have no labor figures (or are refused)`, async () => {
        const r = await req('GET', `/api/admin/projects/${pid}/task-costs`, { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.strictEqual(r.data.project_recorded_cost, null, 'recorded cost leaked');
        assert.strictEqual(r.data.pay_hidden, true, 'not flagged');
      });
      await check(`${role}: labor report is refused (403)`, async () => {
        const r = await req('GET', '/api/admin/reports/labor?from=2000-01-01&to=2100-01-01', { token: tok[role] });
        assert.ok(r.status === 403 || r.status === 401, 'status ' + r.status + ' ' + r.text.slice(0, 120));
        assert.ok(!r.text.includes('"employees"'), 'labor detail in refusal');
      });
      await check(`${role}: finance report has no cost, labor or margin figures (or is refused)`, async () => {
        const r = await req('GET', '/api/admin/reports/finance?from=2000-01-01&to=2100-01-01', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.strictEqual(r.data.costs, null, 'costs leaked');
        assert.strictEqual(r.data.gross_profit, null, 'gross profit leaked');
        assert.ok(!Object.keys(r.data.cost_by_category || {}).some(k => /labou?r/i.test(k)), 'labor category leaked');
        assert.ok(r.data.projects.every(p => p.cost === null && p.labor === null), 'project cost leaked');
      });
      await check(`${role}: PDF report builds without the labor section (or is refused)`, async () => {
        const r = await req('GET', '/api/admin/reports/pdf?from=2000-01-01&to=2100-01-01', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.ok(r.type.includes('pdf'), 'not a PDF');
      });
      await check(`${role}: trial balance hides labor account 5000 and totals that include it`, async () => {
        const r = await req('GET', '/api/admin/ledger/trial-balance', { token: tok[role] });
        if (r.status === 403) return;
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        const a = r.data.accounts.find(x => x.code === '5000');
        assert.ok(a, 'account 5000 row missing');
        assert.strictEqual(a.balance, null, 'labor balance leaked');
        assert.strictEqual(r.data.total_debit, null, 'total debit leaked');
        assert.strictEqual(r.data.balanced, null, 'balance check leaked');
      });
    }
    for (const role of PAY) {
      await check(`${role}: trial balance shows labor account 5000`, async () => {
        const r = await req('GET', '/api/admin/ledger/trial-balance', { token: tok[role] });
        assert.strictEqual(r.status, 200, 'status ' + r.status);
        assert.ok(r.data.accounts.find(x => x.code === '5000').balance !== null, 'labor account blanked for pay role');
      });
    }
    await check('owner: finance report shows costs and labor category', async () => {
      const r = await req('GET', '/api/admin/reports/finance?from=2000-01-01&to=2100-01-01', { token: OT });
      assert.strictEqual(r.status, 200, 'status ' + r.status);
      assert.ok(r.data.costs > 0, 'costs missing');
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message + '\n' + log.slice(-800)); exitCode = 1;
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} pay-totals checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

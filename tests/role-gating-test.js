// Role gating on sensitive routes: owner, manager and sales accounts on an isolated temporary database.
// Checks that each route refuses the wrong role (403) and accepts the right one (not 403).
// Starts its own server on port 3997 with no mail settings. Always stops it. Not part of the npm test chain.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.join(__dirname, '..');
const bcrypt = require(path.join(ROOT, 'node_modules', 'bcryptjs'));
const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const PORT = 3997, BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'owner@example.test', OWNER_PW = 'Owner-test-password-123';
const MANAGER = 'manager.roles@example.test', SALES = 'sales.roles@example.test', STAFF_PW = 'Staff-test-password-123';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-gating-'));
const results = [];
let child = null;
function stop() { if (child && !child.killed) { try { child.kill(); } catch {} } }
process.on('exit', stop);
process.on('SIGINT', () => { stop(); process.exit(1); });
const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name + (ev ? '  (' + ev + ')' : '')); }
  catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + '  -> ' + e.message); }
}

(async () => {
  const env = {
    ...process.env, NODE_ENV: 'development', PORT: String(PORT), DATA_DIR: path.join(dir, 'data'), UPLOAD_DIR: path.join(dir, 'uploads'),
    JWT_SECRET: 'role-gating-test-secret-0123456789abcdef', ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: bcrypt.hashSync(OWNER_PW, 4),
    PUBLIC_BASE_URL: BASE, DISABLE_SCHEDULER: '1'
  };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete env[k];
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 500)); }

  const req = async (method, url, token, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const tvOf = email => { const d = new Database(path.join(env.DATA_DIR, 'brightclean.db'), { readonly: true }); try { const r = d.prepare('SELECT token_ver FROM admin_users WHERE lower(email)=?').get(email.toLowerCase()); if (r) return r.token_ver || 0; const s = d.prepare("SELECT value FROM settings WHERE key='owner_token_ver'").get(); return s ? Number(s.value) || 0 : 0; } finally { d.close(); } };
  const mint = email => jwt.sign({ role: 'admin', email, tv: tvOf(email), mfa: true }, env.JWT_SECRET, { expiresIn: '1h' });
  const owner = mint(OWNER);
  for (const [email, role] of [[MANAGER, 'manager'], [SALES, 'sales']]) {
    const r = await req('POST', '/api/admin/users', owner, { email, name: role + ' roles test', password: STAFF_PW, role });
    assert(r.status === 201, 'create ' + role + ' ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 160));
  }
  const manager = mint(MANAGER), sales = mint(SALES);
  // A real hand-approved contract, so the countersign probe reaches the role check (a missing id returns 404 first).
  const est = await req('POST', '/api/admin/estimates', owner, {
    customer_name: 'Dana Builder', company: 'Riverside Builders', email: 'dana.roles@example.test', project_name: 'Role check job',
    site_address: '400 Demo Ave, Testville', scope: 'Final clean, one phase', area_sqft: 12000, production_rate: 2000,
    labor_hours: 6, labor_rate: 24, supplies_cost: 100, equipment_cost: 50, overhead_pct: 10, margin_pct: 35, proposal_total: 900,
    line_items: [{ description: 'Final clean', amount: 900 }], expires_on: '2027-06-30'
  });
  assert(est.status === 201, 'estimate ' + est.status);
  const estId = (est.body.estimate || est.body).id;
  assert((await req('POST', `/api/admin/estimates/${estId}/record-approval`, owner, { note: 'Signed paper copy received', signer_name: 'Dana Builder' })).status === 200, 'record-approval');
  const cc = await req('POST', `/api/admin/estimates/${estId}/create-contract`, owner, {});
  assert(cc.status === 200 || cc.status === 201, 'create-contract ' + cc.status);
  const contractId = (cc.body.contract && cc.body.contract.id) || cc.body.contract_id || cc.body.id;
  assert(contractId, 'contract id from ' + JSON.stringify(cc.body).slice(0, 160));

  // Each case: [name, method, url, body, owner expectation, manager expectation, sales expectation]. 'ok' = not 403; 403 = refused.
  const cases = [
    ['labor cost report', 'GET', '/api/admin/reports/labor', null, 'ok', 'ok', 403],
    ['proposal approval recorded by hand', 'POST', '/api/admin/estimates/999/record-approval', { note: 'Signed paper copy received' }, 'ok', 'ok', 403],
    ['countersign a contract (hand-approved, so refused for the missing signature, not for role)', 'POST', `/api/admin/contracts2/${contractId}/countersign`, { name: 'Test Owner' }, 'ok', 'ok', 403],
    ['record invoice sent outside email', 'POST', '/api/admin/invoices/999/record-sent', { note: 'Mailed paper copy' }, 'ok', 'ok', 403],
    ['create a staff user (owner only)', 'POST', '/api/admin/users', { email: 'x.roles@example.test', name: 'X', password: STAFF_PW, role: 'sales' }, 'ok', 403, 403]
  ];
  for (const [name, method, url, body, eo, em, es] of cases) {
    await check(`role gating: ${name}`, async () => {
      const ro = await req(method, url, owner, body), rm = await req(method, url, manager, body), rs = await req(method, url, sales, body);
      const want = (x) => x === 'ok' ? (s) => s !== 403 : (s) => s === 403;
      const got = { owner: ro.status, manager: rm.status, sales: rs.status };
      assert(want(eo)(ro.status), `owner ${ro.status}`);
      assert(want(em)(rm.status), `manager ${rm.status} (expected ${em === 'ok' ? 'allowed' : 'refused'})`);
      assert(want(es)(rs.status), `sales ${rs.status} (expected ${es === 'ok' ? 'allowed' : 'refused'})`);
      return JSON.stringify(got);
    });
  }

  stop();
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); stop(); process.exit(1); });

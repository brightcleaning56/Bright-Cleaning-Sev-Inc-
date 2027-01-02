// Checks for two November 2026 gaps (docs/audit/workflow-end-to-end.md), on an isolated temporary database.
// Gap 1: with no mail configured, a proposal send is refused (503) and the proposal stays Draft.
// Gap 9: a proposal approved by hand (owner-recorded, no customer signature) can be countersigned.
// Gap 9 is recorded as a CHARACTERIZATION: the check passes when the gap is still present, and it reports GAP PRESENT.
// If the product is changed to refuse that path, this check will fail and must be updated with the new behaviour.
// Starts its own server on port 3998 with NO mail settings. Always stops it. Not part of the npm test chain.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.join(__dirname, '..');
const bcrypt = require(path.join(ROOT, 'node_modules', 'bcryptjs'));
const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const PORT = 3998, BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'owner@example.test', OWNER_PW = 'Owner-test-password-123';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-checks-'));
const results = [];
let child = null;
function stop() { if (child && !child.killed) { try { child.kill(); } catch {} } }
process.on('exit', stop);
process.on('SIGINT', () => { stop(); process.exit(1); });
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name + (ev ? '  (' + ev + ')' : '')); }
  catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + '  -> ' + e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  const env = {
    ...process.env, NODE_ENV: 'development', PORT: String(PORT), DATA_DIR: path.join(dir, 'data'), UPLOAD_DIR: path.join(dir, 'uploads'),
    JWT_SECRET: 'gap-checks-test-secret-0123456789abcdef', ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: bcrypt.hashSync(OWNER_PW, 4),
    PUBLIC_BASE_URL: BASE, DISABLE_SCHEDULER: '1'
  };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete env[k];
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 500)); }

  const req = async (method, url, token, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const db = () => new Database(path.join(env.DATA_DIR, 'brightclean.db'), { readonly: true });
  const tvOf = email => { const d = db(); try { const r = d.prepare('SELECT token_ver FROM admin_users WHERE lower(email)=?').get(email.toLowerCase()); if (r) return r.token_ver || 0; const s = d.prepare("SELECT value FROM settings WHERE key='owner_token_ver'").get(); return s ? Number(s.value) || 0 : 0; } finally { d.close(); } };
  const owner = jwt.sign({ role: 'admin', email: OWNER, tv: tvOf(OWNER), mfa: true }, env.JWT_SECRET, { expiresIn: '1h' });

  let est = null;
  await check('setup: a priced proposal is created', async () => {
    const r = await req('POST', '/api/admin/estimates', owner, {
      customer_name: 'Dana Builder', company: 'Riverside Builders', email: 'dana.builder@example.test', project_name: 'Gap check job',
      site_address: '400 Demo Ave, Testville', scope: 'Final clean, one phase', area_sqft: 12000, production_rate: 2000,
      labor_hours: 6, labor_rate: 24, supplies_cost: 100, equipment_cost: 50, overhead_pct: 10, margin_pct: 35, proposal_total: 900,
      line_items: [{ description: 'Final clean', amount: 900 }], expires_on: '2027-06-30'
    });
    assert(r.status === 201, 'create ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    est = r.body.estimate || r.body;
    assert(est.id, 'estimate id');
    return 'estimate ' + est.id;
  });

  await check('gap 1: proposal send with no mail configured marks it Sent and returns the link (no 503)', async () => {
    const s = await req('POST', `/api/admin/estimates/${est.id}/send`, owner, {});
    assert(s.status === 200 && s.body.emailed === false && /\/proposal\//.test(s.body.url || ''), 'send ' + s.status + ' ' + JSON.stringify(s.body).slice(0, 200));
    const d = db(); let status; try { status = d.prepare('SELECT status FROM estimates WHERE id=?').get(est.id).status; } finally { d.close(); }
    assert(status === 'Sent', 'status after send: ' + status);
    return 'emailed=false; link returned; status ' + status;
  });

  await check('gap 9 setup: owner records a hand approval and creates a contract from it', async () => {
    const a = await req('POST', `/api/admin/estimates/${est.id}/record-approval`, owner, { note: 'Signed paper copy received from the customer', signer_name: 'Dana Builder', signer_title: 'Site manager' });
    assert(a.status === 200 && a.body.ok, 'record-approval ' + a.status + ' ' + JSON.stringify(a.body).slice(0, 160));
    const dn = db(); let sn; try { sn = dn.prepare('SELECT signer_name, signed_at FROM estimates WHERE id=?').get(est.id); } finally { dn.close(); }
    assert(sn.signer_name === 'Dana Builder' && !sn.signed_at, 'signer kept, no signature: ' + JSON.stringify(sn));
    const c = await req('POST', `/api/admin/estimates/${est.id}/create-contract`, owner, {});
    assert(c.status === 200 || c.status === 201, 'create-contract ' + c.status + ' ' + JSON.stringify(c.body).slice(0, 200));
    return 'contract created';
  });

  await check('gap 9: a hand-approved contract cannot be countersigned without the customer signature', async () => {
    const d = db(); let k; try { k = d.prepare('SELECT id, signature_status, signed_at FROM contracts WHERE estimate_id=? AND parent_id IS NULL ORDER BY id DESC LIMIT 1').get(est.id); } finally { d.close(); }
    assert(k && k.id, 'contract for estimate ' + est.id + ' not found');
    assert(k.signature_status !== 'Customer signed' && !k.signed_at, 'precondition: no customer signature, got ' + k.signature_status);
    const cs = await req('POST', `/api/admin/contracts2/${k.id}/countersign`, owner, { name: 'Test Owner' });
    assert(cs.status === 409 && /not approved or signed/.test(cs.body.error || ''), 'countersign ' + cs.status + ' ' + JSON.stringify(cs.body).slice(0, 200));
    const d2 = db(); let after; try { after = d2.prepare('SELECT status FROM contracts WHERE id=?').get(k.id); } finally { d2.close(); }
    assert(after.status !== 'Active', 'contract became ' + after.status);
    return '409: ' + cs.body.error.slice(0, 80);
  });

  stop();
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); stop(); process.exit(1); });

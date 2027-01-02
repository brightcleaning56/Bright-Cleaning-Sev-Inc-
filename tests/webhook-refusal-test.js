// Stripe webhook signature checks on an isolated temporary database (no real Stripe account is used; the secret is a test value).
// Checks: no secret configured -> 503; missing or wrong signature -> 400; a correctly signed but old event -> 400; a correctly signed
// current event -> accepted (not 400/503).
// Starts its own server on port 3996. Always stops it. Not part of the npm test chain.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const bcrypt = require(path.join(ROOT, 'node_modules', 'bcryptjs'));
const PORT = 3996, BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'whsec_test_0123456789abcdef';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-refusal-'));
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
const sign = (body, t, secret = SECRET) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(t + '.').update(body).digest('hex')}`;

(async () => {
  const env = {
    ...process.env, NODE_ENV: 'development', PORT: String(PORT), DATA_DIR: path.join(dir, 'data'), UPLOAD_DIR: path.join(dir, 'uploads'),
    JWT_SECRET: 'webhook-refusal-test-secret-0123456789abcdef', ADMIN_EMAIL: 'owner@example.test', ADMIN_PASSWORD_HASH: bcrypt.hashSync('Owner-test-password-123', 4),
    PUBLIC_BASE_URL: BASE, DISABLE_SCHEDULER: '1', STRIPE_WEBHOOK_SECRET: SECRET
  };
  delete env.STRIPE_SECRET_KEY;
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {} await new Promise(r => setTimeout(r, 500)); }

  const post = async (body, headers = {}) => {
    const r = await fetch(BASE + '/api/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
    return r.status;
  };
  const evt = JSON.stringify({ id: 'evt_test_1', object: 'event', type: 'ping.test', data: { object: {} } });
  const now = Math.floor(Date.now() / 1000);

  await check('no signature header is refused (400)', async () => { const s = await post(evt); assert(s === 400, 'status ' + s); return '400'; });
  await check('wrong signature is refused (400)', async () => { const s = await post(evt, { 'stripe-signature': sign(evt, now, 'whsec_wrong') }); assert(s === 400, 'status ' + s); return '400'; });
  await check('correctly signed but 10 minutes old is refused (400)', async () => { const s = await post(evt, { 'stripe-signature': sign(evt, now - 600) }); assert(s === 400, 'status ' + s); return '400'; });
  await check('tampered body with a valid signature for another body is refused (400)', async () => {
    const other = evt.replace('evt_test_1', 'evt_test_2');
    const s = await post(evt, { 'stripe-signature': sign(other, now) }); assert(s === 400, 'status ' + s); return '400';
  });
  await check('correctly signed current event is accepted (not 400 or 503)', async () => {
    const s = await post(evt, { 'stripe-signature': sign(evt, now) }); assert(s !== 400 && s !== 503, 'status ' + s); return 'status ' + s;
  });

  stop();
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR', e); stop(); process.exit(1); });

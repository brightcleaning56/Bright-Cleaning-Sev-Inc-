// Security test for call outcomes over the API. The popup only offers the valid outcomes, so this test sends
// invalid values directly: every one must be refused with 400, leave the stored outcome unchanged, and write no audit row.
// Runs the real server on a temporary database. Run: node tests/call-outcome-api-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); } }

const INVALID = [
  ['empty string', ''], ['unknown word', 'Bogus'], ['lower-case valid name', 'connected'], ['trailing space', 'Connected '],
  ['markup', '<script>alert(1)</script>'], ['SQL-style', "Connected'; DROP TABLE calls;--"], ['number', 12345],
  ['null', null], ['array', ['Connected']], ['object', { outcome: 'Connected' }], ['prototype name __proto__', '__proto__'],
  ['prototype name constructor', 'constructor'], ['prototype name toString', 'toString'], ['very long text', 'A'.repeat(10000)],
];

(async () => {
  const PORT = 4700 + Math.floor(Math.random() * 50), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-callout-'));
  const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_FORWARD_TO: '+15155550199', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32) };
  delete env.SMTP_HOST; delete env.POSTMARK_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => {
    const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-BC-CSRF': '1', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j !== undefined ? JSON.stringify(j) : undefined });
    let data = {}; try { data = await r.json(); } catch { }
    return { status: r.status, data };
  };
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbRead = () => new Database(dbFile, { readonly: true });
  let fails = 0;
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, PW);
    const made = await api('POST', '/api/admin/calls', { contact_name: 'Outcome Test', phone: '5155550170', direction: 'Outbound', outcome: 'No Answer', purpose: 'Other' }, T);
    assert(made.status === 200 || made.status === 201, 'create call: ' + made.status + ' ' + JSON.stringify(made.data).slice(0, 160));
    const callId = made.data.id || (made.data.call && made.data.call.id);
    assert(callId, 'call id missing: ' + JSON.stringify(made.data).slice(0, 160));
    const stored = () => { const db = dbRead(); const r = db.prepare('SELECT outcome FROM calls WHERE id=?').get(callId); db.close(); return r && r.outcome; };
    const auditCount = () => { const db = dbRead(); const n = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE entity='call' AND entity_id=? AND action='updated'").get(callId).n; db.close(); return n; };
    const before = stored();
    assert(before === 'No Answer', 'starting outcome ' + before);

    for (const [label, value] of INVALID) {
      await check('Invalid outcome refused: ' + label, async () => {
        const audits = auditCount();
        const r = await api('PATCH', '/api/admin/calls/' + callId, { outcome: value }, T);
        assert(r.status === 400, 'expected 400, got ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
        assert(stored() === before, 'stored outcome changed to ' + JSON.stringify(stored()));
        assert(auditCount() === audits, 'an audit row was written for a refused outcome');
        assert(!(r.data && r.data.call), 'refused request returned a call');
        return '400; stored outcome still "' + before + '"';
      });
    }

    await check('Valid outcome accepted, stored, and audited (control case)', async () => {
      const audits = auditCount();
      const r = await api('PATCH', '/api/admin/calls/' + callId, { outcome: 'Left Voicemail' }, T);
      assert(r.status === 200, 'valid outcome: ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
      assert(stored() === 'Left Voicemail', 'stored ' + stored());
      assert(auditCount() === audits + 1, 'audit row not written for an accepted change');
      return '200; stored "Left Voicemail"; one audit row';
    });
    await check('Legacy outcome name is mapped to the current name, not stored raw', async () => {
      const r = await api('PATCH', '/api/admin/calls/' + callId, { outcome: 'Answered' }, T);
      assert(r.status === 200, 'legacy name: ' + r.status);
      assert(stored() === 'Connected', 'stored raw legacy name: ' + stored());
      return '200; stored "Connected"';
    });
  } catch (e) {
    fails++; console.log('FAIL  setup -> ' + e.message); console.log(log.slice(-800));
  } finally {
    child.kill();
    await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const failed = results.filter(r => r.status === 'FAIL').length + fails;
  console.log(`\n${results.length - failed}/${results.length} call-outcome API checks passed`);
  process.exit(failed ? 1 : 0);
})();

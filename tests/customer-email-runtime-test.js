// Runtime test (real server, temporary database, real SMTP mock) for sending email to a customer from the admin.
// Covers: send fails (mail server down) -> the admin is told, nothing is logged as sent; retry after the mail server
// is back -> one message is delivered and one "emailed" activity row is written.
//   node tests/customer-email-runtime-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const net = require('net');
const Database = require('better-sqlite3');
const { SMTPServer } = require('smtp-server');

const ROOT = path.join(__dirname, '..');
const PORT = 7150 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-cust-email-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push('PASS'); console.log(`PASS  ${name}  (${ev})`); };
const fail = (name, e) => { results.push('FAIL'); console.log(`FAIL  ${name}  -> ${e.message}`); };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : null };
}
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const mailbox = [];
function startSmtp(port) {
  return new Promise(res => {
    const s = new SMTPServer({
      authOptional: true, allowInsecureAuth: true, disabledCommands: ['STARTTLS'],
      onAuth(a, sess, cb) { cb(null, { user: a.username }); },
      onData(stream, session, cb) { let d = ''; stream.on('data', c => d += c); stream.on('end', () => { mailbox.push({ to: session.envelope.rcptTo.map(x => x.address), raw: d }); cb(); }); },
    });
    s.listen(port, '127.0.0.1', () => res(s));
  });
}

async function bootServer(smtpPort) {
  const bcrypt = require('bcryptjs');
  const env = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_SECURE: 'false', SMTP_USER: 'info@brightclean.net', SMTP_PASS: 'test',
    FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/health'); if (r.ok) return { child, log: () => log }; } catch {} await sleep(200); }
  throw new Error('server did not start: ' + log.slice(-600));
}

(async () => {
  let exit = 0;
  const mailServerPort = await freePort();
  const down = await freePort(); // nothing listens here: the first send must fail
  let mock = null;
  let srv = null;
  try {
    // Run 1: mail server down.
    srv = await bootServer(down);
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const cu = await req('POST', '/api/admin/customers', { token: OT, json: { name: 'Audit Customer', email: 'audit.customer@example.test', company: 'Audit Co' } });
    assert.ok(cu.status === 200 || cu.status === 201, 'create customer ' + cu.status + ' ' + JSON.stringify(cu.data));
    const CID = cu.data.customer ? cu.data.customer.id : cu.data.id;
    const body = { to: 'audit.customer@example.test', subject: 'Your visit is confirmed', body: 'Hello, your cleaning is booked.' };
    try {
      const r = await req('POST', `/api/admin/customers/${CID}/email`, { token: OT, json: body });
      assert.strictEqual(r.status, 502, 'send with mail server down should be 502, got ' + r.status);
      assert.ok(/could not be sent/.test(r.data.error || ''), 'error should say it was not sent: ' + JSON.stringify(r.data));
      pass('email popup: send fails when the mail server is down; admin is told', `502 "${r.data.error.slice(0, 60)}"`);
    } catch (e) { fail('email popup: send fails when the mail server is down', e); exit = 1; }
    try {
      const rdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const n = rdb.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='emailed' AND entity_id=?").get(CID).n; rdb.close();
      assert.strictEqual(n, 0, 'a failed send was logged as emailed: ' + n);
      pass('email popup: failed send is not logged as sent', '0 "emailed" rows');
    } catch (e) { fail('email popup: failed send is not logged as sent', e); exit = 1; }
    srv.child.kill(); await sleep(400);

    // Run 2: mail server back; the same admin retries.
    mock = await startSmtp(mailServerPort);
    srv = await bootServer(mailServerPort);
    const OT2 = await signIn(OWNER, OWNER_PW);
    try {
      const r = await req('POST', `/api/admin/customers/${CID}/email`, { token: OT2, json: body });
      assert.strictEqual(r.status, 200, 'retry should be 200, got ' + r.status + ' ' + JSON.stringify(r.data));
      await sleep(300);
      assert.strictEqual(mailbox.length, 1, 'expected exactly one delivered message, got ' + mailbox.length);
      assert.ok(mailbox[0].to.includes('audit.customer@example.test'), 'delivered to wrong address: ' + mailbox[0].to);
      assert.ok(/Subject: Your visit is confirmed/.test(mailbox[0].raw), 'subject not delivered');
      pass('email popup: retry after the mail server is back delivers one message', 'SMTP mock received 1 message to audit.customer@example.test');
    } catch (e) { fail('email popup: retry delivers one message', e); exit = 1; }
    try {
      const rdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
      const n = rdb.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='emailed' AND entity_id=?").get(CID).n; rdb.close();
      assert.strictEqual(n, 1, 'expected one "emailed" row after retry, got ' + n);
      pass('email popup: delivered send is logged once', '1 "emailed" row');
    } catch (e) { fail('email popup: delivered send is logged once', e); exit = 1; }
    try {
      const r = await req('POST', `/api/admin/customers/${CID}/email`, { token: OT2, json: { to: 'stranger@elsewhere.example.test', subject: 'x', body: 'y' } });
      assert.strictEqual(r.status, 400, 'address not on the customer should be 400, got ' + r.status);
      assert.strictEqual(mailbox.length, 1, 'a refused address was still sent');
      pass('email popup: an address not on the customer is refused and not sent', '400, mailbox unchanged');
    } catch (e) { fail('email popup: an address not on the customer is refused', e); exit = 1; }
  } catch (e) {
    fail('setup', e); exit = 1;
  } finally {
    if (srv) srv.child.kill();
    if (mock) mock.close();
    await sleep(300);
    const failed = results.filter(x => x === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} customer email checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exit);
  }
})();

// Runtime test (real server, temporary database, mock mail server and mock text provider; nothing real is contacted)
// for employee email and phone verification:
//   - a new or changed email/phone is not trusted until a one-time code sent to that exact value is entered
//   - expiry, wrong-code lockout, cooldown and hourly limit
//   - crew sign-in and crew messages use only trusted values
//   - the employee can change their own value only through a code sent to the new value
//   - office recovery by hand needs a written reason and is audited
//   node tests/employee-contact-verification-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const assert = require('assert');
const Database = require('better-sqlite3');
const { SMTPServer } = require('smtp-server');

const ROOT = path.join(__dirname, '..');
const PORT = 7300 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-contact-'));
const dataDir = path.join(work, 'data');
const DBF = path.join(dataDir, 'brightclean.db');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push('PASS'); console.log(`PASS  ${name}  (${ev})`); };
const fail = (name, e) => { results.push('FAIL'); console.log(`FAIL  ${name}  -> ${e.message}`); };
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : null };
}
const dbw = () => new Database(DBF);
const dbr = () => new Database(DBF, { readonly: true });

// Mail mock (captures every message) and text-provider mock (captures every text).
const mails = [], texts = [];
function startSmtp(port) {
  return new Promise(res => {
    const s = new SMTPServer({ authOptional: true, allowInsecureAuth: true, disabledCommands: ['STARTTLS'], onAuth(a, sess, cb) { cb(null, { user: a.username }); },
      onData(stream, session, cb) { let d = ''; stream.on('data', c => d += c); stream.on('end', () => { mails.push({ to: session.envelope.rcptTo.map(x => x.address), raw: d }); cb(); }); } });
    s.listen(port, '127.0.0.1', () => res(s));
  });
}
function startTwilio(port) {
  return new Promise(res => {
    const s = http.createServer((rq, rs) => {
      let b = ''; rq.on('data', d => b += d); rq.on('end', () => {
        if (/\/Messages\.json$/.test(rq.url)) { const p = Object.fromEntries(new URLSearchParams(b)); texts.push({ to: p.To, body: p.Body }); rs.writeHead(201, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ sid: 'SM' + crypto.randomBytes(8).toString('hex') })); }
        rs.writeHead(404); rs.end();
      });
    });
    s.listen(port, '127.0.0.1', () => res(s));
  });
}

async function bootServer(smtpPort, twPort) {
  const bcrypt = require('bcryptjs');
  const env = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_SECURE: 'false', SMTP_USER: 'info@brightclean.net', SMTP_PASS: 'test',
    FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
    TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'tw-test-token', TWILIO_SMS_FROM: '+15550001111', TWILIO_API_BASE: 'http://127.0.0.1:' + twPort,
    TWILIO_API_KEY: 'SK' + 'b'.repeat(32), TWILIO_API_SECRET: 'test-api-secret',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/health'); if (r.ok) return { child, log: () => log }; } catch {} await sleep(200); }
  throw new Error('server did not start: ' + log.slice(-600));
}
const codeFromMail = () => { const m = [...mails].reverse().find(x => /verification code is \d{6}/.test(x.raw)); const c = m && /verification code is (\d{6})/.exec(m.raw); return c ? c[1] : null; };
const codeFromText = () => { const t = texts[texts.length - 1]; const c = t && /code is (\d{6})/.exec(t.body); return c ? c[1] : null; };
const backdate = (empId, channel, mins) => { const d = dbw(); d.prepare("UPDATE employee_contact_challenges SET created_at=? WHERE employee_id=? AND channel=?").run(new Date(Date.now() - mins * 60000).toISOString(), empId, channel); d.close(); };

(async () => {
  let exit = 0, srv = null, smtp = null, tw = null;
  try {
    const smtpPort = await freePort(), twPort = await freePort();
    smtp = await startSmtp(smtpPort); tw = await startTwilio(twPort);
    srv = await bootServer(smtpPort, twPort);
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const MGR = 'mgr@verify.test', STF = 'stf@verify.test';
    assert.strictEqual((await req('POST', '/api/admin/users', { token: OT, json: { email: MGR, name: 'Manager', password: PW, role: 'manager' } })).status, 201);
    assert.strictEqual((await req('POST', '/api/admin/users', { token: OT, json: { email: STF, name: 'Staff', password: PW, role: 'staff' } })).status, 201);
    const MT = await signIn(MGR, PW), ST = await signIn(STF, PW);

    const E_EMAIL = 'jordan.verify@example.test', E_PHONE = '515-555-0123';
    const emp = await req('POST', '/api/admin/employees', { token: OT, json: { name: 'Jordan Verify', email: E_EMAIL, phone: E_PHONE, role: 'Cleaner' } });
    assert.strictEqual(emp.status, 201, 'create employee ' + emp.status + ' ' + JSON.stringify(emp.data));
    const EID = emp.data.employee.id;
    const tokenRow = dbr().prepare('SELECT token FROM employees WHERE id=?').get(EID); const CREW = tokenRow.token;
    await req('POST', `/api/admin/employees/${EID}/crew-pin`, { token: OT, json: { pin: '246810' } });
    const st = async () => (await req('GET', `/api/admin/employees/${EID}/contact`, { token: OT })).data.contact;

    // 1. New values are not trusted
    try {
      const c = await st();
      assert.strictEqual(c.email.state, 'unverified'); assert.strictEqual(c.phone.state, 'unverified');
      pass('new email and phone start unverified', 'email: unverified, phone: unverified');
    } catch (e) { fail('new email and phone start unverified', e); exit = 1; }

    // 2. Office request: staff refused, manager sends a code to the value on file
    try {
      const r = await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: ST, json: { channel: 'email' } });
      assert.strictEqual(r.status, 403, 'staff send ' + r.status);
      pass('staff cannot send a verification code for an employee', '403');
    } catch (e) { fail('staff cannot send a verification code', e); exit = 1; }
    let emailCode = null;
    try {
      const r = await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: MT, json: { channel: 'email' } });
      assert.strictEqual(r.status, 200, 'manager send ' + r.status + ' ' + JSON.stringify(r.data));
      await sleep(300);
      emailCode = codeFromMail();
      assert.ok(emailCode, 'no code arrived by mail');
      assert.ok(mails[mails.length - 1].to.includes(E_EMAIL), 'code sent to the wrong address');
      assert.strictEqual((await st()).email.state, 'pending');
      pass('manager sends a code; it goes only to the value on file; status shows pending', `to ${E_EMAIL.replace(/^(.).*(@.*)$/, '$1***$2')}`);
    } catch (e) { fail('manager sends a code to the value on file', e); exit = 1; }

    // 3. Employee enters a wrong code, then the right one, on their own crew page
    try {
      const wrong = emailCode === '000000' ? '111111' : '000000';
      const r1 = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'email', code: wrong } });
      assert.strictEqual(r1.status, 400, 'wrong code ' + r1.status);
      assert.ok(/tries left/.test(r1.data.error), r1.data.error);
      const r2 = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'email', code: emailCode } });
      assert.strictEqual(r2.status, 200, 'right code ' + r2.status + ' ' + JSON.stringify(r2.data));
      assert.strictEqual((await st()).email.state, 'verified');
      pass('wrong code refused with tries left; right code verifies the email', 'state: verified');
    } catch (e) { fail('employee confirms email with a code', e); exit = 1; }
    try {
      const r = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'email', code: emailCode } });
      assert.strictEqual(r.status, 400, 'reuse ' + r.status);
      pass('a used code cannot be reused', '400 "No code is waiting"');
    } catch (e) { fail('a used code cannot be reused', e); exit = 1; }

    // 4. Expiry
    try {
      await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: MT, json: { channel: 'phone' } });
      const d = dbw(); d.prepare("UPDATE employee_contact_challenges SET expires_at=? WHERE employee_id=? AND channel='phone' AND status='open'").run(new Date(Date.now() - 1000).toISOString(), EID); d.close();
      const code = codeFromText();
      const r = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'phone', code } });
      assert.strictEqual(r.status, 400); assert.ok(/expired/.test(r.data.error), r.data.error);
      pass('expired code is refused', '400 "expired"');
    } catch (e) { fail('expired code is refused', e); exit = 1; }

    // 5. Lockout after five wrong codes; cooldown; hourly limit (DB backdated to step past the one-minute cooldown)
    try {
      backdate(EID, 'phone', 2);
      const s5 = await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: MT, json: { channel: 'phone' } });
      assert.strictEqual(s5.status, 200, 'lock-test send ' + s5.status);
      const good = codeFromText();
      const bad = good === '000000' ? '111111' : '000000';
      let last = null;
      for (let i = 0; i < 5; i++) last = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'phone', code: bad } });
      assert.strictEqual(last.status, 423, 'fifth wrong code should lock: ' + last.status);
      const after = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'phone', code: good } });
      assert.strictEqual(after.status, 400, 'locked code must not verify: ' + after.status);
      assert.strictEqual((await st()).phone.state, 'unverified');
      pass('five wrong codes lock the code; the right code no longer works', '423, then 400, phone unverified');
    } catch (e) { fail('five wrong codes lock the code', e); exit = 1; }
    try {
      const r = await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: MT, json: { channel: 'phone' } });
      assert.strictEqual(r.status, 429, 'resend inside a minute should be 429: ' + r.status);
      pass('a new code cannot be asked for within a minute', '429');
    } catch (e) { fail('a new code cannot be asked for within a minute', e); exit = 1; }
    try {
      // Count the codes already sent for phone in the last hour, then ask until the limit refuses.
      const countHour = () => { const d = dbr(); const n = d.prepare("SELECT COUNT(*) n FROM employee_contact_challenges WHERE employee_id=? AND channel='phone' AND created_at>?").get(EID, new Date(Date.now() - 3600000).toISOString()).n; d.close(); return n; };
      let refused = -1;
      for (let i = 0; i < 6 && refused < 0; i++) {
        backdate(EID, 'phone', 2);
        const r = await req('POST', `/api/admin/employees/${EID}/contact/send`, { token: MT, json: { channel: 'phone' } });
        if (r.status === 429) refused = countHour();
        else assert.strictEqual(r.status, 200, 'send ' + i + ' ' + r.status);
      }
      assert.strictEqual(refused, 5, 'the limit should refuse at 5 codes in an hour; refused at ' + refused);
      pass('hourly limit: no more than 5 codes per hour per channel', 'refused at 5 in the last hour');
    } catch (e) { fail('hourly limit on codes', e); exit = 1; }

    // 6. Crew sign-in uses only trusted values
    try {
      // Phone verified by hand (recovery path, with a written reason)
      const short = await req('POST', `/api/admin/employees/${EID}/contact/manual-verify`, { token: MT, json: { channel: 'phone', reason: 'short' } });
      assert.strictEqual(short.status, 400, 'short reason ' + short.status);
      const hand = await req('POST', `/api/admin/employees/${EID}/contact/manual-verify`, { token: MT, json: { channel: 'phone', reason: 'Checked the phone number in person at the office, 2026-12-24' } });
      assert.strictEqual(hand.status, 200, 'manual verify ' + hand.status + ' ' + JSON.stringify(hand.data));
      const ok = await req('POST', '/api/crew/login', { json: { login: E_EMAIL, pin: '246810' } });
      assert.strictEqual(ok.status, 200, 'verified email sign-in ' + ok.status);
      const phoneOk = await req('POST', '/api/crew/login', { json: { login: E_PHONE, pin: '246810' } });
      assert.strictEqual(phoneOk.status, 200, 'verified phone sign-in ' + phoneOk.status);
      pass('crew sign-in works with verified email and phone', '200, 200');
    } catch (e) { fail('crew sign-in works with verified values', e); exit = 1; }

    { const d = dbw(); d.prepare("UPDATE employee_contact_challenges SET created_at=? WHERE employee_id=?").run(new Date(Date.now() - 2 * 3600000).toISOString(), EID); d.close(); }
    // 7. Employee changes own phone: code goes to the NEW number; old stays in use until the code is entered
    const NEW_PHONE = '515-555-0199';
    try {
      const r = await req('POST', `/api/crew/${CREW}/contact/request`, { json: { channel: 'phone', value: NEW_PHONE } });
      assert.strictEqual(r.status, 200, 'request ' + r.status + ' ' + JSON.stringify(r.data));
      const sent = texts[texts.length - 1];
      assert.strictEqual(sent.to, '+15155550199', 'text went to ' + sent.to);
      const row = dbr().prepare('SELECT phone FROM employees WHERE id=?').get(EID);
      assert.strictEqual(row.phone, E_PHONE, 'record changed before the code was entered');
      const loginNew = await req('POST', '/api/crew/login', { json: { login: NEW_PHONE, pin: '246810' } });
      assert.strictEqual(loginNew.status, 401, 'new unverified number signed in: ' + loginNew.status);
      pass('employee phone change: code goes to the new number; old stays; new number cannot sign in yet', 'record unchanged; new number 401');
      const code = codeFromText();
      const c = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'phone', code } });
      assert.strictEqual(c.status, 200, 'confirm new phone ' + c.status + ' ' + JSON.stringify(c.data));
      const row2 = dbr().prepare('SELECT phone FROM employees WHERE id=?').get(EID);
      assert.strictEqual(row2.phone, '5155550199', 'phone not updated: ' + row2.phone);
      const loginNew2 = await req('POST', '/api/crew/login', { json: { login: NEW_PHONE, pin: '246810' } });
      assert.strictEqual(loginNew2.status, 200, 'verified new number sign-in ' + loginNew2.status);
      const loginOld = await req('POST', '/api/crew/login', { json: { login: E_PHONE, pin: '246810' } });
      assert.strictEqual(loginOld.status, 401, 'old number still signs in after change: ' + loginOld.status);
      pass('employee phone change completes only after the code; new number signs in, old does not', '200 / 401');
    } catch (e) { fail('employee phone change through a code', e); exit = 1; }

    // 8. Employee cannot change anything else through the contact route
    try {
      const r = await req('POST', `/api/crew/${CREW}/contact/request`, { json: { channel: 'role', value: 'Owner' } });
      assert.strictEqual(r.status, 400, 'role channel ' + r.status);
      const r2 = await req('POST', `/api/crew/${CREW}/contact/request`, { json: { channel: 'email', value: 'not-an-email' } });
      assert.strictEqual(r2.status, 400, 'bad email ' + r2.status);
      const row = dbr().prepare('SELECT role, name FROM employees WHERE id=?').get(EID);
      assert.strictEqual(row.role, 'Cleaner'); assert.strictEqual(row.name, 'Jordan Verify');
      pass('employee cannot change role or name through the contact route', '400; role and name unchanged');
    } catch (e) { fail('employee cannot change role or name through the contact route', e); exit = 1; }

    // 9. Office changes the email: trust is lost at once and crew sign-in by it stops
    try {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: MT, json: { email: 'jordan.new@example.test' } });
      assert.strictEqual(r.status, 200, 'manager email correction ' + r.status);
      assert.strictEqual((await st()).email.state, 'unverified');
      const login = await req('POST', '/api/crew/login', { json: { login: 'jordan.new@example.test', pin: '246810' } });
      assert.strictEqual(login.status, 401, 'unverified corrected email signed in: ' + login.status);
      const old = await req('POST', '/api/crew/login', { json: { login: E_EMAIL, pin: '246810' } });
      assert.strictEqual(old.status, 401, 'old email still signs in: ' + old.status);
      pass('office correction to email clears trust; crew sign-in stops until verified', 'unverified; 401 with new and old');
    } catch (e) { fail('office correction clears trust', e); exit = 1; }

    // 10. Staff still cannot edit identity; audit has who, time and old/new for the change
    try {
      const r = await req('PATCH', `/api/admin/employees/${EID}`, { token: ST, json: { phone: '515-555-0000' } });
      assert.strictEqual(r.status, 403);
      const d = dbr();
      const a = d.prepare("SELECT actor, details, created_at FROM audit_log WHERE action='changed employee identity' AND entity_id=? ORDER BY id DESC LIMIT 1").get(EID);
      d.close();
      assert.ok(a && a.actor === MGR && /email: .*jordan\.new@example\.test/.test(a.details) && a.created_at, 'identity audit row: ' + JSON.stringify(a));
      pass('identity change is audited with actor, time and old -> new', `${a.actor}; ${a.details.slice(0, 70)}`);
    } catch (e) { fail('identity change audited with actor, time, old and new', e); exit = 1; }

    // 11. Manual verification needs a reason and is audited; code from one channel does not verify the other
    try {
      const d = dbr(); const n = d.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='verified contact by hand'").get().n; d.close();
      const short = await req('POST', `/api/admin/employees/${EID}/contact/manual-verify`, { token: MT, json: { channel: 'email', reason: 'ok' } });
      assert.strictEqual(short.status, 400);
      const cross = await req('POST', `/api/crew/${CREW}/contact/confirm`, { json: { channel: 'email', code: '123456' } });
      assert.strictEqual(cross.status, 400);
      const hand = await req('POST', `/api/admin/employees/${EID}/contact/manual-verify`, { token: MT, json: { channel: 'email', reason: 'Confirmed the new email address with the employee in person' } });
      assert.strictEqual(hand.status, 200, 'manual ' + hand.status);
      const d2 = dbr(); const n2 = d2.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='verified contact by hand'").get().n; d2.close();
      assert.strictEqual(n2, n + 1, 'manual verify not audited');
      pass('manual verification needs a written reason and is audited', 'short reason 400; reason logged');
    } catch (e) { fail('manual verification needs a reason and is audited', e); exit = 1; }

    // 12. Every mail and text went to the local mocks only
    try {
      assert.ok(mails.every(m => m.to.every(x => /@(example\.test|verify\.test)$/.test(x))), 'a mail went to an unexpected address');
      assert.ok(texts.every(t => /^\+1515555\d{4}$/.test(t.to)), 'a text went to an unexpected number: ' + texts.map(t => t.to).join(','));
      pass('all messages went to the local mock servers only', `${mails.length} mails, ${texts.length} texts, mock addresses`);
    } catch (e) { fail('all messages went to the local mock servers only', e); exit = 1; }
  } catch (e) {
    fail('setup', e); exit = 1;
  } finally {
    if (srv) srv.child.kill();
    if (smtp) smtp.close();
    if (tw) tw.close();
    await sleep(300);
    const failed = results.filter(x => x === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} employee contact verification checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exit);
  }
})();

// Database persistence and restart, real server on a temporary data directory.
//   node tests/integration-persistence-test.js
// Creates records through the API, stops the server, starts it again on the same data directory,
// and checks that the records, the sign-in and the ledger totals are unchanged.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-persist-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); } };

let secret = crypto.randomBytes(40).toString('hex');
let PORT = 0, B = '';

async function startServer(port) {
  const bcrypt = require('bcryptjs');
  const env = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: secret, ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(port), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { const r = await fetch(base + '/health'); if (r.ok) up = true; } catch {} if (!up) await sleep(200); }
  if (!up) { child.kill(); throw new Error('server did not start: ' + log.slice(0, 800)); }
  return { child, base, log: () => log };
}
async function stopServer(s) {
  const exited = new Promise(r => s.child.once('exit', r));
  s.child.kill();
  await Promise.race([exited, sleep(5000)]);
  await sleep(300);
}
async function req(base, method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(base + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
}

(async () => {
  let exitCode = 0;
  let s1 = null, s2 = null;
  const snapshot = () => {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const t = db.prepare('SELECT COALESCE(SUM(debit_cents),0) d, COALESCE(SUM(credit_cents),0) c, COUNT(*) n FROM ledger_lines').get();
    const counts = {
      leads: db.prepare('SELECT COUNT(*) n FROM leads').get().n,
      customers: db.prepare('SELECT COUNT(*) n FROM customers').get().n,
    };
    db.close();
    return { ledger: t, counts };
  };
  let before = null, leadId = null, leadCustomer = null;
  try {
    PORT = 8100 + Math.floor(Math.random() * 80);
    B = `http://127.0.0.1:${PORT}`;
    s1 = await startServer(PORT);
    // One helper for both runs: it keeps the owner's authenticator secret and the last code step used.
    let current = () => s1.base;
    const signIn = require('./mfa-helper')((p, b, t) => req(current(), 'POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);

    await check('Phase 1: records created through the API on the first run', async () => {
      const made = await req(s1.base, 'POST', '/api/admin/leads', { token: OT, json: { contact_name: 'Persist Lead', company: 'Persist Test Co', email: 'persist.lead@restart.test', phone: '515-555-0177', details: 'Restart check' } });
      assert.equal(made.status, 201, made.text);
      leadId = made.data.id;
      const conv = await req(s1.base, 'POST', `/api/admin/leads/${leadId}/convert`, { token: OT });
      assert.equal(conv.status, 200, conv.text);
      const sync = await req(s1.base, 'POST', '/api/admin/ledger/sync', { token: OT });
      assert.equal(sync.status, 200, sync.text);
      leadCustomer = (await req(s1.base, 'GET', `/api/admin/leads/${leadId}`, { token: OT })).data.lead.customer_id;
      assert.ok(leadCustomer, 'lead linked to a customer after conversion');
      before = snapshot();
      assert.equal(before.ledger.d, before.ledger.c, 'trial balance zero before restart');
    });

    await stopServer(s1); s1 = null;

    s2 = await startServer(PORT);
    await check('Phase 2: after restart, the same records are present with identical values', async () => {
      current = () => s2.base;
      const OT = await signIn(OWNER, OWNER_PW);
      const lead = (await req(s2.base, 'GET', `/api/admin/leads/${leadId}`, { token: OT })).data.lead;
      assert.ok(lead, 'lead present after restart');
      assert.equal(lead.email, 'persist.lead@restart.test');
      assert.equal(lead.customer_id, leadCustomer, 'customer link preserved');
      assert.match(lead.details, /Restart check/);
    });

    await check('Phase 2: ledger totals and record counts are unchanged by the restart', async () => {
      const after = snapshot();
      assert.deepEqual(after.ledger, before.ledger, 'ledger totals and line count');
      assert.deepEqual(after.counts, before.counts, 'record counts');
      assert.equal(after.ledger.d, after.ledger.c, 'trial balance zero after restart');
    });

    await check('Phase 2: health reports the database ok after restart (sign-in verified above)', async () => {
      const h = await req(s2.base, 'GET', '/health');
      assert.equal(h.status, 200);
      assert.equal(h.data.db, 'ok');
    });
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message);
  } finally {
    if (s1) await stopServer(s1);
    if (s2) await stopServer(s2);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} persistence checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

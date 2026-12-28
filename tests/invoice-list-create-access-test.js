// Runtime test (real server, temporary database, real HTTP) for the invoice list and create routes (D-02, D-03).
// Policy: only Owner and Manager may list invoices or create them. Every other role must get HTTP 403 from the
// authorization gate before any row is read or written, and before request validation runs.
// Denied responses must not carry invoice data, and denied creates must write no row.
// Allowed roles are checked for behavior: the list contains the seeded invoice, and a valid create returns 201 and writes one row.
// Dependency: none beyond the Node 22 runtime used by the rest of the chain.
//   node tests/invoice-list-create-access-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const PORT = 6360 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-invlistcreate-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push({ name, status: 'PASS', ev }); console.log(`PASS  ${name}  (${ev || ''})`); };
const fail = (name, e) => { results.push({ name, status: 'FAIL', ev: e.message }); console.log(`FAIL  ${name}  -> ${e.message}`); };

const SENT = { inv: 'SENT-LIST-5521', cust: 'List Sentinel Customer', email: 'list.sentinel@example.test', amount: '212.34' };
const NEW_INV = 'ROLE-CREATE-';
const ROLES = ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector'];
const ALLOWED = { owner: true, manager: true, supervisor: false, staff: false, sales: false, inspector: false };
const ADMIN_EMAILS = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', inspector: 'insp@brightclean.test', sales: 'sales@brightclean.test', staff: 'staff@brightclean.test' };

async function req(method, url, { token, json, raw } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined || raw !== undefined) h['Content-Type'] = 'application/json';
  const body = raw !== undefined ? raw : (json === undefined ? undefined : JSON.stringify(json));
  const r = await fetch(B + url, { method, headers: h, body, redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const text = await r.text();
  let data = null; if (ct.includes('json')) { try { data = JSON.parse(text); } catch {} }
  return { status: r.status, ct, text, data };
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
  const check = async (name, fn) => { try { await fn(); pass(name, 'checked'); } catch (e) { fail(name, e); exitCode = 1; } };
  const dbFile = path.join(dataDir, 'brightclean.db');
  const snap = () => { const d = new Database(dbFile, { readonly: true }); const q = s => d.prepare(s).get().n; const out = { invoices: q('SELECT COUNT(*) n FROM invoices'), payments: q('SELECT COUNT(*) n FROM payments'), customers: q('SELECT COUNT(*) n FROM customers'), audit_denied: q("SELECT COUNT(*) n FROM audit_log WHERE action='permission denied'") }; d.close(); return out; };
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }).then(r => ({ status: r.status, data: r.data })));
    const OT = await signIn(OWNER, OWNER_PW);
    const tok = { owner: OT };
    for (const [role, email] of Object.entries(ADMIN_EMAILS)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' user', password: PW, role } });
      assert.strictEqual(c.status, 201, `create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }
    const seed = await req('POST', '/api/admin/invoices', { token: OT, json: { invoice_number: SENT.inv, customer_name: SENT.cust, email: SENT.email, amount: Number(SENT.amount), due_date: '2027-02-15' } });
    assert.strictEqual(seed.status, 201, 'owner seeds invoice: ' + seed.status + ' ' + seed.text.slice(0, 200));

    // ---- List: GET /api/admin/invoices
    for (const role of ROLES) {
      await check(`list, ${role}`, async () => {
        const r = await req('GET', '/api/admin/invoices', { token: tok[role] });
        if (ALLOWED[role]) {
          assert.strictEqual(r.status, 200, `status ${r.status}`);
          assert.ok(Array.isArray(r.data && r.data.invoices) && r.data.invoices.some(i => i.invoice_number === SENT.inv), 'seeded invoice missing from list');
        } else {
          assert.strictEqual(r.status, 403, `status ${r.status}, expected 403`);
          assert.ok(r.ct.includes('json') && r.data && Object.keys(r.data).join() === 'error', 'denied body has more than an error message');
          for (const v of [SENT.inv, SENT.cust, SENT.email, SENT.amount]) assert.ok(!r.text.includes(v), `denied list leaks ${v}`);
        }
      });
    }
    await check('list without a token is refused', async () => {
      const r = await req('GET', '/api/admin/invoices');
      assert.strictEqual(r.status, 401, `status ${r.status}`);
      assert.ok(!r.text.includes(SENT.inv), 'unauthenticated list leaks invoice');
    });

    // ---- Create: POST /api/admin/invoices
    for (const role of ROLES) {
      await check(`create valid, ${role}`, async () => {
        const before = snap();
        const body = { invoice_number: NEW_INV + role, customer_name: 'Create ' + role, email: `create.${role}@example.test`, amount: 50, due_date: '2027-03-01' };
        const r = await req('POST', '/api/admin/invoices', { token: tok[role], json: body });
        const after = snap();
        if (ALLOWED[role]) {
          assert.strictEqual(r.status, 201, `status ${r.status}: ${r.text.slice(0, 160)}`);
          assert.strictEqual(after.invoices, before.invoices + 1, 'allowed create did not write exactly one row');
        } else {
          assert.strictEqual(r.status, 403, `status ${r.status}, expected 403 before creation`);
          assert.ok(r.ct.includes('json') && r.data && Object.keys(r.data).join() === 'error', 'denied body has more than an error message');
          assert.strictEqual(after.invoices, before.invoices, `denied create wrote ${after.invoices - before.invoices} row(s)`);
        }
      });
    }
    // Validation runs after authorization: denied roles get 403 (not 400) for a body that validation would reject.
    for (const role of ROLES) {
      await check(`create with invalid amount, ${role}`, async () => {
        const before = snap();
        const r = await req('POST', '/api/admin/invoices', { token: tok[role], json: { customer_name: 'Bad ' + role, amount: -5 } });
        const after = snap();
        if (ALLOWED[role]) assert.strictEqual(r.status, 400, `status ${r.status}, expected validation 400`);
        else { assert.strictEqual(r.status, 403, `denied role got ${r.status}, expected 403 before validation`); assert.strictEqual(after.invoices, before.invoices, 'denied invalid create wrote a row'); }
      });
    }
    await check('create without a token is refused', async () => {
      const before = snap();
      const r = await req('POST', '/api/admin/invoices', { json: { customer_name: 'Anon', amount: 10 } });
      assert.strictEqual(r.status, 401, `status ${r.status}`);
      assert.strictEqual(snap().invoices, before.invoices, 'unauthenticated create wrote a row');
    });
    await check('denied requests are recorded in the audit log', async () => {
      assert.ok(snap().audit_denied > 0, 'no permission-denied audit entries');
    });
  } catch (e) {
    fail('setup', e); exitCode = 1;
  } finally {
    child.kill();
    const p = results.filter(r => r.status === 'PASS').length, f = results.filter(r => r.status === 'FAIL').length;
    console.log(`\n${p} PASS, ${f} FAIL`);
    process.exit(exitCode || (f ? 1 : 0));
  }
})();

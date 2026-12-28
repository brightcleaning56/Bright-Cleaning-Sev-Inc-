// Runtime test (real server, temporary database, real HTTP) for invoice PDF, activity and check access (D-07, D-08, D-09).
// Policy: only Owner and Manager may read these three endpoints. Every other role must get HTTP 403, and the 403 must come
// from the authorization gate before the invoice is looked up or the request is validated.
// Denied responses must not carry any sentinel value (invoice number, customer name, email, amount) or PDF bytes.
// Allowed responses are checked by content, not just status: PDF text, activity keys, check keys.
//   node tests/invoice-endpoint-access-test.js
// Dependency: the PDF content check requires the `pdftotext` utility (Poppler) on the PATH.
//   Windows (Git Bash): /mingw64/bin/pdftotext.exe ships with the MSYS2 poppler package; put /mingw64/bin on PATH.
//   Linux: install poppler-utils. macOS: brew install poppler.
// If pdftotext is missing, this test FAILS with "pdftotext unavailable: PDF text not verified". It never skips the PDF check.
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const PORT = 6250 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-invaccess-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const pass = (name, ev) => { results.push({ name, status: 'PASS', ev }); console.log(`PASS  ${name}  (${ev || ''})`); };
const fail = (name, e) => { results.push({ name, status: 'FAIL', ev: e.message }); console.log(`FAIL  ${name}  -> ${e.message}`); };

const SENT = { inv: 'SENT-INV-7731', cust: 'Sentinel Customer', email: 'sentinel.customer@example.test', amount: '321.45' };
const ROLES = ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector'];
const ALLOWED = { owner: true, manager: true, supervisor: false, staff: false, sales: false, inspector: false };
const ADMIN_EMAILS = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', inspector: 'insp@brightclean.test', sales: 'sales@brightclean.test', staff: 'staff@brightclean.test' };
const ENDPOINTS = ['pdf', 'activity', 'check'];

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const buf = Buffer.from(await r.arrayBuffer());
  let data = null; if (ct.includes('json')) { try { data = JSON.parse(buf.toString('utf8')); } catch {} }
  return { status: r.status, ct, buf, text: buf.toString('latin1'), data };
}
const sentinelsIn = text => Object.values(SENT).filter(v => text.includes(v));
const pdfText = buf => {
  const f = path.join(work, 'pdf-' + crypto.randomBytes(4).toString('hex') + '.pdf');
  fs.writeFileSync(f, buf);
  try { return execFileSync('pdftotext', ['-raw', f, '-'], { encoding: 'utf8' }); } catch { return null; }
};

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
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }).then(r => ({ status: r.status, data: r.data })));
    const OT = await signIn(OWNER, OWNER_PW);
    const tok = { owner: OT };
    for (const [role, email] of Object.entries(ADMIN_EMAILS)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' user', password: PW, role } });
      assert.strictEqual(c.status, 201, `create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }

    // Seed one invoice with sentinel values, and one customer record, through the owner's normal create route.
    const inv = await req('POST', '/api/admin/invoices', { token: OT, json: { invoice_number: SENT.inv, customer_name: SENT.cust, email: SENT.email, amount: Number(SENT.amount), due_date: '2027-02-15' } });
    assert.strictEqual(inv.status, 201, 'owner creates invoice: ' + inv.status + ' ' + inv.text.slice(0, 200));
    const INV = inv.data.id || (inv.data.invoice && inv.data.invoice.id);
    assert.ok(INV, 'invoice id returned');

    // Snapshot protected state before any request; compare after.
    const dbFile = path.join(dataDir, 'brightclean.db');
    const snap = () => { const d = new Database(dbFile, { readonly: true }); const q = s => d.prepare(s).get().n; const out = { invoices: q('SELECT COUNT(*) n FROM invoices'), payments: q('SELECT COUNT(*) n FROM payments'), customers: q('SELECT COUNT(*) n FROM customers'), leads: q('SELECT COUNT(*) n FROM leads'), conv: q('SELECT COUNT(*) n FROM lead_conversion_events'), audit_nondenied: q("SELECT COUNT(*) n FROM audit_log WHERE action<>'permission denied'"), audit_denied: q("SELECT COUNT(*) n FROM audit_log WHERE action='permission denied'") }; d.close(); return out; };
    const before = snap();

    // ---- Matrix: every endpoint, every role, four request variants.
    const pathFor = (ep, id) => `/api/admin/invoices/${id}/${ep}`;
    for (const ep of ENDPOINTS) {
      for (const role of ROLES) {
        const t = tok[role];
        const allowed = ALLOWED[role];
        const name = `${ep} valid id, ${role}`;
        await check(name, async () => {
          const r = await req('GET', pathFor(ep, INV), { token: t });
          if (allowed) {
            assert.strictEqual(r.status, 200, `status ${r.status}`);
            if (ep === 'pdf') {
              assert.ok(r.buf.slice(0, 4).toString() === '%PDF', 'not a PDF');
              const txt = pdfText(r.buf);
              assert.ok(txt !== null, 'pdftotext unavailable: PDF text not verified');
              for (const v of [SENT.inv, SENT.cust, SENT.email, SENT.amount]) assert.ok(txt.includes(v), `PDF text missing ${v}`);
            }
            if (ep === 'activity') assert.ok(r.data && 'invoice' in r.data && 'activity' in r.data, 'activity keys missing');
            if (ep === 'check') assert.ok(r.data && 'contract' in r.data && 'ok' in r.data, 'check keys missing');
          } else {
            assert.strictEqual(r.status, 403, `status ${r.status}, expected 403`);
            assert.ok(r.ct.includes('json') && r.data && Object.keys(r.data).join() === 'error', 'denied body has more than an error message');
            const leaked = sentinelsIn(r.text);
            assert.deepStrictEqual(leaked, [], `denied body leaks: ${leaked.join(',')}`);
          }
        });
        await check(`${ep} nonexistent id, ${role}`, async () => {
          const r = await req('GET', pathFor(ep, 999999), { token: t });
          if (allowed) assert.strictEqual(r.status, 404, `status ${r.status}`);
          else assert.strictEqual(r.status, 403, `denied role got ${r.status}, expected 403 before lookup`);
        });
        await check(`${ep} malformed id, ${role}`, async () => {
          const r = await req('GET', pathFor(ep, 'abc'), { token: t });
          if (allowed) assert.ok([400, 404].includes(r.status), `status ${r.status}`);
          else assert.strictEqual(r.status, 403, `denied role got ${r.status}, expected 403 before validation`);
        });
        await check(`${ep} malformed query and path, ${role}`, async () => {
          const r = await req('GET', pathFor(ep, INV) + '/?x=%ZZ&y=', { token: t });
          if (allowed) assert.strictEqual(r.status, 200, `status ${r.status}`);
          else { assert.strictEqual(r.status, 403, `denied role got ${r.status}`); assert.deepStrictEqual(sentinelsIn(r.text), [], 'denied body leaks'); }
        });
      }
      await check(`${ep} without a token is refused`, async () => {
        const r = await req('GET', pathFor(ep, INV));
        assert.strictEqual(r.status, 401, `status ${r.status}`);
        assert.deepStrictEqual(sentinelsIn(r.text), [], 'unauthenticated body leaks');
      });
    }

    // ---- Side effects: denied requests change nothing but the audit log; allowed reads change nothing.
    const after = snap();
    await check('no invoice, payment, customer, lead or conversion changes', async () => {
      for (const k of ['invoices', 'payments', 'customers', 'leads', 'conv']) assert.strictEqual(after[k], before[k], `${k} changed ${before[k]} -> ${after[k]}`);
    });
    await check('denied requests are recorded in the audit log', async () => {
      assert.ok(after.audit_denied > before.audit_denied, 'no permission-denied audit entries were written');
    });
  } catch (e) {
    fail('setup', e); exitCode = 1;
  } finally {
    child.kill();
    const pass_ = results.filter(r => r.status === 'PASS').length, fail_ = results.filter(r => r.status === 'FAIL').length;
    console.log(`\n${pass_} PASS, ${fail_} FAIL`);
    if (fail_ > 0 && !process.env.KEEP) { /* keep temp dir for inspection */ }
    process.exit(exitCode || (fail_ ? 1 : 0));
  }
})();

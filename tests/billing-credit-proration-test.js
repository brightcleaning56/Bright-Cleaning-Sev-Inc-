// Customer credit for overpayments (F-01) and prorated subscription billing (F-02), six roles, real server on a temporary database.
//   node tests/billing-credit-proration-test.js
// Expected values are written out by hand below, not computed by the code under test.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7700 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-billing-credit-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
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
      assert.equal(c.status, 201, 'create ' + role);
      tok[role] = await signIn(email, PW);
    }
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const cust = Number(db.prepare("INSERT INTO customers(match_key,name,company,email,phone,address,source,notes,created_at,updated_at) VALUES('e:credit.test@example.test','Credit Test','Credit Co','credit.test@example.test','','','test','',?,?)").run(now, now).lastInsertRowid);
    // Synthetic sent invoices for that customer (the invoice creation paths are covered elsewhere).
    let n = 0;
    const invoice = (amount, status = 'Sent', customerId = cust) => { n++; return Number(db.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients,customer_id) VALUES(?,?,?,?,?,0,?,?,?,'[]','[]',?)").run('CRED-' + n + '-' + Date.now(), 'Credit Test', 'Credit Co', 'credit.test@example.test', amount, '2026-12-31', status, now, customerId).lastInsertRowid); };
    const invA = invoice(1000), invB = invoice(300), invDraft = invoice(200, 'Draft');
    const invNoCustomer = invoice(100, 'Sent', null);

    // ---- F-01: overpayment held as customer credit
    await check('Overpayment: 1200 received on a 1000 invoice; invoice takes 1000 and is Paid; 200 is held as credit', async () => {
      const r = await req('POST', `/api/admin/invoices/${invA}/payment`, { token: OT, json: { amount: 1200, received_on: '2026-12-27' } });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.customer_credit, 200);
      const inv = db.prepare('SELECT paid_amount, status FROM invoices WHERE id=?').get(invA);
      assert.equal(inv.paid_amount, 1000);
      assert.equal(inv.status, 'Paid');
      const c = await req('GET', `/api/admin/customers/${cust}/credits`, { token: OT });
      assert.equal(c.status, 200);
      assert.equal(c.data.available, 200);
    });

    await check('Overpayment: the ledger balances and the credit sits in account 2500 at 200.00', async () => {
      const s = await req('POST', '/api/admin/ledger/sync', { token: OT });
      assert.equal(s.status, 200, s.text);
      const per = Object.fromEntries(db.prepare('SELECT account_code, SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines GROUP BY account_code').all().map(x => [x.account_code, x]));
      assert.equal(per['2500'].c - per['2500'].d, 20000, 'account 2500 credit 200.00');
      // Cash: 1000.00 applied to the invoice plus 200.00 held as credit = 1200.00 received.
      assert.equal(per['1000'].d, 120000, 'cash debit 1200.00');
      const tot = db.prepare('SELECT SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines').get();
      assert.equal(tot.d, tot.c, 'every entry balances');
    });

    await check('Applying credit: 150 of the 200 credit goes to a 300 invoice; that invoice is Partially Paid with 150 owed', async () => {
      const r = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: OT, json: { invoice_id: invB, amount: 150, date: '2026-12-28' } });
      assert.equal(r.status, 200, r.text);
      const inv = db.prepare('SELECT paid_amount, status FROM invoices WHERE id=?').get(invB);
      assert.equal(inv.paid_amount, 150);
      assert.equal(inv.status, 'Partially Paid');
      const c = await req('GET', `/api/admin/customers/${cust}/credits`, { token: OT });
      assert.equal(c.data.available, 50);
    });

    await check('Applied credit is not counted as cash a second time: cash debit stays 1200.00 and credit left is 50.00', async () => {
      const s = await req('POST', '/api/admin/ledger/sync', { token: OT });
      assert.equal(s.status, 200, s.text);
      const per = Object.fromEntries(db.prepare('SELECT account_code, SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines GROUP BY account_code').all().map(x => [x.account_code, x]));
      assert.equal(per['1000'].d, 120000, 'cash debit unchanged');
      assert.equal(per['2500'].c - per['2500'].d, 5000, 'credit left 50.00');
      const tot = db.prepare('SELECT SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines').get();
      assert.equal(tot.d, tot.c, 'every entry balances');
    });

    await check('Credit cannot exceed what is available (asks for 60, only 50 left)', async () => {
      const r = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: OT, json: { invoice_id: invB, amount: 60, date: '2026-12-28' } });
      assert.equal(r.status, 400);
      assert.match(r.data.error, /Only \$50\.00 of customer credit is available/);
    });

    await check('Credit cannot be applied to a draft invoice', async () => {
      const r = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: OT, json: { invoice_id: invDraft, amount: 10, date: '2026-12-28' } });
      assert.equal(r.status, 400);
      assert.match(r.data.error, /sent invoice/);
    });

    await check('Overpayment on an invoice with no customer record is refused and nothing is recorded', async () => {
      const before = db.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=?').get(invNoCustomer).n;
      const r = await req('POST', `/api/admin/invoices/${invNoCustomer}/payment`, { token: OT, json: { amount: 150 } });
      assert.equal(r.status, 409);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=?').get(invNoCustomer).n, before);
      assert.equal(db.prepare('SELECT paid_amount FROM invoices WHERE id=?').get(invNoCustomer).paid_amount, 0);
    });

    await check('Refund cannot return money that came from customer credit (invoice B has only credit paid)', async () => {
      const r = await req('POST', `/api/admin/invoices/${invB}/refund`, { token: OT, json: { amount: 10, note: 'test refund' } });
      assert.equal(r.status, 409);
      assert.match(r.data.error, /Only \$0\.00 has been received[\s\S]*cannot be refunded as cash/);
    });

    // ---- Six roles: money writes and the credit balance are for owners and managers only
    await check('Six roles: overpayment and credit application are refused for staff, sales, supervisor and inspector; manager allowed', async () => {
      for (const role of ['staff', 'sales', 'supervisor', 'inspector']) {
        const p = await req('POST', `/api/admin/invoices/${invB}/payment`, { token: tok[role], json: { amount: 1 } });
        assert.equal(p.status, 403, role + ' payment');
        const a = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: tok[role], json: { invoice_id: invA, amount: 1, date: '2026-12-28' } });
        assert.equal(a.status, 403, role + ' apply');
        const g = await req('GET', `/api/admin/customers/${cust}/credits`, { token: tok[role] });
        assert.equal(g.status, 403, role + ' read credits');
      }
      const m = await req('GET', `/api/admin/customers/${cust}/credits`, { token: tok.manager });
      assert.equal(m.status, 200);
      assert.equal(m.data.available, 50);
    });

    // ---- F-02: prorated subscriptions
    const subFull = await req('POST', '/api/admin/subscriptions', { token: OT, json: { customer_name: 'Proration Full', company: 'Proration Full Co', monthly_amount: 280, start_date: '2026-01-01' } });
    const subMid = await req('POST', '/api/admin/subscriptions', { token: OT, json: { customer_name: 'Proration Mid', company: 'Proration Mid Co', monthly_amount: 280, start_date: '2026-02-15' } });
    const subEnd = await req('POST', '/api/admin/subscriptions', { token: OT, json: { customer_name: 'Proration End', company: 'Proration End Co', monthly_amount: 280, start_date: '2026-01-01', end_date: '2026-04-10' } });
    await check('Subscriptions can be created for the proration checks', async () => {
      assert.equal(subFull.status, 201, subFull.text);
      assert.equal(subMid.status, 201, subMid.text);
      assert.equal(subEnd.status, 201, subEnd.text);
    });

    await check('Proration, start mid-month: 280.00 a month, active 15-28 Feb (14 of 28 days) = 140.00, full price shown', async () => {
      const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: OT, json: { period: '2026-02' } });
      assert.equal(r.status, 200, r.text);
      const c = r.data.created.find(x => x.customer === 'Proration Mid');
      assert.ok(c, 'mid-month subscription was billed');
      assert.equal(c.amount, 140);
      assert.equal(c.full_monthly_price, 280);
      assert.equal(c.prorated, true);
      assert.equal(c.days_active, 14);
      assert.equal(c.days_in_period, 28);
      const inv = db.prepare('SELECT amount, terms FROM invoices WHERE id=?').get(c.invoice_id);
      assert.equal(inv.amount, 140);
      assert.match(inv.terms, /Prorated: 14 of 28 days of the \$280\.00 monthly price = \$140\.00/);
    });

    await check('No proration for a full month: start 1 Jan, billed 280.00 for March (31 of 31 days)', async () => {
      const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: OT, json: { period: '2026-03' } });
      assert.equal(r.status, 200, r.text);
      const c = r.data.created.find(x => x.customer === 'Proration Full');
      assert.ok(c, 'full-month subscription was billed');
      assert.equal(c.amount, 280);
      assert.equal(c.prorated, false);
    });

    await check('Cancellation mid-month: end 10 Apr, April has 30 days, 10 days active = 93.33', async () => {
      const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: OT, json: { period: '2026-04' } });
      assert.equal(r.status, 200, r.text);
      const c = r.data.created.find(x => x.customer === 'Proration End');
      assert.ok(c, 'ended subscription was billed');
      assert.equal(c.amount, 93.33);
      assert.equal(c.days_active, 10);
      assert.equal(c.days_in_period, 30);
    });

    await check('Running the same period again bills nothing twice', async () => {
      const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: OT, json: { period: '2026-02' } });
      assert.equal(r.status, 200);
      assert.equal(r.data.created.length, 0);
      assert.ok(r.data.skipped.some(s => s.customer === 'Proration Mid'));
    });

    await check('Next billing shows the full monthly price on the 15th of the next month', async () => {
      const r = await req('GET', '/api/admin/subscriptions', { token: OT });
      assert.equal(r.status, 200);
      const s = r.data.subscriptions.find(x => x.customer_name === 'Proration Mid');
      assert.ok(s, 'subscription listed');
      assert.equal(s.full_monthly_price, 280);
      assert.equal(s.next_billing_amount, 280);
      assert.match(s.next_billing_date, /^\d{4}-\d{2}-15$/);
    });

    await check('Six roles: subscriptions and bill runs stay with owner and manager', async () => {
      for (const role of ['staff', 'sales', 'supervisor', 'inspector']) {
        const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: tok[role], json: { period: '2026-05' } });
        assert.equal(r.status, 403, role);
      }
    });

    db.close();
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message.split('\n')[0] + '\n' + log.slice(-800));
  } finally {
    child.kill();
  }
  const passed = results.filter(r => r === 'PASS').length;
  console.log(`${passed}/${results.length} billing credit and proration checks ${passed === results.length && exitCode === 0 ? 'passed' : 'FAILED'}`);
  process.exit(passed === results.length && exitCode === 0 ? 0 : 1);
})();

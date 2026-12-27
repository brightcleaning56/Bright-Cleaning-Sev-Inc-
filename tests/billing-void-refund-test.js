// Void, refund and later-sync behaviour for invoices paid partly from customer credit (F-01), plus subscription
// edge cases (F-02). Six roles, real server on a temporary database. Expected values are written out by hand.
//   node tests/billing-void-refund-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7800 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-void-refund-'));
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
    const cust = Number(db.prepare("INSERT INTO customers(match_key,name,company,email,phone,address,source,notes,created_at,updated_at) VALUES('e:void.test@example.test','Void Test','Void Co','void.test@example.test','','','test','',?,?)").run(now, now).lastInsertRowid);
    let n = 0;
    const invoice = (amount, status = 'Sent') => { n++; return Number(db.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients,customer_id) VALUES(?,?,?,?,?,0,?,?,?,'[]','[]',?)").run('VOID-' + n + '-' + Date.now(), 'Void Test', 'Void Co', 'void.test@example.test', amount, '2026-12-31', status, now, cust).lastInsertRowid); };
    const sync = async () => { const s = await req('POST', '/api/admin/ledger/sync', { token: OT }); assert.equal(s.status, 200, s.text); return s; };
    const balances = () => Object.fromEntries(db.prepare('SELECT account_code, SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines GROUP BY account_code').all().map(x => [x.account_code, x.d - x.c]));
    const trialBalanced = () => { const t = db.prepare('SELECT SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines').get(); assert.equal(t.d, t.c, 'trial balance: debits equal credits'); };
    const creditLeft = () => db.prepare('SELECT COALESCE(SUM(remaining),0) v FROM customer_credits WHERE customer_id=?').get(cust).v;

    // P: 1000 invoice, paid 1200 -> 1000 applied, 200 held as credit
    const P = invoice(1000);
    await check('Setup: 1200 paid on a 1000 invoice leaves 200 of customer credit', async () => {
      const r = await req('POST', `/api/admin/invoices/${P}/payment`, { token: OT, json: { amount: 1200, received_on: '2026-12-27' } });
      assert.equal(r.status, 200, r.text);
      await sync();
      assert.equal(creditLeft(), 200);
      trialBalanced();
    });

    // Q: 500 invoice, 150 of credit applied, then void
    const Q = invoice(500);
    await check('Credit applied to Q: remaining credit 50, Q Partially Paid at 150', async () => {
      const r = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: OT, json: { invoice_id: Q, amount: 150, date: '2026-12-28' } });
      assert.equal(r.status, 200, r.text);
      assert.equal(creditLeft(), 50);
      assert.equal(db.prepare('SELECT paid_amount, status FROM invoices WHERE id=?').get(Q).status, 'Partially Paid');
      await sync();
      trialBalanced();
    });

    await check('Refund protection: Q has no cash received, so a refund is refused even though 150 was paid', async () => {
      const r = await req('POST', `/api/admin/invoices/${Q}/refund`, { token: OT, json: { amount: 10, note: 'test' } });
      assert.equal(r.status, 409, r.text);
      assert.match(r.data.error, /cannot be refunded as cash/);
      assert.equal(db.prepare('SELECT paid_amount FROM invoices WHERE id=?').get(Q).paid_amount, 150);
    });

    await check('Refund protection: the same rule holds for every role below owner and manager', async () => {
      for (const role of ['staff', 'sales', 'supervisor', 'inspector']) {
        const r = await req('POST', `/api/admin/invoices/${Q}/refund`, { token: tok[role], json: { amount: 10, note: 'test' } });
        assert.equal(r.status, 403, role);
      }
    });

    await check('Void Q is refused while credit-funded payments are on it (the route guard, unchanged)', async () => {
      const r = await req('PATCH', `/api/admin/invoices/${Q}`, { token: OT, json: { status: 'Void' } });
      assert.equal(r.status, 409, r.text);
      assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(Q).status, 'Partially Paid');
      assert.equal(creditLeft(), 50, 'credit not changed by the refused void');
    });

    // The route refuses that void, so the state below is set directly in the test database to exercise the ledger
    // reversal itself. Nothing else in the test relies on it.
    await check('Ledger void path (direct status set, route bypassed): credit returns to 200 exactly once', async () => {
      db.prepare("UPDATE invoices SET status='Void' WHERE id=?").run(Q);
      await sync();
      assert.equal(creditLeft(), 200, 'credit restored');
      const app = db.prepare('SELECT reversed_at FROM credit_applications WHERE invoice_id=?').all(Q);
      assert.equal(app.length, 1);
      assert.ok(app[0].reversed_at, 'reversed_at set');
      trialBalanced();
    });

    await check('Later syncs do not restore credit again or add entries (run three more times)', async () => {
      const before = db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n;
      for (let i = 0; i < 3; i++) await sync();
      assert.equal(creditLeft(), 200, 'credit still 200');
      assert.equal(db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n, before, 'no new ledger entries');
      trialBalanced();
    });

    await check('Ledger after the void: receivables net to 0 and credit 2500 holds exactly the 200 still owed', async () => {
      const b = balances();
      assert.equal(b['1100'] || 0, 0, 'AR 1100 net zero (P paid, Q voided)');
      assert.equal(-(b['2500'] || 0), 20000, 'customer credit 200.00');
    });

    await check('Credit can be applied again after the void (200 usable): 80 to a new invoice leaves 120', async () => {
      const r = await req('POST', `/api/admin/customers/${cust}/credits/apply`, { token: OT, json: { invoice_id: invoice(80), amount: 80, date: '2026-12-28' } });
      assert.equal(r.status, 200, r.text);
      assert.equal(creditLeft(), 120);
      await sync();
      trialBalanced();
    });

    // S: cash on an invoice blocks void; once the cash is refunded the void is allowed and must net to zero
    const S = invoice(300);
    await check('Setup: 100 cash received on S', async () => {
      const r = await req('POST', `/api/admin/invoices/${S}/payment`, { token: OT, json: { amount: 100 } });
      assert.equal(r.status, 200, r.text);
      await sync();
      assert.equal(balances()['1000'] >= 10000, true);
    });

    await check('Void S refused while cash is on it; status and cash unchanged', async () => {
      const r = await req('PATCH', `/api/admin/invoices/${S}`, { token: OT, json: { status: 'Void' } });
      assert.equal(r.status, 409, r.text);
      assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(S).status, 'Partially Paid');
      await sync();
      trialBalanced();
    });

    await check('Refund 100 cash from S, then void S is allowed; after syncs S nets to zero and credit is still 120', async () => {
      const rf = await req('POST', `/api/admin/invoices/${S}/refund`, { token: OT, json: { amount: 100, note: 'Customer asked for cash back before void' } });
      assert.ok(rf.status < 300, rf.text);
      const v = await req('PATCH', `/api/admin/invoices/${S}`, { token: OT, json: { status: 'Void' } });
      assert.ok(v.status === 200 || v.status === 201, v.text);
      await sync();
      await sync();
      trialBalanced();
      assert.equal(creditLeft(), 120, 'credit unchanged by this void');
      const refs = ['invoice:' + S, ...db.prepare('SELECT id FROM payments WHERE invoice_id=?').all(S).map(p => 'payment:' + p.id), ...db.prepare('SELECT id FROM refunds WHERE invoice_id=?').all(S).map(p => 'refund:' + p.id)];
      const live = refs.flatMap(r => db.prepare('SELECT e.id FROM ledger_entries e WHERE e.source_ref=? AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_id=e.id)').all(r));
      assert.equal(live.length, 0, 'no live ledger entries remain for S (' + live.length + ')');
    });

    // ---- Subscription edge cases
    const sub = async (name, monthly, start, end) => {
      const r = await req('POST', '/api/admin/subscriptions', { token: OT, json: { customer_name: name, company: name + ' Co', monthly_amount: monthly, start_date: start, ...(end ? { end_date: end } : {}) } });
      assert.equal(r.status, 201, r.text);
      return r.data.id;
    };
    const billed = async (period, name) => {
      const r = await req('POST', '/api/admin/subscriptions/bill-run', { token: OT, json: { period } });
      assert.equal(r.status, 200, r.text);
      return r.data.created.find(x => x.customer === name);
    };

    await check('Leap year: 280.00 a month, start 15 Feb 2028 (29-day February): 15 of 29 days = 144.83, full price 280.00', async () => {
      await sub('Leap Start', 280, '2028-02-15');
      const c = await billed('2028-02', 'Leap Start');
      assert.ok(c, 'billed');
      assert.equal(c.days_active, 15);
      assert.equal(c.days_in_period, 29);
      assert.equal(c.amount, 144.83);
      assert.equal(c.full_monthly_price, 280);
    });

    await check('Leap year: a non-leap February (2027) with the same start 15 Feb = 14 of 28 days = 140.00', async () => {
      await sub('NonLeap Start', 280, '2027-02-15');
      const c = await billed('2027-02', 'NonLeap Start');
      assert.equal(c.days_in_period, 28);
      assert.equal(c.amount, 140);
    });

    await check('Month-end cancellation: end 30 Apr (full April) is not prorated, 280.00', async () => {
      await sub('Apr End', 280, '2026-01-01', '2026-04-30');
      const c = await billed('2026-04', 'Apr End');
      assert.equal(c.days_active, 30);
      assert.equal(c.amount, 280);
      assert.equal(c.prorated, false);
    });

    await check('Cancel on the 1st: end 1 Feb, February has 1 active day of 28 = 10.00', async () => {
      await sub('Feb One', 280, '2026-01-01', '2026-02-01');
      const c = await billed('2026-02', 'Feb One');
      assert.equal(c.days_active, 1);
      assert.equal(c.amount, 10);
    });

    await check('Start on the last day: start 31 Mar, March has 1 of 31 days = 9.03', async () => {
      await sub('Mar Last', 280, '2026-03-31');
      const c = await billed('2026-03', 'Mar Last');
      assert.equal(c.days_active, 1);
      assert.equal(c.amount, 9.03);
    });

    await check('Ended before the period: end 10 Feb, March is not billed', async () => {
      await sub('Ended Early', 280, '2026-01-01', '2026-02-10');
      const c = await billed('2026-03', 'Ended Early');
      assert.equal(c, undefined, 'no March invoice');
    });

    await check('Full monthly price is unchanged after all bill runs; next billing shows 280.00', async () => {
      const r = await req('GET', '/api/admin/subscriptions', { token: OT });
      const s = r.data.subscriptions.find(x => x.customer_name === 'Leap Start');
      assert.equal(s.monthly_amount, 280);
      assert.equal(s.full_monthly_price, 280);
      assert.equal(s.next_billing_amount, 280);
      assert.match(s.next_billing_date, /^\d{4}-\d{2}-15$/, 'got ' + s.next_billing_date);
    });

    console.log("LEDGER_EVIDENCE account net (debit minus credit, cents): " + JSON.stringify(balances()));
    db.close();
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message.split('\n')[0] + '\n' + log.slice(-800));
  } finally {
    child.kill();
  }
  const passed = results.filter(r => r === 'PASS').length;
  console.log(`${passed}/${results.length} void, refund and subscription edge-case checks ${passed === results.length && exitCode === 0 ? 'passed' : 'FAILED'}`);
  process.exit(passed === results.length && exitCode === 0 ? 0 : 1);
})();

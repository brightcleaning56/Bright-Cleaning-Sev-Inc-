// Stripe success path (Phase 3 "not verified" item). Uses a signed checkout.session.completed event on an isolated temp database.
// Checks: a paid event marks the invoice Paid and records the payment once; a repeat delivery of the same event does not pay twice;
// a payment larger than the balance is not applied and is flagged "Needs refund" for the owner.
// No Stripe network calls: the event is signed locally with a test webhook secret. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');
const PORT = 4800 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-stripe-'));
const SECRET = 'whsec_stripe_success_test_' + crypto.randomBytes(8).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const sign = (body, t) => `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(t + '.').update(body).digest('hex')}`;

(async () => {
  const env = { ...process.env, NODE_ENV: 'development', PORT: String(PORT), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'),
    JWT_SECRET: 'stripe-success-test-secret-0123456789abcdef', ADMIN_EMAIL: 'owner@example.test', ADMIN_PASSWORD_HASH: bcrypt.hashSync('Owner-test-password-123', 4),
    PUBLIC_BASE_URL: B, DISABLE_SCHEDULER: '1', STRIPE_WEBHOOK_SECRET: SECRET };
  delete env.STRIPE_SECRET_KEY;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/health')).ok) break; } catch { } await sleep(250); }
    // Seed a Sent invoice of $500 (the server creates the schema on start, so the row is inserted after it is up).
    const seed = new Database(path.join(env.DATA_DIR, 'brightclean.db'));
    const inv = Number(seed.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at,sent_at,issue_date) VALUES('STRIPE-1','Card Customer','Card Co','card.customer@example.test',500,0,'2027-02-28','Sent',?,?,?)").run(new Date().toISOString(), new Date().toISOString(), '2027-01-02').lastInsertRowid);
    seed.close();
    const state = () => { const d = new Database(path.join(env.DATA_DIR, 'brightclean.db'), { readonly: true }); try { const i = d.prepare('SELECT status, paid_amount FROM invoices WHERE id=?').get(inv); const p = d.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id=?').get(inv).n; const op = d.prepare('SELECT status FROM online_payments WHERE invoice_id=? ORDER BY id DESC LIMIT 1').get(inv); return { ...i, payments: p, online: op && op.status }; } finally { d.close(); } };
    const post = async (evt) => { const body = JSON.stringify(evt); const r = await fetch(B + '/api/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': sign(body, Math.floor(Date.now() / 1000)) }, body }); return r.status; };
    const paidEvent = (id, cents) => ({ id: 'evt_' + id, object: 'event', type: 'checkout.session.completed', data: { object: { id, object: 'checkout.session', payment_status: 'paid', amount_total: cents, customer_email: 'card.customer@example.test', metadata: { invoice_id: String(inv) } } } });

    // 1. Full payment of the $500 balance.
    const s1 = await post(paidEvent('cs_test_full', 50000));
    let st = state();
    check('a signed paid event is accepted (200)', s1 === 200, 'status ' + s1);
    check('the invoice becomes Paid for the full balance', st.status === 'Paid' && Math.abs(st.paid_amount - 500) < 0.01, JSON.stringify(st));
    check('the payment is recorded once on the payments ledger', st.payments === 1, 'payments ' + st.payments);

    // 2. The same event delivered again (Stripe retries): nothing is paid twice.
    const s2 = await post(paidEvent('cs_test_full', 50000));
    st = state();
    check('a repeat delivery is accepted (200)', s2 === 200, 'status ' + s2);
    check('a repeat delivery does not pay twice', st.payments === 1 && Math.abs(st.paid_amount - 500) < 0.01, 'payments ' + st.payments + ' paid ' + st.paid_amount);

    // 3. A second payment on a Paid invoice (two pages were paid): not applied, flagged for refund.
    const s3 = await post(paidEvent('cs_test_extra', 10000));
    st = state();
    check('an extra payment on a paid invoice is not applied', st.payments === 1 && Math.abs(st.paid_amount - 500) < 0.01, 'payments ' + st.payments + ' paid ' + st.paid_amount);
    check('the extra payment is flagged Needs refund', st.online === 'Needs refund', 'online ' + st.online + ' status ' + s3);
  } finally { child.kill(); }
  const fails = results.filter(x => !x).length;
  console.log(`\n${results.length - fails}/${results.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

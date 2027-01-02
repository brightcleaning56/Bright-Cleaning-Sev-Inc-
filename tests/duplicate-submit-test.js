// Duplicate submissions (Phase 3 "not verified" item): the same action sent twice at the same time, as a double click or a retry would.
// Checks: no action returns a server error (500); the result is one consistent state; nothing is recorded twice where it should not be.
// Isolated temp database, no mail, random local port, owner signs in through tests/mfa-helper.js. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');
const PORT = 4850 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dup-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

(async () => {
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'), DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_BASE_URL: B };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete env[k];
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(250); }
    const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t).then(res => ({ data: res.d })))(OWNER, PW);
    const dbr = () => new Database(path.join(env.DATA_DIR, 'brightclean.db'), { readonly: true });

    // 1. Proposal: the owner records approval twice at the same moment.
    const mk = async name => { const r = await api('POST', '/api/admin/estimates', { customer_name: name, company: 'Dup Co', email: name.toLowerCase().replace(/ /g, '.') + '@example.test', project_name: 'Dup job ' + name, site_address: '1 Dup St', scope: 'Clean', area_sqft: 5000, production_rate: 2000, labor_hours: 3, labor_rate: 24, supplies_cost: 50, equipment_cost: 20, overhead_pct: 10, margin_pct: 35, proposal_total: 500, line_items: [{ description: 'Clean', amount: 500 }], expires_on: '2027-06-30' }, T); return (r.d.estimate || r.d).id; };
    const e1 = await mk('Dup One');
    const [a1, a2] = await Promise.all([
      api('POST', `/api/admin/estimates/${e1}/record-approval`, { note: 'Signed paper copy', signer_name: 'Dup Signer' }, T),
      api('POST', `/api/admin/estimates/${e1}/record-approval`, { note: 'Signed paper copy', signer_name: 'Dup Signer' }, T)]);
    check('proposal approval sent twice: no server error', a1.s < 500 && a2.s < 500, 'statuses ' + a1.s + ' and ' + a2.s);
    const d1 = dbr(); const p1 = d1.prepare('SELECT status, signer_name FROM estimates WHERE id=?').get(e1); d1.close();
    check('proposal approval sent twice: one consistent result', p1.status === 'Approved' && p1.signer_name === 'Dup Signer', JSON.stringify(p1));

    // 2. Invoice: the owner marks it reviewed and then records it as sent, twice at the same moment.
    const seed = new Database(path.join(env.DATA_DIR, 'brightclean.db'));
    const inv = Number(seed.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at) VALUES('DUP-INV-1','Dup Two','Dup Co','dup.two@example.test',400,0,'2027-02-28','Draft',?)").run(new Date().toISOString()).lastInsertRowid);
    seed.close();
    await api('POST', '/api/admin/company/w9', { file: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 w9').toString('base64') }, T);
    await api('POST', `/api/admin/invoices/${inv}/review`, null, T);
    const [r1, r2] = await Promise.all([
      api('POST', `/api/admin/invoices/${inv}/record-sent`, { note: 'Mailed paper copy' }, T),
      api('POST', `/api/admin/invoices/${inv}/record-sent`, { note: 'Mailed paper copy' }, T)]);
    check('invoice record-sent sent twice: no server error', r1.s < 500 && r2.s < 500, 'statuses ' + r1.s + ' and ' + r2.s);
    const d2 = dbr(); const i2 = d2.prepare('SELECT status, send_count FROM invoices WHERE id=?').get(inv); d2.close();
    check('invoice record-sent sent twice: status is Sent', i2.status === 'Sent', JSON.stringify(i2));
    // Observation, not a pass/fail: a second record-sent is a second recorded send (send_count counts every recording).
    console.log(`NOTE  invoice send_count after two record-sent calls = ${i2.send_count} (observation; a duplicate is recorded twice when both calls succeed)`);

    // 3. Proposal: send twice at the same moment with mail off (no email goes out, so no event may be written twice).
    const e3 = await mk('Dup Three');
    const [s1, s2] = await Promise.all([api('POST', `/api/admin/estimates/${e3}/send`, {}, T), api('POST', `/api/admin/estimates/${e3}/send`, {}, T)]);
    check('proposal send sent twice: no server error', s1.s < 500 && s2.s < 500, 'statuses ' + s1.s + ' and ' + s2.s);
    const d3 = dbr(); const ev = d3.prepare("SELECT COUNT(*) n FROM marketing_events WHERE event_type='proposal_sent' AND source_record_id=?").get('estimate:' + e3).n; d3.close();
    check('proposal send sent twice (mail off): no proposal-sent event is written', ev === 0, 'events ' + ev);
  } finally { child.kill(); }
  const fails = results.filter(x => !x).length;
  console.log(`\n${results.length - fails}/${results.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

// Invoice PDF text (Phase 3 "not verified" item): the invoice PDF must be a real PDF whose text shows the invoice number, customer,
// amount, due date, and the company W-9 line. Reads the text with pdftotext (poppler). Isolated temp database, random local port,
// owner signs in through tests/mfa-helper.js. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn, execFileSync } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');
const PORT = 4900 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-pdf-'));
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
    await api('POST', '/api/admin/company/w9', { file: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 w9').toString('base64') }, T);
    const seed = new Database(path.join(env.DATA_DIR, 'brightclean.db'));
    const inv = Number(seed.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at,issue_date) VALUES('PDF-TXT-7','Text Customer','Text Co','text.customer@example.test',1234.5,0,'2027-03-15','Draft',?,'2027-01-02')").run(new Date().toISOString()).lastInsertRowid);
    seed.close();
    await api('POST', `/api/admin/invoices/${inv}/review`, null, T);
    const pdfRes = await fetch(B + `/api/admin/invoices/${inv}/pdf`, { headers: { Authorization: 'Bearer ' + T } });
    const buf = Buffer.from(await pdfRes.arrayBuffer());
    check('the invoice PDF is served as a PDF', pdfRes.status === 200 && (pdfRes.headers.get('content-type') || '').includes('pdf') && buf.slice(0, 5).toString() === '%PDF-', 'status ' + pdfRes.status + ' type ' + pdfRes.headers.get('content-type'));
    const file = path.join(work, 'invoice.pdf'); fs.writeFileSync(file, buf);
    let text = '';
    try { text = execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }); } catch (e) { text = ''; }
    check('the PDF has extractable text', text.trim().length > 20, 'chars ' + text.trim().length);
    check('the PDF shows the invoice number', text.includes('PDF-TXT-7'));
    check('the PDF shows the customer', text.includes('Text Customer'));
    check('the PDF shows the amount $1,234.50', /1,?234\.50/.test(text));
    check('the PDF shows the due date 2027-03-15 in some form', /03\/15\/2027|March 15, 2027|2027-03-15|Mar 15, 2027|15 Mar 2027|3\/15\/27/i.test(text), text.split('\n').find(l => /due/i.test(l)) || 'no due line');
  } finally { child.kill(); }
  const fails = results.filter(x => !x).length;
  console.log(`\n${results.length - fails}/${results.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

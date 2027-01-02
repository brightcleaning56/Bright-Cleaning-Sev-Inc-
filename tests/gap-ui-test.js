// Gap 2 (Nov 2026) in the admin page: an owner records a proposal approved outside the portal. The page asks for the
// reason and then the name of the customer who approved; the name must be saved on the proposal. Drives the page in
// jsdom (like ui-edit-check.js), signs in through tests/mfa-helper.js, then reads the server back.
// Starts its own server on a random local port with a temp database and no mail. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { JSDOM, VirtualConsole } = require('jsdom');
const ROOT = path.join(__dirname, '..');
const PORT = 4700 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-gapui-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
const out = [];
const check = (what, ok, detail = '') => { out.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? '  (' + detail + ')' : ''}`); };

(async () => {
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'), DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_BASE_URL: B };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete env[k];
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(250); }
    const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t).then(res => ({ data: res.d })))(OWNER, PW);

    const created = await api('POST', '/api/admin/estimates', {
      customer_name: 'Dana Builder', company: 'Riverside Builders', email: 'dana.builder@example.test', project_name: 'Gap UI job',
      site_address: '400 Demo Ave, Testville', scope: 'Final clean, one phase', area_sqft: 12000, production_rate: 2000,
      labor_hours: 6, labor_rate: 24, supplies_cost: 100, equipment_cost: 50, overhead_pct: 10, margin_pct: 35, proposal_total: 900,
      line_items: [{ description: 'Final clean', amount: 900 }], expires_on: '2027-06-30'
    }, T);
    const estId = (created.d.estimate || created.d).id;
    check('setup: a proposal exists', !!estId, 'estimate ' + estId);

    // Open the admin page, go to Proposals, open this proposal.
    const vc = new VirtualConsole(); const errors = []; vc.on('jsdomError', e => errors.push(e.message));
    const dom = await JSDOM.fromURL(B + '/admin/', { runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(w) { w.fetch = (u, o = {}) => fetch(new URL(u, B), { ...o, headers: { ...(o.headers || {}), Authorization: 'Bearer ' + T } }); w.confirm = () => true; w.alert = () => {}; w.open = () => null; w.scrollTo = () => {}; w.URL.createObjectURL = () => 'blob:x'; } });
    const d = dom.window.document;
    await sleep(1300);
    const nav = d.querySelector('#nav [data-view="estimates"]') || d.querySelector('#nav [data-view="proposals"]');
    if (nav) nav.click();
    await sleep(1500);
    const row = d.querySelector(`[data-est="${estId}"]`);
    check('the proposal row is on the Proposals page', !!row);
    if (row) row.click();
    await sleep(1800);
    const offline = d.querySelector('#eOffline');
    check('the drawer offers "Customer approved outside the portal"', !!offline);
    if (offline) {
      // askText renders a dialog with a textarea and OK. Answer the reason, then the customer name.
      const answer = async value => {
        for (let i = 0; i < 40 && !d.querySelector('[data-ask] textarea'); i++) await sleep(100);
        const ta = d.querySelector('[data-ask] textarea'); if (!ta) throw new Error('no dialog; dialogs=' + d.querySelectorAll('[data-ask]').length + ' errors=' + errors.slice(0,3).join(' / ') + ' sendOnclick=' + typeof sendBtn.onclick);
        ta.value = value; d.querySelector('[data-ask] [data-yes]').click(); await sleep(150);
      };
      offline.click();
      await answer('Signed paper copy received by mail');
      await answer('Dana Builder');
      await sleep(1500);
      const g = await api('GET', '/api/admin/estimates', null, T);
      const e = (g.d.estimates || []).find(x => x.id === estId) || {};
      check('the proposal is Approved after the page records it', e.status === 'Approved', 'status ' + e.status);
      check('the customer name from the page is kept on the proposal', e.signer_name === 'Dana Builder', 'signer_name ' + e.signer_name);
      check('no customer signature timestamp is invented', !e.signed_at, 'signed_at ' + e.signed_at);
    }
    // Gap 7 page path: invoice send with email off offers "record as sent", which needs a note and records the invoice.
    // The invoice is seeded straight into the temp database (as other tests do), then reviewed through the API.
    const Database = require('better-sqlite3');
    const seed = new Database(path.join(work, 'data', 'brightclean.db'));
    const invId = Number(seed.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,paid_amount,due_date,status,created_at) VALUES('GAPUI-1','Dana Builder','Riverside Builders',?,500,0,'2027-02-28','Draft',?)").run('dana.builder@example.test', new Date().toISOString()).lastInsertRowid);
    seed.close();
    const rv = await api('POST', `/api/admin/invoices/${invId}/review`, null, T);
    check('gap 7 setup: the invoice is reviewed', rv.s === 200, 'review ' + rv.s);
    await api('POST', '/api/admin/company/w9', { file: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test w-9').toString('base64') }, T);
    const nav2 = d.querySelector('#nav [data-view="invoices"]'); if (nav2) nav2.click();
    await sleep(1500);
    const irow = d.querySelector(`[data-rec="invoices:${invId}"]`);
    check('gap 7: the invoice row is on the Invoices page', !!irow);
    if (irow) irow.click();
    await sleep(1800);
    const sendBtn = d.querySelector('#recSend');
    check('gap 7: the invoice drawer has a Send invoice button', !!sendBtn);
    if (sendBtn) {
      const answer2 = async value => {
        for (let i = 0; i < 40 && !d.querySelector('[data-ask] textarea'); i++) await sleep(100);
        const ta = d.querySelector('[data-ask] textarea'); if (!ta) throw new Error('no dialog; dialogs=' + d.querySelectorAll('[data-ask]').length + ' errors=' + errors.slice(0,3).join(' / ') + ' sendOnclick=' + typeof sendBtn.onclick);
        ta.value = value; d.querySelector('[data-ask] [data-yes]').click(); await sleep(200);
      };
      await sleep(800);
      d.querySelector('#recSend').click();
      await answer2('dana.builder@example.test');           // "Send the invoice to:"
      await answer2('Mailed paper copy, left at the office'); // "Email is not set up..." note
      await sleep(1500);
      const gi = await api('GET', '/api/admin/invoices', null, T);
      const inv = (gi.d.invoices || []).find(x => x.id === invId) || {};
      check('gap 7: the invoice is Sent after the page records it', inv.status === 'Sent', 'status ' + inv.status);
      check('gap 7: the sent date is recorded', !!inv.sent_at, 'sent_at ' + inv.sent_at);
    }
    check('the page raised no script errors', errors.length === 0, errors.slice(0, 2).join(' | '));
    dom.window.close();
  } finally { child.kill(); }
  const fails = out.filter(x => !x).length;
  console.log(`\n${out.length - fails}/${out.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

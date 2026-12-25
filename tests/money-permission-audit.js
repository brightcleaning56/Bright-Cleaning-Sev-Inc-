// READ-ONLY AUDIT (not a pass/fail test). Probes money routes as each role on a temporary database and prints what
// actually happens: refused by the route gate (roles.js), refused by the handler, rejected by validation, or accepted.
// Every probe uses a fresh invoice, so a successful probe does not affect the next one. No permission is changed here.
// Run: node tests/money-permission-audit.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'roles.js'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PW = 'money-audit-temp-password-1234';
const ROLES = { owner: null, manager: 'manager.ma@brightclean.test', supervisor: 'supervisor.ma@brightclean.test', staff: 'staff.ma@brightclean.test', sales: 'sales.ma@brightclean.test', inspector: 'inspector.ma@brightclean.test' };

(async () => {
  const PORT = 5000 + Math.floor(Math.random() * 200), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-money-audit-'));
  const OWNER = 'owner@brightclean.test', OPW = 'owner-password-1234';
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(OPW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_FORWARD_TO: '+15155550199', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32) };
  delete env.SMTP_HOST; delete env.POSTMARK_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => { }); child.stderr.on('data', () => { });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => {
    const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-BC-CSRF': '1', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j !== undefined ? JSON.stringify(j) : undefined });
    let data = {}; try { data = await r.json(); } catch { }
    return { status: r.status, data, text: JSON.stringify(data) };
  };
  const out = [];
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, OPW);
    for (const [role, email] of Object.entries(ROLES)) {
      if (!email) continue;
      const m = await api('POST', '/api/admin/users', { email, name: role + ' MA', password: PW, role }, T);
      if (m.status >= 300) throw new Error('create ' + role + ': ' + m.status + ' ' + m.text.slice(0, 120));
    }
    const TK = { owner: T };
    for (const [role, email] of Object.entries(ROLES)) if (email) TK[role] = await signIn(email, PW);
    const cust = await api('POST', '/api/admin/customers', { name: 'Audit Customer', company: 'Audit Co', email: 'audit.customer@localhost.test', phone: '5155550101' }, T);
    const custId = cust.data.id || (cust.data.customer && cust.data.customer.id);
    const mkInvoice = async (prep) => {
      const r = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'Audit Customer', company: 'Audit Co', email: 'audit.customer@localhost.test', line_items: [{ description: 'Audit clean', qty: 1, unit_price: 100, amount: 100 }], amount: 100, due_date: '2027-01-31', status: 'Draft' }, T);
      const id = r.data && (r.data.id || (r.data.invoice && r.data.invoice.id));
      if (!id) throw new Error('create invoice failed: ' + r.status + ' ' + r.text.slice(0, 160));
      // Prepared invoices are set up by the owner: reviewed, then sent (a sent invoice is the state where a status change matters).
      if (prep === 'sent') { await api('POST', '/api/admin/invoices/' + id + '/review', { note: 'audit' }, T); await api('POST', '/api/admin/invoices/' + id + '/send', {}, T); }
      return id;
    };
    const probes = [
      ['read list', 'GET', () => '/api/admin/invoices'],
      ['read one', 'GET', id => '/api/admin/invoices/' + id],
      ['read pdf', 'GET', id => '/api/admin/invoices/' + id + '/pdf'],
      ['create draft', 'POST', () => '/api/admin/invoices', () => ({ customer_id: custId, line_items: [{ description: 'New', qty: 1, unit_price: 5, amount: 5 }], amount: 5, status: 'Draft' })],
      ['edit amount', 'PATCH', id => '/api/admin/invoices/' + id, () => ({ amount: 1, line_items: [{ description: 'Changed', qty: 1, unit_price: 1, amount: 1 }] })],
      ['mark paid (status)', 'PATCH', id => '/api/admin/invoices/' + id, () => ({ status: 'Paid' })],
      ['void (status)', 'PATCH', id => '/api/admin/invoices/' + id, () => ({ status: 'Void' })],
      ['mark paid (SENT invoice)', 'PATCH', id => '/api/admin/invoices/' + id, () => ({ status: 'Paid' }), 'sent'],
      ['void (SENT invoice)', 'PATCH', id => '/api/admin/invoices/' + id, () => ({ status: 'Void' }), 'sent'],
      ['record payment (SENT)', 'POST', id => '/api/admin/invoices/' + id + '/payment', () => ({ amount: 10, method: 'Check', date: '2027-01-02' }), 'sent'],
      ['record payment', 'POST', id => '/api/admin/invoices/' + id + '/payment', () => ({ amount: 10, method: 'Check', date: '2027-01-02' })],
      ['refund', 'POST', id => '/api/admin/invoices/' + id + '/refund', () => ({ amount: 1, reason: 'audit' })],
      ['credit note', 'POST', id => '/api/admin/invoices/' + id + '/credit-note', () => ({ amount: 1, reason: 'audit' })],
      ['override draft', 'POST', id => '/api/admin/invoices/' + id + '/override', () => ({ reason: 'audit', amount: 1 })],
      ['send to customer', 'POST', id => '/api/admin/invoices/' + id + '/send', () => ({})],
      ['send to other address', 'POST', id => '/api/admin/invoices/' + id + '/send', () => ({ to: 'someone.else@localhost.test' })],
      ['change recipients', 'POST', id => '/api/admin/invoices/' + id + '/recipients', () => ({ recipients: ['someone.else@localhost.test'] })],
      ['review (approve)', 'POST', id => '/api/admin/invoices/' + id + '/review', () => ({ note: 'audit' })],
      ['void reason', 'POST', id => '/api/admin/invoices/' + id + '/void-reason', () => ({ reason: 'audit' })],
      ['move to project', 'POST', id => '/api/admin/invoices/' + id + '/move-project', () => ({ project_id: null })],
      ['delete invoice', 'DELETE', id => '/api/admin/invoices/' + id],
      ['financial summary', 'GET', () => '/api/admin/financial-summary'],
      ['ledger trial balance', 'GET', () => '/api/admin/ledger/trial-balance'],
      ['expenses list', 'GET', () => '/api/admin/expenses'],
      ['bank lines', 'GET', () => '/api/admin/bank/lines'],
      ['insurance (company)', 'GET', () => '/api/admin/insurance'],
      ['export payroll summary', 'GET', () => '/api/admin/exports/payroll/summary'],
      ['export accounting journal', 'GET', () => '/api/admin/exports/accounting/journal'],
      ['job insurance certificates', 'GET', () => '/api/admin/estimates/1/insurance'],
    ];
    const verdict = (r, roleName) => {
      if (r.status < 300) return 'ACCEPTED';
      const txt = r.text || '';
      if (r.status === 401) return '401';
      if (r.status === 403) {
        const gate = R.authorize(roleName, probeMethod, probePath) ? 'gate' : 'handler';
        return 'refused (' + gate + ')';
      }
      return 'handler ' + r.status + ': ' + String((r.data && r.data.error) || '').slice(0, 60);
    };
    let probeMethod, probePath;
    for (const [label, M, pathFn, bodyFn, prep] of probes) {
      const row = { probe: label, method: M };
      for (const role of Object.keys(TK)) {
        const id = await mkInvoice(prep);
        const p = pathFn(id);
        probeMethod = M; probePath = p.replace(/\d+/g, (x, i) => x);
        const r = await api(M, p, bodyFn ? bodyFn(id) : undefined, TK[role]);
        row[role] = verdict(r, role);
        if (row[role] === 'ACCEPTED') row[role] += ' ' + r.status;
      }
      out.push(row);
    }
    const roles = Object.keys(TK);
    const pad = s => String(s).padEnd(24);
    console.log(pad('probe') + roles.map(r => pad(r)).join(''));
    for (const row of out) console.log(pad(row.probe) + roles.map(r => pad(row[r])).join(''));
  } catch (e) {
    console.log('AUDIT STOPPED: ' + e.message);
  } finally {
    child.kill(); await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  process.exit(0);
})();

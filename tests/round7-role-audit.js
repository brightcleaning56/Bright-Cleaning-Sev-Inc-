// Round 7 role audit: every role against a matrix of read and write routes on a temporary database.
// For each cell it checks three things, not just the HTTP status:
//  1. Authorization: an allowed role is not refused with 401/403; a denied role gets 401/403.
//  2. Data effect: a refused request leaves the affected tables byte-for-byte unchanged (row digests, read from the database).
//  3. Audit: a refused request by a signed-in role leaves a permission row in the audit log.
// Plus data-exposure checks (fields and rows each role may see), session checks (no token, logged-out token, MFA boundary)
// and audit-history checks (sensitive actions record actor, action and time).
// Expected results are the owner's stated policy (roles.js descriptions and the round 4-6 owner decisions), written here
// independently of the route code so a mismatch is a finding, not a self-fulfilling pass.
// Run: node tests/round7-role-audit.js   (writes a JSON report to AUDIT_OUT when set)
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = ['inspector', 'supervisor', 'sales', 'staff', 'manager', 'owner'];
const ALL = ROLES;
const PW = 'round7-temp-password-1234';
const USERS = { manager: 'manager.r7@brightclean.test', supervisor: 'supervisor.r7@brightclean.test', inspector: 'inspector.r7@brightclean.test', staff: 'staff.r7@brightclean.test', sales: 'sales.r7@brightclean.test' };
const OWNER = 'owner@brightclean.test', OPW = 'owner-password-1234';
const TABLES = ['invoices', 'estimates', 'insurance_certificates', 'estimate_certificates', 'employees', 'customers', 'scopes', 'leads', 'visits', 'expense_bills', 'settings', 'admin_users', 'projects', 'contracts', 'customer_properties'];

const cells = []; // { section, id, desc, role, expected, status, dbChanged, auditRow, verdict, note }
const checks = []; // { section, id, desc, verdict, note }
function record(section, id, desc, verdict, note) { checks.push({ section, id, desc, verdict, note }); console.log(verdict.padEnd(12) + id + ' ' + desc + (note ? '  [' + note + ']' : '')); }

(async () => {
  const PORT = 5100 + Math.floor(Math.random() * 40), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-round7-'));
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
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbq = (sql, ...a) => { const d = new Database(dbFile, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
  const dbw = (sql, ...a) => { const d = new Database(dbFile); try { return d.prepare(sql).run(...a); } finally { d.close(); } };
  const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
  const mint = (email, mfa = true) => { const jti = crypto.randomUUID(); dbw('INSERT INTO admin_sessions(jti,email,created_at,exp) VALUES(?,?,?,?)', jti, email.toLowerCase(), new Date().toISOString(), Math.floor(Date.now() / 1000) + 8 * 3600); return jwt.sign({ role: 'admin', email, tv: 0, mfa, jti }, env.JWT_SECRET, { expiresIn: '8h' }); };
  const digest = () => { const out = {}; for (const t of TABLES) { try { out[t] = require('crypto').createHash('sha1').update(JSON.stringify(dbq('SELECT * FROM ' + t + ' ORDER BY rowid'))).digest('hex'); } catch { out[t] = 'missing'; } } return out; };
  const changed = (a, b) => TABLES.filter(t => a[t] !== b[t]);
  const today = new Date().toISOString().slice(0, 10);
  const report = { started: new Date().toISOString(), cells, checks };
  const out = process.env.AUDIT_OUT;
  let fatal = null;
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, OPW);
    for (const [role, email] of Object.entries(USERS)) {
      const m = await api('POST', '/api/admin/users', { email, name: role + ' R7', password: PW, role }, T);
      if (!(m.status === 200 || m.status === 201)) throw new Error('create ' + role + ': ' + m.status + ' ' + m.text.slice(0, 120));
    }
    const TK = { owner: T, manager: mint(USERS.manager), supervisor: mint(USERS.supervisor, false), inspector: mint(USERS.inspector, false), staff: mint(USERS.staff, false), sales: mint(USERS.sales, false) };
    // ---- seed: isolated test data only ----
    const cust = await api('POST', '/api/admin/customers', { name: 'R7 Customer', company: 'R7 Co', email: 'r7.customer@localhost.test', phone: '5155550144' }, T);
    const custId = cust.data.id || cust.data.customer.id;
    const emp = await api('POST', '/api/admin/employees', { name: 'Crew R7', role: 'Cleaner', phone: '5155550146', email: 'r7.crew@localhost.test', hourly_rate: 21, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, T);
    const empId = emp.data.id || emp.data.employee.id;
    const visit = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'R7 job', date: today, start_time: '08:00', status: 'Scheduled' }, T);
    const visitId = visit.data.id || visit.data.visit.id;
    const est = await api('POST', '/api/admin/estimates', { customer_id: custId, customer_name: 'R7 Customer', company: 'R7 Co', email: 'r7.customer@localhost.test', project_name: 'R7 est', scope: 'R7 scope', area_sqft: 800, use_line_items: 1 }, T);
    const estId = est.data.id || (est.data.estimate && est.data.estimate.id);
    const mgrInv = await api('POST', '/api/admin/invoices', { customer_name: 'R7 mgr invoice', company: 'R7 Co', amount: 200, status: 'Draft' }, TK.manager);
    const mgrInvId = mgrInv.data.id || (mgrInv.data.invoice && mgrInv.data.invoice.id);
    const staffDraft = await api('POST', '/api/admin/invoices', { customer_name: 'R7 staff draft', company: 'R7 Co', amount: 60, status: 'Draft' }, TK.staff);
    const staffDraftId = staffDraft.data.id || (staffDraft.data.invoice && staffDraft.data.invoice.id);
    const seedApproved = await api('POST', '/api/admin/insurance', { holder: 'R7 Approved Co', kind: 'general_liability', carrier: 'R7 Carrier', policy_no: 'R7-POL-APPROVED', expires_on: '2030-06-30', notes: 'R7 note' }, T);
    await api('POST', '/api/admin/insurance/' + seedApproved.data.id + '/approve', {}, T);
    const seedRejected = await api('POST', '/api/admin/insurance', { holder: 'R7 Rejected Co', kind: 'general_liability', carrier: 'R7 Carrier', policy_no: 'R7-POL-REJECTED', expires_on: '2030-06-30' }, T);
    await api('POST', '/api/admin/insurance/' + seedRejected.data.id + '/reject', { note: 'R7 rejected' }, T);
    const apprCert = seedApproved.data.id;
    if (!custId || !empId || !visitId || !estId || !mgrInvId || !staffDraftId || !apprCert) throw new Error('seed incomplete: ' + JSON.stringify({ custId, empId, visitId, estId, mgrInvId, staffDraftId, apprCert }));
    report.seed = { custId, empId, visitId, estId, mgrInvId, staffDraftId, apprCert };

    // Fresh per-call fixtures, created by the owner so the denied roles act on something that exists.
    const freshCert = async () => (await api('POST', '/api/admin/insurance', { holder: 'R7 Fresh ' + crypto.randomUUID().slice(0, 6), kind: 'general_liability', carrier: 'R7', policy_no: 'R7-F', expires_on: '2030-01-01' }, T)).data.id;
    const freshSubmittedDraft = async () => { const d = await api('POST', '/api/admin/invoices', { customer_name: 'R7 returnable', company: 'R7', amount: 30, status: 'Draft' }, TK.staff); const id = d.data.id || d.data.invoice.id; await api('POST', '/api/admin/invoices/' + id + '/submit', {}, TK.staff); return id; };
    const freshCustomer = async () => (await api('POST', '/api/admin/customers', { name: 'R7 deletable', company: 'R7', email: 'r7.del@localhost.test', phone: '5155550188' }, T)).data.id || (await api('POST', '/api/admin/customers', { name: 'R7 deletable2', company: 'R7' }, T)).data.id;

    // ---- authorization matrix ----
    // expected: roles the owner's policy allows. ids are read at call time so fixtures can be fresh.
    const M = [
      // Reads
      { id: 'R01', desc: 'Customer list', m: 'GET', p: () => '/api/admin/customers', exp: ALL },
      { id: 'R02', desc: 'Crew list (employee records)', m: 'GET', p: () => '/api/admin/employees', exp: ['owner', 'manager', 'supervisor', 'staff', 'inspector'] },
      { id: 'R03', desc: 'User list', m: 'GET', p: () => '/api/admin/users', exp: ['owner', 'manager'] },
      { id: 'R04', desc: 'Invoice list', m: 'GET', p: () => '/api/admin/invoices', exp: ['owner', 'manager', 'staff'] },
      { id: 'R05', desc: 'Finance report', m: 'GET', p: () => '/api/admin/reports/finance?from=2000-01-01&to=2100-12-31', exp: ['owner', 'manager'] },
      { id: 'R06', desc: 'Activity log', m: 'GET', p: () => '/api/admin/audit-log', exp: ['owner', 'manager', 'staff'] },
      { id: 'R07', desc: 'Company insurance list', m: 'GET', p: () => '/api/admin/insurance', exp: ['owner', 'manager'] },
      { id: 'R08', desc: 'Approved certificate list (attach picker)', m: 'GET', p: () => '/api/admin/insurance/approved', exp: ['owner', 'manager', 'sales'] },
      { id: 'R09', desc: 'Payroll export', m: 'GET', p: () => '/api/admin/exports/payroll/summary?from=2000-01-01&to=2100-12-31', exp: ['owner', 'manager'] },
      { id: 'R10', desc: 'Company settings', m: 'GET', p: () => '/api/admin/settings', exp: ['owner', 'manager'] },
      { id: 'R11', desc: 'Backups list', m: 'GET', p: () => '/api/admin/backups', exp: ['owner'] },
      { id: 'R12', desc: 'Security events', m: 'GET', p: () => '/api/admin/security', exp: ['owner'] },
      { id: 'R13', desc: 'Ledger trial balance', m: 'GET', p: () => '/api/admin/ledger/trial-balance', exp: ['owner', 'manager'] },
      { id: 'R14', desc: 'Estimate list', m: 'GET', p: () => '/api/admin/estimates', exp: ['owner', 'manager', 'sales', 'staff'] },
      { id: 'R15', desc: 'Crew availability for a job', m: 'GET', p: () => '/api/admin/dispatch/visits/' + visitId + '/candidates', exp: ['owner', 'manager', 'supervisor', 'inspector'] },
      { id: 'R16', desc: 'Quality report', m: 'GET', p: () => '/api/admin/qc/report', exp: ['owner', 'manager', 'supervisor', 'inspector'] },
      { id: 'R17', desc: 'Dashboard', m: 'GET', p: () => '/api/admin/dashboard', exp: ['owner', 'manager', 'staff'] },
      { id: 'R18', desc: 'Project list', m: 'GET', p: () => '/api/admin/projects', exp: ['owner', 'manager', 'supervisor', 'sales', 'staff'] },
      { id: 'R19', desc: 'Contract list', m: 'GET', p: () => '/api/admin/contracts', exp: ['owner', 'manager', 'sales', 'staff'] },
      { id: 'R20', desc: 'Expense bills', m: 'GET', p: () => '/api/admin/expenses', exp: ['owner', 'manager'] },
      { id: 'R21', desc: 'Lead list', m: 'GET', p: () => '/api/admin/leads', exp: ['owner', 'manager', 'sales', 'staff'] },
      { id: 'R22', desc: 'Call list', m: 'GET', p: () => '/api/admin/calls', exp: ['owner', 'manager', 'supervisor', 'sales', 'staff'] },
      { id: 'R23', desc: 'Financial summary', m: 'GET', p: () => '/api/admin/financial-summary', exp: ['owner', 'manager'] },
      // Writes (each allowed role's write is the last call for its endpoint; denied roles run first)
      { id: 'W01', desc: 'Create invoice draft', m: 'POST', p: () => '/api/admin/invoices', b: () => ({ customer_name: 'R7 new', company: 'R7', amount: 11, status: 'Draft' }), exp: ['owner', 'manager', 'staff'], table: 'invoices' },
      { id: 'W02', desc: 'Edit manager-created invoice amount', m: 'PATCH', p: () => '/api/admin/invoices/' + mgrInvId, b: () => ({ amount: 999 }), exp: ['owner', 'manager'], table: 'invoices' },
      { id: 'W03', desc: 'Return a submitted draft for correction', m: 'POST', pf: async () => { const id = await freshSubmittedDraft(); return { id }; }, p: f => '/api/admin/invoices/' + f.id + '/return', b: () => ({ note: 'R7 correction' }), exp: ['owner', 'manager'], table: 'invoices' },
      { id: 'W04', desc: 'Void an invoice (reason)', m: 'POST', p: () => '/api/admin/invoices/' + staffDraftId + '/void-reason', b: () => ({ reason: 'R7 void' }), exp: ['owner', 'manager'], table: 'invoices' },
      { id: 'W05', desc: 'Record an invoice payment', m: 'POST', p: () => '/api/admin/invoices/' + mgrInvId + '/payment', b: () => ({ amount: 1, method: 'check' }), exp: ['owner', 'manager'], table: 'invoices' },
      { id: 'W06', desc: 'Create insurance certificate', m: 'POST', p: () => '/api/admin/insurance', b: () => ({ holder: 'R7 New Co', kind: 'general_liability', carrier: 'R7', policy_no: 'R7-NEW', expires_on: '2030-01-01' }), exp: ['owner', 'manager'], table: 'insurance_certificates' },
      { id: 'W07', desc: 'Approve a pending certificate', m: 'POST', pf: async () => ({ id: await freshCert() }), p: f => '/api/admin/insurance/' + f.id + '/approve', exp: ['owner', 'manager'], table: 'insurance_certificates' },
      { id: 'W08', desc: 'Reject a pending certificate', m: 'POST', pf: async () => ({ id: await freshCert() }), p: f => '/api/admin/insurance/' + f.id + '/reject', b: () => ({ note: 'R7 reject' }), exp: ['owner', 'manager'], table: 'insurance_certificates' },
      { id: 'W09', desc: 'Delete a certificate', m: 'DELETE', pf: async () => ({ id: await freshCert() }), p: f => '/api/admin/insurance/' + f.id, exp: ['owner', 'manager'], table: 'insurance_certificates' },
      { id: 'W10', desc: 'Attach approved certificate to estimate', m: 'POST', p: () => '/api/admin/estimates/' + estId + '/insurance/' + apprCert, exp: ['owner', 'manager', 'sales'], table: 'estimate_certificates' },
      { id: 'W11', desc: 'Change estimate insurance requirements', m: 'PUT', p: () => '/api/admin/estimates/' + estId + '/insurance', b: () => ({ required: ['general_liability'] }), exp: ['owner', 'manager'], table: 'estimates' },
      { id: 'W12', desc: 'Create customer', m: 'POST', p: () => '/api/admin/customers', b: () => ({ name: 'R7 made', company: 'R7', email: 'r7.made@localhost.test' }), exp: ['owner', 'manager', 'supervisor', 'sales', 'staff'], table: 'customers' },
      { id: 'W13', desc: 'Permanently delete a customer (owner only; managers archive instead)', m: 'DELETE', pf: async () => ({ id: await freshCustomer() }), p: f => '/api/admin/customers/' + f.id, b: () => ({ confirm: 'R7 deletable' }), exp: ['owner'], table: 'customers' },
      { id: 'W26', desc: 'Archive a customer with a reason', m: 'POST', pf: async () => ({ id: await freshCustomer() }), p: f => '/api/admin/customers/' + f.id + '/archive', b: () => ({ reason: 'R7 audit archive' }), exp: ['owner', 'manager'], table: 'customers' },
      { id: 'W14', desc: 'Change crew hourly rate (pay field)', m: 'PATCH', p: () => '/api/admin/employees/' + empId, b: () => ({ hourly_rate: 55 }), exp: ['owner'], table: 'employees' },
      { id: 'W15', desc: 'Assign crew to a job', m: 'POST', p: () => '/api/admin/dispatch/visits/' + visitId + '/crew', b: () => ({ employee_id: empId }), exp: ['owner', 'manager', 'supervisor'], table: 'visit_crew' },
      { id: 'W16', desc: 'Change pricebook (add scope item)', m: 'POST', p: () => '/api/admin/scopes', b: () => ({ name: 'R7 item', category: 'R7', price: 10 }), exp: ['owner', 'manager'], table: 'scopes' },
      { id: 'W17', desc: 'Change company settings', m: 'PUT', p: () => '/api/admin/settings', b: () => ({ r7_probe: '1' }), exp: ['owner', 'manager'], table: 'settings' },
      { id: 'W18', desc: 'Create a user', m: 'POST', p: () => '/api/admin/users', b: () => ({ email: 'r7.created@localhost.test', name: 'R7 created', password: PW, role: 'staff' }), exp: ['owner'], table: 'admin_users' },
      { id: 'W19', desc: 'Create a backup', m: 'POST', p: () => '/api/admin/backups', b: () => ({}), exp: ['owner'], table: null },
      { id: 'W20', desc: 'Create a bill (expense)', m: 'POST', p: () => '/api/admin/expenses', b: () => ({ vendor: 'R7 vendor', amount: 12, date: today, category: 'Supplies', description: 'R7' }), exp: ['owner', 'manager'], table: 'expense_bills' },
      { id: 'W21', desc: 'Create a lead', m: 'POST', p: () => '/api/admin/leads', b: () => ({ name: 'R7 lead', phone: '5155550123', email: 'r7.lead@localhost.test', source: 'Test' }), exp: ['owner', 'manager', 'sales', 'staff'], table: 'leads' },
      { id: 'W22', desc: 'Send an invoice to a customer', m: 'POST', p: () => '/api/admin/invoices/' + mgrInvId + '/send', b: () => ({}), exp: ['owner', 'manager'], table: 'invoices' },
      { id: 'W23', desc: 'Change invoice billing recipients', m: 'POST', p: () => '/api/admin/invoices/' + mgrInvId + '/recipients', b: () => ({ recipients: 'x@localhost.test' }), exp: ['owner', 'manager'], table: 'invoices' },
    ];
    // Roles run denied-first; the owner (or the allowed write) runs last so state changes do not hide a denied call.
    const order = ['inspector', 'supervisor', 'sales', 'staff', 'manager', 'owner'];
    for (const ep of M) {
      for (const role of order) {
        const exp = ep.exp.includes(role);
        const tok = TK[role];
        const f = ep.pf ? await ep.pf() : {};
        const pathNow = ep.p(f);
        const body = ep.b ? ep.b() : undefined;
        const before = digest();
        const r = await api(ep.m, pathNow, body, tok);
        const after = digest();
        const dbChanged = changed(before, after);
        let auditRow = null;
        if (!exp && role !== 'owner') {
          const rows = dbq("SELECT COUNT(*) n FROM audit_log WHERE actor=? AND action LIKE 'permission%'", USERS[role] || '');
          auditRow = rows[0].n > 0;
        }
        let verdict;
        if (exp) {
          if (r.status === 401 || r.status === 403) verdict = 'FAIL';
          else if (r.status >= 500) verdict = 'FAIL';
          else if (r.status === 404) verdict = 'NOT TESTED';
          else verdict = 'PASS';
        } else {
          if (r.status !== 401 && r.status !== 403) verdict = 'FAIL';
          else if (dbChanged.length) verdict = 'FAIL';
          else if (auditRow === false) verdict = 'PARTIAL';
          else verdict = 'PASS';
        }
        const note = [exp ? 'allowed' : 'denied', 'status ' + r.status, r.data && r.data.error ? 'error: ' + String(r.data.error).slice(0, 120) : '', dbChanged.length ? 'changed ' + dbChanged.join(',') : '', auditRow === false ? 'no permission audit row' : ''].filter(Boolean).join('; ');
        cells.push({ section: 'matrix', id: ep.id, desc: ep.desc, role, expected: exp ? 'allowed' : 'denied', status: r.status, dbChanged, auditRow, verdict, note });
        if (verdict !== 'PASS') console.log(verdict.padEnd(12) + ep.id + ' ' + role.padEnd(10) + ' ' + ep.desc + ' -> ' + note);
      }
    }
    console.log('matrix cells: ' + cells.length + ', PASS ' + cells.filter(c => c.verdict === 'PASS').length);

    // ---- data exposure ----
    const emps = await api('GET', '/api/admin/employees', undefined, TK.supervisor);
    const empRows = Array.isArray(emps.data) ? emps.data : (emps.data.employees || []);
    record('exposure', 'E01', 'Supervisor cannot read crew pay rate in the crew list', empRows.some(r => r.hourly_rate !== undefined) ? 'FAIL' : 'PASS', empRows.some(r => r.hourly_rate !== undefined) ? 'hourly_rate visible to supervisor' : '');
    const emps4 = await api('GET', '/api/admin/employees', undefined, TK.manager);
    const empRows4 = Array.isArray(emps4.data) ? emps4.data : (emps4.data.employees || []);
    const e7 = empRows4.some(r => r.hourly_rate !== undefined) && empRows4.every(r => r.payroll_id === undefined); record('exposure', 'E07', 'Manager sees pay rate and hours limit, not the payroll number (round 7, R7-02)', e7 ? 'PASS' : 'FAIL', e7 ? '' : 'manager pay view does not match R7-02');
    const emps2 = await api('GET', '/api/admin/employees', undefined, TK.staff);
    const empRows2 = Array.isArray(emps2.data) ? emps2.data : (emps2.data.employees || []);
    record('exposure', 'E02', 'Office staff cannot read crew pay rate in the crew list', empRows2.some(r => r.hourly_rate !== undefined) ? 'FAIL' : 'PASS', empRows2.some(r => r.hourly_rate !== undefined) ? 'hourly_rate visible to staff' : '');
    const emps3 = await api('GET', '/api/admin/employees', undefined, TK.inspector);
    const empRows3 = Array.isArray(emps3.data) ? emps3.data : (emps3.data.employees || []);
    record('exposure', 'E03', 'Inspector cannot read crew pay rate in the crew list', empRows3.some(r => r.hourly_rate !== undefined) ? 'FAIL' : 'PASS', empRows3.some(r => r.hourly_rate !== undefined) ? 'hourly_rate visible to inspector' : '');
    const inv = await api('GET', '/api/admin/invoices', undefined, TK.staff);
    const invRows = Array.isArray(inv.data) ? inv.data : (inv.data.invoices || []);
    const foreign = invRows.filter(r => String(r.created_by || '').toLowerCase() !== USERS.staff);
    record('exposure', 'E04', 'Office staff invoice list holds only drafts they created', foreign.length || invRows.some(r => r.status !== 'Draft') ? 'FAIL' : 'PASS', foreign.length ? foreign.length + ' foreign rows' : '');
    const appr = await api('GET', '/api/admin/insurance/approved', undefined, TK.sales);
    const apprRows = Array.isArray(appr.data) ? appr.data : (appr.data.certificates || appr.data.rows || []);
    const leak = apprRows.filter(r => r.policy_no !== undefined || r.carrier !== undefined || r.notes !== undefined);
    record('exposure', 'E05', 'Sales certificate picker hides policy numbers, carriers and notes', leak.length ? 'FAIL' : 'PASS', leak.length ? 'fields exposed' : '');
    const aud = await api('GET', '/api/admin/audit-log', undefined, TK.staff);
    const audRows = Array.isArray(aud.data) ? aud.data : (aud.data.events || aud.data.rows || []);
    const ownerSettingsRows = audRows.filter(r => r.actor === OWNER && /settings|user|backup/i.test(String(r.entity || '')));
    record('exposure', 'E06', 'Office staff activity log hides owner settings, user and backup entries', ownerSettingsRows.length ? 'FAIL' : 'PASS', ownerSettingsRows.length ? ownerSettingsRows.length + ' rows' : '');

    // ---- session enforcement ----
    const noTok = await api('GET', '/api/admin/customers', undefined, undefined);
    record('session', 'S01', 'Request with no session is refused', noTok.status === 401 ? 'PASS' : 'FAIL', 'status ' + noTok.status);
    const bad = await api('GET', '/api/admin/customers', undefined, 'not-a-token');
    record('session', 'S02', 'Malformed token is refused', bad.status === 401 ? 'PASS' : 'FAIL', 'status ' + bad.status);
    const mgrNoMfa = mint(USERS.manager, false);
    const noMfa = await api('GET', '/api/admin/customers', undefined, mgrNoMfa);
    record('session', 'S03', 'Manager session without a second factor is refused (MFA boundary)', noMfa.status === 401 || noMfa.status === 403 ? 'PASS' : 'FAIL', 'status ' + noMfa.status);
    const stTok = mint(USERS.staff, false);
    const pre = await api('GET', '/api/admin/customers', undefined, stTok);
    await api('POST', '/api/admin/logout', {}, stTok);
    const post = await api('GET', '/api/admin/customers', undefined, stTok);
    record('session', 'S04', 'Signed-out session cannot be reused', pre.status < 300 && (post.status === 401 || post.status === 403) ? 'PASS' : 'FAIL', 'before ' + pre.status + ', after ' + post.status);

    // ---- audit history for sensitive actions ----
    const acts = dbq("SELECT action, actor, created_at, details FROM audit_log WHERE action IN ('approved certificate','rejected certificate','attached certificate','removed certificate','returned draft for correction','submitted draft for review','created bill','deleted customer','created user','changed role','created backup') ORDER BY id");
    const need = ['approved certificate', 'rejected certificate', 'attached certificate', 'returned draft for correction', 'submitted draft for review'];
    const missingActs = need.filter(a => !acts.some(r => r.action === a));
    record('audit', 'A01', 'Certificate and draft workflow actions are recorded', missingActs.length ? 'FAIL' : 'PASS', missingActs.length ? 'missing: ' + missingActs.join(', ') : acts.length + ' rows');
    const badAud = acts.filter(r => !r.actor || !r.created_at);
    record('audit', 'A02', 'Recorded actions carry an actor and a timestamp', badAud.length ? 'FAIL' : 'PASS', badAud.length ? badAud.length + ' rows without actor or time' : '');
    // Old and new values: a sensitive field change should record what it was and what it became.
    const payRows = dbq("SELECT details FROM audit_log WHERE actor=? AND entity IN ('employees','employee') ORDER BY id DESC LIMIT 20", OWNER).map(r => String(r.details || ''));
    const payOld = payRows.some(d => d.includes('21') && d.includes('55'));
    record('audit', 'A03', 'Owner changes to crew pay rate record the old and new value', payOld ? 'PASS' : 'FAIL', payOld ? '' : 'no old/new values in audit detail: ' + (payRows[0] || 'no pay-rate row').slice(0, 160));
    const invAudit = dbq("SELECT details FROM audit_log WHERE entity='invoice' AND action='updated' ORDER BY id DESC LIMIT 40").map(r => String(r.details || ''));
    const invOld = invAudit.some(d => d.includes("200") && d.includes("999"));
    record('audit', 'A04', 'Invoice amount change (manager edit) records the old and new value', invOld ? 'PASS' : 'FAIL', invOld ? '' : 'no old/new values in audit detail: ' + (invAudit[0] || "no invoice row").slice(0, 160));
  } catch (e) {
    fatal = e.message;
    console.log('FATAL ' + e.message);
  } finally {
    child.kill(); await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const tally = arr => arr.reduce((o, x) => (o[x] = (o[x] || 0) + 1, o), {});
  report.fatal = fatal;
  report.summary = { cells: tally(cells.map(c => c.verdict)), checks: tally(checks.map(c => c.verdict)) };
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log('\nround-7 summary: cells ' + JSON.stringify(report.summary.cells) + ', checks ' + JSON.stringify(report.summary.checks) + (fatal ? ', FATAL' : ''));
  const failed = cells.some(c => c.verdict === 'FAIL') || checks.some(c => c.verdict === 'FAIL');
  process.exit(fatal || failed ? 1 : 0);
})();

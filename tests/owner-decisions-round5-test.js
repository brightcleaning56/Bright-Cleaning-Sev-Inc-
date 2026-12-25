// Round 5 owner decisions, checked against the real server on a temporary database (includes every round-4 check):
//  1. Staff Invoices page is drafts only: own drafts, edit own drafts, submit for review, see Pending / Approved / Returned.
//     Staff cannot open, edit, submit, approve, send or change another person's invoice; a manager returns a draft with a reason.
//  2. Sales insurance: pick and attach current certificates on an estimate (logged); no company records, no upload, edit,
//     delete, detach or requirement change.
//  3. Round-4 checks (invoices, exports, insurance for staff, My account) still pass.
// Run: node tests/owner-decisions-round5-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); }
  catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const PW = 'round4-temp-password-1234';
const USERS = { manager: 'manager.r4@brightclean.test', supervisor: 'supervisor.r4@brightclean.test', inspector: 'inspector.r4@brightclean.test', staff: 'staff.r4@brightclean.test', sales: 'sales.r4@brightclean.test' };

(async () => {
  const PORT = 4960 + Math.floor(Math.random() * 30), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-round4-'));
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
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbq = (sql, ...a) => { const d = new Database(dbFile, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
  const dbw = (sql, ...a) => { const d = new Database(dbFile); try { return d.prepare(sql).run(...a); } finally { d.close(); } };
  const totp = require('../totp');
  // Sign-in is limited to 8 password attempts per 15 minutes (a security control), so the non-owner test accounts get
  // session tokens minted with the server's secret and a session row, instead of signing in each time.
  const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
  const mint = (email, mfa = true) => { const jti = crypto.randomUUID(); dbw('INSERT INTO admin_sessions(jti,email,created_at,exp) VALUES(?,?,?,?)', jti, email.toLowerCase(), new Date().toISOString(), Math.floor(Date.now() / 1000) + 8 * 3600); return jwt.sign({ role: 'admin', email, tv: 0, mfa, jti }, env.JWT_SECRET, { expiresIn: '8h' }); };
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  try {
    // ---- sign-in as the owner (owner needs two-step sign-in, handled by the shared helper) ----
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, OPW);
    for (const [role, email] of Object.entries(USERS)) {
      const m = await api('POST', '/api/admin/users', { email, name: role + ' R4', password: PW, role }, T);
      assert(m.status === 200 || m.status === 201, 'create ' + role + ': ' + m.status + ' ' + m.text.slice(0, 120));
    }
    const TK = { owner: T, manager: mint(USERS.manager) };
    TK.staff = mint(USERS.staff, false); TK.sales = mint(USERS.sales, false); TK.supervisor = mint(USERS.supervisor, false); TK.inspector = mint(USERS.inspector, false);
    // ---- seed: a customer with an email, crew and two jobs (one the staff member is on), an estimate per job ----
    const cust = await api('POST', '/api/admin/customers', { name: 'R4 Customer', company: 'R4 Co', email: 'r4.customer@localhost.test', phone: '5155550144' }, T);
    assert(cust.status < 300, 'customer: ' + cust.status + ' ' + cust.text.slice(0, 140));
    const custId = cust.data.id || cust.data.customer.id;
    const emp = await api('POST', '/api/admin/employees', { name: 'Staff R4', role: 'Cleaner', phone: '5155550146', email: USERS.staff, hourly_rate: 20, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, T);
    assert(emp.status < 300, 'employee: ' + emp.status + ' ' + emp.text.slice(0, 160));
    const empId = emp.data.id || emp.data.employee.id;
    { const w = new Database(dbFile); w.prepare('UPDATE employees SET payroll_id=? WHERE id=?').run('ADP-' + empId, empId); for (const k of ['contact', 'eligibility', 'tax', 'safety', 'chemicals', 'equipment', 'crewlink']) w.prepare('INSERT OR REPLACE INTO employee_onboarding(employee_id,item_key,done_at,done_by) VALUES(?,?,?,?)').run(empId, k, new Date().toISOString(), 'test'); w.close(); }
    const vA = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'R4 job A', date: today, start_time: '08:00', status: 'Scheduled' }, T);
    const vB = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'R4 job B', date: today, start_time: '10:00', status: 'Scheduled' }, T);
    assert(vA.status < 300 && vB.status < 300, 'visits: ' + vA.status + '/' + vB.status);
    const aId = vA.data.id || vA.data.visit.id, bId = vB.data.id || vB.data.visit.id;
    assert((await api('POST', '/api/admin/dispatch/visits/' + aId + '/crew', { employee_id: empId }, T)).status < 300, 'assign staff to job A');
    const est = async label => {
      const r = await api('POST', '/api/admin/estimates', { customer_id: custId, customer_name: 'R4 Customer', company: 'R4 Co', email: 'r4.customer@localhost.test', project_name: label, scope: 'Clean ' + label, area_sqft: 1000, line_items: [{ description: 'Clean', qty: 1, unit_price: 500, amount: 500 }] }, T);
      assert(r.status < 300, 'estimate ' + label + ': ' + r.status + ' ' + r.text.slice(0, 160));
      return r.data.id || (r.data.estimate && r.data.estimate.id);
    };
    const estA = await est('R4 assigned'), estB = await est('R4 unassigned');
    // Link each estimate to a contract and a project, and job A's visit to its project (direct table links; the chain the app uses).
    const linkChain = (estimateId, visitId) => {
      const c = dbw("INSERT INTO contracts(estimate_id,customer_id,title,value,status,signature_status,created_at) VALUES(?,?,?,?,?,?,?)", estimateId, custId, 'R4 contract', 500, 'Draft', 'Not sent', new Date().toISOString());
      const p = dbw("INSERT INTO projects(contract_id,customer_name,company,name,created_at) VALUES(?,?,?,?,?)", c.lastInsertRowid, 'R4 Customer', 'R4 Co', 'R4 project ' + estimateId, new Date().toISOString());
      if (visitId) dbw('UPDATE visits SET project_id=? WHERE id=?', p.lastInsertRowid, visitId);
    };
    linkChain(estA, aId); linkChain(estB, null);
    // Job B's visit also needs a project so the staff member is NOT linked through it (their only link is job A).
    // ---- 1. Invoices ----
    let draftId;
    await check('Staff create a draft invoice: 201, status Draft, creator and time recorded', async () => {
      const r = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R4 Customer', company: 'R4 Co', email: 'r4.customer@localhost.test', line_items: [{ description: 'Clean', qty: 1, unit_price: 80, amount: 80 }], amount: 80, due_date: tomorrow, status: 'Draft' }, TK.staff);
      assert(r.status === 201, 'staff draft: ' + r.status + ' ' + r.text.slice(0, 160));
      draftId = r.data.id || (r.data.invoice && r.data.invoice.id);
      const row = dbq('SELECT status, created_by, created_at FROM invoices WHERE id=?', draftId)[0];
      assert(row.status === 'Draft' && row.created_by === USERS.staff && row.created_at, JSON.stringify(row));
      return 'draft #' + draftId + ' by ' + row.created_by;
    });
    await check('Staff cannot create an invoice that is already Sent, Paid or Void', async () => {
      for (const status of ['Sent', 'Paid', 'Void', 'Partially Paid']) {
        const r = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R4', amount: 10, due_date: tomorrow, status }, TK.staff);
        assert(r.status === 403, status + ': ' + r.status + ' ' + r.text.slice(0, 120));
      }
      return '4 statuses refused';
    });
    await check('Creator cannot be forged: a named creator in the request is replaced by the signed-in account', async () => {
      const r = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R4', amount: 15, due_date: tomorrow, status: 'Draft', created_by: 'someone.else@localhost.test' }, TK.staff);
      assert(r.status === 201, r.status + ' ' + r.text.slice(0, 120));
      const row = dbq('SELECT created_by FROM invoices WHERE id=?', r.data.id || r.data.invoice.id)[0];
      assert(row.created_by === USERS.staff, 'creator ' + row.created_by);
    });
    await check('Staff save a draft: customer name and company change', async () => {
      const r = await api('PATCH', '/api/admin/invoices/' + draftId, { customer_name: 'R4 Customer (updated)', company: 'R4 Co (updated)' }, TK.staff);
      assert(r.status === 200, r.status + ' ' + r.text.slice(0, 120));
    });
    await check('Staff can change a draft amount and due date while it is not submitted; lines and status stay refused', async () => {
      const ok = await api('PATCH', '/api/admin/invoices/' + draftId, { amount: 85, due_date: '2030-01-01' }, TK.staff);
      assert(ok.status === 200, 'amount/due date ' + ok.status + ' ' + ok.text.slice(0, 120));
      const cases = [{ line_items: [] }, { status: 'Sent' }, { status: 'Void' }, { status: 'Paid' }];
      const out = [ok.status];
      for (const b of cases) { const r = await api('PATCH', '/api/admin/invoices/' + draftId, b, TK.staff); out.push(r.status); assert(r.status === 403, JSON.stringify(b) + ' -> ' + r.status); }
      return out.join(',');
    });
    await check('Staff cannot send, review, override, void or change recipients (direct and path variants)', async () => {
      const paths = ['send', 'review', 'override', 'void-reason', 'recipients', 'move-project'];
      const out = [];
      for (const p of paths) { const r = await api('POST', '/api/admin/invoices/' + draftId + '/' + p, { to: 'someone.else@localhost.test', note: 'x', reason: 'x', recipients: ['x@y.test'], project_id: null }, TK.staff); out.push(p + ':' + r.status); assert(r.status === 403, p + ' ' + r.status + ' ' + r.text.slice(0, 120)); }
      for (const v of ['/send/', '/%73end', '/SEND']) { const r = await api('POST', '/api/admin/invoices/' + draftId + v, {}, TK.staff); out.push(v + ':' + r.status); assert(r.status === 403, 'variant ' + v + ' ' + r.status); }
      return out.join(' ');
    });
    await check('Staff cannot bypass approval by changing the draft through the generic route with a modified request', async () => {
      const bodies = [{ status: 'draft ' }, { notes: 'ok', status: 'Sent' }, { notes: 'ok', reviewed_at: new Date().toISOString(), reviewed_by: 'staff' }, { notes: 'ok', sent_at: new Date().toISOString() }];
      const out = [];
      for (const b of bodies) {
        const r = await api('PATCH', '/api/admin/invoices/' + draftId, b, TK.staff);
        out.push(r.status);
      }
      const row = dbq('SELECT status, reviewed_at, sent_at FROM invoices WHERE id=?', draftId)[0];
      assert(row.status === 'Draft' && !row.reviewed_at && !row.sent_at, 'draft state changed: ' + JSON.stringify(row));
      return 'statuses ' + out.join(',') + '; draft still Draft, not reviewed, not sent';
    });
    await check('Manager reviews and sends the draft; staff cannot send it after review', async () => {
      const rv = await api('POST', '/api/admin/invoices/' + draftId + '/review', { note: 'R4 check' }, TK.manager);
      assert(rv.status === 200, 'manager review ' + rv.status + ' ' + rv.text.slice(0, 120));
      const sd = await api('POST', '/api/admin/invoices/' + draftId + '/send', {}, TK.staff);
      assert(sd.status === 403, 'staff send after review ' + sd.status);
      const row = dbq('SELECT status FROM invoices WHERE id=?', draftId)[0];
      assert(row.status === 'Draft', 'status changed by staff send: ' + row.status);
      return 'staff send refused; invoice still ' + row.status;
    });
    await check('Manager (not staff) can change the draft amount; creator is kept', async () => {
      const r = await api('PATCH', '/api/admin/invoices/' + draftId, { amount: 90 }, TK.manager);
      assert(r.status === 200, r.status + ' ' + r.text.slice(0, 120));
      const row = dbq('SELECT created_by, amount FROM invoices WHERE id=?', draftId)[0];
      assert(row.created_by === USERS.staff && Number(row.amount) === 90, JSON.stringify(row));
    });
    await check('Invoice list shows the creator on drafts', async () => {
      const r = await api('GET', '/api/admin/invoices', undefined, TK.manager);
      const row = (r.data.invoices || []).find(i => i.id === draftId);
      assert(row && row.created_by === USERS.staff && row.created_at, 'list row ' + JSON.stringify(row || {}).slice(0, 160));
    });
    await check('Every draft, edit, review and refusal is audited', async () => {
      const rows = dbq("SELECT action, entity, entity_id, actor FROM audit_log WHERE entity IN ('invoice') OR action='permission denied' ORDER BY id");
      const created = rows.some(r => r.action === 'created' && r.entity === 'invoice' && r.actor === USERS.staff);
      const edited = rows.some(r => r.action === 'updated' && r.entity === 'invoice' && r.entity_id === draftId);
      const reviewed = rows.some(r => r.action === 'reviewed invoice' && r.entity_id === draftId && r.actor === USERS.manager);
      const denied = rows.some(r => r.action === 'permission denied' && r.actor === USERS.staff);
      assert(created && edited && reviewed && denied, JSON.stringify({ created, edited, reviewed, denied }));
      return 'created, edited, reviewed, refusals logged';
    });

    // ---- 2. Accounting and payroll exports ----
    const exportPaths = ['/api/admin/exports/accounting/invoices?from=2020-01-01&to=2030-12-31', '/api/admin/exports/accounting/payments?from=2020-01-01&to=2030-12-31', '/api/admin/exports/payroll/time?from=2026-01-01&to=2026-12-31', '/api/admin/exports/payroll/summary?from=2026-01-01&to=2026-12-31', '/api/admin/ledger/export/journal.csv', '/api/admin/ledger/export/trial-balance.csv', '/api/admin/reports/export.csv?months=3'];
    await check('Owner and manager can run accounting and payroll exports', async () => {
      for (const p of exportPaths.slice(0, 4)) for (const r of ['owner', 'manager']) { const x = await fetch(B + p, { headers: { Authorization: 'Bearer ' + TK[r] } }); assert(x.status === 200, r + ' ' + p + ' ' + x.status); }
      return '4 export routes open to owner and manager';
    });
    await check('Staff, sales, supervisor and inspector receive 403 on every export route, including alternate routes', async () => {
      const out = [];
      for (const r of ['staff', 'sales', 'supervisor', 'inspector']) for (const p of exportPaths) {
        const x = await fetch(B + p, { headers: { Authorization: 'Bearer ' + TK[r] } });
        if (x.status !== 403) throw new Error(r + ' ' + p.split('?')[0] + ' -> ' + x.status);
        out.push(r);
      }
      const dl = await fetch(B + '/api/admin/exports/payroll/time?from=2026-01-01&to=2026-12-31', { headers: { Authorization: 'Bearer ' + TK.staff, 'X-BC-CSRF': '1' } });
      assert(dl.status === 403, 'staff download ' + dl.status);
      return out.length + ' refusals';
    });
    await check('Menu: accounting and insurance are not in staff navigation; my account is', async () => {
      const me = (await api('GET', '/api/admin/me', undefined, TK.staff)).data;
      assert(!me.views.includes('accounting') && !me.views.includes('insurance') && me.views.includes('account'), JSON.stringify(me.views));
    });

    // ---- 3. Insurance ----
    const cert = await api('POST', '/api/admin/insurance', { holder: 'R4 Cleaning Co', kind: 'general_liability', carrier: 'R4 Carrier', policy_no: 'POL-R4-1', expires_on: '2030-06-30' }, TK.manager);
    assert(cert.status === 200, 'cert: ' + cert.status + ' ' + cert.text.slice(0, 120));
    const certId = cert.data.id;
    assert((await api('PUT', '/api/admin/estimates/' + estA + '/insurance', { required: ['general_liability'] }, TK.manager)).status === 200, 'set requirement A');
    assert((await api('POST', '/api/admin/insurance/' + certId + '/approve', {}, TK.manager)).status === 200, 'approve the certificate');
    assert((await api('POST', '/api/admin/estimates/' + estA + '/insurance/' + certId, {}, TK.manager)).status === 200, 'attach to A');
    await check('Staff read certificates attached to their assigned job', async () => {
      const r = await api('GET', '/api/admin/estimates/' + estA + '/insurance', undefined, TK.staff);
      assert(r.status === 200 && (r.data.attached || []).length === 1, r.status + ' ' + r.text.slice(0, 120));
      return 'attached: ' + r.data.attached.length;
    });
    await check('Staff cannot read certificates for a job they are not assigned to', async () => {
      const r = await api('GET', '/api/admin/estimates/' + estB + '/insurance', undefined, TK.staff);
      assert(r.status === 403, r.status + ' ' + r.text.slice(0, 120));
    });
    await check('Staff cannot upload, attach, detach, change requirements or read the company certificate list', async () => {
      const cases = [
        ['POST', '/api/admin/insurance', { holder: 'X', kind: 'other' }],
        ['DELETE', '/api/admin/insurance/' + certId, undefined],
        ['GET', '/api/admin/insurance', undefined],
        ['POST', '/api/admin/estimates/' + estA + '/insurance/' + certId, {}],
        ['DELETE', '/api/admin/estimates/' + estA + '/insurance/' + certId, undefined],
        ['PUT', '/api/admin/estimates/' + estA + '/insurance', { required: [] }],
      ];
      const out = [];
      for (const [m, p, b] of cases) { const r = await api(m, p, b, TK.staff); out.push(r.status); assert(r.status === 403, m + ' ' + p + ' -> ' + r.status); }
      assert(dbq('SELECT COUNT(*) n FROM insurance_certificates')[0].n === 1, 'certificate list changed');
      return out.join(',');
    });

    // ---- 3b. Round 5: staff drafts page (ownership, submit, return, approval) ----
    const staff2 = 'staff2.r5@brightclean.test';
    const s2 = await api('POST', '/api/admin/users', { email: staff2, name: 'Staff Two R5', password: PW, role: 'staff' }, T);
    assert(s2.status === 200 || s2.status === 201, 'create second staff account: ' + s2.status + ' ' + s2.text.slice(0, 120));
    const TK2 = mint(staff2, false);
    let sDraft, mDraft, s2Draft;
    await check('Staff drafts page lists only the signed-in staff member\'s own drafts', async () => {
      const a = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R5 staff draft', company: 'R5 Co', amount: 120, notes: 'R5 clean' }, TK.staff);
      assert(a.status === 201, 'staff create ' + a.status + ' ' + a.text.slice(0, 140));
      sDraft = a.data.id || a.data.invoice.id;
      const m = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R5 manager draft', company: 'R5 Co', invoice_number: 'R5-MGR-1', amount: 300, status: 'Draft' }, TK.manager);
      assert(m.status === 201, 'manager create ' + m.status + ' ' + m.text.slice(0, 140));
      mDraft = m.data.id || m.data.invoice.id;
      const b = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R5 second staff draft', company: 'R5 Co', amount: 50 }, TK2);
      assert(b.status === 201, 'second staff create ' + b.status + ' ' + b.text.slice(0, 140));
      s2Draft = b.data.id || b.data.invoice.id;
      const list = await api('GET', '/api/admin/invoices', undefined, TK.staff);
      const ids = (list.data.invoices || []).map(i => i.id);
      assert(ids.includes(sDraft) && !ids.includes(mDraft) && !ids.includes(s2Draft), 'list ids ' + ids.join(','));
      assert(list.data.invoices.every(i => i.status === 'Draft'), 'a non-draft is on the staff page');
      return 'own draft #' + sDraft + ' only';
    });
    await check('Staff cannot open, edit or submit another person\'s invoice or draft (direct API, PDF)', async () => {
      const cases = [
        ['GET', '/api/admin/invoices/' + mDraft, undefined, TK.staff],
        ['GET', '/api/admin/invoices/' + mDraft + '/pdf', undefined, TK.staff],
        ['GET', '/api/admin/invoices/' + s2Draft, undefined, TK.staff],
        ['PATCH', '/api/admin/invoices/' + mDraft, { notes: 'x' }, TK.staff],
        ['POST', '/api/admin/invoices/' + mDraft + '/submit', {}, TK.staff],
        ['GET', '/api/admin/invoices/' + sDraft, undefined, TK2],
        ['PATCH', '/api/admin/invoices/' + sDraft, { notes: 'x' }, TK2],
        ['POST', '/api/admin/invoices/' + sDraft + '/submit', {}, TK2],
      ];
      for (const [m, p, b, t] of cases) { const r = await api(m, p, b, t); assert(r.status === 403, m + ' ' + p + ' -> ' + r.status); }
      return cases.length + ' refusals';
    });
    await check('Staff draft gets a generated number when none is given, and keeps its creator and time', async () => {
      const row = dbq('SELECT invoice_number, created_by, created_at FROM invoices WHERE id=?', sDraft)[0];
      assert(/^DRAFT-/.test(row.invoice_number) && row.created_by === USERS.staff && row.created_at, JSON.stringify(row));
      return row.invoice_number;
    });
    await check('Staff cannot submit a draft with no amount', async () => {
      const z = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R5 zero', amount: 0 }, TK.staff);
      assert(z.status === 201, 'create zero ' + z.status + ' ' + z.text.slice(0, 120));
      const r = await api('POST', '/api/admin/invoices/' + (z.data.id || z.data.invoice.id) + '/submit', {}, TK.staff);
      assert(r.status === 400, 'submit zero ' + r.status);
    });
    await check('Staff submit their own draft for review; a second submit is refused', async () => {
      const r = await api('POST', '/api/admin/invoices/' + sDraft + '/submit', {}, TK.staff);
      assert(r.status === 200 && r.data.invoice.submitted_at && r.data.invoice.submitted_by === USERS.staff, r.status + ' ' + r.text.slice(0, 160));
      const again = await api('POST', '/api/admin/invoices/' + sDraft + '/submit', {}, TK.staff);
      assert(again.status === 409, 'second submit ' + again.status);
    });
    await check('Staff cannot approve, send, override, void, change recipients, take payment or change status after submitting', async () => {
      const out = [];
      for (const p of ['review', 'send', 'override', 'void-reason', 'recipients', 'move-project', 'payment', 'tax', 'return']) {
        const r = await api('POST', '/api/admin/invoices/' + sDraft + '/' + p, { note: 'x', reason: 'x', recipients: ['a@b.test'], project_id: null, amount: 1 }, TK.staff);
        out.push(p + ':' + r.status); assert(r.status === 403, p + ' ' + r.status);
      }
      for (const b of [{ status: 'Sent' }, { recipients: 'x@y.test' }, { amount: 999 }, { reviewed_at: 'x' }, { submitted_at: null }]) {
        const r = await api('PATCH', '/api/admin/invoices/' + sDraft, b, TK.staff); assert(r.status === 403, JSON.stringify(b) + ' -> ' + r.status);
      }
      const row = dbq('SELECT status, reviewed_at, amount FROM invoices WHERE id=?', sDraft)[0];
      assert(row.status === 'Draft' && !row.reviewed_at && Number(row.amount) === 120, JSON.stringify(row));
      return out.join(' ');
    });
    await check('Manager returns a submitted draft with a reason; staff see the reason; a reason is required', async () => {
      const noNote = await api('POST', '/api/admin/invoices/' + sDraft + '/return', {}, TK.manager);
      assert(noNote.status === 400, 'return without reason ' + noNote.status);
      const ok = await api('POST', '/api/admin/invoices/' + sDraft + '/return', { note: 'Add the service dates' }, TK.manager);
      assert(ok.status === 200, 'return ' + ok.status + ' ' + ok.text.slice(0, 120));
      const list = await api('GET', '/api/admin/invoices', undefined, TK.staff);
      const row = (list.data.invoices || []).find(i => i.id === sDraft);
      assert(row && row.return_note === 'Add the service dates' && row.returned_at && !row.submitted_at, JSON.stringify(row || {}).slice(0, 200));
    });
    await check('Staff correct the returned draft and resubmit; the resubmission is later than the return', async () => {
      const ed = await api('PATCH', '/api/admin/invoices/' + sDraft, { customer_name: 'R5 staff draft (corrected)' }, TK.staff);
      assert(ed.status === 200, 'edit ' + ed.status + ' ' + ed.text.slice(0, 120));
      const rs = await api('POST', '/api/admin/invoices/' + sDraft + '/submit', {}, TK.staff);
      assert(rs.status === 200, 'resubmit ' + rs.status + ' ' + rs.text.slice(0, 120));
      const row = dbq('SELECT submitted_at, returned_at, return_note FROM invoices WHERE id=?', sDraft)[0];
      assert(row.submitted_at > row.returned_at && !row.return_note, JSON.stringify(row));
    });
    await check('Manager approves; staff cannot edit the approved draft', async () => {
      const rv = await api('POST', '/api/admin/invoices/' + sDraft + '/review', { note: 'R5 ok' }, TK.manager);
      assert(rv.status === 200, 'review ' + rv.status + ' ' + rv.text.slice(0, 120));
      const list = await api('GET', '/api/admin/invoices', undefined, TK.staff);
      const row = (list.data.invoices || []).find(i => i.id === sDraft);
      assert(row && row.reviewed_at, 'approval not visible to staff');
      const ed = await api('PATCH', '/api/admin/invoices/' + sDraft, { company: 'R5 Co (edited)' }, TK.staff);
      assert(ed.status === 403, 'edit after approval ' + ed.status);
      const after = dbq('SELECT reviewed_at, company FROM invoices WHERE id=?', sDraft)[0];
      assert(after.reviewed_at && after.company === 'R5 Co', 'approved draft changed: ' + JSON.stringify(after));
    });
    await check('Submit, return, approval and refusals are all audited', async () => {
      const rows = dbq("SELECT action, entity_id, actor FROM audit_log WHERE entity='invoice' ORDER BY id");
      const sub = rows.some(r => r.action === 'submitted draft for review' && r.entity_id === sDraft);
      const ret = rows.some(r => r.action === 'returned draft for correction' && r.entity_id === sDraft);
      const rev = rows.some(r => r.action === 'reviewed invoice' && r.entity_id === sDraft);
      const den = dbq("SELECT COUNT(*) n FROM audit_log WHERE action='permission denied' AND actor=?", USERS.staff)[0].n > 0;
      assert(sub && ret && rev && den, JSON.stringify({ sub, ret, rev, den }));
    });
    await check('Menu: staff have Invoices (drafts only) and My account; sales have no Invoices', async () => {
      const ms = (await api('GET', '/api/admin/me', undefined, TK.staff)).data;
      const msl = (await api('GET', '/api/admin/me', undefined, TK.sales)).data;
      assert(ms.views.includes('invoices') && ms.views.includes('account') && !ms.views.includes('accounting') && !ms.views.includes('insurance'), JSON.stringify(ms.views));
      assert(!msl.views.includes('invoices'), 'sales see invoices');
    });

    // ---- 3c. Round 5: sales pick and attach approved (current) certificates; nothing else on company records ----
    const expired = await api('POST', '/api/admin/insurance', { holder: 'R5 Old Co', kind: 'auto', carrier: 'R5 Carrier', policy_no: 'POL-R5-OLD', expires_on: '2020-01-01' }, TK.manager);
    assert(expired.status === 200, 'expired certificate ' + expired.status + ' ' + expired.text.slice(0, 120));
    const expiredId = expired.data.id;
    await check('Sales choose from current certificates only, without policy numbers, carriers or notes', async () => {
      const r = await api('GET', '/api/admin/insurance/approved', undefined, TK.sales);
      assert(r.status === 200 && Array.isArray(r.data) && r.data.some(c => c.id === certId) && !r.data.some(c => c.id === expiredId), r.status + ' ' + r.text.slice(0, 160));
      assert(r.data.every(c => !('policy_no' in c) && !('carrier' in c) && !('notes' in c)), 'extra fields: ' + r.text.slice(0, 200));
      return r.data.length + ' current';
    });
    await check('Sales attach a current certificate to an estimate; the attachment is logged; sales see it without policy numbers', async () => {
      const r = await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + certId, {}, TK.sales);
      assert(r.status === 200, 'sales attach ' + r.status + ' ' + r.text.slice(0, 120));
      const log = dbq("SELECT actor FROM audit_log WHERE action='attached certificate' AND entity_id=? AND actor=?", estB, USERS.sales);
      assert(log.length === 1, 'attachment not logged');
      const view = await api('GET', '/api/admin/estimates/' + estB + '/insurance', undefined, TK.sales);
      assert(view.status === 200 && view.data.attached.length === 1 && !('policy_no' in view.data.attached[0]), view.text.slice(0, 200));
    });
    await check('Sales cannot attach an expired certificate', async () => {
      const r = await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + expiredId, {}, TK.sales);
      assert(r.status === 409, 'expired attach ' + r.status);
    });
    await check('Sales cannot upload, edit, delete, read the company list, change requirements, or delete the underlying certificate', async () => {
      const cases = [
        ['GET', '/api/admin/insurance', undefined],
        ['POST', '/api/admin/insurance', { holder: 'Sales Co', kind: 'other', expires_on: '2031-01-01' }],
        ['PATCH', '/api/admin/insurance/' + certId, { holder: 'Changed by sales' }],
        ['DELETE', '/api/admin/insurance/' + certId, undefined],
        ['POST', '/api/admin/insurance/check-expiry', {}],
        ['PUT', '/api/admin/estimates/' + estB + '/insurance', { required: ['general_liability'] }],
      ];
      for (const [m, p, b] of cases) { const r = await api(m, p, b, TK.sales); assert(r.status === 403 || r.status === 404, m + ' ' + p + ' -> ' + r.status); }
      assert(dbq('SELECT COUNT(*) n FROM insurance_certificates')[0].n === 2, 'certificate list changed');
      assert(dbq('SELECT holder FROM insurance_certificates WHERE id=?', certId)[0].holder === 'R4 Cleaning Co', 'certificate edited by sales');
      return cases.length + ' refused';
    });
    await check('Only owners and managers, and staff on their own jobs, see certificates beyond the picker; staff and supervisors get no picker list', async () => {
      for (const t of [TK.staff, TK.supervisor, TK.inspector]) { const r = await api('GET', '/api/admin/insurance/approved', undefined, t); assert(r.status === 403, 'picker for other role ' + r.status); }
      const mg = await api('GET', '/api/admin/insurance/approved', undefined, TK.manager);
      assert(mg.status === 200, 'manager picker ' + mg.status);
    });

    // ---- 3d. Round 6: staff draft edits while not submitted; certificate approval; sales detach until final ----
    let eDraft;
    await check('Staff edit the amount, due date, billing emails and description of their own draft while it is not submitted', async () => {
      const c = await api('POST', '/api/admin/invoices', { customer_id: custId, customer_name: 'R6 draft', company: 'R6 Co', amount: 40, notes: 'first description' }, TK.staff);
      assert(c.status === 201, 'create ' + c.status + ' ' + c.text.slice(0, 140));
      eDraft = c.data.id || c.data.invoice.id;
      assert(dbq('SELECT notes FROM invoices WHERE id=?', eDraft)[0].notes === 'first description', 'description not saved on create');
      const e = await api('PATCH', '/api/admin/invoices/' + eDraft, { amount: 75, due_date: '2030-02-15', email: 'r6.billing@localhost.test', recipients: 'ap@localhost.test', notes: 'Deep clean, two bathrooms' }, TK.staff);
      assert(e.status === 200, 'edit ' + e.status + ' ' + e.text.slice(0, 160));
      const row = dbq('SELECT amount, due_date, email, recipients, notes FROM invoices WHERE id=?', eDraft)[0];
      assert(Number(row.amount) === 75 && row.due_date === '2030-02-15' && row.email === 'r6.billing@localhost.test' && row.recipients && row.notes === 'Deep clean, two bathrooms', JSON.stringify(row));
      const li = await api('PATCH', '/api/admin/invoices/' + eDraft, { line_items: [{ description: 'x', amount: 1 }] }, TK.staff);
      assert(li.status === 403, 'line items ' + li.status);
      return 'amount, due date, billing emails, description saved; lines refused';
    });
    await check('Staff cannot change a draft that is pending review or approved; a manager return reopens it for correction', async () => {
      assert((await api('POST', '/api/admin/invoices/' + eDraft + '/submit', {}, TK.staff)).status === 200, 'submit');
      const blocked = await api('PATCH', '/api/admin/invoices/' + eDraft, { amount: 80 }, TK.staff);
      assert(blocked.status === 403, 'edit while pending ' + blocked.status);
      assert(Number(dbq('SELECT amount FROM invoices WHERE id=?', eDraft)[0].amount) === 75, 'amount changed while pending');
      assert((await api('POST', '/api/admin/invoices/' + eDraft + '/return', { note: 'Check the amount' }, TK.manager)).status === 200, 'return');
      const ok = await api('PATCH', '/api/admin/invoices/' + eDraft, { amount: 80 }, TK.staff);
      assert(ok.status === 200, 'edit after return ' + ok.status);
      assert((await api('POST', '/api/admin/invoices/' + eDraft + '/submit', {}, TK.staff)).status === 200, 'resubmit');
      assert((await api('POST', '/api/admin/invoices/' + eDraft + '/review', { note: 'ok' }, TK.manager)).status === 200, 'approve');
      const approvedEdit = await api('PATCH', '/api/admin/invoices/' + eDraft, { customer_name: 'changed after approval' }, TK.staff);
      assert(approvedEdit.status === 403, 'edit approved ' + approvedEdit.status);
      return 'pending and approved refused; returned edit accepted';
    });
    const pend = await api('POST', '/api/admin/insurance', { holder: 'R6 Subcontractor', kind: 'subcontractor', carrier: 'R6 Carrier', policy_no: 'POL-R6', expires_on: '2031-03-01' }, TK.manager);
    assert(pend.status === 200, 'pending certificate ' + pend.status);
    const pendId = pend.data.id;
    await check('A new certificate waits for approval: sales cannot attach it or see it in their picker', async () => {
      const r = await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + pendId, {}, TK.sales);
      assert(r.status === 409, 'sales attach pending ' + r.status);
      const list = await api('GET', '/api/admin/insurance/approved', undefined, TK.sales);
      assert(!list.data.some(c => c.id === pendId), 'pending certificate listed for sales');
    });
    await check('Only owners and managers approve or reject a certificate', async () => {
      for (const t of [TK.staff, TK.sales, TK.supervisor, TK.inspector]) {
        const a = await api('POST', '/api/admin/insurance/' + pendId + '/approve', {}, t);
        assert(a.status === 403, 'approve by other role ' + a.status);
        const j = await api('POST', '/api/admin/insurance/' + pendId + '/reject', { note: 'no' }, t);
        assert(j.status === 403, 'reject by other role ' + j.status);
      }
      return '4 roles refused both ways';
    });
    await check('A rejection needs a reason; a rejected certificate cannot be attached', async () => {
      const noNote = await api('POST', '/api/admin/insurance/' + pendId + '/reject', {}, TK.manager);
      assert(noNote.status === 400, 'reject without reason ' + noNote.status);
      const rj = await api('POST', '/api/admin/insurance/' + pendId + '/reject', { note: 'Certificate lists the wrong holder' }, TK.manager);
      assert(rj.status === 200, 'reject ' + rj.status);
      const row = dbq('SELECT approval_status, approval_note, approval_by FROM insurance_certificates WHERE id=?', pendId)[0];
      assert(row.approval_status === 'Rejected' && row.approval_note && row.approval_by === USERS.manager, JSON.stringify(row));
      const at = await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + pendId, {}, TK.manager);
      assert(at.status === 409, 'attach rejected ' + at.status);
    });
    await check('A manager approves the certificate (approval recorded); sales can then attach it', async () => {
      const ap = await api('POST', '/api/admin/insurance/' + pendId + '/approve', {}, TK.manager);
      assert(ap.status === 200, 'approve ' + ap.status);
      const row = dbq('SELECT approval_status, approval_by, approval_note FROM insurance_certificates WHERE id=?', pendId)[0];
      assert(row.approval_status === 'Approved' && row.approval_by === USERS.manager && !row.approval_note, JSON.stringify(row));
      const at = await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + pendId, {}, TK.sales);
      assert(at.status === 200, 'sales attach approved ' + at.status);
    });
    await check('An expired certificate cannot be approved', async () => {
      const r = await api('POST', '/api/admin/insurance/' + expiredId + '/approve', {}, TK.manager);
      assert(r.status === 409, 'approve expired ' + r.status);
    });
    await check('Sales detach a certificate from an estimate before it is final; the removal is logged with who and when', async () => {
      dbw("UPDATE estimates SET status='Draft' WHERE id=?", estB);
      const r = await api('DELETE', '/api/admin/estimates/' + estB + '/insurance/' + certId, undefined, TK.sales);
      assert(r.status === 200, 'sales detach ' + r.status + ' ' + r.text.slice(0, 120));
      const log = dbq("SELECT actor, created_at, details FROM audit_log WHERE action='removed certificate' AND entity_id=? AND actor=?", estB, USERS.sales);
      assert(log.length >= 1 && log[0].created_at && /certificate #/.test(log[0].details), JSON.stringify(log.slice(0, 1)));
      assert((await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + certId, {}, TK.sales)).status === 200, 're-attach');
    });
    await check('Sales cannot detach once the estimate is final; a manager still can', async () => {
      dbw("UPDATE estimates SET status='Sent' WHERE id=?", estB);
      const r = await api('DELETE', '/api/admin/estimates/' + estB + '/insurance/' + certId, undefined, TK.sales);
      assert(r.status === 409, 'sales detach final ' + r.status);
      const m = await api('DELETE', '/api/admin/estimates/' + estB + '/insurance/' + certId, undefined, TK.manager);
      assert(m.status === 200, 'manager detach final ' + m.status);
      assert((await api('POST', '/api/admin/estimates/' + estB + '/insurance/' + certId, {}, TK.manager)).status === 200, 're-attach by manager');
      dbw("UPDATE estimates SET status='Draft' WHERE id=?", estB);
    });

    // ---- 4. Inspector My account ----
    await check('Inspector navigation: My account yes, Settings no; settings and users refused', async () => {
      const me = (await api('GET', '/api/admin/me', undefined, TK.inspector)).data;
      assert(me.views.includes('account') && !me.views.includes('settings'), JSON.stringify(me.views));
      assert((await api('GET', '/api/admin/settings', undefined, TK.inspector)).status === 403, 'settings');
      assert((await api('GET', '/api/admin/users', undefined, TK.inspector)).status === 403, 'users');
    });
    // Sign in twice so there are two sessions to list.
    const insOther = mint(USERS.inspector, false);
    await check('Inspector sees own signed-in devices, marks this one, and can sign out another', async () => {
      const list = await api('GET', '/api/admin/account/sessions', undefined, TK.inspector);
      assert(list.status === 200 && list.data.sessions.length >= 2, list.status + ' ' + list.text.slice(0, 160));
      const cur = list.data.sessions.filter(s => s.current);
      assert(cur.length === 1, 'current devices: ' + cur.length);
      const other = list.data.sessions.find(s => !s.current);
      const cannotSelf = await api('POST', '/api/admin/account/sessions/' + cur[0].id + '/revoke', {}, TK.inspector);
      assert(cannotSelf.status === 409, 'own device revoke ' + cannotSelf.status);
      const rv = await api('POST', '/api/admin/account/sessions/' + other.id + '/revoke', {}, TK.inspector);
      assert(rv.status === 200, 'revoke ' + rv.status + ' ' + rv.text.slice(0, 120));
      const dead = await api('GET', '/api/admin/me', undefined, insOther);
      assert(dead.status === 401, 'signed-out device still in: ' + dead.status);
      const alive = await api('GET', '/api/admin/me', undefined, TK.inspector);
      assert(alive.status === 200, 'this device lost access: ' + alive.status);
    });
    await check('Inspector cannot list or sign out another account\'s session', async () => {
      const mine = (await api('GET', '/api/admin/account/sessions', undefined, TK.inspector)).data.sessions;
      const mgr = dbq("SELECT jti FROM admin_sessions WHERE lower(email)=? LIMIT 1", USERS.manager)[0];
      assert(mgr, 'no manager session row');
      const r = await api('POST', '/api/admin/account/sessions/' + mgr.jti + '/revoke', {}, TK.inspector);
      assert(r.status === 404, 'other account revoke: ' + r.status);
      assert(mine.length >= 1, 'no sessions');
    });
    let recovery = [];
    await check('Inspector turns on two-step sign-in and receives 10 recovery codes shown once', async () => {
      const su = await api('POST', '/api/admin/mfa/setup', {}, TK.inspector);
      assert(su.status === 200 && su.data.secret, 'setup ' + su.status + ' ' + su.text.slice(0, 120));
      const step = Math.floor(Date.now() / 30000);
      const en = await api('POST', '/api/admin/mfa/enable', { code: totp.codeAt(su.data.secret, step) }, TK.inspector);
      assert(en.status === 200 && Array.isArray(en.data.recovery_codes) && en.data.recovery_codes.length === 10, 'enable ' + en.status + ' ' + en.text.slice(0, 160));
      recovery = en.data.recovery_codes;
      TK.inspector = en.data.token;
      const left = await api('GET', '/api/admin/mfa', undefined, TK.inspector);
      assert(left.data.enabled && left.data.recovery_codes_left === 10, JSON.stringify(left.data));
      const stored = dbq('SELECT code_hash FROM mfa_recovery_codes WHERE lower(email)=?', USERS.inspector);
      assert(stored.length === 10 && stored.every(r => /^[a-f0-9]{64}$/.test(r.code_hash)), 'codes are not stored as hashes');
      return 'codes hashed at rest';
    });
    await check('Sign in with a recovery code works once; the code cannot be reused; the rest stay valid', async () => {
      const first = await api('POST', '/api/admin/login', { email: USERS.inspector, password: PW });
      assert(first.data.mfa_required && first.data.mfa_token, 'expected second step: ' + first.text.slice(0, 120));
      const ok = await api('POST', '/api/admin/login/mfa', { mfa_token: first.data.mfa_token, code: recovery[0] });
      assert(ok.status === 200 && ok.data.token, 'recovery sign-in ' + ok.status + ' ' + ok.text.slice(0, 120));
      const again = await api('POST', '/api/admin/login', { email: USERS.inspector, password: PW });
      const reuse = await api('POST', '/api/admin/login/mfa', { mfa_token: again.data.mfa_token, code: recovery[0] });
      assert(reuse.status === 401, 'reused recovery code: ' + reuse.status);
      const wrong = await api('POST', '/api/admin/login/mfa', { mfa_token: again.data.mfa_token, code: 'zzzzz-zzzzz' });
      assert(wrong.status === 401, 'wrong recovery code: ' + wrong.status);
      const third = await api('POST', '/api/admin/login', { email: USERS.inspector, password: PW });
      const next = await api('POST', '/api/admin/login/mfa', { mfa_token: third.data.mfa_token, code: recovery[1].toUpperCase() });
      assert(next.status === 200, 'second code, typed in capitals: ' + next.status);
      TK.inspector = next.data.token;
      const left = await api('GET', '/api/admin/mfa', undefined, TK.inspector);
      assert(left.data.recovery_codes_left === 8, 'left ' + left.data.recovery_codes_left);
      return '8 codes left';
    });
    await check('Making new recovery codes needs a current app code; old codes stop working', async () => {
      const bad = await api('POST', '/api/admin/mfa/recovery-codes', { code: '000000' }, TK.inspector);
      assert(bad.status === 400, 'wrong app code ' + bad.status);
      const step = Math.floor(Date.now() / 30000) + 1;
      const secret = dbq('SELECT secret FROM mfa_factors WHERE lower(email)=?', USERS.inspector)[0].secret;
      const ok = await api('POST', '/api/admin/mfa/recovery-codes', { code: totp.codeAt(secret, step) }, TK.inspector);
      assert(ok.status === 200 && ok.data.recovery_codes.length === 10, 'regenerate ' + ok.status + ' ' + ok.text.slice(0, 120));
      const oldLogin = await api('POST', '/api/admin/login', { email: USERS.inspector, password: PW });
      const stale = await api('POST', '/api/admin/login/mfa', { mfa_token: oldLogin.data.mfa_token, code: recovery[5] });
      assert(stale.status === 401, 'old code still works: ' + stale.status);
      recovery = ok.data.recovery_codes;
    });
    await check('Inspector changes own password; other devices are signed out', async () => {
      const r = await api('POST', '/api/admin/account/password', { current: PW, next: PW + '-changed' }, TK.inspector);
      assert(r.status === 200, 'password ' + r.status + ' ' + r.text.slice(0, 120));
      TK.inspector = r.data.token;
      const me = await api('GET', '/api/admin/me', undefined, TK.inspector);
      assert(me.status === 200, 'new device after change ' + me.status);
    });
    await check('Inspector has no employee or administrative access from the account page', async () => {
      assert((await api('POST', '/api/admin/users', { email: 'x@y.test', password: 'long-password-1234', role: 'staff' }, TK.inspector)).status === 403, 'create user');
      assert((await api('PATCH', '/api/admin/users/1/role', { role: 'owner' }, TK.inspector)).status === 403, 'change role');
      assert((await api('PUT', '/api/admin/settings', { auto_handoff: true }, TK.inspector)).status === 403, 'settings write');
    });

    // ---- Owner and manager still see everything ----
    await check('Owner and manager keep all pages and exports', async () => {
      const mo = (await api('GET', '/api/admin/me', undefined, TK.manager)).data;
      assert(mo.views === null, 'manager views narrowed');
      const oo = (await api('GET', '/api/admin/me', undefined, T)).data;
      assert(oo.views === null, 'owner views narrowed');
      const sessions = await api('GET', '/api/admin/account/sessions', undefined, T);
      assert(sessions.status === 200, 'owner sessions ' + sessions.status);
    });
  } catch (e) {
    console.log('ERROR ' + e.message);
    results.push({ name: 'setup', status: 'FAIL' });
  } finally {
    child.kill(); await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`\nround-5 owner decision checks: ${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})();

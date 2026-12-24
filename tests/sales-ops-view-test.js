// Sales visibility of the dispatch board and quality dashboard, over the real API.
// Seeds an assigned crew member with a pay rate, a visit with an internal title, and an inspection with a
// confidential note and a named inspector. Checks that sales receive only the approved summary fields, that
// owner and supervisor still receive full detail, and that every restricted read or change is refused without
// changing the data. Run: node tests/sales-ops-view-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); } }

// Text that must never reach a sales session, whatever the endpoint.
const SECRET = ['Secret Crewman', '31.5', 'Secret visit title', 'INTERNAL-STAFFING-NOTE', 'CONFIDENTIAL-NOTE-7731', 'Quality Inspector Name'];
const SALES_BOARD_KEYS = ['scope', 'date', 'week_start', 'visits', 'kpis', 'conflicts', 'deadlines', 'holidays'];
const SALES_VISIT_KEYS = ['id', 'date', 'start_time', 'status', 'project_id', 'project_name', 'customer_company', 'customer_name', 'crew_assigned', 'delayed'];
const SALES_QUALITY_KEYS = ['scope', 'from', 'to', 'inspections', 'kpis', 'trend', 'deficiencies', 'repeat_failures', 'by_project'];
const SALES_INSP_KEYS = ['id', 'date', 'customer_id', 'customer_company', 'customer_name', 'project_id', 'project_name', 'area', 'status', 'outcome', 'open_deficiencies', 'corrective_required', 'ready_for_customer'];

(async () => {
  const PORT = 4800 + Math.floor(Math.random() * 50), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-salesview-'));
  const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
  const SALES = 'sales.view@brightclean.test', SALES_PW = 'sales-view-temp-password-1234';
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_FORWARD_TO: '+15155550199', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32) };
  delete env.SMTP_HOST; delete env.POSTMARK_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => {
    const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-BC-CSRF': '1', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j !== undefined ? JSON.stringify(j) : undefined });
    let data = {}; try { data = await r.json(); } catch { }
    return { status: r.status, data, text: JSON.stringify(data) };
  };
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbRead = () => new Database(dbFile, { readonly: true });
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, PW);

    // ---- seed ----
    const made = await api('POST', '/api/admin/users', { email: SALES, name: 'Sales View Test', password: SALES_PW, role: 'sales' }, T);
    assert(made.status === 200 || made.status === 201, 'create sales user: ' + made.status);
    const TS = await signIn(SALES, SALES_PW);
    const emp = await api('POST', '/api/admin/employees', { name: 'Secret Crewman', role: 'Cleaner', phone: '5155550181', email: 'secret.crew@localhost.test', hourly_rate: 31.5, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, T);
    assert(emp.status === 200 || emp.status === 201, 'create employee: ' + emp.status + ' ' + JSON.stringify(emp.data).slice(0, 160));
    const empId = emp.data.id || (emp.data.employee && emp.data.employee.id);
    // Onboarding is an office checklist: mark the required items done so the crew member can be assigned.
    { const w = new Database(dbFile); w.prepare("UPDATE employees SET payroll_id='ADP-7731' WHERE id=?").run(empId);
      for (const k of ['contact', 'eligibility', 'tax', 'safety', 'chemicals', 'equipment', 'crewlink']) w.prepare('INSERT OR REPLACE INTO employee_onboarding(employee_id,item_key,done_at,done_by) VALUES(?,?,?,?)').run(empId, k, new Date().toISOString(), 'test'); w.close(); }
    const cust = await api('POST', '/api/admin/customers', { name: 'Sales View Customer', company: 'Sales View Co', email: 'svc@localhost.test', phone: '5155550182' }, T);
    assert(cust.status === 200 || cust.status === 201, 'create customer: ' + cust.status + ' ' + JSON.stringify(cust.data).slice(0, 160));
    const custId = cust.data.id || (cust.data.customer && cust.data.customer.id);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const visit = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'Secret visit title', date: today, start_time: '08:00', status: 'Scheduled', notes: 'INTERNAL-STAFFING-NOTE' }, T);
    assert(visit.status === 200 || visit.status === 201, 'create visit: ' + visit.status + ' ' + JSON.stringify(visit.data).slice(0, 160));
    const visitId = visit.data.id || (visit.data.visit && visit.data.visit.id);
    const late = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'Late job', date: yesterday, start_time: '08:00', status: 'Scheduled' }, T);
    assert(late.status === 200 || late.status === 201, 'create overdue visit: ' + late.status);
    const assign = await api('POST', '/api/admin/dispatch/visits/' + visitId + '/crew', { employee_id: empId }, T);
    assert(assign.status === 200 || assign.status === 201, 'assign crew: ' + assign.status + ' ' + JSON.stringify(assign.data).slice(0, 160));
    const tpls = (await api('GET', '/api/admin/qc/templates', undefined, T)).data.templates || [];
    assert(tpls.length, 'no inspection templates');
    const insp = await api('POST', '/api/admin/qc/inspections', { template_id: tpls[0].id, area: 'Sales View Site', date: today, customer_id: custId, notes: 'CONFIDENTIAL-NOTE-7731', inspector: 'Quality Inspector Name', itype: 'Internal' }, T);
    assert(insp.status === 200 || insp.status === 201, 'create inspection: ' + insp.status + ' ' + JSON.stringify(insp.data).slice(0, 160));
    const inspId = insp.data.inspection ? insp.data.inspection.id : insp.data.id;
    assert(inspId, 'inspection id missing');
    // Fail the first item so the summary has an open deficiency.
    const detail = (await api('GET', '/api/admin/qc/inspections/' + inspId, undefined, T)).data.inspection;
    assert(detail && Array.isArray(detail.items) && detail.items.length, 'owner cannot read the inspection items');
    const failed = detail.items.map((it, i) => ({ ...it, result: i === 0 ? 'Fail' : 'Pass', note: i === 0 ? 'Missed spot by the door' : (it.note || '') }));
    const pr = await api('PATCH', '/api/admin/qc/inspections/' + inspId, { items: failed, notes: 'CONFIDENTIAL-NOTE-7731' }, T);
    assert(pr.status === 200, 'record failed item: ' + pr.status + ' ' + pr.text.slice(0, 120));

    // ---- 1. sales board: approved fields only ----
    let salesBoard, ownerBoard;
    await check('Sales dispatch board: approved fields only, no staffing detail', async () => {
      const r = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, TS);
      assert(r.status === 200, 'sales board: ' + r.status + ' ' + r.text.slice(0, 120));
      salesBoard = r.data;
      assert(JSON.stringify(Object.keys(r.data).sort()) === JSON.stringify([...SALES_BOARD_KEYS].sort()), 'top-level keys: ' + Object.keys(r.data).join(','));
      for (const v of r.data.visits) assert(Object.keys(v).every(k => SALES_VISIT_KEYS.includes(k)), 'visit keys: ' + Object.keys(v).join(','));
      const mine = r.data.visits.find(v => v.id === visitId);
      assert(mine && mine.crew_assigned === true, 'crew_assigned should be true');
      assert(r.data.conflicts.length === 0, 'conflicts should be empty for sales');
      assert(!('available' in r.data.kpis) && !('staff' in r.data.kpis), 'staffing counts in kpis');
      for (const s of SECRET) assert(!r.text.includes(s), 'sales board contains: ' + s);
      return 'visits=' + r.data.visits.length + '; crew_assigned=true; no pay, names, title or notes';
    });
    await check('Sales dispatch board: delayed flag set for an overdue open visit', async () => {
      const r = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, TS);
      const late2 = r.data.visits.find(v => v.date === yesterday);
      // The overdue visit is before the board date only when the board date is today; check both sides of the rule.
      const r2 = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, T);
      const ownerLate = r2.data.visits.find(v => v.date === yesterday);
      assert(ownerLate, 'owner board has no overdue visit');
      const board = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, TS);
      const flagged = board.data.visits.find(v => v.date === yesterday);
      assert(flagged && flagged.delayed === true, 'overdue visit not flagged delayed for sales');
      return 'overdue visit delayed=true (week view also includes it)';
    });
    await check('Owner dispatch board: full detail (control)', async () => {
      const r = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, T);
      assert(r.status === 200, 'owner board: ' + r.status);
      ownerBoard = r.data;
      assert(r.text.includes('Secret Crewman'), 'owner board should show the crew name');
      assert(r.text.includes('Secret visit title'), 'owner board should show the visit title');
      return 'crew names and titles visible to owner';
    });
    await check('Supervisor dispatch board: full detail (unchanged)', async () => {
      const made2 = await api('POST', '/api/admin/users', { email: 'supervisor.view@brightclean.test', name: 'Sup View', password: SALES_PW, role: 'supervisor' }, T);
      assert(made2.status === 200 || made2.status === 201, 'create supervisor: ' + made2.status);
      const TSup = await signIn('supervisor.view@brightclean.test', SALES_PW);
      const r = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, TSup);
      assert(r.status === 200 && r.text.includes('Secret Crewman'), 'supervisor should keep full board detail');
      return 'supervisor board 200 with crew detail';
    });

    // ---- 2. sales quality dashboard: summary only ----
    await check('Sales quality dashboard: summary fields only, no notes, scores or inspector names', async () => {
      const r = await api('GET', '/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01', undefined, TS);
      assert(r.status === 200, 'sales dashboard: ' + r.status + ' ' + r.text.slice(0, 120));
      assert(JSON.stringify(Object.keys(r.data).sort()) === JSON.stringify([...SALES_QUALITY_KEYS].sort()), 'top-level keys: ' + Object.keys(r.data).join(','));
      const mine = r.data.inspections.find(x => x.id === inspId);
      assert(mine, 'sales dashboard lacks the inspection');
      assert(Object.keys(mine).every(k => SALES_INSP_KEYS.includes(k)), 'inspection keys: ' + Object.keys(mine).join(','));
      assert(mine.outcome === 'Not scored' || ['Approved', 'Rejected'].includes(mine.outcome), 'outcome value: ' + mine.outcome);
      assert(mine.open_deficiencies >= 1, 'failed item not counted as open deficiency');
      assert(mine.corrective_required === true, 'corrective work not flagged');
      assert(mine.ready_for_customer === false, 'a failed inspection must not be ready for the customer');
      assert(r.data.trend.length === 0 && r.data.deficiencies.length === 0 && r.data.repeat_failures.length === 0, 'performance data present');
      assert(!('avg' in r.data.kpis) && !('corrective_avg_days' in r.data.kpis), 'averages in kpis');
      for (const s of SECRET) assert(!r.text.includes(s), 'sales dashboard contains: ' + s);
      return 'inspection outcome=' + mine.outcome + '; open_deficiencies=' + mine.open_deficiencies + '; corrective_required=true';
    });
    await check('Owner quality dashboard: full detail (control)', async () => {
      const r = await api('GET', '/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01', undefined, T);
      assert(r.status === 200 && r.data.inspections.find(x => x.id === inspId) && 'avg' in r.data.kpis, 'owner dashboard should keep full detail');
      assert(r.text.includes('CONFIDENTIAL-NOTE-7731'), 'owner should see the inspection note');
      return 'owner sees notes and scores';
    });

    // ---- 3. restricted reads and changes refused, data unchanged ----
    const before = () => { const db = dbRead(); const crew = db.prepare('SELECT COUNT(*) n FROM visit_crew WHERE visit_id=?').get(visitId).n; const notes = (db.prepare('SELECT notes FROM inspections WHERE id=?').get(inspId) || {}).notes; const v = db.prepare('SELECT date,start_time,status FROM visits WHERE id=?').get(visitId); db.close(); return { crew, notes, v: JSON.stringify(v) }; };
    const snap = before();
    const denied = [
      ['candidates for a job', 'GET', '/api/admin/dispatch/visits/' + visitId + '/candidates'],
      ['inspection detail', 'GET', '/api/admin/qc/inspections/' + inspId],
      ['quality report', 'GET', '/api/admin/qc/report?by=customer'],
      ['inspection templates', 'GET', '/api/admin/qc/templates'],
      ['start an inspection', 'POST', '/api/admin/qc/inspections', { template_id: tpls[0].id, area: 'Sales attempt', date: today, customer_id: custId }],
      ['change an inspection', 'PATCH', '/api/admin/qc/inspections/' + inspId, { notes: 'sales edit' }],
      ['assign crew to a job', 'POST', '/api/admin/dispatch/visits/' + visitId + '/crew', { employee_id: empId }],
      ['remove crew from a job', 'POST', '/api/admin/dispatch/visits/' + visitId + '/crew', { employee_id: empId, remove: true }],
      ['move a job', 'POST', '/api/admin/dispatch/visits/' + visitId + '/move', { date: yesterday, start_time: '09:00' }],
      ['edit a job', 'PATCH', '/api/admin/visits/' + visitId, { start_time: '10:00', status: 'Done' }],
      ['approve or close a corrective item', 'POST', '/api/admin/quality/complaints/999999/corrective', {}],
    ];
    for (const [label, M, p, body] of denied) {
      await check('Sales refused: ' + label, async () => {
        const r = await api(M, p, body, TS);
        assert(r.status === 403, label + ': expected 403, got ' + r.status + ' ' + r.text.slice(0, 100));
        return '403';
      });
    }
    await check('Refused sales changes left the data unchanged', async () => {
      const after = before();
      assert(JSON.stringify(after) === JSON.stringify(snap), 'data changed: ' + JSON.stringify(snap) + ' -> ' + JSON.stringify(after));
      const r = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, T);
      assert(r.data.visits.find(v => v.id === visitId).status === 'Scheduled', 'visit status changed');
      return 'crew count, visit time, status and inspection notes unchanged';
    });
    await check('Refused sales actions are written to the audit log', async () => {
      const db = dbRead(); const n = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='permission denied' AND actor=?").get(SALES).n; db.close();
      assert(n >= denied.length, 'audit rows: ' + n + ' for ' + denied.length + ' refusals');
      return n + ' refusal rows';
    });
    await check('No admin session cannot reach either summary (customer portal has no admin token)', async () => {
      const b = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, null);
      const q = await api('GET', '/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01', undefined, null);
      assert(b.status === 401 && q.status === 401, 'no-session: ' + b.status + '/' + q.status);
      return 'no session: 401 on both';
    });
  } catch (e) {
    results.push({ name: 'setup', status: 'FAIL' }); console.log('FAIL  setup -> ' + e.message); console.log(log.slice(-800));
  } finally {
    child.kill();
    await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} sales-view checks passed`);
  process.exit(failed ? 1 : 0);
})();

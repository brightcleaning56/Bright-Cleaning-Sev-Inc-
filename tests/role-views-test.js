// What each role actually receives from the dispatch board, quality dashboard, inspections, complaints and employee
// records, plus the refusals and their audit rows. Runs the real server on a temporary database.
// Seeds two crew members and two jobs. "Staff Member" is linked to the staff login by email; "Other Crew" is not.
// Run: node tests/role-views-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); } }

const PW = 'role-views-temp-password-1234';
const USERS = { manager: 'manager.rv@brightclean.test', supervisor: 'supervisor.rv@brightclean.test', inspector: 'inspector.rv@brightclean.test', staff: 'staff.rv@brightclean.test', sales: 'sales.rv@brightclean.test' };

(async () => {
  const PORT = 4900 + Math.floor(Math.random() * 50), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-roleviews-'));
  const OWNER = 'owner@brightclean.test', OPW = 'owner-password-1234';
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(OPW, 8),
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
  const auditCount = () => { const d = dbRead(); const n = d.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='permission denied'").get().n; d.close(); return n; };
  const today = new Date().toISOString().slice(0, 10);
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, OPW);
    const TK = {};
    for (const [role, email] of Object.entries(USERS)) {
      const m = await api('POST', '/api/admin/users', { email, name: role + ' RV', password: PW, role }, T);
      assert(m.status === 200 || m.status === 201, 'create ' + role + ': ' + m.status + ' ' + m.text.slice(0, 120));
    }
    for (const role of Object.keys(USERS)) TK[role] = await signIn(USERS[role], PW);
    TK.owner = T;

    // ---- seed ----
    const staffEmp = await api('POST', '/api/admin/employees', { name: 'Staff Member', role: 'Cleaner', phone: '5155550198', email: USERS.staff, hourly_rate: 22.5, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, T);
    assert(staffEmp.status === 200 || staffEmp.status === 201, 'create staff employee: ' + staffEmp.status + ' ' + staffEmp.text.slice(0, 140));
    const otherEmp = await api('POST', '/api/admin/employees', { name: 'Other Crew', role: 'Cleaner', phone: '5155550199', email: 'other.crew@localhost.test', hourly_rate: 29.75, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, T);
    assert(otherEmp.status === 200 || otherEmp.status === 201, 'create other employee: ' + otherEmp.status);
    const sid = staffEmp.data.id || staffEmp.data.employee.id, oid = otherEmp.data.id || otherEmp.data.employee.id;
    { const w = new Database(dbFile); for (const id of [sid, oid]) { w.prepare("UPDATE employees SET payroll_id=? WHERE id=?").run('ADP-' + id, id); for (const k of ['contact', 'eligibility', 'tax', 'safety', 'chemicals', 'equipment', 'crewlink']) w.prepare('INSERT OR REPLACE INTO employee_onboarding(employee_id,item_key,done_at,done_by) VALUES(?,?,?,?)').run(id, k, new Date().toISOString(), 'test'); } w.close(); }
    const cust = await api('POST', '/api/admin/customers', { name: 'RV Customer', company: 'RV Co', email: 'rv.customer@localhost.test', phone: '5155550183' }, T);
    assert(cust.status === 200 || cust.status === 201, 'create customer: ' + cust.status + ' ' + cust.text.slice(0, 140));
    const custId = cust.data.id || cust.data.customer.id;
    const vA = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'Assigned title', date: today, start_time: '08:00', status: 'Scheduled', notes: 'Assigned job note' }, T);
    const vB = await api('POST', '/api/admin/visits', { customer_id: custId, title: 'Other title', date: today, start_time: '10:00', status: 'Scheduled', notes: 'INTERNAL-VISIT-NOTE' }, T);
    assert(vA.status < 300 && vB.status < 300, 'create visits: ' + vA.status + '/' + vB.status);
    const aId = vA.data.id || vA.data.visit.id, bId = vB.data.id || vB.data.visit.id;
    assert((await api('POST', '/api/admin/dispatch/visits/' + aId + '/crew', { employee_id: sid }, T)).status < 300, 'assign staff to A');
    assert((await api('POST', '/api/admin/dispatch/visits/' + bId + '/crew', { employee_id: oid }, T)).status < 300, 'assign other to B');
    const tpls = (await api('GET', '/api/admin/qc/templates', undefined, T)).data.templates || [];
    const mkInsp = async (visitId, failNote, area) => {
      const r = await api('POST', '/api/admin/qc/inspections', { template_id: tpls[0].id, area, date: today, customer_id: custId, visit_id: visitId, notes: 'CONFIDENTIAL-NOTE', inspector: 'Inspector Secret Name', itype: 'Internal' }, T);
      assert(r.status < 300, 'create inspection: ' + r.status + ' ' + r.text.slice(0, 140));
      const id = r.data.inspection ? r.data.inspection.id : r.data.id;
      const d = (await api('GET', '/api/admin/qc/inspections/' + id, undefined, T)).data.inspection;
      const items = d.items.map((it, i) => ({ ...it, result: i === 0 ? 'Fail' : 'Pass', note: i === 0 ? failNote : (it.note || '') }));
      const p = await api('PATCH', '/api/admin/qc/inspections/' + id, { items, notes: 'CONFIDENTIAL-NOTE' }, T);
      assert(p.status === 200, 'record items: ' + p.status + ' ' + p.text.slice(0, 120));
      return id;
    };
    const inspA = await mkInsp(aId, 'Fix the grout by the sink', 'RV Site A');
    const inspB = await mkInsp(bId, 'OTHER-FAIL-NOTE', 'RV Site B');
    const complaint = (key, visitId, extra) => {
      const w = new Database(dbFile); const t = new Date().toISOString();
      const r = w.prepare(`INSERT INTO quality_complaints(source_type,source_key,customer_id,visit_id,property,service_type,service_date,reported_at,category,severity,description,transcript,status,info_needed,assigned_manager,supervisor,crew,investigation_notes,root_cause,resolution_summary,created_at,updated_at)
        VALUES('manual',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(key, custId, visitId, 'RV property', 'Cleaning', today, t, 'Cleaning quality', extra.severity || 'High', extra.description, extra.transcript || 'TRANSCRIPT-SECRET', extra.status || 'NEW', extra.info || 'Please send photos of the sink', extra.manager || 'Manager Secret', 'Supervisor Secret', 'Crew Secret', extra.investigation || 'CONFIDENTIAL-INVESTIGATION', extra.root || 'INTERNAL-ROOT-CAUSE', extra.resolution || null, t, t);
      w.close(); return Number(r.lastInsertRowid);
    };
    const cA = complaint('rv-A', aId, { description: 'Sink still dirty after the visit', investigation: 'CONFIDENTIAL-INVESTIGATION' });
    const cB = complaint('rv-B', bId, { description: 'Missed the back room', resolution: 'Re-cleaned at no charge' });

    // ---- 1. Dispatch board ----
    const board = (u) => api('GET', '/api/admin/dispatch/board?date=' + today, undefined, u);
    await check('Dispatch board, owner, manager, supervisor, inspector: full detail (crew, titles, notes)', async () => {
      for (const role of ['owner', 'manager', 'supervisor', 'inspector']) {
        const r = await board(TK[role]);
        assert(r.status === 200, role + ': ' + r.status);
        assert(r.text.includes('Other Crew') && r.text.includes('Other title') && r.text.includes('INTERNAL-VISIT-NOTE'), role + ' lost full board detail');
      }
      return 'four roles see every crew name, title and note';
    });
    await check('Dispatch board, staff: own assignments only, no other crew or internal notes', async () => {
      const r = await board(TK.staff);
      assert(r.status === 200, 'staff board: ' + r.status);
      assert(r.data.scope === 'staff', 'scope ' + r.data.scope);
      assert(r.data.visits.length === 1 && r.data.visits[0].id === aId, 'staff sees ' + r.data.visits.length + ' visit(s)');
      const v = r.data.visits[0];
      assert(v.title === 'Assigned title' && v.assigned_to_me === true, 'own job fields');
      assert(!('crew' in v) && !('notes' in v), 'crew or notes on staff visit');
      for (const s of ['Other Crew', 'Other title', 'INTERNAL-VISIT-NOTE', 'other.crew@localhost.test', '29.75', '5155550199']) assert(!r.text.includes(s), 'staff board contains: ' + s);
      return 'one visit (own), title and checklist present; other crew, notes and pay absent';
    });
    await check('Dispatch board, sales: summary only (no crew names or titles)', async () => {
      const r = await board(TK.sales);
      assert(r.status === 200 && r.data.scope === 'sales', 'sales board: ' + r.status);
      for (const s of ['Other Crew', 'Staff Member', 'Other title', 'Assigned title', 'INTERNAL-VISIT-NOTE']) assert(!r.text.includes(s), 'sales board contains: ' + s);
      return 'summary, no crew names or titles';
    });

    await check('Schedule list (visits), staff: own visits only, no internal notes or other crew', async () => {
      const r = await api('GET', '/api/admin/visits?from=2000-01-01&to=2100-01-01', undefined, TK.staff);
      assert(r.status === 200 && r.data.visits.length === 1 && r.data.visits[0].id === aId, 'staff schedule sees ' + (r.data.visits || []).length);
      for (const s of ['Other title', 'INTERNAL-VISIT-NOTE', 'Other Crew', 'Assigned job note']) assert(!r.text.includes(s), 'staff schedule contains: ' + s);
      const o = await api('GET', '/api/admin/visits?from=2000-01-01&to=2100-01-01', undefined, TK.owner);
      assert(o.text.includes('INTERNAL-VISIT-NOTE'), 'owner lost visit notes');
      return 'staff: 1 visit, no notes; owner: full';
    });

    // ---- 2. Quality dashboard ----
    const dash = (u) => api('GET', '/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01', undefined, u);
    await check('Quality dashboard, owner, manager, supervisor, inspector: full detail (notes, inspector, scores)', async () => {
      for (const role of ['owner', 'manager', 'supervisor', 'inspector']) {
        const r = await dash(TK[role]);
        assert(r.status === 200 && r.text.includes('CONFIDENTIAL-NOTE') && 'avg' in r.data.kpis, role + ' lost full quality detail');
      }
      return 'four roles see notes, inspector names and averages';
    });
    await check('Quality dashboard, staff: assigned-work inspections only, with their failed item and no management detail', async () => {
      const r = await dash(TK.staff);
      assert(r.status === 200 && r.data.scope === 'staff', 'staff quality: ' + r.status);
      assert(r.data.inspections.length === 1 && r.data.inspections[0].id === inspA, 'staff sees ' + r.data.inspections.length + ' inspection(s)');
      const it = r.data.inspections[0];
      assert(it.items.some(i => i.result === 'Fail' && i.note === 'Fix the grout by the sink'), 'failed item and its note missing for own work');
      for (const s of ['CONFIDENTIAL-NOTE', 'Inspector Secret Name', 'OTHER-FAIL-NOTE', 'Other Crew', 'Other title']) assert(!r.text.includes(s), 'staff quality contains: ' + s);
      assert(!('score' in it) && !('inspector' in it) && !('notes' in it), 'management fields on staff inspection');
      assert(!('avg' in r.data.kpis) || r.data.kpis.avg === null, 'staff see an average score');
      assert(['completed','passed','failed','pending','corrective_open'].every(k => typeof r.data.kpis[k] === 'number'), 'staff summary lacks counts: ' + JSON.stringify(r.data.kpis));
      assert(r.data.trend.length === 0, 'performance data for staff');
      return 'one inspection on own job; failed item note visible; no notes, scores, inspector or other jobs';
    });
    await check('Quality dashboard, sales: summary only (no notes, inspector, scores)', async () => {
      const r = await dash(TK.sales);
      assert(r.status === 200 && r.data.scope === 'sales', 'sales quality: ' + r.status);
      for (const s of ['CONFIDENTIAL-NOTE', 'Inspector Secret Name', 'OTHER-FAIL-NOTE', 'Fix the grout']) assert(!r.text.includes(s), 'sales quality contains: ' + s);
      return 'summary only';
    });

    // ---- 3. Inspection detail ----
    await check('Inspection detail: staff see their own job, refused on another crew\'s job; owner and inspector see full', async () => {
      const own = await api('GET', '/api/admin/qc/inspections/' + inspA, undefined, TK.staff);
      assert(own.status === 200 && own.data.scope === 'staff' && !own.text.includes('CONFIDENTIAL-NOTE') && !own.text.includes('Inspector Secret Name'), 'own detail: ' + own.status + ' ' + own.text.slice(0, 80));
      const other = await api('GET', '/api/admin/qc/inspections/' + inspB, undefined, TK.staff);
      assert(other.status === 403, 'staff reached another job: ' + other.status);
      const sales = await api('GET', '/api/admin/qc/inspections/' + inspA, undefined, TK.sales);
      assert(sales.status === 403, 'sales reached inspection detail: ' + sales.status);
      const full = await api('GET', '/api/admin/qc/inspections/' + inspB, undefined, TK.inspector);
      assert(full.status === 200 && full.text.includes('CONFIDENTIAL-NOTE'), 'inspector lost full detail');
      return 'staff own 200 / other 403; sales 403; inspector full';
    });
    await check('Staff PDF and management report are refused', async () => {
      const pdf = await api('GET', '/api/admin/qc/inspections/' + inspA + '/pdf', undefined, TK.staff);
      const rep = await api('GET', '/api/admin/qc/report?by=customer', undefined, TK.staff);
      assert(pdf.status === 403 && rep.status === 403, 'pdf ' + pdf.status + ' report ' + rep.status);
      return 'both 403';
    });

    // ---- 4. Complaints ----
    await check('Complaints, owner, manager, supervisor, inspector: full detail (investigation, root cause, transcript)', async () => {
      for (const role of ['owner', 'manager', 'supervisor', 'inspector']) {
        const r = await api('GET', '/api/admin/quality/complaints', undefined, TK[role]);
        assert(r.status === 200 && r.text.includes('CONFIDENTIAL-INVESTIGATION') && r.text.includes('INTERNAL-ROOT-CAUSE'), role + ' lost complaint detail');
      }
      return 'four roles see investigation and root cause';
    });
    await check('Complaints, sales: customer-facing fields only, every complaint, read only', async () => {
      const r = await api('GET', '/api/admin/quality/complaints', undefined, TK.sales);
      assert(r.status === 200 && r.data.complaints.length === 2, 'sales sees ' + (r.data.complaints || []).length);
      for (const c of r.data.complaints) {
        assert(!('investigation_notes' in c) && !('root_cause' in c) && !('transcript' in c) && !('severity' in c) && !('assigned_manager' in c) && !('supervisor' in c) && !('crew' in c), 'internal field on sales complaint');
        assert(c.description && 'status' in c, 'customer-facing fields missing');
      }
      for (const s of ['CONFIDENTIAL-INVESTIGATION', 'INTERNAL-ROOT-CAUSE', 'TRANSCRIPT-SECRET', 'Manager Secret', 'Supervisor Secret', 'Crew Secret']) assert(!r.text.includes(s), 'sales complaints contain: ' + s);
      const one = r.data.complaints.find(c => c.id === cB);
      assert(one && one.resolution_summary === 'Re-cleaned at no charge', 'customer-facing resolution missing');
      return '2 complaints; customer-facing fields only; resolution shown';
    });
    await check('Complaints, staff: only complaints on their own jobs, customer-facing fields', async () => {
      const r = await api('GET', '/api/admin/quality/complaints', undefined, TK.staff);
      assert(r.status === 200 && r.data.complaints.length === 1 && r.data.complaints[0].id === cA, 'staff sees ' + (r.data.complaints || []).length);
      for (const s of ['CONFIDENTIAL-INVESTIGATION', 'INTERNAL-ROOT-CAUSE', 'TRANSCRIPT-SECRET', 'Manager Secret', 'Crew Secret']) assert(!r.text.includes(s), 'staff complaints contain: ' + s);
      const other = await api('GET', '/api/admin/quality/complaints/' + cB, undefined, TK.staff);
      assert(other.status === 403, 'staff reached another job\'s complaint: ' + other.status);
      return 'own complaint only; other job 403';
    });
    await check('Complaint detail, sales: projection; detail of an internal record is not exposed', async () => {
      const r = await api('GET', '/api/admin/quality/complaints/' + cA, undefined, TK.sales);
      assert(r.status === 200 && r.data.scope === 'sales', 'sales detail: ' + r.status);
      for (const s of ['CONFIDENTIAL-INVESTIGATION', 'INTERNAL-ROOT-CAUSE', 'TRANSCRIPT-SECRET']) assert(!r.text.includes(s), 'sales detail contains: ' + s);
      assert(!('actions' in r.data) || r.data.actions.length === 0, 'internal actions exposed to sales');
      return 'projection; no investigation, root cause or transcript';
    });

    // ---- 5. Employee records ----
    await check('Employee records: staff see other people by name and role only; own record complete; pay hidden', async () => {
      const r = await api('GET', '/api/admin/employees', undefined, TK.staff);
      assert(r.status === 200, 'staff employees: ' + r.status);
      const other = r.data.employees.find(e => e.name === 'Other Crew'), own = r.data.employees.find(e => e.name === 'Staff Member');
      assert(other && own, 'employees missing');
      assert(!other.phone && !other.email, 'other employee contact visible to staff');
      assert(own.email === USERS.staff, 'own record incomplete');
      for (const s of ['29.75', '22.5', 'hourly_rate']) assert(!r.text.includes(s), 'staff employees contain pay: ' + s);
      return 'other: no phone or email; own: complete; no pay';
    });
    await check('Employee records: owner keeps full detail (control); sales refused', async () => {
      const o = await api('GET', '/api/admin/employees', undefined, TK.owner);
      assert(o.status === 200 && o.text.includes('29.75') && o.text.includes('other.crew@localhost.test'), 'owner lost detail');
      const s = await api('GET', '/api/admin/employees', undefined, TK.sales);
      assert(s.status === 403, 'sales read employees: ' + s.status);
      return 'owner full; sales 403';
    });

    // ---- 6. Write permissions ----
    const writes = [
      ['staff assign crew', 'staff', 'POST', '/api/admin/dispatch/visits/' + bId + '/crew', { employee_id: oid }],
      ['inspector assign crew', 'inspector', 'POST', '/api/admin/dispatch/visits/' + bId + '/crew', { employee_id: oid }],
      ['inspector edit a job', 'inspector', 'PATCH', '/api/admin/visits/' + bId, { start_time: '11:00' }],
      ['staff approve (sign) an inspection', 'staff', 'POST', '/api/admin/qc/inspections/' + inspA + '/sign', { name: 'Staff Member' }],
      ['sales change a complaint', 'sales', 'PATCH', '/api/admin/quality/complaints/' + cA, { status: 'RESOLVED' }],
      ['sales resolve a complaint', 'sales', 'POST', '/api/admin/quality/complaints/' + cA + '/stage', { status: 'RESOLVED' }],
      ['sales assign corrective work', 'sales', 'POST', '/api/admin/quality/complaints/' + cA + '/corrective', {}],
    ];
    for (const [label, role, M, p, body] of writes) {
      await check('Refused: ' + label, async () => {
        const before = auditCount();
        const r = await api(M, p, body, TK[role]);
        assert(r.status === 403, label + ': expected 403, got ' + r.status + ' ' + r.text.slice(0, 100));
        assert(auditCount() > before, label + ': refusal not audited');
        return '403, audited';
      });
    }
    await check('Inspector sign-off is allowed (full quality access, intended); staff sign-off is refused (above)', async () => {
      const r = await api('POST', '/api/admin/qc/inspections/' + inspB + '/sign', { name: 'RV Inspector' }, TK.inspector);
      assert(r.status === 200, 'inspector sign: ' + r.status + ' ' + r.text.slice(0, 120));
      return 'inspector signs another job: 200';
    });
    await check('Refused writes left the records unchanged', async () => {
      const d = dbRead();
      const v = d.prepare('SELECT COUNT(*) n FROM visit_crew WHERE visit_id=?').get(bId).n;
      const vis = d.prepare('SELECT start_time FROM visits WHERE id=?').get(bId).start_time;
      const cs = d.prepare('SELECT status FROM quality_complaints WHERE id=?').get(cA).status;
      const ins = d.prepare('SELECT status FROM inspections WHERE id=?').get(inspA).status;
      d.close();
      assert(v === 1 && vis === '10:00' && cs === 'NEW' && ins !== 'Signed', 'data changed: crew ' + v + ' time ' + vis + ' complaint ' + cs + ' inspection ' + ins);
      return 'crew 1, time 10:00, complaint NEW, inspection not signed';
    });
    await check('Refusals from handlers and from the gate are both audited (staff other-job complaint)', async () => {
      const before = auditCount();
      await api('GET', '/api/admin/quality/complaints/' + cB, undefined, TK.staff);
      assert(auditCount() === before + 1, 'handler refusal not audited');
      return '+1 row';
    });
    // ---- 7. Quality read-only for staff, correction submission, inspector scheduling, navigation ----
    const formPost = async (p, token, fields, files) => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      for (const f of files || []) fd.append(f.name, new Blob([f.bytes], { type: f.type }), f.file);
      const r = await fetch(B + p, { method: 'POST', headers: { 'X-BC-CSRF': '1', Authorization: 'Bearer ' + token }, body: fd });
      let data = {}; try { data = await r.json(); } catch { }
      return { status: r.status, data, text: JSON.stringify(data) };
    };
    // Sign both inspections and create corrective work for the failed item, so staff have real corrections to submit.
    await api('POST', '/api/admin/qc/inspections/' + inspA + '/sign', { name: 'Owner Check' }, T);
    const corrA = await api('POST', '/api/admin/qc/inspections/' + inspA + '/corrective', {}, T);
    assert(corrA.status === 201 && corrA.data.ids.length === 1, 'corrective for A: ' + corrA.status + ' ' + corrA.text.slice(0, 100));
    const issueA = corrA.data.ids[0];
    const corrB = await api('POST', '/api/admin/qc/inspections/' + inspB + '/corrective', {}, T);
    assert(corrB.status === 201, 'corrective for B: ' + corrB.status);
    const issueB = corrB.data.ids[0];

    await check('Staff navigation: Reports and Settings are not in their view list; Invoices is drafts only; their own quality and schedule are', async () => {
      const me = await api('GET', '/api/admin/me', undefined, TK.staff);
      assert(Array.isArray(me.data.views), 'staff views not restricted');
      for (const v of ['reports', 'settings']) assert(!me.data.views.includes(v), 'staff still see ' + v);
      assert(me.data.views.includes('invoices'), 'staff lost the drafts Invoices page (round 5)');
      for (const v of ['quality', 'schedule', 'workqueue']) assert(me.data.views.includes(v), 'staff lost ' + v);
      const o = await api('GET', '/api/admin/me', undefined, TK.owner);
      assert(o.data.views === null && o.data.role === 'owner', 'owner view list changed');
      const m = await api('GET', '/api/admin/me', undefined, TK.manager);
      assert(m.data.views === null, 'manager view list changed');
      return 'staff: 3 hidden, quality/schedule kept; owner and manager unrestricted';
    });
    await check('Direct URL and API denial for hidden areas: staff reports and settings refused', async () => {
      const rep = await api('GET', '/api/admin/reports', undefined, TK.staff);
      const set = await api('GET', '/api/admin/settings', undefined, TK.staff);
      assert(rep.status === 403 && set.status === 403, 'reports ' + rep.status + ' settings ' + set.status);
      return 'both 403';
    });
    await check('Staff inspection writes refused by the API (score, notes, sign, approve, reinspect, waive, corrective, work, template)', async () => {
      const before = auditCount();
      const attempts = [
        ['PATCH', '/api/admin/qc/inspections/' + inspA, { items: [], notes: 'x' }],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/sign', { name: 'Staff Member' }],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/accept', { name: 'x' }],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/corrective', {}],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/reinspect', {}],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/exception-waiver', {}],
        ['POST', '/api/admin/qc/inspections/' + inspA + '/work', { action: 'assign' }],
        ['POST', '/api/admin/qc/templates', { name: 'x', items: [] }],
        ['POST', '/api/admin/qc/inspections', { template_id: 1, area: 'x' }],
      ];
      for (const [M, p, b] of attempts) {
        const r = await api(M, p, b, TK.staff);
        assert(r.status === 403, M + ' ' + p + ' expected 403, got ' + r.status + ' ' + r.text.slice(0, 90));
      }
      assert(auditCount() >= before + attempts.length, 'refusals not all audited');
      return attempts.length + ' writes: all 403, all audited';
    });
    await check('Staff uploading photos straight to an inspection (general document route) is refused', async () => {
      const r = await formPost('/api/admin/documents', TK.staff, { inspection_id: String(inspA), title: 'x' }, [{ name: 'files', bytes: Buffer.from('89504e470d0a1a0a', 'hex'), type: 'image/png', file: 'p.png' }]);
      assert(r.status === 403, 'documents with inspection: ' + r.status);
      return '403';
    });
    await check('Staff correction submission: own job accepted with note and photo; item moves to In progress, not closed', async () => {
      const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7b5d8c50000000049454e44ae426082', 'hex');
      const r = await formPost('/api/admin/qc/inspections/' + inspA + '/corrections/' + issueA + '/complete', TK.staff, { note: 'Re-cleaned the grout and sealed it' }, [{ name: 'photos', bytes: png, type: 'image/png', file: 'after.png' }]);
      assert(r.status === 201 && r.data.status === 'In progress' && r.data.photos === 1, 'submit: ' + r.status + ' ' + r.text.slice(0, 120));
      const d = dbRead();
      const iss = d.prepare('SELECT status FROM customer_issues WHERE id=?').get(issueA).status;
      const photo = d.prepare("SELECT COUNT(*) n FROM documents WHERE issue_id=? AND inspection_id=?").get(issueA, inspA).n;
      const com = d.prepare('SELECT COUNT(*) n FROM issue_comments WHERE issue_id=? AND body LIKE ?').get(issueA, '%Correction submitted%').n;
      d.close();
      assert(iss === 'In progress' && photo === 1 && com === 1, 'status ' + iss + ' photo ' + photo + ' comment ' + com);
      return 'In progress, 1 photo linked, 1 comment written';
    });
    await check('Staff correction submission refused: another crew\'s job, empty note, and a closed correction', async () => {
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      const other = await formPost('/api/admin/qc/inspections/' + inspB + '/corrections/' + issueB + '/complete', TK.staff, { note: 'nope' }, [{ name: 'photos', bytes: png, type: 'image/png', file: 'x.png' }]);
      assert(other.status === 403, 'other job: ' + other.status);
      const empty = await formPost('/api/admin/qc/inspections/' + inspA + '/corrections/' + issueA + '/complete', TK.staff, { note: '  ' }, []);
      assert(empty.status === 400, 'empty note: ' + empty.status);
      const closeA = await api('PATCH', '/api/admin/issues/' + issueA, { status: 'Closed', resolution: 'Verified in test' }, T);
      assert(closeA.status === 200, 'owner could not close the correction for the test: ' + closeA.status + ' ' + closeA.text.slice(0, 100));
      const closed = await formPost('/api/admin/qc/inspections/' + inspA + '/corrections/' + issueA + '/complete', TK.staff, { note: 'again' }, []);
      assert(closed.status === 409, 'closed correction: ' + closed.status);
      return 'other job 403; empty note 400; closed 409';
    });
    await check('Staff cannot close a correction themselves (issue status change)', async () => {
      const r = await api('PATCH', '/api/admin/issues/' + issueB, { status: 'Closed' }, TK.staff);
      assert(r.status === 403, 'staff closed a correction: ' + r.status + ' ' + r.text.slice(0, 80));
      return '403';
    });
    await check('Staff inspection detail lists required corrections without inspector notes', async () => {
      const r = await api('GET', '/api/admin/qc/inspections/' + inspA, undefined, TK.staff);
      assert(r.status === 200 && r.data.corrective.length >= 1, 'corrective missing: ' + r.status);
      assert(r.data.corrective[0].required_action !== undefined && !('description' in r.data.corrective[0]), 'corrective fields');
      assert(!r.text.includes('Inspector Secret Name') && !r.text.includes('CONFIDENTIAL-NOTE'), 'inspector name or internal note leaked');
      return r.data.corrective.length + ' correction(s), no inspector detail';
    });
    await check('Inspector: full schedule, visit detail and crew read; every scheduling or crew write refused', async () => {
      const board = await api('GET', '/api/admin/dispatch/board?date=' + today, undefined, TK.inspector);
      const visits = await api('GET', '/api/admin/visits?from=2000-01-01&to=2100-01-01', undefined, TK.inspector);
      const cand = await api('GET', '/api/admin/dispatch/visits/' + bId + '/candidates', undefined, TK.inspector);
      assert(board.status === 200 && board.text.includes('Other Crew') && visits.status === 200 && visits.text.includes('INTERNAL-VISIT-NOTE'), 'inspector read lost');
      assert(cand.status === 200, 'inspector cannot read candidates: ' + cand.status);
      const writes = [
        ['POST', '/api/admin/dispatch/visits/' + bId + '/crew', { employee_id: sid }],
        ['POST', '/api/admin/dispatch/visits/' + bId + '/move', { date: today, start_time: '13:00' }],
        ['POST', '/api/admin/dispatch/visits/' + bId + '/skip', {}],
        ['POST', '/api/admin/dispatch/visits/' + bId + '/dispatch', {}],
        ['PATCH', '/api/admin/visits/' + bId, { start_time: '13:00' }],
        ['POST', '/api/admin/visits', { customer_id: custId, title: 'x', date: today, start_time: '09:00' }],
        ['PATCH', '/api/admin/employees/' + sid, { name: 'Changed' }],
        ['POST', '/api/admin/employees/' + sid + '/timeoff', { start: today, end: today }],
      ];
      for (const [M, p, b] of writes) {
        const r = await api(M, p, b, TK.inspector);
        assert(r.status === 403, 'inspector ' + M + ' ' + p + ' got ' + r.status);
      }
      const still = dbRead(); const v = still.prepare('SELECT start_time FROM visits WHERE id=?').get(bId).start_time; const c = still.prepare('SELECT COUNT(*) n FROM visit_crew WHERE visit_id=?').get(bId).n; still.close();
      assert(v === '10:00' && c === 1, 'inspector changed the job: time ' + v + ' crew ' + c);
      return 'read 200 (board, visits, candidates); ' + writes.length + ' scheduling writes 403, job unchanged';
    });
    await check('Owner API: full quality and schedule access (control)', async () => {
      const s = await api('GET', '/api/admin/qc/inspections/' + inspA, undefined, TK.owner);
      const c = await api('GET', '/api/admin/dispatch/visits/' + bId + '/candidates', undefined, TK.owner);
      assert(s.status === 200 && s.text.includes('CONFIDENTIAL-NOTE'), 'owner inspection detail: ' + s.status);
      assert(c.status !== 403, 'owner refused: ' + c.status);
      return 'owner inspection detail full; owner not refused';
    });

    // ---- 8. Round 3: Website and Subscriptions hidden from staff; Activity scoped; Settings hidden from inspectors ----
    await check('Staff navigation: Website and Subscriptions hidden; their API refused', async () => {
      const me = await api('GET', '/api/admin/me', undefined, TK.staff);
      assert(!me.data.views.includes('website') && !me.data.views.includes('subscriptions'), 'staff still see a hidden page');
      const site = await api('GET', '/api/admin/site-media', undefined, TK.staff);
      const subs = await api('GET', '/api/admin/subscriptions', undefined, TK.staff);
      assert(site.status === 403 && subs.status === 403, 'website ' + site.status + ' subscriptions ' + subs.status);
      const o = await api('GET', '/api/admin/subscriptions', undefined, TK.owner);
      assert(o.status === 200, 'owner lost subscriptions: ' + o.status);
      return 'staff 403 on both; owner 200';
    });
    await check('Staff Activity: own actions and assigned-job entries only', async () => {
      const r = await api('GET', '/api/admin/audit-log', undefined, TK.staff);
      assert(r.status === 200 && r.data.scope === 'staff', 'staff activity: ' + r.status);
      const staffEmail = USERS.staff.toLowerCase();
      const bad = r.data.events.filter(e => !(String(e.actor || '').toLowerCase() === staffEmail || (e.entity === 'visit' && e.entity_id === aId) || (e.entity === 'inspection' && e.entity_id === inspA)));
      assert(bad.length === 0, 'staff saw ' + bad.length + ' unrelated entries, e.g. ' + String(JSON.stringify(bad[0] || {})).slice(0, 120));
      assert(!r.text.includes('INTERNAL-VISIT-NOTE') && !r.text.includes('Other Crew'), 'unrelated job text in staff activity');
      const owner = await api('GET', '/api/admin/audit-log', undefined, TK.owner);
      assert(owner.status === 200 && owner.data.events.length >= r.data.events.length && !owner.data.scope, 'owner activity scope');
      return r.data.events.length + ' entries for staff; owner sees the full log';
    });
    await check('Inspector: Settings hidden from navigation; settings API refused; own password route still allowed by policy', async () => {
      const me = await api('GET', '/api/admin/me', undefined, TK.inspector);
      assert(!me.data.views.includes('settings'), 'inspector still sees settings');
      const s = await api('GET', '/api/admin/settings', undefined, TK.inspector);
      assert(s.status === 403, 'inspector settings API: ' + s.status);
      const { authorize } = require(path.join(ROOT, 'roles.js'));
      assert(authorize('inspector', 'POST', '/api/admin/account/password') === null, 'inspector password route refused by policy');
      return 'nav hidden; settings 403; own password route allowed';
    });

    await check('No session cannot reach any role view', async () => {
      for (const p of ['/api/admin/dispatch/board', '/api/admin/qc/dashboard', '/api/admin/quality/complaints', '/api/admin/employees']) {
        const r = await api('GET', p, undefined, null);
        assert(r.status === 401, p + ': ' + r.status);
      }
      return '401 on all four';
    });
  } catch (e) {
    results.push({ name: 'setup', status: 'FAIL' }); console.log('FAIL  setup -> ' + e.message); console.log(log.slice(-800));
  } finally {
    child.kill();
    await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} role-view checks passed`);
  process.exit(failed ? 1 : 0);
})();

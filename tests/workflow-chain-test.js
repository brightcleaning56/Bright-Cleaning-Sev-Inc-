// Contract-to-project chain: proposal -> sent -> customer approval -> draft contract and planning project -> contract countersigned
// -> readiness -> dispatch approval -> billing handoff refused until the job is completed.
// Starts its own server on a temporary database (port 3999) and always stops it. Mail goes to a local test server that keeps it in memory; no payment is taken.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.join(__dirname, '..');
const bcrypt = require(path.join(ROOT, 'node_modules', 'bcryptjs'));
const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const PORT = 3999, BASE = `http://127.0.0.1:${PORT}`, SMTP_TEST_PORT = 2799;
const OWNER = 'owner@example.test', OWNER_PW = 'Owner-test-password-123';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-chain-'));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
let child = null, smtp = null;
function stop() { if (child && !child.killed) { try { child.kill(); } catch {} } if (smtp) { try { smtp.close(); } catch {} } }
process.on('exit', stop);
process.on('SIGINT', () => { stop(); process.exit(1); });
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name + (ev ? '  (' + ev + ')' : '')); }
  catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + '  -> ' + e.message); }
}
async function waitHealthy() {
  for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {} await new Promise(r => setTimeout(r, 500)); }
  throw new Error('server did not start');
}

(async () => {
  const { SMTPServer } = require(path.join(ROOT, 'node_modules', 'smtp-server'));
  const mailbox = [];
  smtp = new SMTPServer({
    authOptional: true, allowInsecureAuth: true, disabledCommands: ['STARTTLS'],
    onAuth(auth, session, cb) { cb(null, { user: auth.username }); },
    onData(stream, session, cb) { let raw = ''; stream.on('data', d => raw += d); stream.on('end', () => { mailbox.push({ to: session.envelope.rcptTo.map(r => r.address), raw }); cb(); }); }
  });
  await new Promise(r => smtp.listen(SMTP_TEST_PORT, '127.0.0.1', r));

  const env = {
    ...process.env, NODE_ENV: 'development', PORT: String(PORT), DATA_DIR: path.join(dir, 'data'), UPLOAD_DIR: path.join(dir, 'uploads'),
    JWT_SECRET: 'workflow-chain-test-secret-0123456789abcdef', ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: bcrypt.hashSync(OWNER_PW, 4),
    PUBLIC_BASE_URL: BASE, DISABLE_SCHEDULER: '1',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(SMTP_TEST_PORT), SMTP_SECURE: 'false', SMTP_USER: 'test', SMTP_PASS: 'test', FROM_EMAIL: 'info@brightclean.net'
  };
  delete env.STRIPE_SECRET_KEY; delete env.ANTHROPIC_API_KEY;
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore' });
  await waitHealthy();

  const req = async (method, url, token, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const tvOf = email => {
    const d = new Database(path.join(env.DATA_DIR, 'brightclean.db'), { readonly: true });
    try { const r = d.prepare('SELECT token_ver FROM admin_users WHERE lower(email)=?').get(email.toLowerCase()); if (r) return r.token_ver || 0; const s = d.prepare("SELECT value FROM settings WHERE key='owner_token_ver'").get(); return s ? Number(s.value) || 0 : 0; }
    finally { d.close(); }
  };
  const mint = email => jwt.sign({ role: 'admin', email, tv: tvOf(email), mfa: true }, env.JWT_SECRET, { expiresIn: '1h' });
  const owner = mint(OWNER);
  // The company W-9 goes with every invoice email; this flow sends invoices, so it is on file first.
  await req('POST', '/api/admin/company/w9', owner, { file: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test w-9').toString('base64') });
  const mk = await req('POST', '/api/admin/users', owner, { email: 'sales.chain@example.test', name: 'Sales Test', password: 'Sales-test-password-123', role: 'sales' });
  assert(mk.status === 201, 'create sales user ' + mk.status);
  const sales = mint('sales.chain@example.test');

  let est = null, con = null, prj = null;

  await check('1 Proposal: a priced proposal is created for a general contractor', async () => {
    const r = await req('POST', '/api/admin/estimates', owner, {
      customer_name: 'Dana Builder', company: 'Riverside Builders', email: 'dana.builder@example.test', project_name: 'Riverside Lofts final clean',
      site_address: '400 Demo Ave, Testville', scope: 'Final clean of 36,000 SF, three phases', area_sqft: 36000, production_rate: 2000,
      labor_hours: 18, labor_rate: 24, supplies_cost: 400, equipment_cost: 150, overhead_pct: 10, margin_pct: 35, proposal_total: 6200,
      line_items: [{ description: 'Final clean', amount: 6200 }], expires_on: '2027-06-30'
    });
    assert(r.status === 201, 'create ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 220));
    est = r.body.estimate || r.body;
    assert(est.id, 'estimate id');
    assert(r.body.notice && /You entered \$6200\.00/.test(r.body.notice) && /uses \$1761\.56/.test(r.body.notice), 'price notice: ' + r.body.notice);
    assert((r.body.flags || []).some(x => x.level === 'warn' && /Below the typical cleaning price/.test(x.text)), 'per-sq-ft warning shown');
    const back = await req('GET', '/api/admin/estimates/' + est.id, owner); est = back.body.estimate || back.body;
    assert((est.flags || []).some(x => x.level === 'warn' && /Below the typical cleaning price/.test(x.text)), 'GET estimate carries the warning');
    return `proposal ${est.id}, status ${est.status}, proposal_total ${est.proposal_total}, total_cost ${est.total_cost}, margin ${est.margin_pct}`;
  });

  await check('2 Proposal: sent to the customer by email; status becomes Sent', async () => {
    const r = await req('POST', `/api/admin/estimates/${est.id}/send`, owner, {});
    assert(r.status === 200, 'send ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    const st = await req('GET', `/api/admin/estimates/${est.id}`, owner);
    est = st.body.estimate || st.body;
    assert(est.status === 'Sent', 'status ' + est.status);
    assert(mailbox.some(m => m.to.includes('dana.builder@example.test')), 'proposal email reached the test mailbox');
    return 'emailed to the customer on the local test mailbox; status Sent';
  });

  await check('3 Customer approval needs the signer name and agreement', async () => {
    const noName = await req('POST', `/api/proposal/${est.public_token}/respond`, null, { decision: 'approve', agree: true });
    assert(noName.status === 400, 'no name ' + noName.status);
    const noAgree = await req('POST', `/api/proposal/${est.public_token}/respond`, null, { decision: 'approve', signer_name: 'Dana Builder' });
    assert(noAgree.status === 400, 'no agreement ' + noAgree.status);
    return '400 without name or agreement';
  });

  await check('4 Customer approves: the proposal is Approved and a draft contract and planning project are created', async () => {
    const ok = await req('POST', `/api/proposal/${est.public_token}/respond`, null, { decision: 'approve', signer_name: 'Dana Builder', agree: true });
    assert(ok.status === 200, 'approval ' + ok.status + ' ' + JSON.stringify(ok.body).slice(0, 200));
    const cs = await req('GET', '/api/admin/contracts2', owner);
    const contracts = (cs.body.contracts || []).filter(c => c.estimate_id === est.id);
    assert(contracts.length === 1, 'contract count ' + contracts.length);
    con = contracts[0];
    assert(con.status === 'Draft', 'contract is ' + con.status);
    const ps = await req('GET', '/api/admin/pm/projects', owner);
    const projects = (ps.body.projects || []).filter(p => p.contract_id === con.id);
    assert(projects.length === 1, 'project count ' + projects.length);
    prj = projects[0];
    assert(prj.status === 'Planning', 'project is ' + prj.status);
    return `contract ${con.number || con.id} Draft, project ${prj.id} Planning`;
  });

  await check('5 A second approval is refused and creates no second contract', async () => {
    const again = await req('POST', `/api/proposal/${est.public_token}/respond`, null, { decision: 'approve', signer_name: 'Dana Builder', agree: true });
    assert(again.status === 409, 'second approval ' + again.status);
    const cs = await req('GET', '/api/admin/contracts2', owner);
    assert((cs.body.contracts || []).filter(c => c.estimate_id === est.id).length === 1, 'still one contract');
    return '409; still one contract';
  });

  await check('6 Contract needs its dates before it can be sent for signature; then it is sent', async () => {
    const early = await req('POST', `/api/admin/contracts2/${con.id}/send`, owner, {});
    assert(early.status === 400 && /start date/i.test(early.body.error || ''), 'send without dates ' + early.status);
    const dated = await req('PATCH', `/api/admin/contracts2/${con.id}`, owner, { start_date: '2026-12-01', end_date: '2027-06-30' });
    assert(dated.status === 200, 'add dates ' + dated.status + ' ' + JSON.stringify(dated.body).slice(0, 160));
    const sent = await req('POST', `/api/admin/contracts2/${con.id}/send`, owner, {});
    assert(sent.status === 200, 'send ' + sent.status + ' ' + JSON.stringify(sent.body).slice(0, 160));
    return 'refused without dates; sent after dates added';
  });

  await check('7 Sales cannot countersign; the owner countersigns and the contract becomes Active and the project Contracted', async () => {
    const s = await req('POST', `/api/admin/contracts2/${con.id}/countersign`, sales, { name: 'Sales Test' });
    assert(s.status === 403, 'sales countersign ' + s.status);
    const c = await req('POST', `/api/admin/contracts2/${con.id}/countersign`, owner, { name: 'Test Owner' });
    assert(c.status === 200, 'countersign ' + c.status + ' ' + JSON.stringify(c.body).slice(0, 200));
    const cs = await req('GET', '/api/admin/contracts2', owner);
    const row = (cs.body.contracts || []).find(x => x.id === con.id);
    assert(row && row.status === 'Active', 'contract status ' + (row && row.status));
    // The executed copy is frozen: a SHA-256 of the signed content is kept, and countersigning again is refused.
    assert(row && /^[0-9a-f]{64}$/.test(row.executed_hash || '') && typeof row.executed_snapshot === 'string' && row.executed_snapshot.includes('"value"'), 'executed snapshot and hash are kept');
    const again = await req('POST', `/api/admin/contracts2/${con.id}/countersign`, owner, { name: 'Test Owner' });
    assert(again.status === 409, 'second countersign refused ' + again.status);
    const ps = await req('GET', '/api/admin/pm/projects', owner);
    const p = (ps.body.projects || []).find(x => x.id === prj.id);
    assert(p && p.status === 'Contracted', 'project status ' + (p && p.status));
    return `contract Active (${row.signature_status}); project Contracted`;
  });

  await check('8 Dispatch is refused until every readiness item is confirmed', async () => {
    const d = await req('POST', `/api/admin/pm/projects/${prj.id}/approve-dispatch`, owner, {});
    assert(d.status === 409 && /readiness/i.test(d.body.error || ''), 'dispatch early ' + d.status + ' ' + JSON.stringify(d.body).slice(0, 160));
    return '409: ' + d.body.error.slice(0, 120);
  });

  await check('9 All six readiness items are confirmed, then dispatch is approved', async () => {
    for (const key of ['staffing', 'dates', 'access', 'equipment', 'supplies', 'safety']) {
      const r = await req('POST', `/api/admin/pm/projects/${prj.id}/readiness`, owner, { key, note: 'test' });
      assert(r.status === 200, key + ' ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 120));
    }
    // Dispatch needs a planned start date (the start-date rule).
    const sdt = await req('PATCH', `/api/admin/pm/projects/${prj.id}`, owner, { start_date: '2026-11-10' });
    assert(sdt.status === 200, 'start date ' + sdt.status);
    const d = await req('POST', `/api/admin/pm/projects/${prj.id}/approve-dispatch`, owner, {});
    assert(d.status === 200, 'dispatch ' + d.status + ' ' + JSON.stringify(d.body).slice(0, 200));
    return '6 of 6 confirmed; dispatch approved';
  });

  await check('10 Sales cannot approve dispatch; billing is refused until the job is completed', async () => {
    const sd = await req('POST', `/api/admin/pm/projects/${prj.id}/approve-dispatch`, sales, {});
    assert(sd.status === 403, 'sales dispatch ' + sd.status);
    const b = await req('POST', `/api/admin/pm/projects/${prj.id}/billing-handoff`, owner, {});
    assert(b.status === 409 && /complete/i.test(b.body.error || ''), 'billing before completion ' + b.status + ' ' + JSON.stringify(b.body).slice(0, 160));
    return `sales 403; billing 409: ${b.body.error.slice(0, 100)}`;
  });

  let taskId = null, invId = null;
  await check('11 Work is scheduled: a one-time visit is added to the project and goes live (dispatch approved)', async () => {
    const r = await req('POST', `/api/admin/pm/projects/${prj.id}/work-orders`, owner, { frequency: 'once', start: require('../bizdate').today(), count: 1 });
    assert(r.status === 201 || r.status === 200, 'work order ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    const vs = await req('GET', '/api/admin/visits?from=2026-01-01&to=2027-12-31', owner);
    const mine = (vs.body.visits || []).filter(v => v.project_id === prj.id);
    assert(mine.length >= 1, 'visits on project ' + mine.length);
    assert(mine.every(v => v.status === 'Scheduled'), 'statuses ' + mine.map(v => v.status).join(','));
    return `${mine.length} visit(s) Scheduled`;
  });

  await check('12 Project moves to In Progress; then the open task blocks completion', async () => {
    const started = await req('PATCH', `/api/admin/pm/projects/${prj.id}`, owner, { actual_start: '2026-12-01' });
    assert(started.status === 200, 'start ' + started.status + ' ' + JSON.stringify(started.body).slice(0, 200));
    const ip = await req('GET', `/api/admin/pm/projects/${prj.id}`, owner);
    assert(ip.body.project.status === 'In Progress', 'status should follow the work: ' + ip.body.project.status);
    const t = await req('POST', `/api/admin/pm/projects/${prj.id}/tasks`, owner, { title: 'Final clean and punch list', phase: 'Execution', weight: 5 });
    assert(t.status === 201, 'task ' + t.status + ' ' + JSON.stringify(t.body).slice(0, 160));
    taskId = (t.body.task || t.body).id;
    const early = await req('GET', `/api/admin/pm/projects/${prj.id}`, owner);
    assert(early.body.project.status === 'In Progress' && (early.body.project.status_next || []).some(x => /open task/.test(x)), 'open task should block completion: ' + JSON.stringify(early.body.project.status_next));
    return 'In Progress; completion blocked by the open task';
  });

  await check('13 Task done and verified by the owner; a quality inspection is signed and passes; the customer signs off', async () => {
    const done = await req('PATCH', `/api/admin/pm/tasks/${taskId}`, owner, { status: 'Done' });
    assert(done.status === 200, 'task done ' + done.status + ' ' + JSON.stringify(done.body).slice(0, 160));
    const ver = await req('PATCH', `/api/admin/pm/tasks/${taskId}`, owner, { status: 'Verified' });
    assert(ver.status === 200, 'task verified ' + ver.status + ' ' + JSON.stringify(ver.body).slice(0, 160));
    const tpls = await req('GET', '/api/admin/qc/templates', owner);
    const tplFor = (tpls.body.templates || []).find(x => x.active) || (tpls.body.templates || [])[0];
    const c = await req('POST', '/api/admin/qc/inspections', owner, { area: 'Riverside Lofts - final walk', date: '2026-12-02', template_id: tplFor.id, itype: 'Internal', project_id: prj.id });
    assert(c.status === 201, 'inspection ' + c.status + ' ' + JSON.stringify(c.body).slice(0, 200));
    invId = (c.body.inspection || c.body).id;
    const cur = await req('GET', `/api/admin/qc/inspections/${invId}`, owner);
    const items = (cur.body.inspection || cur.body).items.map(i => ({ ...i, result: 'Pass', note: '' }));
    const rated = await req('PATCH', `/api/admin/qc/inspections/${invId}`, owner, { items });
    assert(rated.status === 200, 'rate ' + rated.status);
    const signed = await req('POST', `/api/admin/qc/inspections/${invId}/sign`, owner, { name: 'Test Inspector' });
    assert(signed.status === 200, 'sign ' + signed.status + ' ' + JSON.stringify(signed.body).slice(0, 160));
    // The crew completes the visit in the field (checklist, office review, time closed out). This test sets the visit Done directly,
    // as the other suites do, because the field steps are covered elsewhere. Sign-off needs a completed visit on the project.
    // Gap 6 (Nov 2026): sign-off before any completed visit is refused. The refusal writes nothing.
    const early6 = await req('POST', `/api/admin/pm/projects/${prj.id}/signoff`, owner, { name: 'Dana Builder', title: 'Site manager' });
    assert(early6.status === 409 && /completed visit/.test(early6.body.error || ''), 'sign-off before work ' + early6.status + ' ' + JSON.stringify(early6.body).slice(0, 160));
    { const w = new Database(path.join(env.DATA_DIR, 'brightclean.db')); const at = new Date().toISOString(); w.prepare("UPDATE visits SET status='Done', completed_at=?, updated_at=? WHERE project_id=?").run(at, at, prj.id); w.close(); }
    const so = await req('POST', `/api/admin/pm/projects/${prj.id}/signoff`, owner, { name: 'Dana Builder', title: 'Site manager' });
    assert(so.status === 200, 'sign-off ' + so.status + ' ' + JSON.stringify(so.body).slice(0, 160));
    return `task verified; inspection ${invId} signed; customer sign-off recorded`;
  });

  await check('14 Project completes; the draft billing invoice is created for the contract value and not sent', async () => {
    const handSet = await req('POST', `/api/admin/pm/projects/${prj.id}/status`, owner, { status: 'Completed' });
    assert(handSet.status === 409 && /changes by itself/.test(handSet.body.error || ''), 'hand-set Completed refused ' + handSet.status);
    const doneNow = await req('GET', `/api/admin/pm/projects/${prj.id}`, owner);
    const done = { status: doneNow.body.project.status === 'Completed' ? 200 : 409, body: { error: doneNow.body.project.status } };
    assert(done.status === 200, 'Completed by the work ' + done.status + ' ' + JSON.stringify(done.body).slice(0, 260));
    const b = await req('POST', `/api/admin/pm/projects/${prj.id}/billing-handoff`, owner, {});
    // Completing the project already creates the draft invoice (pm.js), so the explicit handoff may report it as existing.
    assert((b.status === 200 || b.status === 201 || (b.status === 409 && b.body.invoice_id)), 'billing ' + b.status + ' ' + JSON.stringify(b.body).slice(0, 200));
    if (b.status === 409) b.body = { invoice_id: b.body.invoice_id, amount: null, ...b.body };
    const cv = await req('GET', '/api/admin/contracts2', owner);
    const crow = (cv.body.contracts || []).find(x => x.id === con.id) || {};
    const list = await req('GET', '/api/admin/invoices', owner);
    const inv = (list.body.invoices || []).find(x => x.id === b.body.invoice_id);
    assert(inv, 'invoice in the list');
    // The invoice amount is before tax; the tax is its own line (tax_amount). Subtotal plus tax must equal the contract value.
    const billedTotal = Math.round((Number(inv.amount) + Number(inv.tax_amount || 0)) * 100) / 100;
    assert(billedTotal === Number(crow.value) || billedTotal === Number(est.proposal_total), 'handoff bills the contract value: billed ' + billedTotal + ' (subtotal ' + inv.amount + ' + tax ' + inv.tax_amount + '), contract value ' + crow.value);
    assert(inv.status === 'Draft', 'invoice status ' + inv.status);
    assert(Math.round((Number(inv.amount) + Number(inv.tax_amount || 0)) * 100) / 100 === Number(est.proposal_total), 'invoice equals the approved proposal total: ' + inv.amount + ' + tax ' + inv.tax_amount + ' vs ' + est.proposal_total);
    assert(!inv.sent_at, 'not sent');
    // Gap 7 (Nov 2026): a manual payment on a Draft invoice is refused. The refusal writes nothing.
    const payDraft = await req('POST', `/api/admin/invoices/${inv.id}/payment`, owner, { amount: 1 });
    assert(payDraft.status === 409 && /Send this invoice/.test(payDraft.body.error || ''), 'payment on draft ' + payDraft.status);
    // Gap 7 path: with no mail, the owner records the invoice as sent outside email (note required); then a payment is accepted.
    const rv = await req('POST', `/api/admin/invoices/${inv.id}/review`, owner, {});
    assert(rv.status === 200, 'review ' + rv.status + ' ' + JSON.stringify(rv.body).slice(0, 160));
    const rs = await req('POST', `/api/admin/invoices/${inv.id}/record-sent`, owner, {});
    assert(rs.status === 400 && /Say how/.test(rs.body.error || ''), 'record-sent needs a note ' + rs.status);
    const rs2 = await req('POST', `/api/admin/invoices/${inv.id}/record-sent`, owner, { note: 'Mailed paper copy to the customer' });
    assert(rs2.status === 200 && rs2.body.invoice && rs2.body.invoice.status === 'Sent', 'record-sent ' + rs2.status + ' ' + JSON.stringify(rs2.body).slice(0, 160));
    const payOk = await req('POST', `/api/admin/invoices/${inv.id}/payment`, owner, { amount: 1 });
    assert(payOk.status === 200 || payOk.status === 201, 'payment after record-sent ' + payOk.status + ' ' + JSON.stringify(payOk.body).slice(0, 160));
    // Duplicate submission: the same amount again within a minute (a double click or retry) is refused, not recorded twice.
    const payDup = await req('POST', `/api/admin/invoices/${inv.id}/payment`, owner, { amount: 1 });
    assert(payDup.status === 409, 'duplicate payment ' + payDup.status + ' ' + JSON.stringify(payDup.body).slice(0, 160));
    // PDF output: the invoice download is served as a PDF (content type and %PDF header). Its text is not checked.
    const pdfRes = await fetch(BASE + `/api/admin/invoices/${inv.id}/pdf`, { headers: { Authorization: 'Bearer ' + owner } });
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    assert(pdfRes.status === 200 && /application\/pdf/.test(pdfRes.headers.get('content-type') || ''), 'invoice pdf ' + pdfRes.status + ' ' + pdfRes.headers.get('content-type'));
    assert(pdfBuf.slice(0, 5).toString() === '%PDF-', 'invoice pdf starts with %PDF-');
    const again = await req('POST', `/api/admin/pm/projects/${prj.id}/billing-handoff`, owner, {});
    assert(again.status === 409, 'second handoff ' + again.status);
    return `draft invoice ${inv.invoice_number} for $${inv.amount}, not sent; second handoff refused`;
  });

  await check('15 Completed project cannot be reopened from the status control', async () => {
    const r = await req('POST', `/api/admin/pm/projects/${prj.id}/status`, owner, { status: 'In Progress' });
    assert(r.status === 409, 'reopen ' + r.status);
    return '409: ' + r.body.error.slice(0, 100);
  });

  await check('16 Labor with real hours: an approved hour entry on the job shows its hours and cost in the labor report (gap 8)', async () => {
    // Gap 8 (Nov 2026): earlier runs had check-in and check-out seconds apart, so no hours or cost were produced. Here one approved
    // entry of one hour, priced at $30, is written for the job (the way the time sheet stores it), then the labor report is read.
    const now = Date.now(), inAt = new Date(now - 2 * 3600e3).toISOString(), outAt = new Date(now - 3600e3).toISOString();
    const ce = await req('POST', '/api/admin/employees', owner, { name: 'Labor Test Crew', role: 'Crew', hourly_rate: 30 });
    assert(ce.status === 201 || ce.status === 200, 'create employee ' + ce.status + ' ' + JSON.stringify(ce.body).slice(0, 160));
    { const w = new Database(path.join(env.DATA_DIR, 'brightclean.db')); const emp = { id: ce.body.id || (ce.body.employee && ce.body.employee.id) || w.prepare("SELECT id FROM employees WHERE name='Labor Test Crew'").get().id };
      assert(emp.id, 'employee id'); const at = new Date().toISOString();
      w.prepare("INSERT INTO time_entries(employee_id, project_id, clock_in, clock_out, minutes, source, approved_by, approved_at, labor_cost, created_at) VALUES(?,?,?,?,60,'test','Test Owner',?,30,?)").run(emp.id, prj.id, inAt, outAt, at, at);
      w.close(); }
    const day = d => new Date(now + d * 86400e3).toISOString().slice(0, 10);
    const lr = await req('GET', `/api/admin/reports/labor?from=${day(-3)}&to=${day(2)}`, owner);
    assert(lr.status === 200, 'labor report ' + lr.status + ' ' + JSON.stringify(lr.body).slice(0, 160));
    const tot = lr.body.totals || {};
    assert(Number(tot.hours) >= 1, 'total hours ' + tot.hours);
    assert(Math.abs(Number(tot.cost) - 30) < 0.01, 'total cost ' + tot.cost);
    return `labor report: ${tot.hours} hour(s), $${tot.cost} approved cost`;
  });

  stop();
  await new Promise(r => setTimeout(r, 500));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FAIL setup -> ' + e.message); stop(); process.exit(1); });

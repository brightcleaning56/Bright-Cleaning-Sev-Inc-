const { schedInterval, schedulerDisabled } = require('./sched-guard');
// Quality complaint cases (Quality & Inspections → Customer Complaints) + Autopilot foundation (event/action log with
// owners, evidence and policy). A complaint from any source (AI call, call→issue, manual issue, website) becomes ONE case,
// keyed by its source so retries never duplicate. The AI/system coordinates; people own corrective work, approvals and closure.
module.exports = function mountComplaints(app, ctx) {
  const { db, auth, logAction, clean, adminEmail, getMailer } = ctx;
  const P = require('./people'); P.ensureSchema(db);
  const now = () => new Date().toISOString(), today = () => require('./bizdate').today();
  db.exec(`CREATE TABLE IF NOT EXISTS quality_complaints(id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT NOT NULL, source_key TEXT UNIQUE NOT NULL,
      source_call_id INTEGER, source_issue_id INTEGER, customer_id INTEGER, project_id INTEGER, visit_id INTEGER, property TEXT, service_type TEXT, service_date TEXT,
      reported_at TEXT NOT NULL, category TEXT DEFAULT 'Cleaning quality', severity TEXT DEFAULT 'Normal', description TEXT, transcript TEXT, status TEXT NOT NULL DEFAULT 'NEW',
      info_needed TEXT, assigned_manager TEXT, supervisor TEXT, crew TEXT, response_due TEXT, investigation_notes TEXT, root_cause TEXT, resolution_summary TEXT,
      customer_accepted INTEGER, escalated_at TEXT, resolved_at TEXT, closed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS qc_cmp_status ON quality_complaints(status); CREATE INDEX IF NOT EXISTS qc_cmp_customer ON quality_complaints(customer_id);
    CREATE TABLE IF NOT EXISTS quality_complaint_history(id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_id INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, prev TEXT, next TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quality_complaint_actions(id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_id INTEGER NOT NULL, action_type TEXT NOT NULL, description TEXT, ref_type TEXT, ref_id INTEGER,
      assigned_to TEXT, due_at TEXT, status TEXT NOT NULL DEFAULT 'Open', completed_at TEXT, notes TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quality_complaint_comms(id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_id INTEGER NOT NULL, channel TEXT, direction TEXT, message TEXT, accepted INTEGER, actor TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ops_actions(id INTEGER PRIMARY KEY AUTOINCREMENT, workflow TEXT NOT NULL, ref_type TEXT, ref_id INTEGER, step TEXT NOT NULL, decided_by TEXT NOT NULL,
      status TEXT NOT NULL, owner TEXT, due_at TEXT, evidence TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
    CREATE INDEX IF NOT EXISTS ops_actions_ref ON ops_actions(ref_type, ref_id);`);
  const number = c => `QC-${1000 + c.id}`;
  const STAGES = ['NEW', 'TRIAGE', 'ASSIGNED', 'INVESTIGATING', 'CORRECTIVE_ACTION', 'REINSPECTION', 'CUSTOMER_CONFIRMATION', 'RESOLVED', 'CLOSED'];
  const SIDE = ['INFO_NEEDED', 'ON_HOLD', 'ESCALATED'];
  const LABEL = { NEW: 'New', TRIAGE: 'Triage', ASSIGNED: 'Assigned', INVESTIGATING: 'Investigating', CORRECTIVE_ACTION: 'Corrective action', REINSPECTION: 'Reinspection', CUSTOMER_CONFIRMATION: 'Customer confirmation', RESOLVED: 'Resolved', CLOSED: 'Closed', INFO_NEEDED: 'Information needed', ON_HOLD: 'On hold', ESCALATED: 'Escalated' };
  const OPEN = "status NOT IN ('RESOLVED','CLOSED')";
  const RESPONSE_HOURS = { Urgent: 4, High: 24, Normal: 48, Low: 72 };
  const setting = (k, d) => { try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; } catch { return d; } };
  // The default responsible person is a person (People Directory), not an email. Legacy email setting is read as a fallback.
  const qualityManagerPid = () => { const v = setting('quality_manager_person_id', ''); if (v && P.activePerson(db, v)) return Number(v); return P.personForSignInEmail(db, setting('quality_manager', '') || adminEmail || ''); };
  const roleOf = req => { const e = String((req.user && req.user.email) || '').toLowerCase(), ow = String(adminEmail || '').toLowerCase(); if (ow && e === ow) return 'owner'; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return (r && r.role) || 'staff'; };
  const manager = req => require('./roles').canRunOperations(roleOf(req)); const inspector = req => require('./roles').canInspect(roleOf(req));
  const who = req => (req && req.user && req.user.email) || 'Autopilot';
  const hist = (id, actor, action, prev, next) => db.prepare('INSERT INTO quality_complaint_history(complaint_id,actor,action,prev,next,created_at) VALUES(?,?,?,?,?,?)').run(id, actor, action, prev == null ? null : String(prev), next == null ? null : String(next), now());
  // owner is a person id (assignee_person_id on the autopilot step), never an email.
  const op = (refId, step, decided_by, status, evidence, ownerPid, due) => db.prepare('INSERT INTO ops_actions(workflow,ref_type,ref_id,step,decided_by,status,assignee_person_id,due_at,evidence,created_at,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('complaint-to-resolution', 'complaint', refId, step, decided_by, status, ownerPid == null ? null : Number(ownerPid), due || null, evidence ? String(evidence).slice(0, 1000) : null, now(), status === 'done' ? now() : null);
  const pname = pid => (pid == null ? null : P.displayName(db, pid));
  // Email goes to the person's sign-in address. A person with no sign-in (crew only) is not emailed; that is recorded on the case.
  const notifyPerson = async (pid, subject, text, refId) => {
    if (pid == null) { op(refId, 'Notify nobody', 'policy', 'blocked', 'no one is assigned'); return false; }
    const to = P.loginEmailFor(db, pid);
    if (!to) { op(refId, `Notify ${pname(pid) || 'assignee'}`, 'policy', 'blocked', 'no sign-in account: not emailed (assignment kept)', pid); return false; }
    return mail(to, subject, text, refId, pname(pid));
  };
  // label is the person's name for the case record (no email address is written to the case)
  const mail = async (to, subject, text, refId, label) => { const m = getMailer && getMailer(); const L = label || 'recipient'; if (!m || !to) { op(refId, 'Notify ' + (to ? L : 'nobody'), 'policy', 'failed', !to ? 'no recipient configured' : 'email not configured'); return false; }
    try { await m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || adminEmail, to, subject, text }); op(refId, `Notified ${L}`, 'policy', 'done', subject); return true; } catch (e) { op(refId, `Notify ${L}`, 'policy', 'failed', e.message); return false; } };
  const getC = id => db.prepare('SELECT * FROM quality_complaints WHERE id=?').get(id);

  // ---------------- create (idempotent by source) ----------------
  function createCase(src) {
    const key = String(src.source_key || ''); if (!key) return null;
    const ex = db.prepare('SELECT * FROM quality_complaints WHERE source_key=?').get(key); if (ex) return ex;
    const t = now(), sev = ['Urgent', 'High', 'Normal', 'Low'].includes(src.severity) ? src.severity : 'High';
    const id = db.prepare(`INSERT INTO quality_complaints(source_type,source_key,source_call_id,source_issue_id,customer_id,property,service_date,reported_at,category,severity,description,transcript,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'NEW',?,?)`).run(src.source_type || 'manual', key, src.call_id || null, src.issue_id || null, src.customer_id || null, src.property || null, src.service_date || null, src.reported_at || t,
      src.category || 'Cleaning quality', sev, String(src.description || '').slice(0, 4000), src.transcript ? String(src.transcript).slice(0, 20000) : null, t, t).lastInsertRowid;
    hist(id, src.actor || 'Autopilot', 'created', null, `from ${src.source_type}`);
    op(id, `Created complaint case QC-${1000 + id} from ${src.source_type}`, 'policy', 'done', String(src.description || '').slice(0, 300));
    autopilot(id);
    return getC(id);
  }
  // Autopilot: retrieve facts from the system (never invent), assign per policy, notify, request approval for corrective work.
  function autopilot(id) {
    const c = getC(id), missing = [];
    if (!c.customer_id) missing.push('customer (caller not matched to a customer)');
    let visit = null;
    if (c.customer_id) visit = db.prepare(`SELECT * FROM visits WHERE customer_id=? AND date<=? AND COALESCE(status,'')<>'Cancelled' ORDER BY date DESC, id DESC LIMIT 1`).get(c.customer_id, c.service_date || today());
    if (visit) {
      const crew = db.prepare('SELECT e.name FROM visit_crew vc JOIN employees e ON e.id=vc.employee_id WHERE vc.visit_id=?').all(visit.id).map(r => r.name);
      db.prepare('UPDATE quality_complaints SET visit_id=?, project_id=COALESCE(project_id,?), service_date=COALESCE(service_date,?), property=COALESCE(property,?), crew=? WHERE id=?')
        .run(visit.id, visit.project_id || null, visit.date, visit.address || null, crew.join(', ') || null, id);
      op(id, `Identified original job: visit #${visit.id} on ${visit.date}`, 'AI/system', 'done', `${visit.title}${visit.address ? ' · ' + visit.address : ''}`);
      op(id, crew.length ? `Identified crew: ${crew.join(', ')}` : 'No crew recorded on the original job', 'AI/system', crew.length ? 'done' : 'blocked', crew.length ? `visit #${visit.id}` : 'crew assignment missing on visit');
      if (!crew.length) missing.push('crew on the original job');
    } else { op(id, 'Original job not found in the schedule', 'AI/system', 'blocked', c.customer_id ? 'no past visit for this customer' : 'no customer'); missing.push('original job / service date'); }
    const c2 = getC(id);
    if (!c2.property) { const cu = c2.customer_id ? db.prepare('SELECT address FROM customers WHERE id=?').get(c2.customer_id) : null; if (cu && cu.address) db.prepare('UPDATE quality_complaints SET property=? WHERE id=?').run(cu.address, id); else missing.push('property / service location'); }
    if (c2.customer_id) { const insp = db.prepare("SELECT id, area, date, score FROM inspections WHERE customer_id=? AND passed=0 AND COALESCE(date,created_at)>=? ORDER BY id DESC LIMIT 1").get(c2.customer_id, new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10));
      op(id, insp ? `Found a failed inspection in the last 14 days (#${insp.id}, ${insp.area})` : 'No failed inspection in the last 14 days', 'AI/system', 'done', insp ? `score ${insp.score}` : ''); }
    const mgr = qualityManagerPid(), due = new Date(Date.now() + (RESPONSE_HOURS[c.severity] || 24) * 3600e3).toISOString();
    db.prepare("UPDATE quality_complaints SET assignee_person_id=?, response_due=?, info_needed=?, status=?, updated_at=? WHERE id=?").run(mgr || null, due, missing.length ? missing.join('; ') : null, missing.length ? 'INFO_NEEDED' : (mgr ? 'ASSIGNED' : 'TRIAGE'), now(), id);
    hist(id, 'Autopilot', 'status', 'NEW', missing.length ? 'INFO_NEEDED' : (mgr ? 'ASSIGNED' : 'TRIAGE'));
    op(id, mgr ? `Assigned to quality manager ${mgr}` : 'No quality manager configured', 'policy', mgr ? 'done' : 'blocked', `response due ${due.slice(0, 16).replace('T', ' ')} UTC (${c.severity})`, mgr, due);
    if (missing.length) op(id, `Information needed: ${missing.join('; ')}`, 'AI/system', 'blocked', 'Manager to confirm; nothing was guessed', mgr, due);
    op(id, 'Schedule corrective cleaning', 'policy', 'needs_approval', 'Corrective work requires a manager decision (policy). No refund or credit is created automatically.', mgr, due);
    notifyPerson(mgr, `New complaint ${number({ id })}: ${String(c.description || '').slice(0, 60)}`, `${c.description}\n\nSeverity: ${c.severity}. Respond by ${due.slice(0, 16).replace('T', ' ')} UTC.${missing.length ? '\nInformation needed: ' + missing.join('; ') : ''}\nOpen Quality & Inspections → Customer complaints → ${number({ id })}.`, id);
  }
  app.locals.createComplaintCase = createCase;
  // Every complaint issue (any source) gets a case; runs often and on demand, idempotent by source key.
  let sync = function () {
    try {
      const rows = db.prepare("SELECT i.* FROM customer_issues i WHERE i.type='complaint' AND NOT EXISTS (SELECT 1 FROM quality_complaints q WHERE q.source_key='issue:'||i.id) ORDER BY i.id LIMIT 50").all();
      for (const i of rows) {
        const call = (() => { try { return db.prepare('SELECT id, transcript, provider_sid FROM calls WHERE issue_id=? ORDER BY id LIMIT 1').get(i.id); } catch { return null; } })();
        createCase({ source_type: call ? (i.created_by === 'AI receptionist' ? 'AI phone call' : 'phone call') : 'issue', source_key: 'issue:' + i.id, issue_id: i.id, call_id: call ? call.id : null, customer_id: i.customer_id, property: i.property, description: [i.title, i.description].filter(Boolean).join('\n\n'), transcript: call ? call.transcript : null, severity: i.priority === 'Urgent' ? 'Urgent' : i.priority === 'High' ? 'High' : 'Normal', actor: i.created_by || 'Autopilot' });
      }
      // calls answered by the AI after the case was created: attach transcript + call link
      db.prepare("UPDATE quality_complaints SET source_call_id=(SELECT c.id FROM calls c WHERE c.issue_id=quality_complaints.source_issue_id ORDER BY c.id LIMIT 1), transcript=COALESCE(transcript,(SELECT c.transcript FROM calls c WHERE c.issue_id=quality_complaints.source_issue_id ORDER BY c.id LIMIT 1)) WHERE source_call_id IS NULL AND source_issue_id IS NOT NULL").run();
      // escalation: overdue response
      for (const c of db.prepare(`SELECT * FROM quality_complaints WHERE ${OPEN} AND escalated_at IS NULL AND response_due<? AND status IN ('NEW','TRIAGE','ASSIGNED','INFO_NEEDED')`).all(now())) {
        db.prepare("UPDATE quality_complaints SET status='ESCALATED', escalated_at=?, updated_at=? WHERE id=?").run(now(), now(), c.id); hist(c.id, 'Autopilot', 'status', c.status, 'ESCALATED');
        op(c.id, 'Escalated: response deadline passed', 'policy', 'done', `was ${LABEL[c.status]}, due ${c.response_due}`, c.assignee_person_id);
        mail(String(process.env.NOTIFY_EMAIL || adminEmail || ''), `Escalated complaint ${number(c)} (response overdue)`, `${c.description}\n\nAssigned to ${pname(c.assignee_person_id) || 'nobody'}; response was due ${c.response_due}.`, c.id);
        notifyPerson(c.assignee_person_id, `Overdue: ${number(c)} needs a response`, `Your response on ${number(c)} was due ${c.response_due}. Open Quality & Inspections → Customer complaints.`, c.id);
      }
    } catch (e) { console.error('complaint sync:', e.message); }
  }
  // Corrective visit done (by the crew on their phone, or marked done by the office) → action completed, case → Reinspection, manager emailed.
  function reconcileCorrective(by) {
    const rows = db.prepare("SELECT a.*, v.status vstatus, v.completed_at FROM quality_complaint_actions a JOIN visits v ON v.id=a.ref_id WHERE a.action_type='corrective_visit' AND a.status='Scheduled' AND v.status IN ('Done','Completed')").all();
    for (const a of rows) {
      const c = getC(a.complaint_id); if (!c) continue; const t = now();
      let photos = 0; try { photos = db.prepare("SELECT COUNT(*) n FROM documents WHERE visit_id=? AND kind='Photos'").get(a.ref_id).n; } catch { /* */ }
      db.prepare("UPDATE quality_complaint_actions SET status='Completed', completed_at=?, notes=? WHERE id=?").run(a.completed_at || t, `completed${by ? ' by ' + by : ''}; ${photos} photo(s)`, a.id);
      op(c.id, `Corrective cleaning completed (visit #${a.ref_id}${by ? ', ' + by : ''}, ${photos} photo(s))`, 'AI/system', 'done', 'crew completion verified: checklist done' + (photos ? ', photos attached' : ''));
      if (c.status === 'CORRECTIVE_ACTION') { db.prepare("UPDATE quality_complaints SET status='REINSPECTION', updated_at=? WHERE id=?").run(t, c.id); hist(c.id, 'Autopilot', 'status', c.status, 'REINSPECTION'); }
      notifyPerson(c.assignee_person_id, `Reinspect now: ${number(c)} corrective cleaning is done`, `The crew completed the corrective cleaning (visit #${a.ref_id}) with ${photos} photo(s).\nPlease inspect the area and record the reinspection on ${number(c)}.`, c.id);
    }
  }
  app.locals.onVisitDone = (vid, by) => reconcileCorrective(by);
  const sync0 = sync; sync = function () { sync0(); try { reconcileCorrective(); } catch (e) { console.error('corrective reconcile:', e.message); } };
  const timer = schedInterval(sync, Number(process.env.COMPLAINT_SYNC_MS || 20000)); timer.unref && timer.unref(); if (!schedulerDisabled()) setTimeout(sync, 1500).unref?.();
  ctx.syncComplaints = sync;

  // ---------------- read ----------------
  // Responses never carry the legacy email columns (kept in the table for the migration history only).
  const LEGACY_EMAIL_COLS = ['assigned_manager', 'supervisor'];
  const view = c => { if (!c) return c; const o = { ...c }; for (const k of LEGACY_EMAIL_COLS) delete o[k]; return { ...o, number: number(c), status_label: LABEL[c.status] || c.status, overdue: !!(c.response_due && c.response_due < now() && !['RESOLVED', 'CLOSED'].includes(c.status)) }; };
  app.get('/api/admin/quality/complaints', auth, (req, res) => {
    sync(); const w = [], a = [], q = req.query;
    if (q.status === 'open') w.push("q.status NOT IN ('RESOLVED','CLOSED')"); else if (q.status && (STAGES.includes(q.status) || SIDE.includes(q.status))) { w.push('q.status=?'); a.push(q.status); }
    if (q.customer_id) { w.push('q.customer_id=?'); a.push(Number(q.customer_id)); }
    if (q.call_id) { w.push('q.source_call_id=?'); a.push(Number(q.call_id)); }
    // Assignee filter by person: me (the signed-in user's person), none, or a person id.
    if (q.assigned === 'me') { const me = P.personForSignInEmail(db, who(req) || ''); if (me) { w.push('q.assignee_person_id=?'); a.push(me); } else w.push('0'); }
    else if (q.assigned === 'none') w.push('q.assignee_person_id IS NULL');
    else if (q.assigned && /^\d+$/.test(String(q.assigned))) { w.push('q.assignee_person_id=?'); a.push(Number(q.assigned)); }
    const rows = db.prepare(`SELECT q.*, cu.company customer_company, cu.name customer_name, ap.display_name assignee_name, sp.display_name supervisor_name FROM quality_complaints q LEFT JOIN customers cu ON cu.id=q.customer_id LEFT JOIN people ap ON ap.id=q.assignee_person_id LEFT JOIN people sp ON sp.id=q.supervisor_person_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY q.id DESC LIMIT 500`).all(...a);
    res.json({ complaints: rows.map(view), stages: STAGES, side: SIDE, labels: LABEL });
  });
  app.get('/api/admin/quality/complaints/:id', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    const cu = c.customer_id ? db.prepare('SELECT id, company, name, phone, email, address FROM customers WHERE id=?').get(c.customer_id) : null;
    const call = c.source_call_id ? db.prepare('SELECT id, phone, created_at, outcome, handling, duration_s FROM calls WHERE id=?').get(c.source_call_id) : null;
    const visit = c.visit_id ? db.prepare('SELECT id, title, date, address, status FROM visits WHERE id=?').get(c.visit_id) : null;
    const repeat = c.customer_id ? db.prepare('SELECT COUNT(*) n FROM quality_complaints WHERE customer_id=? AND id<>?').get(c.customer_id, c.id).n : 0;
    const inspections = c.customer_id ? db.prepare('SELECT id, area, date, passed, score FROM inspections WHERE customer_id=? ORDER BY id DESC LIMIT 10').all(c.customer_id) : [];
    res.json({ complaint: { ...view(c), assignee_name: pname(c.assignee_person_id), supervisor_name: pname(c.supervisor_person_id) }, customer: cu, call, original_visit: visit, repeat_complaints: repeat, inspections, assignment_history: P.assignmentHistory(db, 'complaint', c.id),
      actions: db.prepare('SELECT * FROM quality_complaint_actions WHERE complaint_id=? ORDER BY id').all(c.id),
      comms: db.prepare('SELECT * FROM quality_complaint_comms WHERE complaint_id=? ORDER BY id').all(c.id),
      history: db.prepare('SELECT * FROM quality_complaint_history WHERE complaint_id=? ORDER BY id').all(c.id),
      autopilot: db.prepare("SELECT * FROM ops_actions WHERE ref_type='complaint' AND ref_id=? ORDER BY id").all(c.id) });
  });

  // ---------------- workflow ----------------
  const block = (res, msg) => res.status(409).json({ error: msg });
  app.post('/api/admin/quality/complaints/:id/stage', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    if (!manager(req)) return res.status(403).json({ error: 'Only a supervisor, manager or owner can move a complaint between stages.' });
    const b = req.body || {}, to = String(b.to || ''); if (!STAGES.includes(to) && !SIDE.includes(to)) return res.status(400).json({ error: 'Unknown stage.' });
    const set = {};
    if (b.assigned_manager !== undefined && String(b.assigned_manager || '').trim()) return res.status(400).json({ error: 'Choose the person from the list. Assignment by email is no longer accepted.' });
    const pidIn = v => (v === '' || v == null) ? null : (P.activePerson(db, v) ? Number(v) : undefined);
    if (b.assignee_person_id !== undefined) { const p = pidIn(b.assignee_person_id); if (p === undefined) return res.status(400).json({ error: 'Assign to someone on the People list.' }); set.assignee_person_id = p; }
    if (b.supervisor_person_id !== undefined) { const p = pidIn(b.supervisor_person_id); if (p === undefined) return res.status(400).json({ error: 'Choose a supervisor on the People list.' }); set.supervisor_person_id = p; }
    for (const f of ['investigation_notes', 'root_cause', 'resolution_summary', 'property', 'service_date', 'category', 'severity', 'info_needed']) if (b[f] !== undefined) set[f] = clean(b[f], 4000) || null;
    const nc = { ...c, ...set };
    if (to === 'ASSIGNED' && !nc.assignee_person_id) return block(res, 'Choose the person responsible before assigning.');
    if (to === 'CORRECTIVE_ACTION' && !String(nc.root_cause || '').trim()) return block(res, 'Record the root cause (what went wrong) before corrective action.');
    if (to === 'REINSPECTION' && !db.prepare("SELECT 1 FROM quality_complaint_actions WHERE complaint_id=? AND action_type='corrective_visit'").get(c.id)) return block(res, 'Schedule the corrective cleaning before reinspection.');
    if (to === 'CUSTOMER_CONFIRMATION' && nc.category === 'Cleaning quality' && !db.prepare("SELECT 1 FROM quality_complaint_actions qa JOIN inspections i ON i.id=qa.ref_id WHERE qa.complaint_id=? AND qa.action_type='reinspection' AND i.passed=1").get(c.id)) return block(res, 'A passed reinspection is required before customer confirmation.');
    if (to === 'RESOLVED') { if (!String(nc.resolution_summary || '').trim()) return block(res, 'Write the resolution summary before resolving.'); if (!db.prepare('SELECT 1 FROM quality_complaint_comms WHERE complaint_id=? AND accepted=1').get(c.id) && !b.override_reason) return block(res, 'Record the customer accepting the resolution first (or give an owner override reason).'); if (b.override_reason && roleOf(req) !== 'owner') return block(res, 'Only the owner can resolve without customer confirmation.'); }
    if (to === 'CLOSED' && c.status !== 'RESOLVED') return block(res, 'Only a resolved complaint can be closed.');
    if (['INFO_NEEDED', 'ON_HOLD', 'ESCALATED'].includes(to) && !clean(b.note, 1000)) return block(res, 'Add a note explaining why.');
    const t = now(); set.status = to; set.updated_at = t; if (to === 'RESOLVED') set.resolved_at = t; if (to === 'CLOSED') set.closed_at = t; if (to === 'ESCALATED') set.escalated_at = c.escalated_at || t;
    db.prepare(`UPDATE quality_complaints SET ${Object.keys(set).map(k => k + '=?').join(',')} WHERE id=?`).run(...Object.values(set), c.id);
    hist(c.id, who(req), 'status', c.status, to); if (b.note) hist(c.id, who(req), 'note', null, clean(b.note, 1000)); if (b.override_reason) hist(c.id, who(req), 'resolved without customer confirmation', null, clean(b.override_reason, 500));
    for (const f of Object.keys(set)) if (!['status', 'updated_at', 'resolved_at', 'closed_at', 'escalated_at'].includes(f) && String(c[f] ?? '') !== String(set[f] ?? '')) hist(c.id, who(req), f, c[f], set[f]);
    if ('assignee_person_id' in set && (c.assignee_person_id ?? null) !== (set.assignee_person_id ?? null)) {
      P.recordAssignment(db, { record_type: 'complaint', record_id: c.id, previous: c.assignee_person_id ?? null, next: set.assignee_person_id ?? null, actor: P.personForSignInEmail(db, who(req)), reason: clean(b.note, 300) || null, at: t });
      if (set.assignee_person_id != null) notifyPerson(set.assignee_person_id, `Assigned to you: ${number(c)}`, `${who(req)} assigned you ${number(c)}: ${String(c.description || '').slice(0, 200)}\n\nOpen Quality & Inspections → Customer complaints → ${number(c)}.`, c.id);
    }
    if (to === 'ESCALATED') mail(String(process.env.NOTIFY_EMAIL || adminEmail || ''), `Escalated complaint ${number(c)}`, `${who(req)} escalated: ${clean(b.note, 1000)}`, c.id);
    if (c.source_issue_id && ['RESOLVED', 'CLOSED'].includes(to)) { try { db.prepare("UPDATE customer_issues SET status=?, resolution=COALESCE(resolution,?), updated_at=? WHERE id=?").run(to === 'CLOSED' ? 'Closed' : 'Resolved', nc.resolution_summary, t, c.source_issue_id); } catch { /* */ } }
    logAction(req, `complaint ${LABEL[to].toLowerCase()}`, 'complaint', c.id, `${number(c)}: ${LABEL[c.status]} → ${LABEL[to]}`);
    res.json({ complaint: view(getC(c.id)) });
  });
  app.post('/api/admin/quality/complaints/:id/notes', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    const text = clean((req.body || {}).text, 4000); if (!text) return res.status(400).json({ error: 'Write the note first.' });
    db.prepare('UPDATE quality_complaints SET investigation_notes=TRIM(COALESCE(investigation_notes,\'\')||char(10)||?), updated_at=? WHERE id=?').run(`${today()} ${who(req)}: ${text}`, now(), c.id);
    hist(c.id, who(req), 'investigation note', null, text); res.json({ ok: true });
  });
  // Corrective cleaning = a real scheduled visit with crew (manager decision; no money moves).
  app.post('/api/admin/quality/complaints/:id/corrective', auth, async (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    if (!manager(req)) return res.status(403).json({ error: 'Only a supervisor, manager or owner can schedule corrective work.' });
    if (!String(c.root_cause || '').trim()) return block(res, 'Record the root cause before scheduling corrective work.');
    const b = req.body || {}; if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ''))) return res.status(400).json({ error: 'Choose the date for the corrective cleaning.' });
    const ids = (Array.isArray(b.employee_ids) ? b.employee_ids : []).map(Number).filter(n => n > 0 && db.prepare('SELECT 1 FROM employees WHERE id=?').get(n));
    // Crew on time off that day, or already on another job that day, cannot be booked for corrective work.
    const clash = [];
    for (const e of ids) {
      const who_ = db.prepare('SELECT name FROM employees WHERE id=?').get(e) || { name: 'Crew member #' + e };
      if (db.prepare('SELECT 1 FROM employee_timeoff WHERE employee_id=? AND start_date<=? AND end_date>=?').get(e, b.date, b.date)) clash.push(who_.name + ' is on time off that day');
      else if (db.prepare("SELECT 1 FROM visit_crew vc JOIN visits v ON v.id=vc.visit_id WHERE vc.employee_id=? AND v.date=? AND v.status NOT IN ('Cancelled','Skipped')").get(e, b.date)) clash.push(who_.name + ' is already on another job that day');
    }
    if (clash.length) return block(res, 'Pick different crew or another day: ' + clash.join('; ') + '.');

    const t = now(), vid = db.prepare(`INSERT INTO visits(title,type,date,start_time,end_time,address,customer_id,project_id,notes,status,created_by,created_at,updated_at,issue_id) VALUES(?,?,?,?,?,?,?,?,?,'Scheduled',?,?,?,?)`)
      .run(`Corrective cleaning: ${number(c)}`, 'Corrective work', b.date, /^\d{2}:\d{2}$/.test(b.start_time || '') ? b.start_time : null, null, c.property || null, c.customer_id || null, c.project_id || null, `${clean(b.instructions, 2000) || ''}\n\nComplaint ${number(c)}: ${String(c.description || '').slice(0, 500)}\nRoot cause: ${c.root_cause}`.trim(), who(req), t, t, c.source_issue_id || null).lastInsertRowid;
    for (const e of ids) db.prepare('INSERT OR IGNORE INTO visit_crew(visit_id,employee_id,assigned_by,assigned_at) VALUES(?,?,?,?)').run(vid, e, who(req), t);
    // Crew job: instructions (no prices) + corrective checklist; dispatched now (the manager scheduling it is the approval) and crew emailed their link.
    const instr = clean(b.instructions, 2000) || '', steps = instr.split(/\n|;/).map(x => x.trim()).filter(Boolean).slice(0, 8);
    const checklist = ['Review the complaint and the area with these instructions', 'Take BEFORE photos of the problem area', ...steps, 'Take AFTER photos of the corrected area', 'Walk the area: it now meets the cleaning standard'].map(text => ({ text, done: false }));
    try { db.prepare('UPDATE visits SET instructions=?, checklist=?, dispatched_at=?, dispatched_by=? WHERE id=?').run(`CORRECTIVE CLEANING for complaint ${number(c)}\n${instr}\n\nCustomer complaint: ${String(c.description || '').slice(0, 400)}`, JSON.stringify(checklist), ids.length ? t : null, ids.length ? who(req) : null, vid); } catch (e) { console.error('corrective job fields:', e.message); }
    let notified = 0; const m = getMailer && getMailer(), site = (process.env.PUBLIC_BASE_URL || 'https://brightclean.net').replace(/\/$/, '');
    for (const eid of ids) { const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(eid); if (!emp) continue;
      let tk = emp.token; if (!tk) { tk = require('crypto').randomBytes(24).toString('hex'); try { db.prepare('UPDATE employees SET token=? WHERE id=?').run(tk, eid); } catch { tk = null; } }
      if (m && emp.email && tk) { try { await m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || adminEmail, to: emp.email, subject: `Corrective cleaning ${b.date}: ${c.property || 'customer site'}`, text: `You're scheduled for a corrective cleaning on ${b.date}${b.start_time ? ' at ' + b.start_time : ''}.\nAddress: ${c.property || 'see the job'}\n\nWhat to fix:\n${instr || 'See the job instructions.'}\n\nBefore and after photos are required. Open your job: ${site}/crew/${tk}` }); notified++; db.prepare('UPDATE visit_crew SET notified_at=? WHERE visit_id=? AND employee_id=?').run(now(), vid, eid); } catch (e) { op(c.id, `Could not email ${emp.name}`, 'policy', 'failed', e.message); } } }
    db.prepare('INSERT INTO quality_complaint_actions(complaint_id,action_type,description,ref_type,ref_id,assigned_to,due_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(c.id, 'corrective_visit', `Corrective cleaning on ${b.date}`, 'visit', vid, ids.length ? ids.join(',') : null, b.date, 'Scheduled', t);
    if (!['CORRECTIVE_ACTION'].includes(c.status)) { db.prepare("UPDATE quality_complaints SET status='CORRECTIVE_ACTION', updated_at=? WHERE id=?").run(t, c.id); hist(c.id, who(req), 'status', c.status, 'CORRECTIVE_ACTION'); }
    db.prepare("UPDATE ops_actions SET status='done', resolved_at=?, evidence=COALESCE(evidence,'')||? WHERE ref_type='complaint' AND ref_id=? AND step='Schedule corrective cleaning' AND status='needs_approval'").run(t, ` → approved by ${who(req)}: visit #${vid}`, c.id);
    op(c.id, `Corrective cleaning scheduled: visit #${vid} on ${b.date}${ids.length ? ` with ${ids.length} crew, dispatched, ${notified} emailed` : ' (crew not yet assigned — not dispatched)'}`, 'person', ids.length ? 'done' : 'blocked', who(req), null, b.date);
    op(c.id, 'Reinspection after corrective cleaning', 'policy', 'needs_approval', 'Supervisor inspects the affected area after the visit', c.assignee_person_id, b.date);
    hist(c.id, who(req), 'corrective visit', null, `visit #${vid} ${b.date}`); logAction(req, 'scheduled corrective cleaning', 'complaint', c.id, `${number(c)}: visit #${vid}`);
    res.status(201).json({ visit_id: vid, notified, complaint: view(getC(c.id)) });
  });
  // Reinspection: link a QC inspection of the affected area. Failed → back to corrective action (+ notify).
  app.post('/api/admin/quality/complaints/:id/reinspection', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    if (!inspector(req)) return res.status(403).json({ error: 'Only an inspector, supervisor or manager can record reinspections.' });
    const insp = db.prepare('SELECT * FROM inspections WHERE id=?').get(Number((req.body || {}).inspection_id)); if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    if (!insp.signed_at) return block(res, 'The inspection must be completed and signed first.');
    // A reinspection must be an inspection made after the corrective cleaning, not an older one that was already on file.
    const lastFix = db.prepare("SELECT created_at FROM quality_complaint_actions WHERE complaint_id=? AND action_type='corrective_visit' ORDER BY id DESC LIMIT 1").get(c.id);
    if (lastFix && String(insp.created_at || '') < String(lastFix.created_at || '')) return block(res, 'Choose an inspection made after the corrective cleaning. Older inspections cannot count as the reinspection.');
    const t = now(), passed = insp.passed === 1;
    db.prepare('INSERT INTO quality_complaint_actions(complaint_id,action_type,description,ref_type,ref_id,status,completed_at,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(c.id, 'reinspection', `Reinspection #${insp.id} ${passed ? 'passed' : 'FAILED'}`, 'inspection', insp.id, passed ? 'Passed' : 'Failed', t, `score ${insp.score}`, t);
    const to = passed ? 'CUSTOMER_CONFIRMATION' : 'CORRECTIVE_ACTION';
    db.prepare('UPDATE quality_complaints SET status=?, updated_at=? WHERE id=?').run(to, t, c.id); hist(c.id, who(req), 'reinspection', null, passed ? 'passed' : 'failed'); hist(c.id, who(req), 'status', c.status, to);
    db.prepare("UPDATE ops_actions SET status='done', resolved_at=? WHERE ref_type='complaint' AND ref_id=? AND step='Reinspection after corrective cleaning' AND status='needs_approval'").run(t, c.id);
    op(c.id, passed ? `Reinspection #${insp.id} passed → customer confirmation` : `Reinspection #${insp.id} FAILED → corrective action reopened`, 'policy', passed ? 'done' : 'failed', `score ${insp.score}`);
    if (!passed) mail(String(process.env.NOTIFY_EMAIL || adminEmail || ''), `Reinspection failed: complaint ${number(c)}`, `Inspection #${insp.id} (${insp.area}) failed with score ${insp.score}. The corrective action has been reopened.`, c.id);
    res.json({ passed, complaint: view(getC(c.id)) });
  });
  // Customer contact + confirmation. Rejected → reopened (corrective action) + management notified.
  app.post('/api/admin/quality/complaints/:id/customer-contact', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    const b = req.body || {}, msg = clean(b.message, 2000); if (!msg) return res.status(400).json({ error: 'Write what was communicated.' });
    const accepted = b.accepted === true ? 1 : b.accepted === false ? 0 : null, t = now();
    if (accepted === 1 && req.bcRole !== 'owner') return res.status(403).json({ error: 'Only the owner can record that the customer accepted the resolution.' });
    db.prepare('INSERT INTO quality_complaint_comms(complaint_id,channel,direction,message,accepted,actor,created_at) VALUES(?,?,?,?,?,?,?)').run(c.id, ['phone', 'email', 'in person', 'text'].includes(b.channel) ? b.channel : 'phone', 'outbound', msg, accepted, who(req), t);
    hist(c.id, who(req), 'customer contact', null, accepted === 1 ? 'accepted resolution' : accepted === 0 ? 'REJECTED resolution' : 'update');
    if (accepted === 1) db.prepare('UPDATE quality_complaints SET customer_accepted=1, updated_at=? WHERE id=?').run(t, c.id);
    if (accepted === 0) { db.prepare("UPDATE quality_complaints SET customer_accepted=0, status='CORRECTIVE_ACTION', updated_at=? WHERE id=?").run(t, c.id); hist(c.id, who(req), 'status', c.status, 'CORRECTIVE_ACTION'); op(c.id, 'Customer rejected the resolution → reopened', 'policy', 'failed', msg.slice(0, 200)); mail(String(process.env.NOTIFY_EMAIL || adminEmail || ''), `Customer rejected resolution: ${number(c)}`, msg, c.id); }
    res.status(201).json({ complaint: view(getC(c.id)) });
  });
  // Autopilot activity feed + approvals queue (Command Center).
  app.get('/api/admin/autopilot/activity', auth, (req, res) => {
    sync();
    res.json({ recent: db.prepare("SELECT a.*, q.id complaint_id FROM ops_actions a LEFT JOIN quality_complaints q ON a.ref_type='complaint' AND q.id=a.ref_id ORDER BY a.id DESC LIMIT 40").all().map(a => ({ ...a, ref_number: a.ref_type === 'complaint' ? `QC-${1000 + a.ref_id}` : null })),
      awaiting: db.prepare("SELECT * FROM ops_actions WHERE status='needs_approval' ORDER BY id DESC LIMIT 50").all().map(a => ({ ...a, ref_number: `QC-${1000 + a.ref_id}` })),
      exceptions: db.prepare("SELECT * FROM ops_actions WHERE status IN ('blocked','failed') AND resolved_at IS NULL AND created_at>=? ORDER BY id DESC LIMIT 50").all(new Date(Date.now() - 14 * 864e5).toISOString()).map(a => ({ ...a, ref_number: `QC-${1000 + a.ref_id}` })) });
  });
  // Responsible person for new complaints (a person id from the People list).
  app.put('/api/admin/quality/settings', auth, (req, res) => {
    if (roleOf(req) !== 'owner' && roleOf(req) !== 'manager') return res.status(403).json({ error: 'Only an owner or manager can change quality settings.' });
    const b = req.body || {};
    if (b.quality_manager !== undefined && String(b.quality_manager || '').trim()) return res.status(400).json({ error: 'Choose the person from the list. Assignment by email is no longer accepted.' });
    const v = b.quality_manager_person_id;
    if (v !== undefined && v !== '' && v !== null && !P.activePerson(db, v)) return res.status(400).json({ error: 'Choose someone on the People list.' });
    const val = (v === '' || v == null) ? '' : String(Number(v));
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('quality_manager_person_id',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(val, now());
    logAction(req, 'set quality manager', 'settings', 0, P.displayName(db, val || null) || 'none');
    res.json({ ok: true, quality_manager_person_id: val ? Number(val) : null });
  });
  app.get('/api/admin/quality/settings', auth, (req, res) => { const pid = qualityManagerPid(); res.json({ quality_manager_person_id: pid, quality_manager_name: pname(pid) }); });
  // Set who is responsible for a complaint (person id). Manager, supervisor or owner. Recorded in the assignment history and the person is told.
  app.post('/api/admin/quality/complaints/:id/assignee', auth, (req, res) => {
    const c = getC(Number(req.params.id)); if (!c) return res.status(404).json({ error: 'Complaint not found.' });
    if (!manager(req)) return res.status(403).json({ error: 'Only a supervisor, manager or owner can assign a complaint.' });
    const b = req.body || {};
    if (String(b.assigned_manager || '').trim()) return res.status(400).json({ error: 'Choose the person from the list. Assignment by email is no longer accepted.' });
    if (b.assignee_person_id === undefined) return res.status(400).json({ error: 'Choose the person responsible.' });
    const next = (b.assignee_person_id === '' || b.assignee_person_id == null) ? null : (P.activePerson(db, b.assignee_person_id) ? Number(b.assignee_person_id) : undefined);
    if (next === undefined) return res.status(400).json({ error: 'Assign to someone on the People list.' });
    if ((c.assignee_person_id ?? null) === next) return res.json({ complaint: { ...view(c), assignee_name: pname(next) } });
    const t = now();
    db.prepare('UPDATE quality_complaints SET assignee_person_id=?, updated_at=? WHERE id=?').run(next, t, c.id);
    hist(c.id, who(req), 'assignee', pname(c.assignee_person_id) || 'nobody', pname(next) || 'nobody');
    P.recordAssignment(db, { record_type: 'complaint', record_id: c.id, previous: c.assignee_person_id ?? null, next, actor: P.personForSignInEmail(db, who(req)), reason: clean(b.reason, 300) || null, at: t });
    if (next != null) notifyPerson(next, `Assigned to you: ${number(c)}`, `${who(req)} assigned you ${number(c)}: ${String(c.description || '').slice(0, 200)}\n\nOpen Quality & Inspections → Customer complaints → ${number(c)}.`, c.id);
    logAction(req, 'assigned complaint', 'complaint', c.id, `${number(c)}: ${pname(next) || 'nobody'}`);
    res.json({ complaint: { ...view(getC(c.id)), assignee_name: pname(next) } });
  });
};

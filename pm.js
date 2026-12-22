const { schedInterval } = require('./sched-guard');
// Project Management Center: work plans per cleaning service, weighted tasks with verification, readiness and
// dispatch approval, actual costs vs budget, work orders, customer sign-off, completion certificate and billing handoff.
const { Doc } = require('./pdf');

const SERVICES = {
  construction: { label: 'Construction rough & final clean', recurring: false, plan: [['Pre-start walkthrough & site access', 'Planning', 5], ['Staffing & equipment plan confirmed', 'Planning', 5], ['Rough clean (Clean #1)', 'Execution', 25], ['Final clean (Clean #2)', 'Execution', 30], ['Touch-up / punch clean (Clean #3)', 'Execution', 15], ['Quality inspection', 'Quality', 10], ['Customer walkthrough & sign-off', 'Acceptance', 10]] },
  punchlist: { label: 'Final touch-up & punch list', recurring: false, plan: [['Receive punch list & photos', 'Planning', 10], ['Touch-up cleaning by area', 'Execution', 50], ['Re-inspect punch items', 'Quality', 20], ['Customer sign-off', 'Acceptance', 20]] },
  windows: { label: 'Interior & exterior window cleaning', recurring: false, plan: [['Lift / ladder & safety plan', 'Planning', 10], ['Interior glass', 'Execution', 30], ['Exterior glass', 'Execution', 35], ['Frames, sills & tracks', 'Execution', 10], ['Quality check & photos', 'Quality', 15]] },
  turnover: { label: 'Multifamily unit turnover', recurring: true, plan: [['Receive unit list & access', 'Planning', 10], ['Move-out cleans completed', 'Execution', 60], ['Unit inspections', 'Quality', 20], ['Property manager sign-off', 'Acceptance', 10]] },
  common_area: { label: 'Apartment common-area cleaning', recurring: true, plan: [['Route & area checklist set', 'Planning', 15], ['Recurring service running', 'Execution', 60], ['Monthly quality inspection', 'Quality', 25]] },
  janitorial: { label: 'Commercial recurring janitorial', recurring: true, plan: [['Site walk & checklist by area', 'Planning', 10], ['Keys, alarm codes & supply closet', 'Planning', 10], ['Recurring service running', 'Execution', 55], ['Monthly quality inspection', 'Quality', 25]] },
  power_wash: { label: 'Power washing', recurring: false, plan: [['Water source & runoff plan', 'Planning', 15], ['Pre-treat & wash surfaces', 'Execution', 55], ['Rinse & site cleanup', 'Execution', 15], ['Photos & customer check', 'Quality', 15]] },
  parking: { label: 'Parking lot maintenance', recurring: true, plan: [['Lot map & schedule set', 'Planning', 15], ['Sweeping / litter service running', 'Execution', 60], ['Monthly lot inspection', 'Quality', 25]] },
  valet_trash: { label: 'Valet trash', recurring: true, plan: [['Building list, door times & compactor access', 'Planning', 20], ['Nightly route running', 'Execution', 60], ['Missed-pickup review', 'Quality', 20]] }
};
const READY = [['staffing', 'Staffing confirmed'], ['dates', 'Dates confirmed with customer'], ['access', 'Site access arranged'], ['equipment', 'Equipment ready'], ['supplies', 'Supplies ready'], ['safety', 'Site safety / orientation done']];
const ACTIVE = ['Ready to mobilize', 'Mobilization', 'In Progress', 'Quality Review', 'Completed'];
const COST_CATS = ['Labor', 'Supplies', 'Equipment', 'Subcontractor', 'Travel', 'Disposal', 'Other'];

module.exports = function mountPM(app, ctx) {
  const { db, auth, logAction, clean, adminEmail } = ctx;
  const cols = db.prepare('PRAGMA table_info(projects)').all().map(c => c.name);
  for (const [c, t] of [['customer_id', 'INTEGER'], ['property_id', 'INTEGER'], ['estimate_id', 'INTEGER'], ['service', 'TEXT'], ['frequency', 'TEXT'], ['budget', 'REAL DEFAULT 0'],
    ['actual_start', 'TEXT'], ['actual_end', 'TEXT'], ['readiness', "TEXT DEFAULT '{}'"], ['dispatch_approved_by', 'TEXT'], ['dispatch_approved_at', 'TEXT'], ['contract_waiver', 'TEXT'],
    ['site_info', "TEXT DEFAULT '{}'"], ['hold_reason', 'TEXT'], ['signoff_name', 'TEXT'], ['signoff_title', 'TEXT'], ['signoff_at', 'TEXT'], ['signoff_waiver', 'TEXT'], ['billing_invoice_id', 'INTEGER'], ['updated_at', 'TEXT'],
    ['next_action_date', 'TEXT'], ['next_action_type', 'TEXT'], ['next_action_note', 'TEXT'], ['next_action_owner', 'TEXT'], ['next_action_set_by', 'TEXT'], ['next_action_set_at', 'TEXT']])
    if (!cols.includes(c)) db.exec(`ALTER TABLE projects ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, title TEXT NOT NULL, phase TEXT, weight REAL NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'Open', assigned_to TEXT, due_date TEXT, done_at TEXT, done_by TEXT, verified_at TEXT, verified_by TEXT, source TEXT DEFAULT 'manual', approved INTEGER NOT NULL DEFAULT 1, sort INTEGER DEFAULT 0, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ptasks_p ON project_tasks(project_id);
    CREATE TABLE IF NOT EXISTS project_costs(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, category TEXT NOT NULL, description TEXT, amount REAL NOT NULL, cost_date TEXT, entered_by TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pcosts_p ON project_costs(project_id);
    CREATE TABLE IF NOT EXISTS project_cost_log(id INTEGER PRIMARY KEY AUTOINCREMENT, cost_id INTEGER NOT NULL, project_id INTEGER NOT NULL, action TEXT NOT NULL, before_json TEXT, after_json TEXT, reason TEXT, by TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_updates(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'Update', body TEXT NOT NULL, author TEXT, created_at TEXT NOT NULL);`);
  const now = () => new Date().toISOString(), today = () => require('./bizdate').today();
  const who = req => (req.user && req.user.email) || null;
  const roleOf = req => { const e = String(who(req) || '').toLowerCase(); if (adminEmail && e === adminEmail.toLowerCase()) return 'owner'; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return (r && r.role) || 'staff'; };
  // Project cost and billing figures are for owners, managers and office staff. Other roles still see the project, without them.
  const COST_KEYS = ['actual_cost', 'cost_by', 'budget', 'gross_profit', 'costs', 'invoices'];
  const stripCosts = v => Array.isArray(v) ? v.map(stripCosts) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).filter(([k]) => !COST_KEYS.includes(k)).map(([k, x]) => [k, stripCosts(x)])) : v;
  // Runs inside each project GET, after sign-in has set the user, so the role is known.
  const hideCosts = (req, res) => { if (['owner', 'manager', 'staff'].includes(roleOf(req))) return; const send = res.json.bind(res); res.json = body => send(stripCosts(body)); };
  const get = id => db.prepare('SELECT * FROM projects WHERE id=?').get(Number(id));
  const J = (s, d) => { try { return JSON.parse(s || '') || d; } catch { return d; } };
  const number = p => `PJT-${String(p.created_at || '').slice(0, 4) || '2026'}-${1000 + p.id}`;
  const contractOf = p => p.contract_id ? db.prepare('SELECT * FROM contracts WHERE id=?').get(p.contract_id) : null;
  const executed = k => !!k && ['Signed', 'Executed', 'Fully signed'].includes(k.signature_status);

  // Progress comes from tasks: verified tasks count fully, done-but-unverified count half. Manual % only when there are no tasks.
  function progressOf(pid) {
    const t = db.prepare('SELECT weight, status FROM project_tasks WHERE project_id=? AND approved=1').all(pid);
    const total = t.reduce((s, x) => s + x.weight, 0);
    if (!total) return null;
    const got = t.reduce((s, x) => s + (x.status === 'Verified' ? x.weight : x.status === 'Done' ? x.weight / 2 : 0), 0);
    return Math.round(got / total * 100);
  }
  const syncProgress = pid => { const p = progressOf(pid); if (p != null) db.prepare('UPDATE projects SET progress=?, updated_at=? WHERE id=?').run(p, now(), pid); return p; };
  function costs(pid) { const r = db.prepare('SELECT category, SUM(amount) v FROM project_costs WHERE project_id=? GROUP BY category').all(pid); return { total: Math.round(r.reduce((s, x) => s + x.v, 0) * 100) / 100, by: Object.fromEntries(r.map(x => [x.category, Math.round(x.v * 100) / 100])) }; }
  function readinessOf(p) { const r = J(p.readiness, {}); const missing = READY.filter(([k]) => !(r[k] && r[k].by)).map(([, l]) => l); return { items: READY.map(([k, l]) => ({ key: k, label: l, ...(r[k] || {}) })), missing, complete: !missing.length }; }
  // Why a project may not move to an operational status yet (null when allowed).
  function guard(p, to) {
    if (!ACTIVE.includes(to) || (ACTIVE.includes(p.status) && !(to === 'In Progress' && p.status !== 'In Progress'))) {
      if (to === 'Completed') return completeBlock(p);
      return null;
    }
    const k = contractOf(p), why = [];
    if (!executed(k) && !p.contract_waiver) why.push(k ? `the contract is signed (it is currently "${k.signature_status || 'Not sent'}")` : 'there is an executed contract');
    const r = readinessOf(p); if (!r.complete) why.push('readiness is confirmed (still needed: ' + r.missing.join(', ') + ')');
    if (!p.dispatch_approved_by) why.push('an owner or manager approves dispatch');
    if (to === 'Completed') { const c = completeBlock(p); if (c) why.push(c); }
    return why.length ? `This project stays in Planning until ${why.join('; ')}.` : null;
  }
  function completeBlock(p) {
    const open = db.prepare("SELECT COUNT(*) n FROM project_tasks WHERE project_id=? AND approved=1 AND status='Open'").get(p.id).n;
    const why = [];
    if (open) why.push(`${open} task(s) are still open`);
    if (!p.signoff_name && !p.signoff_waiver) why.push('customer sign-off (or a recorded reason it is not needed) is missing');
    const openCorrective = db.prepare("SELECT COUNT(*) n FROM inspections WHERE project_id=? AND status IN ('Corrective action','Reinspection due')").get(p.id).n;
    if (openCorrective) why.push(`${openCorrective} inspection(s) still have corrective work open`);
    // "Accepted with exceptions" is not a pass. It counts only once an owner has recorded a waiver of those exceptions.
    const passed = db.prepare("SELECT COUNT(*) n FROM inspections WHERE project_id=? AND signed_at IS NOT NULL AND ((passed=1 AND status IN ('Completed','Closed','Customer accepted')) OR (status='Accepted with exceptions' AND exception_waiver_by IS NOT NULL))").get(p.id).n;
    if (!passed) why.push('a signed, passing quality inspection is required');
    return why.length ? why.join('; ') : null;
  }
  app.locals.projectHasTasks = id => !!db.prepare('SELECT 1 FROM project_tasks WHERE project_id=? AND approved=1').get(id);
  app.locals.projectGuard = (id, to) => { const p = get(id); return p ? guard(p, to) : null; };

  // Status is read from the work, not chosen. Facts come from the record; the decision is in projectstatus.js.
  const { deriveStatus, nextSteps } = require('./projectstatus');
  function factsOf(p) {
    const k = contractOf(p), r = readinessOf(p);
    const tasks = db.prepare('SELECT status FROM project_tasks WHERE project_id=? AND approved=1').all(p.id);
    return {
      status: p.status, executed: executed(k) || !!p.contract_waiver, readiness: r.complete, dispatchApproved: !!p.dispatch_approved_by,
      started: !!p.actual_start || tasks.some(t => t.status !== 'Open') || !!db.prepare('SELECT 1 FROM time_entries WHERE project_id=? LIMIT 1').get(p.id),
      tasksTotal: tasks.length, tasksOpen: tasks.filter(t => t.status === 'Open').length, completeReasons: completeBlock(p),
    };
  }
  function syncStatus(p, persist = true) {
    const f = factsOf(p), status = deriveStatus(f);
    if (persist) {
      // The dates the old buttons used to set now follow the work: first activity starts the project, completion ends it.
      const sets = [], vals = [];
      if (status !== p.status) { sets.push('status=?'); vals.push(status); }
      if (f.started && !p.actual_start) { sets.push('actual_start=?'); vals.push(today()); }
      if (status === 'Completed' && !p.actual_end) { sets.push('actual_end=?'); vals.push(today()); }
      if (sets.length) db.prepare(`UPDATE projects SET ${sets.join(', ')}, updated_at=? WHERE id=?`).run(...vals, now(), p.id);
      // The first time a project completes, its unbilled balance goes to billing as one draft (nothing is sent). Idempotent.
      if (status === 'Completed' && p.status !== 'Completed') {
        try { billingDraftFor(get(p.id), { user: { email: 'system' } }); } catch (e) { console.error('Completion billing draft failed:', e.message); }
        try { const mk = require('./marketing'); mk.emitLifecycle(db, 'project_completed', { leadId: mk.leadForProject(db, p.id), sourceModule: 'projects', sourceRecordId: 'project:' + p.id, occurredAt: now() }); } catch (e) { console.error('marketing completion event skipped', e.message); }
      }
    }
    return { status, next: nextSteps({ ...f, status }) };
  }
  // Keep stored statuses in step with the work, even for projects nobody opens.
  schedInterval(() => { try { for (const p of db.prepare("SELECT * FROM projects WHERE status NOT IN ('Archived','On Hold')").all()) syncStatus(p); } catch (e) { console.error('Project status sweep failed:', e.message); } }, 60000).unref();
  function summary(p0) {
    const sync = syncStatus(p0), p = { ...get(p0.id), status: sync.status };
    const k = contractOf(p), c = costs(p.id), r = readinessOf(p);
    const behind = ['In Progress', 'Mobilization', 'Ready to mobilize'].includes(p.status) && ((p.due_date && p.due_date < today() && (p.progress || 0) < 100) || !!db.prepare("SELECT 1 FROM project_tasks WHERE project_id=? AND status='Open' AND due_date IS NOT NULL AND due_date<>'' AND due_date<?").get(p.id, today()));
    return { ...p, status_next: sync.next, number: number(p), service_label: (SERVICES[p.service] || {}).label || null, contract: k ? { id: k.id, title: k.title, value: k.value, signature_status: k.signature_status, status: k.status } : null,
      contract_value: k ? Number(k.value) || 0 : 0, contract_signed: executed(k), actual_cost: c.total, cost_by: c.by, readiness_complete: r.complete, readiness_missing: r.missing, behind,
      awaiting_approval: ['Planning', 'Contracted'].includes(p.status) && r.complete && (executed(k) || !!p.contract_waiver) && !p.dispatch_approved_by,
      tasks_open: db.prepare("SELECT COUNT(*) n FROM project_tasks WHERE project_id=? AND approved=1 AND status='Open'").get(p.id).n,
      tasks_review: db.prepare('SELECT COUNT(*) n FROM project_tasks WHERE project_id=? AND approved=0').get(p.id).n };
  }

  app.get('/api/admin/pm/projects', auth, (req, res) => {
    hideCosts(req, res);
    // Link projects created from approved proposals to their estimate, customer and service (once).
    const SVC = { construction: 'construction', janitorial: 'janitorial', windows: 'windows' };
    for (const p of db.prepare('SELECT p.id, p.estimate_id, p.service, p.customer_id, p.company, c.estimate_id ce FROM projects p LEFT JOIN contracts c ON c.id=p.contract_id WHERE p.estimate_id IS NULL OR p.customer_id IS NULL').all()) {
      const eid = p.estimate_id || p.ce, e = eid && db.prepare('SELECT scope_category, email, company FROM estimates WHERE id=?').get(eid);
      const cu = !p.customer_id && db.prepare('SELECT id FROM customers WHERE (company<>\'\' AND lower(company)=lower(?)) OR (email<>\'\' AND lower(email)=lower(?))').get(p.company || (e && e.company) || '', (e && e.email) || '');
      db.prepare('UPDATE projects SET estimate_id=COALESCE(estimate_id,?), service=COALESCE(service,?), customer_id=COALESCE(customer_id,?) WHERE id=?').run(eid || null, (e && SVC[e.scope_category]) || null, (cu && cu.id) || null, p.id);
    }
    const list = db.prepare('SELECT * FROM projects ORDER BY id DESC').all().map(summary).map(p => ({ ...p, needs_start_date: !p.start_date && !['Archived', 'Completed'].includes(p.status) }));
    const month = today().slice(0, 7);
    const sum = (a, f) => Math.round(a.reduce((t, x) => t + (Number(f(x)) || 0), 0) * 100) / 100;
    const live = list.filter(p => p.status !== 'Archived');
    res.json({ projects: list, services: Object.fromEntries(Object.entries(SERVICES).map(([k, v]) => [k, v.label])), cost_categories: COST_CATS,
      kpis: { awaiting_start: live.filter(p => p.needs_start_date).length, active: live.filter(p => ['In Progress', 'Mobilization', 'Ready to mobilize', 'Quality Review'].includes(p.status)).length, kickoff: live.filter(p => p.status === 'Planning').length,
        awaiting_approval: live.filter(p => p.awaiting_approval).length, behind: live.filter(p => p.behind).length, on_hold: live.filter(p => p.status === 'On Hold').length,
        completed_month: live.filter(p => p.status === 'Completed' && String(p.actual_end || p.updated_at || '').slice(0, 7) === month).length,
        contracted: sum(live.filter(p => p.contract_signed), p => p.contract_value), budget: sum(live, p => p.budget), actual_cost: sum(live, p => p.actual_cost),
        // Contract margin covers only the signed contracts that have recorded costs: say how many of the signed ones that is.
        gross_profit: sum(live.filter(p => p.contract_signed && p.actual_cost > 0), p => p.contract_value - p.actual_cost),
        signed_count: live.filter(p => p.contract_signed).length, costed_count: live.filter(p => p.contract_signed && p.actual_cost > 0).length,
        costed_contract: sum(live.filter(p => p.contract_signed && p.actual_cost > 0), p => p.contract_value) } });
  });

  app.get('/api/admin/pm/projects/:id', auth, (req, res) => {
    hideCosts(req, res);
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const s = summary(p), est = p.estimate_id ? db.prepare('SELECT id, project_name, scope, scope_category, property_type, dwelling_units, offices, office_rooms, rooms, bathrooms, proposal_total, labor_hours, total_cost, version, assumptions, exclusions, status, signer_name, signed_at FROM estimates WHERE id=?').get(p.estimate_id)
      : (s.contract && db.prepare('SELECT id, project_name, scope, scope_category, property_type, dwelling_units, offices, office_rooms, rooms, bathrooms, proposal_total, labor_hours, total_cost, version, assumptions, exclusions, status, signer_name, signed_at FROM estimates WHERE id=(SELECT estimate_id FROM contracts WHERE id=?)').get(s.contract.id));
    const q = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };
    // Crew messages are readable only by the roles the crew inbox allows (sched.js), not by every role that can open a project.
    const canSeeCrewMsgs = ['owner', 'manager', 'supervisor'].includes(roleOf(req));
    res.json({ project: s, estimate: est || null, readiness: readinessOf(p), site: J(p.site_info, {}),
      tasks: db.prepare('SELECT * FROM project_tasks WHERE project_id=? ORDER BY approved DESC, sort, id').all(p.id), costs: db.prepare('SELECT * FROM project_costs WHERE project_id=? ORDER BY cost_date DESC, id DESC').all(p.id),
      updates: db.prepare('SELECT * FROM project_updates WHERE project_id=? ORDER BY id DESC').all(p.id), visits: q('SELECT * FROM visits WHERE project_id=? ORDER BY date, start_time', p.id).map(v => ({ ...v,
        // Each unit on the job with the crew it is given to, so the schedule shows who is working which unit.
        units_now: db.prepare(`SELECT vu.unit_number, vu.status, (SELECT GROUP_CONCAT(e.name, ', ') FROM visit_unit_crew c JOIN employees e ON e.id=c.employee_id WHERE c.visit_unit_id=vu.id) AS crew FROM visit_units vu WHERE vu.visit_id=? ORDER BY vu.unit_number`).all(v.id),
        // Crew actually on the job (dispatch). assigned_to is the work-order text, which defaults to the project manager, not the crew.
        crew_now: db.prepare('SELECT e.name FROM visit_crew vc JOIN employees e ON e.id=vc.employee_id WHERE vc.visit_id=? ORDER BY e.name').all(v.id).map(r => r.name) })),
      // Messages about this project's jobs (crew and office), oldest first. Includes older messages tied only to a job on the project.
      messages: !canSeeCrewMsgs ? [] : q(`SELECT m.id, m.sender_role, m.body, m.visit_id, m.created_at, c.employee_id, e.name AS employee_name, v.title AS visit_title
        FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id LEFT JOIN employees e ON e.id=c.employee_id LEFT JOIN visits v ON v.id=m.visit_id
        WHERE m.project_id=? OR m.visit_id IN (SELECT id FROM visits WHERE project_id=?) ORDER BY m.id`, p.id, p.id),
      // Crew assigned to any job on this project, for the office to message from the project's Messages tab.
      project_crew: !canSeeCrewMsgs ? [] : q('SELECT DISTINCT e.id, e.name FROM visit_crew vc JOIN visits v ON v.id=vc.visit_id JOIN employees e ON e.id=vc.employee_id WHERE v.project_id=? AND e.active=1 ORDER BY e.name', p.id),
      documents: q('SELECT id,title,kind,revision,file_name,file_url,created_at FROM documents WHERE project_id=? ORDER BY id DESC', p.id), inspections: q('SELECT id,area,date,score,passed,inspector FROM inspections WHERE project_id=? ORDER BY date DESC', p.id),
      issues: q("SELECT id,type,title,priority,status,due_date FROM customer_issues WHERE project_id=? ORDER BY id DESC", p.id), invoices: q('SELECT id,invoice_number,amount,paid_amount,status,due_date FROM invoices WHERE project_id=? ORDER BY id DESC', p.id),
      activity: (() => { const ms = db.prepare('SELECT * FROM projects WHERE merged_into_id=?').all(p.id); const ids = [p.id, ...ms.map(x => x.id)]; const nums = [p, ...ms].map(x => `%${number(x)}%`); return db.prepare(`SELECT * FROM audit_log WHERE (entity='project' AND entity_id IN (${ids.map(() => '?').join(',')})) OR (entity IN ('project task','project cost') AND (${nums.map(() => 'details LIKE ?').join(' OR ')})) ORDER BY id DESC LIMIT 200`).all(...ids, ...nums); })(),
      services: Object.fromEntries(Object.entries(SERVICES).map(([k, v]) => [k, v.label])), cost_categories: COST_CATS, guard_next: guard(p, 'In Progress') });
  });

  app.patch('/api/admin/pm/projects/:id', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {}, set = {};
    if ('contract_id' in b && roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can change which contract a project uses.' });
    if ('budget' in b && !['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can change a project budget.' });
    // Link the project to an existing customer record (a link only; it does not create a customer).
    if ('customer_id' in b) { const cid = Number(b.customer_id) || null; if (cid && !db.prepare('SELECT 1 FROM customers WHERE id=?').get(cid)) return res.status(400).json({ error: 'That customer was not found.' }); set.customer_id = cid; }
    // Link the project to its signed contract (only a signed, unarchived contract that no other project uses).
    if ('contract_id' in b) { const kid = Number(b.contract_id) || null; if (kid) { const k = db.prepare('SELECT id, signature_status, archived_at FROM contracts WHERE id=?').get(kid); if (!k || k.archived_at) return res.status(400).json({ error: 'That contract was not found.' }); if (k.signature_status !== 'Signed') return res.status(400).json({ error: 'Only a signed contract can be linked to a project.' }); if (db.prepare('SELECT 1 FROM projects WHERE contract_id=? AND id<>?').get(kid, p.id)) return res.status(409).json({ error: 'That contract is already linked to another project.' }); } set.contract_id = kid; }
    if ('service' in b) { if (b.service && !SERVICES[b.service]) return res.status(400).json({ error: 'Choose a valid service.' }); set.service = b.service || null; }
    for (const k of ['frequency', 'hold_reason', 'contract_waiver', 'signoff_waiver', 'manager', 'site_address', 'name']) if (k in b) set[k] = clean(b[k], 1000);
    for (const k of ['start_date', 'due_date', 'actual_start', 'actual_end']) if (k in b) { const d = clean(b[k], 10); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Dates must be dates.' }); set[k] = d || null; }
    if ('budget' in b) { const v = Number(b.budget); if (!(v >= 0)) return res.status(400).json({ error: 'Budget must be a number.' }); set.budget = v; }
    if ('site_info' in b) set.site_info = JSON.stringify(Object.fromEntries(Object.entries(b.site_info || {}).map(([k, v]) => [clean(k, 40), clean(v, 2000)])));
    if ('contract_waiver' in set && set.contract_waiver && roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only an owner can start work without an executed contract.' });
    if ('signoff_waiver' in set && set.signoff_waiver && !['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can waive customer sign-off.' });
    const keys = Object.keys(set); if (!keys.length) return res.json({ ok: true });
    db.prepare(`UPDATE projects SET ${keys.map(k => k + '=?').join(',')}, updated_at=? WHERE id=?`).run(...keys.map(k => set[k]), now(), p.id);
    logAction(req, 'updated', 'project', p.id, `${number(p)}: ${keys.join(', ')}`);
    res.json({ ok: true });
  });

  // Readiness: each item is confirmed by a person with a timestamp.
  app.post('/api/admin/pm/projects/:id/readiness', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const k = (req.body || {}).key, item = READY.find(([x]) => x === k); if (!item) return res.status(400).json({ error: 'Unknown readiness item.' });
    const r = J(p.readiness, {});
    if ((req.body || {}).confirmed === false) delete r[k]; else r[k] = { by: who(req), at: now(), note: clean((req.body || {}).note, 300) };
    db.prepare('UPDATE projects SET readiness=?, dispatch_approved_by=CASE WHEN ? THEN NULL ELSE dispatch_approved_by END, updated_at=? WHERE id=?').run(JSON.stringify(r), (req.body || {}).confirmed === false ? 1 : 0, now(), p.id);
    logAction(req, (req.body || {}).confirmed === false ? 'unconfirmed' : 'confirmed', 'project', p.id, `${number(p)}: ${item[1]}`);
    res.json({ readiness: readinessOf(get(p.id)) });
  });
  app.post('/api/admin/pm/projects/:id/approve-dispatch', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can approve dispatch.' });
    const k = contractOf(p), r = readinessOf(p), why = [];
    if (!executed(k) && !p.contract_waiver) why.push('the contract is not executed');
    if (!r.complete) why.push('readiness is incomplete: ' + r.missing.join(', '));
    if (!p.start_date) why.push('the planned start date is not set (enter it on the project first)');
    if (why.length) return res.status(409).json({ error: 'Cannot approve dispatch yet: ' + why.join('; ') + '.' });
    db.prepare("UPDATE projects SET dispatch_approved_by=?, dispatch_approved_at=?, status=CASE WHEN status='Planning' THEN 'Ready to mobilize' ELSE status END, updated_at=? WHERE id=?").run(who(req), now(), now(), p.id);
    db.prepare("UPDATE visits SET status='Scheduled' WHERE project_id=? AND status='Tentative'").run(p.id);
    logAction(req, 'approved dispatch', 'project', p.id, number(p));
    res.json({ ok: true, project: summary(get(p.id)) });
  });

  // Link a project to a signed contract. Owner only. The contract must be executed and not archived, and no live
  // project may already use it. Changes only projects.contract_id; the old and new links are written to the audit log.
  app.post('/api/admin/pm/projects/:id/link-contract', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can change which contract a project uses.' });
    const cid = Number(req.body && req.body.contract_id);
    if (!Number.isInteger(cid) || cid <= 0) return res.status(400).json({ error: 'contract_id must be a contract number.' });
    const k = db.prepare('SELECT * FROM contracts WHERE id=?').get(cid);
    if (!k) return res.status(404).json({ error: 'Contract not found.' });
    if (k.archived_at) return res.status(409).json({ error: 'That contract is archived.' });
    if (!executed(k)) return res.status(409).json({ error: `That contract is not signed (it is "${k.signature_status || 'Not sent'}").` });
    const other = db.prepare("SELECT id, name FROM projects WHERE contract_id=? AND id<>? AND status<>'Archived'").get(cid, p.id);
    if (other) return res.status(409).json({ error: `That contract is already used by live project ${other.id} (${other.name}).` });
    if (p.contract_id === cid) return res.json({ ok: true, unchanged: true, project: summary(get(p.id)) });
    db.prepare('UPDATE projects SET contract_id=?, updated_at=? WHERE id=?').run(cid, now(), p.id);
    logAction(req, 'linked contract', 'project', p.id, { from_contract_id: p.contract_id || null, to_contract_id: cid });
    res.json({ ok: true, project: summary(get(p.id)) });
  });

  // Work plan from the service template (idempotent: only when the project has no tasks yet).
  app.post('/api/admin/pm/projects/:id/plan', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const svc = SERVICES[(req.body || {}).service || p.service]; if (!svc) return res.status(400).json({ error: 'Set the cleaning service first.' });
    if (db.prepare('SELECT 1 FROM project_tasks WHERE project_id=?').get(p.id)) return res.status(409).json({ error: 'This project already has a work plan. Add or edit tasks instead.' });
    const t = now(); let i = 0;
    for (const [title, phase, w] of svc.plan) db.prepare('INSERT INTO project_tasks(project_id,title,phase,weight,source,approved,sort,created_at) VALUES(?,?,?,?,?,1,?,?)').run(p.id, title, phase, w, 'template', i++, t);
    if (!p.service) db.prepare('UPDATE projects SET service=? WHERE id=?').run((req.body || {}).service, p.id);
    syncProgress(p.id);
    logAction(req, 'created work plan', 'project', p.id, `${number(p)}: ${svc.label}, ${svc.plan.length} tasks`);
    res.status(201).json({ tasks: svc.plan.length });
  });
  // Work orders: tentative visits from the frequency; they become Scheduled only after dispatch approval.
  app.post('/api/admin/pm/projects/:id/work-orders', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {}, freq = b.frequency || p.frequency, start = clean(b.start || p.start_date || '', 10), count = Math.min(60, Math.max(1, Number(b.count) || 4));
    const step = { daily: 1, weekly: 7, biweekly: 14, monthly: 30, once: 0 }[freq];
    if (step == null) return res.status(400).json({ error: 'Choose a frequency: once, daily, weekly, biweekly or monthly.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return res.status(400).json({ error: 'Start date must be a date.' });
    if (!start) return res.status(400).json({ error: 'Set the planned start date on the project first, so the visits land on the right day.' });
    // Once the job is contracted (office sign-off) the visits are scheduled: staff see them and the customer sees them in the portal.
    // Use the status derived from the record, not the stored label (a label can be set by hand, which is how visits went out early).
    const derived = syncStatus(p, false).status;
    const scheduledNow = !!p.dispatch_approved_by || ['Contracted', 'Ready to mobilize', 'Mobilization', 'In Progress', 'Quality Review', 'Completed'].includes(derived);
    const n = step ? count : 1, ids = [], status = scheduledNow ? 'Scheduled' : 'Tentative', title = `${(SERVICES[p.service] || {}).label || 'Service'} – ${p.name || number(p)}`;
    for (let i = 0; i < n; i++) {
      const d = new Date(start + 'T12:00:00Z'); if (freq === 'monthly') { const y = d.getUTCFullYear(), mo = d.getUTCMonth() + i, last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate(); d.setUTCFullYear(y, mo, Math.min(d.getUTCDate(), last)); } else d.setUTCDate(d.getUTCDate() + i * step);
      const ds = d.toISOString().slice(0, 10);
      if (db.prepare('SELECT 1 FROM visits WHERE project_id=? AND date=? AND type=?').get(p.id, ds, 'Work order')) continue;
      ids.push(db.prepare("INSERT INTO visits(title,type,date,start_time,end_time,project_id,customer_id,address,assigned_to,status,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(title, 'Work order', ds, clean(b.start_time, 5) || '08:00', clean(b.end_time, 5) || '16:00', p.id, p.customer_id || null, p.site_address || '', clean(b.assigned_to, 200) || p.manager || '', status, `From ${number(p)} work plan`, who(req), now(), now()).lastInsertRowid);
    }
    if (b.frequency) db.prepare('UPDATE projects SET frequency=? WHERE id=?').run(freq, p.id);
    logAction(req, 'generated work orders', 'project', p.id, `${number(p)}: ${ids.length} ${freq} (${status})`);
    res.status(201).json({ created: ids.length, status });
  });

  // Tasks
  app.post('/api/admin/pm/projects/:id/tasks', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {}, title = clean(b.title, 200); if (!title) return res.status(400).json({ error: 'Name the task.' });
    const w = b.weight == null || b.weight === '' ? 5 : Number(b.weight); if (!(w > 0 && w <= 100)) return res.status(400).json({ error: 'Weight must be between 1 and 100.' });
    const id = db.prepare('INSERT INTO project_tasks(project_id,title,phase,weight,assigned_to,due_date,source,approved,sort,created_at) VALUES(?,?,?,?,?,?,?,1,?,?)').run(p.id, title, clean(b.phase, 40) || 'Execution', w, clean(b.assigned_to, 200), clean(b.due_date, 10) || null, 'manual', 999, now()).lastInsertRowid;
    syncProgress(p.id); logAction(req, 'added', 'project task', id, `${number(p)}: ${title}`);
    res.status(201).json({ id });
  });
  app.patch('/api/admin/pm/tasks/:tid', auth, (req, res) => {
    const t = db.prepare('SELECT * FROM project_tasks WHERE id=?').get(Number(req.params.tid)); if (!t) return res.status(404).json({ error: 'Task not found.' });
    const p = get(t.project_id), b = req.body || {}, set = {};
    if ('approved' in b) { set.approved = b.approved ? 1 : 0; }
    if ('status' in b) {
      if (!['Open', 'Done', 'Verified'].includes(b.status)) return res.status(400).json({ error: 'Status must be Open, Done or Verified.' });
      if (!t.approved && !set.approved) return res.status(409).json({ error: 'Review and accept this AI-suggested task before working on it.' });
      if (b.status === 'Verified') { if (t.status === 'Open') return res.status(409).json({ error: 'Mark the task done before verifying it.' }); if (t.done_by && t.done_by === who(req) && roleOf(req) === 'staff') return res.status(403).json({ error: 'Someone other than the person who did the work must verify it.' }); set.verified_by = who(req); set.verified_at = now(); }
      if (b.status === 'Done') { set.done_by = who(req); set.done_at = now(); set.verified_by = null; set.verified_at = null; }
      if (b.status === 'Open') { set.done_by = null; set.done_at = null; set.verified_by = null; set.verified_at = null; }
      set.status = b.status;
    }
    for (const k of ['title', 'phase', 'assigned_to']) if (k in b) set[k] = clean(b[k], 200);
    if ('due_date' in b) set.due_date = clean(b.due_date, 10) || null;
    if ('weight' in b) { const w = Number(b.weight); if (!(w > 0 && w <= 100)) return res.status(400).json({ error: 'Weight must be between 1 and 100.' }); set.weight = w; }
    const keys = Object.keys(set); if (!keys.length) return res.json({ ok: true });
    db.prepare(`UPDATE project_tasks SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => set[k]), t.id);
    const prog = syncProgress(t.project_id);
    logAction(req, set.status ? 'marked ' + set.status.toLowerCase() : 'updated', 'project task', t.id, `${number(p)}: ${t.title}`);
    res.json({ ok: true, progress: prog });
  });
  app.delete('/api/admin/pm/tasks/:tid', auth, (req, res) => {
    const t = db.prepare('SELECT * FROM project_tasks WHERE id=?').get(Number(req.params.tid)); if (!t) return res.status(404).json({ error: 'Task not found.' });
    if (t.status === 'Verified') return res.status(409).json({ error: 'Verified work stays on record.' });
    db.prepare('DELETE FROM project_tasks WHERE id=?').run(t.id); syncProgress(t.project_id);
    logAction(req, 'removed', 'project task', t.id, `${number(get(t.project_id))}: ${t.title}`);
    res.json({ ok: true });
  });

  // Actual costs (recorded expenses, never estimates)
  // Every change to a project cost (add, correct, remove) posts to the ledger as soon as it is saved, so the books match the project straight away.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && /^\/api\/admin\/pm\/projects\/\d+\/costs/.test(req.path)) res.on('finish', () => { if (res.statusCode < 400) { try { require('./invoice-ledger').runSync(db, 'cost change'); } catch (e) { /* the scheduled sync picks it up */ } } });
    next();
  });
  app.post('/api/admin/pm/projects/:id/costs', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {}, amt = Number(String(b.amount ?? '').replace(/[$,]/g, ''));
    if (!COST_CATS.includes(b.category)) return res.status(400).json({ error: 'Choose a cost category.' });
    if (!(amt > 0 && amt < 1e8)) return res.status(400).json({ error: 'Enter the amount spent.' });
    if (b.cost_date && !validDate(b.cost_date)) return res.status(400).json({ error: 'Enter a valid cost date (YYYY-MM-DD).' });
    // A purchase can be allocated to a task on this project (materials bought for one part of the job). Optional; the vendor is kept with the description.
    let taskId = null;
    if (b.task_id) { const t = db.prepare('SELECT id FROM project_tasks WHERE id=? AND project_id=?').get(Number(b.task_id), p.id); if (!t) return res.status(400).json({ error: 'Choose a task on this project.' }); taskId = t.id; }
    const vendor = clean(b.vendor, 120), desc = [vendor, clean(b.description, 300)].filter(Boolean).join(' — ');
    const id = db.prepare('INSERT INTO project_costs(project_id,category,description,amount,cost_date,entered_by,created_at) VALUES(?,?,?,?,?,?,?)').run(p.id, b.category, desc || null, Math.round(amt * 100) / 100, clean(b.cost_date, 10) || today(), who(req), now()).lastInsertRowid;
    if (taskId) require('./task-costs').assignCost(db, id, taskId, who(req));
    logAction(req, 'recorded', 'project cost', id, `${number(p)}: ${b.category} $${amt.toFixed(2)}${taskId ? ' (task ' + taskId + ')' : ''}`);
    res.status(201).json({ id, costs: costs(p.id) });
  });
  // Recorded-cost corrections (audit MF-3). Owner or manager only. Every correction and removal is written to project_cost_log
  // with the row as it was (and as corrected), so the trail survives a removal. A reason is required for both.
  const validDate = s => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false; const d = new Date(s + 'T00:00:00Z'); return !isNaN(d) && d.toISOString().slice(0, 10) === s; };
  const costRow = (p, cid) => db.prepare('SELECT * FROM project_costs WHERE id=? AND project_id=?').get(Number(cid), p.id);
  app.patch('/api/admin/pm/projects/:id/costs/:costId', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can correct a recorded cost.' });
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const old = costRow(p, req.params.costId); if (!old) return res.status(404).json({ error: 'Cost not found on this project.' });
    const b = req.body || {};
    const reason = clean(b.reason || '', 300).trim(); if (reason.length < 3) return res.status(400).json({ error: 'Say why the cost is being corrected.' });
    const category = 'category' in b ? b.category : old.category;
    if (!COST_CATS.includes(category)) return res.status(400).json({ error: 'Choose a cost category.' });
    const amount = 'amount' in b ? Number(String(b.amount ?? '').replace(/[$,]/g, '')) : Number(old.amount);
    if (!(amount > 0 && amount < 1e8)) return res.status(400).json({ error: 'Enter the amount spent (greater than zero).' });
    const cost_date = 'cost_date' in b ? String(b.cost_date || '') : String(old.cost_date || '');
    if (!validDate(cost_date)) return res.status(400).json({ error: 'Enter a valid cost date (YYYY-MM-DD).' });
    const next = { category, description: 'description' in b ? clean(b.description || '', 300) : old.description, amount: Math.round(amount * 100) / 100, cost_date };
    db.transaction(() => {
      db.prepare('UPDATE project_costs SET category=?,description=?,amount=?,cost_date=? WHERE id=?').run(next.category, next.description, next.amount, next.cost_date, old.id);
      db.prepare('INSERT INTO project_cost_log(cost_id,project_id,action,before_json,after_json,reason,by,at) VALUES(?,?,?,?,?,?,?,?)').run(old.id, p.id, 'corrected', JSON.stringify(old), JSON.stringify(next), reason, who(req), now());
    })();
    logAction(req, 'corrected', 'project cost', old.id, `${number(p)}: ${old.category} $${Number(old.amount).toFixed(2)} -> ${next.category} $${next.amount.toFixed(2)} (${reason})`);
    res.json({ id: old.id, costs: costs(p.id) });
  });
  app.delete('/api/admin/pm/projects/:id/costs/:costId', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can remove a recorded cost.' });
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const old = costRow(p, req.params.costId); if (!old) return res.status(404).json({ error: 'Cost not found on this project.' });
    // A cost from a bill is removed through the bill. A cost already on the ledger is removed with its entry reversed in the same step,
    // so the books and the project always agree.
    if (old.source_bill_id) return res.status(409).json({ error: 'This cost came from a bill. Remove it through the bill instead.' });
    const onLedger = db.prepare("SELECT id FROM ledger_entries WHERE source_ref=? AND reverses_id IS NULL AND id NOT IN (SELECT reverses_id FROM ledger_entries WHERE reverses_id IS NOT NULL)").get('project-cost:' + old.id);
    const reason = clean((req.body && req.body.reason) || req.query.reason || '', 300).trim(); if (reason.length < 3) return res.status(400).json({ error: 'Say why the cost is being removed.' });
    db.transaction(() => {
      if (onLedger) require('./ledger').reverseEntry(db, onLedger.id, { reason: 'Cost removed: ' + reason, by: who(req) });
      db.prepare('DELETE FROM project_costs WHERE id=?').run(old.id);
      db.prepare('INSERT INTO project_cost_log(cost_id,project_id,action,before_json,after_json,reason,by,at) VALUES(?,?,?,?,?,?,?,?)').run(old.id, p.id, 'removed', JSON.stringify(old), null, reason, who(req), now());
    })();
    logAction(req, 'removed', 'project cost', old.id, `${number(p)}: ${old.category} $${Number(old.amount).toFixed(2)} (${reason})`);
    res.json({ ok: true, costs: costs(p.id) });
  });
  app.post('/api/admin/pm/projects/:id/updates', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const body = clean((req.body || {}).body, 5000); if (!body) return res.status(400).json({ error: 'Write the update first.' });
    const kind = ['Update', 'Customer communication', 'Site note', 'Risk'].includes((req.body || {}).kind) ? req.body.kind : 'Update';
    const id = db.prepare('INSERT INTO project_updates(project_id,kind,body,author,created_at) VALUES(?,?,?,?,?)').run(p.id, kind, body, who(req), now()).lastInsertRowid;
    logAction(req, 'logged ' + kind.toLowerCase(), 'project', p.id, `${number(p)}: ${body.slice(0, 150)}`);
    res.status(201).json({ id });
  });

  // Status changes go through the same guard as the register route.
  app.post('/api/admin/pm/projects/:id/status', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    // Only a hold, a resume and an archive are set by hand. Every other status follows the work.
    const to = (req.body || {}).status;
    if (!['On Hold', 'Resume', 'Archived'].includes(to)) return res.status(409).json({ error: 'The status changes by itself as the work moves. Only On Hold, Resume and Archived are set by hand.', next: summary(p).status_next });
    if (p.status === 'Archived') return res.status(409).json({ error: 'An archived project stays archived.' });
    if (to === 'On Hold') {
      const reason = clean((req.body || {}).reason, 500);
      if (!reason) return res.status(400).json({ error: 'Give a reason for putting the project on hold.' });
      db.prepare("UPDATE projects SET status='On Hold', hold_reason=?, updated_at=? WHERE id=?").run(reason, now(), p.id);
    } else if (to === 'Archived') {
      db.prepare("UPDATE projects SET status='Archived', updated_at=? WHERE id=?").run(now(), p.id);
    } else {
      db.prepare("UPDATE projects SET status='Planning', hold_reason=NULL, updated_at=? WHERE id=?").run(now(), p.id);
      syncStatus(get(p.id)); // resume: the work decides the status again
    }
    logAction(req, 'status: ' + to, 'project', p.id, number(p));
    res.json({ ok: true, project: summary(get(p.id)) });
  });
  // Customer sign-off and completion; billing handoff creates a DRAFT invoice for the unbilled contract value.
  app.post('/api/admin/pm/projects/:id/signoff', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    // The customer's acceptance is recorded by the owner only, and only after work has actually been completed on site.
    if (roleOf(req) !== 'owner') return res.status(403).json({ error: 'Only the owner can record customer sign-off.' });
    if (!db.prepare("SELECT 1 FROM visits WHERE project_id=? AND (status='Done' OR completed_at IS NOT NULL) LIMIT 1").get(p.id)) return res.status(409).json({ error: 'Customer sign-off needs a completed visit on this project first.' });
    const name = clean((req.body || {}).name, 120); if (name.length < 2) return res.status(400).json({ error: 'Enter the name of the customer representative who accepted the work.' });
    db.prepare('UPDATE projects SET signoff_name=?, signoff_title=?, signoff_at=?, updated_at=? WHERE id=?').run(name, clean(req.body.title, 120), now(), now(), p.id);
    logAction(req, 'recorded customer sign-off', 'project', p.id, `${number(p)}: ${name}`);
    // Sign-off can complete the project right now (and so raise its billing draft), without waiting for the next sweep.
    syncStatus(get(p.id));
    res.json({ ok: true });
  });
  // Due date: 30 days after the invoice is created, carried to the end of that month.
  const invoiceDueDate = iso => { const d = new Date(new Date(iso).getTime() + 30 * 864e5); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); };
  app.locals.invoiceDueDate = invoiceDueDate;
  // The proposal's breakdown, line for line, as the customer sees it on the proposal page: each priced line with its
  // quantity and unit price, plus window cleaning when the proposal prices panes. Used to build invoice lines.
  function proposalLinesFor(est) {
    if (!est) return [];
    // The breakdown the customer chose: the selected proposal option's lines (units, price per unit, amount).
    // Older estimates without options keep their line list.
    let items = [];
    try {
      const PO = require('./proposal-options');
      const chosen = est.selected_option_id ? PO.optionsFor(db, est.id).find(o => o.id === est.selected_option_id) : null;
      if (chosen && chosen.lines.length) items = chosen.lines.map(l => ({ description: l.description, quantity: l.quantity, unit: l.unit, unit_price: l.unit_price, amount: l.amount }));
    } catch { items = []; }
    if (!items.length) { try { items = JSON.parse(est.line_items || '[]'); } catch { items = []; } }
    const money2 = v => '$' + (Math.round(Number(v) * 100) / 100).toFixed(2);
    const out = (Array.isArray(items) ? items : []).filter(x => x && (x.description || x.amount)).map(x => {
      const qty = Number(x.quantity), price = Number(x.unit_price);
      const detail = qty && price ? `${qty}${x.unit ? ' ' + x.unit : ''} × ${money2(price)}` : (x.unit && qty ? `${qty} ${x.unit}` : '');
      return { service: String(x.description || 'Cleaning services').slice(0, 200), amount: Number(x.amount) || 0, ...(detail ? { detail } : {}) };
    });
    const wa = (Number(est.windows_interior_panes) || 0) * (Number(est.windows_interior_rate) || 0);
    const wb = (Number(est.windows_exterior_panes) || 0) * (Number(est.windows_exterior_rate) || 0);
    if (wa + wb > 0) {
      const parts = [Number(est.windows_interior_panes) ? `${Number(est.windows_interior_panes)} interior panes` : '', Number(est.windows_exterior_panes) ? `${Number(est.windows_exterior_panes)} exterior panes` : ''].filter(Boolean);
      out.push({ service: 'Window cleaning' + (parts.length ? ': ' + parts.join(', ') : ''), amount: Math.round((wa + wb) * 100) / 100 });
    }
    return out;
  }
  // One billing draft for the unbilled contract balance. Made once per project (when it completes, or by the owner); nothing is sent.
  function billingDraftFor(p, req) {
    // A voided invoice does not block a new draft (the office voids a wrong invoice and bills it again).
    if (p.billing_invoice_id && db.prepare("SELECT 1 FROM invoices WHERE id=? AND status<>'Void'").get(p.billing_invoice_id)) return { existed: true, id: p.billing_invoice_id };
    const k = contractOf(p);
    // Everything billed against this contract across all its projects (drafts included), so two projects cannot each bill the full value.
    // The contract value includes sales tax, so a invoice counts as its amount plus its tax.
    const billed = k ? db.prepare("SELECT COALESCE(SUM(i.amount + COALESCE(i.tax_amount,0)),0) v FROM invoices i JOIN projects pj ON pj.id=i.project_id WHERE pj.contract_id=? AND i.status<>'Void'").get(k.id).v : db.prepare("SELECT COALESCE(SUM(amount),0) v FROM invoices WHERE project_id=? AND status<>'Void'").get(p.id).v;
    const due = Math.round(((k ? Number(k.value) : 0) - billed) * 100) / 100;
    if (!(due > 0)) return { none: true, reason: k ? 'The contract value is already fully invoiced.' : 'There is no contract value to bill. Create the invoice manually.' };
    const y = new Date().getFullYear(), mx = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?').all(`BC-${y}-%`).reduce((m, r) => Math.max(m, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
    const cust = p.customer_id ? db.prepare('SELECT * FROM customers WHERE id=?').get(p.customer_id) : null;
    // The services on the estimate carry onto the invoice (the office can still change them before sending).
    const est = p.estimate_id ? db.prepare('SELECT * FROM estimates WHERE id=?').get(p.estimate_id) : null;
    let services = proposalLinesFor(est);
    if (!services.length && est && Number(est.proposal_total) > 0) services = [{ service: String(est.project_name || String(est.scope || '').split('\n')[0] || 'Cleaning services').slice(0, 200), amount: Math.round(Number(est.proposal_total) / (1 + (Number(est.tax_pct) || 0) / 100) * 100) / 100 }];
    // The lines must add up to what is billed. Any difference (earlier billing, tax or rounding in the proposal) is shown as its own line, never hidden.
    // The invoice amount is before tax; the tax is added on its own line, so the customer sees subtotal, tax and total.
    const linesSum = Math.round(services.reduce((t, s) => t + (Number(s.amount) || 0), 0) * 100) / 100;
    const taxRate = est && Number(est.tax_pct) > 0 ? Number(est.tax_pct) : 0;
    // The balance due includes sales tax: split it into the invoice amount and the tax on it, so the two add up to what is owed.
    let amt = Math.round((due / (1 + taxRate / 100)) * 100) / 100;
    let taxAmt = Math.round((due - amt) * 100) / 100;
    const gap = Math.round((amt - linesSum) * 100) / 100;
    if (services.length && Math.abs(gap) >= 0.01) services.push({ service: 'Contract adjustment (proposal lines differ from the contract balance)', amount: gap });
    const created = now();
    // The invoice is linked to the customer, and carries the customer's other billing emails (accounting, a second contact).
    const id = db.prepare("INSERT INTO invoices(invoice_number,project_id,customer_id,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients) VALUES(?,?,?,?,?,?,?,0,?,'Draft',?,?,?)")
      .run(`BC-${y}-${String(mx + 1).padStart(4, '0')}`, p.id, p.customer_id || (cust && cust.id) || null, p.customer_name || (cust && cust.name) || (k && k.customer_name) || '', p.company || (cust && cust.company) || (k && k.company) || '', (cust && cust.email) || (k && k.email) || '', due, invoiceDueDate(created), created, JSON.stringify(services), (cust && cust.billing_emails) || '').lastInsertRowid;
    // Amount before tax, and the tax on its own line of the invoice (so the customer sees subtotal, tax and total).
    db.prepare('UPDATE invoices SET amount=?, tax_amount=? WHERE id=?').run(amt, taxAmt, id);
    db.prepare('UPDATE projects SET billing_invoice_id=? WHERE id=?').run(id, p.id);
    logAction(req, 'handed off to billing', 'project', p.id, `${number(p)}: draft invoice #${id} for $${due.toFixed(2)} (not sent)`);
    logAction(req, 'created draft', 'invoice', id, `${number(p)}: $${due.toFixed(2)}, waiting for review (not sent)`);
    return { id, amount: due };
  }
  app.post('/api/admin/pm/projects/:id/billing-handoff', auth, (req, res) => {
    if (!moneyRole(req)) return res.status(403).json({ error: 'Only an owner or manager can hand a project to billing.' });
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    if (p.status !== 'Completed') return res.status(409).json({ error: 'Complete the project before handing it to billing.' });
    const r = billingDraftFor(p, req);
    if (r.existed) return res.status(409).json({ error: 'A billing draft already exists for this project.', invoice_id: r.id });
    if (r.none) return res.status(409).json({ error: r.reason });
    res.status(201).json({ invoice_id: r.id, amount: r.amount });
  });
  // ---- Milestone billing: a share of the contract is billed when its milestone is done. Billing is for owners and managers.
  db.exec('CREATE TABLE IF NOT EXISTS project_milestones(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, name TEXT NOT NULL, percent REAL NOT NULL, done_at TEXT, billed_invoice_id INTEGER, created_at TEXT NOT NULL)');
  const moneyRole = req => ['owner', 'manager'].includes(roleOf(req));
  // ---- Merge a duplicate project into the project that keeps the history. Every record that belongs to the duplicate
  // (visits, invoices, documents, issues, costs, units, and so on) moves to the target in one transaction, then the duplicate
  // is archived and linked to the target. Its own history stays on record and shows on the target. Owner or manager only.
  try { db.exec('ALTER TABLE projects ADD COLUMN merged_into_id INTEGER'); } catch (e) { /* already there */ }
  const projectTables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'projects'").all()
    .map(t => t.name).filter(n => db.prepare(`PRAGMA table_info("${n}")`).all().some(c => c.name === 'project_id'));
  // Next action on a project: one date, one type, an owner and a note. Set, cleared or completed by hand; each change is logged.
  const NEXT_ACTION_TYPES = ['Call', 'Email', 'Visit', 'Site walk', 'Send proposal', 'Other'];
  const clearNextAction = (id, t) => db.prepare('UPDATE projects SET next_action_date=NULL, next_action_type=NULL, next_action_note=NULL, next_action_owner=NULL, updated_at=? WHERE id=?').run(t, id);
  app.post('/api/admin/pm/projects/:id/next-action', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {};
    const date = String(b.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return res.status(400).json({ error: 'Choose a date for the next action.' });
    const type = NEXT_ACTION_TYPES.includes(b.type) ? b.type : 'Other';
    const note = clean(b.note, 300) || null;
    const owner = clean(b.owner, 200) || null;
    const by = (req.user && req.user.email) || 'admin';
    const t = now();
    db.prepare('UPDATE projects SET next_action_date=?, next_action_type=?, next_action_note=?, next_action_owner=?, next_action_set_by=?, next_action_set_at=?, updated_at=? WHERE id=?')
      .run(date, type, note, owner, by, t, t, p.id);
    logAction(req, 'set next action', 'project', p.id, `${date} · ${type}${owner ? ' · ' + owner : ''}${note ? ': ' + note : ''}`);
    res.json({ ok: true, project: summary(get(p.id)) });
  });
  app.delete('/api/admin/pm/projects/:id/next-action', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    clearNextAction(p.id, now());
    logAction(req, 'cleared next action', 'project', p.id, number(p));
    res.json({ ok: true });
  });
  app.post('/api/admin/pm/projects/:id/next-action/complete', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    if (!p.next_action_date) return res.status(409).json({ error: 'There is no next action to complete.' });
    const result = clean((req.body || {}).note, 300) || null;
    clearNextAction(p.id, now());
    logAction(req, 'completed next action', 'project', p.id, `${p.next_action_type || 'Next action'} (${p.next_action_date})${result ? ': ' + result : ''}`);
    res.json({ ok: true, project: summary(get(p.id)) });
  });
  app.post('/api/admin/pm/projects/:id/merge', auth, (req, res) => {
    if (!moneyRole(req)) return res.status(403).json({ error: 'Only an owner or manager can merge projects.' });
    const src = get(req.params.id), tgt = get((req.body || {}).target_id);
    if (!src) return res.status(404).json({ error: 'Duplicate project not found.' });
    if (!tgt) return res.status(404).json({ error: 'Target project not found.' });
    if (src.id === tgt.id) return res.status(400).json({ error: 'Pick a different project to merge into.' });
    if (src.merged_into_id) return res.status(409).json({ error: 'This project is already merged into another project.' });
    // Invoices and their billing caps belong to a contract: projects under different contracts are not merged.
    if (src.contract_id && tgt.contract_id && src.contract_id !== tgt.contract_id) return res.status(409).json({ error: 'These projects are under different contracts, so they cannot be merged. Merge a duplicate of the same job only.' });
    if (tgt.merged_into_id || tgt.status === 'Archived') return res.status(409).json({ error: 'The target project is archived. Choose an active project.' });
    const tables = projectTables();
    const counts = tables.map(t => ({ table: t, rows: db.prepare(`SELECT COUNT(*) n FROM "${t}" WHERE project_id=?`).get(src.id).n })).filter(x => x.rows > 0);
    const total = counts.reduce((s, x) => s + x.rows, 0);
    if (req.body && req.body.dry_run) return res.json({ dry_run: true, source: { id: src.id, number: number(src), name: src.name, status: src.status }, target: { id: tgt.id, number: number(tgt), name: tgt.name, status: tgt.status }, moves: counts, total });
    try {
      db.transaction(() => {
        for (const x of counts) db.prepare(`UPDATE "${x.table}" SET project_id=? WHERE project_id=?`).run(tgt.id, src.id);
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='unit_requests'").get()) db.prepare('UPDATE unit_requests SET request_project_id=? WHERE request_project_id=?').run(tgt.id, src.id);
        db.prepare("UPDATE projects SET status='Archived', merged_into_id=?, updated_at=? WHERE id=?").run(tgt.id, now(), src.id);
      })();
    } catch (e) { return res.status(409).json({ error: 'The merge could not be completed and nothing was changed: ' + e.message }); }
    logAction(req, 'merged project', 'project', tgt.id, `${number(src)} merged into ${number(tgt)}: ${total} record(s) moved (${counts.map(x => x.table + ' ' + x.rows).join(', ')})`);
    res.json({ ok: true, moved: total, moves: counts, target_id: tgt.id });
  });
  const milestoneAmount = (k, percent) => Math.round((k ? Number(k.value) || 0 : 0) * Number(percent)) / 100;
  app.get('/api/admin/pm/projects/:id/milestones', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const k = contractOf(p);
    const milestones = db.prepare('SELECT * FROM project_milestones WHERE project_id=? ORDER BY id').all(p.id).map(m => ({ ...m, amount: milestoneAmount(k, m.percent) }));
    res.json({ milestones, contract_value: k ? Number(k.value) || 0 : 0, planned_percent: milestones.reduce((s, m) => s + m.percent, 0) });
  });
  app.post('/api/admin/pm/projects/:id/milestones', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    const b = req.body || {}, name = clean(b.name, 120), percent = Number(b.percent);
    if (!name) return res.status(400).json({ error: 'Name the milestone, for example "Rough clean done".' });
    if (!(percent > 0 && percent <= 100)) return res.status(400).json({ error: 'The share must be a percent from 1 to 100.' });
    const planned = db.prepare('SELECT COALESCE(SUM(percent),0) v FROM project_milestones WHERE project_id=?').get(p.id).v;
    if (planned + percent > 100 + 1e-9) return res.status(409).json({ error: `Milestones would add up to ${planned + percent}% of the contract. The total must stay within 100%.` });
    const id = db.prepare('INSERT INTO project_milestones(project_id,name,percent,created_at) VALUES(?,?,?,?)').run(p.id, name, percent, now()).lastInsertRowid;
    logAction(req, 'added milestone', 'project', p.id, `${number(p)}: ${name} ${percent}%`);
    res.status(201).json({ id });
  });
  app.post('/api/admin/pm/milestones/:mid/done', auth, (req, res) => {
    const m = db.prepare('SELECT * FROM project_milestones WHERE id=?').get(Number(req.params.mid)); if (!m) return res.status(404).json({ error: 'Milestone not found.' });
    if (!m.done_at) db.prepare('UPDATE project_milestones SET done_at=? WHERE id=?').run(now(), m.id);
    logAction(req, 'milestone done', 'project', m.project_id, m.name);
    res.json({ ok: true });
  });
  // Removes a mistaken milestone. A billed milestone stays, because its invoice points back to it.
  app.delete('/api/admin/pm/milestones/:mid', auth, (req, res) => {
    const m = db.prepare('SELECT * FROM project_milestones WHERE id=?').get(Number(req.params.mid)); if (!m) return res.status(404).json({ error: 'Milestone not found.' });
    if (m.billed_invoice_id) return res.status(409).json({ error: 'This milestone is already billed, so it cannot be removed.' });
    db.prepare('DELETE FROM project_milestones WHERE id=?').run(m.id);
    logAction(req, 'removed milestone', 'project', m.project_id, m.name);
    res.json({ ok: true });
  });
  app.post('/api/admin/pm/milestones/:mid/bill', auth, (req, res) => {
    if (!moneyRole(req)) return res.status(403).json({ error: 'Only an owner or manager can bill a milestone.' });
    const m = db.prepare('SELECT * FROM project_milestones WHERE id=?').get(Number(req.params.mid)); if (!m) return res.status(404).json({ error: 'Milestone not found.' });
    if (m.billed_invoice_id) return res.status(409).json({ error: 'This milestone is already billed.', invoice_id: m.billed_invoice_id });
    if (!m.done_at) return res.status(409).json({ error: 'Mark the milestone done before billing it.' });
    const p = get(m.project_id), k = contractOf(p), amount = milestoneAmount(k, m.percent);
    if (!(amount > 0)) return res.status(409).json({ error: 'There is no contract value to bill. Check the contract first.' });
    // Sales tax at the configured rate, added to the milestone invoice unless it is marked tax exempt later.
    const ledgerTax = require('./invoice-ledger'); ledgerTax.ensureTaxColumn(db);
    const milestoneTax = Math.round(amount * ledgerTax.taxRatePct(db)) / 100;
    // The milestone may not bill more than the contract still has left (across all its projects, drafts included).
    // Contract value includes sales tax, so the cap counts each milestone with its tax (the same rule as the contract's billed figure and invoice checks).
    if (k) { const billedSoFar = db.prepare("SELECT COALESCE(SUM(i.amount + COALESCE(i.tax_amount,0)),0) v FROM invoices i JOIN projects pj ON pj.id=i.project_id WHERE pj.contract_id=? AND i.status<>'Void'").get(k.id).v; const left = Math.round((Number(k.value || 0) - billedSoFar) * 100) / 100; if (amount + milestoneTax > left + 0.005) return res.status(409).json({ error: `This milestone is $${amount.toFixed(2)}, but the contract has only $${Math.max(0, left).toFixed(2)} left to bill (the contract value includes sales tax). Bill an approved change order first.` }); }
    const y = new Date().getFullYear(), mx = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?').all(`BC-${y}-%`).reduce((acc, r) => Math.max(acc, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
    const cust = p.customer_id ? db.prepare('SELECT * FROM customers WHERE id=?').get(p.customer_id) : null;
    const invId = db.prepare("INSERT INTO invoices(invoice_number,project_id,customer_name,company,email,amount,paid_amount,due_date,status,created_at,terms) VALUES(?,?,?,?,?,?,0,?,'Draft',?,?)")
      .run(`BC-${y}-${String(mx + 1).padStart(4, '0')}`, p.id, p.customer_name || (cust && cust.name) || (k && k.customer_name) || '', p.company || (cust && cust.company) || (k && k.company) || '', (cust && cust.email) || (k && k.email) || '', amount, require('./bizdate').today(new Date(Date.now() + 30 * 864e5)), now(), `Milestone:${m.name} (${m.percent}% of the contract)`).lastInsertRowid;
    db.prepare('UPDATE invoices SET tax_amount=? WHERE id=?').run(milestoneTax, invId);
    db.prepare('UPDATE project_milestones SET billed_invoice_id=? WHERE id=?').run(invId, m.id);
    logAction(req, 'billed milestone', 'project', p.id, `${number(p)}: ${m.name} → draft invoice #${invId} for $${amount.toFixed(2)} (not sent)`);
    res.status(201).json({ invoice_id: invId, amount });
  });
  app.get('/api/admin/pm/projects/:id/certificate', auth, (req, res) => {
    const p = get(req.params.id); if (!p) return res.status(404).json({ error: 'Project not found.' });
    if (p.status !== 'Completed') return res.status(409).json({ error: 'The certificate is available once the project is completed.' });
    const d = new Doc(), tasks = db.prepare("SELECT title, phase, verified_by, verified_at FROM project_tasks WHERE project_id=? AND approved=1 ORDER BY sort, id").all(p.id);
    d.box(0, 742, 612, 50, '0.06 0.15 0.26'); d.y = 762; d.text('BRIGHT CLEANING SEV INC.  -  CERTIFICATE OF COMPLETION', { size: 13, bold: true, color: '1 1 1' }); d.y = 712;
    d.heading(p.name || number(p), 15); d.para(`${number(p)}  |  ${p.company || p.customer_name || ''}  |  ${p.site_address || ''}`);
    d.para(`Service: ${(SERVICES[p.service] || {}).label || 'Cleaning services'}   Started: ${p.actual_start || p.start_date || '-'}   Completed: ${p.actual_end || today()}`);
    d.heading('Work completed', 11); d.table([{ label: 'Task', w: 55 }, { label: 'Phase', w: 15 }, { label: 'Verified by', w: 30 }], tasks.map(t => [t.title, t.phase || '', t.verified_by ? `${t.verified_by} (${String(t.verified_at).slice(0, 10)})` : 'Done']));
    d.heading('Customer acceptance', 11);
    d.para(p.signoff_name ? `Accepted by ${p.signoff_name}${p.signoff_title ? ', ' + p.signoff_title : ''} on ${String(p.signoff_at).slice(0, 10)}.` : `Customer sign-off not required: ${p.signoff_waiver}`);
    d.footer(`Bright Cleaning Sev Inc. - ${number(p)} completion certificate`);
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${number(p)}-completion.pdf"`); res.send(d.toBuffer());
  });
  app.locals.pmProjects = { SERVICES, summary, number, syncProgress };
};

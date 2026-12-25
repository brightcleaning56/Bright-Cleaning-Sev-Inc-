// Restricted views of operational data, enforced on the server. The routes call these functions for the
// roles that get a limited view; owner, manager, supervisor and inspector receive the full data unchanged.
//
// Sales
//   Dispatch board (summary): project and customer name, scheduled date and time, general status, whether a
//     crew is assigned (yes or no, never who), whether the visit is delayed. No crew names, pay, staffing notes,
//     conflicts, availability, checklists, visit titles or notes, and no way to change a schedule.
//   Quality dashboard (summary): inspection status, approved or rejected, open deficiency count, whether corrective
//     work is required, whether the project is ready for customer communication. No scores, averages, trends,
//     repeat failures, deficiency categories, inspector or signer names, or inspection notes.
//   Quality complaints (customer-facing, read only): number, status, customer, category, service date, the customer's
//     own description, information still needed from the customer, the resolution summary and dates. No investigation
//     notes, root cause, transcript, severity, assignments, crew, escalation or internal history.
//
// Staff (office staff and crew coordinators)
//   Dispatch board (own assignments): only visits assigned to them, with the job's title, checklist, address, status
//     and dates. Crew names other than their own are never included. Internal visit notes are not included.
//   Quality dashboard and inspections (assigned work): only inspections on visits assigned to them. Their items,
//     results and the note on each failed item (the work to fix). No scores, averages, trends, inspector or signer
//     names, inspection-level notes, or history.
//   Quality complaints (assigned work): the sales projection, limited to complaints on visits assigned to them.
//   Employees: other employees' phone, email and address are removed; their own record is complete.

const OPEN_VISIT = ['Scheduled', 'Tentative', 'In progress'];
const CLOSED_INSPECTION = ['Completed', 'Closed', 'Verified', 'Resolved', 'Customer accepted', 'Accepted with exceptions'];
const CANCELLED_VISIT = ['Cancelled', 'Skipped'];

// The employee record linked to a signed-in admin account (matched by email). Null when there is no link.
function myEmployeeId(db, email) {
  const em = String(email || '').toLowerCase();
  if (!em) return null;
  const r = db.prepare('SELECT id FROM employees WHERE lower(email)=? ORDER BY active DESC, id LIMIT 1').get(em);
  return r ? r.id : null;
}
// Visit ids assigned to an employee.
function myVisitIds(db, empId) {
  if (!empId) return new Set();
  return new Set(db.prepare('SELECT visit_id FROM visit_crew WHERE employee_id=?').all(empId).map(r => r.visit_id));
}

// ---------- Sales ----------

function salesBoard(board) {
  const d = board.date;
  const visits = (board.visits || []).map(v => ({
    id: v.id,
    date: v.date,
    start_time: v.start_time || null,
    status: v.status,
    project_id: v.project_id || null,
    project_name: v.project_name || null,
    customer_company: v.customer_company || null,
    customer_name: v.customer_name || null,
    crew_assigned: (v.crew || []).length > 0,
    delayed: v.date < d && OPEN_VISIT.includes(v.status),
  }));
  const k = board.kpis || {};
  return {
    scope: 'sales',
    date: board.date,
    week_start: board.week_start,
    visits,
    kpis: { today: k.today ?? null, week: k.week ?? null, unassigned: k.unassigned ?? null, delayed: k.overdue ?? null },
    conflicts: [],
    deadlines: (board.deadlines || []).map(p => ({ name: p.name, due_date: p.due_date, status: p.status })),
    holidays: board.holidays || [],
  };
}

function salesQuality(dash) {
  const inspections = (dash.inspections || []).map(r => {
    const fails = (r.items || []).filter(i => i.result === 'Fail').length;
    const open = CLOSED_INSPECTION.includes(r.status) ? 0 : fails;
    return {
      id: r.id,
      date: r.date,
      customer_id: r.customer_id || null,
      customer_company: r.customer_company || null,
      customer_name: r.customer_name || null,
      project_id: r.project_id || null,
      project_name: r.project_name || null,
      area: r.area || null,
      status: r.status || null,
      outcome: r.passed === 1 ? 'Approved' : r.passed === 0 ? 'Rejected' : 'Not scored',
      open_deficiencies: open,
      corrective_required: (fails > 0 && open > 0) || ['Corrective action', 'Reinspection due'].includes(r.status),
      ready_for_customer: r.passed === 1 && open === 0 && r.status !== 'In progress',
    };
  });
  const k = dash.kpis || {};
  const byProject = {};
  for (const r of inspections) {
    if (!r.project_id) continue;
    const p = byProject[r.project_id] = byProject[r.project_id] || { project_id: r.project_id, project_name: r.project_name, inspections: 0, approved: 0, rejected: 0, outstanding_deficiencies: 0 };
    p.inspections++; if (r.outcome === 'Approved') p.approved++; if (r.outcome === 'Rejected') p.rejected++; p.outstanding_deficiencies += r.open_deficiencies;
  }
  return {
    scope: 'sales',
    from: dash.from,
    to: dash.to,
    inspections,
    kpis: { completed: k.completed ?? null, failed: k.failed ?? null, passed: k.passed ?? null, pending: k.pending ?? null, corrective_open: k.corrective_open ?? null, reinspections_due: k.reinspections_due ?? null, acceptance_pending: k.acceptance_pending ?? null },
    trend: [],
    deficiencies: [],
    repeat_failures: [],
    by_project: Object.values(byProject),
  };
}

// Customer-facing complaint fields only. Used by sales (all complaints) and staff (their assigned complaints).
const COMPLAINT_CUSTOMER_FIELDS = ['id', 'number', 'status', 'status_label', 'overdue', 'customer_id', 'customer_company', 'customer_name', 'category', 'service_date', 'reported_at', 'description', 'info_needed', 'resolution_summary', 'customer_accepted', 'resolved_at', 'closed_at', 'property', 'service_type'];
function complaintCustomerView(c) {
  const out = {};
  for (const k of COMPLAINT_CUSTOMER_FIELDS) if (k in c) out[k] = c[k];
  return out;
}
function salesComplaintList(body, scope = 'sales') {
  return { ...body, complaints: (body.complaints || []).map(complaintCustomerView), scope };
}
function salesComplaintDetail(body, scope = 'sales') {
  const c = body.complaint || {};
  const cu = body.customer ? { id: body.customer.id, company: body.customer.company, name: body.customer.name, phone: body.customer.phone, email: body.customer.email, address: body.customer.address } : null;
  return { scope, complaint: complaintCustomerView(c), customer: cu, comms: [], actions: [], history: [], autopilot: [], inspections: [], call: null, original_visit: null, repeat_complaints: 0 };
}

// ---------- Staff (own assignments) ----------

function staffBoard(board, mine) {
  const d = board.date;
  const visits = (board.visits || []).filter(v => mine.has(v.id)).map(v => ({
    id: v.id,
    date: v.date,
    start_time: v.start_time || null,
    end_time: v.end_time || null,
    status: v.status,
    title: v.title || null,
    address: v.address || null,
    checklist: v.checklist || [],
    project_id: v.project_id || null,
    project_name: v.project_name || null,
    customer_company: v.customer_company || null,
    customer_name: v.customer_name || null,
    assigned_to_me: true,
    delayed: v.date < d && OPEN_VISIT.includes(v.status),
  }));
  const live = visits.filter(v => !CANCELLED_VISIT.includes(v.status));
  return {
    scope: 'staff',
    date: board.date,
    week_start: board.week_start,
    visits,
    kpis: { today: live.filter(v => v.date === d).length, week: live.filter(v => v.date >= board.week_start && v.date <= addDaysStr(board.week_start, 6)).length },
    conflicts: [],
    deadlines: [],
    holidays: board.holidays || [],
  };
}
function addDaysStr(iso, n) { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }

function staffQuality(dash, mine) {
  const inspections = (dash.inspections || []).filter(r => r.visit_id && mine.has(r.visit_id)).map(r => staffInspection(r));
  return {
    scope: 'staff',
    from: dash.from,
    to: dash.to,
    inspections,
    // Counts for the assigned work only. Scores are not shown to staff, so the average is null.
    kpis: {
      completed: inspections.filter(i => i.outcome !== 'Not scored').length,
      avg: null,
      passed: inspections.filter(i => i.outcome === 'Approved').length,
      failed: inspections.filter(i => i.outcome === 'Rejected').length,
      pending: inspections.filter(i => i.status === 'In progress').length,
      corrective_open: inspections.filter(i => i.corrective_required).length,
      reinspections_due: inspections.filter(i => i.status === 'Reinspection due').length,
      acceptance_pending: inspections.filter(i => i.status === 'Awaiting customer').length,
    },
    trend: [],
    deficiencies: [],
    repeat_failures: [],
    by_project: [],
  };
}
function staffInspection(r) {
  const raw = typeof r.items === 'string' ? JSON.parse(r.items || '[]') : (r.items || []);
  const items = raw.map(i => ({ room: i.room || null, label: i.label || '', category: i.category || null, result: i.result || '', note: i.result === 'Fail' ? (i.note || '') : null }));
  const fails = items.filter(i => i.result === 'Fail').length;
  const open = CLOSED_INSPECTION.includes(r.status) ? 0 : fails;
  return {
    id: r.id,
    date: r.date,
    visit_id: r.visit_id || null,
    area: r.area || null,
    status: r.status || null,
    customer_company: r.customer_company || null,
    project_name: r.project_name || null,
    outcome: r.passed === 1 ? 'Approved' : r.passed === 0 ? 'Rejected' : 'Not scored',
    open_deficiencies: open,
    corrective_required: (fails > 0 && open > 0) || ['Corrective action', 'Reinspection due'].includes(r.status),
    items,
  };
}
function staffInspectionDetail(r, corrective = []) {
  return {
    scope: 'staff',
    inspection: staffInspection(r),
    // Required corrections on this job: title, status and the action required. Inspector notes and the internal description stay out.
    corrective: corrective.map(c => ({ id: c.id, title: c.title, status: c.status, required_action: c.required_action, due_date: c.due_date, resolved_at: c.resolved_at })),
    reinspections: [],
    photos: [],
    history: [],
  };
}

module.exports = {
  myEmployeeId, myVisitIds,
  salesBoard, salesQuality, salesComplaintList, salesComplaintDetail,
  staffBoard, staffQuality, staffInspection, staffInspectionDetail,
  complaintCustomerView,
};

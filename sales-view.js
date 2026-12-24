// Sales view of the dispatch board and the quality dashboard: a restricted, read-only summary.
// The API applies this projection to every sales request, so the restriction is enforced on the server,
// not only by hiding controls in the browser. Owners, managers and supervisors never go through this file.
//
// Dispatch board (sales may see): project and customer name, scheduled date and time, general status,
// whether a crew is assigned (yes or no, never who), whether the visit is delayed (open and before the board date).
// Dispatch board (sales may not see): crew names, employee records, pay, staffing notes, conflicts,
// crew availability, checklists, visit titles and notes, and any way to change a schedule.
//
// Quality dashboard (sales may see): inspection status, approved or rejected, open deficiency count,
// whether corrective work is required, whether the project is ready for customer communication.
// Quality dashboard (sales may not see): scores, averages, trends, repeat-failure records, deficiency categories,
// inspector and signer names, inspection notes, item detail, and anything that lets sales approve or close work.

const OPEN_VISIT = ['Scheduled', 'Tentative', 'In progress'];
const CLOSED_INSPECTION = ['Completed', 'Closed', 'Verified', 'Resolved', 'Customer accepted', 'Accepted with exceptions'];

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

module.exports = { salesBoard, salesQuality };

// Exception rules for the end-of-day closeout. Each rule counts a problem that a manager should see.
// Nothing here changes data. Dates are business dates (YYYY-MM-DD). Rules:
//   overdue_invoices   open invoices past their due date, with a balance still owed as of the closeout date
//   expiring_contracts signed contracts whose end date falls within the next 60 days
//   unclocked_staff    crew assigned to a visit on the closeout date with no time entry against that visit
//   labor_overrun      projects whose logged labor is more than the estimate's labor hours plus the tolerance
// labor_overrun is a project-level state, not tied to the day, so it shows on any closeout date.
// overdue_invoices compares due dates with the closeout date but uses the balances recorded now.
const DAY = 86400000;
const OVERRUN_TOLERANCE_PCT = 10;
const EXPIRY_WINDOW_DAYS = 60;

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);

function closeoutExceptions(db, { date, overrunPct = OVERRUN_TOLERANCE_PCT, expiryDays = EXPIRY_WINDOW_DAYS } = {}) {
  if (!isDate(date)) throw new Error('closeoutExceptions needs a business date (YYYY-MM-DD)');
  const out = [];
  const add = (kind, count, text) => { if (count > 0) out.push({ kind, count, text }); };
  // Each query is independent: a missing optional table skips its rule instead of failing the whole closeout.
  const count = (sql, ...args) => { try { return (db.prepare(sql).get(...args) || {}).n || 0; } catch { return 0; } };

  const overdue = count(`SELECT COUNT(*) n FROM invoices
      WHERE status NOT IN ('Paid','Void','Draft') AND due_date IS NOT NULL AND due_date <> '' AND due_date < ?
        AND (${require("./invoice-owed").balanceSql(require("./invoice-owed").hasTaxColumn(db))}) > 0.005`, date);
  add('overdue_invoices', overdue, overdue + ' invoice(s) past due with a balance still owed');

  const until = addDays(date, expiryDays);
  const expiring = count(`SELECT COUNT(*) n FROM contracts
      WHERE signature_status IN ('Signed','Executed','Fully signed') AND end_date >= ? AND end_date <= ?
        AND COALESCE(status,'') NOT IN ('Archived','Closed','Cancelled')`, date, until);
  add('expiring_contracts', expiring, expiring + ' signed contract(s) end within ' + expiryDays + ' days');

  const unclocked = count(`SELECT COUNT(*) n FROM visit_crew vc
      JOIN visits v ON v.id = vc.visit_id
      WHERE v.date = ? AND COALESCE(v.status,'') NOT IN ('Cancelled','Canceled')
        AND NOT EXISTS (SELECT 1 FROM time_entries t WHERE t.visit_id = vc.visit_id AND t.employee_id = vc.employee_id)`, date);
  add('unclocked_staff', unclocked, unclocked + ' crew assignment(s) on this day with no time logged against the visit');

  const overrun = count(`SELECT COUNT(*) n FROM projects p
      JOIN estimates e ON e.id = p.estimate_id
      WHERE COALESCE(e.labor_hours,0) > 0 AND COALESCE(p.status,'') NOT IN ('Complete','Completed','Closed','Cancelled')
        AND (SELECT COALESCE(SUM(t.minutes),0) FROM time_entries t WHERE t.project_id = p.id) / 60.0 > e.labor_hours * (1 + ? / 100.0)`, overrunPct);
  add('labor_overrun', overrun, overrun + ' project(s) have logged more labor than estimated (over ' + overrunPct + '%)');

  return out;
}

module.exports = closeoutExceptions;
module.exports.OVERRUN_TOLERANCE_PCT = OVERRUN_TOLERANCE_PCT;
module.exports.EXPIRY_WINDOW_DAYS = EXPIRY_WINDOW_DAYS;

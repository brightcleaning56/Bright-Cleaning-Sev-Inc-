// Restates approved time entries so the unpaid breaks come off their paid minutes (owner decision B, "restate them").
// Only entries whose stored break minutes are behind the breaks on the job are touched. Each change is posted to the ledger
// as its own adjusting entry in the current period, so nothing already posted is edited:
//   project labor:  Dr 2300 accrued payroll / Cr the job labor account (cost goes down by the break time)
//   unassigned time: Dr 2300 accrued payroll / Cr 6100 payroll not assigned to a job
// Payroll that has already been paid is NOT changed by this. Only ADP can correct pay that has gone out.
const bizdate = require('./bizdate');
const LB = require('./labor');
const L = require('./ledger');
const { accountFor } = require('./job-cost');
const { postedLabor } = require('./adjust-time');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// Break minutes for one entry, from the visit breaks of that crew member during the shift.
function breakMinutesFor(db, t) {
  if (!t.visit_id || !t.clock_out) return 0;
  const inMs = Date.parse(t.clock_in), outMs = Date.parse(t.clock_out);
  if (!(outMs > inMs)) return 0;
  let brk = 0;
  for (const b of db.prepare('SELECT start_at, end_at FROM visit_breaks WHERE visit_id=? AND employee_id=?').all(t.visit_id, t.employee_id)) {
    const s = Math.max(inMs, Date.parse(b.start_at)), e = Math.min(outMs, b.end_at ? Date.parse(b.end_at) : outMs);
    if (e > s) brk += (e - s) / 60000;
  }
  const raw = Math.max(0, Math.round((outMs - inMs) / 60000));
  return Math.min(raw, Math.round(brk));
}

// Plans (and, unless dryRun, applies) the restatement. Returns the list and totals.
function restate(db, { dryRun = true, by = 'owner', today = bizdate.today() } = {}) {
  LB.ensureColumns(db);
  const rows = db.prepare(`SELECT t.*, COALESCE(t.labor_rate, e.hourly_rate) AS rate FROM time_entries t JOIN employees e ON e.id=t.employee_id
    WHERE t.approved_by IS NOT NULL AND t.clock_out IS NOT NULL AND t.visit_id IS NOT NULL ORDER BY t.id`).all();
  const plan = [];
  for (const t of rows) {
    const brk = breakMinutesFor(db, t);
    if (brk === 0 || brk === (Number(t.break_minutes) || 0)) continue; // nothing to restate
    const raw = Math.max(0, Math.round((Date.parse(t.clock_out) - Date.parse(t.clock_in)) / 60000));
    const newMinutes = raw - brk;
    const c = LB.costOf(db, { id: t.id, employee_id: t.employee_id, clock_in: t.clock_in, minutes: newMinutes, rate: t.rate });
    const oldCost = t.labor_cost != null ? Number(t.labor_cost) : LB.costOf(db, { id: t.id, employee_id: t.employee_id, clock_in: t.clock_in, minutes: Number(t.minutes) || 0, rate: t.rate }).cost;
    const delta = r2(c.cost - oldCost); // negative: the cost goes down
    plan.push({ id: t.id, employee_id: t.employee_id, visit_id: t.visit_id, project_id: t.project_id || null, cost_id: t.cost_id || null,
      clock_in: t.clock_in, clock_out: t.clock_out, old_minutes: Number(t.minutes) || 0, new_minutes: newMinutes, break_minutes: brk,
      old_cost: r2(oldCost), new_cost: r2(c.cost), delta, overtime_minutes: c.overtime_minutes,
      // What the ledger holds for this entry (null when nothing is posted yet: the next sync posts the restated cost once).
      ledger_cost: (() => { const lp = postedLabor(db, t); return lp.entries ? lp.amount : null; })() });
  }
  const totals = { entries: plan.length, paid_hours_removed: r2(plan.reduce((s, p) => s + (p.old_minutes - p.new_minutes), 0) / 60), cost_reduction: r2(-plan.reduce((s, p) => s + p.delta, 0)) };
  if (dryRun) return { dry_run: true, entries: plan, totals };
  const posted = [];
  db.exec('BEGIN');
  try {
    for (const p of plan) {
      // Post the drop against what the ledger holds, never the stored difference (that would count the time twice).
      // Breaks only ever take time off; a rise is not expected and is left alone.
      const amount = p.ledger_cost == null ? 0 : r2(p.ledger_cost - p.new_cost);
      if (amount > 0) {
        const credit = p.cost_id || p.project_id ? accountFor('Labor').code : '6100';
        L.postEntry(db, {
          date: today, memo: `Break restatement: time ${p.id}, ${(p.break_minutes / 60).toFixed(2)} h unpaid break taken off`,
          source: 'break-restatement', sourceRef: 'break-restate:' + p.id, by,
          lines: [{ account: '2300', debit: amount }, { account: credit, credit: amount }]
        });
      }
      if (amount > 0) require('./expenses').burdenAdjust(db, { account: p.cost_id || p.project_id ? accountFor('Labor').code : '6100', delta: -amount, date: today, ref: 'burden-adj:break:' + p.id, memo: 'Labor burden on break restatement, time ' + p.id, by, originalRef: p.cost_id ? 'burden:project-cost:' + p.cost_id : 'burden:time:' + p.id });
      db.prepare('UPDATE time_entries SET minutes=?, break_minutes=?, labor_cost=?, overtime_minutes=? WHERE id=?').run(p.new_minutes, p.break_minutes, p.new_cost, p.overtime_minutes, p.id);
      if (p.cost_id) db.prepare('UPDATE project_costs SET amount=? WHERE id=?').run(p.new_cost, p.cost_id);
      posted.push(p.id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { dry_run: false, entries: plan, totals, restated: posted.length };
}

module.exports = { restate, breakMinutesFor };

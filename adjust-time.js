// Corrects APPROVED time (owner or manager; the route in sched.js enforces this). The approved entry is not reopened: the change is posted to the ledger as an
// adjusting entry dated today (the current period), and the job's labor cost moves by the same amount.
//   cost goes down: Dr 2300 accrued payroll / Cr job labor account (or 6100 when not on a job)
//   cost goes up:   Dr job labor account (or 6100) / Cr 2300 accrued payroll
// Pay already sent out through ADP is not changed by this; only ADP can correct pay that has gone out.
const bizdate = require('./bizdate');
const LB = require('./labor');
const L = require('./ledger');
const { accountFor } = require('./job-cost');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// What the ledger ALREADY holds for this time entry, in dollars. The labor is posted by the sync (unassigned time: "time:<id>";
// job time: "project-cost:<cost_id>") and by later corrections or break restatements. Only the expense side counts (not the
// 2300 accrued payroll or 2000 payable side). `entries` says whether anything is on the ledger yet: if it is not, the next
// sync posts the current cost and a correction must not post a second amount.
function postedLabor(db, t) {
  const refs = ['time:' + t.id, 'break-restate:' + t.id];
  if (t.cost_id) refs.push('project-cost:' + t.cost_id);
  const qs = refs.map(() => '?').join(',');
  const row = db.prepare(`SELECT COUNT(DISTINCT e.id) n, COALESCE(SUM(l.debit_cents - l.credit_cents), 0) net
    FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
    WHERE (e.source_ref IN (${qs}) OR e.source_ref LIKE ?) AND e.reverses_id IS NULL AND l.account_code NOT IN ('2300', '2000')`)
    .get(...refs, 'time-correct:' + t.id + ':%');
  return { entries: row.n, amount: r2(row.net / 100) };
}

function correctApproved(db, { id, clock_in, clock_out, reason, by = 'owner', today = bizdate.today() }) {
  LB.ensureColumns(db);
  const t = db.prepare(`SELECT t.*, COALESCE(t.labor_rate, e.hourly_rate) AS rate FROM time_entries t JOIN employees e ON e.id=t.employee_id WHERE t.id=?`).get(Number(id));
  if (!t) return { status: 404, error: 'Entry not found.' };
  if (!t.approved_by) return { status: 409, error: 'This time is not approved yet. Correct it directly instead.' };
  if (!t.clock_out) return { status: 409, error: 'End the clock-in first, then correct the times.' };
  if (!reason || String(reason).trim().length < 3) return { status: 400, error: 'Enter the reason for the change.' };
  if (isNaN(Date.parse(clock_in)) || isNaN(Date.parse(clock_out)) || Date.parse(clock_out) <= Date.parse(clock_in)) return { status: 400, error: 'Enter a start and an end time (end after start).' };
  if ((Date.parse(clock_out) - Date.parse(clock_in)) > 16 * 3600000) return { status: 400, error: 'A single entry cannot be longer than 16 hours.' };
  const sIso = new Date(clock_in).toISOString(), eIso = new Date(clock_out).toISOString();
  const clash = db.prepare('SELECT id, clock_in, clock_out FROM time_entries WHERE employee_id=? AND id<>? AND clock_in < ? AND (clock_out IS NULL OR clock_out > ?) LIMIT 1').get(t.employee_id, t.id, eIso, sIso);
  if (clash) return { status: 409, error: `This person already has time from ${clash.clock_in.slice(0, 16).replace('T', ' ')}${clash.clock_out ? ' to ' + clash.clock_out.slice(0, 16).replace('T', ' ') : ' (still clocked in)'}. Change the times so they do not overlap.` };

  const raw = Math.round((Date.parse(eIso) - Date.parse(sIso)) / 60000);
  const brk = Math.min(raw, Number(t.break_minutes) || 0);
  const newMinutes = raw - brk;
  const c = LB.costOf(db, { id: t.id, employee_id: t.employee_id, clock_in: sIso, minutes: newMinutes, rate: t.rate });
  const oldCost = t.labor_cost != null ? Number(t.labor_cost) : LB.costOf(db, { id: t.id, employee_id: t.employee_id, clock_in: t.clock_in, minutes: Number(t.minutes) || 0, rate: t.rate }).cost;
  const newCost = r2(c.cost);
  const labor = t.project_id ? accountFor('Labor').code : '6100';
  // Post only the change against what the ledger already holds. If nothing is on the ledger yet, no adjusting entry is posted:
  // the next sync posts the corrected cost once. (Posting the stored difference here would count the time twice.)
  const onLedger = postedLabor(db, t);
  const delta = onLedger.entries ? r2(newCost - onLedger.amount) : 0;

  db.exec('BEGIN');
  try {
    if (delta !== 0) {
      const amount = Math.abs(delta);
      const lines = delta < 0 ? [{ account: '2300', debit: amount }, { account: labor, credit: amount }] : [{ account: labor, debit: amount }, { account: '2300', credit: amount }];
      L.postEntry(db, {
        date: today, memo: `Approved time corrected: entry ${t.id} (${reason})`,
        source: 'time-correction', sourceRef: `time-correct:${t.id}:${Date.now()}`, by, lines
      });
    }
    // Burden follows the labor it is charged on, so a correction moves it by the same share.
    if (delta !== 0) require('./expenses').burdenAdjust(db, { account: labor, delta, date: today, ref: `burden-adj:time:${t.id}:${Date.now()}`, memo: `Labor burden on corrected time ${t.id}`, by, originalRef: t.cost_id ? 'burden:project-cost:' + t.cost_id : 'burden:time:' + t.id });
    db.prepare('UPDATE time_entries SET clock_in=?, clock_out=?, minutes=?, labor_cost=?, overtime_minutes=?, time_flag=? WHERE id=?')
      .run(sIso, eIso, newMinutes, newCost, c.overtime_minutes, `corrected after approval: ${String(reason).slice(0, 200)}`, t.id);
    if (t.cost_id) db.prepare('UPDATE project_costs SET amount=? WHERE id=?').run(newCost, t.cost_id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  // delta: the change to this entry's cost. ledger_delta: what was posted to the ledger now (0 when nothing was on it yet).
  return { status: 200, ok: true, minutes: newMinutes, old_cost: r2(oldCost), new_cost: newCost, delta: r2(newCost - oldCost), ledger_delta: delta };
}

module.exports = { correctApproved, postedLabor };

// Turns finished shifts into pay totals per employee, for review before the provider (ADP) runs payroll.
// Regular hours up to 40 in a work week, overtime above it at 1.5 times the rate. A work week runs Monday to Sunday (assumed;
// confirm the week ADP uses). Only APPROVED shifts are paid; unapproved shifts are counted so they can be seen and fixed.
// Each shift is priced at the rate in effect on the day it was worked (its own labor_rate). Within a week, the first hours up
// to the threshold are regular, in time order, and any hours after that are overtime, each priced at the rate of its own shift.
// This is gross pay only. Taxes and deductions are calculated by the payroll provider.
const WEEK_HOURS = 40, OT_MULT = 1.5;
const round2 = n => Math.round(n * 100) / 100;

// The Monday that starts the week a calendar day (YYYY-MM-DD) falls in.
function mondayOf(day) {
  const d = new Date(day + 'T12:00:00Z');
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

// shifts: [{ employee_id, name, payroll_id, rate, day, at, minutes, approved }]
//   at: clock-in time (ISO), used to order shifts within a day. day: the business day of the shift.
// weekHours: the overtime threshold from settings (labor.thresholdHours). Defaults to 40 so the old call still works.
function totals(shifts, weekHours) {
  const WEEK = Number(weekHours) > 0 ? Number(weekHours) : WEEK_HOURS;
  const WEEK_MIN = WEEK * 60;
  const byWeek = {}, unapproved = {}, latest = {};
  for (const s of shifts) {
    if (!s.approved) { unapproved[s.employee_id] = (unapproved[s.employee_id] || 0) + 1; continue; }
    const k = s.employee_id + '|' + mondayOf(s.day);
    (byWeek[k] || (byWeek[k] = [])).push(s);
    // Latest shift per employee (by time), for display in the rate column.
    const ord = (s.at || s.day) + '';
    if (!latest[s.employee_id] || ord >= latest[s.employee_id].ord) latest[s.employee_id] = { ord, name: s.name, payroll_id: s.payroll_id, rate: Number(s.rate) || 0, employee_id: s.employee_id };
  }
  const out = {};
  for (const k of Object.keys(byWeek)) {
    const list = byWeek[k].slice().sort((a, b) => String(a.at || a.day).localeCompare(String(b.at || b.day)));
    const id = list[0].employee_id;
    const r = out[id] || (out[id] = { employee_id: id, name: list[0].name, payroll_id: list[0].payroll_id || '', rate: 0, reg: 0, ot: 0, gross: 0 });
    let cum = 0; // minutes already worked this week, in time order
    for (const s of list) {
      const rate = Number(s.rate) || 0, min = Number(s.minutes) || 0;
      const regMin = Math.max(0, Math.min(min, WEEK_MIN - cum));
      const otMin = min - regMin;
      r.reg += regMin / 60;
      r.ot += otMin / 60;
      r.gross += (regMin / 60) * rate + (otMin / 60) * rate * OT_MULT;
      cum += min;
    }
  }
  // A person with only unapproved shifts still gets a row, so the gap is visible.
  for (const id of Object.keys(unapproved)) if (!out[id]) {
    const s = shifts.find(x => String(x.employee_id) === id);
    out[id] = { employee_id: s.employee_id, name: s.name, payroll_id: s.payroll_id || '', rate: Number(s.rate) || 0, reg: 0, ot: 0, gross: 0 };
  }
  return Object.values(out).map(r => {
    const reg = round2(r.reg), ot = round2(r.ot);
    const last = latest[r.employee_id];
    return { ...r, rate: last ? last.rate : r.rate, reg, ot, gross: round2(r.gross || 0), unapproved: unapproved[r.employee_id] || 0 };
  }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

module.exports = { totals, mondayOf, WEEK_HOURS, OT_MULT };

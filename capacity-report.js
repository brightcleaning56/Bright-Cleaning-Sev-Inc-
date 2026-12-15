// Read-only capacity report: for each business day, how many crew hours are available and how many are booked on visits.
// It changes nothing. Owner and manager only. Every assumption is returned with the numbers.
//   available = active employees whose work days include that weekday and who are not on time off, times their day length
//               (day_start to day_end, 10 hours with the default 07:00 to 17:00).
//   booked    = for each visit on that day (not Cancelled or Skipped), its length times the number of people assigned to it.
//               A visit with no time set counts as 4 hours (the same rule the scheduler uses). Visits with nobody assigned are
//               counted separately, not as booked hours.
const bizdate = require('./bizdate');

const DEFAULT_START = '07:00', DEFAULT_END = '17:00', FALLBACK_VISIT_MIN = 240, MAX_DAYS = 62;

const toMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const round1 = n => Math.round(n * 10) / 10;
const isoDay = d => d.toISOString().slice(0, 10);

// Business days from `from` to `to` inclusive, weekdays only (Mon to Fri), with the ISO weekday (1 = Monday).
function businessDays(from, to) {
  const out = [];
  const d = new Date(from + 'T12:00:00Z'), end = new Date(to + 'T12:00:00Z');
  while (d <= end && out.length < MAX_DAYS) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push({ date: isoDay(d), weekday: wd });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function dailyCapacity(db, from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to))) throw new Error('Use dates as YYYY-MM-DD.');
  if (to < from) throw new Error('The end date is before the start date.');
  const days = businessDays(from, to);
  const emps = db.prepare('SELECT id, name, work_days, day_start, day_end FROM employees WHERE active = 1').all();
  const off = db.prepare('SELECT employee_id, start_date, end_date FROM employee_timeoff WHERE end_date >= ? AND start_date <= ?').all(from, to);
  const visits = db.prepare(`SELECT v.id, v.date, v.start_time, v.end_time,
      (SELECT COUNT(*) FROM visit_crew c WHERE c.visit_id = v.id) crew
    FROM visits v WHERE v.date BETWEEN ? AND ? AND v.status NOT IN ('Cancelled', 'Skipped')`).all(from, to);
  const byDay = new Map();
  for (const v of visits) {
    const g = byDay.get(v.date) || { booked_min: 0, visits: 0, unassigned: 0 };
    g.visits++;
    if (!v.crew) { g.unassigned++; byDay.set(v.date, g); continue; }
    const a = toMin(v.start_time), b = toMin(v.end_time);
    const len = a != null && b != null && b > a ? b - a : FALLBACK_VISIT_MIN;
    g.booked_min += len * v.crew;
    byDay.set(v.date, g);
  }
  return days.map(({ date, weekday }) => {
    let avail = 0, headcount = 0;
    for (const e of emps) {
      const workDays = String(e.work_days || '1,2,3,4,5').split(',').map(Number);
      if (!workDays.includes(weekday)) continue;
      if (off.some(o => o.employee_id === e.id && o.start_date <= date && o.end_date >= date)) continue;
      const s = toMin(e.day_start || DEFAULT_START) ?? toMin(DEFAULT_START), en = toMin(e.day_end || DEFAULT_END) ?? toMin(DEFAULT_END);
      if (en > s) { avail += (en - s) / 60; headcount++; }
    }
    const g = byDay.get(date) || { booked_min: 0, visits: 0, unassigned: 0 };
    const booked = round1(g.booked_min / 60);
    return {
      date,
      headcount,
      available_hours: round1(avail),
      booked_hours: booked,
      utilization_pct: avail > 0 ? Math.round((booked / avail) * 1000) / 10 : null,
      overbooked: booked > avail && avail > 0,
      visits: g.visits,
      visits_unassigned: g.unassigned,
    };
  });
}

function mount(app, { db, auth, roleOf }) {
  app.get('/api/admin/capacity', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can see capacity.' });
    try {
      const from = String(req.query.from || bizdate.today());
      const to = String(req.query.to || from);
      const days = dailyCapacity(db, from, to);
      res.json({
        from, to, days,
        note: 'A planning view. Nothing is changed. Booked hours count only visits that have people assigned.',
        definitions: {
          available: `Active employees on the day's weekday in their work days, not on time off, times their day length (default ${DEFAULT_START} to ${DEFAULT_END}).`,
          booked: 'Visit length times the number of people assigned. A visit with no time set counts as 4 hours.',
          unassigned: 'Visits with nobody assigned. Not counted as booked hours.',
          weekends: 'Saturday and Sunday are not listed.',
        },
      });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
}

module.exports = { mount, dailyCapacity, businessDays };

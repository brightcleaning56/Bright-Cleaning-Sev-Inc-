// Owner-only crew facts for the last N business days: visits assigned and completed, on-time clock-ins,
// and quality complaints on visits the person was assigned to. These are counts and rates only. There is no
// score and no AI judgment. Every definition is returned with the numbers so the owner can check them.
const bizdate = require('./bizdate');

const TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const GRACE_MIN = 15;
const fmtParts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

// Business-local date and minute-of-day for a stored UTC timestamp.
function localParts(iso) {
  const p = {};
  for (const x of fmtParts.formatToParts(new Date(iso))) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const startMinutes = t => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

function mount(app, ctx) {
  const { db, auth } = ctx;

  app.get('/api/admin/crew-metrics', auth, (req, res) => {
    try {
      const days = Math.min(Math.max(Number(req.query.days) || 90, 7), 365);
      const to = bizdate.today();
      const fromDate = new Date(to + 'T00:00:00Z');
      fromDate.setUTCDate(fromDate.getUTCDate() - days);
      const from = fromDate.toISOString().slice(0, 10);

      const employees = db.prepare('SELECT id, name, role FROM employees WHERE active=1 ORDER BY name').all();
      const assignedQ = db.prepare(`SELECT COUNT(DISTINCT v.id) n FROM visit_crew vc JOIN visits v ON v.id=vc.visit_id
        WHERE vc.employee_id=? AND v.date BETWEEN ? AND ? AND v.status NOT IN ('Cancelled','Skipped')`);
      const doneQ = db.prepare(`SELECT COUNT(DISTINCT v.id) n FROM visit_crew vc JOIN visits v ON v.id=vc.visit_id
        WHERE vc.employee_id=? AND v.date BETWEEN ? AND ? AND v.status='Done'`);
      const clockQ = db.prepare(`SELECT te.clock_in, v.date, v.start_time FROM time_entries te JOIN visits v ON v.id=te.visit_id
        WHERE te.employee_id=? AND v.date BETWEEN ? AND ? AND te.clock_in IS NOT NULL AND v.start_time IS NOT NULL`);
      const complaintQ = db.prepare(`SELECT COUNT(DISTINCT qc.id) n FROM quality_complaints qc JOIN visit_crew vc ON vc.visit_id=qc.visit_id
        JOIN visits v ON v.id=qc.visit_id WHERE vc.employee_id=? AND v.date BETWEEN ? AND ?`);

      const crew = employees.map(e => {
        const assigned = assignedQ.get(e.id, from, to).n;
        const done = doneQ.get(e.id, from, to).n;
        let measured = 0, onTime = 0;
        for (const r of clockQ.all(e.id, from, to)) {
          const start = startMinutes(r.start_time);
          const local = localParts(r.clock_in);
          // Only a clock-in on the visit's own business day can be judged against its start time.
          if (start == null || local.date !== r.date) continue;
          measured++;
          if (local.min <= start + GRACE_MIN) onTime++;
        }
        const complaints = complaintQ.get(e.id, from, to).n;
        return {
          employee_id: e.id, name: e.name, role: e.role,
          visits_assigned: assigned, visits_done: done, completion_rate: pct(done, assigned),
          clock_ins_measured: measured, on_time_clock_ins: onTime, on_time_rate: pct(onTime, measured),
          quality_complaints_on_visits: complaints, complaints_per_done_visit: done > 0 ? Math.round((complaints / done) * 100) / 100 : null,
        };
      });

      res.json({
        window: { from, to, days },
        definitions: {
          visits_assigned: 'Visits in the window where the person is on the crew, not cancelled or skipped.',
          visits_done: 'Of those, visits with status Done.',
          on_time_clock_ins: `Clock-ins on the visit's own business day, at or before the visit start time plus ${GRACE_MIN} minutes.`,
          quality_complaints_on_visits: 'Quality complaints linked to a visit the person was assigned to. Crew-level, so a complaint counts for every assigned person.',
          business_timezone: TZ,
        },
        note: 'Facts for owner review only. Not a performance score, and not for use in automated decisions.',
        crew,
      });
    } catch (e) {
      console.error('crew-metrics:', e.message);
      res.status(500).json({ error: 'Crew metrics request failed.' });
    }
  });
}

module.exports = mount;
module.exports.localParts = localParts;
module.exports.startMinutes = startMinutes;

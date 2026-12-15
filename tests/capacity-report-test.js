// Checks the read-only capacity report: available and booked hours per business day, time off, cancelled and unassigned
// visits, the 4-hour fallback for visits with no time, overbooking, bad dates, and the owner-or-manager rule on the route.
// Run: node tests/capacity-report-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const C = require('../capacity-report');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, work_days TEXT, day_start TEXT, day_end TEXT, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE employee_timeoff(id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL);
  CREATE TABLE visits(id INTEGER PRIMARY KEY, date TEXT NOT NULL, start_time TEXT, end_time TEXT, status TEXT NOT NULL DEFAULT 'Scheduled');
  CREATE TABLE visit_crew(visit_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, PRIMARY KEY(visit_id, employee_id));
  INSERT INTO employees(id,name,work_days,day_start,day_end,active) VALUES
    (1,'Ana','1,2,3,4,5','07:00','17:00',1),
    (2,'Ben (inactive)','1,2,3,4,5','07:00','17:00',0),
    (3,'Cy (short day)','1,2,3,4,5','08:00','12:00',1),
    (4,'Di (on leave Tuesday)','1,2,3,4,5','07:00','17:00',1);
  INSERT INTO employee_timeoff(employee_id,start_date,end_date) VALUES (1,'2026-12-15','2026-12-15');
`);
// Monday 2026-12-14:
db.exec(`
  INSERT INTO visits(id,date,start_time,end_time,status) VALUES
    (10,'2026-12-14','07:00','11:00','Scheduled'),
    (11,'2026-12-14','08:00','10:00','Scheduled'),
    (12,'2026-12-14','07:00','11:00','Cancelled'),
    (13,'2026-12-14',NULL,NULL,'Scheduled'),
    (20,'2026-12-15','07:00','17:00','Scheduled');
  INSERT INTO visit_crew(visit_id,employee_id) VALUES (10,1),(10,3),(12,1),(12,3),(13,4),(20,1),(20,4);
`);
// Visit 11 has no crew (unassigned). Visit 10 has two people for 4 hours each = 8 booked hours. Visit 13 has no time, so 4 hours.

const days = C.dailyCapacity(db, '2026-12-14', '2026-12-19');
assert.deepStrictEqual(days.map(d => d.date), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'], 'weekdays only (Sat 19 is not listed)');

const mon = days[0];
assert.strictEqual(mon.headcount, 3, 'Ana, Cy and Di work Monday; inactive Ben does not');
assert.strictEqual(mon.available_hours, 24, 'Ana 10 + Di 10 + Cy 4 hours');
assert.strictEqual(mon.booked_hours, 12, 'visit 10: 4h x 2 people = 8; visit 13 with no time: 4h x 1 = 4; cancelled and unassigned not counted');
assert.strictEqual(mon.visits, 3, 'the cancelled visit is not counted');
assert.strictEqual(mon.visits_unassigned, 1, 'visit 11 has nobody assigned');
assert.strictEqual(mon.overbooked, false);
assert.strictEqual(mon.utilization_pct, 50);
console.log('PASS  Monday: capacity, booked hours, cancelled and unassigned visits');

const tue = days[1];
assert.strictEqual(tue.headcount, 2, 'Ana is on leave Tuesday, so Di and Cy count');
assert.strictEqual(tue.available_hours, 14, 'Di 10 hours + Cy 4 hours');
assert.strictEqual(tue.booked_hours, 20, 'visit 20: 10h x 2 people');
assert.strictEqual(tue.overbooked, true, 'more booked than available');
console.log('PASS  Tuesday: time off removes a person; overbooked flagged');

// Bad input is refused.
assert.throws(() => C.dailyCapacity(db, 'Dec 14', '2026-12-15'), /YYYY-MM-DD/);
assert.throws(() => C.dailyCapacity(db, '2026-12-15', '2026-12-14'), /before/);
console.log('PASS  bad dates refused');

// The route: owner and manager see it; staff are refused.
const routes = {};
C.mount({ get: (path, mw, h) => { routes[path] = h; } }, { db, auth: (q, s, n) => n(), roleOf: email => (email === 'owner@x' ? 'owner' : email === 'mgr@x' ? 'manager' : 'staff') });
const handler = routes['/api/admin/capacity'];
assert.ok(handler, 'route registered');
function call(email) {
  let code = 200, out = null;
  handler({ user: { email }, query: { from: '2026-12-14', to: '2026-12-15' } }, { status(c) { code = c; return this; }, json(b) { out = b; return this; } });
  return { code, body: out };
}
assert.strictEqual(call('staff@x').code, 403, 'staff are refused');
assert.strictEqual(call('owner@x').code, 200);
assert.strictEqual(call('mgr@x').code, 200);
assert.strictEqual(call('owner@x').body.days.length, 2);
console.log('PASS  route: owner and manager only');
console.log('capacity-report: all checks passed');

// The Reports screen shows the next four weeks of capacity under the insights panel.
const adminSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(adminSrc.includes('Crew capacity, next 4 weeks') && adminSrc.includes("'/api/admin/capacity?from='"), 'the Reports screen loads and shows crew capacity');
console.log('PASS  Reports screen shows crew capacity');

// Owner crew facts: visit counts, on-time clock-ins, complaints on assigned visits, window and active filters.
// Runs in-process on a temporary database with the business timezone set to UTC so the clock-in maths is exact.
// Run: node tests/crew-metrics-test.js
process.env.BUSINESS_TZ = 'UTC';
const Database = require('better-sqlite3');
const bizdate = require('../bizdate');
const mount = require('../crew-metrics');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    (ev) => { results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); },
    (e) => { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

const DAY = 864e5;
const dayStr = (n) => new Date(Date.parse(bizdate.today() + 'T00:00:00Z') - n * DAY).toISOString().slice(0, 10);

function setup() {
  const routes = {};
  const app = { get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; }, post() {}, patch() {}, put() {}, delete() {}, use() {}, locals: {} };
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, role TEXT, active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE visits(id INTEGER PRIMARY KEY, title TEXT, date TEXT NOT NULL, start_time TEXT, status TEXT NOT NULL DEFAULT 'Scheduled');
    CREATE TABLE visit_crew(visit_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, PRIMARY KEY(visit_id, employee_id));
    CREATE TABLE time_entries(id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL, visit_id INTEGER, clock_in TEXT NOT NULL);
    CREATE TABLE quality_complaints(id INTEGER PRIMARY KEY AUTOINCREMENT, visit_id INTEGER);`);
  mount(app, { db, auth: (q, s, n) => n() });
  const get = (query = {}) => {
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
    routes['GET /api/admin/crew-metrics']({ query }, res);
    return res;
  };
  return { db, get };
}

(async () => {
  await check('counts assigned, done and excludes cancelled and out-of-window visits', async () => {
    const { db, get } = setup();
    db.prepare("INSERT INTO employees(id,name,role) VALUES(1,'Ana','Cleaner')").run();
    const d = dayStr(2);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(10,'A',?,'07:00','Done')").run(d);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(11,'B',?,'07:00','Scheduled')").run(d);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(12,'C',?,'07:00','Cancelled')").run(d);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(13,'Old',?,'07:00','Done')").run(dayStr(120));
    for (const v of [10, 11, 12, 13]) db.prepare('INSERT INTO visit_crew(visit_id,employee_id) VALUES(?,1)').run(v);
    const r = get({ days: 90 });
    const ana = r.body.crew.find(c => c.name === 'Ana');
    assert(ana.visits_assigned === 2, 'assigned should be 2 (cancelled and old excluded), got ' + ana.visits_assigned);
    assert(ana.visits_done === 1 && ana.completion_rate === 50, 'done/rate wrong: ' + ana.visits_done + ' ' + ana.completion_rate);
    return 'assigned 2, done 1, rate 50%';
  });

  await check('on-time uses start plus 15 minute grace; off-day clock-ins are not judged', async () => {
    const { db, get } = setup();
    db.prepare("INSERT INTO employees(id,name,role) VALUES(1,'Ben','Cleaner')").run();
    const d = dayStr(3);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(20,'X',?,'07:00','Done')").run(d);
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(21,'Y',?,'07:00','Done')").run(dayStr(4));
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(22,'Z',?,'07:00','Done')").run(dayStr(5));
    for (const v of [20, 21, 22]) db.prepare('INSERT INTO visit_crew(visit_id,employee_id) VALUES(?,1)').run(v);
    db.prepare("INSERT INTO time_entries(employee_id,visit_id,clock_in) VALUES(1,20,?)").run(`${d}T07:10:00Z`); // on time
    db.prepare("INSERT INTO time_entries(employee_id,visit_id,clock_in) VALUES(1,21,?)").run(`${dayStr(4)}T07:40:00Z`); // late
    db.prepare("INSERT INTO time_entries(employee_id,visit_id,clock_in) VALUES(1,22,?)").run(`${dayStr(4)}T06:50:00Z`); // wrong day, not judged
    const ben = get({ days: 90 }).body.crew.find(c => c.name === 'Ben');
    assert(ben.clock_ins_measured === 2, 'measured should be 2, got ' + ben.clock_ins_measured);
    assert(ben.on_time_clock_ins === 1 && ben.on_time_rate === 50, 'on time wrong: ' + ben.on_time_clock_ins);
    return 'measured 2, on time 1 (50%)';
  });

  await check('complaints count on assigned visits; inactive staff are left out', async () => {
    const { db, get } = setup();
    db.prepare("INSERT INTO employees(id,name,role) VALUES(1,'Cy','Cleaner')").run();
    db.prepare("INSERT INTO employees(id,name,role,active) VALUES(2,'Gone','Cleaner',0)").run();
    db.prepare("INSERT INTO visits(id,title,date,start_time,status) VALUES(30,'Q',?,'08:00','Done')").run(dayStr(6));
    db.prepare('INSERT INTO visit_crew(visit_id,employee_id) VALUES(30,1)').run();
    db.prepare('INSERT INTO quality_complaints(visit_id) VALUES(30)').run();
    const body = get({}).body;
    const cy = body.crew.find(c => c.name === 'Cy');
    assert(cy.quality_complaints_on_visits === 1 && cy.complaints_per_done_visit === 1, 'complaint count wrong');
    assert(!body.crew.some(c => c.name === 'Gone'), 'inactive employee must not appear');
    assert(body.window.days === 90 && body.definitions.business_timezone === 'UTC', 'window or timezone missing');
    return 'complaints 1 on 1 done visit';
  });

  await check('days parameter is clamped to 7..365', async () => {
    const { get } = setup();
    assert(get({ days: 2 }).body.window.days === 7, 'min clamp');
    assert(get({ days: 9999 }).body.window.days === 365, 'max clamp');
  });

  void mount; void bizdate;
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

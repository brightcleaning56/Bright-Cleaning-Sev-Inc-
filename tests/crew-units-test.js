// Checks the crew unit workstation (crew-units.js): each unit keeps its own photos, checklist and status, and the
// server enforces the order: before photos, then the checklist, then after photos, then the office.
// The office can approve a unit (it stays in history) or return it to the correction queue.
// Run: node tests/crew-units-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const express = require('express');

const db = new Database(':memory:');
db.exec(`CREATE TABLE customer_issues(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, project_id INTEGER, type TEXT, category TEXT, title TEXT, description TEXT, priority TEXT, status TEXT, source TEXT, reported_by TEXT, customer_comms TEXT, created_by TEXT, created_at TEXT, updated_at TEXT);`);
db.exec(`CREATE TABLE visits(id INTEGER PRIMARY KEY, title TEXT, date TEXT, status TEXT, checklist TEXT DEFAULT '[]', project_id INTEGER, customer_id INTEGER, type TEXT);
  CREATE TABLE visit_crew(visit_id INTEGER, employee_id INTEGER, PRIMARY KEY(visit_id, employee_id));
  CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT UNIQUE, project_id INTEGER, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT, amount REAL, paid_amount REAL DEFAULT 0, due_date TEXT, status TEXT, created_at TEXT, line_items TEXT, recipients TEXT);
  INSERT INTO employees(id,name) VALUES(7,'Sam Crew');
  CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, customer_id INTEGER, title TEXT, kind TEXT, file_name TEXT, file_url TEXT, size INTEGER, uploaded_by TEXT, created_at TEXT, visit_id INTEGER);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO visits(id,title,date,status,checklist) VALUES(1,'Goldfinch Lofts final clean','2026-11-28','Scheduled','[{"text":"Kitchen counters and sink","done":false},{"text":"Floors vacuumed and mopped","done":false}]');
  INSERT INTO visits(id,title,date,status) VALUES(2,'Closed job','2026-11-20','Done');
  INSERT INTO visit_crew(visit_id,employee_id) VALUES(1,7),(2,7);`);

const mod = require('../crew-units');
const logs = [];
const app = express();
app.use(express.json());
// Stand-ins for sched.js: the crew member is employee 7 when the request says so; the office user is always allowed.
const crewAuth = (req, res) => { const id = req.headers['x-crew']; if (id !== '7' && id !== '8') { res.status(401).json({ error: 'Sign in' }); return null; } return id === '8' ? { id: 8, name: 'Other Crew' } : { id: 7, name: 'Sam Crew' }; };
const assigned = (e, vid) => db.prepare('SELECT v.* FROM visit_crew c JOIN visits v ON v.id=c.visit_id WHERE c.employee_id=? AND v.id=?').get(e.id, Number(vid));
const auth = (req, res, next) => { req.user = { email: 'owner@t.test' }; next(); };
const logAction = (req, action, entity, id, details) => logs.push({ action, details });
const J = (s, d) => { try { return JSON.parse(s || '') || d; } catch { return d; } };
const clean = (v, n) => (v == null ? '' : String(v)).trim().slice(0, n);
const C = mod(app, { db, auth, logAction, who: req => req.user.email, now: () => new Date().toISOString(), J, clean, crewAuth, assigned, roleOf: req => (req.user.role || 'owner'), notifyOffice: () => {} });

// Stores a photo the same way the photo route does (documents row with unit columns).
function storePhoto(u, area, stage) {
  const meta = C.recordUnitPhoto(u, area, stage, 'Sam Crew');
  db.prepare("INSERT INTO documents(project_id,customer_id,title,kind,file_name,file_url,size,uploaded_by,created_at,visit_id,unit_id,unit_area,unit_stage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(null, null, meta.title, 'Photos', 'p.jpg', '/api/files/p.jpg', 5, 'crew: Sam Crew', new Date().toISOString(), u.visit_id || 1, meta.unit_id, meta.unit_area, meta.unit_stage);
}
const unitRow = id => db.prepare('SELECT * FROM visit_units WHERE id=?').get(id);

let server;
const results = [];
async function call(method, path, body) {
  const r = await fetch('http://127.0.0.1:' + server.address().port + path, { method, headers: { 'Content-Type': 'application/json', 'x-crew': '7' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, data: j };
}
async function check(name, fn) {
  try { const note = await fn(); results.push(['ok', name, note || '']); }
  catch (e) { results.push(['FAIL', name, e.message]); }
}

(async () => {
  server = app.listen(0);
  const base = '/api/crew/me/jobs/1/units';
  let uid;

  await check('Add a unit', async () => {
    const r = await call('POST', base, { unit_number: '102', building: 'Building A', floor: '1', phase: 'Phase 1', unit_type: '2 Bed / 2 Bath' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    uid = r.data.unit.id;
    assert.strictEqual(r.data.unit.status, 'In progress');
    assert.strictEqual(r.data.unit.checklist.length, 2, 'checklist is copied from the job');
    assert.strictEqual(r.data.unit.checklist[0].done, false);
    const again = await call('POST', base, { unit_number: '102', building: 'Building A', floor: '1', phase: 'Phase 2' });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.data.unit.id, uid, 'same unit is updated, not duplicated');
    assert.strictEqual(again.data.unit.phase, 'Phase 2');
    return 'unit 102 added, checklist copied (2 items), repeat updates the same unit';
  });

  await check('Unit number required', async () => {
    const r = await call('POST', base, { unit_number: '  ' });
    assert.strictEqual(r.status, 400);
  });

  await check('Closed job takes no new units', async () => {
    const r = await call('POST', '/api/crew/me/jobs/2/units', { unit_number: '1' });
    assert.strictEqual(r.status, 409);
  });

  await check('Checklist locked until required before photos are on file', async () => {
    const r = await call('POST', base + '/' + uid + '/checklist', { index: 0, done: true });
    assert.strictEqual(r.status, 409);
    assert.match(r.data.error, /before photos first: Living room, Kitchen, Bathrooms, Bedrooms/);
    return 'refused with the list of missing areas';
  });

  await check('Photo must name the unit, area and stage', async () => {
    const u = unitRow(uid);
    assert.match(C.checkUnitPhoto({ id: 1 }, { area: 'Kitchen', stage: 'Before' }).error, /Choose the unit/);
    assert.match(C.checkUnitPhoto({ id: 1 }, { unit_id: uid, area: 'Garage', stage: 'Before' }).error, /area/);
    assert.match(C.checkUnitPhoto({ id: 1 }, { unit_id: uid, area: 'Kitchen', stage: 'Later' }).error, /Before, During or After/);
    assert.match(C.checkUnitPhoto({ id: 1 }, { unit_id: 999, area: 'Kitchen', stage: 'Before' }).error, /not on this job/);
    const ok = C.checkUnitPhoto({ id: 1 }, { unit_id: uid, area: 'Kitchen', stage: 'Before' });
    assert.ok(ok.unit && ok.unit.id === uid);
  });

  await check('Photo titles and unit columns', async () => {
    storePhoto({ ...unitRow(uid), visit_id: 1 }, 'Kitchen', 'Before');
    const row = db.prepare('SELECT title, unit_id, unit_area, unit_stage FROM documents WHERE unit_id=?').get(uid);
    assert.strictEqual(row.title, 'Before – Unit 102 · Kitchen');
    assert.strictEqual(row.unit_area, 'Kitchen');
    assert.strictEqual(row.unit_stage, 'Before');
  });

  await check('Optional areas are not required', async () => {
    const before = ['Living room', 'Bathrooms', 'Bedrooms'];
    for (const a of before) storePhoto({ ...unitRow(uid), visit_id: 1 }, a, 'Before');
    storePhoto({ ...unitRow(uid), visit_id: 1 }, 'Floors', 'Before');
    // Required before photos are all in now, so the checklist opens
    const c = await call('POST', base + '/' + uid + '/checklist', { index: 0, done: true });
    assert.strictEqual(c.status, 200, JSON.stringify(c.data));
    assert.strictEqual(c.data.unit.checklist[0].done, true);
    assert.strictEqual(c.data.unit.progress.before_missing.length, 0);
    return 'floors photo optional; checklist opens once the four required before areas are on file';
  });

  await check('Send to office refused while items or after photos are missing', async () => {
    const r = await call('POST', base + '/' + uid + '/submit', {});
    assert.strictEqual(r.status, 409);
    assert.match(r.data.error, /checklist item/);
    const c = await call('POST', base + '/' + uid + '/checklist', { index: 1, done: true });
    assert.strictEqual(c.status, 200);
    const s = await call('POST', base + '/' + uid + '/submit', {});
    assert.strictEqual(s.status, 409);
    assert.match(s.data.error, /after photos first: Living room, Kitchen, Bathrooms, Bedrooms/);
    return 'refused, listing the four after areas';
  });

  await check('Visit cannot be sent while a unit is open', async () => {
    const msg = C.visitUnitsBlock(1, 'submit');
    assert.match(msg, /1 unit\(s\) are not ready to send: 102/);
  });

  await check('Unit sent once after photos are in; then locked', async () => {
    for (const a of ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms']) storePhoto({ ...unitRow(uid), visit_id: 1 }, a, 'After');
    const s = await call('POST', base + '/' + uid + '/submit', {});
    assert.strictEqual(s.status, 200, JSON.stringify(s.data));
    assert.strictEqual(s.data.unit.status, 'Submitted');
    const lock = await call('POST', base + '/' + uid + '/checklist', { index: 0, done: false });
    assert.strictEqual(lock.status, 409);
    const again = await call('POST', base + '/' + uid + '/submit', {});
    assert.strictEqual(again.status, 409);
    assert.match(C.checkUnitPhoto({ id: 1 }, { unit_id: uid, area: 'Kitchen', stage: 'During' }).error, /with the office/);
    return 'status Submitted; checklist, submit and photos refused until returned';
  });

  await check('Office returns a unit with a reason', async () => {
    const noNote = await call('POST', '/api/admin/visits/1/units/' + uid + '/review', { decision: 'return' });
    assert.strictEqual(noNote.status, 400);
    const r = await call('POST', '/api/admin/visits/1/units/' + uid + '/review', { decision: 'return', note: 'Kitchen grease on the hood' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.unit.status, 'Correction');
    assert.strictEqual(r.data.unit.review_note, 'Kitchen grease on the hood');
  });

  await check('Returned unit reopens for the crew, then can be sent again', async () => {
    storePhoto({ ...unitRow(uid), visit_id: 1 }, 'Kitchen', 'During');
    assert.strictEqual(unitRow(uid).status, 'In progress', 'photo on a returned unit reopens it');
    const s = await call('POST', base + '/' + uid + '/submit', {});
    assert.strictEqual(s.status, 200, JSON.stringify(s.data));
  });

  await check('Office approves: unit leaves the active list, job readiness follows', async () => {
    // The owner's project progress follows the approved units (this project has no task list).
    db.exec("CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY, name TEXT, progress REAL, updated_at TEXT); CREATE TABLE IF NOT EXISTS project_tasks(id INTEGER PRIMARY KEY, project_id INTEGER, approved INTEGER, weight REAL, status TEXT);");
    db.exec("INSERT OR IGNORE INTO projects(id,name,progress) VALUES(1,'Tower',0)");
    db.prepare('UPDATE visits SET project_id=1 WHERE id=1').run();
    const early = await call('POST', '/api/admin/visits/1/units/' + uid + '/review', { decision: 'approve' });
    assert.strictEqual(early.status, 200);
    assert.strictEqual(early.data.unit.status, 'Done');
    const prog = db.prepare("SELECT COUNT(*) n, SUM(CASE WHEN vu.status='Done' THEN 1 ELSE 0 END) d FROM visit_units vu JOIN visits x ON x.id=vu.visit_id WHERE x.project_id=1 AND x.status<>'Cancelled'").get();
    assert.strictEqual(db.prepare('SELECT progress FROM projects WHERE id=1').get().progress, Math.round(prog.d / prog.n * 100), 'project progress = approved units / all units on its jobs');
    const bad = await call('POST', '/api/admin/visits/1/units/' + uid + '/review', { decision: 'approve' });
    assert.strictEqual(bad.status, 409, 'an approved unit cannot be approved again');
    assert.strictEqual(C.visitUnitsBlock(1, 'complete'), null);
    const approved = await call('POST', base + '/' + uid + '/checklist', { index: 0, done: false });
    assert.strictEqual(approved.status, 409);
  });

  let cuid;
  await check('Commercial location: area and room', async () => {
    const r = await call('POST', base, { unit_number: 'R2', building: 'Tower', floor: '3', area: 'Lobby', room: 'Restroom 2' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    cuid = r.data.unit.id;
    assert.strictEqual(r.data.unit.area, 'Lobby');
    assert.strictEqual(r.data.unit.room, 'Restroom 2');
    return 'area and room saved on the unit';
  });

  await check('Unit notes and issues are kept, with history', async () => {
    const n = await call('POST', base + '/' + cuid + '/notes', { body: 'Grout stain by the sink' });
    assert.strictEqual(n.status, 201);
    assert.strictEqual(n.data.unit.notes, 'Grout stain by the sink');
    const i = await call('POST', base + '/' + cuid + '/issues', { title: 'Cracked tile', category: 'Damage / incident', priority: 'High', description: 'Near the door' });
    assert.strictEqual(i.status, 201, JSON.stringify(i.data));
    const issue = db.prepare('SELECT title, category, priority, type FROM customer_issues WHERE id=?').get(i.data.issue_id);
    assert.ok(issue && /Restroom|Cracked tile/.test(issue.title) && issue.category === 'Damage / incident' && issue.priority === 'High', JSON.stringify(issue));
    const actions = i.data.unit.history.map(h => h.action);
    assert.ok(actions.includes('issue') && actions.includes('note') && actions.includes('added unit'), actions.join(', '));
    return 'note saved on the unit; issue sent to the office list; history lists each change';
  });

  await check('Job counts and the office status filter', async () => {
    const counts = await call('GET', '/api/admin/visits/1/units', undefined);
    assert.strictEqual(counts.data.counts.total, 2);
    assert.strictEqual(counts.data.counts.approved, 1);
    assert.strictEqual(counts.data.counts.not_started, 1);
    assert.strictEqual(counts.data.counts.percent, 50);
    assert.strictEqual(counts.data.counts.work_percent, 50, 'work progress: the approved unit counts fully, the unit not started counts nothing');
    const notStarted = await call('GET', '/api/admin/units?status=Not%20started', undefined);
    assert.ok(notStarted.data.units.length === 1 && notStarted.data.units.every(u => u.display_status === 'Not started'));
    return `job counts ${JSON.stringify(counts.data.counts)}; filter shows the unit not started`;
  });

  await check('Office view lists units with counts', async () => {
    const r = await call('GET', '/api/admin/units', undefined);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.units.length, 2);
    assert.strictEqual(r.data.counts.Approved, 1);
    assert.strictEqual(r.data.units.find(u => u.unit_number === '102').building, 'Building A');
    return `counts ${JSON.stringify(r.data.counts)}`;
  });

  // ---- Project unit register ----
  await check('Project list: bulk import, skips and errors', async () => {
    db.prepare('UPDATE visits SET project_id=1 WHERE id=1').run();
    const r = await call('POST', '/api/admin/pm/projects/1/units/bulk', { text: 'Tower | 3 | 301 | Office | Lobby | Restroom 2 | 240 sq ft\nTower | 3 | 301 | Office | Lobby | Restroom 2\n | | | Apartment\nTower | 3 | 302 | Apartment | | | 1 Bed' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.added, 2, JSON.stringify(r.data));
    assert.strictEqual(r.data.skipped.length, 1, 'duplicate line skipped');
    assert.strictEqual(r.data.errors.length, 1, 'line without a unit number is an error');
    const list = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    assert.ok(list.data.units.some(u => u.unit_type === 'Office' && u.unit_number === '301' && u.room === 'Restroom 2'), 'office unit saved with its room');
    return 'two units added, duplicate skipped, unnamed line reported';
  });

  let puid;
  await check('Crew starts a unit from the project list', async () => {
    const list = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    const office = list.data.units.find(u => u.unit_number === '301');
    const r = await call('POST', base, { project_unit_id: office.id });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    assert.strictEqual(r.data.unit.project_unit_id, office.id);
    assert.strictEqual(r.data.unit.unit_type, 'Office');
    assert.strictEqual(r.data.unit.building, 'Tower');
    puid = r.data.unit.id;
    return 'unit 301 (Office, Tower, floor 3) started from the list';
  });

  await check('A unit number cannot repeat on the same building and floor, whatever its type', async () => {
    const r = await call('POST', '/api/admin/pm/projects/1/units/bulk', { text: 'Tower | 3 | 301 | Apartment | | | 1 Bed' });
    assert.strictEqual(r.data.added, 0, 'unit 301 already exists on Tower floor 3 as an Office unit: ' + JSON.stringify(r.data));
    const one = await call('POST', '/api/admin/pm/projects/1/units', { building: 'Tower', floor: '3', unit_number: '301', unit_type: 'Apartment' });
    assert.strictEqual(one.status, 409, 'a repeated number should be refused, got ' + one.status);
    const list = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    assert.strictEqual(list.data.units.filter(u => u.unit_number === '301' && u.building === 'Tower' && u.floor === '3').length, 1, 'only one unit 301 on Tower floor 3');
    return 'repeated number refused by the list import and by add';
  });
  await check('A unit with no work can be removed; one with a photo cannot', async () => {
    const empty = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '960' });
    assert.strictEqual(empty.status, 201, 'unit should be added: ' + empty.status);
    const gone = await call('DELETE', `/api/crew/me/jobs/1/units/${empty.data.unit.id}`);
    assert.strictEqual(gone.status, 200, 'an empty unit should be removed, got ' + gone.status + ' ' + JSON.stringify(gone.data));
    assert.strictEqual(unitRow(empty.data.unit.id), undefined, 'the unit is gone');
    const busy = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '961' });
    storePhoto(unitRow(busy.data.unit.id), 'Kitchen', 'Before');
    const refused = await call('DELETE', `/api/crew/me/jobs/1/units/${busy.data.unit.id}`);
    assert.strictEqual(refused.status, 409, 'a unit with a photo cannot be removed, got ' + refused.status);
    return 'empty unit removed; unit with a photo refused';
  });
  await check('Take a sent unit back to fix it; remove a duplicate photo while it is being worked', async () => {
    const add = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '950' });
    assert.strictEqual(add.status, 201, 'unit should be added: ' + add.status);
    const uid = add.data.unit.id;
    storePhoto(unitRow(uid), 'Living room', 'Before');
    storePhoto(unitRow(uid), 'Living room', 'Before');
    const docs = db.prepare("SELECT id FROM documents WHERE unit_id=? ORDER BY id").all(uid);
    const del1 = await call('DELETE', `/api/crew/me/jobs/1/units/${uid}/photos/${docs[1].id}`);
    assert.strictEqual(del1.status, 200, 'duplicate should be removed while in progress, got ' + del1.status);
    assert.strictEqual(unitRow(uid).status, 'In progress');
    db.prepare("UPDATE visit_units SET status='Submitted' WHERE id=?").run(uid);
    const blocked = await call('DELETE', `/api/crew/me/jobs/1/units/${uid}/photos/${docs[0].id}`);
    assert.strictEqual(blocked.status, 409, 'photos cannot be removed while with the office');
    const back = await call('POST', `/api/crew/me/jobs/1/units/${uid}/withdraw`, {});
    assert.strictEqual(back.status, 200, 'taking back should work, got ' + back.status);
    assert.strictEqual(unitRow(uid).status, 'In progress', 'the unit is in progress again');
    const del2 = await call('DELETE', `/api/crew/me/jobs/1/units/${uid}/photos/${docs[0].id}`);
    assert.strictEqual(del2.status, 200, 'the other photo can be removed after taking back');
    const again = await call('POST', `/api/crew/me/jobs/1/units/${uid}/withdraw`, {});
    assert.strictEqual(again.status, 409, 'nothing to take back once it is in progress');
    return 'duplicate removed; blocked with office; taken back; removed after';
  });
  await check('A register unit with work on a job cannot be removed; an unused one can', async () => {
    const list = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    const used = list.data.units.find(u => u.unit_number === '301');
    const unused = list.data.units.find(u => u.unit_number === '302');
    const no = await call('PATCH', '/api/admin/pm/project-units/' + used.id, { active: false });
    assert.strictEqual(no.status, 409);
    const yes = await call('PATCH', '/api/admin/pm/project-units/' + unused.id, { active: false });
    assert.strictEqual(yes.status, 200);
    const after = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    assert.ok(!after.data.units.find(u => u.id === unused.id && u.active), 'removed unit is not active');
    return 'unit 301 kept; unit 302 removed from the list';
  });

  await check('The office removes a unit from a job, with its photos', async () => {
    const add = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '777' });
    assert.strictEqual(add.status, 201, 'unit should be added: ' + add.status);
    const uid = add.data.unit.id;
    storePhoto(unitRow(uid), 'Living room', 'Before');
    db.prepare("UPDATE visit_units SET status='Submitted' WHERE id=?").run(uid);
    const gone = await call('DELETE', '/api/admin/visits/1/units/' + uid);
    assert.strictEqual(gone.status, 200, 'office removal should work: ' + gone.status);
    assert.strictEqual(gone.data.photos_removed, 1, 'its photo goes with it');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM visit_units WHERE id=?').get(uid).n, 0, 'unit row removed');
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM documents WHERE unit_id=?").get(uid).n, 0, 'photo rows removed');
    return 'unit and its photo removed';
  });

  await check('The office gives project units to a crew member on a job; the crew see them; a second try updates, not copies', async () => {
    const made = await call('POST', '/api/admin/pm/projects/1/units', { unit_number: '910', unit_type: 'Apartment', building: 'Building C' });
    assert.strictEqual(made.status, 201, 'unit should be added to the register: ' + made.status);
    const pid = made.data.unit.id;
    const list = await call('GET', '/api/admin/pm/projects/1/units', undefined);
    const job = list.data.jobs.find(j => j.id === 1);
    assert.ok(job, 'job 1 is listed for assigning units');
    assert.deepStrictEqual(job.crew, [{ id: 7, name: 'Sam Crew' }], 'the crew on the job are listed with their ids');
    assert.deepStrictEqual(list.data.crew, [{ id: 7, name: 'Sam Crew' }], 'the project has this crew member');
    const first = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_id: 7, unit_ids: [pid] });
    assert.strictEqual(first.status, 200, 'assign should work: ' + first.status);
    assert.deepStrictEqual(first.data.added, ['910'], 'unit 910 was put on the job');
    const row = db.prepare('SELECT * FROM visit_units WHERE visit_id=1 AND project_unit_id=?').get(pid);
    assert.ok(row, 'the job has the unit');
    assert.strictEqual(row.status, 'In progress', 'it starts as in progress');
    assert.ok(db.prepare('SELECT 1 FROM visit_unit_crew WHERE visit_unit_id=? AND employee_id=7').get(row.id), 'it is given to the crew member');
    assert.strictEqual(row.location_key, db.prepare('SELECT location_key FROM project_units WHERE id=?').get(pid).location_key, 'same unit key as the register');
    assert.ok(J(row.checklist, []).length === 2, 'the job checklist is copied in');
    const onJob = await call('GET', '/api/admin/visits/1/units', undefined);
    assert.ok(onJob.data.units.find(u => u.project_unit_id === pid && u.display_status === 'Not started'), 'the job lists unit 910 as not started, which is what the crew see');
    const again = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_id: 7, unit_ids: [pid] });
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual(again.data.added, [], 'not copied twice');
    assert.deepStrictEqual(again.data.updated, ['910'], 'the existing unit is given to the crew member again');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM visit_units WHERE visit_id=1 AND project_unit_id=?').get(pid).n, 1, 'one row only');
    const none = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_id: 7, unit_ids: [] });
    assert.strictEqual(none.status, 400, 'nothing ticked is refused');
    const noCrew = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, unit_ids: [pid] });
    assert.strictEqual(noCrew.status, 400, 'a crew member must be chosen');
    db.prepare("INSERT INTO visits(id,title,date,status,project_id) VALUES(3,'Empty job','2026-12-20','Scheduled',1)").run();
    const notOn = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 3, employee_id: 7, unit_ids: [pid] });
    assert.strictEqual(notOn.status, 409, 'a crew member not on the job cannot be given its units');
    // Whole project on the job: every active unit of the project goes on job 1 for its crew, in one step.
    const activeUnits = db.prepare('SELECT COUNT(*) n FROM project_units WHERE project_id=1 AND active=1').get().n;
    const all = await call('POST', '/api/admin/visits/1/units/all', undefined);
    assert.strictEqual(all.status, 200, 'the whole project can go on the job: ' + all.status + ' ' + JSON.stringify(all.data));
    assert.strictEqual(all.data.added.length + all.data.updated.length + all.data.skipped.length, activeUnits, 'every active project unit is accounted for');
    const onJobNow = db.prepare('SELECT COUNT(*) n FROM visit_units WHERE visit_id=1').get().n;
    assert.ok(onJobNow >= activeUnits - all.data.skipped.length, 'the job holds the project units');
    const allAgain = await call('POST', '/api/admin/visits/1/units/all', undefined);
    assert.deepStrictEqual(allAgain.data.added, [], 'a second try adds nothing new');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM visit_units WHERE visit_id=1').get().n, onJobNow, 'no duplicates');
    const allNoCrew = await call('POST', '/api/admin/visits/3/units/all', undefined);
    assert.strictEqual(allNoCrew.status, 409, 'a job with no crew cannot take units yet');
    // A job with no crew can still take units (placed unassigned); they are not given to anyone yet.
    const placed = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 3, unit_ids: [pid], allow_unassigned: true });
    assert.strictEqual(placed.status, 200, 'units can be placed on a job with no crew: ' + placed.status + ' ' + JSON.stringify(placed.data));
    assert.deepStrictEqual(placed.data.added, ['910'], 'unit 910 is placed on job 3');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM visit_unit_crew vuc JOIN visit_units vu ON vu.id=vuc.visit_unit_id WHERE vu.visit_id=3').get().n, 0, 'no crew is given the unit yet');
    const noEmp = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 3, unit_ids: [pid] });
    assert.strictEqual(noEmp.status, 400, 'without allow_unassigned, a crew member is still required');
    return `whole project (${activeUnits} units) on job 1 in one step; again adds nothing; no-crew job refused`;
  });

  await check('A unit marked done by the crew shows as done to them and to the office, and is not approved until the office checks it', async () => {
    const row = db.prepare("SELECT vu.id FROM visit_units vu JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.visit_id=1 AND pu.unit_number='910'").get();
    db.prepare("UPDATE visit_units SET status='Submitted', submitted_at=? WHERE id=?").run(new Date().toISOString(), row.id);
    const seen = C.crewViewOf(1, 7, 1).units.find(u => u.id === row.id);
    assert.strictEqual(seen.display_status, 'Done, waiting for check', 'the crew sees it as done, waiting for the check');
    assert.strictEqual(seen.status, 'Submitted', 'it is not approved');
    const adminView = (await call('GET', '/api/admin/visits/1/units', undefined)).data.units.find(u => u.id === row.id);
    assert.strictEqual(adminView.status, 'Submitted', 'the office sees it waiting for the check');
    const approve = await call('POST', `/api/admin/visits/1/units/${row.id}/review`, { decision: 'approve' });
    assert.strictEqual(approve.status, 200, 'the office can approve it: ' + approve.status);
    assert.strictEqual(db.prepare('SELECT status FROM visit_units WHERE id=?').get(row.id).status, 'Done', 'approval makes it Done');
    // Put it back to in progress so the billing checks below still see an unapproved unit.
    db.prepare("UPDATE visit_units SET status='In progress', submitted_at=NULL, completed_at=NULL WHERE id=?").run(row.id);
    return 'crew sees Done, waiting for check; office sees it to check; approval makes it Done';
  });

  await check('A done job title can be corrected; an open job or an empty title is refused', async () => {
    const ok = await call('POST', '/api/admin/visits/2/correct-title', { title: 'Touch up & move-in clean' });
    assert.strictEqual(ok.status, 200, 'the done job is renamed: ' + JSON.stringify(ok.data));
    assert.strictEqual(db.prepare('SELECT title FROM visits WHERE id=2').get().title, 'Touch up & move-in clean', 'the new title is saved');
    const open = await call('POST', '/api/admin/visits/1/correct-title', { title: 'Nope' });
    assert.strictEqual(open.status, 409, 'an open job is not corrected this way');
    const blank = await call('POST', '/api/admin/visits/2/correct-title', { title: '   ' });
    assert.strictEqual(blank.status, 400, 'an empty title is refused');
  });
  await check('Finished units are billed on a draft invoice, once; the invoice is not sent', async () => {
    db.exec("INSERT OR IGNORE INTO projects(id,name) VALUES(1,'Test project')");
    const pu = db.prepare("SELECT vu.id FROM visit_units vu JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.visit_id=1 AND pu.unit_number='910'").get();
    const before = await call('GET', '/api/admin/pm/projects/1/unit-billing', undefined);
    assert.strictEqual(before.status, 200);
    assert.ok(!before.data.ready.find(u => u.id === pu.id), 'a unit not yet approved is not billable');
    db.prepare("UPDATE visit_units SET status='Done', completed_at=? WHERE id=?").run(new Date().toISOString(), pu.id);
    const ready = await call('GET', '/api/admin/pm/projects/1/unit-billing', undefined);
    const u = ready.data.ready.find(x => x.id === pu.id);
    assert.ok(u, 'the approved unit is billable');
    assert.strictEqual(u.assigned_to, 'Sam Crew', 'it shows who did it');
    const bad = await call('POST', '/api/admin/pm/projects/1/units/invoice', { items: [{ visit_unit_id: pu.id, amount: 0 }] });
    assert.strictEqual(bad.status, 400, 'a price must be above zero');
    const made = await call('POST', '/api/admin/pm/projects/1/units/invoice', { items: [{ visit_unit_id: pu.id, amount: 250 }] });
    assert.strictEqual(made.status, 201, 'draft invoice created: ' + made.status + ' ' + JSON.stringify(made.data));
    assert.ok(/^BC-\d{4}-\d{4}$/.test(made.data.invoice_number), 'invoice number');
    assert.strictEqual(made.data.amount, 250);
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(made.data.invoice_id);
    assert.strictEqual(inv.status, 'Draft', 'the invoice is a draft, not sent');
    assert.strictEqual(inv.amount, 250);
    assert.ok(J(inv.line_items, []).some(l => /910/.test(l.service) && l.amount === 250), 'the unit is a line on the invoice');
    assert.strictEqual(db.prepare('SELECT invoice_id FROM visit_units WHERE id=?').get(pu.id).invoice_id, made.data.invoice_id, 'the unit is marked billed');
    const twice = await call('POST', '/api/admin/pm/projects/1/units/invoice', { items: [{ visit_unit_id: pu.id, amount: 250 }] });
    assert.strictEqual(twice.status, 409, 'a billed unit cannot be billed again');
    const after = await call('GET', '/api/admin/pm/projects/1/unit-billing', undefined);
    assert.ok(!after.data.ready.find(x => x.id === pu.id), 'no longer waiting to be billed');
    assert.ok(after.data.billed.find(x => x.id === pu.id && x.invoice_number === made.data.invoice_number), 'shown as billed');
    return `${made.data.invoice_number} draft for $250; billed once`;
  });
  await check('A unit given to one crew member is theirs alone: other crew on the job cannot work on it', async () => {
    db.exec("INSERT OR IGNORE INTO employees(id,name) VALUES(8,'Other Crew'); INSERT OR IGNORE INTO visit_crew(visit_id,employee_id) VALUES(1,8);");
    const pu = db.prepare("SELECT vu.id FROM visit_units vu JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.visit_id=1 AND pu.unit_number='910'").get();
    assert.ok(pu, 'unit 910 is on job 1');
    db.prepare('DELETE FROM visit_unit_crew WHERE visit_unit_id=?').run(pu.id); db.prepare('INSERT INTO visit_unit_crew(visit_unit_id,employee_id) VALUES(?,?)').run(pu.id, 8);
    const path = `http://127.0.0.1:${server.address().port}/api/crew/me/jobs/1/units/${pu.id}/notes`;
    const other = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-crew': '7' }, body: JSON.stringify({ body: 'Sam was here' }) });
    assert.strictEqual(other.status, 404, 'the other crew member cannot note the unit: ' + other.status);
    const owner = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-crew': '8' }, body: JSON.stringify({ body: 'Checked the kitchen' }) });
    assert.notStrictEqual(owner.status, 404, 'the crew member it was given to can work on it');
    assert.notStrictEqual(owner.status, 401);
    db.prepare('DELETE FROM visit_unit_crew WHERE visit_unit_id=?').run(pu.id);
    return 'other crew refused (404); assigned crew member allowed';
  });

  await check('A crew member sees every unit on the job, marks their own, and a unit they add is theirs', async () => {
    const row = db.prepare("SELECT vu.id, vu.project_unit_id FROM visit_units vu JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.visit_id=1 AND pu.unit_number='910'").get();
    db.prepare('DELETE FROM visit_unit_crew WHERE visit_unit_id=?').run(row.id); db.prepare('INSERT INTO visit_unit_crew(visit_unit_id,employee_id) VALUES(?,?)').run(row.id, 7);
    const mine = C.crewViewOf(1, 7, 1);
    assert.ok(mine.units.find(u => u.id === row.id), 'unit 910 is in the crew member\'s list');
    assert.strictEqual(mine.counts.total, mine.units.length, 'counts cover only their units');
    assert.ok(mine.project_units.find(p => p.id === row.project_unit_id), 'their register unit is listed');
    assert.ok(mine.units.find(u => u.id === row.id).is_mine === true, 'unit 910 is marked as theirs');
    assert.ok(mine.units.every(u => u.is_mine === u.assigned_ids.includes(7)), 'is_mine matches who the unit is given to');
    const others = C.crewViewOf(1, 8, 1);
    const seen = others.units.find(u => u.id === row.id);
    assert.ok(seen && seen.is_mine === false, 'another crew member sees the job unit, not marked as theirs');
    assert.ok(!others.project_units.find(p => p.id === row.project_unit_id), 'their register list does not include its register unit');
    const add = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '915', unit_type: 'Apartment' });
    assert.strictEqual(add.status, 201, 'crew can add a unit: ' + add.status);
    const made = db.prepare('SELECT employee_id FROM visit_unit_crew WHERE visit_unit_id=?').all(add.data.unit.id).map(r => r.employee_id);
    assert.deepStrictEqual(made, [7], 'the unit the crew member adds is theirs');
    return 'crew 7 sees 910 and their added unit 915; crew 8 sees neither';
  });

  await check('Several crew members can be given the same unit and each sees it', async () => {
    const row = db.prepare("SELECT vu.id, vu.project_unit_id FROM visit_units vu JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.visit_id=1 AND pu.unit_number='910'").get();
    db.prepare("UPDATE visit_units SET status='In progress' WHERE id=?").run(row.id);
    const r = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_ids: [7, 8], unit_ids: [row.project_unit_id] });
    assert.strictEqual(r.status, 200, 'assign to two crew: ' + r.status + ' ' + JSON.stringify(r.data));
    assert.strictEqual(r.data.crew, 'Sam Crew, Other Crew', 'both names are reported');
    assert.deepStrictEqual(db.prepare('SELECT employee_id FROM visit_unit_crew WHERE visit_unit_id=? ORDER BY employee_id').all(row.id).map(x => x.employee_id), [7, 8], 'both are given the unit');
    assert.ok(C.crewViewOf(1, 7, 1).units.find(u => u.id === row.id), 'Sam sees it');
    assert.ok(C.crewViewOf(1, 8, 1).units.find(u => u.id === row.id), 'Other Crew sees it');
    const again = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_ids: [7, 8], unit_ids: [row.project_unit_id] });
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM visit_units WHERE visit_id=1 AND project_unit_id=?').get(row.project_unit_id).n, 1, 'still one unit on the job');
    assert.deepStrictEqual(again.data.updated, ['910'], 'given again, not copied');
    const off = await call('POST', '/api/admin/pm/projects/1/units/assign', { visit_id: 1, employee_ids: [99], unit_ids: [row.project_unit_id] });
    assert.strictEqual(off.status, 409, 'a crew member not on the job is refused');
    return 'Sam Crew and Other Crew both given unit 910; one copy on the job';
  });

  await check('An approved priced unit goes on the auto draft; the price can change until the invoice is sent', async () => {
    const add = await call('POST', '/api/crew/me/jobs/1/units', { unit_number: '900', unit_type: 'Apartment' });
    assert.strictEqual(add.status, 201, 'crew adds unit 900: ' + add.status);
    const uid = add.data.unit.id;
    db.prepare("UPDATE visit_units SET status='Submitted' WHERE id=?").run(uid);
    const ok = await call('POST', `/api/admin/visits/1/units/${uid}/review`, { decision: 'approve' });
    assert.strictEqual(ok.status, 200, 'office approves unit 900: ' + ok.status + ' ' + JSON.stringify(ok.data));
    const noPrice = db.prepare("SELECT COUNT(*) n FROM invoices WHERE unit_billing=1 AND status='Draft'").get().n;
    assert.strictEqual(noPrice, 0, 'an unpriced unit does not create a draft');
    const set = await call('PATCH', `/api/admin/pm/projects/1/units/${uid}/price`, { price: 250 });
    assert.strictEqual(set.status, 200, 'set price: ' + set.status + ' ' + JSON.stringify(set.data));
    assert.ok(set.data.draft && set.data.draft.status === 'Draft' && set.data.draft.amount === 250, 'a draft with the unit at $250: ' + JSON.stringify(set.data.draft));
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(set.data.draft.invoice_id);
    assert.strictEqual(inv.unit_billing, 1, 'the draft is marked as the unit draft');
    assert.strictEqual(JSON.parse(inv.line_items).length, 1, 'the draft has the unit as one line');
    const again = await call('PATCH', `/api/admin/pm/projects/1/units/${uid}/price`, { price: 300 });
    assert.strictEqual(again.data.draft.amount, 300, 'the draft follows the new price before it is sent');
    // Pin the rate so the check does not depend on the company setting: 6% of $300 = $18.
    db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('sales_tax_rate_pct','6',?) ON CONFLICT(key) DO UPDATE SET value='6', updated_at=excluded.updated_at").run(new Date().toISOString());
    const reprice = await call('PATCH', `/api/admin/pm/projects/1/units/${uid}/price`, { price: 300 });
    assert.strictEqual(reprice.status, 200, 'reprice at the pinned rate: ' + reprice.status);
    assert.strictEqual(db.prepare('SELECT tax_amount FROM invoices WHERE id=?').get(inv.id).tax_amount, 18, 'sales tax at the pinned 6% rate is added to the draft automatically');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM invoices WHERE unit_billing=1 AND status=?').get('Draft').n, 1, 'still one unit draft');
    db.prepare("UPDATE invoices SET status='Sent' WHERE id=?").run(inv.id);
    const locked = await call('PATCH', `/api/admin/pm/projects/1/units/${uid}/price`, { price: 400 });
    assert.strictEqual(locked.status, 409, 'a sent invoice cannot be re-priced: ' + locked.status);
    return 'approved unit on an auto draft at $250, then $300; sent invoice locks the price';
  });

  // Fails the run on any failed check
  let failed = 0;
  for (const [status, name, note] of results) {
    console.log(`${status === 'ok' ? 'PASS' : 'FAIL'}  ${name}${note ? ' — ' + note : ''}`);
    if (status !== 'ok') failed++;
  }
  server.close();
  console.log(`\n${results.length - failed}/${results.length} crew unit checks passed`);
  process.exit(failed ? 1 : 0);
})();

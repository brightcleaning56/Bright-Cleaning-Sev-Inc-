// Crew unit workstation: apartment, multifamily and commercial jobs are worked unit by unit.
// Each unit keeps its own location, checklist, before / during / after photos, notes, issues, history, status and review.
// The rules are enforced here on the server, so the crew page cannot skip them:
//   - a unit's checklist cannot be ticked until its required BEFORE photos are on file;
//   - a unit cannot be submitted until its checklist is done and its required AFTER photos are on file;
//   - a job with units cannot be submitted or completed until every unit is ready (or approved).
// Office review: approve a unit (it leaves the active list and stays in history) or return it to the correction queue.
const AREAS_REQUIRED = ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'];
const AREAS_OPTIONAL = ['Floors', 'Other'];
const AREAS = [...AREAS_REQUIRED, ...AREAS_OPTIONAL];
const STAGES = ['Before', 'During', 'After'];
const OPEN_VISIT = ['Cancelled', 'Skipped', 'Done'];
const ISSUE_CATEGORIES = ['Safety', 'Damage / incident', 'Equipment', 'Customer request', 'Other'];
const UNIT_TYPES = ['Apartment', 'Office', 'Room', 'Area', 'Other'];

module.exports = function mountCrewUnits(app, { db, auth, logAction, who, now, J, clean, crewAuth, assigned, uploadDir, roleOf, notifyOffice }) {
  db.exec(`CREATE TABLE IF NOT EXISTS visit_units(
    id INTEGER PRIMARY KEY AUTOINCREMENT, visit_id INTEGER NOT NULL, location_key TEXT NOT NULL,
    unit_number TEXT NOT NULL, building TEXT, floor TEXT, phase TEXT, unit_type TEXT, notes TEXT,
    status TEXT NOT NULL DEFAULT 'In progress', checklist TEXT NOT NULL DEFAULT '[]',
    submitted_at TEXT, reviewed_by TEXT, review_note TEXT, completed_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(visit_id, location_key))`);
  db.exec('CREATE INDEX IF NOT EXISTS visit_units_visit ON visit_units(visit_id)');
  // Commercial jobs add an area and a room under the floor (Building > Floor > Area > Room). Added at startup for existing databases.
  try {
    const cols = db.prepare('PRAGMA table_info(visit_units)').all().map(c => c.name);
    for (const c of ['area', 'room']) if (!cols.includes(c)) db.exec(`ALTER TABLE visit_units ADD COLUMN ${c} TEXT`);
  } catch { /* table created above */ }
  // The project's unit register: every apartment, office, room or area the project has, set up once by the office.
  // A job's units are taken from this register (or added to it), so a unit is the same unit on every job at that project.
  db.exec(`CREATE TABLE IF NOT EXISTS project_units(
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, location_key TEXT NOT NULL,
    unit_type TEXT NOT NULL DEFAULT 'Apartment', unit_number TEXT NOT NULL, building TEXT, floor TEXT, area TEXT, room TEXT,
    phase TEXT, unit_detail TEXT, notes TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(project_id, location_key))`);
  try {
    const cols = db.prepare('PRAGMA table_info(visit_units)').all().map(c => c.name);
    // assigned_employee_id: the crew member the office gave the unit to. price and invoice_id: set when the finished unit is billed.
    for (const [c, t] of [['project_unit_id', 'INTEGER'], ['unit_type', 'TEXT'], ['unit_detail', 'TEXT'], ['assigned_employee_id', 'INTEGER'], ['price', 'REAL'], ['invoice_id', 'INTEGER']]) if (!cols.includes(c)) db.exec(`ALTER TABLE visit_units ADD COLUMN ${c} ${t}`);
  } catch { /* table created above */ }
  // Which crew members a unit is given to. Several can share a unit (they work it together).
  db.exec(`CREATE TABLE IF NOT EXISTS visit_unit_crew(visit_unit_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, PRIMARY KEY(visit_unit_id, employee_id))`);
  db.exec('INSERT OR IGNORE INTO visit_unit_crew(visit_unit_id,employee_id) SELECT id, assigned_employee_id FROM visit_units WHERE assigned_employee_id IS NOT NULL');
  // Unit history: every change the crew or the office makes to a unit, with who and when.
  db.exec(`CREATE TABLE IF NOT EXISTS visit_unit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, unit_id INTEGER NOT NULL, at TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, detail TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS visit_unit_events_unit ON visit_unit_events(unit_id)');
  // Photos carry the unit, the area inside it and the stage. Added at startup; the documents table is created elsewhere.
  try {
    const cols = db.prepare('PRAGMA table_info(documents)').all().map(c => c.name);
    for (const [c, t] of [['unit_id', 'INTEGER'], ['unit_area', 'TEXT'], ['unit_stage', 'TEXT']]) if (!cols.includes(c)) db.exec(`ALTER TABLE documents ADD COLUMN ${c} ${t}`);
  } catch { /* documents table not created yet; the first photo upload adds the columns */ }

  const locKey = (...parts) => parts.map(x => String(x || '').trim().toLowerCase()).join('|');
  const unitOf = (vid, uid) => db.prepare('SELECT * FROM visit_units WHERE visit_id=? AND id=?').get(Number(vid), Number(uid));
  const visitOf = id => db.prepare('SELECT * FROM visits WHERE id=?').get(Number(id));
  const givenIds = uid => db.prepare('SELECT employee_id FROM visit_unit_crew WHERE visit_unit_id=? ORDER BY employee_id').all(Number(uid)).map(r => r.employee_id);
  const givenTo = (uid, eid) => givenIds(uid).includes(Number(eid));
  const assigneesOf = uid => db.prepare('SELECT e.id, e.name FROM visit_unit_crew c JOIN employees e ON e.id=c.employee_id WHERE c.visit_unit_id=? ORDER BY e.name').all(Number(uid));
  // A crew member works only on the units given to them: other crew on the job cannot see or work on them.
  const crewUnitOf = (e, v, uid) => { const u = unitOf(v.id, uid); return u && givenTo(u.id, e.id) ? u : null; };
  const logEvent = (uid, actor, action, detail) => db.prepare('INSERT INTO visit_unit_events(unit_id,at,actor,action,detail) VALUES(?,?,?,?,?)')
    .run(Number(uid), now(), actor || '', action, detail ? String(detail).slice(0, 500) : null);

  // Which required areas are still missing photos, for one stage.
  function progressOf(u) {
    const rows = db.prepare("SELECT unit_stage s, unit_area a, COUNT(*) n FROM documents WHERE unit_id=? AND kind='Photos' GROUP BY unit_stage, unit_area").all(u.id);
    const have = (s, a) => rows.some(r => r.s === s && r.a === a && r.n > 0);
    const cl = J(u.checklist, []);
    return {
      before_missing: AREAS_REQUIRED.filter(a => !have('Before', a)),
      after_missing: AREAS_REQUIRED.filter(a => !have('After', a)),
      checklist_total: cl.length, checklist_open: cl.filter(x => !x.done).length,
      photos: rows.map(r => ({ stage: r.s, area: r.a, count: r.n })),
      photo_total: rows.reduce((t, r) => t + r.n, 0),
    };
  }
  // The project's progress follows its crew work (approved units out of all units on its jobs), so the owner sees the real state.
  // A project with its own task list keeps the task-based progress from pm.js.
  function syncProjectFromUnits(visitId) {
    try {
      const v = db.prepare('SELECT project_id FROM visits WHERE id=?').get(Number(visitId));
      if (!v || !v.project_id) return;
      if (db.prepare('SELECT 1 FROM project_tasks WHERE project_id=? AND approved=1 LIMIT 1').get(v.project_id)) return;
      const r = db.prepare("SELECT COUNT(*) n, SUM(CASE WHEN vu.status='Done' THEN 1 ELSE 0 END) d FROM visit_units vu JOIN visits x ON x.id=vu.visit_id WHERE x.project_id=? AND x.status<>'Cancelled'").get(v.project_id);
      if (!r.n) return;
      db.prepare('UPDATE projects SET progress=?, updated_at=? WHERE id=?').run(Math.round((r.d || 0) / r.n * 100), now(), v.project_id);
    } catch (e) { if (!/no such table/.test(String(e.message))) throw e; }
  }
  const countsFor = vid => countsOfUnits(unitsForVisit(vid));
  // What one crew member sees on a job: every unit on the job (number and location, so they know what to clean), each marked
  // is_mine when it is given to them. Only their own units can be opened and worked on; the server enforces that on each action.
  // Their project register units are listed as before.
  function crewViewOf(vid, eid, projectId) {
    const units = unitsForVisit(vid).map(u => ({ ...u, is_mine: u.assigned_ids.includes(Number(eid)) }));
    const mine = new Set(units.filter(u => u.is_mine).map(u => u.project_unit_id).filter(Boolean));
    return { units, counts: countsOfUnits(units), project_units: projectId ? projectUnitsFor(projectId).filter(p => mine.has(p.id)) : [] };
  }
  // The office and crew see one word per unit.
  const displayStatus = (u, p) => ({ Submitted: 'Done, waiting for check', Correction: 'Sent back', Done: 'Approved' }[u.status] || (p && !p.photo_total ? 'Not started' : 'In progress'));
  function unitView(u) {
    const p = progressOf(u);
    return { id: u.id, unit_number: u.unit_number, building: u.building || '', floor: u.floor || '', area: u.area || '', room: u.room || '',
      phase: u.phase || '', unit_type: u.unit_type || 'Apartment', unit_detail: u.unit_detail || '', project_unit_id: u.project_unit_id || null, assigned_ids: givenIds(u.id), assignees: assigneesOf(u.id), notes: u.notes || '', status: u.status, display_status: displayStatus(u, p),
      checklist: J(u.checklist, []), submitted_at: u.submitted_at || null, review_note: u.review_note || null,
      reviewed_by: u.reviewed_by || null, completed_at: u.completed_at || null, progress: p,
      history: db.prepare('SELECT at, actor, action, detail FROM visit_unit_events WHERE unit_id=? ORDER BY id DESC LIMIT 60').all(u.id),
      photos: db.prepare("SELECT id, unit_stage, unit_area, title, created_at FROM documents WHERE unit_id=? AND kind='Photos' ORDER BY id").all(u.id),
      areas: { required: AREAS_REQUIRED, optional: AREAS_OPTIONAL } };
  }
  const unitsForVisit = vid => db.prepare('SELECT * FROM visit_units WHERE visit_id=? ORDER BY building, floor, area, room, unit_number').all(Number(vid)).map(unitView);
  // Counts for the job overview: total, not started, in progress, with the office, sent back, approved, and percent approved.
  function countsOfUnits(list) {
    const c = { total: 0, not_started: 0, in_progress: 0, with_office: 0, sent_back: 0, approved: 0, percent: 0 };
    for (const u of list) {
      c.total++;
      const k = { 'Not started': 'not_started', 'In progress': 'in_progress', 'With office': 'with_office', 'Sent back': 'sent_back', Approved: 'approved' }[u.display_status];
      c[k]++;
    }
    c.percent = c.total ? Math.round((c.approved / c.total) * 100) : 0; // approved only
    // Work done: each unit counts its before photos, after photos and checklist items done. A unit sent to the office or approved counts as all done.
    let work = 0;
    for (const u of list) {
      if (['Submitted', 'Done'].includes(u.status)) { work += 1; continue; }
      const p = u.progress, steps = AREAS_REQUIRED.length * 2 + p.checklist_total;
      if (!steps) continue;
      work += ((AREAS_REQUIRED.length - p.before_missing.length) + (AREAS_REQUIRED.length - p.after_missing.length) + (p.checklist_total - p.checklist_open)) / steps;
    }
    c.work_percent = c.total ? Math.round((work / c.total) * 100) : 0;
    return c;
  }

  // Used by the visit-level submit and complete actions: a job with units is ready only when every unit is ready.
  function visitUnitsBlock(vid, action) {
    const us = db.prepare('SELECT unit_number, status FROM visit_units WHERE visit_id=?').all(Number(vid));
    if (!us.length) return null;
    if (action === 'submit') {
      const open = us.filter(u => !['Submitted', 'Done'].includes(u.status)).map(u => u.unit_number);
      return open.length ? `${open.length} unit(s) are not ready to send: ${open.join(', ')}. Finish each unit first.` : null;
    }
    const open = us.filter(u => u.status !== 'Done').map(u => u.unit_number);
    return open.length ? `${open.length} unit(s) are not approved yet: ${open.join(', ')}.` : null;
  }

  const crewPaths = p => [`/api/crew/:token/jobs/:vid${p}`, `/api/crew/me/jobs/:vid${p}`];

  // Add a unit to a job, or update its details. The checklist is copied from the job's checklist when the unit is new.
  app.post(crewPaths('/units'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so units can no longer be added.` });
    const b = req.body || {};
    // A unit picked from the project's list uses the register's details. A new unit is saved to the register too.
    let f;
    const pu = b.project_unit_id ? db.prepare('SELECT * FROM project_units WHERE project_id=? AND id=? AND active=1').get(v.project_id || -1, Number(b.project_unit_id)) : null;
    if (b.project_unit_id && !pu) return res.status(400).json({ error: 'That unit is not on this project\'s list.' });
    if (pu) f = fieldsOf(pView(pu)); else f = fieldsOf(b);
    if (!pu && v.project_id && f.unit_number && db.prepare(`SELECT id FROM project_units WHERE project_id=? AND active=1 AND lower(unit_number)=lower(?) AND COALESCE(building,'')=COALESCE(?,'') AND COALESCE(floor,'')=COALESCE(?,'')`).get(v.project_id, f.unit_number, f.building || '', f.floor || '')) return res.status(409).json({ error: `Unit ${f.unit_number} is already on this project${f.building ? ' in ' + f.building : ''}${f.floor ? ', floor ' + f.floor : ''}.` + ' Pick it from the project list instead.' });
    if (!f.unit_number) return res.status(400).json({ error: 'Enter the unit number first.' });
    const number = f.unit_number, building = f.building, floor = f.floor, area = f.area, room = f.room, t = now();
    const reg = v.project_id ? registerFor(v.project_id, f) : null;
    const key = locKey(f.unit_type, building, floor, area, room, number);
    const existing = db.prepare('SELECT * FROM visit_units WHERE visit_id=? AND location_key=?').get(v.id, key);
    const fields = { phase: f.phase || null, unit_type: f.unit_type, unit_detail: f.unit_detail || null, notes: clean(b.notes, 1000) || null };
    if (existing) {
      const crewOnIt = givenIds(existing.id); if (crewOnIt.length && !crewOnIt.includes(e.id)) return res.status(409).json({ error: 'That unit is given to another crew member.' });
      if (existing.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
      db.prepare('UPDATE visit_units SET phase=?, unit_type=?, unit_detail=?, notes=?, project_unit_id=COALESCE(?,project_unit_id), updated_at=? WHERE id=?')
        .run(fields.phase, fields.unit_type, fields.unit_detail, fields.notes, reg ? reg.id : null, t, existing.id);
      db.prepare('INSERT OR IGNORE INTO visit_unit_crew(visit_unit_id,employee_id) VALUES(?,?)').run(existing.id, e.id);
      logEvent(existing.id, e.name, 'updated details', null);
      return res.json({ unit: unitView(unitOf(v.id, existing.id)) });
    }
    const template = J(v.checklist, []).map(x => ({ text: x.text || x.title || '', done: false }));
    const id = db.prepare(`INSERT INTO visit_units(visit_id,location_key,project_unit_id,unit_number,building,floor,area,room,phase,unit_type,unit_detail,notes,status,checklist,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.id, key, reg ? reg.id : null, number, building || null, floor || null, area || null, room || null, fields.phase, fields.unit_type, fields.unit_detail, fields.notes, 'In progress', JSON.stringify(template), t, t).lastInsertRowid;
    db.prepare('INSERT OR IGNORE INTO visit_unit_crew(visit_unit_id,employee_id) VALUES(?,?)').run(id, e.id);
    logEvent(id, e.name, 'added unit', [fields.unit_type, building, floor && 'floor ' + floor, area, room].filter(Boolean).join(', ') || null);
    db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)").run(e.name, 'added unit', 'visit', v.id, `${v.title}: unit ${number}`, t);
    res.status(201).json({ unit: unitView(unitOf(v.id, id)) });
  });

  // A note on the unit (what was found, what was left). The latest note shows on the unit; every note stays in its history.
  app.post(crewPaths('/units/:uid/notes'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be recorded on it.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (['Submitted', 'Done'].includes(u.status)) return res.status(409).json({ error: u.status === 'Done' ? 'This unit is already approved, so its notes are closed.' : 'This unit is with the office. Ask them to return it before adding notes.' });
    if (u.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
    const body = clean((req.body || {}).body, 1000);
    if (!body) return res.status(400).json({ error: 'Write the note first.' });
    db.prepare('UPDATE visit_units SET notes=?, updated_at=? WHERE id=?').run(body, now(), u.id);
    logEvent(u.id, e.name, 'note', body);
    res.status(201).json({ unit: unitView(unitOf(v.id, u.id)) });
  });

  // The crew takes a unit back from the office to fix it, while the office has not reviewed it yet.
  app.post(crewPaths('/units/:uid/withdraw'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be changed on it.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (u.status !== 'Submitted') return res.status(409).json({ error: u.status === 'Done' ? 'This unit is already approved, so it cannot be taken back.' : 'This unit is not with the office, so there is nothing to take back.' });
    db.prepare("UPDATE visit_units SET status='In progress', submitted_at=NULL, updated_at=? WHERE id=?").run(now(), u.id);
    logEvent(u.id, e.name, 'took the unit back to fix it', null);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });
  // The crew removes a photo from a unit that is still being worked (for example a duplicate). Not while it is with the office or approved.
  app.delete(crewPaths('/units/:uid/photos/:photoId'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so photos can no longer be removed.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (u.status === 'Done') return res.status(409).json({ error: 'This unit is already approved, so its photos are locked.' });
    if (u.status === 'Submitted') return res.status(409).json({ error: 'This unit is with the office. Take it back first to remove photos.' });
    const doc = db.prepare("SELECT * FROM documents WHERE id=? AND unit_id=? AND kind='Photos'").get(Number(req.params.photoId), u.id);
    if (!doc) return res.status(404).json({ error: 'That photo is not on this unit.' });
    db.prepare('DELETE FROM documents WHERE id=?').run(doc.id);
    try { const p = require('path').join(uploadDir || '', require('path').basename(doc.file_url || '')); if (uploadDir && require('fs').existsSync(p)) require('fs').unlinkSync(p); } catch { /* file already gone */ }
    logEvent(u.id, e.name, 'removed photo', [doc.unit_stage, doc.unit_area].filter(Boolean).join(' · ') || null);
    res.json({ ok: true, unit: unitView(unitOf(v.id, u.id)) });
  });
  // Removes a unit added by mistake. Only a unit with no work on it can go: no photos, no ticked checklist items, no notes.
  // Once it is gone from the job, the office can take it off the project list.
  app.delete(crewPaths('/units/:uid'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so units can no longer be removed.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    const p = unitView(u).progress;
    const hasPhotos = (p.photos || []).some(x => x.count > 0);
    const ticked = (p.checklist_total || 0) - (p.checklist_open || 0);
    if (u.status !== 'In progress' || hasPhotos || ticked > 0 || (u.notes || '').trim()) return res.status(409).json({ error: 'This unit has work on it (photos, checklist or notes), so it cannot be removed. Ask the office.' });
    db.prepare('DELETE FROM visit_unit_events WHERE unit_id=?').run(u.id);
    db.prepare('DELETE FROM visit_units WHERE id=?').run(u.id);
    db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)").run(e.name, 'removed unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}`, now());
    res.json({ ok: true });
  });
  // An issue found in a unit (damage, safety, equipment). It goes to the office issue list, tied to the job and the unit.
  app.post(crewPaths('/units/:uid/issues'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    const b = req.body || {}, title = clean(b.title, 200), desc = clean(b.description, 3000), t = now();
    if (!title) return res.status(400).json({ error: 'Describe what was found in a few words.' });
    const category = ISSUE_CATEGORIES.includes(b.category) ? b.category : 'Other';
    const priority = ['Low', 'Normal', 'High', 'Urgent'].includes(b.priority) ? b.priority : 'High';
    const issueId = db.prepare("INSERT INTO customer_issues(customer_id,project_id,type,category,title,description,priority,status,source,reported_by,customer_comms,created_by,created_at,updated_at) VALUES(?,?,'incident',?,?,?,?,'Open','Employee',?,'Not needed',?,?,?)")
      .run(v.customer_id || null, v.project_id || null, category, `Unit ${u.unit_number}: ${title}`, `${desc}\n\nReported from unit ${u.unit_number} on job: ${v.title} (${v.date})`, priority, e.name, 'crew: ' + e.name, t, t).lastInsertRowid;
    logEvent(u.id, e.name, 'issue', `${category}: ${title} (issue #${issueId})`);
    res.status(201).json({ issue_id: issueId, unit: unitView(unitOf(v.id, u.id)) });
  });

  // Tick or untick one checklist item of a unit. Blocked until the required BEFORE photos are on file.
  app.post(crewPaths('/units/:uid/checklist'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be recorded on it.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (u.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
    if (u.status === 'Submitted') return res.status(409).json({ error: 'This unit is with the office. It opens for changes only if the office sends it back.' });
    const p = progressOf(u);
    if (p.before_missing.length) return res.status(409).json({ error: `Take the required before photos first: ${p.before_missing.join(', ')}.` });
    const list = J(u.checklist, []), i = Number((req.body || {}).index);
    if (!list[i]) return res.status(400).json({ error: 'Unknown checklist item.' });
    list[i] = { ...list[i], done: !!req.body.done, by: e.name, at: now() };
    const status = u.status === 'Correction' ? 'In progress' : u.status;
    db.prepare('UPDATE visit_units SET checklist=?, status=?, updated_at=? WHERE id=?').run(JSON.stringify(list), status, now(), u.id);
    logEvent(u.id, e.name, list[i].done ? 'checklist done' : 'checklist undone', list[i].text || null);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });

  // Send one unit to the office. Needs the checklist done and the required after photos on file.
  app.post(crewPaths('/units/:uid/submit'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be recorded on it.` });
    const u = crewUnitOf(e, v, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (['Submitted', 'Done'].includes(u.status)) return res.status(409).json({ error: u.status === 'Done' ? 'This unit is already approved.' : 'This unit is already with the office.' });
    const p = progressOf(u);
    if (p.before_missing.length) return res.status(409).json({ error: `Take the required before photos first: ${p.before_missing.join(', ')}.` });
    if (p.checklist_open) return res.status(409).json({ error: `${p.checklist_open} checklist item(s) on this unit are not done yet.` });
    if (p.after_missing.length) return res.status(409).json({ error: `Take the required after photos first: ${p.after_missing.join(', ')}.` });
    const t = now();
    db.prepare("UPDATE visit_units SET status='Submitted', submitted_at=?, review_note=NULL, updated_at=? WHERE id=?").run(t, t, u.id);
    logEvent(u.id, e.name, 'sent to office', null);
    db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)").run(e.name, 'submitted unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}`, t);
    if (notifyOffice) notifyOffice(`Unit ready for review: ${v.title} · unit ${u.unit_number}`, `${e.name} sent unit ${u.unit_number} on ${v.title} (${v.date}) to the office.\nOpen: https://brightclean.net/admin/#schedule`);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });

  // Photo check for a unit photo, run by the photo upload route before the files are stored.
  // Returns { error } or { unit, area, stage }.
  function checkUnitPhoto(v, body, e) {
    const uid = Number((body || {}).unit_id), area = clean((body || {}).area, 40), stage = clean((body || {}).stage, 20);
    if (!uid) return { error: 'Choose the unit first, then take the photo.' };
    if (!AREAS.includes(area)) return { error: 'Choose the area this photo is of.' };
    if (!STAGES.includes(stage)) return { error: 'Choose Before, During or After.' };
    const u = e ? crewUnitOf(e, v, uid) : unitOf(v.id, uid); if (!u) return { error: 'That unit is not on this job.' };
    if (u.status === 'Done') return { error: 'This unit is already approved, so photos can no longer be added to it.' };
    if (u.status === 'Submitted') return { error: 'This unit is with the office. It opens for changes only if the office sends it back.' };
    return { unit: u, area, stage };
  }
  // Called after a unit photo is stored: a returned unit goes back to work, the photo is tied to the unit, and it goes in the history.
  function recordUnitPhoto(u, area, stage, actor) {
    if (u.status === 'Correction') db.prepare("UPDATE visit_units SET status='In progress', updated_at=? WHERE id=?").run(now(), u.id);
    logEvent(u.id, actor, 'photo', `${stage} · ${area}`);
    return { title: `${stage} – Unit ${u.unit_number} · ${area}`, unit_id: u.id, unit_area: area, unit_stage: stage };
  }

  // ---- Office ----
  // Units of one job, with their progress, review state and history.
  app.get('/api/admin/visits/:id/units', auth, (req, res) => {
    const v = visitOf(req.params.id); if (!v) return res.status(404).json({ error: 'Job not found.' });
    res.json({ units: unitsForVisit(v.id), counts: countsFor(v.id) });
  });
  // Approve a unit (it leaves the active list and stays in history) or return it to the correction queue with a note.
  app.post('/api/admin/visits/:id/units/:uid/review', auth, (req, res) => {
    if (!require('./roles').canRunOperations(roleOf(req))) return res.status(403).json({ error: 'Only an owner, manager or supervisor can approve or return units.' });
    const v = visitOf(req.params.id); if (!v) return res.status(404).json({ error: 'Job not found.' });
    const u = unitOf(v.id, req.params.uid); if (!u) return res.status(404).json({ error: 'Unit not found on this job.' });
    const decision = String((req.body || {}).decision || '');
    const t = now(), by = who(req);
    if (decision === 'approve') {
      if (u.status !== 'Submitted') return res.status(409).json({ error: 'Only a unit the crew has sent to the office can be approved.' });
      db.prepare("UPDATE visit_units SET status='Done', completed_at=?, reviewed_by=?, review_note=NULL, updated_at=? WHERE id=?").run(t, by, t, u.id);
      logEvent(u.id, by, 'approved', null);
      syncUnitDraft(v.project_id, req);
      logAction(req, 'approved unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}`);
    } else if (decision === 'return') {
      const note = clean((req.body || {}).note, 500);
      if (!note) return res.status(400).json({ error: 'Say what needs correcting before returning the unit.' });
      if (u.status !== 'Submitted') return res.status(409).json({ error: 'Only a unit the crew has sent to the office can be returned.' });
      db.prepare("UPDATE visit_units SET status='Correction', review_note=?, reviewed_by=?, updated_at=? WHERE id=?").run(note, by, t, u.id);
      logEvent(u.id, by, 'sent back', note);
      logAction(req, 'returned unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}: ${note}`);
    } else return res.status(400).json({ error: 'Decision must be approve or return.' });
    syncProjectFromUnits(v.id);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });
  // The office removes a unit from a job, with its photos and history (for example a unit added by mistake that already has work on it).
  app.delete('/api/admin/visits/:id/units/:uid', auth, (req, res) => {
    if (!require('./roles').canRunOperations(roleOf(req))) return res.status(403).json({ error: 'Only an owner, manager or supervisor can remove a unit from a job.' });
    const v = visitOf(req.params.id); if (!v) return res.status(404).json({ error: 'Job not found.' });
    const u = unitOf(v.id, req.params.uid); if (!u) return res.status(404).json({ error: 'Unit not found on this job.' });
    const photos = db.prepare("SELECT * FROM documents WHERE unit_id=? AND kind='Photos'").all(u.id);
    for (const doc of photos) {
      db.prepare('DELETE FROM documents WHERE id=?').run(doc.id);
      try { const p = require('path').join(uploadDir || '', require('path').basename(doc.file_url || '')); if (uploadDir && require('fs').existsSync(p)) require('fs').unlinkSync(p); } catch { /* file already gone */ }
    }
    db.prepare('DELETE FROM visit_unit_events WHERE unit_id=?').run(u.id);
    db.prepare('DELETE FROM visit_units WHERE id=?').run(u.id);
    syncProjectFromUnits(v.id);
    logAction(req, 'removed unit', 'visit', v.id, `${v.title}: unit ${u.unit_number} (${photos.length} photo${photos.length === 1 ? '' : 's'} removed)`);
    res.json({ ok: true, photos_removed: photos.length, counts: countsFor(v.id) });
  });
  // Office view across jobs: every unit in a date range, with counts by status. Filter with ?status=Sent back, Not started, etc.
  // Units are ordered by building, floor, area, room and unit, so the office can group them.
  app.get('/api/admin/units', auth, (req, res) => {
    const from = clean(req.query.from, 10) || '1900-01-01', to = clean(req.query.to, 10) || '2999-12-31';
    const want = clean(req.query.status, 20);
    const rows = db.prepare(`SELECT u.*, v.title visit_title, v.date visit_date, v.status visit_status FROM visit_units u JOIN visits v ON v.id=u.visit_id
      WHERE v.date BETWEEN ? AND ? ORDER BY v.date, u.building, u.floor, u.area, u.room, u.unit_number`).all(from, to);
    const counts = {};
    let units = rows.map(r => { const view = unitView(r); counts[view.display_status] = (counts[view.display_status] || 0) + 1; return { ...view, visit_id: r.visit_id, visit_title: r.visit_title, visit_date: r.visit_date, visit_status: r.visit_status }; });
    if (want) units = units.filter(u => u.display_status === want);
    res.json({ from, to, counts, units });
  });

  // ---- Project unit register ----
  const pidOf = req => Number(req.params.pid);
  const pView = r => ({ id: r.id, project_id: r.project_id, unit_type: r.unit_type, building: r.building || '', floor: r.floor || '', area: r.area || '',
    room: r.room || '', unit_number: r.unit_number, phase: r.phase || '', unit_detail: r.unit_detail || '', notes: r.notes || '', active: !!r.active });
  const projectUnitsFor = pid => db.prepare('SELECT * FROM project_units WHERE project_id=? AND active=1 ORDER BY building, floor, area, room, unit_number LIMIT 500').all(Number(pid)).map(pView);
  const fieldsOf = b => ({ unit_type: UNIT_TYPES.includes(b.unit_type) ? b.unit_type : 'Apartment', building: clean(b.building, 60), floor: clean(b.floor, 20),
    area: clean(b.area, 60), room: clean(b.room, 60), unit_number: clean(b.unit_number, 20), phase: clean(b.phase, 40), unit_detail: clean(b.unit_detail, 120), notes: clean(b.notes, 500) });
  const projectKey = f => locKey(f.unit_type, f.building, f.floor, f.area, f.room, f.unit_number);
  // Adds a unit to the register. Returns { row } or { error, status }.
  function addProjectUnit(pid, f) {
    if (!f.unit_number) return { error: 'Enter the unit number.', status: 400 };
    if (db.prepare(`SELECT id FROM project_units WHERE project_id=? AND active=1 AND lower(unit_number)=lower(?) AND COALESCE(building,'')=COALESCE(?,'') AND COALESCE(floor,'')=COALESCE(?,'')`).get(pid, f.unit_number, f.building || '', f.floor || '')) return { error: `Unit ${f.unit_number} is already on this project${f.building ? ' in ' + f.building : ''}${f.floor ? ', floor ' + f.floor : ''}.`, status: 409 };
    const key = projectKey(f), t = now();
    if (db.prepare('SELECT 1 FROM project_units WHERE project_id=? AND location_key=?').get(pid, key)) return { error: `Unit ${f.unit_number} is already in this project's list.`, status: 409 };
    const id = db.prepare(`INSERT INTO project_units(project_id,location_key,unit_type,building,floor,area,room,unit_number,phase,unit_detail,notes,active,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(pid, key, f.unit_type, f.building || null, f.floor || null, f.area || null, f.room || null, f.unit_number, f.phase || null, f.unit_detail || null, f.notes || null, t, t).lastInsertRowid;
    return { row: db.prepare('SELECT * FROM project_units WHERE id=?').get(id) };
  }
  // Finds the register unit for a job's unit, or adds it, so every job at the project uses the same unit.
  function registerFor(pid, f) {
    const key = projectKey(f), row = db.prepare('SELECT * FROM project_units WHERE project_id=? AND location_key=?').get(pid, key);
    if (row) return row;
    const added = addProjectUnit(pid, f);
    return added.row || null;
  }
  // Count of jobs and approved units per register unit, for the project screen.
  const registerStats = pid => {
    const rows = db.prepare("SELECT project_unit_id pu, COUNT(*) n, SUM(CASE WHEN status='Done' THEN 1 ELSE 0 END) done FROM visit_units WHERE project_unit_id IN (SELECT id FROM project_units WHERE project_id=?) GROUP BY project_unit_id").all(Number(pid));
    return Object.fromEntries(rows.map(r => [r.pu, { jobs: r.n, approved: r.done || 0 }]));
  };
  app.get('/api/admin/pm/projects/:pid/units', auth, (req, res) => {
    const pid = pidOf(req), st = registerStats(pid);
    const units = db.prepare('SELECT * FROM project_units WHERE project_id=? ORDER BY active DESC, building, floor, area, room, unit_number LIMIT 1000').all(pid)
      .map(r => ({ ...pView(r), jobs: (st[r.id] || {}).jobs || 0, approved: (st[r.id] || {}).approved || 0 }));
    // Jobs at this project that units can be put on, with the crew on each, so the office can assign units to a crew member's job.
    const jobs = db.prepare("SELECT id, title, date, status FROM visits WHERE project_id=? AND status NOT IN ('Cancelled','Skipped','Done') ORDER BY date, id LIMIT 200").all(pid)
      .map(j => ({ ...j, crew: db.prepare('SELECT e.id, e.name FROM visit_crew vc JOIN employees e ON e.id=vc.employee_id WHERE vc.visit_id=? ORDER BY e.name').all(j.id) }));
    // Crew members on the project's open jobs, for the office to pick one when giving units out.
    const crew = db.prepare("SELECT DISTINCT e.id, e.name FROM visit_crew vc JOIN visits v ON v.id=vc.visit_id JOIN employees e ON e.id=vc.employee_id WHERE v.project_id=? AND v.status NOT IN ('Cancelled','Skipped','Done') ORDER BY e.name").all(pid);
    res.json({ units, unit_types: UNIT_TYPES, jobs, crew });
  });
  // Office gives ticked register units to one or more crew members on one of the project's jobs. Each must already be on that job.
  // A unit already on the job is given to them too, not copied. Several crew can share a unit and work it together.
  const assignUnits = (req, res) => {
    if (!require('./roles').canRunOperations(roleOf(req))) return res.status(403).json({ error: 'Only an owner, manager or supervisor can assign units.' });
    const pid = pidOf(req), b = req.body || {};
    const v = db.prepare('SELECT * FROM visits WHERE id=? AND project_id=?').get(Number(b.visit_id) || -1, pid);
    if (!v) return res.status(404).json({ error: 'That job is not on this project.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so units cannot be assigned on it.` });
    const emps = [...new Set((Array.isArray(b.employee_ids) ? b.employee_ids : [b.employee_id]).map(Number).filter(Boolean))];
    // Units can be placed on a job before any crew is on it (allow_unassigned); they are given to crew later, from this same screen.
    if (!emps.length && !b.allow_unassigned) return res.status(400).json({ error: 'Choose at least one crew member first.' });
    if (emps.length > 20) return res.status(400).json({ error: 'Give units to at most 20 crew members at a time.' });
    const nameOf = id => (db.prepare('SELECT name FROM employees WHERE id=?').get(id) || {}).name || 'crew member';
    for (const emp of emps) {
      if (!db.prepare('SELECT 1 FROM visit_crew WHERE visit_id=? AND employee_id=?').get(v.id, emp)) return res.status(409).json({ error: `${nameOf(emp)} is not on this job. Put them on the job in Schedule first, then assign the units.` });
    }
    const crewNames = emps.map(nameOf).join(', ');
    const ids = [...new Set((Array.isArray(b.unit_ids) ? b.unit_ids : []).map(Number).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: 'Tick at least one unit first.' });
    if (ids.length > 200) return res.status(400).json({ error: 'Assign at most 200 units at a time.' });
    const t = now(), by = who(req), template = J(v.checklist, []).map(x => ({ text: x.text || x.title || '', done: false }));
    const give = db.prepare('INSERT OR IGNORE INTO visit_unit_crew(visit_unit_id,employee_id) VALUES(?,?)');
    const out = { added: [], updated: [], skipped: [] };
    db.transaction(() => {
      for (const id of ids) {
        const pu = db.prepare('SELECT * FROM project_units WHERE project_id=? AND id=? AND active=1').get(pid, id);
        if (!pu) { out.skipped.push({ id, reason: 'Not an active unit on this project' }); continue; }
        const existing = db.prepare('SELECT * FROM visit_units WHERE visit_id=? AND (project_unit_id=? OR location_key=?) LIMIT 1').get(v.id, pu.id, pu.location_key);
        if (existing) {
          if (existing.status === 'Done') { out.skipped.push({ id, reason: `Unit ${pu.unit_number} is already approved` }); continue; }
          for (const emp of emps) give.run(existing.id, emp);
          logEvent(existing.id, by, 'assigned to crew', crewNames);
          out.updated.push(pu.unit_number);
          continue;
        }
        const uid = db.prepare(`INSERT INTO visit_units(visit_id,location_key,project_unit_id,unit_number,building,floor,area,room,phase,unit_type,unit_detail,notes,status,checklist,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.id, pu.location_key, pu.id, pu.unit_number, pu.building || null, pu.floor || null, pu.area || null, pu.room || null,
          pu.phase || null, pu.unit_type || 'Apartment', pu.unit_detail || null, null, 'In progress', JSON.stringify(template), t, t).lastInsertRowid;
        for (const emp of emps) give.run(uid, emp);
        logEvent(uid, by, 'assigned to crew', crewNames);
        out.added.push(pu.unit_number);
      }
    })();
    const changed = out.added.length + out.updated.length;
    if (changed) logAction(req, 'assigned units to crew', 'visit', v.id, `${v.title}: ${changed} unit(s) to ${crewNames} (${[...out.added, ...out.updated].join(', ')})`);
    res.json({ ...out, crew: crewNames, counts: countsFor(v.id) });
  };
  app.post('/api/admin/pm/projects/:pid/units/assign', auth, assignUnits);
  // Whole project on one job: every active unit on the job's project goes on the job, given to the crew already on it.
  // Units already on the job are updated, not copied; approved units are skipped by the same rules as the register assign.
  app.post('/api/admin/visits/:id/units/all', auth, (req, res) => {
    if (!require('./roles').canRunOperations(roleOf(req))) return res.status(403).json({ error: 'Only an owner, manager or supervisor can assign units.' });
    const v = db.prepare('SELECT * FROM visits WHERE id=?').get(Number(req.params.id) || -1);
    if (!v) return res.status(404).json({ error: 'Job not found.' });
    if (!v.project_id) return res.status(400).json({ error: 'This job is not on a project, so it has no units to put on it.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so units cannot be assigned on it.` });
    const crewIds = db.prepare('SELECT employee_id FROM visit_crew WHERE visit_id=?').all(v.id).map(r => r.employee_id);
    if (!crewIds.length) return res.status(409).json({ error: 'Put crew on this job first, then add the units.' });
    const unitIds = db.prepare('SELECT id FROM project_units WHERE project_id=? AND active=1 ORDER BY id').all(v.project_id).map(r => r.id);
    if (!unitIds.length) return res.status(409).json({ error: 'This project has no units yet. Add them on the project Units tab first.' });
    if (unitIds.length > 200) return res.status(400).json({ error: 'This project has more than 200 units. Put them on the job in batches from the project Units tab.' });
    req.params.pid = String(v.project_id);
    req.body = { visit_id: v.id, employee_ids: crewIds, unit_ids: unitIds };
    return assignUnits(req, res);
  });

  // ---- Billing for finished units. A unit is billed only after the office has approved it (status Done).
  // Owners and managers only. The invoice is a draft: nothing is sent until someone sends it from Invoices.
  const billRole = req => ['owner', 'manager'].includes(roleOf(req));
  const dueDateOf = iso => { const d = new Date(new Date(iso).getTime() + 30 * 864e5); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); };
  const locationOf = r => [r.building, r.floor ? 'Floor ' + r.floor : '', r.area, r.room].filter(Boolean).join(' · ');
  // Price columns and the unit-draft flag. Added on first use, so an older database gets them without a restart.
  const ensureBillingCols = () => {
    const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
    if (!cols('project_units').includes('price')) db.exec('ALTER TABLE project_units ADD COLUMN price REAL');
    const ic = cols('invoices');
    if (ic.length && !ic.includes('unit_billing')) db.exec('ALTER TABLE invoices ADD COLUMN unit_billing INTEGER NOT NULL DEFAULT 0');
  };
  // The price a unit bills at: its own price on the job if set, else the project's default price for that unit.
  const readySql = `SELECT vu.id, vu.unit_number, vu.unit_type, vu.building, vu.floor, vu.area, vu.room, COALESCE(vu.price, pu.price) AS price, vu.completed_at,
      v.id AS job_id, v.title AS job_title, v.date AS job_date,
      (SELECT GROUP_CONCAT(x.name, ', ') FROM (SELECT e.name FROM visit_unit_crew c JOIN employees e ON e.id=c.employee_id WHERE c.visit_unit_id=vu.id ORDER BY e.name) x) AS assigned_to
    FROM visit_units vu JOIN visits v ON v.id=vu.visit_id LEFT JOIN project_units pu ON pu.id=vu.project_unit_id
    WHERE v.project_id=? AND vu.status='Done' AND (vu.invoice_id IS NULL OR vu.invoice_id IN (SELECT id FROM invoices WHERE status='Void'))
    ORDER BY vu.completed_at, vu.id`;
  const unitLine = r => `${r.unit_type || 'Unit'} ${r.unit_number}${locationOf(r) ? ' (' + locationOf(r) + ')' : ''} — ${r.job_title || 'job'}`;
  // The project's auto draft: one unsent invoice holding every approved unit that has a price. Rebuilt from the units each time,
  // so a price change or a new approval shows at once. It is never sent here; the owner sends it from Invoices.
  function syncUnitDraft(pid, req) {
    ensureBillingCols();
    const p = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(pid));
    if (!p) return null;
    const t = now();
    const draft = db.prepare("SELECT * FROM invoices WHERE project_id=? AND unit_billing=1 AND status='Draft' ORDER BY id DESC LIMIT 1").get(p.id);
    const units = db.prepare(`SELECT vu.id, vu.unit_number, vu.unit_type, vu.building, vu.floor, vu.area, vu.room, vu.invoice_id, COALESCE(vu.price, pu.price) AS price_now, v.title AS job_title
      FROM visit_units vu JOIN visits v ON v.id=vu.visit_id LEFT JOIN project_units pu ON pu.id=vu.project_unit_id
      WHERE v.project_id=? AND vu.status='Done' AND (vu.invoice_id IS NULL OR vu.invoice_id=? OR vu.invoice_id IN (SELECT id FROM invoices WHERE status='Void'))`).all(p.id, draft ? draft.id : -1);
    const priced = units.filter(r => Number(r.price_now) > 0);
    if (!priced.length && !draft) return null;
    let id = draft ? draft.id : 0, number = draft ? draft.invoice_number : null;
    db.transaction(() => {
      if (!draft && priced.length) {
        const y = new Date(t).getFullYear();
        const mx = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?').all(`BC-${y}-%`).reduce((m, r) => Math.max(m, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
        number = `BC-${y}-${String(mx + 1).padStart(4, '0')}`;
        const cust = p.customer_id ? db.prepare('SELECT * FROM customers WHERE id=?').get(p.customer_id) : null;
        id = db.prepare("INSERT INTO invoices(invoice_number,project_id,customer_id,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients,unit_billing) VALUES(?,?,?,?,?,?,0,0,?,'Draft',?,'[]',?,1)")
          .run(number, p.id, p.customer_id || null, (cust && cust.name) || p.customer_name || '', (cust && cust.company) || p.company || '', (cust && cust.email) || '',
            dueDateOf(t), t, (cust && cust.billing_emails) || '').lastInsertRowid;
      }
      if (!id) return;
      // Units that are no longer priced come off the draft; the priced ones go on it.
      for (const r of units) if (r.invoice_id === id && !(Number(r.price_now) > 0)) db.prepare('UPDATE visit_units SET invoice_id=NULL, updated_at=? WHERE id=?').run(t, r.id);
      const up = db.prepare('UPDATE visit_units SET invoice_id=?, updated_at=? WHERE id=?');
      for (const r of priced) if (r.invoice_id !== id) up.run(id, t, r.id);
      const lines = priced.map(r => ({ service: unitLine(r), amount: Math.round(Number(r.price_now) * 100) / 100 }));
      const total = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
      if (!lines.length) db.prepare('DELETE FROM invoices WHERE id=? AND status=?').run(id, 'Draft');
      else {
        // Sales tax is added automatically at the configured rate, unless the invoice is marked tax exempt (with a reason).
        const ledger = require('./invoice-ledger');
        ledger.ensureTaxColumn(db);
        const ex = db.prepare('SELECT tax_exempt_reason FROM invoices WHERE id=?').get(id);
        const tax = ex && ex.tax_exempt_reason ? 0 : Math.round(total * ledger.taxRatePct(db)) / 100;
        db.prepare('UPDATE invoices SET line_items=?, amount=?, tax_amount=? WHERE id=?').run(JSON.stringify(lines), total, tax, id);
      }
      if (req) logAction(req, 'updated unit draft', 'invoice', id, `${p.name || 'Project'}: ${lines.length} unit line(s), $${total.toFixed(2)} (draft, not sent)`);
    })();
    return draftSummary(id);
  }
  // What the draft holds now, for the response: number, amount and line count (null when there is no draft).
  function draftSummary(id) {
    if (!id) return null;
    const inv = db.prepare('SELECT id, invoice_number, amount, status, line_items FROM invoices WHERE id=?').get(id);
    return inv ? { invoice_id: inv.id, invoice_number: inv.invoice_number, amount: inv.amount, status: inv.status, units: J(inv.line_items, []).length } : null;
  }
  // Set the price of one unit on a job. Allowed until its invoice is sent: a draft is rebuilt with the new price.
  app.patch('/api/admin/pm/projects/:pid/units/:uid/price', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can set unit prices.' });
    ensureBillingCols();
    const pid = pidOf(req), uid = Number(req.params.uid);
    const vu = db.prepare('SELECT vu.*, v.project_id FROM visit_units vu JOIN visits v ON v.id=vu.visit_id WHERE vu.id=? AND v.project_id=?').get(uid, pid);
    if (!vu) return res.status(404).json({ error: 'Unit not found on this project.' });
    const inv = vu.invoice_id ? db.prepare('SELECT * FROM invoices WHERE id=?').get(vu.invoice_id) : null;
    if (inv && inv.status !== 'Draft') return res.status(409).json({ error: `This unit is on invoice ${inv.invoice_number}, which is already ${String(inv.status).toLowerCase()}. Void or credit it to change the price.` });
    const raw = (req.body || {}).price;
    let price = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      price = Math.round(Number(raw) * 100) / 100;
      if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'Enter a price of $0 or more.' });
    }
    const t = now();
    db.prepare('UPDATE visit_units SET price=?, updated_at=? WHERE id=?').run(price, t, uid);
    logEvent(uid, who(req), 'price set', price == null ? 'back to the project default' : `$${price.toFixed(2)}`);
    const draft = syncUnitDraft(pid, req);
    const now_ = db.prepare('SELECT COALESCE(vu.price, pu.price) AS p, vu.invoice_id FROM visit_units vu LEFT JOIN project_units pu ON pu.id=vu.project_unit_id WHERE vu.id=?').get(uid);
    res.json({ ok: true, price: now_ ? now_.p : null, billed_to: now_ ? now_.invoice_id : null, draft });
  });
  // The project's default price for one register unit. Units on a job with no price of their own bill at it.
  app.patch('/api/admin/pm/project-units/:uid/price', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can set unit prices.' });
    ensureBillingCols();
    const pu = db.prepare('SELECT * FROM project_units WHERE id=? AND active=1').get(Number(req.params.uid));
    if (!pu) return res.status(404).json({ error: 'Unit not found.' });
    const raw = (req.body || {}).price;
    let price = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      price = Math.round(Number(raw) * 100) / 100;
      if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'Enter a price of $0 or more.' });
    }
    db.prepare('UPDATE project_units SET price=?, updated_at=? WHERE id=?').run(price, now(), pu.id);
    logAction(req, 'set unit default price', 'project', pu.project_id, `Unit ${pu.unit_number}: ${price == null ? 'no default' : '$' + price.toFixed(2)}`);
    const draft = syncUnitDraft(pu.project_id, req);
    res.json({ ok: true, price, draft });
  });
  // Approved units with no price: they are on no invoice until the owner enters a price. Shown on Invoices so nothing is missed.
  app.get('/api/admin/units/waiting-price', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can bill units.' });
    ensureBillingCols();
    const units = db.prepare(`SELECT vu.id, vu.unit_number, vu.unit_type, v.id AS job_id, v.title AS job_title, v.date AS job_date, v.project_id, p.name AS project_name
      FROM visit_units vu JOIN visits v ON v.id=vu.visit_id LEFT JOIN project_units pu ON pu.id=vu.project_unit_id LEFT JOIN projects p ON p.id=v.project_id
      WHERE vu.status='Done' AND v.project_id IS NOT NULL AND COALESCE(vu.price, pu.price, 0) <= 0 AND (vu.invoice_id IS NULL OR vu.invoice_id IN (SELECT id FROM invoices WHERE status='Void'))
      ORDER BY v.date, vu.id`).all();
    res.json({ count: units.length, units });
  });
  // Owner or manager: correct the title of a Done job (a done job is otherwise locked). The unit draft is rebuilt so its lines show the new title.
  app.post('/api/admin/visits/:id/correct-title', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can correct a done job.' });
    const v = db.prepare('SELECT * FROM visits WHERE id=?').get(Number(req.params.id));
    if (!v) return res.status(404).json({ error: 'Job not found.' });
    if (v.status !== 'Done') return res.status(409).json({ error: 'Only a done job is corrected this way. Edit an open job normally.' });
    const title = String((req.body || {}).title || '').trim().slice(0, 200);
    if (!title) return res.status(400).json({ error: 'Enter the corrected job title.' });
    if (title === v.title) return res.json({ ok: true, title, draft: null, unchanged: true });
    db.prepare('UPDATE visits SET title=? WHERE id=?').run(title, v.id);
    logAction(req, 'corrected job title', 'visit', v.id, `"${v.title}" → "${title}"`);
    const draft = v.project_id ? syncUnitDraft(v.project_id, req) : null;
    res.json({ ok: true, title, draft });
  });
  // Owner or manager: move an unsent unit draft to the job its units belong to, optionally voiding a duplicate draft for that job.
  // Refused unless every unit on the draft already belongs to the target job, so no unit is moved by this route.
  app.post('/api/admin/invoices/:id/move-project', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can move an invoice.' });
    ensureBillingCols();
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(Number(req.params.id));
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status !== 'Draft' || !inv.unit_billing) return res.status(409).json({ error: 'Only an unsent unit draft can be moved to another job.' });
    const body = req.body || {};
    const pid = Number(body.project_id);
    if (!db.prepare('SELECT id FROM projects WHERE id=?').get(pid)) return res.status(400).json({ error: 'Pick the job to move this draft to.' });
    const strays = db.prepare(`SELECT COUNT(*) n FROM visit_units vu JOIN visits v ON v.id=vu.visit_id WHERE vu.invoice_id=? AND (v.project_id IS NULL OR v.project_id<>?)`).get(inv.id, pid).n;
    if (strays) return res.status(409).json({ error: `${strays} unit(s) on this draft belong to another job, so the draft cannot move.` });
    const voidId = Number(body.void_invoice_id) || 0;
    const dup = voidId ? db.prepare('SELECT * FROM invoices WHERE id=?').get(voidId) : null;
    if (voidId && (!dup || dup.id === inv.id || dup.status !== 'Draft' || !dup.unit_billing || dup.project_id !== pid)) return res.status(409).json({ error: 'The draft to void must be an unsent unit draft for the same job.' });
    db.transaction(() => {
      if (dup) db.prepare("UPDATE invoices SET status='Void' WHERE id=?").run(dup.id);
      db.prepare('UPDATE invoices SET project_id=? WHERE id=?').run(pid, inv.id);
    })();
    logAction(req, 'moved unit draft', 'invoice', inv.id, `${inv.invoice_number} moved to job ${pid}${dup ? `; duplicate draft ${dup.invoice_number} voided` : ''} (draft, not sent)`);
    const draft = syncUnitDraft(pid, req);
    res.json({ ok: true, draft, voided: dup ? dup.invoice_number : null });
  });
  app.get('/api/admin/pm/projects/:pid/unit-billing', auth, (req, res) => {
    ensureBillingCols();
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can bill units.' });
    const pid = pidOf(req);
    const ready = db.prepare(readySql).all(pid).map(r => ({ id: r.id, unit_number: r.unit_number, unit_type: r.unit_type || 'Unit', location: locationOf(r),
      job_id: r.job_id, job_title: r.job_title, job_date: r.job_date, assigned_to: r.assigned_to || null, price: r.price, completed_at: r.completed_at }));
    const billed = db.prepare(`SELECT vu.id, vu.unit_number, vu.unit_type, COALESCE(vu.price, pu.price) AS price, vu.invoice_id, i.invoice_number, i.status AS invoice_status
      FROM visit_units vu JOIN visits v ON v.id=vu.visit_id LEFT JOIN invoices i ON i.id=vu.invoice_id LEFT JOIN project_units pu ON pu.id=vu.project_unit_id
      WHERE v.project_id=? AND vu.invoice_id IS NOT NULL AND (i.status IS NULL OR i.status<>'Void') ORDER BY vu.id`).all(pid);
    res.json({ ready, billed });
  });
  // Bills the ticked finished units on one draft invoice. Each unit is one line, at the price the office enters.
  app.post('/api/admin/pm/projects/:pid/units/invoice', auth, (req, res) => {
    if (!billRole(req)) return res.status(403).json({ error: 'Only an owner or manager can bill units.' });
    const pid = pidOf(req), b = req.body || {};
    const p = db.prepare('SELECT * FROM projects WHERE id=?').get(pid);
    if (!p) return res.status(404).json({ error: 'Project not found.' });
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return res.status(400).json({ error: 'Tick at least one finished unit and enter its price.' });
    if (items.length > 200) return res.status(400).json({ error: 'Bill at most 200 units on one invoice.' });
    const ready = new Map(db.prepare(readySql).all(pid).map(r => [r.id, r]));
    const seen = new Set(), lines = [], billIds = [];
    let total = 0;
    for (const it of items) {
      const id = Number(it.visit_unit_id);
      if (seen.has(id)) return res.status(400).json({ error: 'A unit is ticked twice.' });
      seen.add(id);
      const r = ready.get(id);
      if (!r) return res.status(409).json({ error: 'One of these units is not finished and waiting to be billed. Refresh the list.' });
      const amt = Math.round(Number(it.amount) * 100) / 100;
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: `Enter a price above $0 for unit ${r.unit_number}.` });
      lines.push({ service: unitLine(r), amount: amt });
      billIds.push({ id, amount: amt });
      total = Math.round((total + amt) * 100) / 100;
    }
    const t = now(), y = new Date(t).getFullYear();
    const mx = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?').all(`BC-${y}-%`).reduce((m, r) => Math.max(m, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
    const number = `BC-${y}-${String(mx + 1).padStart(4, '0')}`;
    const cust = p.customer_id ? db.prepare('SELECT * FROM customers WHERE id=?').get(p.customer_id) : null;
    let invId = 0;
    db.transaction(() => {
      invId = db.prepare("INSERT INTO invoices(invoice_number,project_id,customer_id,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients) VALUES(?,?,?,?,?,?,?,0,?,'Draft',?,?,?)")
        .run(number, pid, p.customer_id || null, (cust && cust.name) || p.customer_name || '', (cust && cust.company) || p.company || '', (cust && cust.email) || '',
          total, dueDateOf(t), t, JSON.stringify(lines), (cust && cust.billing_emails) || '').lastInsertRowid;
      // Sales tax at the configured rate, added automatically unless the invoice is marked tax exempt later.
      const ledger = require('./invoice-ledger'); ledger.ensureTaxColumn(db);
      db.prepare('UPDATE invoices SET tax_amount=? WHERE id=?').run(Math.round(total * ledger.taxRatePct(db)) / 100, invId);
      const up = db.prepare('UPDATE visit_units SET invoice_id=?, price=?, updated_at=? WHERE id=?');
      for (const x of billIds) { up.run(invId, x.amount, t, x.id); logEvent(x.id, who(req), 'billed', `invoice ${number}: $${x.amount.toFixed(2)}`); }
    })();
    logAction(req, 'created invoice', 'invoice', invId, `${p.name || 'Project'}: ${lines.length} unit line(s), $${total.toFixed(2)} (draft, not sent)`);
    res.status(201).json({ invoice_id: invId, invoice_number: number, amount: total, units: lines.length });
  });
  app.post('/api/admin/pm/projects/:pid/units', auth, (req, res) => {
    const r = addProjectUnit(pidOf(req), fieldsOf(req.body || {}));
    if (r.error) return res.status(r.status).json({ error: r.error });
    logAction(req, 'added project unit', 'project', pidOf(req), `Unit ${r.row.unit_number}`);
    res.status(201).json({ unit: pView(r.row) });
  });
  // Bulk add: one unit per line, columns separated by |: Building | Floor | Unit | Type | Area | Room | Detail
  // Example: "Building A | 2 | 201 | Apartment | | | 2 Bed / 2 Bath". Lines that already exist are skipped.
  app.post('/api/admin/pm/projects/:pid/units/bulk', auth, (req, res) => {
    const lines = String((req.body || {}).text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!lines.length) return res.status(400).json({ error: 'Paste at least one unit, one per line.' });
    if (lines.length > 500) return res.status(400).json({ error: 'Import at most 500 units at a time.' });
    const pid = pidOf(req), out = { added: 0, skipped: [], errors: [] };
    lines.forEach((line, i) => {
      const c = line.split('|').map(s => s.trim());
      const f = fieldsOf({ building: c[0], floor: c[1], unit_number: c[2], unit_type: c[3] || 'Apartment', area: c[4], room: c[5], unit_detail: c[6] });
      if (!f.unit_number) return out.errors.push(`Line ${i + 1}: the unit number is missing.`);
      const r = addProjectUnit(pid, f);
      if (r.error) out.skipped.push(`Line ${i + 1}: ${r.error}`); else out.added++;
    });
    logAction(req, 'imported project units', 'project', pid, `${out.added} added, ${out.skipped.length} skipped`);
    res.json(out);
  });
  // Edit a register unit, or take it off the list (active = false). A unit with work on a job cannot be removed.
  // Everything about one unit in one place: its details, every job it was on (who worked it, what was done, what is left),
  // its photos, its history, and any inspection that names it. Photos carry their file so they can be opened.
  app.get('/api/admin/pm/project-units/:uid/detail', auth, (req, res) => {
    const u = db.prepare('SELECT * FROM project_units WHERE id=?').get(Number(req.params.uid));
    if (!u) return res.status(404).json({ error: 'Unit not found.' });
    const proj = db.prepare('SELECT id, name, status, site_address FROM projects WHERE id=?').get(u.project_id) || null;
    const fileOf = id => { try { return db.prepare('SELECT file_url, file_name FROM documents WHERE id=?').get(id) || {}; } catch { return {}; } };
    const jobs = db.prepare(`SELECT vu.id, vu.visit_id, v.title AS job_title, v.date AS job_date, v.status AS job_status, v.review_status AS job_review
      FROM visit_units vu JOIN visits v ON v.id=vu.visit_id WHERE vu.project_unit_id=? ORDER BY v.date DESC, vu.id DESC LIMIT 100`).all(u.id)
      .map(row => {
        const vu = db.prepare('SELECT * FROM visit_units WHERE id=?').get(row.id);
        const view = unitView(vu);
        const crew = db.prepare('SELECT e.name FROM visit_crew vc JOIN employees e ON e.id=vc.employee_id WHERE vc.visit_id=?').all(row.visit_id).map(r => r.name);
        const assigned_to = assigneesOf(vu.id).map(a => a.name).join(', ') || null;
        return { ...view, photos: view.photos.map(ph => ({ ...ph, ...fileOf(ph.id) })), assigned_to, price: vu.price == null ? null : vu.price, invoice_id: vu.invoice_id || null,
          job: { id: row.visit_id, title: row.job_title, date: row.job_date, status: row.job_status, review_status: row.job_review }, crew,
          left_to_do: [...view.progress.before_missing.map(a => `Before photo: ${a}`), ...view.progress.after_missing.map(a => `After photo: ${a}`),
            ...view.checklist.filter(x => !x.done).map(x => `Checklist: ${x.text || x.title || ''}`), ...(view.review_note ? [`Office note: ${view.review_note}`] : [])] };
      });
    let inspections = [];
    try { inspections = db.prepare('SELECT id, area, date, status, passed, score FROM inspections WHERE project_id=? AND area LIKE ? ORDER BY date DESC LIMIT 50').all(u.project_id, `%${u.unit_number}%`); } catch { inspections = []; }
    res.json({ unit: u, project: proj, jobs, inspections });
  });
  // Attach a project's loose photos to their units. The title says where a photo belongs ("Before – Unit 210 · Kitchen"):
  // it goes to that unit on the project's latest job, with its stage and area. Photos that name no unit are listed, never guessed.
  // Preview first (apply false); apply true writes the links.
  app.post('/api/admin/projects/:id/photos/link', auth, (req, res) => {
    if (!require('./roles').canRunOperations(roleOf(req))) return res.status(403).json({ error: 'Only an owner, manager or supervisor can link photos to units.' });
    const pid = Number(req.params.id);
    const apply = (req.body || {}).apply === true;
    const loose = db.prepare("SELECT id, title FROM documents WHERE project_id=? AND kind='Photos' AND unit_id IS NULL ORDER BY id").all(pid);
    const plan = [], unmatched = [];
    for (const d of loose) {
      const m = String(d.title || '').match(/^\s*(Before|After|During)\s*[–-]\s*Unit\s+(\S+)\s*[·•-]?\s*(.*)$/i);
      if (!m) { unmatched.push({ id: d.id, title: d.title, reason: 'The title does not name a unit' }); continue; }
      const stage = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(), num = m[2].trim(), area = m[3].trim() || null;
      const pu = db.prepare('SELECT id FROM project_units WHERE project_id=? AND active=1 AND lower(unit_number)=lower(?) ORDER BY id LIMIT 1').get(pid, num);
      if (!pu) { unmatched.push({ id: d.id, title: d.title, reason: `No unit ${num} on this project` }); continue; }
      const vu = db.prepare('SELECT vu.id FROM visit_units vu JOIN visits v ON v.id=vu.visit_id WHERE vu.project_unit_id=? AND v.project_id=? ORDER BY v.date DESC, vu.id DESC LIMIT 1').get(pu.id, pid);
      if (!vu) { unmatched.push({ id: d.id, title: d.title, reason: `Unit ${num} is not on a job yet` }); continue; }
      plan.push({ document_id: d.id, visit_unit_id: vu.id, unit: num, stage, area, title: d.title });
    }
    if (apply && plan.length) {
      const up = db.prepare('UPDATE documents SET unit_id=?, unit_stage=?, unit_area=? WHERE id=?');
      db.transaction(() => { for (const x of plan) up.run(x.visit_unit_id, x.stage, x.area, x.document_id); })();
      logAction(req, 'linked photos to units', 'project', pid, `${plan.length} photo(s) linked to units; ${unmatched.length} not matched`);
    }
    res.json({ applied: apply && plan.length > 0, linked: plan.length, unmatched_count: unmatched.length, plan: plan.slice(0, 500), unmatched: unmatched.slice(0, 200) });
  });
  app.patch('/api/admin/pm/project-units/:uid', auth, (req, res) => {
    const u = db.prepare('SELECT * FROM project_units WHERE id=?').get(Number(req.params.uid));
    if (!u) return res.status(404).json({ error: 'Unit not found.' });
    const b = req.body || {};
    if (b.active === false) {
      if (db.prepare('SELECT 1 FROM visit_units WHERE project_unit_id=? LIMIT 1').get(u.id)) return res.status(409).json({ error: 'This unit has work on a job, so it cannot be removed. Keep it on the list.' });
      db.prepare('UPDATE project_units SET active=0, updated_at=? WHERE id=?').run(now(), u.id);
      return res.json({ unit: pView(db.prepare('SELECT * FROM project_units WHERE id=?').get(u.id)) });
    }
    const f = { ...fieldsOf({ ...pView(u), ...b }) };
    const key = projectKey(f);
    const clash = db.prepare('SELECT 1 FROM project_units WHERE project_id=? AND location_key=? AND id<>?').get(u.project_id, key, u.id);
    if (clash) return res.status(409).json({ error: 'Another unit in this project already has these details.' });
    db.prepare('UPDATE project_units SET location_key=?, unit_type=?, building=?, floor=?, area=?, room=?, unit_number=?, phase=?, unit_detail=?, notes=?, active=1, updated_at=? WHERE id=?')
      .run(key, f.unit_type, f.building || null, f.floor || null, f.area || null, f.room || null, f.unit_number, f.phase || null, f.unit_detail || null, f.notes || null, now(), u.id);
    res.json({ unit: pView(db.prepare('SELECT * FROM project_units WHERE id=?').get(u.id)) });
  });

  const hasUnits = vid => !!db.prepare('SELECT 1 FROM visit_units WHERE visit_id=? LIMIT 1').get(Number(vid));
  return { unitsForVisit, unitView, countsFor, crewViewOf, checkUnitPhoto, recordUnitPhoto, visitUnitsBlock, hasUnits, projectUnitsFor, UNIT_TYPES, AREAS, AREAS_REQUIRED, STAGES };
};

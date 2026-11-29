// Crew unit workstation: apartment, multifamily and commercial jobs are worked unit by unit.
// Each unit keeps its own location, checklist, before / during / after photos, status and review.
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

module.exports = function mountCrewUnits(app, { db, auth, logAction, who, now, J, clean, crewAuth, assigned }) {
  db.exec(`CREATE TABLE IF NOT EXISTS visit_units(
    id INTEGER PRIMARY KEY AUTOINCREMENT, visit_id INTEGER NOT NULL, location_key TEXT NOT NULL,
    unit_number TEXT NOT NULL, building TEXT, floor TEXT, phase TEXT, unit_type TEXT, notes TEXT,
    status TEXT NOT NULL DEFAULT 'In progress', checklist TEXT NOT NULL DEFAULT '[]',
    submitted_at TEXT, reviewed_by TEXT, review_note TEXT, completed_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(visit_id, location_key))`);
  db.exec('CREATE INDEX IF NOT EXISTS visit_units_visit ON visit_units(visit_id)');
  // Photos carry the unit, the area inside it and the stage. Added at startup; the documents table is created elsewhere.
  try {
    const cols = db.prepare('PRAGMA table_info(documents)').all().map(c => c.name);
    for (const [c, t] of [['unit_id', 'INTEGER'], ['unit_area', 'TEXT'], ['unit_stage', 'TEXT']]) if (!cols.includes(c)) db.exec(`ALTER TABLE documents ADD COLUMN ${c} ${t}`);
  } catch { /* documents table not created yet; the first photo upload adds the columns */ }

  const locKey = (b, f, n) => [b, f, n].map(x => String(x || '').trim().toLowerCase()).join('|');
  const unitOf = (vid, uid) => db.prepare('SELECT * FROM visit_units WHERE visit_id=? AND id=?').get(Number(vid), Number(uid));
  const visitOf = id => db.prepare('SELECT * FROM visits WHERE id=?').get(Number(id));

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
    };
  }
  function unitView(u) {
    return { id: u.id, unit_number: u.unit_number, building: u.building || '', floor: u.floor || '', phase: u.phase || '', unit_type: u.unit_type || '',
      notes: u.notes || '', status: u.status, checklist: J(u.checklist, []), submitted_at: u.submitted_at || null,
      review_note: u.review_note || null, reviewed_by: u.reviewed_by || null, completed_at: u.completed_at || null,
      progress: progressOf(u), areas: { required: AREAS_REQUIRED, optional: AREAS_OPTIONAL } };
  }
  const unitsForVisit = vid => db.prepare('SELECT * FROM visit_units WHERE visit_id=? ORDER BY building, floor, unit_number').all(Number(vid)).map(unitView);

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

  // Add a unit to a job, or update its location details. The checklist is copied from the job's checklist.
  app.post(crewPaths('/units'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so units can no longer be added.` });
    const b = req.body || {};
    const number = clean(b.unit_number, 20), building = clean(b.building, 60), floor = clean(b.floor, 20);
    if (!number) return res.status(400).json({ error: 'Enter the unit number first.' });
    const key = locKey(building, floor, number), t = now();
    const existing = db.prepare('SELECT * FROM visit_units WHERE visit_id=? AND location_key=?').get(v.id, key);
    const fields = { phase: clean(b.phase, 40) || null, unit_type: clean(b.unit_type, 60) || null, notes: clean(b.notes, 1000) || null };
    if (existing) {
      if (existing.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
      db.prepare('UPDATE visit_units SET phase=?, unit_type=?, notes=?, updated_at=? WHERE id=?').run(fields.phase, fields.unit_type, fields.notes, t, existing.id);
      return res.json({ unit: unitView(unitOf(v.id, existing.id)) });
    }
    const template = J(v.checklist, []).map(x => ({ text: x.text || x.title || '', done: false }));
    const id = db.prepare(`INSERT INTO visit_units(visit_id,location_key,unit_number,building,floor,phase,unit_type,notes,status,checklist,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.id, key, number, building || null, floor || null, fields.phase, fields.unit_type, fields.notes, 'In progress', JSON.stringify(template), t, t).lastInsertRowid;
    db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)").run(e.name, 'added unit', 'visit', v.id, `${v.title}: unit ${number}`, t);
    res.status(201).json({ unit: unitView(unitOf(v.id, id)) });
  });

  // Tick or untick one checklist item of a unit. Blocked until the required BEFORE photos are on file.
  app.post(crewPaths('/units/:uid/checklist'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be recorded on it.` });
    const u = unitOf(v.id, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (u.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
    if (u.status === 'Submitted') return res.status(409).json({ error: 'This unit is with the office. It opens for changes only if the office sends it back.' });
    const p = progressOf(u);
    if (p.before_missing.length) return res.status(409).json({ error: `Take the required before photos first: ${p.before_missing.join(', ')}.` });
    const list = J(u.checklist, []), i = Number((req.body || {}).index);
    if (!list[i]) return res.status(400).json({ error: 'Unknown checklist item.' });
    list[i] = { ...list[i], done: !!req.body.done, by: e.name, at: now() };
    const status = u.status === 'Correction' ? 'In progress' : u.status;
    db.prepare('UPDATE visit_units SET checklist=?, status=?, updated_at=? WHERE id=?').run(JSON.stringify(list), status, now(), u.id);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });

  // Send one unit to the office. Needs the checklist done and the required after photos on file.
  app.post(crewPaths('/units/:uid/submit'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const v = assigned(e, req.params.vid); if (!v) return res.status(404).json({ error: 'This job is not assigned to you.' });
    if (OPEN_VISIT.includes(v.status)) return res.status(409).json({ error: `This job is ${v.status.toLowerCase()}, so nothing more can be recorded on it.` });
    const u = unitOf(v.id, req.params.uid); if (!u) return res.status(404).json({ error: 'That unit is not on this job.' });
    if (['Submitted', 'Done'].includes(u.status)) return res.status(409).json({ error: u.status === 'Done' ? 'This unit is already approved.' : 'This unit is already with the office.' });
    const p = progressOf(u);
    if (p.before_missing.length) return res.status(409).json({ error: `Take the required before photos first: ${p.before_missing.join(', ')}.` });
    if (p.checklist_open) return res.status(409).json({ error: `${p.checklist_open} checklist item(s) on this unit are not done yet.` });
    if (p.after_missing.length) return res.status(409).json({ error: `Take the required after photos first: ${p.after_missing.join(', ')}.` });
    const t = now();
    db.prepare("UPDATE visit_units SET status='Submitted', submitted_at=?, review_note=NULL, updated_at=? WHERE id=?").run(t, t, u.id);
    db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)").run(e.name, 'submitted unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}`, t);
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });

  // Photo check for a unit photo, run by the photo upload route before the files are stored.
  // Returns { error } or { unit, area, stage }.
  function checkUnitPhoto(v, body) {
    const uid = Number((body || {}).unit_id), area = clean((body || {}).area, 40), stage = clean((body || {}).stage, 20);
    if (!uid) return { error: 'Choose the unit first, then take the photo.' };
    if (!AREAS.includes(area)) return { error: 'Choose the area this photo is of.' };
    if (!STAGES.includes(stage)) return { error: 'Choose Before, During or After.' };
    const u = unitOf(v.id, uid); if (!u) return { error: 'That unit is not on this job.' };
    if (u.status === 'Done') return { error: 'This unit is already approved, so photos can no longer be added to it.' };
    if (u.status === 'Submitted') return { error: 'This unit is with the office. It opens for changes only if the office sends it back.' };
    return { unit: u, area, stage };
  }
  // Called after a unit photo is stored: a returned unit goes back to work, and the photo is tied to the unit.
  function recordUnitPhoto(u, area, stage) {
    if (u.status === 'Correction') db.prepare("UPDATE visit_units SET status='In progress', updated_at=? WHERE id=?").run(now(), u.id);
    return { title: `${stage} – Unit ${u.unit_number} · ${area}`, unit_id: u.id, unit_area: area, unit_stage: stage };
  }
  // ---- Office ----
  // Units of one job, with their progress and review state.
  app.get('/api/admin/visits/:id/units', auth, (req, res) => {
    const v = visitOf(req.params.id); if (!v) return res.status(404).json({ error: 'Job not found.' });
    res.json({ units: unitsForVisit(v.id) });
  });
  // Approve a unit (it leaves the active list and stays in history) or return it to the correction queue with a note.
  app.post('/api/admin/visits/:id/units/:uid/review', auth, (req, res) => {
    const v = visitOf(req.params.id); if (!v) return res.status(404).json({ error: 'Job not found.' });
    const u = unitOf(v.id, req.params.uid); if (!u) return res.status(404).json({ error: 'Unit not found on this job.' });
    const decision = String((req.body || {}).decision || '');
    const t = now(), by = who(req);
    if (decision === 'approve') {
      if (u.status !== 'Submitted') return res.status(409).json({ error: 'Only a unit the crew has sent to the office can be approved.' });
      db.prepare("UPDATE visit_units SET status='Done', completed_at=?, reviewed_by=?, review_note=NULL, updated_at=? WHERE id=?").run(t, by, t, u.id);
      logAction(req, 'approved unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}`);
    } else if (decision === 'return') {
      const note = clean((req.body || {}).note, 500);
      if (!note) return res.status(400).json({ error: 'Say what needs correcting before returning the unit.' });
      if (u.status !== 'Submitted' && u.status !== 'Done') return res.status(409).json({ error: 'Only a unit the crew has sent to the office can be returned.' });
      if (u.status === 'Done') return res.status(409).json({ error: 'This unit is already approved.' });
      db.prepare("UPDATE visit_units SET status='Correction', review_note=?, reviewed_by=?, updated_at=? WHERE id=?").run(note, by, t, u.id);
      logAction(req, 'returned unit', 'visit', v.id, `${v.title}: unit ${u.unit_number}: ${note}`);
    } else return res.status(400).json({ error: 'Decision must be approve or return.' });
    res.json({ unit: unitView(unitOf(v.id, u.id)) });
  });
  // Office view across jobs: every unit in a date range, grouped by building, floor, phase and unit.
  app.get('/api/admin/units', auth, (req, res) => {
    const from = clean(req.query.from, 10) || '1900-01-01', to = clean(req.query.to, 10) || '2999-12-31';
    const rows = db.prepare(`SELECT u.*, v.title visit_title, v.date visit_date, v.status visit_status FROM visit_units u JOIN visits v ON v.id=u.visit_id
      WHERE v.date BETWEEN ? AND ? ORDER BY v.date, u.building, u.floor, u.unit_number`).all(from, to);
    const counts = {};
    const units = rows.map(r => { const view = unitView(r); counts[view.status] = (counts[view.status] || 0) + 1; return { ...view, visit_id: r.visit_id, visit_title: r.visit_title, visit_date: r.visit_date, visit_status: r.visit_status }; });
    res.json({ from, to, counts, units });
  });

  const hasUnits = vid => !!db.prepare('SELECT 1 FROM visit_units WHERE visit_id=? LIMIT 1').get(Number(vid));
  return { unitsForVisit, unitView, checkUnitPhoto, recordUnitPhoto, visitUnitsBlock, hasUnits, AREAS, AREAS_REQUIRED, STAGES };
};

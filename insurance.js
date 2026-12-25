const { schedInterval } = require('./sched-guard');
// Certificate directory: the company's own insurance (general liability, workers' comp, auto, umbrella, bond)
// and subcontractor certificates, with expiry status so an expired policy is caught before a bid or a job.
// Owners and managers only (see the access rules in server.js).
const TYPES = ['general_liability', 'workers_comp', 'auto', 'umbrella', 'bond', 'subcontractor', 'other'];
const DAY = 24 * 60 * 60 * 1000;
const INS_LABELS = { general_liability: 'General liability', workers_comp: 'Workers\u2019 comp', auto: 'Auto', umbrella: 'Umbrella', bond: 'Bond', subcontractor: 'Subcontractor', other: 'Other' };

// Days from today until the expiry date (negative once it has passed). Null when there is no date.
function daysUntil(expires, today = new Date()) {
  if (!expires) return null;
  const end = Date.parse(expires + 'T00:00:00Z');
  if (Number.isNaN(end)) return null;
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((end - t) / DAY);
}

// 'expired' | 'expiring' (within 30 days) | 'ok' | 'no_date'
function status(expires, today = new Date()) {
  const d = daysUntil(expires, today);
  if (d === null) return 'no_date';
  if (d < 0) return 'expired';
  if (d <= 30) return 'expiring';
  return 'ok';
}

module.exports = (app, { db, auth, logAction, clean, adminEmail, getMailer }) => {
  db.exec(`CREATE TABLE IF NOT EXISTS insurance_certificates(
    id INTEGER PRIMARY KEY AUTOINCREMENT, holder TEXT NOT NULL, kind TEXT NOT NULL, carrier TEXT,
    policy_no TEXT, expires_on TEXT, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  try { db.exec('ALTER TABLE insurance_certificates ADD COLUMN alerted_status TEXT'); } catch (e) { /* column already exists */ }
  // Approval: a certificate counts for attaching and for sending only once an owner or manager has approved it.
  for (const col of ["approval_status TEXT NOT NULL DEFAULT 'Pending'", 'approval_at TEXT', 'approval_by TEXT', 'approval_note TEXT']) { try { db.exec('ALTER TABLE insurance_certificates ADD COLUMN ' + col); } catch (e) { /* column already exists */ } }
  // An estimate is final once it has gone to the customer (any status after Ready).
  const FINAL_ESTIMATE = ['Sent', 'Viewed', 'Approved', 'Declined', 'Expired', 'Withdrawn'];

  // Emails the owner once for each certificate that becomes expiring or expired (not again until the status changes).
  async function checkExpiry() {
    const today = new Date();
    const rows = db.prepare('SELECT * FROM insurance_certificates WHERE expires_on IS NOT NULL').all();
    const due = rows.map(r => ({ r, st: status(r.expires_on, today) }))
      .filter(x => (x.st === 'expiring' || x.st === 'expired') && x.r.alerted_status !== x.st);
    if (!due.length) return { checked: rows.length, sent: 0 };
    const to = String(process.env.NOTIFY_EMAIL || adminEmail || '');
    const m = getMailer && getMailer();
    if (!m || !to) return { checked: rows.length, sent: 0, skipped: !to ? 'no recipient configured' : 'email not configured' };
    const lines = due.map(({ r, st }) => (st === 'expired' ? 'EXPIRED: ' : 'Expires within 30 days: ') + r.holder + ' (' + (INS_LABELS[r.kind] || r.kind) + ') until ' + r.expires_on + (r.carrier ? ' · ' + r.carrier : ''));
    try {
      await m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || adminEmail, to,
        subject: 'Insurance: ' + due.length + ' certificate' + (due.length === 1 ? '' : 's') + ' need attention',
        text: lines.join('\n') + '\n\nReview them in the admin portal under Insurance.' });
    } catch (e) { return { checked: rows.length, sent: 0, error: e.message }; }
    const upd = db.prepare('UPDATE insurance_certificates SET alerted_status=? WHERE id=?');
    for (const { r, st } of due) upd.run(st, r.id);
    return { checked: rows.length, sent: due.length };
  }

  app.post('/api/admin/insurance/check-expiry', auth, async (req, res) => {
    const out = await checkExpiry();
    logAction(req, 'checked', 'insurance', null, 'expiry check: ' + (out.sent || 0) + ' alert(s) sent');
    res.json(out);
  });

  if (!process.env.DISABLE_SCHEDULER) {
    const timer = schedInterval(() => { checkExpiry().catch(e => console.error('insurance check:', e.message)); }, Number(process.env.INSURANCE_SWEEP_MS || 6 * 60 * 60 * 1000));
    timer.unref && timer.unref();
    setTimeout(() => { checkExpiry().catch(() => {}); }, 120000).unref?.();
  }

  // ---- Certificates attached to an estimate or proposal, and the insurance a client requires ----
  try { db.exec('ALTER TABLE estimates ADD COLUMN required_insurance TEXT'); } catch (e) { /* already there */ }
  db.exec('CREATE TABLE IF NOT EXISTS estimate_certificates(estimate_id INTEGER NOT NULL, certificate_id INTEGER NOT NULL, PRIMARY KEY(estimate_id, certificate_id))');
  const KIND_LABEL = { general_liability: 'General liability', workers_comp: 'Workers comp', auto: 'Auto', umbrella: 'Umbrella', bond: 'Bond', subcontractor: 'Subcontractor', other: 'Other' };
  const requiredOf = est => { try { const v = JSON.parse((est && est.required_insurance) || '[]'); return Array.isArray(v) ? v.filter(t => TYPES.includes(t)) : []; } catch { return []; } };
  const attachedOf = id => db.prepare('SELECT c.* FROM estimate_certificates ec JOIN insurance_certificates c ON c.id = ec.certificate_id WHERE ec.estimate_id=? ORDER BY c.expires_on IS NULL, c.expires_on').all(id).map(r => ({ ...r, status: status(r.expires_on) }));
  // Requirements the attached certificates do not meet. A certificate counts only when it has an expiry date and is not expired.
  const gapsFor = id => {
    const est = db.prepare('SELECT required_insurance FROM estimates WHERE id=?').get(id);
    if (!est) return [];
    const good = attachedOf(id).filter(c => c.approval_status === 'Approved' && (c.status === 'ok' || c.status === 'expiring'));
    return requiredOf(est).filter(t => !good.some(c => c.kind === t)).map(t => KIND_LABEL[t] || t);
  };
  module.exports.requirementGaps = id => gapsFor(Number(id));
  module.exports.attachedFor = id => attachedOf(Number(id));
  module.exports.KIND_LABEL = KIND_LABEL;

  // Office staff see certificates only for an estimate whose job they are assigned to (crew on a visit for that job).
  const staffAssignedTo = (estId, email) => !!db.prepare('SELECT 1 FROM estimates e JOIN contracts c ON c.estimate_id=e.id JOIN projects p ON p.contract_id=c.id JOIN visits v ON v.project_id=p.id JOIN visit_crew vc ON vc.visit_id=v.id JOIN employees em ON em.id=vc.employee_id WHERE e.id=? AND lower(em.email)=? LIMIT 1').get(estId, String(email || '').toLowerCase());
  app.get('/api/admin/estimates/:id/insurance', auth, (req, res) => {
    const id = Number(req.params.id);
    const est = db.prepare('SELECT id, status, required_insurance FROM estimates WHERE id=?').get(id);
    if (!est) return res.status(404).json({ error: 'Estimate not found.' });
    if (req.bcRole === 'staff' && !staffAssignedTo(id, req.user && req.user.email)) return res.status(403).json({ error: 'Certificates are shown only for jobs you are assigned to.' });
    const attached = attachedOf(id);
    res.json({ required: requiredOf(est), estimate_status: est.status, attached: req.bcRole === 'sales' ? attached.map(c => ({ id: c.id, holder: c.holder, kind: c.kind, expires_on: c.expires_on, status: c.status, approval_status: c.approval_status })) : attached, missing: gapsFor(id) });
  });
  app.put('/api/admin/estimates/:id/insurance', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!db.prepare('SELECT id FROM estimates WHERE id=?').get(id)) return res.status(404).json({ error: 'Estimate not found.' });
    const want = [...new Set(Array.isArray((req.body || {}).required) ? req.body.required : [])];
    const bad = want.filter(t => !TYPES.includes(t));
    if (bad.length) return res.status(400).json({ error: 'Unknown insurance type: ' + bad.join(', ') + '.' });
    db.prepare('UPDATE estimates SET required_insurance=? WHERE id=?').run(JSON.stringify(want), id);
    logAction(req, 'set insurance requirements', 'estimate', id, want.join(', ') || 'none');
    res.json({ ok: true, missing: gapsFor(id) });
  });
  app.post('/api/admin/estimates/:id/insurance/:certId', auth, (req, res) => {
    const id = Number(req.params.id), cid = Number(req.params.certId);
    if (!db.prepare('SELECT id FROM estimates WHERE id=?').get(id)) return res.status(404).json({ error: 'Estimate not found.' });
    const cert = db.prepare('SELECT * FROM insurance_certificates WHERE id=?').get(cid);
    if (!cert) return res.status(404).json({ error: 'Certificate not found.' });
    if (cert.approval_status !== 'Approved') return res.status(409).json({ error: cert.approval_status === 'Rejected' ? 'This certificate was rejected. Only an approved, current certificate can be attached.' : 'Only an approved certificate can be attached. A manager or owner approves certificates first.' });
    if (!['ok', 'expiring'].includes(status(cert.expires_on))) return res.status(409).json({ error: 'Only a current certificate can be attached: one with an expiry date that has not passed.' });
    db.prepare('INSERT OR IGNORE INTO estimate_certificates(estimate_id, certificate_id) VALUES(?,?)').run(id, cid);
    logAction(req, 'attached certificate', 'estimate', id, 'certificate #' + cid);
    res.json({ ok: true, missing: gapsFor(id) });
  });
  app.delete('/api/admin/estimates/:id/insurance/:certId', auth, (req, res) => {
    const id = Number(req.params.id), cid = Number(req.params.certId);
    const est = db.prepare('SELECT id, status FROM estimates WHERE id=?').get(id);
    if (!est) return res.status(404).json({ error: 'Estimate not found.' });
    // Sales may detach a certificate only before the estimate is final. Managers and owners can always detach.
    if (req.bcRole === 'sales' && FINAL_ESTIMATE.includes(est.status)) return res.status(409).json({ error: 'This estimate is final, so its certificates cannot be changed. Ask a manager.' });
    db.prepare('DELETE FROM estimate_certificates WHERE estimate_id=? AND certificate_id=?').run(id, cid);
    logAction(req, 'removed certificate', 'estimate', id, 'certificate #' + cid + ' from estimate #' + id + ' (' + est.status + ')');
    res.json({ ok: true, missing: gapsFor(id) });
  });

  app.get('/api/admin/insurance/approved', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM insurance_certificates WHERE expires_on IS NOT NULL ORDER BY expires_on, holder').all().map(r => ({ ...r, status: status(r.expires_on) }));
    res.json(rows.filter(r => r.approval_status === 'Approved' && (r.status === 'ok' || r.status === 'expiring')).map(r => ({ id: r.id, holder: r.holder, kind: r.kind, expires_on: r.expires_on, status: r.status, approval_status: r.approval_status })));
  });
  app.get('/api/admin/insurance', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM insurance_certificates ORDER BY expires_on IS NULL, expires_on, holder').all();
    res.json(rows.map(r => ({ ...r, status: status(r.expires_on) })));
  });

  app.post('/api/admin/insurance', auth, (req, res) => {
    const b = req.body || {};
    const holder = clean(b.holder, 200), kind = String(b.kind || '');
    const expires = b.expires_on ? String(b.expires_on).slice(0, 10) : '';
    if (!holder) return res.status(400).json({ error: 'Name the policy holder or subcontractor.' });
    if (!TYPES.includes(kind)) return res.status(400).json({ error: 'Choose a certificate type: ' + TYPES.join(', ') + '.' });
    if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(expires + 'T00:00:00Z')))) {
      return res.status(400).json({ error: 'The expiry date must be a valid date (YYYY-MM-DD).' });
    }
    const now = new Date().toISOString();
    const info = db.prepare('INSERT INTO insurance_certificates(holder,kind,carrier,policy_no,expires_on,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(holder, kind, clean(b.carrier, 200), clean(b.policy_no, 100), expires || null, clean(b.notes, 1000), now, now);
    logAction(req, 'added', 'insurance', info.lastInsertRowid, `${holder} ${kind}`);
    res.json({ ok: true, id: info.lastInsertRowid });
  });

  // Owners and managers approve or reject a certificate. An expired one cannot be approved; a rejection needs a reason.
  const decide = (req, res, next) => {
    const r = db.prepare('SELECT * FROM insurance_certificates WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Certificate not found.' });
    req.cert = r; req.decidedAt = new Date().toISOString(); req.decidedBy = String((req.user && req.user.email) || '');
    return next();
  };
  app.post('/api/admin/insurance/:id/approve', auth, decide, (req, res) => {
    const r = req.cert, now = req.decidedAt, by = req.decidedBy;
    if (status(r.expires_on) === 'expired') return res.status(409).json({ error: 'An expired certificate cannot be approved. Ask for a renewed certificate.' });
    db.prepare("UPDATE insurance_certificates SET approval_status='Approved', approval_at=?, approval_by=?, approval_note=NULL, updated_at=? WHERE id=?").run(now, by, now, r.id);
    logAction(req, 'approved certificate', 'insurance', r.id, `${r.holder} ${r.kind}`);
    res.json({ ok: true });
  });
  app.post('/api/admin/insurance/:id/reject', auth, decide, (req, res) => {
    const r = req.cert, now = req.decidedAt, by = req.decidedBy;
    const note = clean((req.body || {}).note, 500);
    if (!note) return res.status(400).json({ error: 'Say why the certificate is rejected.' });
    db.prepare("UPDATE insurance_certificates SET approval_status='Rejected', approval_at=?, approval_by=?, approval_note=?, updated_at=? WHERE id=?").run(now, by, note, now, r.id);
    logAction(req, 'rejected certificate', 'insurance', r.id, `${r.holder} ${r.kind}: ${note}`);
    res.json({ ok: true });
  });
  app.delete('/api/admin/insurance/:id', auth, (req, res) => {
    const r = db.prepare('SELECT * FROM insurance_certificates WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Certificate not found.' });
    db.prepare('DELETE FROM insurance_certificates WHERE id=?').run(r.id);
    logAction(req, 'removed', 'insurance', r.id, `${r.holder} ${r.kind}`);
    res.json({ ok: true });
  });
};
module.exports.status = status;
module.exports.daysUntil = daysUntil;
module.exports.TYPES = TYPES;

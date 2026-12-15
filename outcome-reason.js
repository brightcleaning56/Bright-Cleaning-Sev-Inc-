'use strict';
// Records the reason an estimate was won, lost or left open. This is the only write in the sales-learning area; the
// learning module itself (sales-learning.js) stays read-only. Owner and manager only, as the other sales routes.
const { OUTCOME_REASONS, outcomeKind } = require('./sales-learning');

// Adds the outcome columns to estimates if missing.
function ensureOutcomeColumns(db) {
  for (const col of ['outcome_reason TEXT', 'outcome_note TEXT', 'outcome_by TEXT', 'outcome_at TEXT']) {
    try { db.exec('ALTER TABLE estimates ADD COLUMN ' + col); } catch { /* already there */ }
  }
}

function mount(app, { db, auth, handle }) {
  ensureOutcomeColumns(db);
  // Records why an estimate was won, lost or left open. The reason must belong to that outcome's list.
  app.post('/api/admin/sales/estimates/:id/outcome-reason', auth, (req, res) => handle(res, () => {
    const id = Number(req.params.id);
    const est = db.prepare('SELECT id, status FROM estimates WHERE id=?').get(id);
    if (!est) return res.status(404).json({ error: 'Estimate not found.' });
    const kind = outcomeKind(est.status);
    if (!kind) return res.status(409).json({ error: 'A reason can be recorded once a proposal is won, lost or open. This one is ' + est.status + '.' });
    const b = req.body || {};
    const reason = String(b.reason || '').trim();
    if (!OUTCOME_REASONS[kind].includes(reason)) return res.status(400).json({ error: 'Pick a reason from the list for a ' + kind + ' proposal.', options: OUTCOME_REASONS[kind] });
    const note = String(b.note || '').trim().slice(0, 500);
    const who = (req.user && req.user.email) || 'owner';
    const at = new Date().toISOString();
    db.prepare('UPDATE estimates SET outcome_reason=?, outcome_note=?, outcome_by=?, outcome_at=? WHERE id=?').run(reason, note || null, who, at, id);
    try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(who, 'recorded outcome reason', 'estimate', id, reason + (note ? ': ' + note : ''), at); } catch { /* audit is best effort */ }
    res.json({ ok: true, status: est.status, reason, note: note || null });
  }));
  app.get('/api/admin/sales/outcome-reasons', auth, (req, res) => res.json({ options: OUTCOME_REASONS, angles: require('./leadlog').ANGLES }));
}

module.exports = mount;

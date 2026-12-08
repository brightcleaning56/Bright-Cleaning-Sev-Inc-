// Change orders: a price change on a contract, signed or not. The contract value only changes when the change is approved,
// by the client through the link, or by staff who record a phone, email or owner approval. Invoices sent before the change
// are not touched; drafts and new invoices bill from the new contract value. Only owners and managers can create, approve or cancel.
const crypto = require('crypto');

module.exports = function mountChangeOrders(app, ctx) {
  const { db, auth, logAction, clean, roleOf } = ctx;
  const now = () => new Date().toISOString();
  const who = req => (req.user && req.user.email) || 'admin';
  const canMoney = req => ['owner', 'manager'].includes(roleOf(who(req)));
  const money = v => Math.round(Number(v) * 100) / 100;
  const APPROVAL_METHODS = ['phone', 'email', 'owner'];

  db.exec(`
  CREATE TABLE IF NOT EXISTS change_orders(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER NOT NULL, previous_value REAL NOT NULL, new_value REAL NOT NULL,
    delta REAL NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Pending', token TEXT UNIQUE, approval_method TEXT, approved_by TEXT, approval_note TEXT,
    approved_at TEXT, recorded_by TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS change_orders_contract ON change_orders(contract_id);
  `);

  const contractFor = id => db.prepare('SELECT * FROM contracts WHERE id=?').get(Number(id));
  const pendingFor = cid => db.prepare("SELECT * FROM change_orders WHERE contract_id=? AND status='Pending'").get(cid);
  const publicView = (r, c) => ({ id: r.id, contract_title: c ? (c.title || 'Contract #' + c.id) : 'Contract', customer_name: c ? c.customer_name || '' : '',
    previous_value: r.previous_value, new_value: r.new_value, delta: r.delta, reason: r.reason, status: r.status, approved_at: r.approved_at });
  // Applies an approved change: the contract takes the new value. Sent invoices are not changed.
  const contractMoved = r => { const cur = db.prepare('SELECT value FROM contracts WHERE id=?').get(r.contract_id); return !cur || Math.round(Number(cur.value) * 100) !== Math.round(Number(r.previous_value) * 100); };
  const applyApproval = (r, actor, detail) => {
    const cur = db.prepare('SELECT value FROM contracts WHERE id=?').get(r.contract_id);
    if (!cur || Math.round(Number(cur.value) * 100) !== Math.round(Number(r.previous_value) * 100)) throw new Error('The contract price changed after this change order was made. Cancel it and create a new one.');
    const t = now();
    db.prepare("UPDATE change_orders SET status='Approved', approved_at=?, updated_at=? WHERE id=?").run(t, t, r.id);
    db.prepare('UPDATE contracts SET value=? WHERE id=?').run(r.new_value, r.contract_id);
    logAction(actor, 'approved change order', 'contract', r.contract_id, `${detail}: contract value ${r.previous_value.toFixed(2)} → ${r.new_value.toFixed(2)} (${r.reason})`);
  };

  // ---- Create: owner or manager. One pending change per contract at a time. ----
  app.post('/api/admin/contracts/:id/change-orders', auth, (req, res) => {
    if (!canMoney(req)) return res.status(403).json({ error: 'Only an owner or manager can change a contract price.' });
    const c = contractFor(req.params.id);
    if (!c) return res.status(404).json({ error: 'Contract not found.' });
    const b = req.body || {};
    const next = Number(b.new_value);
    if (!Number.isFinite(next) || next < 0) return res.status(400).json({ error: 'Enter the new contract price, $0 or more.' });
    const reason = clean(b.reason, 500);
    if (!reason) return res.status(400).json({ error: 'Say why the price is changing. The customer sees this.' });
    if (pendingFor(c.id)) return res.status(409).json({ error: 'A change order is already waiting for approval on this contract. Approve or cancel it first.' });
    const prev = money(c.value), nv = money(next);
    if (nv === prev) return res.status(400).json({ error: 'The new price is the same as the contract price.' });
    const t = now();
    const id = db.prepare("INSERT INTO change_orders(contract_id,previous_value,new_value,delta,reason,status,token,created_by,created_at,updated_at) VALUES(?,?,?,?,?,'Pending',?,?,?,?)")
      .run(c.id, prev, nv, money(nv - prev), reason, crypto.randomBytes(16).toString('hex'), who(req), t, t).lastInsertRowid;
    logAction(req, 'created change order', 'contract', c.id, `${prev.toFixed(2)} → ${nv.toFixed(2)} (${reason})`);
    res.status(201).json({ change_order_id: id });
  });

  // ---- List for a contract (staff). The client link is included for pending changes only. ----
  app.get('/api/admin/contracts/:id/change-orders', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM change_orders WHERE contract_id=? ORDER BY id DESC').all(Number(req.params.id));
    res.json({ change_orders: rows.map(r => ({ ...r, token: undefined, approve_url: r.status === 'Pending' && r.token ? `/change-order/${r.token}` : null })) });
  });

  // ---- Approval recorded by staff: phone, email or owner ----
  app.post('/api/admin/change-orders/:id/approve', auth, (req, res) => {
    if (!canMoney(req)) return res.status(403).json({ error: 'Only an owner or manager can record a change order approval.' });
    const r = db.prepare('SELECT * FROM change_orders WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Change order not found.' });
    if (r.status !== 'Pending') return res.status(409).json({ error: 'This change order is already ' + r.status.toLowerCase() + '.' });
    if (contractMoved(r)) return res.status(409).json({ error: 'The contract price changed after this change order was made. Cancel it and create a new one.' });
    const b = req.body || {};
    const method = String(b.method || '');
    if (!APPROVAL_METHODS.includes(method)) return res.status(400).json({ error: 'Choose how the approval was given: phone, email, or owner.' });
    // An "owner" approval is recorded only by the owner signed in, not by a manager typing the owner's name.
    if (method === 'owner' && roleOf(who(req)) !== 'owner') return res.status(403).json({ error: 'Only the owner can record an owner approval.' });
    const by = clean(b.by, 200);
    if (!by) return res.status(400).json({ error: 'Say who gave the approval.' });
    const t = now();
    db.prepare('UPDATE change_orders SET approval_method=?, approved_by=?, approval_note=?, recorded_by=?, updated_at=? WHERE id=?')
      .run(method, by, clean(b.note, 500) || null, who(req), t, r.id);
    applyApproval({ ...r, approved_by: by }, req, `${method} approval from ${by}, recorded by ${who(req)}`);
    res.json({ ok: true, status: 'Approved', contract_value: money(r.new_value) });
  });

  // ---- Correct how an approved change was recorded (owner only). The price is not changed; the method, the approver and a note are.
  // Every correction keeps the old values in the log.
  app.post('/api/admin/change-orders/:id/correct-approval', auth, (req, res) => {
    if (roleOf(who(req)) !== 'owner') return res.status(403).json({ error: 'Only the owner can correct how a change was approved.' });
    const r = db.prepare('SELECT * FROM change_orders WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Change order not found.' });
    if (r.status !== 'Approved') return res.status(409).json({ error: 'Only an approved change order can be corrected.' });
    const b = req.body || {};
    const method = String(b.method || '');
    if (!APPROVAL_METHODS.includes(method)) return res.status(400).json({ error: 'Choose how the approval was given: phone, email, or owner.' });
    const by = clean(b.by, 200);
    if (!by) return res.status(400).json({ error: 'Say who gave the approval.' });
    const note = clean(b.note, 500) || null;
    const before = `${r.approval_method || 'none'} by ${r.approved_by || 'nobody'}`;
    db.prepare('UPDATE change_orders SET approval_method=?, approved_by=?, approval_note=?, recorded_by=?, updated_at=? WHERE id=?')
      .run(method, by, note, who(req), now(), r.id);
    logAction(req, 'corrected change order approval', 'contract', r.contract_id, `change order ${r.id}: was ${before}; now ${method} by ${by}${note ? ' (' + note + ')' : ''}. Price not changed.`);
    res.json({ ok: true, approval_method: method, approved_by: by });
  });

  // ---- Cancel a pending change (owner or manager) ----
  app.post('/api/admin/change-orders/:id/cancel', auth, (req, res) => {
    if (!canMoney(req)) return res.status(403).json({ error: 'Only an owner or manager can cancel a change order.' });
    const r = db.prepare('SELECT * FROM change_orders WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Change order not found.' });
    if (r.status !== 'Pending') return res.status(409).json({ error: 'Only a pending change order can be cancelled.' });
    db.prepare("UPDATE change_orders SET status='Cancelled', updated_at=? WHERE id=?").run(now(), r.id);
    logAction(req, 'cancelled change order', 'contract', r.contract_id, `${r.previous_value.toFixed(2)} → ${r.new_value.toFixed(2)}`);
    res.json({ ok: true, status: 'Cancelled' });
  });

  // ---- Client link (public; the token is the only key) ----
  app.get('/change-order/:token', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'change-order.html')));
  app.get('/api/change-orders/:token', (req, res) => {
    const r = db.prepare('SELECT * FROM change_orders WHERE token=?').get(String(req.params.token || ''));
    if (!r) return res.status(404).json({ error: 'Not found.' });
    res.json({ change_order: publicView(r, contractFor(r.contract_id)) });
  });
  app.post('/api/change-orders/:token/approve', (req, res) => {
    const r = db.prepare('SELECT * FROM change_orders WHERE token=?').get(String(req.params.token || ''));
    if (!r) return res.status(404).json({ error: 'Not found.' });
    if (r.status !== 'Pending') return res.status(409).json({ error: 'This change order is already ' + r.status.toLowerCase() + '.' });
    if (contractMoved(r)) return res.status(409).json({ error: 'The contract price changed after this change order was made. Cancel it and create a new one.' });
    const name = clean((req.body || {}).name, 200);
    if (!name) return res.status(400).json({ error: 'Type your name to approve.' });
    db.prepare("UPDATE change_orders SET approval_method='link', approved_by=?, updated_at=? WHERE id=?").run(name, now(), r.id);
    applyApproval({ ...r, approved_by: name }, { user: { email: 'client-link' } }, `approved through the link by ${name}`);
    res.json({ ok: true, status: 'Approved' });
  });
};

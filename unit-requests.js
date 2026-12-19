// Unit requests: a client picks units on a project (or a property) for a touch-up, move-in or move-out.
// Each request becomes its own project (one request = one project). Each unit is priced from the rate card,
// adjusted by unit condition and build condition, and can be changed with a recorded reason.
// Approval is either a link the client opens, or staff recording the approval taken by phone, email or owner.
const crypto = require('crypto');

const SERVICES = ['Touch-up', 'Move-in', 'Move-out'];
const CONDITIONS = ['Light', 'Moderate', 'Heavy'];
const APPROVAL_METHODS = ['link', 'phone', 'email', 'owner'];
// Starting rates. These are placeholders until the owner sets the real ones on the rate card.
// Bedroom tiers: a unit whose room says how many bedrooms it has is priced from its tier instead of the base. Other units use the base.
const DEFAULT_BEDROOM_RATES = { 'Move-in': { 1: 70, 2: 90, 3: 120 } };
// A room that says "2 Bedrooms" / "3BR" gives that count. A room that is just one digit ("1") is taken as the bedroom count too.
const bedroomsOf = u => { const room = String((u && u.room) || '').trim(); if (/^[1-9]$/.test(room)) return Number(room); const m = String(room + ' ' + ((u && u.unit_detail) || '')).match(/(\d+)\s*(?:bed|bd|br)/i); return m ? Number(m[1]) : null; };
const DEFAULT_RATES = {
  'Touch-up': { base: 120, unit_moderate: 40, unit_heavy: 90, build_moderate: 30, build_heavy: 60 },
  'Move-in': { base: 180, unit_moderate: 40, unit_heavy: 90, build_moderate: 30, build_heavy: 60 },
  'Move-out': { base: 220, unit_moderate: 40, unit_heavy: 90, build_moderate: 30, build_heavy: 60 },
};

module.exports = function mountUnitRequests(app, ctx) {
  const { db, auth, logAction, clean, roleOf } = ctx;
  const now = () => new Date().toISOString();
  const who = req => (req.user && req.user.email) || 'admin';
  const canRun = req => ['owner', 'manager', 'supervisor'].includes(roleOf(who(req)));
  const canRate = req => ['owner', 'manager'].includes(roleOf(who(req)));
  const money = v => Math.round(Number(v) * 100) / 100;
  const isAmount = v => Number.isFinite(Number(v)) && Number(v) >= 0;

  db.exec(`
  CREATE TABLE IF NOT EXISTS unit_bedroom_seed(id INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS unit_bedroom_rates(service TEXT NOT NULL, bedrooms INTEGER NOT NULL, base REAL NOT NULL DEFAULT 0, updated_by TEXT, updated_at TEXT, PRIMARY KEY(service, bedrooms));
  CREATE TABLE IF NOT EXISTS unit_rates(service TEXT PRIMARY KEY, base REAL NOT NULL DEFAULT 0, unit_moderate REAL NOT NULL DEFAULT 0, unit_heavy REAL NOT NULL DEFAULT 0,
    build_moderate REAL NOT NULL DEFAULT 0, build_heavy REAL NOT NULL DEFAULT 0, updated_by TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS unit_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, source_project_id INTEGER NOT NULL, request_project_id INTEGER,
    customer_id INTEGER, project_unit_id INTEGER NOT NULL, unit_label TEXT, service TEXT NOT NULL, unit_condition TEXT NOT NULL DEFAULT 'Light',
    build_condition TEXT NOT NULL DEFAULT 'Light', rate_amount REAL NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0, amount_reason TEXT,
    status TEXT NOT NULL DEFAULT 'Quoted', token TEXT UNIQUE, approval_method TEXT, approved_by TEXT, approval_note TEXT, approved_at TEXT,
    recorded_by TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS unit_requests_source ON unit_requests(source_project_id);
  `);
  for (const [service, r] of Object.entries(DEFAULT_RATES)) {
    db.prepare('INSERT OR IGNORE INTO unit_rates(service,base,unit_moderate,unit_heavy,build_moderate,build_heavy,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(service, r.base, r.unit_moderate, r.unit_heavy, r.build_moderate, r.build_heavy, now());
  }

  const rateFor = service => db.prepare('SELECT * FROM unit_rates WHERE service=?').get(service);
  const surcharge = (c, moderate, heavy) => (c === 'Heavy' ? heavy : c === 'Moderate' ? moderate : 0);
  // Price = base for the service + surcharge for the unit's condition + surcharge for the build's condition.
  const priceFor = (service, unitCond, buildCond, bedrooms) => {
    const r = rateFor(service); if (!r) return 0;
    const tier = bedrooms ? db.prepare('SELECT base FROM unit_bedroom_rates WHERE service=? AND bedrooms=?').get(service, bedrooms) : null;
    return money((tier ? tier.base : r.base) + surcharge(unitCond, r.unit_moderate, r.unit_heavy) + surcharge(buildCond, r.build_moderate, r.build_heavy));
  };
  // Invoice for a request project: its approved units become the invoice lines. It is rebuilt as units are approved,
  // until the invoice is sent (a sent invoice is never changed here). The customer's billing emails are copied on.
  const dueDateFor = iso => { const d = new Date(new Date(iso).getTime() + 30 * 864e5); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); };
  // Every approved unit is billed exactly once. Units not yet on an invoice go on the draft (refreshed), or on a new draft when the
  // earlier invoice has been sent or voided. Each request row records the invoice it is on.
  try { db.exec('ALTER TABLE unit_requests ADD COLUMN invoice_id INTEGER'); } catch (e) { /* already there */ }
  const invoiceForRequest = (pid, actor) => {
    const rows = db.prepare("SELECT * FROM unit_requests WHERE request_project_id=? AND status='Approved' ORDER BY id").all(pid);
    if (!rows.length) return null;
    const proj = db.prepare('SELECT * FROM projects WHERE id=?').get(pid);
    if (!proj) return null;
    const existing = proj.billing_invoice_id ? db.prepare('SELECT * FROM invoices WHERE id=?').get(proj.billing_invoice_id) : null;
    const unbilled = rows.filter(r => !r.invoice_id);
    if (existing && existing.status === 'Draft') {
      // Only units on this draft or not yet on any invoice: units already billed on an earlier (sent) invoice are never billed again.
      const onDraft = rows.filter(r => !r.invoice_id || r.invoice_id === existing.id);
      const lines = onDraft.map(r => ({ service: `${r.service} — ${r.unit_label || 'unit'}`, amount: money(r.amount) }));
      const total = money(lines.reduce((t, l) => t + l.amount, 0));
      db.prepare('UPDATE invoices SET amount=?, line_items=?, reviewed_by=NULL, reviewed_at=NULL WHERE id=?').run(total, JSON.stringify(lines), existing.id);
      db.prepare("UPDATE unit_requests SET invoice_id=? WHERE request_project_id=? AND status='Approved' AND (invoice_id IS NULL OR invoice_id=?)").run(existing.id, pid, existing.id);
      return existing.id;
    }
    if (!unbilled.length) return existing ? existing.id : null;
    // Sent or voided invoice, or none yet: bill the units not yet on an invoice.
    const lines = unbilled.map(r => ({ service: `${r.service} — ${r.unit_label || 'unit'}`, amount: money(r.amount) }));
    const total = money(lines.reduce((t, l) => t + l.amount, 0));
    const cust = proj.customer_id ? db.prepare('SELECT * FROM customers WHERE id=?').get(proj.customer_id) : null;
    const t = now(), y = new Date().getFullYear();
    const mx = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?').all(`BC-${y}-%`).reduce((m, r) => Math.max(m, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
    const id = db.prepare("INSERT INTO invoices(invoice_number,project_id,customer_id,customer_name,company,email,amount,paid_amount,due_date,status,created_at,line_items,recipients) VALUES(?,?,?,?,?,?,?,0,?,'Draft',?,?,?)")
      .run(`BC-${y}-${String(mx + 1).padStart(4, '0')}`, pid, proj.customer_id || null, (cust && cust.name) || proj.customer_name || '', (cust && cust.company) || proj.company || '', (cust && cust.email) || '', total, dueDateFor(t), t, JSON.stringify(lines), (cust && cust.billing_emails) || '').lastInsertRowid;
    // Sales tax at the configured rate, added automatically unless the invoice is marked tax exempt later.
    const ledger = require('./invoice-ledger'); ledger.ensureTaxColumn(db);
    db.prepare('UPDATE invoices SET tax_amount=? WHERE id=?').run(Math.round(total * ledger.taxRatePct(db)) / 100, id);
    db.prepare('UPDATE unit_requests SET invoice_id=? WHERE id IN ('+ unbilled.map(() => '?').join(',') + ')').run(id, ...unbilled.map(r => r.id));
    db.prepare('UPDATE projects SET billing_invoice_id=? WHERE id=?').run(id, pid);
    logAction(actor, 'created invoice', 'invoice', id, `${proj.name}: ${lines.length} unit line(s), $${total.toFixed(2)}`);
    return id;
  };
  const publicView = r => ({ id: r.id, service: r.service, unit: r.unit_label, unit_condition: r.unit_condition, build_condition: r.build_condition, amount: r.amount, status: r.status, approved_at: r.approved_at });

  // ---- Rate card ----
  app.get('/api/admin/unit-rates', auth, (req, res) => res.json({ rates: db.prepare('SELECT * FROM unit_rates ORDER BY service').all(), bedroom_tiers: db.prepare('SELECT service, bedrooms, base FROM unit_bedroom_rates ORDER BY service, bedrooms').all(), services: SERVICES, conditions: CONDITIONS }));
  // Seeded once. A later change to a tier (even removing it) is kept across restarts.
  if (!db.prepare('SELECT id FROM unit_bedroom_seed').get()) {
  for (const [service, tiers] of Object.entries(DEFAULT_BEDROOM_RATES)) for (const [n, amt] of Object.entries(tiers)) db.prepare('INSERT OR IGNORE INTO unit_bedroom_rates(service,bedrooms,base,updated_at) VALUES(?,?,?,?)').run(service, Number(n), amt, now());
  db.prepare('INSERT INTO unit_bedroom_seed(id) VALUES(1)').run();
  }
  // Owner or manager sets the bedroom tiers for one service: { tiers: { "1": 70, "2": 90, "3": 120 } }. A tier of 0 or blank removes it.
  app.put('/api/admin/unit-rates/:service/bedrooms', auth, (req, res) => {
    if (!canRate(req)) return res.status(403).json({ error: 'Only an owner or manager can change the rate card.' });
    const service = String(req.params.service || '');
    if (!SERVICES.includes(service)) return res.status(404).json({ error: 'Unknown service.' });
    const tiers = (req.body && req.body.tiers) || {};
    for (const [n, amt] of Object.entries(tiers)) {
      const bed = Number(n);
      if (!Number.isInteger(bed) || bed < 1 || bed > 9) return res.status(400).json({ error: 'Bedroom tiers are for 1 to 9 bedrooms.' });
      if (amt !== '' && amt !== null && !isAmount(amt)) return res.status(400).json({ error: 'Each tier must be an amount of $0 or more.' });
    }
    for (const [n, amt] of Object.entries(tiers)) {
      const bed = Number(n);
      if (amt === '' || amt === null || Number(amt) === 0) db.prepare('DELETE FROM unit_bedroom_rates WHERE service=? AND bedrooms=?').run(service, bed);
      else db.prepare('INSERT INTO unit_bedroom_rates(service,bedrooms,base,updated_by,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(service,bedrooms) DO UPDATE SET base=excluded.base, updated_by=excluded.updated_by, updated_at=excluded.updated_at').run(service, bed, money(amt), who(req), now());
    }
    res.json({ ok: true, bedroom_tiers: db.prepare('SELECT service, bedrooms, base FROM unit_bedroom_rates WHERE service=? ORDER BY bedrooms').all(service) });
  });
  app.put('/api/admin/unit-rates/:service', auth, (req, res) => {
    if (!canRate(req)) return res.status(403).json({ error: 'Only an owner or manager can change the rate card.' });
    const service = String(req.params.service || '');
    if (!SERVICES.includes(service)) return res.status(404).json({ error: 'Unknown service.' });
    const b = req.body || {}, keys = ['base', 'unit_moderate', 'unit_heavy', 'build_moderate', 'build_heavy'];
    const cur = rateFor(service);
    for (const k of keys) if (k in b && !isAmount(b[k])) return res.status(400).json({ error: `${k} must be an amount of $0 or more.` });
    const next = Object.fromEntries(keys.map(k => [k, k in b ? money(b[k]) : cur[k]]));
    db.prepare('UPDATE unit_rates SET base=?,unit_moderate=?,unit_heavy=?,build_moderate=?,build_heavy=?,updated_by=?,updated_at=? WHERE service=?')
      .run(next.base, next.unit_moderate, next.unit_heavy, next.build_moderate, next.build_heavy, who(req), now(), service);
    logAction(req, 'changed rate card', 'unit_rate', 0, `${service}: ${keys.map(k => `${k} ${cur[k]} → ${next[k]}`).join(', ')}`);
    res.json({ rate: rateFor(service) });
  });

  // ---- Create a request: one new project for the selected units ----
  app.post('/api/admin/unit-requests', auth, (req, res) => {
    if (!canRun(req)) return res.status(403).json({ error: 'Only an owner, manager or supervisor can create a unit request.' });
    const b = req.body || {};
    const src = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(b.source_project_id));
    if (!src) return res.status(404).json({ error: 'Project not found.' });
    const service = String(b.service || '');
    if (!SERVICES.includes(service)) return res.status(400).json({ error: 'Choose Touch-up, Move-in or Move-out.' });
    const unitCond = b.unit_condition || 'Light', buildCond = b.build_condition || 'Light';
    if (!CONDITIONS.includes(unitCond) || !CONDITIONS.includes(buildCond)) return res.status(400).json({ error: 'Conditions must be Light, Moderate or Heavy.' });
    const ids = [...new Set((Array.isArray(b.project_unit_ids) ? b.project_unit_ids : []).map(Number).filter(Number.isFinite))];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one unit.' });
    if (ids.length > 200) return res.status(400).json({ error: 'Select up to 200 units in one request.' });
    const units = ids.map(id => db.prepare('SELECT * FROM project_units WHERE id=? AND project_id=? AND active=1').get(id, src.id));
    if (units.some(u => !u)) return res.status(400).json({ error: 'Every selected unit must be an active unit on this project.' });
    // Price overrides: a changed amount needs a reason.
    const over = new Map((Array.isArray(b.amounts) ? b.amounts : []).map(x => [Number(x.project_unit_id), x]));
    for (const u of units) {
      const x = over.get(u.id); if (!x) continue;
      if (!isAmount(x.amount)) return res.status(400).json({ error: `The amount for unit ${u.unit_number} must be $0 or more.` });
      if (money(x.amount) !== priceFor(service, unitCond, buildCond, bedroomsOf(u)) && !canRate(req)) return res.status(403).json({ error: 'Only an owner or manager can change a unit price.' });
      if (money(x.amount) !== priceFor(service, unitCond, buildCond, bedroomsOf(u)) && !clean(x.reason, 300)) return res.status(400).json({ error: `Give a reason for changing the price of unit ${u.unit_number}.` });
    }
    const t = now();
    const name = clean(b.name, 200) || `${service}: ${src.name || 'project'} (${units.length} unit${units.length === 1 ? '' : 's'})`;
    const pid = db.prepare("INSERT INTO projects(customer_id,customer_name,company,name,site_address,status,progress,property_id,created_at,updated_at) VALUES(?,?,?,?,?,'Planning',0,?,?,?)")
      .run(src.customer_id || null, src.customer_name || '', src.company || '', name, src.site_address || '', src.property_id || null, t, t).lastInsertRowid;
    const rows = [];
    for (const u of units) {
      const rate = priceFor(service, unitCond, buildCond, bedroomsOf(u));
      const x = over.get(u.id);
      const amount = x && isAmount(x.amount) ? money(x.amount) : rate;
      const label = [u.unit_type, u.unit_number, u.floor && `floor ${u.floor}`, u.area].filter(Boolean).join(' ');
      const rid = db.prepare('INSERT INTO unit_requests(source_project_id,request_project_id,customer_id,project_unit_id,unit_label,service,unit_condition,build_condition,rate_amount,amount,amount_reason,status,token,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(src.id, pid, src.customer_id || null, u.id, label, service, unitCond, buildCond, rate, amount, x && amount !== rate ? clean(x.reason, 300) : null, 'Quoted', crypto.randomBytes(16).toString('hex'), who(req), t, t).lastInsertRowid;
      rows.push(rid);
    }
    logAction(req, 'created unit request', 'project', pid, `${service} for ${units.length} unit(s) from project #${src.id}; unit ${unitCond}, build ${buildCond}`);
    res.status(201).json({ project_id: pid, request_ids: rows, total: money(db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM unit_requests WHERE request_project_id=?`).get(pid).t) });
  });

  // ---- List requests on a project, or all open ones ----
  app.get('/api/admin/unit-requests', auth, (req, res) => {
    const pid = req.query.source_project_id ? Number(req.query.source_project_id) : null;
    const rows = pid
      ? db.prepare('SELECT * FROM unit_requests WHERE source_project_id=? ORDER BY id').all(pid)
      : db.prepare('SELECT * FROM unit_requests ORDER BY id DESC LIMIT 300').all();
    // Staff get the client's approval link for open requests (the link is the client's only key, so it stays behind the login).
    res.json({ requests: rows.map(r => ({ ...r, token: undefined, approve_url: r.status === 'Quoted' && r.token ? `/unit-approve/${r.token}` : null })) });
  });

  // ---- Change a price or a condition before approval (a changed amount needs a reason) ----
  app.patch('/api/admin/unit-requests/:id', auth, (req, res) => {
    if (!canRun(req)) return res.status(403).json({ error: 'Only an owner, manager or supervisor can change a unit request.' });
    const r = db.prepare('SELECT * FROM unit_requests WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Request not found.' });
    if (r.status !== 'Quoted') return res.status(409).json({ error: 'This request is already approved, so its price is fixed.' });
    const b = req.body || {};
    const unitCond = CONDITIONS.includes(b.unit_condition) ? b.unit_condition : r.unit_condition;
    const buildCond = CONDITIONS.includes(b.build_condition) ? b.build_condition : r.build_condition;
    const pu = r.project_unit_id ? db.prepare('SELECT room, unit_detail FROM project_units WHERE id=?').get(r.project_unit_id) : null;
    const rate = priceFor(r.service, unitCond, buildCond, bedroomsOf(pu));
    let amount = 'amount' in b ? (isAmount(b.amount) ? money(b.amount) : null) : (r.amount_reason ? money(r.amount) : money(rate));
    if (amount === null) return res.status(400).json({ error: 'The amount must be $0 or more.' });
    const reason = clean(b.reason, 300) || (r.amount_reason && !('amount' in b) ? r.amount_reason : null);
    if (amount !== rate && !canRate(req)) return res.status(403).json({ error: 'Only an owner or manager can change a unit price.' });
    if (amount !== rate && !reason) return res.status(400).json({ error: 'Give a reason for a price that differs from the rate card.' });
    const t = now();
    db.prepare('UPDATE unit_requests SET unit_condition=?,build_condition=?,rate_amount=?,amount=?,amount_reason=?,updated_at=? WHERE id=?')
      .run(unitCond, buildCond, rate, amount, amount !== rate ? reason : null, t, r.id);
    logAction(req, 'changed unit request', 'unit_request', r.id, `${r.unit_label}: ${r.amount} → ${amount}${amount !== rate ? ` (${reason})` : ''}; unit ${unitCond}, build ${buildCond}`);
    res.json({ request: { ...db.prepare('SELECT * FROM unit_requests WHERE id=?').get(r.id), token: undefined } });
  });

  // ---- Approval recorded by staff: by phone, email, or the owner ----
  app.post('/api/admin/unit-requests/:id/approve', auth, (req, res) => {
    // Recording an approval creates or changes an invoice, so only the owner and manager can do it (not supervisors).
    if (!['owner', 'manager'].includes(roleOf(who(req)))) return res.status(403).json({ error: 'Only an owner or manager can record an approval, because it creates an invoice.' });
    const r = db.prepare('SELECT * FROM unit_requests WHERE id=?').get(Number(req.params.id));
    if (!r) return res.status(404).json({ error: 'Request not found.' });
    if (r.status !== 'Quoted') return res.status(409).json({ error: 'This request is already approved.' });
    const b = req.body || {};
    const method = String(b.method || '');
    if (!['phone', 'email', 'owner'].includes(method)) return res.status(400).json({ error: 'Choose how the approval was given: phone, email, or owner.' });
    const by = clean(b.by, 200);
    if (!by) return res.status(400).json({ error: method === 'owner' ? 'Say who approved it.' : 'Say who gave the approval on the phone or by email.' });
    const note = clean(b.note, 500) || null;
    const t = now();
    db.prepare("UPDATE unit_requests SET status='Approved', approval_method=?, approved_by=?, approval_note=?, approved_at=?, recorded_by=?, updated_at=? WHERE id=?")
      .run(method, by, note, t, who(req), t, r.id);
    logAction(req, 'approved unit request', 'unit_request', r.id, `${r.unit_label} ${r.service} $${r.amount}: approved by ${by} (${method}), recorded by ${who(req)}${note ? ` — ${note}` : ''}`);
    const invoiceId = invoiceForRequest(r.request_project_id, req);
    res.json({ ok: true, status: 'Approved', invoice_id: invoiceId });
  });

  // ---- Client approval by the link (public, the token is the only key; the page shows only this request) ----
  app.get('/unit-approve/:token', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'unit-approve.html')));
  app.get('/api/unit-requests/:token', (req, res) => {
    const r = db.prepare('SELECT * FROM unit_requests WHERE token=?').get(String(req.params.token || ''));
    if (!r) return res.status(404).json({ error: 'Not found.' });
    res.json({ request: publicView(r) });
  });
  app.post('/api/unit-requests/:token/approve', (req, res) => {
    const r = db.prepare('SELECT * FROM unit_requests WHERE token=?').get(String(req.params.token || ''));
    if (!r) return res.status(404).json({ error: 'Not found.' });
    if (r.status !== 'Quoted') return res.status(409).json({ error: 'This request is already approved.' });
    const name = clean((req.body || {}).name, 200);
    if (!name) return res.status(400).json({ error: 'Type your name to approve.' });
    const t = now();
    db.prepare("UPDATE unit_requests SET status='Approved', approval_method='link', approved_by=?, approved_at=?, updated_at=? WHERE id=?").run(name, t, t, r.id);
    logAction({ user: { email: 'client-link' } }, 'approved unit request', 'unit_request', r.id, `${r.unit_label} ${r.service} $${r.amount}: approved through the link by ${name}`);
    const invoiceId = invoiceForRequest(r.request_project_id, { user: { email: 'client-link' } });
    res.json({ ok: true, status: 'Approved', invoice_id: invoiceId });
  });
};

module.exports.SERVICES = SERVICES;
module.exports.CONDITIONS = CONDITIONS;

// Admin back-office routes added in the admin upgrade.
// Mounted from server.js before the static and 404 handlers.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function mountAdminExt(app, ctx) {
  const { db, auth, logAction, clean, num, required, estimateMath, uploadDir, bcrypt, adminEmail, adminHash } = ctx;
  const today = () => require('./bizdate').today();
  const id = req => Number(req.params.id);

  // ---------- Dashboard ----------
  app.get('/api/admin/dashboard', auth, (req, res) => {
    const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
    const in14 = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
    const leadCounts = db.prepare(`SELECT kind, COUNT(*) n, SUM(status='New') fresh, SUM(created_at>=?) week FROM leads GROUP BY kind`).all(weekAgo);
    // Billed = invoices actually sent (Draft and Void are not owed by the customer). Same rule as Reports and Command.
    const fin = db.prepare(`SELECT COALESCE(SUM(amount+COALESCE(tax_amount,0)),0) billed, COALESCE(SUM(paid_amount),0) collected FROM invoices WHERE status NOT IN ('Draft','Void')`).get();
    res.json({
      leads: leadCounts,
      newLeads: db.prepare(`SELECT id,kind,contact_name,company,project_name,created_at FROM leads WHERE status='New' ORDER BY created_at DESC LIMIT 8`).all(),
      awaitingResponse: db.prepare(`SELECT id,customer_name,company,project_name,proposal_total,status,updated_at FROM estimates WHERE status IN ('Sent','Viewed') ORDER BY updated_at DESC LIMIT 8`).all(),
      draftProposals: db.prepare(`SELECT COUNT(*) n FROM estimates WHERE status IN ('Draft','Ready')`).get().n,
      // Command Center project card: active projects (same rule as the Active Projects tile), soonest due first
      activeProjects: db.prepare(`SELECT id,name,customer_name,company,site_address,due_date,status,progress FROM projects WHERE status NOT IN ('Completed','On Hold','Cancelled','Archived') ORDER BY CASE WHEN due_date IS NULL OR due_date='' THEN 1 ELSE 0 END, due_date, id LIMIT 4`).all(),
      dueProjects: db.prepare(`SELECT id,name,customer_name,company,due_date,status,progress FROM projects WHERE status NOT IN ('Completed','On Hold') AND due_date<>'' AND due_date IS NOT NULL AND due_date<=? ORDER BY due_date LIMIT 8`).all(in14),
      overdueInvoices: db.prepare(`SELECT id,invoice_number,customer_name,company,amount,paid_amount,due_date FROM invoices WHERE status NOT IN ('Paid','Void','Draft') AND due_date<>'' AND due_date IS NOT NULL AND due_date<? ORDER BY due_date`).all(today()).map(i => ({ ...i, owed: require('./receivables').invoiceBalance(db, i.id).owed })).filter(i => i.owed > 0.005).slice(0, 8),
      renewals: db.prepare(`SELECT id,title,customer_name,company,end_date,status FROM contracts WHERE status IN ('Active','Renewal Due') AND end_date<>'' AND end_date IS NOT NULL AND end_date<=? ORDER BY end_date LIMIT 8`).all(new Date(Date.now() + 45 * 864e5).toISOString().slice(0, 10)),
      finance: { ...fin, outstanding: Math.max(0, fin.billed - fin.collected) },
      activity: db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT 12`).all()
    });
  });

  // ---------- Leads ----------
  app.delete('/api/admin/leads/:id', auth, (req, res) => {
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(id(req));
    if (!lead) return res.status(404).json({ error: 'Not found' });
    // A lead whose attachment list is damaged must still be deletable: skip the files it cannot read.
    let files = [];
    try { files = JSON.parse(lead.files || '[]'); } catch { files = []; }
    for (const f of Array.isArray(files) ? files : []) {
      const p = path.join(uploadDir, path.basename((f && f.url) || ''));
      try { if (p.startsWith(path.resolve(uploadDir)) && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
    }
    db.prepare('DELETE FROM leads WHERE id=?').run(lead.id);
    logAction(req, 'deleted', 'lead', lead.id, lead.contact_name || '');
    res.json({ ok: true });
  });

  // ---------- Estimates ----------
  const estimateFields = b => ({
    lead_id: num(b.lead_id) || null,
    customer_name: clean(b.customer_name, 180), company: clean(b.company, 200), email: clean(b.email, 254),
    project_name: clean(b.project_name, 200), site_address: clean(b.site_address, 500), scope: clean(b.scope, 10000),
    area_sqft: num(b.area_sqft), production_rate: num(b.production_rate), labor_rate: num(b.labor_rate),
    supplies_cost: num(b.supplies_cost), equipment_cost: num(b.equipment_cost), other_cost: num(b.other_cost),
    overhead_pct: num(b.overhead_pct), margin_pct: num(b.margin_pct), tax_pct: num(b.tax_pct),
    line_items: JSON.stringify(require('./estimating').lineItemsOf(b)),
    terms: clean(b.terms, 5000), expires_on: clean(b.expires_on, 30)
  });

  // A copy of an estimate as a new draft with its own link. The source is not changed.
  const copyEstimate = src => {
    const now = new Date().toISOString();
    const copy = { ...src, status: 'Draft', public_token: crypto.randomBytes(24).toString('hex'), created_at: now, updated_at: now, sent_at: null, viewed_at: null, last_viewed_at: null, view_count: 0, decided_at: null, decision_ip: null, decision_agent: null };
    delete copy.id;
    // A copy starts clean: nothing the customer accepted, signed or chose carries over to the new offer.
    for (const k of ['signed_at', 'signer_name', 'signer_title', 'approved_at', 'approval_fingerprint', 'withdrawn_at', 'withdrawn_by', 'superseded_by', 'decision_ip', 'decision_agent', 'decline_reason', 'selected_option_id']) if (k in copy) copy[k] = null;
    const cols = Object.keys(copy);
    const newId = db.prepare(`INSERT INTO estimates(${cols.join(',')}) VALUES(${cols.map(c => '@' + c).join(',')})`).run(copy).lastInsertRowid;
    // Proposal options (and their lines) come with the copy, with the selected option pointed at its new id.
    const optMap = new Map();
    for (const o of db.prepare('SELECT * FROM estimate_options WHERE estimate_id=? ORDER BY position, id').all(src.id)) {
      const oc = { ...o, estimate_id: newId }; delete oc.id;
      const oCols = Object.keys(oc);
      const nid = db.prepare(`INSERT INTO estimate_options(${oCols.join(',')}) VALUES(${oCols.map(c => '@' + c).join(',')})`).run(oc).lastInsertRowid;
      optMap.set(o.id, nid);
      for (const l of db.prepare('SELECT * FROM estimate_option_lines WHERE option_id=? ORDER BY position, id').all(o.id)) {
        const lc = { ...l, option_id: nid }; delete lc.id;
        const lCols = Object.keys(lc);
        db.prepare(`INSERT INTO estimate_option_lines(${lCols.join(',')}) VALUES(${lCols.map(c => '@' + c).join(',')})`).run(lc);
      }
    }
    if (src.selected_option_id && optMap.has(src.selected_option_id)) db.prepare('UPDATE estimates SET selected_option_id=? WHERE id=?').run(optMap.get(src.selected_option_id), newId);
    return newId;
  };

  app.put('/api/admin/estimates/:id', auth, (req, res) => {
    { const pr = Number((req.body || {}).production_rate); if (pr > 0 && pr < 20) return res.status(400).json({ error: `Production rate is square feet cleaned per labor hour (typically 1,000–3,000). ${pr} looks like a price per square foot — enter the rate in sq ft per hour.` }); }
    const b = req.body || {};
    let e = db.prepare('SELECT * FROM estimates WHERE id=?').get(id(req));
    if (!e) return res.status(404).json({ error: 'Not found' });
    // Tax is automatic on every draft: a draft with the rate left out or blank takes the company sales tax rate.
    // A non-draft keeps its own rate when the field is left out (it is locked once sent anyway).
    if (b.tax_pct === undefined || b.tax_pct === null || b.tax_pct === '') b.tax_pct = e.status === 'Draft' ? require('./invoice-ledger').taxRatePct(db) : e.tax_pct;
    if (['Approved'].includes(e.status)) return res.status(409).json({ error: 'This proposal was approved by the customer. Duplicate it to make changes.' });
    if (e.status === 'Superseded') return res.status(409).json({ error: 'This version was replaced by a newer one. Open the newest version to make changes.' });
    // Checked before any sent version is superseded: a save that fails these must not leave a new draft behind.
    if (!required(b.customer_name) || !required(b.scope)) return res.status(400).json({ error: 'Customer and scope are required.' });
    if (b.email && !require('./ops').isEmail(b.email)) return res.status(400).json({ error: 'Enter a valid customer email address.' });
    { const preErr = require('./scopes').resolveLines(db, { ...b }); if (preErr) return res.status(400).json({ error: preErr }); }
    let revisedFrom = null;
    const FROZEN = ['Sent', 'Viewed', 'Declined', 'Expired', 'Withdrawn', 'Superseded'];
    if (FROZEN.includes(e.status)) {
      const locked = ['proposal_total', 'scope', 'terms', 'tax_pct', 'area_sqft', 'production_rate', 'labor_hours', 'labor_rate', 'use_line_items', 'customer_name', 'email', 'company', 'site_address', 'project_name', 'windows_interior_panes', 'windows_interior_rate', 'windows_exterior_panes', 'windows_exterior_rate', 'windows_cost'];
      const norm = v => v === true ? '1' : v === false ? '0' : (v === null || v === undefined) ? '' : String(v).trim();
      const same = (a, z) => (a !== '' && z !== '' && isFinite(Number(a)) && isFinite(Number(z))) ? Number(a) === Number(z) : norm(a) === norm(z);
      const changed = locked.filter(f => f in b && !(b[f] === '' && f === 'proposal_total') && !same(b[f], e[f]));
      // M2: the line items and expiry date are part of the offer the client received. Compare what would be saved, so an omitted field cannot blank them.
      const { lineItemsOf } = require('./estimating');
      if (JSON.stringify(lineItemsOf({ line_items: e.line_items })) !== JSON.stringify(lineItemsOf(b))) changed.push('line_items');
      if (norm(String(clean(b.expires_on, 30) || '')) !== norm(e.expires_on)) changed.push('expires_on');
      // The client has seen this version, so it is not changed. The edit becomes a new draft version; the sent one is kept as Superseded.
      if (changed.length) {
        const oldId = e.id;
        const newId = copyEstimate(e);
        db.prepare("UPDATE estimates SET status='Superseded', updated_at=? WHERE id=?").run(new Date().toISOString(), oldId);
        logAction(req, 'revised', 'estimate', oldId, `sent version kept; new draft #${newId} with changes to ${changed.join(', ')}`);
        revisedFrom = oldId;
        e = db.prepare('SELECT * FROM estimates WHERE id=?').get(newId);
      }
    }
    if (!required(b.customer_name) || !required(b.scope)) return res.status(400).json({ error: 'Customer and scope are required.' });
    if (b.email && !require('./ops').isEmail(b.email)) return res.status(400).json({ error: 'Enter a valid customer email address.' });
    const scopeErr = require('./scopes').resolveLines(db, b);
    if (scopeErr) return res.status(400).json({ error: scopeErr });
    const m = estimateMath(b);
    // With options, the total is the option price. The estimator form does not carry the options, so its own math must not replace them.
    { const optTotal = require('./proposal-options').currentTotal(db, e.id, b.tax_pct !== undefined ? b.tax_pct : e.tax_pct); if (optTotal !== null) m.proposal_total = optTotal; }
    // A proposal the client has seen keeps its price. Any field left out of the request is priced as zero, which would change the total; refuse that.
    if (FROZEN.includes(e.status) && Math.abs(Number(m.proposal_total) - Number(e.proposal_total || 0)) > 0.005) return res.status(409).json({ error: 'This proposal was already sent, and its price would change. Duplicate the proposal to revise the price.' });
    const f = { ...estimateFields(b), labor_hours: m.labor_hours, labor_cost: m.labor_cost, total_cost: m.total_cost, proposal_total: m.proposal_total, updated_at: new Date().toISOString(), id: e.id };
    db.prepare(`UPDATE estimates SET lead_id=@lead_id,customer_name=@customer_name,company=@company,email=@email,project_name=@project_name,site_address=@site_address,scope=@scope,area_sqft=@area_sqft,production_rate=@production_rate,labor_hours=@labor_hours,labor_rate=@labor_rate,labor_cost=@labor_cost,supplies_cost=@supplies_cost,equipment_cost=@equipment_cost,other_cost=@other_cost,overhead_pct=@overhead_pct,margin_pct=@margin_pct,tax_pct=@tax_pct,total_cost=@total_cost,proposal_total=@proposal_total,line_items=@line_items,terms=@terms,expires_on=@expires_on,updated_at=@updated_at WHERE id=@id`).run(f);
    require('./estimating').saveExtras(db, e.id, b, m);
    logAction(req, 'edited', 'estimate', e.id);
    res.json({ estimate: db.prepare('SELECT * FROM estimates WHERE id=?').get(e.id), revised_from: revisedFrom });
  });

  app.post('/api/admin/estimates/:id/duplicate', auth, (req, res) => {
    const e = db.prepare('SELECT * FROM estimates WHERE id=?').get(id(req));
    if (!e) return res.status(404).json({ error: 'Not found' });
    const now = new Date().toISOString();
    const copy = { ...e, id: undefined, status: 'Draft', public_token: crypto.randomBytes(24).toString('hex'), project_name: (e.project_name || 'Proposal') + ' (copy)', created_at: now, updated_at: now, sent_at: null, viewed_at: null, last_viewed_at: null, view_count: 0, decided_at: null, decision_ip: null, decision_agent: null };
    delete copy.id;
    // A copy starts clean: nothing the customer accepted, signed or chose carries over to the new offer.
    for (const k of ['signed_at', 'signer_name', 'signer_title', 'approved_at', 'approval_fingerprint', 'withdrawn_at', 'withdrawn_by', 'superseded_by', 'decision_ip', 'decision_agent', 'decline_reason', 'selected_option_id']) if (k in copy) copy[k] = null;
    const cols = Object.keys(copy);
    const r = { lastInsertRowid: copyEstimate({ ...e, project_name: copy.project_name }) }; // options and their lines come with the copy
    logAction(req, 'duplicated', 'estimate', r.lastInsertRowid, 'from #' + e.id);
    res.status(201).json({ id: r.lastInsertRowid });
  });

  require('./estimate-archive')(app, { db, auth, logAction }); // proposal archive / restore

  app.delete('/api/admin/estimates/:id', auth, (req, res) => {
    const e = db.prepare('SELECT * FROM estimates WHERE id=?').get(id(req));
    if (!e) return res.status(404).json({ error: 'Not found' });
    if (e.status === 'Approved') return res.status(409).json({ error: 'Approved proposals are kept for your records and can’t be deleted.' });
    db.prepare('DELETE FROM estimates WHERE id=?').run(e.id);
    logAction(req, 'deleted', 'estimate', e.id, e.customer_name);
    res.json({ ok: true });
  });

  // ---------- Contracts / projects / invoices: delete ----------
  for (const table of ['contracts', 'projects', 'invoices']) {
    app.delete(`/api/admin/${table}/:id`, auth, (req, res) => {
      // Audit D-11: only owners/managers delete, and only records with no financial or signed history.
      const em = String((req.user && req.user.email) || '').toLowerCase(), ow = String(process.env.ADMIN_EMAIL || '').toLowerCase();
      const role = ow && em === ow ? 'owner' : ((db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(em) || {}).role || 'staff');
      if (!['owner', 'manager'].includes(role)) return res.status(403).json({ error: 'Only an owner or manager can delete records.' });
      const r = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id(req)); if (!r) return res.status(404).json({ error: 'Not found' });
      if (table === 'contracts' && (r.signature_status === 'Signed' || ['Active', 'Completed'].includes(r.status))) return res.status(409).json({ error: 'A signed or active contract cannot be deleted. Close or archive it instead so its history is kept.' });
      if (table === 'invoices' && (Number(r.paid_amount) > 0 || ['Sent', 'Paid', 'Partially Paid', 'Overdue'].includes(r.status) || r.sent_at)) return res.status(409).json({ error: 'An invoice that was sent or has payments cannot be deleted. Void it instead.' });
      if (table === 'projects' && db.prepare('SELECT COUNT(*) n FROM invoices WHERE project_id=?').get(r.id).n) return res.status(409).json({ error: 'This project has invoices. Archive it instead of deleting.' });
      if (table === 'contracts' && db.prepare('SELECT COUNT(*) n FROM projects WHERE contract_id=?').get(r.id).n) return res.status(409).json({ error: 'A project is linked to this contract. Archive the contract or the project instead of deleting it.' });
      if (table === 'projects') { const kids = ['project_tasks', 'project_costs', 'project_updates', 'project_milestones', 'visits', 'inspections', 'complaints'].filter(t => { try { return db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE project_id=?`).get(r.id).n > 0; } catch { return false; } }); if (kids.length) return res.status(409).json({ error: 'This project still has ' + kids.map(t => t.replace(/_/g, ' ')).join(', ') + '. Archive it instead of deleting so its history is kept.' }); }
      const x = db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id(req));
      if (!x.changes) return res.status(404).json({ error: 'Not found' });
      logAction(req, 'deleted', table.slice(0, -1), id(req));
      res.json({ ok: true });
    });
  }

  // Extra editable fields that the original register routes don't cover.
  app.patch('/api/admin/extra/:table/:id', auth, (req, res) => {
    const EXTRA_FIELDS = { contracts: ['notes'], invoices: ['notes', 'issue_date'] };
    const allowed = Object.prototype.hasOwnProperty.call(EXTRA_FIELDS, req.params.table) ? EXTRA_FIELDS[req.params.table] : null;
    if (!allowed) return res.status(404).json({ error: 'Not found' });
    const keys = allowed.filter(k => Object.prototype.hasOwnProperty.call(req.body || {}, k));
    if (!keys.length) return res.status(400).json({ error: 'Nothing to save.' });
    if (req.params.table === 'invoices' && keys.includes('issue_date')) { const v = String(req.body.issue_date || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) return res.status(400).json({ error: 'Enter the issue date as a real date (YYYY-MM-DD).' }); }
    if (req.params.table === 'invoices' && keys.includes('issue_date')) { const cur = db.prepare('SELECT * FROM invoices WHERE id=?').get(id(req)); if (cur && String(req.body.issue_date || '').slice(0, 10) !== require('./bizdate').invoiceDay(cur) && (cur.sent_at || cur.status !== 'Draft')) return res.status(409).json({ error: 'The issue date is locked once an invoice is sent, because it sets the business day its revenue is reported in. Void it and issue a new invoice instead.' }); }
    if (!db.prepare(`SELECT 1 FROM ${req.params.table} WHERE id=?`).get(id(req))) return res.status(404).json({ error: 'Not found' });
    db.prepare(`UPDATE ${req.params.table} SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => clean(req.body[k], 10000)), id(req));
    logAction(req, `edited ${req.params.table} fields`, req.params.table, id(req), `${keys.join(', ')}${keys.includes('issue_date') ? ` → ${clean(req.body.issue_date, 10)}` : ''}`);
    res.json({ ok: true });
  });

  // ---------- Invoices: record payment ----------
  app.post('/api/admin/invoices/:id/payment', auth, (req, res) => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(id(req));
    if (!inv) return res.status(404).json({ error: 'Not found' });
    const amt = num(req.body && req.body.amount);
    if (!amt) return res.status(400).json({ error: 'Enter a payment amount greater than zero.' });
    if (inv.status === 'Void') return res.status(409).json({ error: 'This invoice is void. Payments cannot be recorded on it.' });
    if (inv.status === 'Draft') return res.status(409).json({ error: 'Send this invoice before recording a payment on it.' });
    // The balance includes sales tax: the invoice is owed amount + tax, the same figure the tie-out and receivables aging use.
    // What is still owed: amount + sales tax, less payments, less credit notes (the receivables rule).
    const balance = Math.round(require('./receivables').invoiceBalance(db, inv.id).owed * 100) / 100;
    if (balance <= 0) return res.status(409).json({ error: 'This invoice is already paid in full.' });
    // Overpayment: the invoice takes what it owes; the excess is held as customer credit (see receivables.holdCredit).
    const over = amt > balance + 0.005 ? Math.round((amt - balance) * 100) / 100 : 0;
    if (over && !inv.customer_id) return res.status(409).json({ error: `That is more than the balance due ($${balance.toFixed(2)}). Link this invoice to a customer record first, so the $${over.toFixed(2)} can be held as customer credit.` });
    const applied = over ? balance : amt;
    const paid = Math.round((Number(inv.paid_amount || 0) + applied) * 100) / 100;
    const status = Math.round((balance - applied) * 100) / 100 <= 0.005 ? 'Paid' : 'Partially Paid';
    // Dated payment record (feeds "collected this month" on the Command Center).
    // Without a date, the payment is dated on the business day, not the UTC day: a payment taken in the evening must not land on tomorrow's report.
    const bizToday = require('./bizdate').today();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.received_on || '')) && req.body.received_on <= bizToday ? req.body.received_on : bizToday;
    // A payment dated in a closed period cannot reach the ledger, so refuse it here rather than leave the invoice paid and the books short.
    let closedThrough = null; try { const c = db.prepare('SELECT MAX(closed_through) m FROM ledger_periods').get(); closedThrough = c && c.m; } catch { closedThrough = null; }
    if (closedThrough && day <= closedThrough) return res.status(409).json({ error: `The books are closed through ${closedThrough}. Record this payment on a date after that.` });
    // The same amount on the same invoice within a minute is a double click or a retry: refuse it rather than record it twice.
    const recent = db.prepare('SELECT id FROM payments WHERE invoice_id=? AND amount=? AND created_at > ? LIMIT 1').get(inv.id, amt, new Date(Date.now() - 60e3).toISOString());
    if (recent) return res.status(409).json({ error: 'The same payment was just recorded on this invoice. If it is a second payment, wait a minute and try again.' });
    const nowIso = new Date().toISOString();
    // The balance update and the payment record are written together, so a crash cannot leave one without the other.
    db.transaction(() => {
      db.prepare('UPDATE invoices SET paid_amount=?,status=? WHERE id=?').run(paid, status, inv.id);
      const payId = Number(db.prepare('INSERT INTO payments(invoice_id,amount,note,received_at,recorded_by,created_at) VALUES(?,?,?,?,?,?)')
        .run(inv.id, applied, clean(req.body.note || '', 300), day + 'T12:00:00.000Z', (req.user && req.user.email) || null, nowIso).lastInsertRowid);
      if (over) require('./receivables').holdCredit(db, { customerId: inv.customer_id, invoiceId: inv.id, paymentId: payId, amount: over, date: day, by: (req.user && req.user.email) || null });
    })();
        { const mk=require('./marketing'); mk.emitLifecycle(db,'payment_received',{leadId:mk.leadForInvoice(db,inv.id),sourceModule:'payments',sourceRecordId:'manual:'+inv.id+':'+nowIso,valueAmount:amt,occurredAt:nowIso}); }
    logAction(req, 'recorded payment', 'invoice', inv.id, `$${amt.toFixed(2)}${req.body.note ? ' — ' + clean(req.body.note, 300) : ''}`);
    res.json({ ok: true, paid_amount: paid, status, customer_credit: over || 0 });
  });

  // ---------- Customer credit ----------
  // An overpayment is held as customer credit. Only owners and managers see the credit balance or apply it to an invoice.
  app.get('/api/admin/customers/:id/credits', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can see customer credit.' });
    res.json(require('./receivables').listCredits(db, Number(req.params.id)));
  });
  app.post('/api/admin/customers/:id/credits/apply', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can apply customer credit.' });
    const b = req.body || {};
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? b.date : require('./bizdate').today();
    try {
      const r = require('./receivables').applyCredit(db, { customerId: Number(req.params.id), invoiceId: Number(b.invoice_id), amount: b.amount, date, by: (req.user && req.user.email) || null });
      logAction(req, 'applied customer credit', 'invoice', Number(b.invoice_id), '$' + r.amount.toFixed(2) + ' from customer credit');
      res.json({ ok: true, ...r });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- Invoices: refund ----------
  // A refund returns money already received. It is recorded through receivables.recordRefund so the ledger and trail see it.
  app.post('/api/admin/invoices/:id/refund', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can record a refund.' });
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(id(req));
    if (!inv) return res.status(404).json({ error: 'Not found' });
    if (['Draft', 'Void'].includes(inv.status)) return res.status(409).json({ error: 'Only a sent invoice can be refunded.' });
    const amt = num(req.body && req.body.amount);
    if (!amt) return res.status(400).json({ error: 'Enter a refund amount greater than zero.' });
    const note = clean((req.body && req.body.note) || '', 300);
    if (!note) return res.status(400).json({ error: 'Say why the money is being refunded.' });
    // Only cash received can be refunded: money paid from customer credit goes back to the credit, not to the customer.
    const creditPaid = Number(db.prepare("SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id=? AND source='credit'").get(inv.id).v) || 0;
    const before = Math.round((Number(inv.paid_amount || 0) - creditPaid) * 100) / 100;
    if (amt > before + 0.005) return res.status(409).json({ error: `Only $${before.toFixed(2)} has been received on this invoice, so the refund cannot be more than that.` + (creditPaid > 0 ? ' The rest was paid from customer credit, which cannot be refunded as cash.' : '') });
    const paid = Math.round((Number(inv.paid_amount || 0) - amt) * 100) / 100;
    const billed = Math.round((Number(inv.amount || 0) + Number(inv.tax_amount || 0)) * 100) / 100;
    const status = paid <= 0 ? 'Sent' : (paid >= billed - 0.005 ? 'Paid' : 'Partially Paid');
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String((req.body && req.body.date) || '')) && req.body.date <= today() ? req.body.date : today();
    // The refund goes through the receivables refund code: it is kept in the refunds table and posted to the ledger (cash down, receivable up).
    let refundId = null;
    try {
      db.transaction(() => {
        refundId = require('./receivables').recordRefund(db, { invoiceId: inv.id, amount: amt, date: day, reason: note, by: (req.user && req.user.email) || null });
        db.prepare('UPDATE invoices SET paid_amount=?,status=? WHERE id=?').run(paid, status, inv.id);
      })();
    } catch (e) { return res.status(409).json({ error: e.message }); }
    try { const mk = require('./marketing'); mk.emitLifecycle(db, 'refund_issued', { leadId: mk.leadForInvoice(db, inv.id), sourceModule: 'invoices', sourceRecordId: 'refund:' + (refundId == null ? inv.id + ':' + day + ':' + amt : refundId), valueAmount: amt, occurredAt: new Date().toISOString() }); } catch (e) { console.error('marketing refund event skipped', e.message); }
    logAction(req, 'refunded', 'invoice', inv.id, `$${amt.toFixed(2)} refunded — ${note}`);
    res.json({ ok: true, paid_amount: paid, status });
  });

  app.get('/api/admin/next-invoice-number', auth, (req, res) => {
    const year = new Date().getFullYear();
    const rows = db.prepare(`SELECT invoice_number FROM invoices WHERE invoice_number LIKE ?`).all(`BC-${year}-%`);
    const max = rows.reduce((m, r) => Math.max(m, Number(String(r.invoice_number).split('-')[2]) || 0), 0);
    res.json({ number: `BC-${year}-${String(max + 1).padStart(4, '0')}` });
  });

  // Customers are served by ops.js (persistent customer directory).

  // ---------- Account & users ----------
  app.get('/api/admin/me', auth, (req, res) => { const R = require('./roles'), e = req.user && req.user.email, ow = String(adminEmail || '').toLowerCase(); const role = ow && String(e || '').toLowerCase() === ow ? 'owner' : ((db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(String(e || '').toLowerCase()) || {}).role || 'staff');
    const nm = role === 'owner' && String(e || '').toLowerCase() === ow ? ownerName() : ((db.prepare('SELECT name FROM admin_users WHERE lower(email)=?').get(String(e || '').toLowerCase()) || {}).name || '');
    res.json({ person_id: require('./people').personForSignInEmail(db, String(e || '')) || null, email: e, name: nm, role, label: (R.ROLES[role] || {}).label || role, views: R.VIEWS[role] || null, home: R.HOME[role] || 'overview', sees_money: R.seesMoney(role), mfa_setup_required: !!(req.user && req.user.mfa !== true && ['owner', 'manager'].includes(role)) }); });
  const ownerName = () => { try { const r = db.prepare("SELECT value FROM settings WHERE key='owner_name'").get(); return (r && r.value) || process.env.ADMIN_NAME || 'Owner'; } catch { return process.env.ADMIN_NAME || 'Owner'; } };
  // Each person sets their own display name (owner account from the environment is stored in settings).
  app.put('/api/admin/account/name', auth, (req, res) => {
    const name = clean((req.body || {}).name, 120); if (!name) return res.status(400).json({ error: 'Enter your name.' });
    const e = String((req.user && req.user.email) || '').toLowerCase();
    const row = db.prepare('SELECT id FROM admin_users WHERE lower(email)=?').get(e);
    if (row) db.prepare('UPDATE admin_users SET name=? WHERE id=?').run(name, row.id);
    if (e === String(adminEmail || '').toLowerCase()) { db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)'); db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('owner_name',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(name, new Date().toISOString()); }
    logAction(req, 'updated display name', 'account', row ? row.id : 0, name); res.json({ ok: true, name });
  });
  // Lead review: every lead can be marked real or fake, and many can be archived or restored at once (each change is audited).
  if (!db.prepare('PRAGMA table_info(leads)').all().some(x => x.name === 'review')) db.exec("ALTER TABLE leads ADD COLUMN review TEXT NOT NULL DEFAULT 'unreviewed'");
  const LEAD_BULK = {
    real: "review='real'",
    fake: "review='fake', status='Archived'",
    archive: "status='Archived'",
    restore: "status='New', stage=CASE WHEN follow_up_date IS NOT NULL AND follow_up_date<>'' THEN 'followup' ELSE 'new' END",
    unreviewed: "review='unreviewed'"
  };
  app.post('/api/admin/leads/bulk', auth, (req, res) => {
    if (!['owner', 'manager', 'staff', 'sales'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Your role cannot review leads.' });
    const b = req.body || {};
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
    if (!ids.length) return res.status(400).json({ error: 'Select at least one lead.' });
    const set = LEAD_BULK[String(b.action || '')];
    if (!set) return res.status(400).json({ error: 'Choose what to do: real, fake, archive, restore or unreviewed.' });
    const stmt = db.prepare(`UPDATE leads SET ${set} WHERE id=?`);
    db.transaction(() => ids.forEach(id => stmt.run(id)))();
    if (b.action !== 'restore') ids.forEach(id => { if (app.locals.recomputeLeadStage) app.locals.recomputeLeadStage(id); });
    logAction(req, 'bulk lead review: ' + b.action, 'lead', 0, `${ids.length} lead(s): ${ids.slice(0, 50).join(', ')}`);
    res.json({ ok: true, changed: ids.length });
  });
  // Names and roles of the people who sign in (for showing who did or was assigned what). No passwords.
  app.get('/api/admin/people', auth, (req, res) => {
    const R = require('./roles');
    const rows = db.prepare('SELECT email,name,role FROM admin_users').all().filter(r => !adminEmail || r.email.toLowerCase() !== String(adminEmail).toLowerCase());
    const people = [];
    if (adminEmail) people.push({ email: adminEmail, name: ownerName(), role: 'owner' });
    for (const r of rows) people.push({ email: r.email, name: r.name || '', role: r.role });
    // Owners and managers see everyone. Other roles see only their own entry, so the list does not expose other staff.
    const me = String((req.user && req.user.email) || '').toLowerCase();
    const seeAll = ['owner', 'manager'].includes(roleOf(req.user && req.user.email));
    const visible = seeAll ? people : people.filter(p => String(p.email).toLowerCase() === me);
    res.json({ people: visible.map(p => ({ ...p, label: (R.ROLES[p.role] || {}).label || p.role })) });
  });
  // Labor assumptions from the business plan (planning values). Stored in settings. The estimator keeps using per-scope
  // labor rates until these are wired in as a separate, previewed change.
  const LABOR_DEFAULTS = { base_wage_per_hour: 20, payroll_burden_pct: 20, loaded_paid_hour_cost: 24, productive_utilization_pct: 80, productive_labor_hour_cost: 30, target_contribution_margin_pct: 30 };
  const laborGet = () => { try { const r = db.prepare("SELECT value FROM settings WHERE key='labor_assumptions'").get(); return { ...LABOR_DEFAULTS, ...(r ? JSON.parse(r.value) : {}) }; } catch { return { ...LABOR_DEFAULTS }; } };
  // Unpaid breaks restated on approved time (owner only). GET previews the change; POST with {confirm:true} posts it.
  // Each change is an adjusting ledger entry in the current period. Pay already sent out is not changed here.
  app.get('/api/admin/time/restate-breaks', auth, (req, res) => {
    if (roleOf(req.user && req.user.email) !== 'owner') return res.status(403).json({ error: 'Only the owner can restate break time.' });
    res.json(require('./restate-breaks').restate(db, { dryRun: true }));
  });
  app.post('/api/admin/time/restate-breaks', auth, (req, res) => {
    if (roleOf(req.user && req.user.email) !== 'owner') return res.status(403).json({ error: 'Only the owner can restate break time.' });
    if (!(req.body || {}).confirm) return res.status(400).json({ error: 'Preview first, then confirm the restatement.' });
    const out = require('./restate-breaks').restate(db, { dryRun: false, by: (req.user && req.user.email) || 'owner' });
    logAction(req, 'restated break time', 'time', 0, `${out.restated} entries; cost down $${out.totals.cost_reduction}; paid hours down ${out.totals.paid_hours_removed}`);
    res.json(out);
  });
  app.post('/api/admin/texting/clear-block', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can clear a texting block.' });
    const d = String((req.body || {}).phone || '').replace(/\D/g, '').slice(-10);
    if (d.length !== 10) return res.status(400).json({ error: 'Enter a 10-digit phone number.' });
    const t = new Date().toISOString();
    db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run('sms_block_clear:' + d, t, t);
    res.json({ ok: true, cleared_at: t });
  });
  app.get('/api/admin/labor-assumptions', auth, (req, res) => res.json({ labor: laborGet(), defaults: LABOR_DEFAULTS, can_change: ['owner', 'manager'].includes(roleOf(req.user && req.user.email)) }));
  app.put('/api/admin/labor-assumptions', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req.user && req.user.email))) return res.status(403).json({ error: 'Only an owner or manager can change labor assumptions.' });
    const b = req.body || {}, next = laborGet();
    for (const k of Object.keys(LABOR_DEFAULTS)) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 1000) return res.status(400).json({ error: `${k.replace(/_/g, ' ')} must be a number from 0 to 1000.` });
      next[k] = v;
    }
    db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('labor_assumptions',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(next), new Date().toISOString());
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('labor_confirmed','1',?) ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at").run(new Date().toISOString());
    require('./setup-gate').sync(db, process.env);
    logAction(req, 'changed labor assumptions', 'settings', 0, JSON.stringify(next).slice(0, 400));
    res.json({ ok: true, labor: next });
  });
  app.get('/api/admin/roles', auth, (req, res) => res.json({ roles: Object.entries(require('./roles').ROLES).map(([key, v]) => ({ key, ...v })) }));

  app.post('/api/admin/account/password', auth, async (req, res) => {
    const email = req.user && req.user.email;
    const { current = '', next = '' } = req.body || {};
    if (String(next).length < 14) return res.status(400).json({ error: 'New password must be at least 14 characters.' });
    const row = db.prepare('SELECT * FROM admin_users WHERE email=?').get(email);
    const currentHash = row ? row.password_hash : (email === adminEmail ? adminHash : '');
    if (!currentHash || !(await bcrypt.compare(String(current), currentHash))) return res.status(400).json({ error: 'Current password is incorrect.' });
    const hash = await bcrypt.hash(String(next), 12);
    if (row) { db.prepare('UPDATE admin_users SET password_hash=?, must_change=0 WHERE id=?').run(hash, row.id); }
    else db.prepare('INSERT INTO admin_users(email,name,password_hash,created_at) VALUES(?,?,?,?)').run(email, 'Owner', hash, new Date().toISOString());
    logAction(req, 'changed password', 'account', row ? row.id : 0);
    ctx.bumpTv(email); // every other session ends now; this device gets a fresh token
    { const t = ctx.signToken(email, req.user && req.user.mfa === true); require('./admin-session').setCookie(req, res, t); res.json({ ok: true, token: t, message: 'Password changed. Other devices have been signed out.' }); }
  });
  // ---- Accounting and payroll exports (CSV). Columns use QuickBooks-style names; money records stay with managers and office staff.
  const csvCell = v => { let s = String(v ?? ''); if (/^([=+@\t\r]|-(?![0-9.]))/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const sendCsv = (res, name, header, rows) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send('﻿' + [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'); };
  const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const payGuard = (req, res) => { if (!require('./employee-privacy').seesPay(roleOf(req.user && req.user.email))) { res.status(403).json({ error: 'Only owners and managers can export pay records.' }); return false; } return true; };
  const moneyGuard = (req, res) => { if (!require('./roles').seesMoney(roleOf(req.user && req.user.email))) { res.status(403).json({ error: 'Only managers and office staff can export money records.' }); return false; } return true; };
  app.get('/api/admin/exports/accounting/:kind', auth, (req, res) => {
    if (!moneyGuard(req, res)) return;
    const from = String(req.query.from || '0000-01-01'), to = String(req.query.to || '9999-12-31');
    if (!isDay(from) || !isDay(to)) return res.status(400).json({ error: 'Dates must look like 2026-11-14.' });
    if (req.params.kind === 'invoices') {
      const bz = require('./bizdate');
      const rows = db.prepare(`SELECT id, invoice_number, issue_date, sent_at, created_at, due_date, customer_name, company, email, amount, COALESCE(tax_amount,0) AS tax_amount, paid_amount, status FROM invoices WHERE status NOT IN ('Draft','Void') ORDER BY id`).all()
        .map(r => ({ ...r, d: bz.invoiceDay(r) })).filter(r => r.d >= from && r.d <= to).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.id - b.id));
      return sendCsv(res, `invoices-${from}-to-${to}.csv`, ['Invoice No', 'Invoice Date', 'Due Date', 'Customer', 'Company', 'Email', 'Amount', 'Paid', 'Balance', 'Status', 'Tax'],
        rows.map(r => [r.invoice_number, r.d, r.due_date || '', r.customer_name || '', r.company || '', r.email || '', ((+r.amount) + (+r.tax_amount)).toFixed(2), (+r.paid_amount).toFixed(2), Math.max(0, (+r.amount) + (+r.tax_amount) - (+r.paid_amount)).toFixed(2), r.status, (+r.tax_amount).toFixed(2)]));
    }
    if (req.params.kind === 'payments') {
      // Payments are listed by their business day (Central), the same day the ledger and the Command Center use.
      const bz = require('./bizdate');
      const [wFrom, wTo] = bz.window(from, to);
      const rows = db.prepare(`SELECT p.received_at, i.invoice_number, COALESCE(NULLIF(i.customer_name,''), i.company, '') customer, p.amount, p.note, p.recorded_by FROM payments p LEFT JOIN invoices i ON i.id=p.invoice_id WHERE p.received_at>=? AND p.received_at<? ORDER BY p.received_at, p.id`).all(wFrom, wTo)
        .map(r => ({ ...r, d: bz.today(new Date(r.received_at)) }));
      return sendCsv(res, `payments-${from}-to-${to}.csv`, ['Payment Date', 'Invoice No', 'Customer', 'Amount', 'Note', 'Recorded By'],
        rows.map(r => [r.d, r.invoice_number || '', r.customer, (+r.amount).toFixed(2), r.note || '', r.recorded_by || '']));
    }
    return res.status(404).json({ error: 'Unknown export. Use invoices or payments.' });
  });
  // Payroll hours: one row per finished shift, in the business time zone, with hours to two decimals.
  app.get('/api/admin/exports/payroll/time', auth, (req, res) => {
    if (!payGuard(req, res)) return;
    logAction(req, 'exported payroll hours', 'export', 0, String(req.query.from || '') + ' to ' + String(req.query.to || ''));
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!isDay(from) || !isDay(to)) return res.status(400).json({ error: 'Enter a from and to date, like 2026-11-01.' });
    const bz = require('./bizdate');
    const [ws, we] = bz.window(from, to);
    const hm = new Intl.DateTimeFormat('en-US', { timeZone: bz.TZ, hour: '2-digit', minute: '2-digit', hour12: false });
    const rows = db.prepare(`SELECT t.clock_in, t.clock_out, t.minutes, t.note, e.name, e.hourly_rate, p.name project_name FROM time_entries t JOIN employees e ON e.id=t.employee_id LEFT JOIN projects p ON p.id=t.project_id WHERE t.clock_out IS NOT NULL AND t.clock_in >= ? AND t.clock_in < ? ORDER BY e.name, t.clock_in`).all(ws, we);
    sendCsv(res, `payroll-hours-${from}-to-${to}.csv`, ['Employee', 'Work Date', 'Clock In', 'Clock Out', 'Hours', 'Hourly Rate', 'Project', 'Note'],
      rows.map(r => [r.name, bz.today(new Date(r.clock_in)), hm.format(new Date(r.clock_in)), hm.format(new Date(r.clock_out)), (Math.max(0, +r.minutes || 0) / 60).toFixed(2), r.hourly_rate != null ? (+r.hourly_rate).toFixed(2) : '', r.project_name || '', r.note || '']));
  });
  // Payroll totals per person for the period: regular hours up to 40 a work week, overtime above it, with the payroll file number.
  app.get('/api/admin/exports/payroll/summary', auth, (req, res) => {
    // Payroll file numbers are owner-only, so the summary export (which carries them) is owner-only.
    if (roleOf(req.user && req.user.email) !== 'owner') { res.status(403).json({ error: 'Only an owner can export payroll totals with payroll file numbers.' }); return; }
    logAction(req, 'exported payroll totals', 'export', 0, String(req.query.from || '') + ' to ' + String(req.query.to || ''));
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!isDay(from) || !isDay(to)) return res.status(400).json({ error: 'Enter a from and to date, like 2026-11-01.' });
    const bz = require('./bizdate');
    const [ws, we] = bz.window(from, to);
    const rows = db.prepare(`SELECT t.employee_id, t.clock_in, t.minutes, t.approved_at, t.labor_rate, e.name, e.hourly_rate, e.payroll_id FROM time_entries t JOIN employees e ON e.id=t.employee_id WHERE t.clock_out IS NOT NULL AND t.clock_in >= ? AND t.clock_in < ?`).all(ws, we);
    const shifts = rows.map(r => ({ employee_id: r.employee_id, name: r.name, payroll_id: r.payroll_id, rate: r.labor_rate != null ? r.labor_rate : r.hourly_rate, day: bz.today(new Date(r.clock_in)), at: r.clock_in, minutes: r.minutes, approved: !!r.approved_at }));
    // Same overtime threshold as the ledger and the labor report (Accounting settings), not a fixed 40.
    const totals = require('./payrollsummary').totals(shifts, require('./labor').thresholdHours(db));
    sendCsv(res, `payroll-totals-${from}-to-${to}.csv`, ['Company Code', 'File #', 'Employee', 'Regular Hours', 'Overtime Hours', 'Hourly Rate', 'Gross Pay (before taxes)', 'Unapproved Shifts (not paid)', 'Check'],
      totals.map(t => ['', t.payroll_id || '', t.name, t.reg.toFixed(2), t.ot.toFixed(2), t.rate != null ? (+t.rate).toFixed(2) : '', t.gross.toFixed(2), t.unapproved || 0,
        [t.payroll_id ? '' : 'Add the file # on the employee record.', t.unapproved ? 'Approve the open shifts on the Time tab, or they are not paid.' : ''].filter(Boolean).join(' ')]));
  });
  // Sign out of this device: the token just used stops working at once (other devices are not affected).
  app.post('/api/admin/logout', auth, (req, res) => {
    const u = req.user || {};
    if (u.jti) {
      db.prepare('INSERT OR IGNORE INTO revoked_tokens(jti,exp) VALUES(?,?)').run(u.jti, Number(u.exp) || Math.floor(Date.now() / 1000) + 8 * 3600);
      db.prepare('DELETE FROM revoked_tokens WHERE exp<?').run(Math.floor(Date.now() / 1000));
    }
    logAction(req, 'signed out this device', 'account', 0);
    require('./admin-session').clearCookie(req, res);
    res.json({ ok: true });
  });
  app.post('/api/admin/account/sign-out-everywhere', auth, (req, res) => {
    const email = req.user && req.user.email; ctx.bumpTv(email);
    logAction(req, 'signed out other sessions', 'account', 0);
    { const t = ctx.signToken(email, req.user && req.user.mfa === true); require('./admin-session').setCookie(req, res, t); res.json({ ok: true, token: t, message: 'All other devices are signed out.' }); }
  });

  // Roles: owner (approves, manages roles and rules), manager (approves proposals), staff (prepares, requests approval).
  if (!db.prepare('PRAGMA table_info(admin_users)').all().some(c => c.name === 'role')) db.exec("ALTER TABLE admin_users ADD COLUMN role TEXT NOT NULL DEFAULT 'staff'");
  const roleOf = email => { const e = String(email || '').toLowerCase(); if (adminEmail && e === adminEmail.toLowerCase()) return 'owner'; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return r ? r.role : 'staff'; };
  const withPersonIds = body => { const P = require('./people'); body.users = (body.users || []).map(u => ({ ...u, person_id: u.email ? P.personForSignInEmail(db, u.email) : null })); return body; };
  app.get('/api/admin/users', auth, (req, res) => {
    const rows = db.prepare('SELECT id,email,name,role,created_at,last_login_at FROM admin_users ORDER BY id').all();
    const envListed = adminEmail && !rows.some(r => r.email === adminEmail);
    res.json(withPersonIds({ me: { email: req.user && req.user.email, role: roleOf(req.user && req.user.email) }, can_manage_roles: roleOf(req.user && req.user.email) === 'owner',
      users: [...(envListed ? [{ id: 0, email: adminEmail, name: ownerName(), role: 'owner', env_owner: true, created_at: '', last_login_at: '', owner: true }] : []), ...rows.map(r => ({ ...r, role: r.email === adminEmail ? 'owner' : r.role, env_owner: r.email === adminEmail, owner: r.email === adminEmail }))] }));
  });
  app.patch('/api/admin/users/:id/role', auth, (req, res) => {
    if (roleOf(req.user && req.user.email) !== 'owner') return res.status(403).json({ error: 'Only an owner can change roles.' });
    const role = String((req.body || {}).role || ''); if (!require('./roles').isRole(role)) return res.status(400).json({ error: 'Choose a valid role: owner, manager, supervisor, inspector, sales or staff.' });
    const u = db.prepare('SELECT * FROM admin_users WHERE id=?').get(Number(req.params.id)); if (!u) return res.status(404).json({ error: 'User not found.' });
    if (u.email === adminEmail) return res.status(400).json({ error: 'The main owner account is always an owner.' });
    db.prepare('UPDATE admin_users SET role=? WHERE id=?').run(role, u.id);
    logAction(req, 'changed role', 'user', u.id, `${u.email}: ${u.role} → ${role}`);
    res.json({ ok: true });
  });

  app.post('/api/admin/users', auth, async (req, res) => {
    const email = clean(req.body.email, 254).toLowerCase();
    const name = clean(req.body.name, 120);
    const password = String(req.body.password || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (password.length < 14) return res.status(400).json({ error: 'Temporary password must be at least 14 characters.' });
    if (email === adminEmail || db.prepare('SELECT id FROM admin_users WHERE email=?').get(email)) return res.status(409).json({ error: 'That email already has access.' });
    const newRole = String((req.body || {}).role || 'staff'); if (!require('./roles').isRole(newRole) || newRole === 'owner') return res.status(400).json({ error: 'Choose a role: manager, supervisor, inspector, sales or staff (owners are set by changing a role).' });
    // An account re-added after removal starts with a fresh token version, so a token from the removed account cannot match it.
    const wasRemoved = db.prepare('SELECT 1 FROM settings WHERE key=?').get('removed_account:' + String(email).toLowerCase());
    const r = db.prepare('INSERT INTO admin_users(email,name,password_hash,created_at,role,token_ver) VALUES(?,?,?,?,?,?)').run(email, name, await bcrypt.hash(password, 12), new Date().toISOString(), newRole, wasRemoved ? Date.now() : 0);
    logAction(req, 'added user', 'account', r.lastInsertRowid, email);
    res.status(201).json({ id: r.lastInsertRowid });
  });

  // The owner sets a temporary password for another user. That user must choose a new one before using anything else; their current sessions end now.
  try { db.exec('ALTER TABLE admin_users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* column already exists */ }
  app.post('/api/admin/users/:id/reset-password', auth, async (req, res) => {
    const row = db.prepare('SELECT * FROM admin_users WHERE id=?').get(id(req));
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.email === adminEmail) return res.status(409).json({ error: 'Change the owner password under your own account settings.' });
    const password = String((req.body || {}).password || '');
    if (password.length < 14) return res.status(400).json({ error: 'Temporary password must be at least 14 characters.' });
    db.prepare('UPDATE admin_users SET password_hash=?, must_change=1 WHERE id=?').run(await bcrypt.hash(password, 12), row.id);
    ctx.bumpTv(row.email);
    logAction(req, 'reset password', 'account', row.id, row.email);
    res.json({ ok: true });
  });

  app.delete('/api/admin/users/:id', auth, (req, res) => {
    const row = db.prepare('SELECT * FROM admin_users WHERE id=?').get(id(req));
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.email === adminEmail) return res.status(409).json({ error: 'The owner account can’t be removed.' });
    if (req.user && row.email === req.user.email) return res.status(409).json({ error: 'You can’t remove your own access.' });
    db.prepare('DELETE FROM admin_users WHERE id=?').run(row.id);
    // The sign-in factor goes with the account, so a later account with this email does not inherit it.
    db.prepare('DELETE FROM mfa_factors WHERE email=?').run(row.email);
    db.prepare('INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES(?,?,?)').run('removed_account:' + String(row.email).toLowerCase(), '1', new Date().toISOString());
    logAction(req, 'removed user', 'account', row.id, row.email);
    res.json({ ok: true });
  });
};

// Refunds and credit notes on customer invoices (audit gap G3). Each one posts to the ledger when recorded.
//  - Refund: money returned to the customer. Dr 1100 accounts receivable / Cr 1000 cash. Refunds cannot exceed the payments received on the invoice.
//  - Credit note: the invoice is reduced. Dr 4900 discounts and customer credits / Cr 1100 accounts receivable.
//    A credit cannot exceed what the customer still owes on the invoice.
// Both are recorded once, by id. They are reversed, never edited (through the ledger reverse function, by the owner).

const L = require('./ledger');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const hasTable = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);

function ensureSchema(db) {
  L.seedChart(db);
  db.exec(`CREATE TABLE IF NOT EXISTS refunds(
    id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, amount REAL NOT NULL, refund_date TEXT NOT NULL,
    reason TEXT NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS credit_notes(
    id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, amount REAL NOT NULL, credit_date TEXT NOT NULL,
    reason TEXT NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS customer_credits(
    id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, source_invoice_id INTEGER, payment_id INTEGER,
    amount REAL NOT NULL, remaining REAL NOT NULL, reason TEXT, recorded_by TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS credit_applications(
    id INTEGER PRIMARY KEY AUTOINCREMENT, credit_id INTEGER NOT NULL, invoice_id INTEGER NOT NULL, amount REAL NOT NULL,
    applied_on TEXT NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL, reversed_at TEXT);`);
  // Payments made from customer credit carry source='credit': they are not cash, so they cannot be refunded as cash.
  if (hasTable(db, 'payments') && !db.prepare('PRAGMA table_info(payments)').all().some(c => c.name === 'source')) db.exec('ALTER TABLE payments ADD COLUMN source TEXT');
}

// Money the invoice has in payments, refunds and credits, all in one place for checks and the tie-out.
function invoiceBalance(db, invoiceId) {
  const hasTax = db.prepare('PRAGMA table_info(invoices)').all().some(c => c.name === 'tax_amount');
  const inv = db.prepare(`SELECT id, amount, ${hasTax ? 'COALESCE(tax_amount,0)' : '0'} tax FROM invoices WHERE id=?`).get(Number(invoiceId));
  if (!inv) throw new Error('Invoice not found.');
  const sum = (sql) => Number(db.prepare(sql).get(inv.id).v) || 0;
  const billed = r2((Number(inv.amount) || 0) + (Number(inv.tax) || 0));
  const paid = r2(sum('SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id=?'));
  const refunded = hasTable(db, 'refunds') ? r2(sum('SELECT COALESCE(SUM(amount),0) v FROM refunds WHERE invoice_id=?')) : 0;
  const credited = hasTable(db, 'credit_notes') ? r2(sum('SELECT COALESCE(SUM(amount),0) v FROM credit_notes WHERE invoice_id=?')) : 0;
  return { invoice_id: inv.id, billed, paid, refunded, credited, owed: r2(billed - paid + refunded - credited), paid_net: r2(paid - refunded) };
}

// Customer deposit still held for an advance invoice: what was posted to 2200 for it, less what was earned and less what
// earlier credit notes took back. Zero for an arrears invoice.
function advanceDepositLeft(db, invoiceId) {
  const inv = db.prepare('SELECT billing_kind FROM invoices WHERE id=?').get(Number(invoiceId));
  if (!inv || inv.billing_kind !== 'advance') return 0;
  const creditRefs = db.prepare('SELECT id FROM credit_notes WHERE invoice_id=?').all(Number(invoiceId)).map(r => 'credit-note:' + r.id);
  const refs = ['invoice:' + invoiceId, ...creditRefs];
  const marks = refs.map(() => '?').join(',');
  // Reversing entries count too (they point back at the entry they reverse), so a voided or reversed deposit nets to zero.
  const linked = `SELECT id FROM ledger_entries WHERE source_ref IN (${marks}) OR source_ref LIKE ?`;
  const v = db.prepare(`SELECT COALESCE(SUM(l.credit_cents - l.debit_cents),0) v FROM ledger_lines l JOIN ledger_entries e ON e.id=l.entry_id
    WHERE l.account_code='2200' AND (e.id IN (${linked}) OR e.reverses_id IN (${linked}))`).get(...refs, 'earned:' + invoiceId + ':%', ...refs, 'earned:' + invoiceId + ':%').v;
  return Math.max(0, Math.round(Number(v)) / 100);
}

function recordRefund(db, { invoiceId, amount, date, reason, by }) {
  ensureSchema(db);
  const amt = r2(amount);
  if (!(amt > 0)) throw new Error('A refund needs an amount above zero.');
  if (!isDate(date)) throw new Error('A refund needs a real date (YYYY-MM-DD).');
  if (!String(reason || '').trim()) throw new Error('Give the reason for the refund.');
  const b = invoiceBalance(db, invoiceId);
  // Only cash received can be refunded. Amounts paid from customer credit go back to the credit, not to the customer as cash.
  const cashPaid = r2(Number(db.prepare("SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id=? AND COALESCE(source,'payment')<>'credit'").get(b.invoice_id).v) || 0);
  const cashNet = r2(cashPaid - b.refunded);
  if (amt > cashNet + 0.005) throw new Error(`The refund (${amt.toFixed(2)}) is more than the payments received on this invoice (${cashNet.toFixed(2)}). Amounts paid from customer credit cannot be refunded as cash.`);
  const at = new Date().toISOString();
  return db.transaction(() => {
    const id = db.prepare('INSERT INTO refunds(invoice_id,amount,refund_date,reason,recorded_by,created_at) VALUES(?,?,?,?,?,?)')
      .run(b.invoice_id, amt, date, String(reason).trim().slice(0, 300), by || null, at).lastInsertRowid;
    L.postEntry(db, { date, memo: 'Refund ' + id + ' on invoice ' + b.invoice_id + ': ' + String(reason).trim().slice(0, 120), source: 'refund', sourceRef: 'refund:' + id, by: by || 'receivables',
      lines: [{ account: '1100', debit: amt }, { account: '1000', credit: amt }] });
    return id;
  })();
}

function recordCredit(db, { invoiceId, amount, date, reason, by }) {
  ensureSchema(db);
  const amt = r2(amount);
  if (!(amt > 0)) throw new Error('A credit note needs an amount above zero.');
  if (!isDate(date)) throw new Error('A credit note needs a real date (YYYY-MM-DD).');
  if (!String(reason || '').trim()) throw new Error('Give the reason for the credit note.');
  const b = invoiceBalance(db, invoiceId);
  // A credit note reduces what the customer owes, so it needs an invoice that was actually sent (not a draft, not voided).
  const inv = db.prepare('SELECT status FROM invoices WHERE id=?').get(b.invoice_id);
  if (!inv || ['Draft', 'Void'].includes(inv.status)) throw new Error('A credit note can only be recorded on a sent invoice. Void or edit a draft instead.');
  if (amt > b.owed + 0.005) throw new Error(`The credit (${amt.toFixed(2)}) is more than the customer still owes on this invoice (${b.owed.toFixed(2)}).`);
  const at = new Date().toISOString();
  return db.transaction(() => {
    const id = db.prepare('INSERT INTO credit_notes(invoice_id,amount,credit_date,reason,recorded_by,created_at) VALUES(?,?,?,?,?,?)')
      .run(b.invoice_id, amt, date, String(reason).trim().slice(0, 300), by || null, at).lastInsertRowid;
    // The part of the credit that is sales tax reduces sales tax payable (2100); the rest reduces revenue (4900).
    // The tax share is the invoice's tax over its total, so a credit on a taxed invoice gives back its tax in proportion.
    const taxRow = db.prepare('SELECT COALESCE(tax_amount,0) tax, amount FROM invoices WHERE id=?').get(b.invoice_id);
    const taxShare = taxRow && taxRow.tax > 0 && (taxRow.amount + taxRow.tax) > 0 ? r2(Math.min(amt, amt * taxRow.tax / (taxRow.amount + taxRow.tax))) : 0;
    const netShare = r2(amt - taxShare);
    // On an advance invoice the money is still held as a customer deposit (2200) until earned. A credit takes the deposit back
    // first, and only the part of it that the deposit does not cover reduces revenue.
    const deposit = advanceDepositLeft(db, b.invoice_id);
    const depositPart = r2(Math.max(0, Math.min(netShare, deposit)));
    const revenuePart = r2(netShare - depositPart);
    const creditLines = [{ account: '4900', debit: revenuePart }, { account: '2200', debit: depositPart }, { account: '1100', credit: amt }];
    if (taxShare > 0) creditLines.unshift({ account: '2100', debit: taxShare });
    L.postEntry(db, { date, memo: 'Credit note ' + id + ' on invoice ' + b.invoice_id + ': ' + String(reason).trim().slice(0, 120), source: 'credit-note', sourceRef: 'credit-note:' + id, by: by || 'receivables',
      lines: creditLines.filter(l => (l.debit || 0) > 0 || l.credit > 0) });
    return id;
  })();
}

// ---------- Customer credit (overpayments) ----------
// An overpayment is recorded in full: the invoice takes only what it owes, and the excess is held as customer credit (ledger 2500).
// Credit can then be applied to a later invoice of the same customer. Each application is recorded once and can be reversed with its invoice.
const customerCreditLeft = (db, customerId) => r2(Number(db.prepare('SELECT COALESCE(SUM(remaining),0) v FROM customer_credits WHERE customer_id=?').get(Number(customerId)).v) || 0);

function listCredits(db, customerId) {
  ensureSchema(db);
  const credits = db.prepare('SELECT id, source_invoice_id, payment_id, amount, remaining, reason, created_at FROM customer_credits WHERE customer_id=? ORDER BY id').all(Number(customerId));
  return { customer_id: Number(customerId), available: customerCreditLeft(db, customerId), credits };
}

// Called inside the payment transaction, after the payment row for the amount the invoice owed is written.
function holdCredit(db, { customerId, invoiceId, paymentId, amount, date, by }) {
  ensureSchema(db);
  const amt = r2(amount);
  if (!(amt > 0)) return null;
  const id = Number(db.prepare('INSERT INTO customer_credits(customer_id,source_invoice_id,payment_id,amount,remaining,reason,recorded_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(Number(customerId), Number(invoiceId), paymentId || null, amt, amt, 'Overpayment on invoice ' + invoiceId, by || null, new Date().toISOString()).lastInsertRowid);
  L.postEntry(db, { date, memo: 'Customer credit ' + id + ' from overpayment on invoice ' + invoiceId, source: 'customer-credit', sourceRef: 'customer-credit:' + id, by: by || 'receivables',
    lines: [{ account: '1000', debit: amt }, { account: '2500', credit: amt }] });
  return id;
}

// Applies customer credit to an open invoice of the same customer, oldest credit first.
function applyCredit(db, { customerId, invoiceId, amount, date, by }) {
  ensureSchema(db);
  const amt = r2(amount);
  if (!(amt > 0)) throw new Error('Enter an amount greater than zero to apply.');
  if (!isDate(date)) throw new Error('Give the date the credit is applied (YYYY-MM-DD).');
  const inv = db.prepare('SELECT id, customer_id, status FROM invoices WHERE id=?').get(Number(invoiceId));
  if (!inv) throw new Error('Invoice not found.');
  if (Number(inv.customer_id) !== Number(customerId)) throw new Error('Customer credit can only be applied to an invoice for the same customer.');
  if (['Draft', 'Void', 'Paid'].includes(inv.status)) throw new Error('Customer credit can only be applied to a sent invoice that is still owed.');
  const b = invoiceBalance(db, inv.id);
  if (amt > b.owed + 0.005) throw new Error(`The credit (${amt.toFixed(2)}) is more than the customer still owes on this invoice (${b.owed.toFixed(2)}).`);
  const left = customerCreditLeft(db, customerId);
  if (amt > left + 0.005) throw new Error(`Only $${left.toFixed(2)} of customer credit is available.`);
  const at = new Date().toISOString();
  return db.transaction(() => {
    const payId = Number(db.prepare('INSERT INTO payments(invoice_id,amount,note,received_at,recorded_by,created_at,source) VALUES(?,?,?,?,?,?,\x27credit\x27)')
      .run(inv.id, amt, 'Customer credit applied', date + 'T12:00:00.000Z', by || null, at).lastInsertRowid);
    let need = amt;
    const credits = db.prepare('SELECT id, remaining FROM customer_credits WHERE customer_id=? AND remaining>0.004 ORDER BY id').all(Number(customerId));
    const applications = [];
    for (const c of credits) {
      if (need <= 0.004) break;
      const take = r2(Math.min(need, c.remaining));
      db.prepare('UPDATE customer_credits SET remaining=? WHERE id=?').run(r2(c.remaining - take), c.id);
      const appId = Number(db.prepare('INSERT INTO credit_applications(credit_id,invoice_id,amount,applied_on,recorded_by,created_at) VALUES(?,?,?,?,?,?)').run(c.id, inv.id, take, date, by || null, at).lastInsertRowid);
      L.postEntry(db, { date, memo: 'Customer credit ' + c.id + ' applied to invoice ' + inv.id, source: 'credit-apply', sourceRef: 'credit-apply:' + appId, by: by || 'receivables',
        lines: [{ account: '2500', debit: take }, { account: '1100', credit: take }] });
      applications.push({ credit_id: c.id, amount: take });
      need = r2(need - take);
    }
    const owedAfter = r2(b.owed - amt);
    db.prepare('UPDATE invoices SET paid_amount=COALESCE(paid_amount,0)+?, status=? WHERE id=?').run(amt, owedAfter <= 0.005 ? 'Paid' : 'Partially Paid', inv.id);
    return { payment_id: payId, invoice_id: inv.id, amount: amt, owed_after: Math.max(0, owedAfter), applications, available_after: customerCreditLeft(db, customerId) };
  })();
}

function mount(app, ctx) {
  const { db, auth } = ctx;
  ensureSchema(db);
  const run = (res, fn) => { try { res.json(fn()); } catch (e) { res.status(400).json({ error: e.message }); } };
  app.get('/api/admin/invoices/:id/balance', auth, (req, res) => run(res, () => invoiceBalance(db, req.params.id)));
  app.post('/api/admin/invoices/:id/credit-note', auth, (req, res) => run(res, () => { const id = recordCredit(db, { invoiceId: req.params.id, amount: (req.body || {}).amount, date: (req.body || {}).date, reason: (req.body || {}).reason, by: req.user && req.user.email }); require('./audit').record(db, { actor: req.user && req.user.email, action: 'issued credit note', entity: 'invoice', entityId: req.params.id, detail: `$${(req.body || {}).amount || ''} ${(req.body || {}).reason || ''}` }); return { ok: true, id }; }));
}

module.exports = { ensureSchema, invoiceBalance, recordRefund, recordCredit, holdCredit, applyCredit, listCredits, customerCreditLeft, mount };

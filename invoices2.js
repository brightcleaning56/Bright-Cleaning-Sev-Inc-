// Invoice delivery (audit MF-04/MF-05): invoice PDF, "Send invoice" by email with the PDF attached, and a
// contract check — the total billed against a contract may not exceed its value unless an owner/manager
// records why (e.g. an approved change order). Sending never marks anything paid. Every attempt is logged,
// and a failed send is reported as failed (the invoice stays Draft).
const { Doc } = require('./pdf');
const fs = require('fs'), path = require('path');
// The company W-9 is attached to every invoice email. It is kept with the app's data, never in the public folder.
const W9_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'company'), W9_FILE = path.join(W9_DIR, 'w9.pdf');
const w9Bytes = () => { try { return fs.readFileSync(W9_FILE); } catch (e) { return null; } };
const w9Info = () => { try { const st = fs.statSync(W9_FILE); return { on_file: true, bytes: st.size, uploaded_at: st.mtime.toISOString() }; } catch (e) { return { on_file: false }; } };
module.exports = function mountInvoices(app, ctx) {
  const { db, auth, logAction, clean, adminEmail, getMailer } = ctx;
  const cols = db.prepare('PRAGMA table_info(invoices)').all().map(c => c.name);
  for (const [c, t] of [['sent_at', 'TEXT'], ['sent_to', 'TEXT'], ['send_count', 'INTEGER DEFAULT 0'], ['over_contract_reason', 'TEXT'], ['terms', 'TEXT'], ['recipients', 'TEXT'], ['reviewed_by', 'TEXT'], ['reviewed_at', 'TEXT'], ['tax_amount', 'REAL DEFAULT 0']])
    if (!cols.includes(c)) db.exec(`ALTER TABLE invoices ADD COLUMN ${c} ${t}`);
  const now = () => new Date().toISOString(), today = () => require('./bizdate').today();
  const who = req => (req.user && req.user.email) || null;
  const roleOf = req => { const e = String(who(req) || '').toLowerCase(); if (adminEmail && e === adminEmail.toLowerCase()) return 'owner'; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return (r && r.role) || 'staff'; };
  const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money2 = n => Math.round(Number(n || 0) * 100) / 100;
  const get = id => db.prepare('SELECT * FROM invoices WHERE id=?').get(Number(id));
  // Contract behind an invoice (through its project).
  const contractFor = inv => { if (!inv.project_id) return null; const p = db.prepare('SELECT contract_id FROM projects WHERE id=?').get(inv.project_id); return p && p.contract_id ? db.prepare('SELECT id, title, value, signature_status FROM contracts WHERE id=?').get(p.contract_id) : null; };
  function contractCheck(inv) {
    const k = contractFor(inv); if (!k || !(k.value > 0)) return { contract: k, ok: true };
    // Only invoices that have gone out (or been paid) count against the contract. Drafts do not block each other; each send is checked against what is already sent.
    // The contract value includes sales tax: each invoice counts as its amount plus its tax, on this invoice and the others.
    const billed = db.prepare("SELECT COALESCE(SUM(i.amount + COALESCE(i.tax_amount,0)),0) v FROM invoices i JOIN projects p ON p.id=i.project_id WHERE p.contract_id=? AND i.status NOT IN ('Void','Draft') AND i.id<>?").get(k.id, inv.id).v;
    const total = Math.round((billed + Number(inv.amount || 0) + Number(inv.tax_amount || 0)) * 100) / 100;
    return { contract: k, billed_other: billed, total, ok: total <= k.value + 0.005 };
  }
  // Services billed: one row per service line; falls back to the description for older invoices.
  const parseLines = inv => { let a = []; try { a = JSON.parse(inv.line_items || '[]'); } catch { a = []; } return Array.isArray(a) && a.length ? a : [{ service: inv.notes ? String(inv.notes).split('\n')[0].slice(0, 90) : 'Cleaning services', amount: inv.amount }]; };
  // The same figures everywhere: billed includes sales tax; owed is after payments and credit notes (the receivables rule).
  const owedOf = inv => { try { return require('./receivables').invoiceBalance(db, inv.id); } catch (e) { const billed = Math.round((Number(inv.amount || 0) + Number(inv.tax_amount || 0)) * 100) / 100; return { billed, paid: Number(inv.paid_amount || 0), credited: 0, owed: Math.max(0, billed - Number(inv.paid_amount || 0)) }; } };
  function pdf(inv) {
    const d = new Doc(), fig = owedOf(inv), paid = fig.paid, bal = Math.max(0, fig.owed), tax = Math.round(Number(inv.tax_amount || 0) * 100) / 100, k = contractFor(inv);
    d.box(0, 742, 612, 50, '0.06 0.15 0.26'); d.y = 768; d.text('BRIGHT CLEANING SEV INC.', { size: 15, bold: true, color: '1 1 1' }); d.text('INVOICE', { size: 15, bold: true, color: '1 1 1', align: 'right' }); d.y = 752;
    d.text('Office +1 (515) 303-3024  |  info@brightclean.net  |  brightclean.net', { size: 8, color: '0.8 0.88 0.95' }); d.y = 718;
    d.text(`Invoice ${inv.invoice_number}`, { size: 12, bold: true }); d.text(`Issued ${String(inv.issue_date || inv.sent_at || inv.created_at).slice(0, 10)}${inv.due_date ? '   Due ' + inv.due_date : ''}`, { size: 9, align: 'right' }); d.y -= 22;
    d.heading('Bill to', 11); d.para([inv.company, inv.customer_name, inv.email].filter(Boolean).join('\n') || '-');
    // The property and project this invoice is for, so invoices for one company's properties can be told apart.
    const pj = inv.project_id ? db.prepare('SELECT p.name project_name, p.site_address, cp.name property_name, cp.address property_address FROM projects p LEFT JOIN customer_properties cp ON cp.id=p.property_id WHERE p.id=?').get(inv.project_id) : null;
    if (pj) { d.heading('Property', 11); d.para([pj.property_name || pj.project_name, pj.property_address || pj.site_address, pj.project_name && pj.property_name ? 'Project: ' + pj.project_name : ''].filter(Boolean).join('\n')); }
    if (k) { d.heading('For', 11); d.para(`${k.title || 'Contract #' + k.id}`); }
    d.heading('Amount', 11);
    const taxRows = tax > 0 ? [['Sales tax', money(tax)]] : [];
    const creditRows = fig.credited > 0 ? [['Credit notes', '-' + money(fig.credited)]] : [];
    d.table([{ label: 'Service', w: 70 }, { label: 'Amount', w: 30, align: 'right' }], [...parseLines(inv).map(l => [String(l.service || 'Cleaning services') + (l.detail ? ` (${l.detail})` : ''), money(l.amount)]), ...taxRows, ...creditRows, ['Payments received', '-' + money(paid)], ...(fig.refunded > 0 ? [['Refunds paid back', money(fig.refunded)]] : [])]);
    d.gap(4); d.text('Balance due', { size: 13, bold: true }); d.text(money(bal), { size: 13, bold: true, align: 'right' }); d.y -= 22;
    d.heading('Payment', 11); d.para(inv.terms || 'Payment is due by the due date shown. Please reference the invoice number with your payment. Questions: office +1 (515) 303-3024.');
    d.footer(`Bright Cleaning Sev Inc. - Invoice ${inv.invoice_number}`);
    return d.toBuffer();
  }
  app.get('/api/admin/invoices/:id/pdf', auth, (req, res) => {
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${inv.invoice_number || 'invoice-' + inv.id}.pdf"`); res.send(pdf(inv));
  });
  app.get('/api/admin/invoices/:id/check', auth, (req, res) => {
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    res.json(contractCheck(inv));
  });
  // Invoices with a send in flight. A double click must not email the customer twice.
  const sendingNow = new Set();
  // Company W-9: owners and managers upload it (a PDF); every invoice email carries it, so sending waits until it is on file.
  app.get('/api/admin/company/w9', auth, (req, res) => res.json(w9Info()));
  app.post('/api/admin/company/w9', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can change the company W-9.' });
    const b64 = String((req.body && req.body.file) || '').replace(/^data:application\/pdf;base64,/, '');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.subarray(0, 4).toString() !== '%PDF') return res.status(400).json({ error: 'Upload the W-9 as a PDF file.' });
    if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'The W-9 PDF must be under 5 MB.' });
    fs.mkdirSync(W9_DIR, { recursive: true }); fs.writeFileSync(W9_FILE, buf);
    logAction(req, 'uploaded company W-9', 'company', 0, `${buf.length} bytes`);
    res.json(w9Info());
  });
  // Sends run one at a time, so two invoices on one contract cannot both pass the cap before either one is marked sent.
  let sendQueue = Promise.resolve();
  const serialSend = fn => (req, res) => { const run = sendQueue.then(() => fn(req, res)); sendQueue = run.catch(() => {}); return run; };
  // Extra addresses for this invoice (accounting, the point of contact, and so on). Each is copied on the invoice email.
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  // Review before sending: an owner or manager checks the invoice and marks it reviewed. Sending needs that first.
  app.post('/api/admin/invoices/:id/review', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can review an invoice.' });
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.sent_at) return res.status(409).json({ error: 'This invoice has already been sent.' });
    if (inv.status === 'Void') return res.status(409).json({ error: 'This invoice is void.' });
    db.prepare('UPDATE invoices SET reviewed_by=?, reviewed_at=? WHERE id=?').run(who(req), now(), inv.id);
    logAction(req, 'reviewed invoice', 'invoice', inv.id, `${inv.invoice_number} ${money(inv.amount)} reviewed; ready to send`);
    res.json({ ok: true, reviewed_by: who(req), reviewed_at: now() });
  });
  // Owner or manager override on a draft that has not gone out: change the amount, tax, due date or lines, with a required reason.
  // Lines must add up to the amount. The review is cleared so the changed figures are reviewed again before sending.
  app.post('/api/admin/invoices/:id/override', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can override an invoice.' });
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.sent_at || inv.status !== 'Draft') return res.status(409).json({ error: 'Only a draft that has not been sent can be overridden. For a sent invoice, void it and create a new one.' });
    const b = req.body || {};
    const reason = clean(b.reason, 500);
    if (!reason) return res.status(400).json({ error: 'Give a reason for the override. It is kept on the invoice history.' });
    const before = { amount: money2(inv.amount), tax: money2(inv.tax_amount), due: inv.due_date || '', lines: inv.line_items || '[]' };
    let lines = null;
    if (Array.isArray(b.line_items)) {
      lines = b.line_items.filter(x => x && (x.service || x.amount)).map(x => ({ service: clean(x.service, 300) || 'Service', amount: money2(x.amount), ...(x.detail ? { detail: clean(x.detail, 200) } : {}) }));
      if (lines.some(x => !Number.isFinite(x.amount))) return res.status(400).json({ error: 'Every line needs an amount.' });
      if (!lines.length) return res.status(400).json({ error: 'An invoice needs at least one line.' });
    }
    const linesTotal = lines ? money2(lines.reduce((t, x) => t + x.amount, 0)) : null;
    const amount = b.amount !== undefined && b.amount !== '' ? money2(b.amount) : (linesTotal !== null ? linesTotal : money2(inv.amount));
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'Enter an amount of zero or more.' });
    if (linesTotal !== null && Math.abs(linesTotal - amount) >= 0.005) return res.status(400).json({ error: `The lines add up to ${money(linesTotal)} but the amount is ${money(amount)}. Make them match.` });
    const tax = b.tax_amount !== undefined && b.tax_amount !== '' ? money2(b.tax_amount) : money2(inv.tax_amount);
    if (!Number.isFinite(tax) || tax < 0) return res.status(400).json({ error: 'Enter a tax amount of zero or more.' });
    const due = b.due_date !== undefined && b.due_date !== '' ? String(b.due_date) : (inv.due_date || '');
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return res.status(400).json({ error: 'Due date must be a date like 2027-01-31.' });
    const linesJson = lines ? JSON.stringify(lines) : inv.line_items;
    db.prepare('UPDATE invoices SET amount=?, tax_amount=?, due_date=?, line_items=?, reviewed_by=NULL, reviewed_at=NULL WHERE id=?').run(amount, tax, due, linesJson, inv.id);
    const changed = [];
    if (before.amount !== amount) changed.push(`amount ${money(before.amount)} → ${money(amount)}`);
    if (before.tax !== tax) changed.push(`tax ${money(before.tax)} → ${money(tax)}`);
    if (before.due !== due) changed.push(`due ${before.due || '—'} → ${due || '—'}`);
    if (lines && String(before.lines) !== linesJson) changed.push(`lines ${JSON.parse(before.lines || '[]').length} → ${lines.length}`);
    logAction(req, 'overrode invoice', 'invoice', inv.id, `${inv.invoice_number}: ${changed.join('; ') || 'no figure changed'} — reason: ${reason}; review cleared`);
    res.json({ ok: true, invoice: db.prepare('SELECT * FROM invoices WHERE id=?').get(inv.id), changed });
  });
  // Owner or manager: record why an invoice was voided. The void itself is the same status change the invoice list uses,
  // so the ledger reversal is unchanged; this only records the reason on the invoice history.
  app.post('/api/admin/invoices/:id/void-reason', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can void an invoice.' });
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status !== 'Void') return res.status(409).json({ error: 'Void the invoice first, then give the reason.' });
    const reason = clean((req.body || {}).reason, 500);
    if (!reason) return res.status(400).json({ error: 'Give a reason for voiding this invoice. It is kept on the invoice history.' });
    logAction(req, 'voided invoice', 'invoice', inv.id, `${inv.invoice_number} ${money(inv.amount)} voided — reason: ${reason}`);
    res.json({ ok: true });
  });
  // Who did what on this invoice, newest first: created, edited, sent (or the send failed), payments and refunds, recipient changes.
  app.get('/api/admin/invoices/:id/activity', auth, (req, res) => {
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const rows = db.prepare("SELECT actor, action, details, created_at FROM audit_log WHERE entity='invoice' AND entity_id=? ORDER BY id DESC LIMIT 200").all(inv.id);
    // Customer views: the invoice PDF is emailed, so a view shows as that email being opened (open tracking).
    let emailOpens = [];
    try { emailOpens = db.prepare("SELECT to_addr, created_at AS sent_at, human_opened_at AS opened_at, human_open_count AS open_count, opened_at AS any_load_at FROM email_log WHERE subject LIKE ? AND status='sent' ORDER BY id DESC LIMIT 20").all('Invoice ' + inv.invoice_number + ' from%'); } catch { /* table or columns not there yet */ }
    res.json({ invoice: { id: inv.id, number: inv.invoice_number, status: inv.status, sent_at: inv.sent_at, sent_to: inv.sent_to, send_count: inv.send_count || 0, recipients: inv.recipients || '',
      amount: money2(inv.amount), tax_amount: money2(inv.tax_amount), due_date: inv.due_date || '', lines: parseLines(inv) }, activity: rows, email_opens: emailOpens });
  });
  // Stored as text, one address per line (commas and semicolons also work when typed).
  const recipientsOf = inv => String(inv.recipients || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
  app.post('/api/admin/invoices/:id/recipients', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can change the billing emails on an invoice.' });
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(Number(req.params.id)); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const raw = (req.body || {}).emails;
    const list = (Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/)).map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
    const bad = list.filter(x => !EMAIL_RE.test(x));
    if (bad.length) return res.status(400).json({ error: `These are not valid email addresses: ${bad.join(', ')}` });
    const unique = [...new Set(list)];
    if (unique.length > 10) return res.status(400).json({ error: 'Add up to 10 email addresses.' });
    db.prepare('UPDATE invoices SET recipients=? WHERE id=?').run(unique.join('\n'), inv.id);
    logAction(req, 'updated', 'invoice', inv.id, `${inv.invoice_number}: recipients ${unique.join(', ') || 'none'}`);
    res.json({ ok: true, recipients: unique });
  });
  app.post('/api/admin/invoices/:id/send', auth, serialSend(async (req, res) => {
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (sendingNow.has(inv.id)) return res.status(409).json({ error: 'This invoice is already being sent. Wait a moment, then check the invoice before sending again.' });
    sendingNow.add(inv.id); res.on('close', () => sendingNow.delete(inv.id));
    const b = req.body || {};
    if (inv.status === 'Void') return res.status(409).json({ error: 'This invoice is void and cannot be sent.' });
    if (inv.status === 'Paid') return res.status(409).json({ error: 'This invoice is already paid.' });
    if (!(Number(inv.amount) > 0)) return res.status(400).json({ error: 'The invoice amount must be greater than $0.' });
    if (!inv.due_date) return res.status(400).json({ error: 'Set a due date before sending.' });
    if (!inv.sent_at && !inv.reviewed_at) return res.status(409).json({ error: 'Review the invoice before sending it. An owner or manager marks it reviewed first.' });
    const k0 = contractFor(inv);
    const waived = !!(inv.project_id && (db.prepare('SELECT contract_waiver FROM projects WHERE id=?').get(inv.project_id) || {}).contract_waiver);
    if (k0 && !waived && !['Signed', 'Executed', 'Fully signed'].includes(k0.signature_status)) return res.status(409).json({ error: `Contract "${k0.title || '#' + k0.id}" is not signed yet, so this invoice cannot be sent. Get the signed agreement first.` });
    const to = clean(b.to, 254) || inv.email || (inv.customer_id && (db.prepare('SELECT email FROM customers WHERE id=?').get(inv.customer_id) || {}).email) || '';
    // Sending to any other address (not the customer's billing email) is for an owner or manager.
    const billingTo = String(inv.email || (inv.customer_id && (db.prepare('SELECT email FROM customers WHERE id=?').get(inv.customer_id) || {}).email) || '').toLowerCase();
    if (clean(b.to, 254) && clean(b.to, 254).toLowerCase() !== billingTo && !['owner', 'manager'].includes(req.bcRole)) return res.status(403).json({ error: 'Only an owner or manager can send an invoice to an address other than the customer\'s billing email.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'Add the customer’s billing email before sending.' });
    // Every extra address on the invoice gets a copy of the same email.
    const extraTo = [...new Set(recipientsOf(inv).filter(x => EMAIL_RE.test(x) && x.toLowerCase() !== to.toLowerCase()))];
    const chk = contractCheck(inv);
    let overReason = null; // saved only after the email has gone out
    if (!chk.ok) {
      const reason = clean(b.over_contract_reason, 500);
      if (!reason) return res.status(409).json({ error: `Total billed on this contract would be ${money(chk.total)}, above the contract value of ${money(chk.contract.value)}. Bill an approved change order, or (owner/manager) give the reason to send anyway.`, check: chk });
      if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can bill above the contract value.' });
      overReason = reason;
    }
    const w9 = w9Bytes(); if (!w9) return res.status(409).json({ error: 'Upload the company W-9 under Settings before sending invoices. It goes out with every invoice.' });
    const m = getMailer && getMailer(); if (!m) return res.status(503).json({ error: 'Email is not set up, so the invoice was not sent.' });
    try {
      await m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || adminEmail, to, cc: extraTo.length ? extraTo.join(', ') : undefined, subject: `Invoice ${inv.invoice_number} from Bright Cleaning Sev Inc. — ${money(Math.max(0, owedOf(inv).owed))} due ${inv.due_date}`,
        text: `Hello${inv.customer_name ? ' ' + inv.customer_name : ''},\n\nPlease find invoice ${inv.invoice_number} attached.\nAmount: ${money(owedOf(inv).billed)}\nBalance due: ${money(Math.max(0, owedOf(inv).owed))}\nDue date: ${inv.due_date}\n\nThank you for your business.\nBright Cleaning Sev Inc.\nOffice +1 (515) 303-3024`,
        attachments: [{ filename: `${inv.invoice_number || 'invoice'}.pdf`, content: pdf(inv), contentType: 'application/pdf' }, { filename: 'Bright Cleaning Sev Inc W-9.pdf', content: w9, contentType: 'application/pdf' }] });
    } catch (e) {
      logAction(req, 'invoice send FAILED', 'invoice', inv.id, `${inv.invoice_number} to ${to}: ${e.message}`);
      return res.status(502).json({ error: `The invoice email could not be sent (${e.message}). The invoice was not marked as sent.` });
    }
    if (overReason) db.prepare('UPDATE invoices SET over_contract_reason=? WHERE id=?').run(overReason, inv.id);
    const t = now(), resend = !!inv.sent_at;
    db.prepare("UPDATE invoices SET status=CASE WHEN status IN ('Draft') THEN 'Sent' ELSE status END, sent_at=COALESCE(sent_at,?), sent_to=?, send_count=COALESCE(send_count,0)+1, email=COALESCE(NULLIF(email,''),?), issue_date=COALESCE(issue_date,?) WHERE id=?").run(t, to, to, today(), inv.id);
    if (inv.status === 'Draft') { try { const mk = require('./marketing'); mk.emitLifecycle(db, 'invoice_issued', { leadId: mk.leadForInvoice(db, inv.id), sourceModule: 'invoices', sourceRecordId: 'invoice:' + inv.id, valueAmount: Number(inv.amount) || null, occurredAt: t }); } catch (e) { console.error('marketing invoice event skipped', e.message); } }
    // Post the sent invoice to the ledger now, so the Accounting and Reports figures update at once (not on the next minute).
    try { require('./invoice-ledger').runSync(db, 'invoice sent'); } catch (e) { console.error('ledger post after send failed', e.message); }
    logAction(req, resend ? 'resent invoice' : 'sent invoice', 'invoice', inv.id, `${inv.invoice_number} ${money(inv.amount)} to ${to}${chk.ok ? '' : ' (above contract value — reason recorded)'}`);
    res.json({ ok: true, to, resend, invoice: get(inv.id) });
  }));
  // Gap 7 (Nov 2026): with no mail set up the invoice cannot be emailed, so an owner or manager can record that it was sent another way.
  // The note is kept on the audit log. The same invoice rules apply as for sending: reviewed, due date, amount, not void or paid.
  app.post('/api/admin/invoices/:id/record-sent', auth, (req, res) => {
    const inv = get(req.params.id); if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can record an invoice as sent outside email.' });
    if (inv.status === 'Void') return res.status(409).json({ error: 'This invoice is void and cannot be marked sent.' });
    if (inv.status === 'Paid') return res.status(409).json({ error: 'This invoice is already paid.' });
    if (!(Number(inv.amount) > 0)) return res.status(400).json({ error: 'The invoice amount must be greater than $0.' });
    if (!inv.due_date) return res.status(400).json({ error: 'Set a due date before recording it as sent.' });
    if (!inv.sent_at && !inv.reviewed_at) return res.status(409).json({ error: 'Review the invoice before recording it as sent. An owner or manager marks it reviewed first.' });
    const note = clean((req.body || {}).note, 500);
    if (!note || note.length < 5) return res.status(400).json({ error: 'Say how the customer received it (for example: mailed paper copy, or emailed from the office mailbox). It is kept on record.' });
    // Duplicate submit (D1): a second record-sent within 60 seconds of the first (double click or retry) changes nothing.
    if (inv.status === 'Sent' && inv.sent_at && (Date.now() - Date.parse(inv.sent_at)) < 60000) return res.json({ ok: true, duplicate: true, invoice: get(inv.id) });
    const t = now();
    db.prepare("UPDATE invoices SET status=CASE WHEN status IN ('Draft') THEN 'Sent' ELSE status END, sent_at=COALESCE(sent_at,?), send_count=COALESCE(send_count,0)+1, issue_date=COALESCE(issue_date,?) WHERE id=?").run(t, today(), inv.id);
    try { require('./invoice-ledger').runSync(db, 'invoice recorded sent'); } catch (e) { console.error('ledger post after record-sent failed', e.message); }
    logAction(req, 'recorded invoice sent outside email', 'invoice', inv.id, `${inv.invoice_number}: ${note}`);
    res.json({ ok: true, invoice: get(inv.id) });
  });
  // Online card payments held for the owner (audit MF-5): money received that was not applied, because the payment was more than
  // the balance or the invoice was Draft or Void. The owner refunds these at Stripe. Owner or manager only.
  app.get('/api/admin/invoices/needs-refund', auth, (req, res) => {
    if (!['owner', 'manager'].includes(roleOf(req))) return res.status(403).json({ error: 'Only an owner or manager can see held payments.' });
    const rows = db.prepare(`SELECT op.id, op.invoice_id, op.amount, op.email, op.stripe_session_id, op.created_at, op.paid_at, i.invoice_number, i.status AS invoice_status, i.amount AS invoice_amount, i.paid_amount
      FROM online_payments op LEFT JOIN invoices i ON i.id=op.invoice_id WHERE op.status='Needs refund' ORDER BY op.paid_at DESC, op.id DESC`).all();
    const total = money2(rows.reduce((s, r) => s + Number(r.amount || 0), 0));
    res.json({ count: rows.length, total, needs_refund: rows });
  });
};

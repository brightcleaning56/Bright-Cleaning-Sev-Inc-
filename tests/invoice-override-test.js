// Invoice overrides: an owner or manager can change a draft's amount, tax, due date or lines, with a reason.
// Staff cannot. Lines must add up to the amount. The review is cleared. A sent invoice is refused.
// Run: node tests/invoice-override-test.js
const path = require('path');
const express = require('express');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT, project_id INTEGER, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
    amount REAL, tax_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, due_date TEXT, status TEXT, created_at TEXT, line_items TEXT, recipients TEXT, notes TEXT,
    sent_at TEXT, sent_to TEXT, send_count INTEGER DEFAULT 0, reviewed_by TEXT, reviewed_at TEXT, issue_date TEXT);
  CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO admin_users(email,role) VALUES('staff@x.test','staff'),('manager@x.test','manager');
  INSERT INTO invoices(id,invoice_number,customer_name,amount,tax_amount,status,due_date,created_at,line_items,reviewed_at) VALUES
    (1,'BC-2026-0009','Pat Lee',100,0,'Draft','2027-01-31','2026-12-01T00:00:00Z','[{"service":"Cleaning","amount":100}]','2026-12-01T01:00:00Z'),
    (2,'BC-2026-0010','Pat Lee',200,0,'Draft','2027-01-31','2026-12-01T00:00:00Z','[{"service":"Cleaning","amount":200}]',NULL);
  UPDATE invoices SET sent_at='2026-12-02T00:00:00Z', status='Sent' WHERE id=2;
`);
const roleMap = { 'owner@x.test': 'owner' };
const logs = [];
const app = express(); app.use(express.json());
const ctx = { db, auth: (req, res, next) => { req.user = { email: req.headers['x-test-user'] || 'owner@x.test' }; next(); },
  logAction: (req, action, entity, id, detail) => logs.push({ action, entity, id, detail }), clean: (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200)),
  adminEmail: 'owner@x.test', getMailer: () => null, bumpTv() {} };
require(path.join(root, 'invoices2.js'))(app, ctx);

let pass = 0, fail = 0;
function check(name, cond, detail) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + JSON.stringify(detail).slice(0, 300) : '')); } }

const srv = app.listen(0, async () => {
  const base = 'http://127.0.0.1:' + srv.address().port;
  const post = async (url, body, user) => {
    const r = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': user || 'owner@x.test' }, body: JSON.stringify(body) });
    return { s: r.status, j: await r.json().catch(() => null) };
  };
  try {
    const staff = await post('/api/admin/invoices/1/override', { amount: 150, reason: 'Extra room' }, 'staff@x.test');
    check('staff cannot override', staff.s === 403, staff);
    const noReason = await post('/api/admin/invoices/1/override', { amount: 150 });
    check('a reason is required', noReason.s === 400, noReason);
    const mismatch = await post('/api/admin/invoices/1/override', { line_items: [{ service: 'Cleaning', amount: 120 }], amount: 150, reason: 'x' });
    check('lines must add up to the amount', mismatch.s === 400, mismatch);
    const badDue = await post('/api/admin/invoices/1/override', { amount: 150, due_date: '31/01/2027', reason: 'x' });
    check('due date must be a date', badDue.s === 400, badDue);
    const ok = await post('/api/admin/invoices/1/override', { line_items: [{ service: 'Cleaning', amount: 120 }, { service: 'Windows', amount: 30 }], tax_amount: 10.5, due_date: '2027-02-28', reason: 'Owner agreed extra windows' });
    check('owner override saves the figures', ok.s === 200 && ok.j.invoice.amount === 150 && ok.j.invoice.tax_amount === 10.5 && ok.j.invoice.due_date === '2027-02-28', ok);
    const row = db.prepare('SELECT * FROM invoices WHERE id=1').get();
    check('the lines are saved', JSON.parse(row.line_items).length === 2, row.line_items);
    check('the review is cleared so the changed figures are reviewed again', row.reviewed_at === null, row);
    const log = logs.find(l => l.action === 'overrode invoice');
    check('the override is logged with the reason and the changes', !!log && /amount \$100\.00 → \$150\.00/.test(log.detail) && /Owner agreed extra windows/.test(log.detail), logs);
    const mgr = await post('/api/admin/invoices/1/override', { amount: 150, reason: 'manager check' }, 'manager@x.test');
    check('a manager can override', mgr.s === 200, mgr);
    const sent = await post('/api/admin/invoices/2/override', { amount: 50, reason: 'x' });
    check('a sent invoice cannot be overridden', sent.s === 409, sent);
    // Voiding: owner or manager gives a reason; staff cannot; the reason is logged once the invoice is void.
    const voidStaff = await post('/api/admin/invoices/1/void-reason', { reason: 'x' }, 'staff@x.test');
    check('staff cannot record a void reason', voidStaff.s === 403, voidStaff);
    const notVoid = await post('/api/admin/invoices/1/void-reason', { reason: 'x' });
    check('the reason is for a void invoice', notVoid.s === 409, notVoid);
    db.prepare("UPDATE invoices SET status='Void' WHERE id=1").run();
    const voidNoReason = await post('/api/admin/invoices/1/void-reason', {});
    check('a void needs a reason', voidNoReason.s === 400, voidNoReason);
    const voided = await post('/api/admin/invoices/1/void-reason', { reason: 'Wrong price, reissued' });
    check('the owner records the void reason', voided.s === 200, voided);
    check('the void reason is logged with the invoice', logs.some(l => l.action === 'voided invoice' && /reason: Wrong price, reissued/.test(l.detail)), logs.slice(-1));
  } catch (e) {
    check('override flow runs', false, String(e && e.message));
  }
  console.log(`\n${pass} invoice override checks passed, ${fail} failed`);
  srv.close();
  process.exit(fail ? 1 : 0);
});

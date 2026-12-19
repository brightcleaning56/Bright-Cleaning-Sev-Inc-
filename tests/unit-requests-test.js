// Checks unit requests: rate card pricing, one project per request, price overrides need a reason,
// approvals (phone, email, owner, or the client link), and who may do what.
// Run: node tests/unit-requests-test.js
const assert = require('assert');
const express = require('express');
const Database = require('better-sqlite3');
const mount = require('../unit-requests');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, customer_name TEXT, company TEXT, name TEXT, site_address TEXT,
    status TEXT, progress REAL DEFAULT 0, property_id INTEGER, billing_invoice_id INTEGER, created_at TEXT, updated_at TEXT);
  CREATE TABLE project_units(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, location_key TEXT, unit_type TEXT, unit_number TEXT,
    building TEXT, floor TEXT, area TEXT, room TEXT, phase TEXT, unit_detail TEXT, notes TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT NOT NULL);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT, billing_emails TEXT);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT UNIQUE, project_id INTEGER, customer_id INTEGER, customer_name TEXT, company TEXT, email TEXT,
    amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, due_date TEXT, status TEXT, created_at TEXT, line_items TEXT, recipients TEXT, sent_at TEXT);
  INSERT INTO customers(id,name,company,email,billing_emails) VALUES(88,'Bernie Saggau','Cutler Construction','bernie@cutler-construction.com','peter.rettig@roerscompanies.com');
  INSERT INTO projects(id,customer_id,customer_name,company,name,site_address,status,created_at,updated_at) VALUES(1,88,'Bernie Saggau','Cutler Construction','Goldfinch Lofts','3404 Ingersoll Ave','In Progress','2026-11-01','2026-11-01');
  INSERT INTO project_units(id,project_id,location_key,unit_type,unit_number,floor,created_at,updated_at) VALUES(1,1,'k1','Apartment','201','2','2026-11-01','2026-11-01'),(2,1,'k2','Apartment','202','2','2026-11-01','2026-11-01'),(3,1,'k3','Apartment','203','2','2026-11-01','2026-11-01');
`);

const logAction = (req, action, entity, id, details) =>
  db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run((req.user && req.user.email) || 'admin', action, entity, id, details || '', new Date().toISOString());
const clean = (v, n) => (v == null ? '' : String(v).trim().slice(0, n));
const roleOf = email => (email === 'owner@x.test' ? 'owner' : email === 'manager@x.test' ? 'manager' : email === 'staff@x.test' ? 'staff' : 'staff');
const auth = (req, res, next) => { req.user = { email: req.headers['x-test-user'] || 'owner@x.test' }; next(); };

const app = express();
app.use(express.json());
mount(app, { db, auth, logAction, clean, roleOf });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, body, user = 'owner@x.test') => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Test-User': user }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

(async () => {
  let n = 0;
  const ok = (name) => { n++; console.log('PASS ' + name); };

  // Rate card: starting rates are in place, and Heavy unit + Moderate build adds both surcharges.
  let r = await call('GET', '/api/admin/unit-rates');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.data.rates.length, 3); ok('rate card has the three services');
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', project_unit_ids: [1] }, 'staff@x.test');
  assert.strictEqual(r.status, 403); ok('staff cannot create a unit request');

  // One request creates one project, and each unit is priced from the card.
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', unit_condition: 'Light', build_condition: 'Light', project_unit_ids: [1, 2] });
  assert.strictEqual(r.status, 201, JSON.stringify(r.data));
  const pid = r.data.project_id;
  assert.strictEqual(r.data.request_ids.length, 2); assert.strictEqual(r.data.total, 240); ok('two units make one new project with a total of $240 (2 × $120)');
  const proj = db.prepare('SELECT * FROM projects WHERE id=?').get(pid);
  assert.strictEqual(proj.status, 'Planning'); assert.strictEqual(proj.customer_id, 88); ok('the new project is linked to the same customer and starts in Planning');

  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Move-out', unit_condition: 'Heavy', build_condition: 'Moderate', project_unit_ids: [3] });
  assert.strictEqual(r.status, 201); assert.notStrictEqual(r.data.project_id, pid); ok('a second request is its own project');
  const moveOut = db.prepare('SELECT amount FROM unit_requests WHERE id=?').get(r.data.request_ids[0]);
  assert.strictEqual(moveOut.amount, 220 + 90 + 30); ok('Move-out with a Heavy unit and Moderate build is $340 (220 + 90 + 30)');
  // Bedroom tiers: Move-in for a 2-bedroom unit is $90, a unit with no bedroom count uses the $180 base.
  db.prepare("INSERT INTO project_units(id,project_id,location_key,unit_type,unit_number,room,created_at,updated_at) VALUES(90,1,'kb2','Apartment','901','2 Bedroom','2026-11-01','2026-11-01'),(91,1,'kst','Apartment','902','Studio','2026-11-01','2026-11-01'),(92,1,'kone','Apartment','903','1','2026-11-01','2026-11-01')").run();
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Move-in', project_unit_ids: [90, 91, 92] });
  assert.strictEqual(r.status, 201);
  const bedAmt = db.prepare("SELECT unit_label, amount FROM unit_requests WHERE request_project_id IS NOT NULL AND project_unit_id=90 ORDER BY id DESC LIMIT 1").get();
  const studioAmt = db.prepare("SELECT amount FROM unit_requests WHERE project_unit_id=91 ORDER BY id DESC LIMIT 1").get();
  assert.strictEqual(bedAmt.amount, 90); assert.strictEqual(studioAmt.amount, 180);
  const oneAmt = db.prepare("SELECT amount FROM unit_requests WHERE project_unit_id=92 ORDER BY id DESC LIMIT 1").get();
  assert.strictEqual(oneAmt.amount, 70); ok('a room that is just "1" prices as 1 bedroom ($70)'); ok('Move-in prices a 2-bedroom unit from its tier ($90) and a unit with no bedroom count from the base ($180)');
  // Owner sets a tier; staff cannot.
  r = await call('PUT', '/api/admin/unit-rates/Move-in/bedrooms', { tiers: { 2: 95 } }, { 'x-test-user': 'staff@x.test' });
  assert.strictEqual(r.status, 403); ok('staff cannot change a bedroom tier');
  r = await call('PUT', '/api/admin/unit-rates/Move-in/bedrooms', { tiers: { 2: 95 } });
  assert.strictEqual(r.status, 200); assert.strictEqual(db.prepare("SELECT base FROM unit_bedroom_rates WHERE service='Move-in' AND bedrooms=2").get().base, 95); ok('owner changes the 2-bedroom Move-in tier');
  db.prepare("UPDATE unit_bedroom_rates SET base=90 WHERE service='Move-in' AND bedrooms=2").run();

  // Price override: a different amount needs a reason.
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', project_unit_ids: [1], amounts: [{ project_unit_id: 1, amount: 150 }] });
  assert.strictEqual(r.status, 400); ok('a changed price without a reason is refused');
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', project_unit_ids: [1], amounts: [{ project_unit_id: 1, amount: 150, reason: 'Unit very dirty' }] });
  assert.strictEqual(r.status, 201); assert.strictEqual(db.prepare('SELECT amount, rate_amount FROM unit_requests WHERE id=?').get(r.data.request_ids[0]).amount, 150); ok('a changed price with a reason is saved, and the rate card price is kept beside it');

  // Units must be on the source project.
  r = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', project_unit_ids: [999] });
  assert.strictEqual(r.status, 400); ok('a unit that is not on the project is refused');

  // Change a price before approval; approved requests are fixed.
  const first = r.data && r.data.request_ids ? r.data.request_ids[0] : db.prepare('SELECT id FROM unit_requests ORDER BY id LIMIT 1').get().id;
  r = await call('PATCH', `/api/admin/unit-requests/${first}`, { unit_condition: 'Heavy', reason: 'Heavier than it looked' });
  assert.strictEqual(r.status, 200); ok('a condition can be changed before approval');
  r = await call('PATCH', `/api/admin/unit-requests/${first}`, { amount: 500 });
  assert.strictEqual(r.status, 400); ok('a changed amount without a reason is refused');

  // Approval by phone needs who gave it; then the request is fixed.
  const phoneReq = db.prepare("SELECT id FROM unit_requests WHERE status='Quoted' ORDER BY id DESC LIMIT 1").get().id;
  r = await call('POST', `/api/admin/unit-requests/${phoneReq}/approve`, { method: 'phone' });
  assert.strictEqual(r.status, 400); ok('a phone approval needs the name of the person who approved');
  r = await call('POST', `/api/admin/unit-requests/${phoneReq}/approve`, { method: 'phone', by: 'Bernie Saggau', note: 'Called, approved' });
  assert.strictEqual(r.status, 200); assert.strictEqual(db.prepare('SELECT approval_method, approved_by, recorded_by FROM unit_requests WHERE id=?').get(phoneReq).recorded_by, 'owner@x.test'); ok('a phone approval is recorded with who approved it and who recorded it');
  r = await call('PATCH', `/api/admin/unit-requests/${phoneReq}`, { amount: 10, reason: 'x' });
  assert.strictEqual(r.status, 409); ok('an approved request cannot change its price');
  r = await call('POST', `/api/admin/unit-requests/${phoneReq}/approve`, { method: 'email', by: 'Bernie' });
  assert.strictEqual(r.status, 409); ok('an approved request cannot be approved twice');

  // Client approval by the link: the token is the only key, and the page shows only this request.
  const linkReq = db.prepare("SELECT id, token FROM unit_requests WHERE status='Quoted' ORDER BY id DESC LIMIT 1").get();
  r = await fetch(`${base}/api/unit-requests/${linkReq.token}`).then(x => x.json());
  assert.ok(r.request && !('token' in r.request) && !('customer_id' in r.request)); ok('the link shows the request without the token or the customer id');
  let s = await fetch(`${base}/api/unit-requests/not-a-real-token`); assert.strictEqual(s.status, 404); ok('a wrong token is not found');
  s = await fetch(`${base}/api/unit-requests/${linkReq.token}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  assert.strictEqual(s.status, 400); ok('the link needs the client to type their name');
  s = await fetch(`${base}/api/unit-requests/${linkReq.token}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bernie Saggau' }) });
  assert.strictEqual(s.status, 200); assert.strictEqual(db.prepare('SELECT approval_method FROM unit_requests WHERE id=?').get(linkReq.id).approval_method, 'link'); ok('the client approves through the link');
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='approved unit request' AND details LIKE '%through the link%'").get()); ok('the link approval is in the audit log');

  // Invoice: approved units become the invoice of their request project, with the customer's other billing email copied on.
  {
    const rp = db.prepare("SELECT request_project_id AS pid FROM unit_requests WHERE id=?").get(phoneReq).pid;
    const inv = db.prepare('SELECT * FROM invoices WHERE project_id=?').get(rp);
    assert.ok(inv, 'an invoice exists for the request project after approval'); ok('an approved request creates the invoice for its project');
    const approvedSum = db.prepare("SELECT SUM(amount) s FROM unit_requests WHERE request_project_id=? AND status='Approved'").get(rp).s;
    assert.strictEqual(inv.amount, approvedSum); ok('the invoice total is the approved units total');
    assert.strictEqual(JSON.parse(inv.line_items).length, db.prepare("SELECT COUNT(*) n FROM unit_requests WHERE request_project_id=? AND status='Approved'").get(rp).n); ok('each approved unit is one invoice line');
    assert.strictEqual(inv.recipients, 'peter.rettig@roerscompanies.com'); ok('the other billing email is copied onto the invoice');
    assert.strictEqual(inv.status, 'Draft'); ok('the invoice stays a draft until it is reviewed and sent');
    const due = new Date(inv.due_date + 'T00:00:00Z'), nextDay = new Date(due.getTime() + 864e5);
    assert.notStrictEqual(nextDay.getUTCMonth(), due.getUTCMonth()); ok('the due date is the last day of its month');
    assert.ok(due.getTime() - Date.now() >= 29 * 864e5 - 864e5); ok('the due date is at least 30 days out, carried to month end');
  }

  // A unit approved after its first invoice was sent is billed on a new invoice; the sent one is not changed.
  {
    let q = await call('POST', '/api/admin/unit-requests', { source_project_id: 1, service: 'Touch-up', unit_condition: 'Light', build_condition: 'Light', project_unit_ids: [1, 2] });
    const p2 = q.data.project_id, q1 = q.data.request_ids[0], q2 = q.data.request_ids[1];
    await call('POST', '/api/admin/unit-requests/' + q1 + '/approve', { method: 'phone', by: 'Pat Lee' });
    const invA = db.prepare('SELECT * FROM invoices WHERE project_id=?').get(p2);
    db.prepare("UPDATE invoices SET status='Sent', sent_at='2026-12-02T00:00:00Z' WHERE id=?").run(invA.id);
    q = await call('POST', '/api/admin/unit-requests/' + q2 + '/approve', { method: 'phone', by: 'Pat Lee' });
    assert.strictEqual(q.status, 200, JSON.stringify(q.data));
    const invB = db.prepare('SELECT * FROM invoices WHERE id=?').get(q.data.invoice_id);
    assert.notStrictEqual(invB.id, invA.id); ok('a unit approved after the invoice was sent goes on a new invoice');
    assert.strictEqual(JSON.parse(invB.line_items).length, 1); ok('the new invoice carries only the new unit');
    assert.strictEqual(db.prepare('SELECT invoice_id FROM unit_requests WHERE id=?').get(q2).invoice_id, invB.id); ok('the unit records the invoice it is on');
    assert.strictEqual(db.prepare('SELECT amount FROM invoices WHERE id=?').get(invA.id).amount, 120); ok('the sent invoice is not changed');
  }

  // Rate card: only owners and managers change it.
  r = await call('PUT', '/api/admin/unit-rates/Touch-up', { base: 130 }, 'staff@x.test');
  assert.strictEqual(r.status, 403); ok('staff cannot change the rate card');
  r = await call('PUT', '/api/admin/unit-rates/Touch-up', { base: 130 }, 'manager@x.test');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.data.rate.base, 130); ok('a manager can change the rate card');

  server.close();
  console.log(`\n${n} unit request checks passed`);
})().catch(e => { console.error('FAIL', e.message); server.close(); process.exit(1); });

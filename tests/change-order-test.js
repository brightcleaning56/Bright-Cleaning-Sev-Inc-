// Change orders: owners and managers create them; the contract price changes only when the client approves (link) or
// staff record an approval; a sent invoice is not changed; only one pending change per contract.
// Run: node tests/change-order-test.js
const assert = require('assert');
const express = require('express');
const Database = require('better-sqlite3');
const mount = require('../change-orders');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE contracts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, value REAL, customer_name TEXT, status TEXT, signature_status TEXT);
  CREATE TABLE invoices(id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER, amount REAL, status TEXT);
  INSERT INTO contracts(id,title,value,customer_name,signature_status) VALUES(1,'Goldfinch final clean',14329.44,'Bernie Saggau','Signed');
  INSERT INTO invoices(id,contract_id,amount,status) VALUES(1,1,13392,'Sent');
`);
const roles = { 'owner@x.test': 'owner', 'manager@x.test': 'manager', 'crew@x.test': 'crew' };
const logs = [];
const app = express(); app.use(express.json());
mount(app, { db, auth: (req, res, next) => { req.user = { email: req.headers['x-test-user'] || 'owner@x.test' }; next(); },
  logAction: (req, action, entity, id, detail) => logs.push({ action, entity, id, detail }), clean: (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200)),
  roleOf: email => roles[email] || 'crew' });

let pass = 0, fail = 0;
function check(name, cond, detail) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + JSON.stringify(detail).slice(0, 300) : '')); } }

const srv = app.listen(0, async () => {
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, url, body, user) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'x-test-user': user || 'owner@x.test' }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { j = t; }
    return { s: r.status, j };
  };
  try {
    // Who may create: owner and manager yes, crew no.
    const crew = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 15000, reason: 'Extra floor' }, 'crew@x.test');
    check('crew cannot create a change order', crew.s === 403, crew);
    const noReason = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 15000, reason: '' });
    check('a reason is required', noReason.s === 400, noReason);
    const same = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 14329.44, reason: 'x' });
    check('the same price is refused', same.s === 400, same);
    const made = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 15000, reason: 'Extra floor cleaned' }, 'manager@x.test');
    check('a manager can create a change order', made.s === 201, made);
    const dup = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 16000, reason: 'Second change' });
    check('only one change can be pending per contract', dup.s === 409, dup);

    // Until approved, the contract keeps its price and the sent invoice is unchanged.
    const before = db.prepare('SELECT value FROM contracts WHERE id=1').get().value;
    check('contract price unchanged while the change is pending', before === 14329.44, before);

    const list = await call('GET', '/api/admin/contracts/1/change-orders');
    const co = list.j.change_orders[0];
    check('the pending change lists its client link', co.status === 'Pending' && /^\/change-order\/[0-9a-f]{32}$/.test(co.approve_url), co);
    const token = co.approve_url.split('/').pop();

    // Client view and approval by link (the public view shows only this change).
    const view = await call('GET', '/api/change-orders/' + token);
    check('client view shows previous and new price and reason', view.s === 200 && view.j.change_order.previous_value === 14329.44 && view.j.change_order.new_value === 15000 && view.j.change_order.reason === 'Extra floor cleaned', view);
    check('client view hides the token and other customers', !('token' in view.j.change_order) && view.j.change_order.customer_name === 'Bernie Saggau', view);
    const page = await fetch(base + '/change-order/' + token).then(r => r.status);
    check('the client page loads', page === 200, page);
    const noName = await call('POST', '/api/change-orders/' + token + '/approve', { name: '' });
    check('the client must type a name', noName.s === 400, noName);
    const ok = await call('POST', '/api/change-orders/' + token + '/approve', { name: 'Bernie Saggau' });
    check('approval by link succeeds', ok.s === 200 && ok.j.status === 'Approved', ok);
    const after = db.prepare('SELECT value FROM contracts WHERE id=1').get().value;
    check('approval updates the contract price', after === 15000, after);
    const inv = db.prepare('SELECT amount FROM invoices WHERE id=1').get().amount;
    check('the sent invoice is not changed', inv === 13392, inv);
    const again = await call('POST', '/api/change-orders/' + token + '/approve', { name: 'Bernie Saggau' });
    check('a second approval is refused', again.s === 409, again);

    // Staff record approval by phone; approval needs a method and a name.
    const c2 = await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 15500, reason: 'Windows added' });
    const pending = (await call('GET', '/api/admin/contracts/1/change-orders')).j.change_orders.find(x => x.status === 'Pending');
    const badMethod = await call('POST', `/api/admin/change-orders/${pending.id}/approve`, { method: 'text', by: 'Bernie' });
    check('approval needs phone, email or owner', badMethod.s === 400, badMethod);
    const noBy = await call('POST', `/api/admin/change-orders/${pending.id}/approve`, { method: 'phone' });
    check('approval needs the name of who gave it', noBy.s === 400, noBy);
    const phone = await call('POST', `/api/admin/change-orders/${pending.id}/approve`, { method: 'phone', by: 'Bernie Saggau' });
    check('phone approval recorded and applied', phone.s === 200 && db.prepare('SELECT value FROM contracts WHERE id=1').get().value === 15500, phone);
    check('the approval is logged', logs.some(l => l.action === 'approved change order' && /phone approval from Bernie Saggau/.test(l.detail)), logs.slice(-2));

    // Cancel only pending changes; a cancelled change leaves the price alone.
    await call('POST', '/api/admin/contracts/1/change-orders', { new_value: 99999, reason: 'Mistake' });
    const pend2 = (await call('GET', '/api/admin/contracts/1/change-orders')).j.change_orders.find(x => x.status === 'Pending');
    const cancel = await call('POST', `/api/admin/change-orders/${pend2.id}/cancel`, {});
    check('a pending change can be cancelled', cancel.s === 200, cancel);
    check('a cancelled change does not change the price', db.prepare('SELECT value FROM contracts WHERE id=1').get().value === 15500, null);
    const cancelAgain = await call('POST', `/api/admin/change-orders/${pend2.id}/cancel`, {});
    check('a cancelled change cannot be cancelled again', cancelAgain.s === 409, cancelAgain);
    // Correcting how an approved change was recorded: owner only, price unchanged, old values logged.
    const byManager = await call('POST', '/api/admin/change-orders/' + pending.id + '/correct-approval', { method: 'owner', by: 'Eric Moore' }, 'manager@x.test');
    check('a manager cannot correct an approval', byManager.s === 403, byManager);
    const corr = await call('POST', '/api/admin/change-orders/' + pending.id + '/correct-approval', { method: 'phone', by: 'Eric Moore', note: 'Owner approved over the phone' });
    check('the owner can correct the recorded method and approver', corr.s === 200 && corr.j.approval_method === 'phone', corr);
    check('correcting the record does not change the price', db.prepare('SELECT value FROM contracts WHERE id=1').get().value === 15500, null);
    check('the correction is logged with the old values', logs.some(l => l.action === 'corrected change order approval' && /was phone approval|was .* by/.test(l.detail)), logs.slice(-1));
    void c2;
  } catch (e) {
    check('change order flow runs', false, String(e && e.message));
  }
  console.log(`\n${pass} change order checks passed, ${fail} failed`);
  srv.close();
  process.exit(fail ? 1 : 0);
});

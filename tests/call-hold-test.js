// Click-to-call respects a stop request: a lead whose notes say to stop calling cannot be dialled from the admin.
// A clean number is not blocked by the contact check. Run: node tests/call-hold-test.js
process.env.NODE_ENV = 'test';
const assert = require('assert');
const Database = require('better-sqlite3');
const express = require('express');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, contact_name TEXT, company TEXT, phone TEXT, email TEXT, status TEXT, details TEXT, follow_up_note TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE customer_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, category TEXT, body TEXT, created_at TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, preview TEXT, sent_at TEXT, created_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, outcome TEXT, summary TEXT, created_at TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, purpose TEXT, created_by TEXT, source TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
`);
const now = new Date().toISOString();
db.prepare("INSERT INTO leads(contact_name,company,phone,email,status,details,created_at,updated_at) VALUES('Stop Person','Ridge Co','5155550111','stop@ridge.test','New','Please stop calling me. Do not call again.',?,?)").run(now, now);
db.prepare("INSERT INTO leads(contact_name,company,phone,email,status,details,created_at,updated_at) VALUES('Clean Person','Clean Co','5155550122','clean@ridge.test','New','Interested in a move-out clean.',?,?)").run(now, now);

const app = express();
app.use(express.json());
require('../calls2')(app, { db, auth: (req, res, next) => { req.user = { email: 'owner@brightclean.test' }; next(); }, logAction: () => {}, clean: s => String(s || ''), isEmail: s => /@/.test(String(s || '')), notify: () => {}, getMailer: () => null, ops: null });

(async () => {
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const B = 'http://127.0.0.1:' + srv.address().port;
  const dial = async to => { const r = await fetch(B + '/api/admin/calls/dial', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  let failed = 0;
  const check = async (name, fn) => { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + ' — ' + e.message); } };
  await check('a lead who asked us to stop calling cannot be dialled', async () => {
    const r = await dial('(515) 555-0111');
    assert.strictEqual(r.status, 409, 'status ' + r.status + ' ' + JSON.stringify(r.body));
    assert.match(r.body.error, /^Not called: .*(stop|asked)/i, 'reason: ' + r.body.error);
  });
  await check('a browser call to a stop-request lead is held too', async () => {
    const r = await fetch(B + '/api/admin/calls/browser-start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: '(515) 555-0111' }) });
    const j = await r.json().catch(() => ({}));
    assert.strictEqual(r.status, 409, 'status ' + r.status + ' ' + JSON.stringify(j));
  });
  await check('a clean number is not blocked by the contact check', async () => {
    const r = await dial('(515) 555-0122');
    assert.notStrictEqual(r.status, 409, 'a clean number was held: ' + JSON.stringify(r.body));
  });
  srv.close();
  console.log(failed ? `\n${failed} failed` : '\nall call-hold checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('call-hold-test ERROR', e); process.exit(1); });

// Appointment proposals from email: one open proposal per conversation, decided once, recorded as a decision only (no calendar
// write). Covers the triage hook and the routes. Run: node tests/appointment-proposals-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const AP = require(path.join(root, 'appointment-proposals.js'));

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT, lead_id INTEGER, site_address TEXT, created_at TEXT);
  CREATE TABLE admin_users(id INTEGER PRIMARY KEY, email TEXT, name TEXT, role TEXT);
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, name TEXT, site_address TEXT, status TEXT, due_date TEXT, progress INTEGER DEFAULT 0);
`);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);
db.prepare("INSERT INTO customers(id,name,company,email) VALUES(2,'Ana Client','Client Co','ana@client.test')").run();

let n = 0;
function email(from, subject, preview, conversation) {
  n += 1;
  db.prepare('INSERT INTO inbox_messages(id,graph_id,from_addr,from_name,subject,preview,received_at,conversation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(n, 'g' + n, from, 'Sender', subject, preview, '2026-12-2' + (n % 9) + 'T10:00:00Z', conversation || null, '2026-12-2' + (n % 9) + 'T10:00:00Z');
  return n;
}
const count = () => db.prepare('SELECT COUNT(*) AS c FROM appointment_proposals').get().c;

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

// 1. An appointment request makes one open proposal.
ok('an appointment request makes one open proposal', () => {
  const id = email('ana@client.test', 'Walkthrough', 'Could we schedule a property walkthrough tomorrow at 10?', 'conv-1');
  const p = AP.recordFromMessage(db, id, {});
  assert.ok(p);
  assert.strictEqual(p.intent, 'appointment_request');
  assert.strictEqual(p.status, 'proposed');
  assert.strictEqual(count(), 1);
});

// 2. Another email in the same conversation does not make a second proposal.
ok('same conversation never makes a duplicate proposal', () => {
  const id = email('ana@client.test', 'Re: Walkthrough', 'Can we move the walkthrough to Thursday at 2?', 'conv-1');
  const p = AP.recordFromMessage(db, id, {});
  assert.strictEqual(count(), 1, 'still one proposal');
  assert.strictEqual(p.inbox_message_id, 1, 'the open proposal is returned');
});

// 3. A different conversation gets its own proposal.
ok('a different conversation gets its own proposal', () => {
  const id = email('new@client.test', 'Visit?', 'Can you come out for a site visit next week?', 'conv-2');
  AP.recordFromMessage(db, id, {});
  assert.strictEqual(count(), 2);
});

// 4. Mail that does not ask for an appointment makes no proposal.
ok('mail with no appointment request makes no proposal', () => {
  const id = email('ana@client.test', 'Invoice 1042', 'Please confirm the payment was received.', 'conv-3');
  assert.strictEqual(AP.recordFromMessage(db, id, {}), null);
  assert.strictEqual(count(), 2);
});

// 5. Our own company mail never makes a proposal.
ok('internal company mail makes no proposal', () => {
  const id = email('info@brightclean.net', 'Walkthrough', 'Please schedule the walkthrough tomorrow.', 'conv-4');
  assert.strictEqual(AP.recordFromMessage(db, id, {}), null);
});

// 6. Confirming records the decision once; a decided proposal cannot be decided again.
ok('confirm records the decision once', () => {
  const p = AP.list(db).find(x => x.conversation_id === 'conv-1');
  const done = AP.decide(db, p.id, 'confirm', 'owner@test');
  assert.strictEqual(done.status, 'confirmed');
  assert.strictEqual(done.decided_by, 'owner@test');
  assert.throws(() => AP.decide(db, p.id, 'dismiss', 'owner@test'), /already confirmed/);
});
ok('an unknown action is refused', () => {
  const p = AP.list(db)[0] || AP.list(db, { status: 'proposed' })[0];
  assert.throws(() => AP.decide(db, p.id, 'reschedule', 'x'), /confirm or dismiss/);
});

// 7. After a decision, a new request in the same conversation starts a new proposal (the old one is closed).
ok('a new request after a decision starts a new proposal', () => {
  const id = email('ana@client.test', 'Walkthrough again', 'Can we reschedule the walkthrough to Friday?', 'conv-1');
  const p = AP.recordFromMessage(db, id, {});
  assert.strictEqual(p.inbox_message_id, id);
  assert.strictEqual(p.intent, 'appointment_change');
  assert.strictEqual(count(), 3);
});

// 8. The triage hook records a proposal when mail arrives, with no separate call.
ok('triage on arrival records the proposal', () => {
  const before = count();
  const id = email('ana@client.test', 'New visit', 'Can we book a site visit for the carpets?', 'conv-5');
  require(path.join(root, 'mail-triage.js')).triageNew(db, id, { from_addr: 'ana@client.test', subject: 'New visit', preview: 'Can we book a site visit for the carpets?', customer_id: 2 });
  assert.strictEqual(count(), before + 1);
});

// 9. Routes: the workspace reports open proposals, the list shows them, and a decision works through the route.
const routes = {};
const app = { get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
require(path.join(root, 'emailcenter.js'))(app, { db, auth, getMailer: () => null });
function call(fn, req) { let out = null; fn(req, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; }
ok('the workspace reports the open proposal count', () => {
  const w = call(routes['/api/admin/email-workspace'], {});
  assert.strictEqual(w.appointment_proposals_open, AP.openCount(db));
  assert.ok(w.appointment_proposals_open >= 1);
});
ok('the route lists open proposals and decides one', () => {
  const list = call(routes['/api/admin/appointment-proposals'], {});
  assert.ok(list.proposals.every(p => p.status === 'proposed'));
  const first = list.proposals[0];
  const r = call(routes['POST /api/admin/appointment-proposals/:id/decide'], { params: { id: String(first.id) }, body: { action: 'dismiss' }, user: { email: 'owner@test' } });
  assert.strictEqual(r.status, 'dismissed');
  const again = call(routes['POST /api/admin/appointment-proposals/:id/decide'], { params: { id: String(first.id) }, body: { action: 'confirm' }, user: { email: 'owner@test' } });
  assert.strictEqual(again.status, 400);
});

// 10. Only the team's decision changes a proposal: no calendar or email code path is involved. Checked by the source.
ok('proposals never touch the calendar or the mailer', () => {
  const src = require('fs').readFileSync(path.join(root, 'appointment-proposals.js'), 'utf8');
  assert.ok(!/graph|calendar|sendMail|getMailer|m365/i.test(src.replace(/\/\/.*$/gm, '')), 'no calendar, graph or mail call in the module');
});

// 11. Confirming opens one internal work item to book the visit; a repeat joins it, and dismissing opens none.
ok('confirming opens one visit task and a repeat joins it', () => {
  const id = email('ana@client.test', 'Visit for the office', 'Can we schedule a site visit for the office on Monday?', 'conv-6');
  const p = AP.recordFromMessage(db, id, {});
  const r = call(routes['POST /api/admin/appointment-proposals/:id/decide'], { params: { id: String(p.id) }, body: { action: 'confirm' }, user: { email: 'owner@test' } });
  assert.strictEqual(r.status, 'confirmed');
  assert.ok(r.work_item_id, 'a work item id is returned');
  const item = db.prepare('SELECT * FROM work_items WHERE id=?').get(r.work_item_id);
  assert.strictEqual(item.kind, 'message');
  assert.strictEqual(item.ref_type, 'appointment_proposal');
  assert.strictEqual(item.ref_id, p.id);
  assert.match(item.title, /^Book visit: /);
  const again = AP.createVisitTask(db, { ...p, status: 'confirmed' }, 'owner@test');
  assert.strictEqual(again, r.work_item_id, 'the repeat joins the same item');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM work_items WHERE ref_type='appointment_proposal' AND ref_id=?").get(p.id).c, 1);
});
ok('dismissing a proposal opens no work item', () => {
  const id = email('ana@client.test', 'Garage visit', 'Can we schedule a site visit for the garage next Tuesday?', 'conv-7');
  const p = AP.recordFromMessage(db, id, {});
  const r = call(routes['POST /api/admin/appointment-proposals/:id/decide'], { params: { id: String(p.id) }, body: { action: 'dismiss' }, user: { email: 'owner@test' } });
  assert.strictEqual(r.status, 'dismissed');
  assert.strictEqual(r.work_item_id, undefined);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM work_items WHERE ref_type='appointment_proposal' AND ref_id=?").get(p.id).c, 0);
});

// 13. The open list shows the customer a proposal's email is linked to, so the team sees whose visit it is.
ok('the list names the linked customer', () => {
  const id = email('ana@client.test', 'Linked visit', 'Can we schedule a visit for the kitchen on Friday?', 'conv-8');
  db.prepare('UPDATE inbox_messages SET customer_id=2 WHERE id=?').run(id);
  AP.recordFromMessage(db, id, {});
  const row = AP.list(db).find(x => x.inbox_message_id === id);
  assert.strictEqual(row.customer_name, 'Ana Client');
  assert.strictEqual(row.customer_company, 'Client Co');
  assert.strictEqual(row.lead_name, null);
});

console.log(`\n${pass} PASS`);

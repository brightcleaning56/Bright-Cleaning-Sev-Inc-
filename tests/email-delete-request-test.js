// Email Center delete requests: success, refusal, failure, missing message, repeats, and a log entry for every request.
// Run: node tests/email-delete-request-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, lead_id INTEGER, customer_id INTEGER, conversation_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, details TEXT, created_at TEXT);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT, lead_id INTEGER);
`);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);

// Outlook stand-in: the test decides whether Outlook is connected and what a move returns.
let connected = true;
let moveError = null;
let account = 'ops-test@example.test';
const moves = [];

// Historical audit evidence written by the older code. It must come through every change unchanged.
db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)")
  .run('owner', 'deleted email', 'email', 1234, 'moved to Outlook Deleted Items', '2026-12-29T10:00:00.000Z');
const historyBefore = db.prepare("SELECT * FROM audit_log WHERE action='deleted email'").all();

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
app.locals.outlookConnected = () => connected;
app.locals.outlookMove = async gid => { moves.push(gid); if (moveError) throw moveError; return {}; };
app.locals.outlookPermissionMissing = e => !!e && (e.status === 401 || e.status === 403);
app.locals.outlookAccount = () => account;
require(path.join(root, 'emailcenter.js'))(app, { db, auth: (req, res, next) => next && next(), getMailer: () => null });

const center = () => { let out = null; routes['/api/admin/email-center']({}, { json: d => { out = d; } }); return out; };
const keys = () => center().messages.map(m => m.key);
const del = async key => { let res = null; await routes['POST /api/admin/email-center/:key/delete']({ params: { key }, user: { email: 'owner@brightclean.net' }, body: {} }, { json: d => { res = { status: 200, ...d }; }, status: s => ({ json: d => { res = { status: s, ...d }; } }) }); return res; };
const auditFor = key => db.prepare("SELECT action, entity_id, details FROM audit_log WHERE entity_id=? ORDER BY id").all(key).map(r => ({ action: r.action, ...JSON.parse(r.details) }));

const ins = (graph, subject) => db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
  .run(graph, 'jane@customer.test', 'Jane', subject, 'preview', '2026-12-30T12:00:00Z', '2026-12-30T12:00:00Z').lastInsertRowid;
const sent = (graph, subject, to) => db.prepare("INSERT INTO sent_messages(graph_id,to_addr,subject,preview,sent_at,created_at) VALUES(?,?,?,?,?,?)")
  .run(graph, to, subject, 'text', '2026-12-30T13:00:00Z', '2026-12-30T13:00:00Z').lastInsertRowid;
const sysSent = (subject, to) => db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)")
  .run(to, subject, 'SECRET BODY TEXT', 'sent', '2026-12-30T14:00:00Z').lastInsertRowid;

let pass = 0;
const check = async (name, fn) => { await fn(); pass++; console.log('PASS', name); };

(async () => {
  // 1. Success: Outlook move runs, the row is hidden, the response says so, and the request is logged.
  const okId = ins('g-ok', 'Shipping notice A');
  await check('successful delete: moved in Outlook, hidden, and logged', async () => {
    const before = keys();
    assert.ok(before.includes('in-' + okId), 'listed before');
    const r = await del('in-' + okId);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.outcome, 'deleted');
    assert.strictEqual(r.outlook, 'moved to Outlook Deleted Items');
    assert.strictEqual(r.subject, 'Shipping notice A');
    assert.deepStrictEqual(moves.slice(-1), ['g-ok'], 'Outlook was asked to move the message');
    assert.ok(!keys().includes('in-' + okId), 'gone from the list');
    const log = auditFor('in-' + okId);
    assert.strictEqual(log.length, 1);
    assert.strictEqual(log[0].action, 'email delete request');
    assert.strictEqual(log[0].outcome, 'deleted');
    assert.strictEqual(log[0].outlook, 'moved to Outlook Deleted Items');
  });

  // 2. Outlook refuses the move (server error): nothing is hidden, the error is returned, and the refusal is logged.
  const failId = ins('g-fail', 'Shipping notice B');
  await check('Outlook refuses the move: row stays visible, error returned, failure logged', async () => {
    moveError = Object.assign(new Error('boom from Graph'), { status: 500 });
    const r = await del('in-' + failId);
    moveError = null;
    assert.strictEqual(r.status, 502);
    assert.ok(/boom from Graph/.test(r.error), 'error text is passed on');
    assert.ok(keys().includes('in-' + failId), 'still listed');
    const log = auditFor('in-' + failId);
    assert.strictEqual(log[0].outcome, 'failed: outlook rejected the move');
    assert.strictEqual(log[0].graph_status, 500);
    assert.ok(!('subject' in log[0]), 'the subject is not stored in the audit entry');
  });

  // 3. Permission missing: 409 with the permission flag, row stays visible, logged.
  const permId = ins('g-perm', 'Shipping notice C');
  await check('missing Outlook permission: 409, row stays, logged', async () => {
    moveError = Object.assign(new Error('Access denied'), { status: 403 });
    const r = await del('in-' + permId);
    moveError = null;
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.permission, true);
    assert.ok(keys().includes('in-' + permId), 'still listed');
    assert.strictEqual(auditFor('in-' + permId)[0].outcome, 'failed: outlook permission missing');
  });

  // 4. Outlook not connected: refused before any hiding, row stays, logged.
  const notConnId = sent('g-nc', 'Quote follow-up', 'bob@customer.test');
  await check('Outlook not connected: refused, row stays, logged', async () => {
    connected = false;
    const r = await del('osent-' + notConnId);
    connected = true;
    assert.strictEqual(r.status, 409);
    assert.ok(keys().includes('osent-' + notConnId), 'still listed');
    assert.strictEqual(auditFor('osent-' + notConnId)[0].outcome, 'refused: outlook not connected');
  });

  // 5. Missing message: 404, nothing hidden, logged.
  await check('missing message: 404 and logged', async () => {
    const r = await del('in-999999');
    assert.strictEqual(r.status, 404);
    assert.strictEqual(auditFor('in-999999')[0].outcome, 'not found');
  });

  // 6. Invalid key: 400, logged.
  await check('invalid key: 400 and logged', async () => {
    const r = await del('bogus-1');
    assert.strictEqual(r.status, 400);
    assert.strictEqual(auditFor('bogus-1')[0].outcome, 'refused: not a deletable email');
  });

  // 7. Repeat request for the same email: no second Outlook call, reported as already deleted, both requests logged.
  await check('repeat delete: no second Outlook call, reported as already deleted, both logged', async () => {
    const moveCount = moves.length;
    const r = await del('in-' + okId);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.outcome, 'already deleted');
    assert.strictEqual(moves.length, moveCount, 'Outlook not asked again');
    const log = auditFor('in-' + okId);
    assert.deepStrictEqual(log.map(x => x.outcome), ['deleted', 'already deleted']);
  });

  // 8. Outlook says the message is already gone (404): hidden, and the note is kept in the log.
  const goneId = ins('g-gone', 'Shipping notice D');
  await check('Outlook already lacks the message: hidden, with the note logged', async () => {
    moveError = Object.assign(new Error('not found'), { status: 404 });
    const r = await del('in-' + goneId);
    moveError = null;
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.outlook, 'moved to Outlook Deleted Items');
    assert.ok(!keys().includes('in-' + goneId), 'hidden');
    assert.strictEqual(auditFor('in-' + goneId)[0].outlook_note, 'Outlook no longer had this message');
  });

  // 9. A system-sent email exists only here: hidden here, logged as hidden in the system.
  const sysId = sysSent('Quote ready', 'carol@customer.test');
  await check('system-only email: hidden here and logged as system-only', async () => {
    const r = await del('out-' + sysId);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.outlook, 'hidden in the system only');
    assert.ok(!keys().includes('out-' + sysId), 'hidden');
    assert.strictEqual(auditFor('out-' + sysId)[0].outlook, 'hidden in the system only');
  });

  // 10. The audit holds no subject and no body, in any entry, including failures.
  await check('audit entries contain no subject or body text', () => {
    const all = db.prepare("SELECT details FROM audit_log WHERE action='email delete request'").all().map(r => r.details).join('\n');
    assert.ok(all.length > 0, 'there are entries to check');
    assert.ok(!/Shipping notice/.test(all), 'no subject in the audit');
    assert.ok(!/Quote ready/.test(all), 'no system-send subject in the audit');
    assert.ok(!/SECRET BODY/.test(all), 'no body in the audit');
  });

  // 11. The mailbox is the connected account, recorded as it is; it is not hardcoded anywhere.
  await check('mailbox identity: connected account recorded; stated reason when unknown or not applicable', async () => {
    const okRows = auditFor('in-' + okId);
    assert.strictEqual(okRows[0].mailbox, 'ops-test@example.test', 'the connected account is recorded');
    account = 'other-mailbox@example.test';
    const r = await del('in-' + ins('g-mb', 'Mailbox check'));
    assert.strictEqual(r.status, 200);
    const newId = db.prepare("SELECT MAX(id) AS id FROM inbox_messages").get().id;
    assert.strictEqual(auditFor('in-' + newId)[0].mailbox, 'other-mailbox@example.test', 'a different account is recorded as that account');
    account = null;
    const unknownId = ins('g-unknown', 'Unknown account check');
    const r2 = await del('in-' + unknownId);
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(auditFor('in-' + unknownId)[0].mailbox, 'not determined', 'unknown account is stated, not guessed');
    account = 'ops-test@example.test';
    connected = false;
    const nc = ins('g-nc2', 'Not connected check');
    await del('in-' + nc);
    connected = true;
    assert.strictEqual(auditFor('in-' + nc)[0].mailbox, 'not connected');
    assert.strictEqual(auditFor('out-' + sysId)[0].mailbox, 'not applicable: system-only send');
  });

  // 12. A failed request that carries an email address in its error text has the address removed from the audit.
  await check('error text in the audit has email addresses removed', async () => {
    const id = ins('g-addr', 'Address check');
    moveError = Object.assign(new Error('Mailbox bob@customer.test is over quota'), { status: 500 });
    const r = await del('in-' + id);
    moveError = null;
    assert.strictEqual(r.status, 502);
    const det = auditFor('in-' + id)[0];
    assert.ok(!/bob@customer\.test/.test(det.error), 'address removed from the audit');
    assert.ok(/\[address\]/.test(det.error), 'a marker shows where it was');
  });

  // 13. Historical audit rows are unchanged.
  await check('historical audit rows are untouched', () => {
    const historyAfter = db.prepare("SELECT * FROM audit_log WHERE action='deleted email'").all();
    assert.deepStrictEqual(historyAfter, historyBefore);
  });

  console.log('\n' + pass + ' passed');
})().catch(err => { console.error('FAIL', err.stack || err.message); process.exit(1); });

// Texts from the Calling Center: the same text to the same number within 10 minutes is refused, including after it was delivered.
// Run: node tests/sms-duplicate-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');

// Texting is switched on for this test only; the provider is a stub that accepts every send.
process.env.TWILIO_ACCOUNT_SID = 'ACtest000000000000000000000000000';
process.env.TWILIO_AUTH_TOKEN = 'test-token';
process.env.TWILIO_SMS_FROM = '+15555550100';
let sends = 0;
global.fetch = async () => { sends++; return { ok: true, status: 201, json: async () => ({ sid: 'SMtest' + sends }), text: async () => '' }; };

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT, phone TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, phone TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, outcome TEXT, created_at TEXT, callback_issue_id INTEGER);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, details TEXT, created_at TEXT);
`);

const routes = {};
const app = { locals: {}, use: () => {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, put: () => {}, patch: () => {}, delete: () => {} };
const logAction = () => {};
const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
require(path.join(root, 'followups.js'))(app, { db, auth: (req, res, next) => next && next(), logAction, clean, getMailer: () => null });

const send = async (body, to) => {
  let out = null;
  await routes['POST /api/admin/messages/sms']({ body: { body, to }, user: { email: 'owner@brightclean.net' } }, { json: d => { out = { status: 200, ...d }; }, status: s => ({ json: d => { out = { status: s, ...d }; } }), type: () => ({ send: () => {} }) });
  return out;
};
const setStatus = (sid, status) => db.prepare('UPDATE sms_messages SET status=? WHERE provider_sid=?').run(status, sid);

let pass = 0;
const check = async (name, fn) => { await fn(); pass++; console.log('PASS', name); };
const NUMBER = '(555) 555-0123';
const TEXT = 'Your crew is booked for Tuesday at 9am.';

(async () => {
  await check('a text is sent once', async () => {
    const r = await send(TEXT, NUMBER);
    assert.strictEqual(r.status, 200, 'first send succeeds: ' + JSON.stringify(r));
    assert.strictEqual(sends, 1);
  });

  await check('the same text is refused while it is still on its way (sent, no receipt yet)', async () => {
    const r = await send(TEXT, NUMBER);
    assert.strictEqual(r.status, 409, 'duplicate refused');
    assert.strictEqual(sends, 1, 'no second provider send');
  });

  await check('the same text is still refused after the carrier delivered it', async () => {
    setStatus('SMtest1', 'delivered'); // the delivery receipt from Twilio arrives in lowercase
    const r = await send(TEXT, NUMBER);
    assert.strictEqual(r.status, 409, 'duplicate refused after delivery: ' + JSON.stringify(r));
    assert.strictEqual(sends, 1, 'no second provider send after delivery');
  });

  await check('a different text to the same number is allowed', async () => {
    const r = await send('Thanks, see you Tuesday.', NUMBER);
    assert.strictEqual(r.status, 200, 'different text allowed');
    assert.strictEqual(sends, 2);
  });

  await check('a text the carrier did not deliver does not block a later attempt', async () => {
    // Only the duplicate rule is checked here: a carrier failure is not a duplicate, so the duplicate rule must not refuse it.
    setStatus('SMtest2', 'undelivered');
    const r = await send('Thanks, see you Tuesday.', NUMBER);
    assert.notStrictEqual(r.status, 409, 'not refused as a duplicate');
  });

  console.log('\n' + pass + ' passed');
})().catch(err => { console.error('FAIL', err.stack || err.message); process.exit(1); });

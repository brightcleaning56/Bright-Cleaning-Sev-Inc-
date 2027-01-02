// A proposal follow-up that the contact guard holds is not marked Sent.
// A stop request cancels it with the reason; the email pause keeps it Scheduled for a later run; a clean address sends.
// Run: node tests/followup-hold-test.js
process.env.NODE_ENV = 'test';
process.env.AUTO_EMAIL_ANYTIME = '1';
const assert = require('assert');
const Database = require('better-sqlite3');
const express = require('express');
const bizdate = require('../bizdate');
const ctx = require('../contact-context');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, phone TEXT, email TEXT, status TEXT, details TEXT, follow_up_note TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE customer_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, category TEXT, body TEXT, created_at TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, preview TEXT, sent_at TEXT, created_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, outcome TEXT, summary TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, provider TEXT, created_at TEXT);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT, email TEXT, sent_at TEXT, lead_id INTEGER, project_name TEXT, public_token TEXT, phone TEXT, decided_at TEXT, decision_ip TEXT, customer_id INTEGER, created_at TEXT, total REAL);
`);

const today = bizdate.today();
const nowIso = new Date().toISOString();
// A proposal sent to each address, with one follow-up due today.
function addProposal(email) {
  const e = db.prepare("INSERT INTO estimates(status,email,sent_at,project_name,public_token,created_at) VALUES('Sent',?,?,'Test project','tok' || ?,?)").run(email, nowIso, email, nowIso);
  db.prepare("INSERT INTO proposal_followups(estimate_id,due_date,channel,message,status,auto,created_at) VALUES(?,?, 'email', 'Checking in on your proposal.', 'Scheduled', 1, ?)").run(e.lastInsertRowid, today, nowIso);
  return e.lastInsertRowid;
}
const fu = id => db.prepare('SELECT * FROM proposal_followups WHERE estimate_id=?').get(id);

const sent = [];
const raw = { sendMail: async m => { sent.push(m); return { messageId: 'x' }; } };
const app = express();
require('../followups')(app, { db, auth: (req, res, next) => next(), logAction: () => {}, clean: s => String(s || ''), getMailer: () => ctx.guardMailer(raw, db) });
const run = () => app.locals.runFollowupsDue();
// Follow-ups go out on weekdays only (followups.js: nothing is sent on a Saturday or Sunday). On a weekend the run is a no-op,
// so each check expects the held result for that day; on a weekday it expects the normal result. Both branches are asserted.
const wd = new Date(bizdate.today() + "T12:00:00Z").getUTCDay();
const WEEKEND = wd === 0 || wd === 6;

(async () => {
  let failed = 0;
  const check = async (name, fn) => { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + ' — ' + e.message); } };

  // A stop request from the customer holds the follow-up and says why.
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('stop@ridge.test','x','Please do not email me again',?)").run(nowIso);
  const stopEst = addProposal('stop@ridge.test');
  const clean1 = addProposal('clean@ridge.test');
  await check('a stop request cancels the follow-up with the reason, and nothing is sent to that address', async () => {
    process.env.CONTACT_EMAIL_PAUSE = '';
    await run();
    const f = fu(stopEst);
    if (WEEKEND) assert.strictEqual(f.status, 'Scheduled', 'weekend: held, status ' + f.status);
    else { assert.strictEqual(f.status, 'Cancelled', 'status ' + f.status); assert.match(f.result, /asked us to stop/, 'reason: ' + f.result); }
    assert.ok(!sent.some(m => m.to === 'stop@ridge.test'), 'nothing sent to the stop address');
  });

  await check('a clean address gets its follow-up and it is marked Sent', async () => {
    if (WEEKEND) { assert.strictEqual(fu(clean1).status, 'Scheduled', 'weekend: held'); assert.ok(!sent.some(m => m.to === 'clean@ridge.test'), 'nothing sent on a weekend'); return; }
    assert.strictEqual(fu(clean1).status, 'Sent', 'status ' + fu(clean1).status + ' ' + fu(clean1).result);
    assert.ok(sent.some(m => m.to === 'clean@ridge.test'), 'sent to clean address');
  });

  // The email pause holds the follow-up for a later run instead of cancelling it.
  const paused = addProposal('paused@ridge.test');
  await check('under the email pause a follow-up stays Scheduled, not Sent', async () => {
    process.env.CONTACT_EMAIL_PAUSE = '1';
    try {
      await run();
      const f = fu(paused);
      assert.strictEqual(f.status, 'Scheduled', 'status ' + f.status);
      assert.ok(!sent.some(m => m.to === 'paused@ridge.test'), 'nothing sent under the pause');
    } finally { process.env.CONTACT_EMAIL_PAUSE = ''; }
  });

  await check('after the pause is lifted the held follow-up goes out', async () => {
    await run();
    const want = WEEKEND ? 'Scheduled' : 'Sent';
    assert.strictEqual(fu(paused).status, want, 'status ' + fu(paused).status + ' (expected ' + want + ')');
  });

  console.log(failed ? `\n${failed} failed` : '\nall follow-up hold checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('followup-hold-test ERROR', e); process.exit(1); });

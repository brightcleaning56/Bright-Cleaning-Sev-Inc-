// A stop request holds the whole email when the person is on cc or bcc, not only on "to".
// Run: node tests/contact-hold-recipients-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const ctx = require('../contact-context');
const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, phone TEXT, email TEXT, status TEXT, details TEXT, follow_up_note TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE customer_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, category TEXT, body TEXT, created_at TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, preview TEXT, sent_at TEXT, created_at TEXT);
  CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, outcome TEXT, summary TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('stop@ridge.test','x','Do not email me again',?)").run(new Date().toISOString());

(async () => {
  const sent = [];
  const raw = { sendMail: async m => { sent.push(m); return { ok: true }; } };
  const g = ctx.guardMailer(raw, db);
  // Stop address on cc: the automated email is held and nothing is sent.
  const onCc = await g.sendMail({ to: 'clean@ridge.test', cc: 'stop@ridge.test', subject: 's', text: 'hi', automated: true });
  assert.strictEqual(onCc.suppressed, true, 'a stop address on cc holds the email');
  assert.strictEqual(sent.length, 0, 'nothing sent when cc is a stop address');
  // Stop address on bcc: held too, and an owner-typed email is refused with the reason.
  const onBcc = await g.sendMail({ to: 'clean@ridge.test', bcc: 'stop@ridge.test', subject: 's', text: 'hi', automated: true });
  assert.strictEqual(onBcc.suppressed, true, 'a stop address on bcc holds the email');
  await assert.rejects(g.sendMail({ to: 'clean@ridge.test', cc: 'stop@ridge.test', subject: 's', text: 'owner note', automated: false }), /Not sent: .*asked us to stop/);
  assert.strictEqual(sent.length, 0, 'owner email with a stop address on cc is not sent');
  // No stop address anywhere: the email goes out.
  await g.sendMail({ to: 'clean@ridge.test', cc: 'other@ridge.test', subject: 's', text: 'hi', automated: true });
  assert.strictEqual(sent.length, 1, 'a clean email still goes out');
  console.log('contact-hold-recipients-test: PASS');
  process.exit(0);
})().catch(e => { console.error('contact-hold-recipients-test FAILED:', e); process.exit(1); });

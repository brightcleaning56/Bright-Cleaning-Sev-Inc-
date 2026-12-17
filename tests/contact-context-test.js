// Read before contact: the system reads a person's notes, earlier calls and earlier emails before it calls, sends or drafts.
// A stop request, or a record that cannot be read, holds the call or the email. Automated mail goes through the guarded mailer.
// Run: node tests/contact-context-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const ctx = require('../contact-context');

const schema = () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, phone TEXT, email TEXT, status TEXT, details TEXT, follow_up_note TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE customer_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, category TEXT, body TEXT, created_at TEXT);
    CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT);
    CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, preview TEXT, sent_at TEXT, created_at TEXT);
    CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, outcome TEXT, summary TEXT, created_at TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
  return db;
};

const R = days => new Date(Date.now() - days * 864e5).toISOString().slice(0, 10); // dates in the fixtures are relative to today
const results = [];
const pending = [];
const check = (name, fn) => { pending.push(Promise.resolve().then(fn).then(() => results.push(['PASS', name]), e => results.push(['FAIL', name + ': ' + e.message]))); };

// 1. A stop request in a lead's note holds the call.
check('a stop request in the lead notes holds a call', () => {
  const db = schema();
  db.prepare("INSERT INTO leads(id,contact_name,phone,email,follow_up_note,created_at) VALUES (1,'Dana','+15155550201','dana@ridge.test','Please do not call me after 5pm, text only','" + R(16) + "')").run();
  const r = ctx.checkBeforeContact(db, { phone: '+15155550201', leadId: 1 });
  assert.strictEqual(r.ok, false, 'held');
  assert.match(r.reason, /asked us to stop/);
});

// 2. The person's own earlier message asking to stop holds the email, even with no note.
check('an earlier message from them asking to stop holds an email', () => {
  const db = schema();
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('pat@ridge.test','Re: quote','Please unsubscribe me from these emails','" + R(7) + "T10:00:00Z')").run();
  assert.strictEqual(ctx.checkBeforeContact(db, { email: 'pat@ridge.test' }).ok, false);
});

// 3. Our own earlier email that happens to contain the words does not hold the next one: only what they said counts.
check('our own earlier wording does not hold a new email', () => {
  const db = schema();
  db.prepare("INSERT INTO sent_messages(to_addr,subject,preview,sent_at,created_at) VALUES ('pat@ridge.test','Re: quote','You can unsubscribe at any time.','" + R(7) + "T10:00:00Z','" + R(7) + "T10:00:00Z')").run();
  assert.strictEqual(ctx.checkBeforeContact(db, { email: 'pat@ridge.test' }).ok, true);
});

// 4. The thread is read in both directions, newest first, and reaches the briefing.
check('earlier emails in both directions reach the briefing', () => {
  const db = schema();
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('lee@corp.test','Access codes','Can you confirm the lobby code?','" + R(12) + "T09:00:00Z')").run();
  db.prepare("INSERT INTO sent_messages(to_addr,subject,preview,sent_at,created_at) VALUES ('lee@corp.test','Re: Access codes','We will confirm the code by Monday.','" + R(11) + "T09:00:00Z','" + R(11) + "T09:00:00Z')").run();
  const c = ctx.readContext(db, { email: 'lee@corp.test' });
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.thread.length, 2);
  assert.strictEqual(c.thread[0].dir, 'to them', 'newest first');
  assert.match(c.briefing, /EARLIER EMAILS/);
  assert.match(c.briefing, /confirm the code by Monday/);
});

// 5. A lead found by phone or id is read for its email thread too.
check('a lead read by id also reads its email thread', () => {
  const db = schema();
  db.prepare("INSERT INTO leads(id,contact_name,phone,email,created_at) VALUES (2,'Sam','(515) 555-0300','sam@shop.test','" + R(16) + "')").run();
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('sam@shop.test','Quote','Thanks, we will decide next week.','" + R(14) + "T09:00:00Z')").run();
  const c = ctx.readContext(db, { leadId: 2 });
  assert.strictEqual(c.thread.length, 1);
});

// 6. A record that cannot be read blocks the contact (not an empty history).
check('an unreadable record blocks the contact', () => {
  const db = schema();
  db.exec('DROP TABLE inbox_messages; CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY, unrelated TEXT);');
  const r = ctx.checkBeforeContact(db, { email: 'x@y.test' });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /could not read/);
});

// 7. No records at all is a normal first contact: allowed, and the briefing says so.
check('no earlier records is a clean first contact', () => {
  const db = schema();
  const c = ctx.readContext(db, { email: 'new@prospect.test', phone: '+15155550999' });
  assert.strictEqual(c.ok, true);
  assert.match(c.briefing, /No earlier notes/);
  assert.strictEqual(ctx.checkBeforeContact(db, { email: 'new@prospect.test' }).ok, true);
});

// 8. A database with none of the tables is still a clean history (a fresh install), not an error.
check('missing tables read as empty history', () => {
  const db = new Database(':memory:');
  assert.strictEqual(ctx.checkBeforeContact(db, { email: 'a@b.test', phone: '+15155550100' }).ok, true);
});

// 9. The guarded mailer: automated mail to a stop-request address is not sent; owner mail and clean automated mail pass through.
check('the guarded mailer holds automated mail to a stop request, and passes the rest', async () => {
  const db = schema();
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES ('stop@ridge.test','x','Do not email me again','" + R(7) + "T10:00:00Z')").run();
  const sent = [];
  const raw = { sendMail: async m => { sent.push(m.to); return { ok: true }; }, verify: () => 'verified' };
  const g = ctx.guardMailer(raw, db);
  assert.strictEqual(g.verify(), 'verified', 'other methods still work');
  const held = await g.sendMail({ to: 'stop@ridge.test', subject: 's', text: 'hi', automated: true });
  assert.strictEqual(held.suppressed, true);
  assert.deepStrictEqual(sent, [], 'nothing sent to the stop address');
  await g.sendMail({ to: 'clean@ridge.test', subject: 's', text: 'hi', automated: true });
  // Owner-typed mail to a stop-request person is held too, and the owner gets the reason as an error (not a false "sent").
  await assert.rejects(g.sendMail({ to: 'stop@ridge.test', subject: 's', text: 'owner note', automated: false }), /Not sent: .*asked us to stop/);
  assert.deepStrictEqual(sent, ['clean@ridge.test'], 'owner-typed mail to a stop request is not sent');
  await g.sendMail({ to: 'clean@ridge.test', subject: 's', text: 'owner note', automated: false });
  assert.deepStrictEqual(sent, ['clean@ridge.test', 'clean@ridge.test'], 'owner-typed mail to a clean address passes');
  const log = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='automated email held'").get().n;
  const ownerLog = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='email held'").get().n;
  assert.strictEqual(log, 1, 'the automated hold is logged once');
  assert.strictEqual(ownerLog, 1, 'the owner hold is logged once');
});

// 11. The stop lasts one year from the request, then contact may resume. A newer request starts a new year.
check('a stop request holds for one year, then lifts; a newer one starts a new year', () => {
  const days = n => new Date(Date.now() - n * 864e5).toISOString();
  const add = (db, from, preview, n) => db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at) VALUES (?,'x',?,?)").run(from, preview, days(n));
  const old = schema();
  add(old, 'old@ridge.test', 'Please unsubscribe me', 400);
  assert.strictEqual(ctx.checkBeforeContact(old, { email: 'old@ridge.test' }).ok, true, '400 days ago: the year is over');
  const recent = schema();
  add(recent, 'new@ridge.test', 'Please unsubscribe me', 30);
  assert.strictEqual(ctx.checkBeforeContact(recent, { email: 'new@ridge.test' }).ok, false, '30 days ago: still inside the year');
  // A newer request starts a new year: an old stop plus a recent one holds.
  add(old, 'old@ridge.test', 'not interested', 3);
  assert.strictEqual(ctx.checkBeforeContact(old, { email: 'old@ridge.test' }).ok, false, 'a newer stop starts a new year');
  // The stop is found even when it is older than the newest fifteen messages.
  const deep = schema();
  add(deep, 'deep@ridge.test', 'Stop emailing us', 100);
  for (let i = 0; i < 20; i++) add(deep, 'deep@ridge.test', 'Thanks for the update', i + 1);
  assert.strictEqual(ctx.checkBeforeContact(deep, { email: 'deep@ridge.test' }).ok, false, 'an old stop beyond the newest 15 still holds');
});

// 10. Customer notes are read through the lead's customer link, or a customer with the same email; a stop note on the customer holds the call.
check('customer notes are read through the lead link or the email, and a stop note holds', () => {
  const db = schema();
  db.exec('CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, email TEXT); ALTER TABLE leads ADD COLUMN customer_id INTEGER;');
  db.prepare("INSERT INTO customers(id,name,email) VALUES (5,'Ridge','office@ridge.test')").run();
  db.prepare("INSERT INTO customer_notes(customer_id,category,body,created_at) VALUES (5,'General','Gate code is 4471, keys at the front desk','" + R(16) + "')").run();
  db.prepare("INSERT INTO leads(id,contact_name,phone,email,customer_id,created_at) VALUES (3,'Ann','+15155550333','ann@ridge.test',5,'" + R(16) + "')").run();
  const byLead = ctx.readContext(db, { leadId: 3 });
  assert.ok(byLead.notes.some(n => /Gate code/.test(n.text)), 'note found through the lead link');
  const byEmail = ctx.readContext(db, { email: 'office@ridge.test' });
  assert.ok(byEmail.notes.some(n => /Gate code/.test(n.text)), 'note found through the customer email');
  db.prepare("INSERT INTO customer_notes(customer_id,category,body,created_at) VALUES (5,'General','Do not call the office after 4pm','" + R(15) + "')").run();
  assert.strictEqual(ctx.checkBeforeContact(db, { email: 'office@ridge.test' }).ok, false, 'a stop note on the customer holds');
});

// 12. The global email pause is off by default. When CONTACT_EMAIL_PAUSE is on, mail to outside addresses is held
// (automated quietly, owner-typed with an error), while the office's own inboxes still get mail.
// This one changes process.env, so it runs alone after the others (the checks above run concurrently and read the env).
const pauseName = 'the global email pause holds outside mail only when switched on';
const pauseTest = async () => {
  const saved = { p: process.env.CONTACT_EMAIL_PAUSE, n: process.env.NOTIFY_EMAIL };
  try {
    delete process.env.CONTACT_EMAIL_PAUSE;
    process.env.NOTIFY_EMAIL = 'office@brightclean.test';
    const db = schema();
    const sent = [];
    const raw = { sendMail: async m => { sent.push(m.to); return { ok: true }; } };
    const g = ctx.guardMailer(raw, db);
    await g.sendMail({ to: 'customer@ridge.test', subject: 's', text: 'hi', automated: true });
    assert.deepStrictEqual(sent, ['customer@ridge.test'], 'switch off: mail goes out as before');
    process.env.CONTACT_EMAIL_PAUSE = '1';
    const held = await g.sendMail({ to: 'customer@ridge.test', subject: 's', text: 'hi', automated: true });
    assert.strictEqual(held.suppressed, true, 'switch on: automated outside mail is held');
    await assert.rejects(g.sendMail({ to: 'customer@ridge.test', subject: 's', text: 'owner', automated: false }), /Not sent: email pause is on/);
    await g.sendMail({ to: 'office@brightclean.test', subject: 's', text: 'alert', automated: true });
    await g.sendMail({ to: 'Office <OFFICE@brightclean.test>', subject: 's', text: 'alert', automated: true });
    assert.deepStrictEqual(sent, ['customer@ridge.test', 'office@brightclean.test', 'Office <OFFICE@brightclean.test>'], 'switch on: our own inboxes still get mail');
    const logged = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE details LIKE '%email pause%'").get().n;
    assert.strictEqual(logged, 2, 'each pause hold is logged');
  } finally {
    if (saved.p === undefined) delete process.env.CONTACT_EMAIL_PAUSE; else process.env.CONTACT_EMAIL_PAUSE = saved.p;
    if (saved.n === undefined) delete process.env.NOTIFY_EMAIL; else process.env.NOTIFY_EMAIL = saved.n;
  }
};

Promise.all(pending).then(() => pauseTest().then(() => results.push(['PASS', pauseName]), e => results.push(['FAIL', pauseName + ': ' + e.message]))).then(() => {
  let failed = 0;
  for (const [status, name] of results) { if (status === 'FAIL') failed++; console.log(`${status} ${name}`); }
  if (failed) { console.log(`FAIL ${failed} contact-context checks failed`); process.exit(1); }
  console.log('contact-context: all checks passed');
});

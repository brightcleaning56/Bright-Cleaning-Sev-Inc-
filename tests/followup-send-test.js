// Automatic follow-ups: only leads that already had an email, whose date has come, with limits on count, gap, and per day.
// No server needed. Run: node tests/followup-send-test.js
// Business hours are tested elsewhere; this test checks follow-up rules, so it runs as if inside business hours (otherwise it fails on weekends and evenings).
process.env.AUTO_EMAIL_ANYTIME = '1';
const assert = require('assert');
const Database = require('better-sqlite3');
const lc = require('../leadclass');
const bizdate = require('../bizdate');
const lp = require('../leadlog');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, ai TEXT, follow_up_date TEXT, follow_up_note TEXT, status TEXT DEFAULT 'New', customer_id INTEGER, created_at TEXT, updated_at TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, provider TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE ai_outcomes(id INTEGER PRIMARY KEY, created_at TEXT, kind TEXT, ref_id INTEGER, outcome TEXT, draft TEXT, final TEXT);
`);
const iso = d => new Date(d).toISOString();
const today = bizdate.today();
const daysAgo = n => iso(Date.now() - n * 864e5);
const addLead = (id, o = {}) => db.prepare(`INSERT INTO leads(id,contact_name,company,email,phone,address,details,origin,follow_up_date,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  .run(id, o.name || 'Pat Jones', o.company || 'Jones Co', o.email || `pat${id}@jonesco.com`, '515-555-0100', '1 Main St', 'Move-out clean.', o.origin || 'website', o.due === undefined ? today : o.due, o.status || 'New', daysAgo(5));
const sentEmail = (to, when) => db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)").run(to, 'Intro', 'b', 'sent', when);
const sentFollowUps = id => db.prepare("SELECT COUNT(*) n FROM audit_log WHERE entity='lead' AND entity_id=? AND action='sent follow-up email'").get(id).n;

const sent = [];
const mailer = { sendMail: async m => { sent.push(m); return { messageId: 'x' }; } };
const touch = (id, date) => db.prepare('UPDATE leads SET follow_up_date=? WHERE id=?').run(date, id);
const one = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id);

(async () => {
  // 1. A lead emailed 5 days ago, due today: gets one check-in, and its next date moves to a later day.
  addLead(1); sentEmail('pat1@jonesco.com', daysAgo(5));
  assert.strictEqual((await lc.sendFollowUp(db, mailer, one(1), touch)).sent, true);
  assert.strictEqual(sent.length, 1);
  assert.ok(!/\$/.test(sent[0].text), 'no price in the check-in');
  assert.ok(lc.introIsSafe({ subject: sent[0].subject, body: sent[0].text }));
  assert.ok(one(1).follow_up_date > today, 'next follow-up is scheduled later: ' + one(1).follow_up_date);
  assert.strictEqual(sentFollowUps(1), 1);
  console.log('PASS  a lead emailed before gets one check-in and a later next date');

  // 2. No earlier email: nothing is sent (the intro is a different path).
  addLead(2); assert.strictEqual((await lc.sendFollowUp(db, mailer, one(2), touch)).reason, 'no earlier email to follow up on');
  console.log('PASS  a lead with no earlier email is not sent a follow-up');

  // 3. Emailed an hour ago: waits for the gap.
  addLead(3); sentEmail('pat3@jonesco.com', iso(Date.now() - 36e5));
  assert.strictEqual((await lc.sendFollowUp(db, mailer, one(3), touch)).reason, 'emailed too recently');
  console.log('PASS  a lead emailed in the last 48 hours waits');

  // 4. Already had three follow-ups: left for a person.
  addLead(4); sentEmail('pat4@jonesco.com', daysAgo(10));
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES('automation','sent follow-up email','lead',4,'x',?)").run(daysAgo(3 + i));
  assert.strictEqual((await lc.sendFollowUp(db, mailer, one(4), touch)).reason, 'third follow-up reached; a person follows up');
  console.log('PASS  a lead past three follow-ups is left for a person');

  // 5. Not from a public or outbound source: not sent.
  addLead(5, { origin: 'outbound' }); sentEmail('pat5@jonesco.com', daysAgo(5));
  assert.strictEqual((await lc.sendFollowUp(db, mailer, one(5), touch)).reason, 'not an eligible source');
  console.log('PASS  outbound leads never get automatic follow-ups');

  // 6. Suppressed address: not sent.
  addLead(6); sentEmail('pat6@jonesco.com', daysAgo(5));
  const blocked = { sendMail: async () => ({ suppressed: true, reason: 'unsubscribed' }) };
  assert.strictEqual((await lc.sendFollowUp(db, blocked, one(6), touch)).sent, false);
  assert.strictEqual(sentFollowUps(6), 0, 'a suppressed send is not counted');
  console.log('PASS  a suppressed address is not sent to');

  // 7. Daily cap: twelve eligible leads send exactly ten in one run; a second run the same day sends none.
  for (let i = 10; i < 22; i++) { addLead(i); sentEmail(`pat${i}@jonesco.com`, daysAgo(5)); }
  const dayAgo = iso(Date.now() - 864e5);
  const alreadyToday = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='sent follow-up email' AND created_at>=?").get(dayAgo).n;
  const before = sent.length;
  const sweep = lc.startFollowUpSweep(db, () => mailer, () => true, touch);
  await sweep();
  assert.strictEqual(sent.length - before, 10 - alreadyToday, 'the run stops at ten in 24 hours (' + alreadyToday + ' already sent)');
  const afterFirst = sent.length;
  await sweep();
  assert.strictEqual(sent.length, afterFirst, 'a second run the same day sends nothing more');
  console.log('PASS  the daily cap holds across runs');

  // 8. They wrote to us after our last email: a person answers; nothing is sent. An older reply does not hold it.
  db.exec('CREATE TABLE IF NOT EXISTS inbox_messages(id INTEGER PRIMARY KEY, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT, created_at TEXT)');
  addLead(8); sentEmail('pat8@jonesco.com', daysAgo(5));
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at,created_at) VALUES('pat8@jonesco.com','Re: intro','Yes, call me Thursday.',?,?)").run(daysAgo(1), daysAgo(1));
  const before8 = sent.length, r8 = await lc.sendFollowUp(db, mailer, one(8), touch);
  assert.strictEqual(r8.sent, false, 'held after they wrote'); assert.match(r8.reason, /wrote to us after/);
  assert.strictEqual(sent.length, before8, 'nothing sent');
  addLead(9); sentEmail('pat9@jonesco.com', daysAgo(5));
  db.prepare("INSERT INTO inbox_messages(from_addr,subject,preview,received_at,created_at) VALUES('pat9@jonesco.com','Re: intro','Thanks, not right now.',?,?)").run(daysAgo(9), daysAgo(9));
  assert.strictEqual((await lc.sendFollowUp(db, mailer, one(9), touch)).sent, true, 'an older reply does not hold the follow-up');
  console.log('PASS  a lead who wrote after our last email is left for a person; an older reply does not hold it');

  console.log('\nall follow-up checks passed');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

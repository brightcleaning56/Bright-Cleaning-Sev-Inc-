// Every outreach (email, text, CRM email) sets the lead's next follow-up when none is set.
// A date a person chose is kept, and won, lost or archived leads get none.
// Run: node tests/outreach-followup-test.js
const Database = require('better-sqlite3');
const leadlog = require('../leadlog');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { results.push('PASS'); console.log('PASS  ' + name); },
    (e) => { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT, follow_up_date TEXT, follow_up_note TEXT, ai TEXT, updated_at TEXT);
    CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, kind TEXT, summary TEXT, detail TEXT, actor TEXT, created_at TEXT);`);
  // The real touchLead writes the follow-up; this stand-in records the same fields.
  const app = { locals: { touchLead: (id, date, note) => db.prepare('UPDATE leads SET follow_up_date=?, follow_up_note=? WHERE id=?').run(date, note, id) } };
  return { db, app };
}

(async () => {
  await check('a text sent to a lead with no follow-up sets one', () => {
    const { db, app } = fixture();
    db.prepare("INSERT INTO leads(id,status,follow_up_date,ai) VALUES(1,'New',NULL,'{}')").run();
    leadlog.scheduleAfterOutreach(db, app, 1, 'Text sent: hello', 'owner');
    const f = db.prepare('SELECT follow_up_date d FROM leads WHERE id=1').get().d;
    assert(/^\d{4}-\d{2}-\d{2}$/.test(f || ''), 'expected a follow-up date, got ' + f);
  });

  await check('an email sent from the CRM sets a follow-up on a lead with none', () => {
    const { db, app } = fixture();
    db.prepare("INSERT INTO leads(id,status,follow_up_date,ai) VALUES(2,'In Review',NULL,'{}')").run();
    leadlog.scheduleAfterOutreach(db, app, 2, 'Email sent: Quote', 'owner');
    assert(db.prepare('SELECT follow_up_date d FROM leads WHERE id=2').get().d, 'no follow-up set after CRM email');
  });

  await check('an existing follow-up date chosen by a person is kept', () => {
    const { db, app } = fixture();
    db.prepare("INSERT INTO leads(id,status,follow_up_date,ai) VALUES(3,'New','2026-12-30','{}')").run();
    leadlog.scheduleAfterOutreach(db, app, 3, 'Text sent: hi', 'owner');
    assert(db.prepare('SELECT follow_up_date d FROM leads WHERE id=3').get().d === '2026-12-30', 'existing date was overwritten');
  });

  await check('won, lost and archived leads get no follow-up', () => {
    const { db, app } = fixture();
    for (const [id, st] of [[4, 'Won'], [5, 'Lost'], [6, 'Archived']]) db.prepare('INSERT INTO leads(id,status,follow_up_date,ai) VALUES(?,?,NULL,?)').run(id, st, '{}');
    for (const id of [4, 5, 6]) leadlog.scheduleAfterOutreach(db, app, id, 'Text sent: x', 'owner');
    for (const id of [4, 5, 6]) assert(!db.prepare('SELECT follow_up_date d FROM leads WHERE id=?').get(id).d, 'lead ' + id + ' got a follow-up');
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

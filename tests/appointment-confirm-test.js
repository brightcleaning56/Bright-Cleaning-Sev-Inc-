/* Appointment confirmations: the switch, who gets one, the template, and never twice. Uses a fake mailer. */
const Database = require('better-sqlite3');
const { runOnce, body } = require('../appointment-confirm');
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); } }

const TODAY = '2026-12-08';
// The sweep sends in business hours only; the rules are tested here at any hour.
process.env.AUTO_EMAIL_ANYTIME = '1';
function setup(switchOn) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE ai_settings(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
    CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, email TEXT);
    CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, date TEXT, start_time TEXT, end_time TEXT, address TEXT, customer_id INTEGER, status TEXT);`);
  if (switchOn) db.prepare("INSERT INTO ai_settings(key,value) VALUES('auto_appointment_confirm','1')").run();
  db.prepare("INSERT INTO customers(id,name,email) VALUES(1,'Dana Ruiz','dana@ridge.test'),(2,'No Email',''),(3,'Pat Lee','pat@lee.test')").run();
  const v = db.prepare('INSERT INTO visits(title,date,start_time,end_time,address,customer_id,status) VALUES(?,?,?,?,?,?,?)');
  v.run('Office clean', '2026-12-09', '08:00', '10:00', '1 Main St, Des Moines', 1, 'Scheduled'); // due: tomorrow, has email
  v.run('Tentative job', '2026-12-09', '08:00', null, null, 3, 'Tentative');                        // not confirmed: tentative
  v.run('Far away job', '2026-12-20', '08:00', null, null, 3, 'Scheduled');                          // outside the 2-day window
  v.run('No email job', '2026-12-09', null, null, null, 2, 'Scheduled');                             // no customer email
  v.run('Cancelled job', '2026-12-09', '09:00', null, null, 3, 'Cancelled');                         // not confirmed: cancelled
  const sent = [];
  const mailer = { sendMail: async m => { sent.push(m); return { ok: true }; } };
  return { db, sent, mailer };
}

(async () => {
  await check('off by default: no confirmations are sent while the switch is off', async () => {
    const { db, sent, mailer } = setup(false);
    const n = await runOnce({ db, mailer, today: TODAY });
    assert(n === 0 && sent.length === 0, 'sent ' + n);
  });
  await check('switch on: only the scheduled visit in the window with an email gets a confirmation', async () => {
    const { db, sent, mailer } = setup(true);
    const n = await runOnce({ db, mailer, today: TODAY });
    assert(n === 1 && sent.length === 1 && sent[0].to === 'dana@ridge.test', JSON.stringify({ n, to: sent.map(s => s.to) }));
    assert(sent[0].automated === true && /Office clean/.test(sent[0].text) && /1 Main St/.test(sent[0].text) && /8:00 to 10:00/.test(sent[0].text), 'content');
    return 'one visit confirmed';
  });
  await check('never sent twice for the same visit', async () => {
    const { db, sent, mailer } = setup(true);
    await runOnce({ db, mailer, today: TODAY });
    const again = await runOnce({ db, mailer, today: TODAY });
    assert(again === 0 && sent.length === 1, 'second run sent ' + again);
  });
  await check('a suppressed address is not logged as confirmed, so it is retried later', async () => {
    const { db } = setup(true);
    const mailer = { sendMail: async () => ({ suppressed: true, reason: 'unsubscribed' }) };
    const n = await runOnce({ db, mailer, today: TODAY });
    assert(n === 0 && db.prepare("SELECT COUNT(*) n FROM audit_log").get().n === 0, 'logged anyway');
  });
  await check('template: a time-less visit says the time is to be confirmed, and no address shows as to be confirmed', async () => {
    const t = body({ name: 'Pat Lee', title: 'Walkthrough', date: '2026-12-09', start_time: null, end_time: null, address: null });
    assert(/Hello Pat/.test(t) && /Time: to be confirmed/.test(t) && /Address: to be confirmed/.test(t) && /515\) 303-3024/.test(t), t);
  });
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
})();

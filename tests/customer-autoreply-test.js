/* Customer auto-reply: the gate, what is never answered automatically, and the send path. Uses fake AI and mailer. */
const Database = require('better-sqlite3');
// The rules below are tested at any hour; the business-hours gate is checked by automation-guard tests.
process.env.AUTO_EMAIL_ANYTIME = '1';
const { handle, decide, DAILY_CAP, PRICE_RE } = require('../customer-autoreply');
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); } }

function setup(switchOn) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE ai_settings(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
  if (switchOn) db.prepare("INSERT INTO ai_settings(key,value) VALUES('auto_customer_reply','1')").run();
  const sent = [];
  const mailer = { sendMail: async m => { sent.push(m); return { ok: true }; } };
  const aiCall = async () => 'Thanks for your message, Dana. A team member will follow up with you today. You can also reply here or call us at +1 (515) 303-3024.';
  return { db, sent, mailer, aiCall };
}
const msg = (over = {}) => ({ from_addr: 'dana@ridge.test', from_name: 'Dana Ruiz', subject: 'Question about Tuesday cleaning', preview: 'Hi, can you confirm the access code for the lobby door? Thanks.', customer_id: 7, ...over });

(async () => {
  await check('off by default: nothing is sent while the switch is off', async () => {
    const { db, sent, mailer, aiCall } = setup(false);
    const r = await handle({ db, mailer, aiCall, msg: msg() });
    assert(!r.sent && /switch is off/.test(r.reason) && sent.length === 0, JSON.stringify(r));
  });
  await check('an existing customer gets one acknowledgement when the switch is on, logged to the audit trail', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    const r = await handle({ db, mailer, aiCall, msg: msg() });
    assert(r.sent && sent.length === 1 && sent[0].to === 'dana@ridge.test' && sent[0].subject === 'Re: Question about Tuesday cleaning' && sent[0].automated === true, JSON.stringify(r));
    assert(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='sent automatic customer reply' AND entity_id=7").get().n === 1, 'not logged');
    return 'sent to the customer and logged';
  });
  await check('prospects (no customer record) are never answered automatically', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    const r = await handle({ db, mailer, aiCall, msg: msg({ customer_id: null }) });
    assert(!r.sent && /prospects/.test(r.reason) && sent.length === 0, JSON.stringify(r));
  });
  await check('messages about price, scheduling, complaints or damage stay with a person', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    const cases = ['How much would a final clean cost?', 'Can we reschedule Tuesday?', 'I want a refund, the floors were damaged', 'We are unhappy with the last visit', 'Please send the contract'];
    for (const preview of cases) { const r = await handle({ db, mailer, aiCall, msg: msg({ subject: 'Hello', preview }) }); assert(!r.sent && r.reason === 'needs a person', preview + ' -> ' + JSON.stringify(r)); }
    assert(sent.length === 0, 'something was sent');
  });
  await check('automatic mail (no-reply senders, out-of-office replies) is ignored', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    const a = await handle({ db, mailer, aiCall, msg: msg({ from_addr: 'noreply@ridge.test' }) });
    const b = await handle({ db, mailer, aiCall, msg: msg({ subject: 'Automatic reply: Out of office' }) });
    assert(!a.sent && !b.sent && sent.length === 0, JSON.stringify({ a, b }));
  });
  await check('one automatic reply per customer per 24 hours', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    await handle({ db, mailer, aiCall, msg: msg() });
    const again = await handle({ db, mailer, aiCall, msg: msg({ subject: 'Another question', preview: 'Also, which door do we use?' }) });
    assert(!again.sent && /24 hours/.test(again.reason) && sent.length === 1, JSON.stringify(again));
  });
  await check('daily cap across all customers', async () => {
    const { db, sent, mailer, aiCall } = setup(true);
    for (let i = 0; i < DAILY_CAP; i++) { const r = await handle({ db, mailer, aiCall, msg: msg({ customer_id: 100 + i }) }); assert(r.sent, 'send ' + i); }
    const over = await handle({ db, mailer, aiCall, msg: msg({ customer_id: 999 }) });
    assert(!over.sent && /daily limit/.test(over.reason) && sent.length === DAILY_CAP, JSON.stringify(over));
  });
  await check('a draft that states a price is never sent', async () => {
    const { db, sent, mailer } = setup(true);
    const aiCall = async () => 'That will be about $250 for the office, and a team member will confirm.';
    const r = await handle({ db, mailer, aiCall, msg: msg() });
    assert(!r.sent && /not safe/.test(r.reason) && sent.length === 0, JSON.stringify(r));
    assert(PRICE_RE.test('$250') && PRICE_RE.test('2 dollars per sq ft') && !PRICE_RE.test('Call 515-303-3024 today'), 'price pattern');
  });
  await check('a mailer block is reported and not logged as sent', async () => {
    const { db, aiCall } = setup(true);
    const mailer = { sendMail: async () => ({ suppressed: true, reason: 'unsubscribed' }) };
    const r = await handle({ db, mailer, aiCall, msg: msg() });
    assert(!r.sent && /blocked/.test(r.reason) && db.prepare("SELECT COUNT(*) n FROM audit_log").get().n === 0, JSON.stringify(r));
  });
  await check('decide() with AI off skips', async () => {
    assert(/AI is off/.test(decide({ enabled: true, aiReady: false, customer: true, from: 'a@b.test', subject: 'x', preview: 'y' })), 'ai off');
    assert(decide({ enabled: true, aiReady: true, customer: true, from: 'a@b.test', subject: 'x', preview: 'thanks' }) === null, 'ok case');
  });
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
})();

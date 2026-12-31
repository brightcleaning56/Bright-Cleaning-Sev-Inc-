// Outlook non-delivery notices (NDR): the notice names the address that bounced, and the outgoing email to that address shows Bounced.
// In-memory database; no mail is sent. Run: node tests/ndr-bounce-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const { markBouncedFromNdr } = require('../ndr-bounce.js');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, status TEXT, created_at TEXT, bounced_at TEXT, bounce_reason TEXT);
`);
require('../emailsuppress.js').ensure(db);
const now = new Date().toISOString();
const old = new Date(Date.now() - 30 * 864e5).toISOString();
const ins = (to, at, bounced = null) => db.prepare('INSERT INTO email_log(to_addr,subject,status,created_at,bounced_at) VALUES(?,?,?,?,?)').run(to, 'Quote', 'sent', at, bounced).lastInsertRowid;
const outId = ins('bounce-test@example.invalid', now);
const oldId = ins('old@example.invalid', old);
const results = [];
const check = (name, fn) => { try { fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

const notice = 'Undeliverable: Phase 3 bounce test - ignore';
const preview = 'Delivery has failed to these recipients or groups: bounce-test@example.invalid The recipient address was not found.';

check('an NDR marks the matching outgoing email Bounced', () => {
  const r = markBouncedFromNdr(db, 'info@brightclean.net', notice, preview);
  assert.deepStrictEqual(r, { id: outId, address: 'bounce-test@example.invalid' });
  const row = db.prepare('SELECT bounced_at, bounce_reason FROM email_log WHERE id=?').get(outId);
  assert.ok(row.bounced_at, 'bounced_at set');
  assert.ok(/Outlook non-delivery notice/.test(row.bounce_reason));
});
check('the address is suppressed as bounced', () => {
  const s = db.prepare('SELECT reason FROM email_suppression WHERE address=?').get('bounce-test@example.invalid');
  assert.ok(s, 'suppression row exists');
  assert.strictEqual(s.reason, 'bounced');
});
check('a notice from mailer-daemon also counts', () => {
  const id = ins('daemon@example.invalid', now);
  const r = markBouncedFromNdr(db, 'MAILER-DAEMON@outlook.com', 'Delivery Status Notification', 'Failed: daemon@example.invalid');
  assert.strictEqual(r.id, id);
});
check('an ordinary email that mentions an address is not treated as a bounce', () => {
  const id = ins('mention@example.invalid', now);
  assert.strictEqual(markBouncedFromNdr(db, 'customer@client.test', 'Re: quote', 'please reply to mention@example.invalid'), null);
  assert.strictEqual(db.prepare('SELECT bounced_at FROM email_log WHERE id=?').get(id).bounced_at, null);
});
check('a sent email older than 14 days is not changed', () => {
  assert.strictEqual(markBouncedFromNdr(db, 'postmaster@outlook.com', notice, 'old@example.invalid'), null);
  assert.strictEqual(db.prepare('SELECT bounced_at FROM email_log WHERE id=?').get(oldId).bounced_at, null);
});
check('an already-bounced email is not marked twice', () => {
  assert.strictEqual(markBouncedFromNdr(db, 'info@brightclean.net', notice, preview), null);
});
check('a customer question with an Undelivered subject is not treated as a bounce', () => {
  const id = ins('question@example.invalid', now);
  assert.strictEqual(markBouncedFromNdr(db, 'customer@client.test', 'Undelivered?', 'Did my quote arrive? Please send it again to question@example.invalid'), null);
  assert.strictEqual(db.prepare('SELECT bounced_at FROM email_log WHERE id=?').get(id).bounced_at, null);
});
check('an address with no matching sent email changes nothing', () => {
  assert.strictEqual(markBouncedFromNdr(db, 'info@brightclean.net', notice, 'nobody@nowhere.invalid'), null);
});
console.log(`${results.filter(x => x === 'PASS').length} passed, ${results.filter(x => x === 'FAIL').length} failed`);
if (results.includes('FAIL')) process.exit(1);

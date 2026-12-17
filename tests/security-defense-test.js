// Unit checks for the hacker defense rules (security-defense.js). Uses an in-memory database; no server needed.
const Database = require('better-sqlite3');
const sec = require('../security-defense');

let failures = 0;
function check(name, ok, evidence) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [security] ${name}${ok ? '' : '  -> ' + evidence}`);
  if (!ok) failures++;
}

const db = new Database(':memory:');
sec.ensure(db);
const EMAIL = 'owner@example.test';
const PUBLIC_IP = '203.0.113.7';
const t0 = Date.now();

// 1. Private addresses are never blocked by address rules.
check('private addresses are recognised', sec.isPrivate('10.0.0.5') && sec.isPrivate('::ffff:192.168.1.4') && sec.isPrivate('127.0.0.1') && sec.isPrivate('172.20.1.1'), '');
check('public addresses are not private', !sec.isPrivate('203.0.113.7') && !sec.isPrivate('172.32.0.1'), '');

// 2. Account lock after repeated wrong passwords, then it lifts after 15 minutes.
for (let i = 0; i < sec.ACCT_MAX - 1; i++) sec.loginFailed(db, { email: EMAIL, ip: PUBLIC_IP, now: t0 + i });
check('account not locked before the limit', sec.loginBlock(db, { email: EMAIL, ip: '198.51.100.9', now: t0 + 50 }) === null, 'blocked too early');
const started = sec.loginFailed(db, { email: EMAIL, ip: PUBLIC_IP, now: t0 + 100 });
check('account locked at the limit', started.some(b => b.kind === 'account locked'), JSON.stringify(started));
check('locked account is refused from the network that failed', !!sec.loginBlock(db, { email: EMAIL, ip: PUBLIC_IP, now: t0 + 200 }), 'not refused');
check('the same account is not locked for another network', sec.loginBlock(db, { email: EMAIL, ip: '198.51.100.9', now: t0 + 200 }) === null, 'locked for everyone');
check('lock lifts after 15 minutes', sec.loginBlock(db, { email: EMAIL, ip: '198.51.100.9', now: t0 + 100 + 15 * 60e3 + 1 }) === null, 'still locked');

// 3. A successful sign-in clears the account's count.
sec.loginSucceeded(db, { email: 'other@example.test', ip: PUBLIC_IP });
for (let i = 0; i < 5; i++) sec.loginFailed(db, { email: 'other@example.test', ip: PUBLIC_IP, now: t0 + 1000 + i });
sec.loginSucceeded(db, { email: 'other@example.test', ip: PUBLIC_IP });
for (let i = 0; i < 5; i++) sec.loginFailed(db, { email: 'other@example.test', ip: PUBLIC_IP, now: t0 + 2000 + i });
check('success resets the account count', sec.loginBlock(db, { email: 'other@example.test', ip: PUBLIC_IP, now: t0 + 2010 }) === null, 'count not reset');

// 4. Address block after many failures across different accounts.
const ATTACK_IP = '198.51.100.77';
let addressBlocked = false;
for (let i = 0; i < sec.IP_MAX; i++) {
  const r = sec.loginFailed(db, { email: `user${i}@example.test`, ip: ATTACK_IP, now: t0 + 5000 + i });
  if (r.some(b => b.kind === 'address blocked')) addressBlocked = true;
}
check('address blocked after the limit across accounts', addressBlocked, 'not blocked');
check('blocked address is refused before the password check', /temporarily|Too many/.test(sec.loginBlock(db, { email: 'anyone@example.test', ip: ATTACK_IP, now: t0 + 6000 }) || ''), 'not refused');
check('blocked address lifts after an hour', sec.loginBlock(db, { email: 'anyone@example.test', ip: ATTACK_IP, now: t0 + 5000 + 60 * 60e3 + 100 }) === null, 'still blocked');

// 5. Private addresses are never address-blocked, even after many failures.
for (let i = 0; i < sec.IP_MAX + 5; i++) sec.loginFailed(db, { email: `lan${i}@example.test`, ip: '10.0.0.9', now: t0 + 7000 + i });
check('private address never blocked', sec.loginBlock(db, { email: 'lan0@example.test', ip: '10.0.0.9', now: t0 + 8000 }) === null, 'private address blocked');

// 6. Scanner detection flags once, at the limit.
const scan = new Map();
let flags = 0;
for (let i = 0; i < sec.SCAN_MAX + 10; i++) if (sec.scanHit(scan, PUBLIC_IP, t0 + i)) flags++;
check('scanner flagged exactly once at the limit', flags === 1, `flagged ${flags} times`);

// 7. Events are recorded (sign-in failed, account locked, address blocked).
const kinds = db.prepare('SELECT DISTINCT kind FROM security_events').all().map(r => r.kind);
check('events recorded for failures, locks and blocks', ['sign-in failed', 'account locked', 'address blocked', 'signed in'].every(k => kinds.includes(k)), kinds.join(','));

if (failures) { console.log(`\n${failures} security check(s) FAILED`); process.exit(1); }
console.log('\nAll security checks passed.');

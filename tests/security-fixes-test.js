// Account lockout is per email AND network address: one network guessing cannot lock the account for everyone.
const Database = require('better-sqlite3');
const sec = require('../security-defense');

let failures = 0;
function check(name, ok, evidence) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [security-fixes] ${name}${ok ? '' : '  -> ' + evidence}`);
  if (!ok) failures++;
}

const db = new Database(':memory:');
sec.ensure(db);
const EMAIL = 'staff.member@example.test';
const A = '203.0.113.10', B = '198.51.100.20';
const now = Date.now();

for (let i = 0; i < 10; i++) sec.loginFailed(db, { email: EMAIL, ip: A, now });
check('the attacker network is locked out after 10 wrong passwords', !!sec.loginBlock(db, { email: EMAIL, ip: A, now }), 'not locked');
check('the same account still works from another network', !sec.loginBlock(db, { email: EMAIL, ip: B, now }), 'locked for everyone');

sec.loginSucceeded(db, { email: EMAIL, ip: A });
check('a successful sign-in clears that network\u2019s lock', !sec.loginBlock(db, { email: EMAIL, ip: A, now }), 'still locked');

for (let i = 0; i < 10; i++) sec.loginFailed(db, { email: EMAIL, ip: A, now });
for (let i = 0; i < 10; i++) sec.loginFailed(db, { email: EMAIL, ip: B, now });
const rows = db.prepare("SELECT COUNT(*) c FROM security_counters WHERE key LIKE 'acct:%'").get().c;
check('both networks hold their own lock entry', rows >= 2, 'rows=' + rows);

if (failures) { console.error(`${failures} security fix check(s) failed`); process.exit(1); }
console.log('All security fix checks passed.');

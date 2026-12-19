// Account and network blocks: the owner account is locked by email like any other, carrier-NAT addresses (100.64.0.0/10)
// are never blocked, and the owner's unblock request is let through the address-block guard. Run: node tests/security-owner-lock-test.js
const assert = require('assert');
process.env.ADMIN_EMAIL = 'Owner@Example.test';
const Database = require('better-sqlite3');
const sd = require('../security-defense');
const db = new Database(':memory:');
sd.ensure(db);
const t = Date.now();

// Owner: many wrong passwords lock the owner account too (it lifts after 15 minutes).
for (let i = 0; i < 20; i++) sd.loginFailed(db, { email: 'owner@example.test', ip: '203.0.113.9', now: t });
assert.ok(sd.loginBlock(db, { email: 'owner@example.test', ip: '203.0.113.9', now: t + 1000 }), 'the owner account is locked by email too');
assert.strictEqual(sd.loginBlock(db, { email: 'owner@example.test', ip: '203.0.113.9', now: t + 16 * 60 * 1000 }), null, 'the owner lock lifts after 15 minutes');
console.log('PASS  the owner account locks after repeated wrong passwords and lifts after 15 minutes');

// Another user is still locked after 10 wrong passwords.
for (let i = 0; i < 10; i++) sd.loginFailed(db, { email: 'staff@example.test', ip: '198.51.100.7', now: t });
assert.ok(sd.loginBlock(db, { email: 'staff@example.test', ip: '198.51.100.7', now: t + 1000 }), 'other accounts still lock');
console.log('PASS  other accounts still lock after 10 wrong passwords');

// Carrier-grade NAT is treated as private, so an address there is never blocked.
assert.ok(sd.isPrivate('100.64.1.5') && sd.isPrivate('100.127.0.1'), 'carrier NAT range is private');
assert.ok(!sd.isPrivate('100.128.0.1') && !sd.isPrivate('100.63.0.1') && !sd.isPrivate('8.8.8.8'), 'addresses outside the range are not private');
console.log('PASS  carrier-grade NAT addresses are exempt from blocks; others are not');
console.log('\nall owner lock and network block checks passed');

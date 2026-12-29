// The admin script must not call .forEach on the result of $(), which returns one element (or null), not a list. Doing so throws
// "$(...).forEach is not a function" and breaks the screen. Use $$() for lists. Run: node tests/admin-single-element-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');

// $('...').forEach or $(`...`).forEach, but not $$(...)
const bad = src.split('\n').map((line, i) => ({ line, n: i + 1 })).filter(x => /(^|[^$\w])\$\((['"`])[^'"`]*\2\)\.forEach/.test(x.line));

assert.strictEqual(bad.length, 0, 'single-element $() used with forEach on lines: ' + bad.map(x => x.n).join(', '));
console.log('PASS no admin script call uses forEach on a single element');

// The server looks up communication history by customer or lead only. An address-only call always fails with 400.
assert.ok(!/\{ email: addr \}, 'emComms'/.test(src), 'Email Center history must not call comms with an address only');
console.log('PASS Email Center history is not requested by address alone');
console.log('\n1 PASS');

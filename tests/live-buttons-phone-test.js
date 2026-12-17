// Live call screen: Listen and Accept are disabled while the browser phone is off in this tab, because
// there is no phone to hear the call on or to join it from. Source check against public/admin/admin.js.
// Run: node tests/live-buttons-phone-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ': ' + e.message]); } };

check('Listen is disabled when the browser phone is off in this tab', () => {
  const line = src.split(/\r?\n/).find(l => l.includes('data-live="listen"'));
  assert.ok(line, 'Listen button found');
  assert.match(line, /listening \|\| onLine \|\| waiting \|\| !device/, 'Listen checks the phone');
  assert.match(line, /Turn the browser phone on first/, 'Listen explains why it is off');
});

check('Accept is enabled only when the AI asked for a person and the phone is on', () => {
  const line = src.split(/\r?\n/).find(l => l.includes('data-live="accept"') && l.includes('lc-accept'));
  assert.ok(line, 'Accept button found');
  assert.match(line, /waiting && device \? ''/, 'enabled only when waiting and the phone is on');
  assert.match(line, /Turn the browser phone on first/, 'Accept explains why it is off');
  assert.match(line, /Only when the AI has asked for a person/, 'keeps the original message when not waiting');
});

const failed = results.filter(r => r[0] === 'FAIL');
for (const [status, name] of results) console.log(`${status} ${name}`);
if (failed.length) { console.log(`FAIL ${failed.length} live-buttons checks failed`); process.exit(1); }
console.log('live-buttons-phone: all checks passed');

// Global live-call card: on every admin screen except Calls, for owner and manager, showing calls that are live now.
// Source checks against public/admin/admin.js (the card runs in the browser). Run: node tests/live-call-card-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const file = path.join(__dirname, '..', 'public', 'admin', 'admin.js');
const src = fs.readFileSync(file, 'utf8');
const block = src.slice(src.indexOf('// ---- Global live-call card'), src.indexOf('// ---- Live monitoring screen: laid out'));
const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ': ' + e.message]); } };

check('admin.js is valid JavaScript', () => { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); });

check('The card block exists and is found in the file', () => { assert.ok(block.length > 2000, 'block found'); });

check('The card reads the same live list the Calls screen uses', () => { assert.match(block, /api\('\/api\/admin\/calls\/live'\)/); });

check('The card is hidden on the Calls screen (which already lists the calls)', () => { assert.match(block, /state\.view !== 'calls'/); assert.match(block, /state\.view === 'calls'\) \{ paintLiveCard/); });

check('Staff who get 403 stop polling and see no card', () => {
  assert.match(block, /only the owner or a manager/i);
  assert.match(block, /liveCardOff = true/);
});

check('Buttons go through the same live endpoints as the Calls screen', () => {
  assert.match(block, /'\/api\/admin\/calls\/live\/' \+ encodeURIComponent\(sid\) \+ '\/' \+ act/);
  for (const a of ['listen', 'take-over', 'accept']) assert.match(block, new RegExp("data-lcard=\"" + a + "\""), a);
});

check('Listen and Take over follow the same rules as the Calls screen', () => {
  assert.match(block, /listening \|\| onLine \|\| waiting \|\| !device/);
  assert.match(block, /listening \? '' : 'disabled/);
});

check('Open call selects the call and opens the Calls screen', () => {
  assert.match(block, /liveSelected = sid; go\('calls'\)/);
});

check('The card never plays a sound and never places or answers a call by itself', () => {
  assert.doesNotMatch(block, /new Audio|\.play\(|\.accept\(\)\s*;?\s*$/m);
  assert.doesNotMatch(block, /api\('\/api\/admin\/calls\/dial'/);
});

check('Card refreshes every 4 seconds and on call change events', () => {
  assert.match(block, /LIVE_CARD_MS = 4000/);
  assert.match(src, /if \(ents\.some\(e => \/call\/\.test\(e\)\)\) refreshLiveCard\(\);/);
});

check('Ended calls stay visible for 30 seconds, then go', () => {
  assert.match(block, /LIVE_CARD_ENDED_MS = 30000/);
});

check('Card is started after sign-in and on session restore', () => {
  assert.match(src, /setTimeout\(startLiveCard, 1200\)/);
  assert.match(src, /probeSession\(\)\.then\(ok => \{ if \(ok\) \{ initPhone\(\); startLiveCard\(\);/);
});

check('An answered call with no AI session says In call, not Connecting, and counts as a human call', () => {
  const calls = fs.readFileSync(path.join(__dirname, '..', 'calls2.js'), 'utf8');
  assert.match(calls, /r\.live_status === 'in-progress' && !r\.ai_status \? 'In call' : 'Connecting'/);
  assert.match(src, /LIVE_HUMAN_MODES = \['With you', 'With a person', 'Listening', 'Joining', 'In call'\]/);
});

let fails = 0;
for (const [s, n] of results) { console.log(s, n); if (s === 'FAIL') fails++; }
console.log(`${results.length - fails} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);

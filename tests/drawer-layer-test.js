// Checks that form drawers (for example "Complete this task") stack above the shared call/text popup and the
// work detail window. A drawer under a popup is invisible, so the Complete button seems to do nothing.
// Run: node tests/drawer-layer-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');

function zOf(selector) {
  // Finds the rule for a selector and returns its z-index.
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(^|[\\s}])' + esc + '\\s*\\{[^}]*?z-index:\\s*(\\d+)', 'm');
  const m = re.exec(html);
  assert.ok(m, 'z-index rule found for ' + selector);
  return Number(m[2]);
}

const drawer = zOf('.drawer');
const scrim = zOf('.scrim');
const callPopup = zOf('.callPopup');
const workDetail = zOf('.wqd');
const workDetailScrim = zOf('.wd-scrim');

assert.ok(drawer > callPopup, `drawer (${drawer}) must sit above the call/text popup (${callPopup})`);
assert.ok(drawer > workDetail, `drawer (${drawer}) must sit above the work detail window (${workDetail})`);
assert.ok(scrim > callPopup && scrim > workDetailScrim, 'drawer backdrop sits above the popups too');
assert.ok(scrim < drawer, 'drawer backdrop stays below the drawer');

console.log('drawer-layer: all checks passed');

// Lead conversion panel: the popup shows the handoff, lets an authorized person save the operations owner and notes,
// retry, and confirm. The Confirm button is enabled only when the server reports every required step passed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const adm = fs.readFileSync(path.join(root, 'public/admin/admin.js'), 'utf8');
const lc = fs.readFileSync(path.join(root, 'lead-conversion.js'), 'utf8');

assert.ok(adm.includes("...(d === 'leads' ? [['conversion', 'Conversion']] : [])"), 'the Conversion tab appears on lead popups');
assert.ok(adm.includes("} else if (tab === 'conversion') {"), 'the Conversion tab renders the panel');
for (const s of ["'/conversion'", "'/conversion/' + path", "'/won'", "act('owner'", "act('notes'", "act('retry'", "act('confirm'"]) {
  assert.ok(adm.includes(s), 'the panel uses ' + s);
}
assert.ok(adm.includes("id=\"convConfirm\" ${conv.can_confirm ? '' : 'disabled'}"), 'Confirm is disabled unless the server allows it');
assert.ok(adm.includes("Choose the operations owner first."), 'an empty owner is refused in the panel');
assert.ok(adm.includes("confirmBox('Confirm this handoff"), 'Confirm asks (app box) before closing the sales responsibility');
for (const r of ['/api/admin/leads/:id/conversion/owner', '/api/admin/leads/:id/conversion/notes', '/api/admin/leads/:id/conversion/retry', '/api/admin/leads/:id/conversion/confirm']) {
  assert.ok(lc.includes("'" + r + "'"), 'server route exists: ' + r);
}
assert.ok(lc.includes("can_confirm: conv.status === 'ready' && complete"), 'the server decides whether confirmation is allowed');
assert.ok(lc.includes('lead_conversion_events'), 'owner and handoff changes are kept in a history table');
console.log('lead-conversion-panel: all checks passed');

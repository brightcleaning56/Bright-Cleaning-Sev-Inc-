// Checks that the Today's Work popup for a lead or task is one tabbed popup (Overview, Call, Text, Email, Notes, History),
// that its work buttons reuse the queue actions, and that a finished action reloads the open popup.
// Run: node tests/work-center-popup-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const adm = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
const start = adm.indexOf('async function openCommForQueueItem(d, id, tabName)');
const end = adm.indexOf('// Older outcome names on past calls', start);
assert.ok(start > 0 && end > start, 'the unified popup function is present');
const fn = adm.slice(start, end);

assert.ok(fn.includes("const TABS = [['overview', 'Overview'], ['call', 'Call'], ['text', 'Text'], ['email', 'Email'], ['notes', 'Notes'], ...(d === 'leads' ? [['conversion', 'Conversion']] : []), ['history', 'History']];"), 'the shared tabs in order; Conversion is added for leads only');
assert.ok(fn.includes('data-wq-act="complete"') && fn.includes('data-wq-act="waiting"'), 'Overview has the Complete and Waiting work buttons');
assert.ok(fn.includes("tab === 'history'") && fn.includes("'/api/admin/work-queue/timeline?dept='"), 'History reads the full timeline for every item');
assert.ok(fn.includes("'/api/admin/leads/' + leadId + '/email'") && fn.includes("'/api/admin/customers/' + custId + '/email'"), 'Email sends through the lead or customer email route');
assert.ok(fn.includes("'/api/admin/messages/sms'"), 'Text sends through the message route');
assert.ok(fn.includes("'/api/admin/leads/' + it.id + '/assign'") && fn.includes("'/api/admin/tasks/' + it.id + '/work'"), 'the owner can be saved from the popup for leads and tasks');
assert.ok(fn.includes("id=\"wcTaskNext\"") && fn.includes("action: 'schedule', date, time"), 'tasks have a next action with date and time');
assert.ok(adm.includes("btn.dataset.callTask === '1'") && adm.includes("name: 'outcome'"), 'completing a call task asks for the call outcome');
assert.ok(fn.includes('wcReload'), 'the popup is reloaded after a work action');
assert.ok(adm.includes('function wcReload()') && (adm.match(/wcReload\(\)/g) || []).length >= 4, 'the definition, the owner save and the lead work actions call wcReload');
assert.ok(adm.includes("if (!confirm('Send this email to ' + to + ' now?')) return;"), 'an email asks for confirmation before it is sent');

console.log('work-center-popup: all checks passed');

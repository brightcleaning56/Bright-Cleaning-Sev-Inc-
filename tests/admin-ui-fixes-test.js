// Admin UI fixes, static checks: C-1 (no default consent answer), C-2 (outcome shows Not set), C-12 (email settings opens the mailbox connection), C-14 (Automations link opens the Automation tab).
// Static check of the admin script (the page itself needs a browser). Run: node tests/admin-settings-links-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const file = path.join(__dirname, '..', 'public', 'admin', 'admin.js');
const src = fs.readFileSync(file, 'utf8');

execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); // the script still parses
assert.ok(/\$\('#emSettings'\)\.onclick = \(\) => openM365\(ms\);/.test(src), 'email settings button opens the Outlook connection (C-12)');
assert.ok(!/\$\('#emSettings'\)\.onclick = \(\) => \{ location\.hash = '#settings'; \};/.test(src), 'email settings button no longer goes to General settings');
assert.ok(/\$\('#cmAutoSettings'\)\.onclick = \(\) => \{ closeDrawer\(\); openSettingsTab\('automation'\); \};/.test(src), 'automation link opens the Automation tab (C-14)');
assert.ok(/function openSettingsTab\(name\)/.test(src) && /sessionStorage\.setItem\('bcSettingsTab', name\)/.test(src), 'openSettingsTab stores the tab and selects it');
assert.ok(/const SETTINGS_TABS = \[[^\]]*'automation'/.test(src), 'automation is a real settings tab');
assert.ok(/<option value="" disabled selected>Choose an answer<\/option><option value="consented">/.test(src), 'consent has no default answer (C-1)');
assert.ok(/if \(!\$\('#recStatus'\)\.value\) \{ toast\('Choose a consent answer first\.', true\); return; \}/.test(src), 'consent must be chosen before saving (C-1)');
assert.ok(/<option value="" disabled selected>Not set<\/option>/.test(src), 'outcome shows Not set when none is stored (C-2)');
console.log('ok - email settings opens the Outlook connection; automation link opens the Automation tab');
// C-21: the accounting overview says which basis each figure uses.
assert.ok(/Revenue \(before tax\)/.test(src) && /Invoices outstanding \(incl\. tax\)/.test(src), 'overview labels revenue before tax and receivables including tax (C-21)');
console.log('ok - accounting overview labels its bases (C-21)');
// C-16: the Sales Pipeline counts are all time, so its heading says so (the period picker only changes the cards above it).
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');
assert.ok(/Sales Pipeline <span[^>]*>· all time, not affected by the period above<\/span>/.test(indexHtml), 'pipeline heading says it is all time (C-16)');
console.log('ok - sales pipeline is labelled all time (C-16)');

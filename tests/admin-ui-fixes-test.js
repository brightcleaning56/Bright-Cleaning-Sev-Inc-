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
// C-18: documents of a kind with no tab of its own show under Other, so every current file is on a tab.
assert.ok(/\['Other', 'Other'\], \['Superseded'/.test(src) && /const docInTab = \(d, k\) =>/.test(src) && /k === 'Other' \? !DOC_NAMED_KINDS\.includes\(d\.kind\)/.test(src), 'documents have an Other tab for kinds without one (C-18)');
console.log('ok - documents have an Other tab (C-18)');
// C-27, C-28: the activity log pages back and counts today from the whole day, not only the newest 250.
assert.ok(/audit-log\?limit=1000&since=/.test(src) && /id="actOlder"/.test(src), 'activity log counts today from the full day and can load older events (C-27, C-28)');
console.log('ok - activity log loads older events and counts today from the whole day (C-27, C-28)');
// C-13: Issues tab counts say they are all time. C-15: one quick action for estimates/proposals, not two that do the same.
assert.ok(/Tab counts cover all time; the cards above show open items\./.test(src), 'issue tab counts say they are all time (C-13)');
assert.ok(!/\['New Proposal', 'doc'/.test(src), 'duplicate New Proposal quick action removed (C-15)');
console.log('ok - issue tab counts labelled; duplicate quick action removed (C-13, C-15)');
// C-25: Search Console is shown as connect-only, not as a sync that never ran.
const mkt = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'marketing.js'), 'utf8');
assert.ok(/s\.provider==='search_console'\?' · connect only in this release, read on demand'/.test(mkt), 'Search Console says connect only (C-25)');
console.log('ok - Search Console is labelled connect-only (C-25)');

// Won mismatch: the Command Center Won figure is approved proposals; it is labelled so, not as the lead status Won.
assert.ok(/label: 'Approved proposals'/.test(src) && /stage: 'Approved', n: won\.n/.test(fs.readFileSync(path.join(__dirname, '..', 'command.js'), 'utf8')), 'approved proposals are labelled as such');
console.log('ok - Command Center Won figure is labelled as approved proposals');

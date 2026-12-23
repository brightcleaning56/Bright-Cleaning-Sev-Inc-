// Checks that Today's Work does not say "Nothing needs attention" while work is due today: the empty list must
// say how many are due today and offer a button to show them. Run: node tests/today-empty-state-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const adm = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(adm.includes("const dueToday = WQ_DEPTS.reduce((n, [k]) => n + Number(((c[k] || {}).today) || 0), 0);"), 'due-today count is read from the department counts');
assert.ok(adm.includes('data-wq-today="1"'), 'the empty list offers a Show due today button');
assert.ok(adm.includes("const todayBtn = $('#wqRows [data-wq-today]');"), 'the Show due today button is wired');
assert.ok(adm.includes("wq.bucket = 'today';"), 'the button switches to the due-today bucket');

console.log('today-empty-state: all checks passed');

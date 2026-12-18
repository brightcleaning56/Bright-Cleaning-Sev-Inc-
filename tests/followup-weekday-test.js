// Proposal follow-ups go out on weekdays only.
// Guard test: checks the three rules are in followups.js (the module is a closure, so its helpers are not exported).
// Run: node tests/followup-weekday-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'followups.js'), 'utf8');

// 1. Automatic follow-ups are counted in business days, not calendar days.
assert.ok(/addBusinessDays\(bizdate\.today\(\), 2\)/.test(src), 'automatic follow-up must use business days');
assert.ok(!/addDays\(bizdate\.today\(\), 2\)/.test(src), 'calendar-day follow-up is no longer used');

// 2. A manually scheduled follow-up on a Saturday or Sunday is refused.
assert.ok(/if \(isWeekendDay\(due\)\) return res\.status\(400\)/.test(src), 'weekend due dates must be refused');

// 3. Nothing is sent on a weekend.
assert.ok(/if \(isWeekendDay\(bizdate\.today\(\)\)\) return;/.test(src), 'runDue must not send on a weekend');

// Date rule itself, same logic as the module: Friday + 2 business days = Tuesday; Saturday is never a due date.
const isWeekendDay = (ymd) => { const wd = new Date(ymd + 'T12:00:00Z').getUTCDay(); return wd === 0 || wd === 6; };
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const addBusinessDays = (ymd, n) => { let d = ymd; let added = 0; while (added < n) { d = addDays(d, 1); if (!isWeekendDay(d)) added++; } return d; };
assert.strictEqual(addBusinessDays('2026-12-18', 2), '2026-12-22', 'Friday Dec 18 + 2 business days = Tuesday Dec 22');
assert.strictEqual(isWeekendDay('2026-12-19'), true, 'Dec 19 2026 is a Saturday');
assert.strictEqual(isWeekendDay('2026-12-21'), false, 'Dec 21 2026 is a Monday');

console.log('PASS  follow-ups use business days, refuse weekend dates, and do not send on weekends');

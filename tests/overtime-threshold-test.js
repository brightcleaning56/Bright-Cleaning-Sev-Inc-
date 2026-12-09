// Payroll totals use the company overtime threshold, and unapproved shifts are never paid.
const assert = require('assert');
const { totals } = require('../payrollsummary');

const shift = (over) => ({ employee_id: 1, name: 'Ivan', payroll_id: 'P1', rate: 20, day: '2026-12-07', minutes: 0, approved: true, ...over });

// 36 approved hours in one week, threshold 35: 35 regular, 1 overtime.
const a = totals([shift({ minutes: 36 * 60 })], 35)[0];
assert.strictEqual(a.reg, 35, 'regular capped at the threshold');
assert.strictEqual(a.ot, 1, 'hours above the threshold are overtime');
assert.strictEqual(a.gross, 35 * 20 + 1 * 20 * 1.5, 'gross uses the 1.5 premium');

// Same shifts with no threshold passed: the old 40-hour default still applies.
const b = totals([shift({ minutes: 36 * 60 })])[0];
assert.strictEqual(b.ot, 0, 'default threshold is 40');

// An unapproved shift is not paid, only counted.
const c = totals([shift({ minutes: 10 * 60, approved: false })], 40)[0];
assert.strictEqual(c.gross, 0, 'unapproved time is not paid');
assert.strictEqual(c.unapproved, 1, 'unapproved shift is counted');

console.log('overtime threshold checks passed');

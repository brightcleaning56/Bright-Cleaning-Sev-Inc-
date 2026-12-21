// Every role can change its own display name (the Settings "Save name" form).
// The inspector allow-list used to refuse it, so the form failed for inspectors.
const assert = require('assert');
const { check } = require('../roles');

assert.strictEqual(check('inspector', 'PUT', '/api/admin/account/name'), null, 'inspectors may change their own name');
assert.strictEqual(check('staff', 'PUT', '/api/admin/account/name'), null, 'office staff may change their own name');
assert.strictEqual(check('sales', 'PUT', '/api/admin/account/name'), null, 'sales may change their own name');
assert.ok(check('inspector', 'PUT', '/api/admin/users'), 'inspectors are still refused user administration');
assert.ok(check('inspector', 'POST', '/api/admin/settings'), 'inspectors are still refused settings writes');
console.log('PASS  inspectors can change their own name and nothing else in account administration');

// Sales build estimates in the estimator screen; without the view they were sent back to Leads.
const { VIEWS } = require('../roles');
assert.ok(VIEWS.sales.includes('estimator'), 'sales can open the estimator (Build Estimate, New estimate)');
assert.ok(VIEWS.sales.includes('proposals'), 'sales keep the proposals page');
console.log('PASS  sales can open the estimator');

// Inspectors cannot upload documents (server refuses it), so the Upload controls must be hidden for them.
const fs = require('fs');
const adminJs = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(check('inspector', 'POST', '/api/admin/documents'), 'inspectors are refused uploads server-side');
assert.ok(adminJs.includes("'#documentsAdd'"), 'Documents Upload button is hidden for inspectors');
assert.ok(adminJs.includes("role === 'inspector' ? '' : '<button class=\"btn\" id=\"cpUp\">"), 'customer Documents Upload button is hidden for inspectors');
console.log('PASS  inspector Upload controls are hidden');
console.log('\nall inspector own-name checks passed');

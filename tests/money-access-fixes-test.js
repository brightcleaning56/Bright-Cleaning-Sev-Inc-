// Role limits added after the audit: office staff cannot change invoice tax or issue credit notes; sales cannot change the pricebook
// (sales can still read it). Owners and managers keep access. Run: node tests/money-access-fixes-test.js
const assert = require('assert');
const { check } = require('../roles');

// Invoice tax and credit notes: owner or manager only.
assert.ok(check('staff', 'POST', '/api/admin/invoices/3/tax'), 'staff are refused invoice tax');
assert.ok(check('staff', 'POST', '/api/admin/invoices/3/credit-note'), 'staff are refused credit notes');
assert.strictEqual(check('manager', 'POST', '/api/admin/invoices/3/tax'), null, 'managers may set invoice tax');
assert.strictEqual(check('owner', 'POST', '/api/admin/invoices/3/credit-note'), null, 'owners may issue credit notes');
console.log('PASS  staff cannot set invoice tax or issue credit notes; managers and owners can');

// Pricebook: sales cannot change it, can read it.
for (const [m, p] of [['POST', '/api/admin/scopes'], ['PATCH', '/api/admin/scopes/4'], ['DELETE', '/api/admin/scopes/4']])
  assert.ok(check('sales', m, p), 'sales are refused ' + m + ' ' + p);
assert.strictEqual(check('sales', 'GET', '/api/admin/scopes'), null, 'sales can read the pricebook');
assert.strictEqual(check('owner', 'PATCH', '/api/admin/scopes/4'), null, 'owners can change the pricebook');
console.log('PASS  sales cannot change the pricebook but can read it');
console.log('\nall money access checks passed');

// Checks that staff and sales can clear a lead's next step (the Today's Work "Clear next step" button), while other
// deletes stay owner and manager only. Run: node tests/lead-follow-up-clear-test.js
const assert = require('assert');
const { check } = require('../roles');

const FU = '/api/admin/leads/12/follow-up';
assert.strictEqual(check('staff', 'DELETE', FU), null, 'staff can clear a follow-up they can set');
assert.strictEqual(check('sales', 'DELETE', FU), null, 'sales can clear a follow-up they can set');
assert.strictEqual(check('owner', 'DELETE', FU), null, 'owner can clear a follow-up');
assert.strictEqual(check('manager', 'DELETE', FU), null, 'manager can clear a follow-up');
assert.ok(check('supervisor', 'DELETE', FU), 'supervisor cannot clear: the route does not let them set one either');
assert.ok(check('staff', 'DELETE', '/api/admin/leads/12'), 'staff still cannot delete a lead');
assert.ok(check('staff', 'DELETE', '/api/admin/customers/3'), 'staff still cannot delete a customer');
assert.ok(check('sales', 'DELETE', '/api/admin/leads/12/notes/4'), 'sales still cannot delete a lead note');

console.log('lead-follow-up-clear: all checks passed');

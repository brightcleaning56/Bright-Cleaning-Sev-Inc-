// Role gates added after the 2026-12-21 audit. Checks the role lists directly, and that the central gate decodes
// the path before matching (so %31 cannot stand in for 1) and hands the role to the handlers.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../roles');

const denied = (role, method, p) => R.check(role, method, p) !== null;

// Sales and office staff: refused on the field and people writes they must not make.
for (const role of ['sales', 'staff']) {
  assert.ok(denied(role, 'POST', '/api/admin/employees/7/timeoff'), role + ' cannot record time off');
  assert.ok(denied(role, 'POST', '/api/admin/holidays'), role + ' cannot add a holiday');
  assert.ok(denied(role, 'POST', '/api/admin/time'), role + ' cannot insert manual time');
  assert.ok(denied(role, 'POST', '/api/admin/pm/projects/5/status'), role + ' cannot change project status');
  assert.ok(denied(role, 'POST', '/api/admin/pm/projects/5/readiness'), role + ' cannot change project readiness');
  assert.ok(denied(role, 'POST', '/api/admin/pm/projects/5/milestones'), role + ' cannot add milestones');
  assert.ok(denied(role, 'POST', '/api/admin/pm/milestones/9/done'), role + ' cannot mark milestones done');
  assert.ok(denied(role, 'POST', '/api/admin/qc/inspections/3/sign'), role + ' cannot sign an inspection');
  assert.ok(denied(role, 'POST', '/api/admin/qc/inspections/3/reinspect'), role + ' cannot reinspect');
  assert.ok(denied(role, 'POST', '/api/admin/quality/complaints/4/reinspection'), role + ' cannot link a reinspection');
}

assert.ok(denied('sales', 'POST', '/api/admin/employees'), 'sales cannot add a crew member');
assert.ok(denied('sales', 'PATCH', '/api/admin/employees/7'), 'sales cannot edit a crew member');
assert.strictEqual(R.check('staff', 'PATCH', '/api/admin/employees/7'), null, 'office staff can edit a crew member (pay fields stay owner-only)');

// Supervisors keep field work (dispatch fields, readiness, reinspection) but not the pricing or money rules.
assert.strictEqual(R.check('supervisor', 'POST', '/api/admin/pm/projects/5/status'), null, 'supervisor can change project status');
assert.strictEqual(R.check('supervisor', 'POST', '/api/admin/qc/inspections/3/sign'), null, 'supervisor can sign an inspection');
assert.strictEqual(R.check('supervisor', 'POST', '/api/admin/employees/7/timeoff'), null, 'supervisor can record time off');
assert.strictEqual(R.check('owner', 'POST', '/api/admin/employees'), null, 'owner can add a crew member');
assert.strictEqual(R.check('manager', 'POST', '/api/admin/time'), null, 'manager can insert manual time');

// Inspectors still sign their own inspections.
assert.strictEqual(R.check('inspector', 'POST', '/api/admin/qc/inspections/3/sign'), null, 'inspector can sign an inspection');

// The central gate decodes the path first and gives the role to handlers.
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert.ok(/decodeURIComponent\(req\.path\)/.test(server), 'central gate decodes the path before matching');
assert.ok(/req\.bcRole=role/.test(server), 'central gate passes the role to handlers as req.bcRole');
assert.ok(/ROLESDEF\.authorize\(role,M,full\)/.test(server), 'central gate asks roles.authorize for every decision (one policy)');
assert.ok(/400\)\.json\(\{error:'Bad request\.'\}\)/.test(server), 'a malformed path is refused, not matched raw');

console.log('PASS  role gates: sales and staff refused on field and people writes; supervisors and owners keep them; path decoded before matching');

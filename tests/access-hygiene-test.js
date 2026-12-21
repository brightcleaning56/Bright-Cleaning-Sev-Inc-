// Account hygiene (2026-12-21 audit): the CSRF header must be the exact value the admin page sends; removing a user
// removes their sign-in factor; a new account gets a fresh token version so old tokens cannot match it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const server = read('server.js');
const admin = read('admin-ext.js');
assert.ok(/req\.headers\['x-bc-csrf'\]!=='1'/.test(server), 'the CSRF header must be the value the admin page sends');
assert.ok(/DELETE FROM mfa_factors WHERE email=\?/.test(admin), 'removing a user removes their sign-in factor');
assert.ok(/removed_account:/.test(admin) && /wasRemoved \? Date\.now\(\) : 0/.test(admin), 'an account re-added after removal gets a fresh token version');
console.log('PASS  account hygiene: CSRF value checked, removed user loses MFA factor, account re-added after removal gets a fresh token version');

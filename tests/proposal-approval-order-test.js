// A proposal link must not change the stored price unless the approval itself is valid (2026-12-21 audit).
// The option hook runs before the approval route, so it must check the signer and agreement before it writes.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'proposal-options.js'), 'utf8');
const guard = src.indexOf("if (!(String(b.signer_name || '').trim().length >= 2 && b.agree)) return next();");
const write = src.indexOf('UPDATE estimates SET selected_option_id=?, proposal_total=?');
assert.ok(guard > 0, 'the option hook checks the signer and agreement');
assert.ok(write > 0, 'the option hook writes the chosen option');
assert.ok(guard < write, 'the signer check comes before the write');
console.log('PASS  proposal approval: the chosen option and price are written only after the signer and agreement check');

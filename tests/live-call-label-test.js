// A connected call with no AI conversation on it must not be labelled "AI handling" on the live call panel.
const assert = require('assert');
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
assert.ok(/case 'In call':\s*return \{ side: 'Connected'/.test(src), "live audio has its own label for 'In call'");
console.log("PASS  connected calls without an AI conversation are not labelled AI handling");

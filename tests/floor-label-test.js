// Floor labels: a unit floor typed as "Floor", "Floor 3" or "3" shows once, as "Floor 3". A bare "Floor" shows nothing.
// Checks the normalisation the admin, the crew page and the server all use, and that the old "Floor " + value join is gone.
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const floorTxt = f => { const n = String(f || '').replace(/^(floor\s*)+/i, '').trim(); return n ? 'Floor ' + n : ''; };
const cases = [['3', 'Floor 3'], ['Floor 3', 'Floor 3'], ['Floor', ''], ['Floor Floor', ''], ['Floor Floor 2', 'Floor 2'], ['', ''], [null, ''], ['Hall', 'Floor Hall']];
for (const [input, want] of cases) assert.strictEqual(floorTxt(input), want, `floorTxt(${JSON.stringify(input)})`);
const crewPage = read('public/assets/crew-page.js'), crewUnits = read('crew-units.js'), admin = read('public/admin/admin.js');
assert(!/'Floor '\s*\+\s*(u|r\.p|r)\.floor\b/.test(crewPage), 'crew page still joins "Floor " with the raw floor value');
assert(!/'Floor '\s*\+\s*r\.floor\b/.test(crewUnits), 'server location still joins "Floor " with the raw floor value');
assert(/floorLabel\(r\.floor\)/.test(crewUnits), 'server location should use floorLabel');
assert(/\^\(floor\\s\*\)\+/i.test(admin), 'admin floor normalisation should drop repeated "Floor" words');
console.log('floor label test: ' + cases.length + ' cases, source checks passed');

// Crew member panel: "Upcoming jobs" must read the dispatch board's visits (the board has no "week" key).
// Source checks: the board route returns visits with crew ids, and the panel reads those visits and matches crew by id.
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const sched = read('sched.js'), admin = read('public/admin/admin.js');
const route = sched.slice(sched.indexOf("app.get('/api/admin/dispatch/board'"));
const body = route.slice(0, route.indexOf('\n  });') + 6);
// The board body may be built in a variable (sales get a projected copy of it), so check the body and the response separately.
assert(/visits: withCrew/.test(body) && /res\.json\(boardBody\)|res\.json\(\{[^]*visits: withCrew/.test(body), 'dispatch board should return visits');
const panel = admin.slice(admin.indexOf('async function openCrewMember'), admin.indexOf('async function openCrewMember') + 2000);
assert(/a\.visits[^]*b\.visits/.test(panel), 'crew panel should read visits from both board weeks');
assert(!/a\.week|b\.week/.test(panel), 'crew panel should not read the missing week key');
assert(/c\.id === e\.id/.test(panel), 'crew panel should match crew by id');
console.log('crew upcoming jobs test: source checks passed');

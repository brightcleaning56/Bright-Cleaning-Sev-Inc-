// The service-area screen must let the owner enter cities and services, because activation needs them.
// Checks the UI source for the create fields, the table column, and the save action. Run: node tests/marketing-area-fields-test.js
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'assets', 'marketing.js'), 'utf8');
const checks = [
  ['create form has a Cities field', /name="cities"/.test(src)],
  ['create form has a Services field', /name="services"/.test(src)],
  ['create submits cities and services', /cities:f\.get\('cities'\),services:f\.get\('services'\)/.test(src)],
  ['table has a Services and cities column', /'Services and cities'/.test(src)],
  ['each row has a Cities and Services input', /id="cty-\$\{a\.id\}"/.test(src) && /id="svc-\$\{a\.id\}"/.test(src)],
  ['PV provenance helper is defined (used by 43 metric tiles)', /function PV\(/.test(src)],
  ['kpi and tile helpers render the provenance argument', /const kpi=\(icon,label,value,note,tint,prov=''\)=>/.test(src) && /prov=''\)=>/.test(src.split('\n').find(l=>/const tile=/.test(l))||'') && /\${prov}<\/article>/.test(src)],
  ['save action patches cities and services', /data-svc-save/.test(src) && /body:\{services:sv,cities:ct\}/.test(src)],
];
let failed = 0;
for (const [name, ok] of checks) { console.log((ok ? 'PASS  ' : 'FAIL  ') + name); if (!ok) failed++; }
console.log(`\n${checks.length - failed} PASS, ${failed} FAIL`);
if (failed) process.exit(1);

// Standard clauses on every estimate and proposal: additional work at $25.00 per labor hour, safety compliance,
// and lift equipment that names the client (company, else contact name, else "Client").
// Run: node tests/proposal-clauses-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const C = require(path.join(root, 'proposal-clauses.js'));
const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ': ' + e.message]); } };

const acme = { company: 'Acme Properties LLC', customer_name: 'Dana Ridge', terms: 'Net 30.' };
const person = { company: '', customer_name: 'Dana Ridge', terms: '' };

check('Additional work is billed at $25.00 per labor hour', () => {
  const t = C.standardClausesText(acme);
  assert.match(t, /Additional Work: Any additional work requested or authorized by the client outside the original scope of work will be billed at a rate of \$25\.00 per labor hour\./);
  assert.strictEqual(C.HOURLY_RATE, 25);
});

check('Safety compliance clause is present', () => {
  assert.match(C.standardClausesText(acme), /Safety Compliance: All work will be performed in accordance with applicable safety regulations, OSHA requirements, and site-specific safety procedures\./);
});

check('Lift equipment clause names the company the proposal is for', () => {
  const t = C.standardClausesText(acme);
  assert.match(t, /Lift Equipment: Acme Properties LLC is responsible for providing the necessary lift equipment/);
  assert.match(t, /Bright Cleaning Sev Inc\. will arrange for the necessary equipment, and all associated rental and delivery costs will be billed separately to the client\./);
});

check('Lift equipment falls back to the contact name when there is no company', () => {
  assert.match(C.standardClausesText(person), /Lift Equipment: Dana Ridge is responsible/);
});

check('Lift equipment falls back to "Client" when neither name is given', () => {
  assert.match(C.standardClausesText({}), /Lift Equipment: Client is responsible/);
});

check('Three clauses, in order, with titles', () => {
  assert.deepStrictEqual(C.standardClauses(acme).map(c => c.title), ['Additional Work', 'Safety Compliance', 'Lift Equipment']);
});

check('termsWithClauses keeps the own terms and adds the clauses once', () => {
  const t = C.termsWithClauses(acme);
  assert.ok(t.startsWith('Net 30.'), 'own terms first');
  assert.strictEqual(t.split('Additional Work:').length - 1, 1, 'clause appears once');
  assert.match(t, /Lift Equipment: Acme Properties LLC/);
});

check('termsWithClauses with no own terms still shows the clauses', () => {
  assert.match(C.termsWithClauses(person), /^Additional Work: /);
});

check('PDF, public proposal route and portal all use the clauses', () => {
  const bids = fs.readFileSync(path.join(root, 'bids.js'), 'utf8');
  const server = (fs.readFileSync(path.join(root, 'server.js'), 'utf8') + '\n' + fs.readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8'));
  const portal = fs.readFileSync(path.join(root, 'portal.js'), 'utf8');
  assert.match(bids, /standardClauses\(e\)/, 'PDF prints the clauses');
  assert.match(server, /termsWithClauses\(e\)/, 'public proposal JSON carries the clauses');
  assert.match(portal, /termsWithClauses\(p\)/, 'portal carries the clauses');
});

check('Contract PDF, public contract page and the executed copy carry the clauses', () => {
  const c2 = fs.readFileSync(path.join(root, 'contracts2.js'), 'utf8');
  assert.match(c2, /standardClauses\(k\)/, 'contract PDF prints the clauses');
  assert.match(c2, /standardClausesText\(k\)/, 'public contract page carries the clauses');
  assert.match(c2, /signed\.standard_clauses = .*standardClausesText\(row\)/, 'executed copy records the clauses in force');
});

let fails = 0;
for (const [s, n] of results) { console.log(s, n); if (s === 'FAIL') fails++; }
console.log(`${results.length - fails} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);

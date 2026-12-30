// Email to estimates: an email shows the open estimates for its sender (exact address) or its lead. Closed estimates and
// other people's estimates are left out. Read-only. Run: node tests/email-estimates-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const EE = require(path.join(root, 'email-estimates.js'));

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, lead_id INTEGER, project_name TEXT, site_address TEXT, status TEXT, created_at TEXT);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT, lead_id INTEGER);
`);
const add = (email, lead, name, status) => db.prepare('INSERT INTO estimates(email,lead_id,project_name,status) VALUES(?,?,?,?)').run(email, lead, name, status).lastInsertRowid;
add('ana@client.test', null, 'Office carpets', 'Sent');
add('ANA@Client.test', null, 'Lobby quote', 'Draft');
add('ana@client.test', null, 'Old job', 'Accepted');
add('ana@client.test', null, 'Withdrawn bid', 'Withdrawn');
add('other@x.test', null, 'Someone else', 'Sent');
add(null, 7, 'Lead 7 estimate', 'Ready');
add(null, 8, 'Lead 8 estimate', 'Sent');
db.prepare("INSERT INTO inbox_messages(id,from_addr,lead_id) VALUES(1,'ana@client.test',NULL)").run();
db.prepare("INSERT INTO inbox_messages(id,from_addr,lead_id) VALUES(2,'new@x.test',7)").run();
db.prepare("INSERT INTO inbox_messages(id,from_addr,lead_id) VALUES(3,'nobody@x.test',NULL)").run();

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

ok('open estimates for the sender match regardless of address case', () => {
  const names = EE.forMessage(db, 1).map(e => e.project_name);
  assert.ok(names.includes('Office carpets'));
  assert.ok(names.includes('Lobby quote'), 'the upper-case address still matches');
  assert.strictEqual(names.length, 2);
});

ok('closed and withdrawn estimates are left out', () => {
  const names = EE.forMessage(db, 1).map(e => e.project_name);
  assert.ok(!names.includes('Old job'));
  assert.ok(!names.includes('Withdrawn bid'));
});

ok("other people's estimates are never shown", () => {
  assert.ok(!EE.forMessage(db, 1).some(e => e.project_name === 'Someone else'));
});

ok('an email linked to a lead shows that lead’s open estimates', () => {
  const names = EE.forMessage(db, 2).map(e => e.project_name);
  assert.deepStrictEqual(names, ['Lead 7 estimate']);
});

ok('an unknown sender with no lead shows none', () => {
  assert.deepStrictEqual(EE.forMessage(db, 3), []);
});

ok('the lookup is read-only', () => {
  const before = db.prepare('SELECT COUNT(*) AS c, group_concat(status) AS s FROM estimates').get();
  EE.forMessage(db, 1); EE.openEstimatesFor(db, { email: 'ana@client.test' });
  assert.deepStrictEqual(db.prepare('SELECT COUNT(*) AS c, group_concat(status) AS s FROM estimates').get(), before);
});

console.log(`\n${pass} PASS`);

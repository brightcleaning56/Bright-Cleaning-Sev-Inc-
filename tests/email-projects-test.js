// Email to projects: an email shows the open projects of its linked customer, never closed ones or another customer's.
// Read-only: nothing is created or changed. Run: node tests/email-projects-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const EP = require(path.join(root, 'email-projects.js'));

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, name TEXT, site_address TEXT, status TEXT, due_date TEXT, progress INTEGER DEFAULT 0);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER);
`);
const addProject = (customer, name, status) => db.prepare('INSERT INTO projects(customer_id,name,status) VALUES(?,?,?)').run(customer, name, status).lastInsertRowid;
addProject(2, 'Oak Street kitchen', 'In progress');
addProject(2, 'Old garage', 'Complete');
addProject(2, 'Lobby refresh', 'Planning');
addProject(3, 'Other customer job', 'In progress');
addProject(2, 'Cancelled bid', 'Cancelled');
db.prepare('INSERT INTO inbox_messages(id,customer_id) VALUES(1,2)').run();
db.prepare('INSERT INTO inbox_messages(id,customer_id) VALUES(2,NULL)').run();

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

ok('open projects for the customer are listed, newest first', () => {
  const names = EP.openProjectsFor(db, 2).map(p => p.name);
  assert.deepStrictEqual(names, ['Lobby refresh', 'Oak Street kitchen']);
});

ok('completed and cancelled projects are left out', () => {
  const names = EP.openProjectsFor(db, 2).map(p => p.name);
  assert.ok(!names.includes('Old garage'));
  assert.ok(!names.includes('Cancelled bid'));
});

ok("another customer's projects are never shown", () => {
  assert.ok(!EP.openProjectsFor(db, 2).some(p => p.name === 'Other customer job'));
});

ok('an email with no linked customer shows no projects', () => {
  assert.deepStrictEqual(EP.forMessage(db, 2), { customer_id: null, projects: [] });
});

ok('an email shows its customer projects', () => {
  const r = EP.forMessage(db, 1);
  assert.strictEqual(r.customer_id, 2);
  assert.strictEqual(r.projects.length, 2);
});

ok('the lookup is read-only (no rows change)', () => {
  const before = db.prepare('SELECT COUNT(*) AS c, group_concat(status) AS s FROM projects').get();
  EP.forMessage(db, 1);
  EP.openProjectsFor(db, 2);
  const after = db.prepare('SELECT COUNT(*) AS c, group_concat(status) AS s FROM projects').get();
  assert.deepStrictEqual(after, before);
});

console.log(`\n${pass} PASS`);

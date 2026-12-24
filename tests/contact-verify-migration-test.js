// Unit check of the one-time migration in contact-verify.js: values on file before the change are trusted once,
// changes after it are not, and running the migration again changes nothing.
//   node tests/contact-verify-migration-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const CV = require('../contact-verify');

const db = new Database(':memory:');
db.exec(`CREATE TABLE employees(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, phone TEXT);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  INSERT INTO employees(name,email,phone) VALUES('Old Crew','old@crew.example.test','5155550100'),('No Contact',NULL,NULL);`);
CV.ensureSchema(db);
const e1 = () => db.prepare('SELECT * FROM employees WHERE id=1').get();
try {
  assert.ok(CV.trusted(e1(), 'email'), 'existing email should be trusted after migration');
  assert.ok(CV.trusted(e1(), 'phone'), 'existing phone should be trusted after migration');
  console.log('PASS  existing email and phone are trusted once by the migration');
  // Re-run: nothing changes, and no second audit row
  const before = db.prepare('SELECT COUNT(*) n FROM audit_log').get().n;
  CV.ensureSchema(db);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM audit_log').get().n, before, 'migration ran twice');
  console.log('PASS  migration runs once; a second start changes nothing');
  // A value changed after the migration is not trusted
  db.prepare("UPDATE employees SET email='new@crew.example.test' WHERE id=1").run();
  assert.ok(!CV.trusted(e1(), 'email'), 'changed email must not be trusted');
  console.log('PASS  a value changed after the migration is not trusted');
  // Employee with no contact details: nothing to trust
  assert.ok(!CV.trusted(db.prepare('SELECT * FROM employees WHERE id=2').get(), 'phone'));
  console.log('PASS  no value on file is not trusted');
  console.log('\n4/4 contact-verify migration checks passed');
} catch (e) { console.log('FAIL  ' + e.message); process.exit(1); }

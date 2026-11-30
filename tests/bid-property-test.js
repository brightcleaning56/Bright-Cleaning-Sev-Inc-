// Checks that the property details taken at bid time are kept on the estimate.
// Run: node tests/bid-property-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const estimating = require('../estimating');

const db = new Database(':memory:');
db.exec('CREATE TABLE estimates(id INTEGER PRIMARY KEY, scope TEXT)');
estimating.migrate(db);
db.prepare("INSERT INTO estimates(id, scope) VALUES(1, 'Scope')").run();

const cols = db.prepare('PRAGMA table_info(estimates)').all().map(c => c.name);
for (const c of ['property_type', 'dwelling_units', 'offices', 'office_rooms', 'rooms', 'bathrooms']) {
  assert(cols.includes(c), 'column ' + c + ' should exist on estimates');
}

const m = { used_line_items: false, crew_days: 0, line_items_total: 0 };
estimating.saveExtras(db, 1, { property_type: 'Office space', offices: '4', office_rooms: '2', rooms: '0', bathrooms: '2.5', dwelling_units: '' }, m);
let row = db.prepare('SELECT * FROM estimates WHERE id=1').get();
assert.strictEqual(row.property_type, 'Office space');
assert.strictEqual(row.offices, 4);
assert.strictEqual(row.office_rooms, 2);
assert.strictEqual(row.bathrooms, 2.5);
assert.strictEqual(row.dwelling_units, 0, 'blank units saved as 0');

estimating.saveExtras(db, 1, { property_type: 'Mansion', dwelling_units: '-3', bathrooms: 'x' }, m);
row = db.prepare('SELECT * FROM estimates WHERE id=1').get();
assert.strictEqual(row.property_type, null, 'a type not on the list is not saved');
assert.strictEqual(row.dwelling_units, 0, 'negative units are clamped to 0');
assert.strictEqual(row.bathrooms, 0, 'a bad bathroom count is 0');

console.log('bid property details: 3 checks passed');

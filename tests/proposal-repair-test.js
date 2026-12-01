// Repair: an approved proposal with exactly one option records that option as chosen. Proposals with two options, or drafts,
// are left alone. Run: node tests/proposal-repair-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const { repairChosenOptions } = require(path.join(__dirname, '..', 'proposal-options.js'));

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT, selected_option_id INTEGER, tax_pct REAL DEFAULT 0, proposal_total REAL, updated_at TEXT);
  CREATE TABLE estimate_options(id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, label TEXT, duration_weeks REAL, scope_kind TEXT, building TEXT, position INTEGER, cost REAL);
  CREATE TABLE estimate_option_lines(id INTEGER PRIMARY KEY AUTOINCREMENT, option_id INTEGER, description TEXT, unit TEXT, quantity REAL, unit_price REAL, position INTEGER);
  INSERT INTO estimates(id,status,selected_option_id,tax_pct) VALUES(1,'Approved',NULL,7),(2,'Approved',NULL,0),(3,'Draft',NULL,0),(4,'Approved',2,0);
  INSERT INTO estimate_options(id,estimate_id,label,position) VALUES(1,1,'Final Clean Week',0),(2,2,'Option A',0),(3,2,'Option B',1),(4,3,'Draft option',0),(5,4,'Chosen',0);
  INSERT INTO estimate_option_lines(option_id,description,unit,quantity,unit_price,position) VALUES(1,'Final Cleaning','units',28,248,0),(2,'Clean','visit',1,100,0),(3,'Clean B','visit',1,150,0),(4,'Draft','visit',1,50,0),(5,'Chosen','visit',1,80,0);
`);

const n = repairChosenOptions(db);
const sel = id => db.prepare('SELECT selected_option_id s FROM estimates WHERE id=?').get(id).s;
assert.strictEqual(sel(1), 1, 'approved, one option: the option is recorded as chosen');
assert.strictEqual(sel(2), null, 'approved with two options: left for the customer or staff to choose');
assert.strictEqual(sel(3), null, 'a draft is never changed');
assert.strictEqual(sel(4), 2, 'an existing choice is kept');
assert.strictEqual(n, 2, 'two approved proposals had no choice recorded');
// Running again changes nothing.
repairChosenOptions(db);
assert.strictEqual(sel(1), 1, 'safe to run again');
console.log('PASS approved proposal with one option records it as chosen');
console.log('PASS proposals with two options, drafts, and existing choices are left alone');
console.log('PASS repair can run again with no change');

// Project to property link: a project made from a proposal or contract is linked only when exactly one active property
// of the same customer has the same address (ignoring case, spacing and punctuation). Otherwise it stays unlinked.
// Run: node tests/property-link-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const { propertyForSite, norm } = require('../property-link');

const db = new Database(':memory:');
db.exec(`CREATE TABLE customer_properties(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, name TEXT NOT NULL, address TEXT, status TEXT NOT NULL DEFAULT 'Active');
  INSERT INTO customer_properties(customer_id,name,address,status) VALUES
    (1,'Goldfinch','123 Main St., Des Moines, IA',  'Active'),
    (1,'Old site','9 Elm Rd','Archived'),
    (2,'Other customer','123 Main St., Des Moines, IA','Active'),
    (3,'Twin A','5 Oak Ave','Active'),
    (3,'Twin B','5 OAK AVE','Active');`);

// The same address, ignoring case and punctuation, for the same customer: linked to that property.
assert.strictEqual(propertyForSite(db, 1, '123 main st des moines ia'), 1, 'punctuation and case are ignored');
assert.strictEqual(norm('  123 Main St.,  Des Moines, IA '), '123 main st des moines ia');

// Another customer's property with the same address is never used.
assert.strictEqual(propertyForSite(db, 2, '123 Main St., Des Moines, IA'), 3, 'matches only that customer');

// Two properties with the same address: ambiguous, so it is left unlinked rather than guessed.
assert.strictEqual(propertyForSite(db, 3, '5 Oak Ave'), null, 'ambiguous address stays unlinked');

// An archived property is not used.
assert.strictEqual(propertyForSite(db, 1, '9 Elm Rd'), null, 'archived property is not linked');

// No address, no customer, or no match: nothing is linked.
assert.strictEqual(propertyForSite(db, 1, ''), null);
assert.strictEqual(propertyForSite(db, null, '123 Main St., Des Moines, IA'), null);
assert.strictEqual(propertyForSite(db, 1, '999 Nowhere'), null);

console.log('PASS property link: exact match only, scoped to the customer, ambiguous and archived left unlinked');

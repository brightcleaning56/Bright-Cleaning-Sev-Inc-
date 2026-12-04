// A New lead moves to In Review once we reach out (call, text, email, meeting, voicemail, conversation).
// Notes and opening a lead do not move it. Run: node tests/lead-outreach-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const leadlog = require('../leadlog');

const db = new Database(':memory:');
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'New');
  INSERT INTO leads(status) VALUES ('New'), ('New'), ('New'), ('Proposal Sent');`);
const status = id => db.prepare('SELECT status FROM leads WHERE id=?').get(id).status;

// Opening and noting do not count as outreach.
leadlog.record(db, 1, 'viewed', 'Opened', 'x@y.z');
leadlog.record(db, 1, 'note', 'Looked at the site', 'x@y.z');
assert.strictEqual(status(1), 'New', 'a note or an open does not move the lead');

// A call attempt does.
leadlog.record(db, 1, 'call_attempt', 'Called, no answer', 'x@y.z');
assert.strictEqual(status(1), 'In Review', 'a call attempt moves New to In Review');

// Other outreach kinds move a New lead too.
leadlog.record(db, 2, 'email', 'Sent the walkthrough times', 'x@y.z');
assert.strictEqual(status(2), 'In Review');
leadlog.advanceOnOutreach(db, 3);
assert.strictEqual(status(3), 'In Review', 'a call placed from the phone system moves it too');

// Leads already further along are never moved back.
leadlog.record(db, 4, 'call_attempt', 'Called', 'x@y.z');
assert.strictEqual(status(4), 'Proposal Sent', 'only New leads move');

console.log('PASS lead outreach: a New lead moves to In Review on outreach; notes and opens do not; later stages are untouched');

// Checks that archiving an email in the Email Center takes it out of Today's Work (the email queue), using the same
// key the Email Center writes ('in-' + inbox id). Run: node tests/email-archive-queue-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const wq = fs.readFileSync(path.join(__dirname, '..', 'workqueue.js'), 'utf8');
const ec = fs.readFileSync(path.join(__dirname, '..', 'emailcenter.js'), 'utf8');

assert.ok(wq.includes("AND NOT EXISTS (SELECT 1 FROM email_archive a WHERE a.key = 'in-' || m.id)"), 'the email queue leaves out archived mail');
assert.ok(wq.includes('CREATE TABLE IF NOT EXISTS email_archive(key TEXT PRIMARY KEY'), 'the queue creates the archive table it reads');
assert.ok(ec.includes("INSERT OR REPLACE INTO email_archive(key,archived_at,archived_by) VALUES(?,?,?)"), 'the Email Center archive writes the same table');
assert.ok(ec.includes("DELETE FROM email_archive WHERE key=?"), 'unarchiving removes the row, so the email returns to the queue');

console.log('email-archive-queue: all checks passed');

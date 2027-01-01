// email_log lookups by address (lower(to_addr)) use an index, not a full table scan. Runs the exact CREATE INDEX line from suite.js
// against an in-memory database and checks SQLite's query plan. No data is changed anywhere else.
// Run: node tests/email-log-index-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const src = fs.readFileSync(path.join(__dirname, '..', 'suite.js'), 'utf8');
const m = src.match(/CREATE INDEX IF NOT EXISTS email_log_to_lower ON email_log\([^)]*\)\)?[^;`\n]*/);
const results = [];
const check = (name, fn) => { try { fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

check('suite.js defines the email_log_to_lower index', () => {
  assert.ok(m, 'index statement found in suite.js');
});

const db = new Database(':memory:');
db.exec('CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT NOT NULL, error TEXT, provider TEXT, created_at TEXT NOT NULL)');
const ins = db.prepare('INSERT INTO email_log(to_addr,subject,status,created_at) VALUES(?,?,?,?)');
for (let i = 0; i < 2000; i++) ins.run(`client${i}@example.test`, 'x', 'sent', '2027-01-01T00:00:00Z');

check('the index statement runs on the table without error', () => {
  db.exec(m[0].replace(/[;]\s*$/, ''));
});

check('lookup by lower(to_addr) uses the index', () => {
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM email_log WHERE lower(to_addr)=? ORDER BY id DESC LIMIT 300").all('client5@example.test').map(r => r.detail).join(' | ');
  assert.ok(/email_log_to_lower/.test(plan), 'plan uses email_log_to_lower, got: ' + plan);
});

check('the lookup returns the same rows as before', () => {
  const rows = db.prepare("SELECT id FROM email_log WHERE lower(to_addr)=? ORDER BY id DESC LIMIT 300").all('client5@example.test');
  assert.strictEqual(rows.length, 1);
});

console.log(`${results.filter(x => x === 'PASS').length} passed, ${results.filter(x => x === 'FAIL').length} failed`);
process.exit(results.includes('FAIL') ? 1 : 0);

// The Inbox (Outlook) card on the Email Center page must not show mail the owner deleted there.
// Run: node tests/inbox-card-deleted-hidden-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, details TEXT, created_at TEXT);
  CREATE TABLE email_deleted(key TEXT PRIMARY KEY, deleted_at TEXT, deleted_by TEXT, outlook_moved INTEGER DEFAULT 0);
`);

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const ctx = { db, auth, logAction: () => {}, adminEmail: () => 'owner@brightclean.test' };

const mountM365 = require(path.join(root, 'm365.js'));
mountM365(app, ctx);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);

const ins = (graph, subject) => db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
  .run(graph, 'jane@customer.test', 'Jane', subject, 'preview', '2026-12-31T12:00:00Z', '2026-12-31T12:00:00Z').lastInsertRowid;

const listed = () => {
  let out = null;
  routes['/api/admin/inbox']({ query: {} }, { json: d => { out = d; } });
  return out.messages.map(m => m.subject);
};

let failures = 0;
const check = (name, fn) => { try { fn(); console.log('PASS', name); } catch (e) { failures++; console.log('FAIL', name, '-', e.message); } };

const keepId = ins('g-keep', 'Keep this customer email');
const goneId = ins('g-gone', 'Deleted customer email');

check('a message with no delete record is listed', () => {
  assert.ok(listed().includes('Keep this customer email'));
});

// The Email Center delete route records the hide as key 'in-<id>' in email_deleted.
db.prepare("INSERT INTO email_deleted(key,deleted_at,deleted_by,outlook_moved) VALUES(?,?,?,1)").run('in-' + goneId, '2026-12-31T13:00:00Z', 'owner');

check('a deleted message is not listed in the Inbox (Outlook) card', () => {
  const subjects = listed();
  assert.ok(!subjects.includes('Deleted customer email'), 'deleted message still listed: ' + subjects.join(' | '));
  assert.ok(subjects.includes('Keep this customer email'), 'other message must stay listed');
});

check('the hidden message is kept in the database', () => {
  const row = db.prepare('SELECT id FROM inbox_messages WHERE id=?').get(goneId);
  assert.ok(row, 'row must still exist');
});

console.log(failures ? `FAILED: ${failures}` : 'ALL PASS');
process.exit(failures ? 1 : 0);

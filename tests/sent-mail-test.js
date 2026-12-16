// Checks the sent-mail summary: follow-up gaps, replies, and that nothing is sent or changed.
const assert = require('assert');
const Database = require('better-sqlite3');
const mountM365 = require('../m365');

const db = new Database(':memory:');
const routes = {};
const app = { get: (p, ...h) => { routes[p] = h[h.length - 1]; }, post: () => {} };
mountM365(app, { db, auth: (req, res, next) => next(), logAction: () => {}, adminEmail: 'owner@example.com' });

const summary = routes['/api/admin/sent-mail/summary'];
function call() { let out; summary({}, { json: o => { out = o; }, status() { return this; } }); return out; }

const day = n => new Date(Date.UTC(2026, 11, 1) + n * 864e5).toISOString();
const ins = db.prepare('INSERT INTO sent_messages(graph_id,to_addr,to_name,subject,preview,sent_at,created_at) VALUES(?,?,?,?,?,?,?)');
// Customer A: first email day 0, follow-up day 5, no reply.
ins.run('a1', 'a@x.com', 'A', 'Proposal', 'Hi A', day(0), day(0));
ins.run('a2', 'a@x.com', 'A', 'Following up', 'Checking in', day(5), day(5));
// Customer B: one email, replied on day 2.
ins.run('b1', 'b@y.com', 'B', 'Quote', 'Hi B', day(0), day(0));
db.prepare('INSERT INTO inbox_messages(graph_id,from_addr,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?)').run('ib1', 'b@y.com', 'Re: Quote', 'Yes', day(2), day(2));

const before = db.prepare('SELECT COUNT(*) n FROM sent_messages').get().n;
const out = call();
assert.strictEqual(out.messages_sent, 3, 'three sent messages');
assert.strictEqual(out.people_written_to, 2, 'two people');
assert.strictEqual(out.people_written_to_more_than_once, 1, 'one person got a follow-up');
assert.strictEqual(out.people_who_replied, 1, 'one person replied');
assert.deepStrictEqual(out.gap_days, [5], 'gap of 5 days');
assert.strictEqual(out.median_days_between_messages, 5);
assert.strictEqual(out.examples.length, 1);
assert.deepStrictEqual(out.examples[0].subjects, ['Proposal', 'Following up']);
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM sent_messages').get().n, before, 'summary changes nothing');

// Empty history gives null median, no errors.
const db2 = new Database(':memory:');
const r2 = {};
mountM365({ get: (p, ...h) => { r2[p] = h[h.length - 1]; }, post: () => {} }, { db: db2, auth: (q, s, n) => n(), logAction: () => {}, adminEmail: '' });
let o2; r2['/api/admin/sent-mail/summary']({}, { json: o => { o2 = o; } });
assert.strictEqual(o2.median_days_between_messages, null);
assert.strictEqual(o2.messages_sent, 0);

console.log('sent-mail: 2 passed, 0 failed');

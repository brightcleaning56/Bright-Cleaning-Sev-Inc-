// AI call lessons: a lesson is pending until an owner or manager approves it, and only approved lessons reach the AI.
const assert = require('assert');
const Database = require('better-sqlite3');
const learning = require('../call-learning');
const { check } = require('../roles');

const db = new Database(':memory:');
db.exec(`CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, phone TEXT, purpose TEXT, transcript TEXT)`);
const long = 'Caller asked for a final clean of a 3,000 sq ft office. The AI took the address and promised a call back the same day. ' + 'x'.repeat(20);
db.prepare('INSERT INTO calls(provider_sid, phone, purpose, transcript) VALUES(?,?,?,?)').run('CA1', '+15155550100', 'New work', long);
db.prepare('INSERT INTO calls(provider_sid, phone, purpose, transcript) VALUES(?,?,?,?)').run('CA2', '+15155550101', 'Other', 'Hello?');

const fakeAI = reply => async () => reply;

(async () => {
  // Nothing learned from a call that is too short.
  let r = await learning.proposeLesson(db, fakeAI('{"lesson":"x"}'), 2);
  assert.deepStrictEqual(r, { ok: false, reason: 'transcript too short' });

  // A real call produces one pending lesson, with the wording trimmed and capped.
  const rule = 'Confirm the site address and say a person will call back the same day.';
  r = await learning.proposeLesson(db, fakeAI(JSON.stringify({ lesson: '  ' + rule + '  ', what_went_well: 'Took the address', what_went_wrong: '' })), 1);
  assert.strictEqual(r.ok, true, 'lesson stored');
  const pending = learning.list(db, 'pending');
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].lesson, rule);

  // Not used by the AI while pending.
  assert.deepStrictEqual(learning.approvedFor(db), [], 'pending lessons never reach the AI');

  // The same call is not reviewed twice.
  r = await learning.proposeLesson(db, fakeAI('{"lesson":"other"}'), 1);
  assert.deepStrictEqual(r, { ok: false, reason: 'already reviewed' });

  // Rejected lessons never reach the AI.
  const id = pending[0].id;
  db.prepare('INSERT INTO calls(provider_sid, phone, purpose, transcript) VALUES(?,?,?,?)').run('CA3', '+15155550102', 'New work', long);
  await learning.proposeLesson(db, fakeAI(JSON.stringify({ lesson: 'Quote a price on the call.' })), 3);
  const second = learning.list(db, 'pending').find(x => x.call_id === 3).id;
  assert.deepStrictEqual(learning.decide(db, second, 'rejected', 'owner@local.test'), { ok: true });
  assert.deepStrictEqual(learning.approvedFor(db), [], 'rejected lessons never reach the AI');

  // Approval puts the lesson into the AI's instructions, and a decided lesson cannot be decided again.
  assert.deepStrictEqual(learning.decide(db, id, 'approved', 'owner@local.test'), { ok: true });
  assert.deepStrictEqual(learning.approvedFor(db), [rule], 'approved lesson reaches the AI');
  const again = learning.decide(db, id, 'rejected', 'manager@local.test');
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.code, 409);
  assert.strictEqual(learning.decide(db, 999, 'approved', 'x').code, 404);

  // Roles: owner and manager only; everyone else refused.
  for (const role of ['owner', 'manager']) {
    assert.strictEqual(check(role, 'GET', '/api/admin/call-learning'), null, role + ' can read lessons');
    assert.strictEqual(check(role, 'POST', '/api/admin/call-learning/1/approve'), null, role + ' can approve');
    assert.strictEqual(check(role, 'POST', '/api/admin/calls/1/learn'), null, role + ' can run learning');
  }
  for (const role of ['supervisor', 'sales', 'staff', 'inspector']) {
    assert.ok(check(role, 'GET', '/api/admin/call-learning'), role + ' cannot read lessons');
    assert.ok(check(role, 'POST', '/api/admin/call-learning/1/approve'), role + ' cannot approve');
  }

  console.log('PASS  AI call lessons wait for approval, reach the AI only once approved, and are owner/manager only');
})().catch(e => { console.error(e); process.exit(1); });

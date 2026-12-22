// Direct-run test: with DISABLE_SCHEDULER set, guarded timers never run and still accept unref/clearInterval.
const assert = require('assert');
const path = require('path');
const guardPath = path.join(__dirname, '..', 'sched-guard.js');

function fresh() { delete require.cache[guardPath]; return require(guardPath); }

(async () => {
  // Disabled: the callback must never run, and the handle must support the usual calls.
  process.env.DISABLE_SCHEDULER = '1';
  let hits = 0;
  const g1 = fresh();
  const t1 = g1.schedInterval(() => { hits++; }, 5);
  assert.strictEqual(typeof t1.unref, 'function');
  assert.strictEqual(t1.unref(), t1, 'unref returns the handle');
  assert.strictEqual(g1.schedulerDisabled(), true);
  await new Promise(r => setTimeout(r, 40));
  assert.strictEqual(hits, 0, 'no sweep runs when DISABLE_SCHEDULER is set');
  clearInterval(t1); // must not throw

  // Enabled: the callback runs, and the timer can be cleared.
  delete process.env.DISABLE_SCHEDULER;
  const g2 = fresh();
  assert.strictEqual(g2.schedulerDisabled(), false);
  let ran = 0;
  const t2 = g2.schedInterval(() => { ran++; }, 5);
  await new Promise(r => setTimeout(r, 40));
  clearInterval(t2);
  assert.ok(ran > 0, 'sweep runs when DISABLE_SCHEDULER is not set');

  console.log('scheduler-guard-test: PASS');
})().catch(e => { console.error('scheduler-guard-test: FAIL', e); process.exit(1); });

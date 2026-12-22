// Background timers that do scheduled work (sends, posts, sweeps) go through schedInterval.
// When DISABLE_SCHEDULER is set (a restored test copy, or an extra instance), the timer is never started,
// so no automation runs. The returned object has the same unref/ref/refresh/hasRef methods as a Node timer,
// so existing code that calls .unref() or passes it to clearInterval keeps working.
const NOOP_TIMER = {
  unref() { return this; },
  ref() { return this; },
  refresh() { return this; },
  hasRef() { return false; },
};

function schedulerDisabled() {
  return !!process.env.DISABLE_SCHEDULER;
}

function schedInterval(fn, ms) {
  if (schedulerDisabled()) return { ...NOOP_TIMER };
  return setInterval(fn, ms);
}

module.exports = { schedInterval, schedulerDisabled };

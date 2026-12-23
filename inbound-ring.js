// Inbound calls with phone controls on. The caller waits in a conference while the staff phones ring.
// The first staff phone to answer joins the conference; every later answer is rejected.
// If every ring ends with no answer, the caller is sent to the same voicemail or AI path as before.
// Used only when PHONE_CONTROLS_ENABLED=true and recording is off (recording stays on the existing path).
const { twilio } = require('./call-control');
const CONF_RE = /^bc-in-CA[0-9a-f]{32}$/i;
const SID_RE = /^CA[0-9a-f]{32}$/i;

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbound_ring(call_sid TEXT PRIMARY KEY, conf TEXT NOT NULL, body TEXT, legs_total INTEGER NOT NULL,
    legs_done INTEGER NOT NULL DEFAULT 0, claimed_by TEXT, state TEXT NOT NULL DEFAULT 'ringing', created_at TEXT NOT NULL)`);
}

const confFor = callSid => 'bc-in-' + callSid;
const isCallSid = s => SID_RE.test(String(s || ''));
const isConf = s => CONF_RE.test(String(s || ''));

// Records the ring before any phone is dialed, so an early answer always finds its row.
function prepare(db, { callSid, body, legs }) {
  if (!isCallSid(callSid)) throw new Error('bad call sid');
  db.prepare('INSERT OR IGNORE INTO inbound_ring(call_sid,conf,body,legs_total,created_at) VALUES(?,?,?,?,?)')
    .run(callSid, confFor(callSid), JSON.stringify(body || {}).slice(0, 4000), legs, new Date().toISOString());
  return confFor(callSid);
}

const get = (db, callSid) => db.prepare('SELECT * FROM inbound_ring WHERE call_sid=?').get(callSid);

// Starts one outbound leg per target. A failed start counts as a leg that ended, so the caller is never left waiting.
async function dialLegs(db, cfg, { callSid, from, base, targets }) {
  for (const to of targets) {
    try {
      await twilio(cfg, 'POST', '/Calls.json', {
        To: to, From: from,
        Url: `${base}/api/webhooks/twilio/inbound-join?sid=${callSid}`,
        StatusCallback: `${base}/api/webhooks/twilio/inbound-leg?sid=${callSid}`,
        StatusCallbackEvent: 'completed', Timeout: '20',
      });
    } catch (err) {
      await legEnded(db, cfg, { callSid, base, error: err.message });
    }
  }
}

// Atomic: exactly one answering phone wins. Returns true only for the winner.
function claim(db, callSid, who) {
  const r = db.prepare("UPDATE inbound_ring SET claimed_by=?, state='connected' WHERE call_sid=? AND state='ringing' AND claimed_by IS NULL")
    .run(String(who || 'staff').slice(0, 64), callSid);
  return r.changes === 1;
}

// Called when one staff leg ends. When every leg has ended with nobody connected, the caller is sent to the fallback.
async function legEnded(db, cfg, { callSid, base }) {
  db.prepare("UPDATE inbound_ring SET legs_done=legs_done+1 WHERE call_sid=? AND state='ringing'").run(callSid);
  const row = get(db, callSid);
  if (!row || row.state !== 'ringing' || row.claimed_by || row.legs_done < row.legs_total) return { fallback: false };
  const r = db.prepare("UPDATE inbound_ring SET state='fallback' WHERE call_sid=? AND state='ringing' AND claimed_by IS NULL").run(callSid);
  if (r.changes !== 1) return { fallback: false };
  try {
    await twilio(cfg, 'POST', `/Calls/${callSid}.json`, { Url: `${base}/api/webhooks/twilio/inbound-fallback?sid=${callSid}`, Method: 'POST' });
  } catch (err) {
    // The caller may already have hung up. Nothing else is waiting on them.
    return { fallback: true, error: err.message };
  }
  return { fallback: true };
}

// True when the caller has already hung up. A failed lookup returns false, so a provider error never drops a live caller.
const ENDED = new Set(['completed', 'canceled', 'failed', 'busy', 'no-answer']);
async function callerGone(db, cfg, callSid) {
  try {
    const j = await twilio(cfg, 'GET', '/Calls/' + callSid + '.json', null);
    const gone = ENDED.has(String((j && j.status) || ''));
    if (gone) db.prepare("UPDATE inbound_ring SET state='gone' WHERE call_sid=? AND state='ringing'").run(callSid);
    return gone;
  } catch (err) { return false; }
}

module.exports = { migrate, prepare, dialLegs, claim, legEnded, callerGone, get, isCallSid, isConf, confFor };

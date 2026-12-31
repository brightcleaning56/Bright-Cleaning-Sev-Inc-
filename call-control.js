// Hold, resume, transfer and add call for live browser-phone calls, through Twilio's conference API.
// Off unless PHONE_CONTROLS_ENABLED=true. When on, the staff member and the customer are joined in one
// conference named after the call (bc-call-<id>), and the controls act on that conference.
// Not verified on live calls yet: check with a real call before turning it on.
const TWILIO_HOLD_MUSIC = 'http://com.twilio.music.classical.s3.amazonaws.com/BusyStrings.mp3';

const ACTIONS = ['hold', 'resume', 'transfer', 'add'];
const enabled = () => process.env.PHONE_CONTROLS_ENABLED === 'true';
const confName = id => `bc-call-${Number(id)}`;
const isConfName = s => /^bc-call-\d+$/.test(String(s || ''));
const isE164 = s => /^\+[1-9]\d{7,14}$/.test(String(s || ''));
// Numbers staff may transfer to. Set PHONE_TRANSFER_NUMBERS to a comma-separated list of approved numbers.
const transferNumbers = () => String(process.env.PHONE_TRANSFER_NUMBERS || '').split(',').map(s => s.trim()).filter(isE164);

function migrate(db) {
  const have = db.prepare('PRAGMA table_info(calls)').all().map(c => c.name);
  if (!have.includes('customer_leg_sid')) db.exec('ALTER TABLE calls ADD COLUMN customer_leg_sid TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS call_control_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL, action TEXT NOT NULL, target TEXT,
    result TEXT NOT NULL, error TEXT, by_user TEXT, at TEXT NOT NULL)`);
}

// One request to Twilio's REST API. Returns the parsed body, or null for an empty success (204).
async function twilio(cfg, method, path, params) {
  const r = await cfg.fetch(`${cfg.api}/2010-04-01/Accounts/${cfg.sid}${path}`, {
    method,
    headers: { Authorization: 'Basic ' + Buffer.from(cfg.sid + ':' + cfg.token).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  if (!r.ok) throw new Error((j && j.message) || ('The phone provider returned ' + r.status));
  return j;
}

// Runs one control action on a live call. Returns { state } for the UI, or throws with a reason.
// leg: { conf, agentSid, customerSid, from } ; state: { hold }.
async function run(cfg, action, leg, target) {
  if (!ACTIONS.includes(action)) throw new Error('Choose a phone control.');
  if (!isConfName(leg.conf)) throw new Error('This call is not in a conference yet.');
  if (action === 'hold' || action === 'resume') {
    if (!leg.customerSid) throw new Error('The customer is not on the line yet.');
    const on = action === 'hold';
    await twilio(cfg, 'POST', `/Conferences/${leg.conf}/Participants/${leg.customerSid}.json`,
      on ? { Hold: 'true', HoldUrl: process.env.TWILIO_HOLD_MUSIC_URL || TWILIO_HOLD_MUSIC, HoldMethod: 'GET' } : { Hold: 'false' });
    return { state: { hold: on } };
  }
  if (action === 'add') {
    if (!isE164(target)) throw new Error('Enter the number to add, with the area code.');
    await twilio(cfg, 'POST', `/Conferences/${leg.conf}/Participants.json`, { From: leg.from, To: target, Label: 'added' });
    return { state: {} };
  }
  // transfer: bring the new number in, then take the staff member out of the conference.
  if (!isE164(target) || !transferNumbers().includes(target)) throw new Error('That number is not on the approved transfer list.');
  if (!leg.agentSid) throw new Error('Your phone leg is not in this conference.');
  const added = await twilio(cfg, 'POST', `/Conferences/${leg.conf}/Participants.json`, { From: leg.from, To: target, Label: 'transfer' });
  try {
    await twilio(cfg, 'DELETE', `/Conferences/${leg.conf}/Participants/${leg.agentSid}.json`);
  } catch (e) {
    // The staff member is still on the call: take the new number back out so nobody is added without the transfer finishing (C-5).
    const newSid = added && (added.call_sid || added.callSid);
    let undone = false;
    if (newSid) { try { await twilio(cfg, 'DELETE', `/Conferences/${leg.conf}/Participants/${newSid}.json`); undone = true; } catch { undone = false; } }
    throw new Error(undone
      ? 'The transfer did not finish, so the new number was taken off the call. You are still on the call. ' + e.message
      : 'The transfer did not finish, and the new number could not be taken off the call. Remove it in the phone provider. ' + e.message);
  }
  return { state: { transferred: true } };
}

// The status the screen needs: whether the controls are on, and whether a live call can use them.
function statusFor(call, lastHold) {
  const live = !!(call.provider_sid && call.customer_leg_sid);
  return {
    enabled: enabled(),
    live,
    hold: !!lastHold,
    transfer_numbers: transferNumbers(),
    reason: !enabled() ? 'Phone controls are not turned on for this phone line yet.' : !live ? 'Hold, transfer and add call work on a live call on the browser phone.' : '',
  };
}

module.exports = { migrate, run, statusFor, enabled, confName, isConfName, isE164, transferNumbers, ACTIONS, twilio, TWILIO_HOLD_MUSIC };

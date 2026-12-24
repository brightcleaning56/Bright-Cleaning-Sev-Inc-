// The seven call outcomes used on every call screen. Each one decides whether the call needs a follow-up.
const CALL_OUTCOMES = ['Connected', 'Left Voicemail', 'No Answer', 'Callback Requested', 'Waiting for Response', 'Proposal Discussion', 'Next Step Scheduled'];

// Names used on older calls, shown under their new name. The stored value is not changed.
const LEGACY = { Answered: 'Connected', Completed: 'Connected', Transferred: 'Connected', Missed: 'No Answer', Voicemail: 'Left Voicemail', 'Callback requested': 'Callback Requested', 'No answer': 'No Answer', 'No-answer': 'No Answer', Busy: 'No Answer' };

// Outcomes that leave the call open for a follow-up when no date is set. A connected call does not.
const NEEDS_FOLLOW_UP = new Set(['Left Voicemail', 'No Answer', 'Callback Requested', 'Waiting for Response', 'Proposal Discussion']);

// Own keys only: a name such as __proto__ or constructor must not match the object's prototype.
const legacyOf = o => (typeof o === 'string' && Object.prototype.hasOwnProperty.call(LEGACY, o)) ? LEGACY[o] : null;

function displayOutcome(o) { return legacyOf(o) || o || ''; }

module.exports = { CALL_OUTCOMES, LEGACY, NEEDS_FOLLOW_UP, displayOutcome };

// Maps any outcome sent in a request to one of the seven. Returns the fallback when it is not recognised.
function normalizeOutcome(o, fallback = 'Connected') {
  if (CALL_OUTCOMES.includes(o)) return o;
  const legacy = legacyOf(o);
  if (legacy) return legacy;
  return fallback;
}
module.exports.normalizeOutcome = normalizeOutcome;

// Lead no-answer sequence. When someone tries a lead and nobody answers, the next try is set on a fixed cadence instead of
// the generic 3-to-5-day rule: 2, then 3, then 5 business days after attempts 1, 2 and 3. The fourth no-answer in a row
// (no real conversation since) uses up the sequence: no new date is set, and the caller records 'sequence_exhausted' so a
// manager decides what happens next. Nothing here contacts the customer; it only sets the day a person should try again.
// Attempts are counted from lead_activity (kind 'no_answer'); a real conversation resets the count.
const CADENCE = [2, 3, 5]; // business days after attempt 1, 2 and 3
const MAX_ATTEMPTS = CADENCE.length + 1;

// No-answer attempts recorded since the lead last had a real conversation.
function noAnswerCount(db, leadId) {
  const last = db.prepare("SELECT COALESCE(MAX(id),0) m FROM lead_activity WHERE lead_id=? AND kind='conversation'").get(Number(leadId)).m;
  return db.prepare("SELECT COUNT(*) n FROM lead_activity WHERE lead_id=? AND kind='no_answer' AND id>?").get(Number(leadId), last).n;
}

// The plan for the attempt about to be recorded. Call it BEFORE recording the attempt. Returns the attempt number, the next
// try date (null once the sequence is used up) and whether it is exhausted.
function planNoAnswer(db, leadId, today) {
  const attempt = noAnswerCount(db, leadId) + 1;
  if (attempt > CADENCE.length) return { attempt, date: null, exhausted: true };
  return { attempt, date: require('./leadlog').addBusinessDays(today, CADENCE[attempt - 1]), exhausted: false };
}

module.exports = { CADENCE, MAX_ATTEMPTS, noAnswerCount, planNoAnswer };

// Email intent: what an incoming email is asking for, read from its subject and preview.
// Pure and read-only. It never sends mail, never changes an appointment, and never writes a calendar event.
// A proposed new time is recorded as an appointment change that needs confirmation; it is never treated as agreed.

const URGENT_RE = /\b(urgent|asap|emergency|immediately|right away|flood\w*|leak\w*|no water|no power|fire|smoke)\b/i;
const CONFIRM_RE = /\b(confirm(ed|ing)?|see you (then|there|on)|sounds good|works for us|that works|we('ll| will) be there|agreed)\b/i;
const CHANGE_RE = /\b(reschedul\w*|move (the |our |it |that )?(walk-?through|appointment|visit|meeting|time|date)|change (the |our )?(time|date|appointment)|can we (do|make) it|another time|different time)\b/i;
const APPT_RE = /\b(appointment|walk-?through|site visit|schedule (a|an|our|the)?\s*(visit|meeting|walk|cleaning|call)|meet (with )?(you|us)|on site|come (out|by)|book (a|an|the)?\s*(visit|meeting|time))\b/i;
// A request for a price is an estimate request even when it names a proposal ("request for a proposal").
const ESTIMATE_RE = /\b(estimates?|quotes?|bids?|pricing|how much|rfps?|rfqs?|(request|need|send)\w*\s+(for\s+)?((a|an|us|the|our|your|my)\s+)*(quote|proposal|bid|estimate|pricing))\b/i;
const PROPOSAL_RE = /\b(proposal|the proposal|our proposal|your proposal)\b/i;
const REQUEST_RE = /\b(request\w*|please send|can you send|could you send|send us|need (a |an |the )?(quote|estimate|proposal|bid|pricing)|how much)\b/i;
const CONTRACT_RE = /\b(contracts?|agreements?|signature|amendment|msa)\b/i;
// A customer unhappy with work already done. Checked before estimate and proposal words, so a complaint is not filed as a sales request.
const COMPLAINT_RE = /\b(complain\w*|not (happy|satisfied|pleased)|unhappy|dissatisfied|still dirty|left (a |the )?mess|poor (job|service|work)|missed (a |the )?(spot|spots|area|areas|room|rooms)|(was|were) not cleaned)\b/i;
const INVOICE_RE = /\b(invoices?|payments?|paid|receipts?|billing|balance|past due|overdue|refund)\b/i;
const LEAD_RE = /\b(interested|new project|service request|need (a |your )?(cleaning|service)|looking for|can you (clean|help))\b/i;
const QUESTION_RE = /\?|\b(question|wondering|could you (tell|let)|do you (offer|do|have))\b/i;

// Ordered: the first match wins, so the more specific intents come first.
function classifyIntent(msg = {}) {
  const text = `${msg.subject || ''} ${msg.preview || ''}`;
  const urgent = URGENT_RE.test(text);
  if (CHANGE_RE.test(text) && (APPT_RE.test(text) || /\b(walk-?through|appointment|visit|meeting)\b/i.test(text))) {
    return { intent: 'appointment_change', urgent, needs_confirmation: true, reason: 'proposed new time' };
  }
  if (CONFIRM_RE.test(text) && APPT_RE.test(text)) return { intent: 'appointment_confirmation', urgent, needs_confirmation: false, reason: 'confirmed time' };
  if (APPT_RE.test(text)) return { intent: 'appointment_request', urgent, needs_confirmation: true, reason: 'requested time' };
  if (COMPLAINT_RE.test(text)) return { intent: 'complaint', urgent, needs_confirmation: false, reason: 'customer complaint' };
  // A price request wins over a proposal mention ("request for a proposal" is an estimate request, "we accept the proposal" is a response).
  if (ESTIMATE_RE.test(text) && (REQUEST_RE.test(text) || !PROPOSAL_RE.test(text))) return { intent: 'estimate_request', urgent, needs_confirmation: false, reason: 'estimate or quote asked' };
  if (PROPOSAL_RE.test(text)) return { intent: 'proposal_response', urgent, needs_confirmation: false, reason: 'proposal mentioned' };
  if (CONTRACT_RE.test(text)) return { intent: 'contract', urgent, needs_confirmation: false, reason: 'contract mentioned' };
  if (INVOICE_RE.test(text)) return { intent: 'invoice', urgent, needs_confirmation: false, reason: 'invoice or payment mentioned' };
  const isLead = !!(msg.link && msg.link.type === 'lead');
  if (isLead || LEAD_RE.test(text)) return { intent: 'new_inquiry', urgent, needs_confirmation: false, reason: 'new customer inquiry' };
  if (QUESTION_RE.test(text)) return { intent: 'question', urgent, needs_confirmation: false, reason: 'general question' };
  return { intent: 'general', urgent, needs_confirmation: false, reason: 'no specific request found' };
}

const INTENTS = ['appointment_request', 'appointment_change', 'appointment_confirmation', 'complaint', 'estimate_request', 'proposal_response', 'contract', 'invoice', 'new_inquiry', 'question', 'general'];

// Counts for the workspace, from the Email Center rows. Only mail the team still has to answer is counted as "needs response";
// every number is computed from the rows passed in, so an empty inbox shows zero.
function workspaceCounts(messages = []) {
  const inbound = messages.filter(m => m.direction === 'in' && !m.internal && !m.own && !m.archived);
  const needs = inbound.filter(m => m.reply === 'Needs reply');
  const intents = Object.fromEntries(INTENTS.map(k => [k, 0]));
  let urgent = 0, awaitingConfirmation = 0;
  for (const m of needs) {
    const c = classifyIntent(m);
    intents[c.intent] += 1;
    if (c.urgent) urgent += 1;
    if (c.needs_confirmation) awaitingConfirmation += 1;
  }
  return { needs_response: needs.length, urgent, awaiting_confirmation: awaitingConfirmation, intents };
}

module.exports = { classifyIntent, workspaceCounts, INTENTS };

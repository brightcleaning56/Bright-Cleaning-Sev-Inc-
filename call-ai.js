// AI call notes and call scripts. Drafts only: nothing reaches the customer or lead record until a person accepts it.
// Notes come from the call transcript. Scripts come from the CRM history for the lead or customer.
// Cost: routine notes use a smaller model (AI_NOTES_MODEL, default claude-haiku-5-5); scripts use the default model
// unless AI_SCRIPT_MODEL is set. Finished notes and scripts are cached, so the same input is not paid for twice.
const crypto = require('crypto');

const NOTES_MODEL = () => process.env.AI_NOTES_MODEL || 'claude-haiku-5-5';
const SCRIPT_MODEL = () => process.env.AI_SCRIPT_MODEL || '';
const NOTE_FIELDS = ['person', 'company', 'reason', 'services', 'customer_questions', 'customer_responses', 'project', 'pricing_questions', 'interest_level', 'objections', 'next_steps', 'follow_up', 'recommended_action'];
const KIND_LABEL = { callback: 'Requested callback', proposal: 'Proposal follow-up', customer: 'Existing customer', unassigned: 'Unassigned lead receiving AI coverage', outbound: 'Outbound business-development call', inquiry: 'Website inquiry' };

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const httpErr = (status, message) => Object.assign(new Error(message), { status });

function migrate(db) {
  const have = db.prepare('PRAGMA table_info(calls)').all().map(c => c.name);
  for (const [c, t] of [['ai_notes', 'TEXT'], ['ai_notes_hash', 'TEXT'], ['ai_notes_at', 'TEXT'], ['ai_cost_usd', 'REAL DEFAULT 0']]) if (!have.includes(c)) db.exec(`ALTER TABLE calls ADD COLUMN ${c} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_ai_scripts(id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER, lead_id INTEGER, customer_id INTEGER,
    kind TEXT NOT NULL, context_hash TEXT NOT NULL, script TEXT NOT NULL, model TEXT, cost_usd REAL DEFAULT 0, created_at TEXT NOT NULL)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS call_ai_scripts_hash ON call_ai_scripts(context_hash)');
}

const addCost = (db, callId, cost) => { if (callId && cost) db.prepare('UPDATE calls SET ai_cost_usd = COALESCE(ai_cost_usd,0) + ? WHERE id=?').run(cost, callId); };

const NOTES_SYSTEM = `You write call notes for a cleaning company's staff from a call transcript.
Return only a JSON object with these keys: person, company, reason, services, customer_questions, customer_responses, project, pricing_questions, interest_level, objections, next_steps, follow_up, recommended_action.
Each value is a short plain string. Use "Not stated" for anything the transcript does not say clearly.
interest_level must be Low, Medium, High or "Not stated". follow_up is the date and time only if the transcript states them.
Never guess names, numbers, dates, prices or agreements. Never add a price the transcript does not state.`;

// Reads the AI reply as a JSON object and fills every field, so the screen always shows the same fields.
function parseNotes(raw) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  let j = null; try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
  if (!j || typeof j !== 'object') throw httpErr(502, 'The AI reply could not be read. Try again.');
  const out = {};
  for (const k of NOTE_FIELDS) out[k] = String(j[k] == null || j[k] === '' ? 'Not stated' : j[k]).slice(0, 600);
  return out;
}

// Draft notes for a call that has a transcript. Returns the cached draft when the transcript and model have not changed.
async function callNotes(db, ai, callId) {
  const c = db.prepare('SELECT * FROM calls WHERE id=?').get(callId);
  if (!c) throw httpErr(404, 'Call not found.');
  const text = String(c.transcript || '').trim();
  if (text.length < 40) throw httpErr(400, 'There is no transcript for this call, so there is nothing to summarize. Write the notes by hand.');
  if (!ai) throw httpErr(503, 'AI is off: add ANTHROPIC_API_KEY in Render to turn it on.');
  const model = NOTES_MODEL(), hash = sha(text + '|' + model);
  if (c.ai_notes_hash === hash && c.ai_notes) return { notes: JSON.parse(c.ai_notes), cached: true, model, cost_usd: Number(c.ai_cost_usd) || 0 };
  let cost = 0;
  const raw = await ai([{ role: 'user', content: 'Call transcript:\n' + text.slice(0, 24000) }], NOTES_SYSTEM, 1200, { model, __onUsage: u => { cost = u.cost; addCost(db, callId, u.cost); } });
  const notes = parseNotes(raw);
  db.prepare('UPDATE calls SET ai_notes=?, ai_notes_hash=?, ai_notes_at=? WHERE id=?').run(JSON.stringify(notes), hash, new Date().toISOString(), callId);
  return { notes, cached: false, model, cost_usd: Number(db.prepare('SELECT ai_cost_usd v FROM calls WHERE id=?').get(callId).v) || cost };
}

// Which kind of conversation this is. Decides how the script is framed.
function classify({ call, lead, customer }) {
  if (call && call.source === 'Automatic callback') return 'callback';
  if (lead && lead.callback_requested) return 'callback';
  if (lead && ['Proposal Sent', 'Proposal in Progress'].includes(lead.stage)) return 'proposal';
  if (customer) return 'customer';
  if (lead && lead.assignee_person_id == null && call && call.handling === 'AI') return 'unassigned';
  if (call && call.direction === 'Outbound' && lead && !/web|form|inquiry/i.test(String(lead.source || ''))) return 'outbound';
  return 'inquiry';
}

// The facts the script is built from. Only what is on record.
function scriptContext(db, { call, lead, customer }) {
  const phone = (lead && lead.phone) || (customer && customer.phone) || (call && call.phone) || '';
  const prior = phone ? db.prepare("SELECT created_at, direction, outcome, summary FROM calls WHERE phone=? AND (? IS NULL OR id<>?) ORDER BY created_at DESC LIMIT 5").all(phone, call ? call.id : null, call ? call.id : null) : [];
  const emails = db.prepare('SELECT subject, sent_at AS at FROM sent_messages WHERE (lead_id=? AND ?) OR (customer_id=? AND ?) ORDER BY sent_at DESC LIMIT 5')
    .all(lead ? lead.id : null, lead ? 1 : 0, customer ? customer.id : null, customer ? 1 : 0);
  return {
    contact: lead ? { name: lead.contact_name, company: lead.company, source: lead.source, stage: lead.stage, requested: lead.kind, details: lead.details, follow_up: lead.follow_up_date || null }
      : customer ? { name: customer.name, company: customer.company, status: customer.status } : { phone },
    call_purpose: call ? call.purpose : null,
    prior_calls: prior.map(p => ({ at: p.created_at, direction: p.direction, outcome: p.outcome, summary: String(p.summary || '').slice(0, 300) })),
    emails: emails.map(e => ({ at: e.at, subject: e.subject })),
  };
}

const SCRIPT_SYSTEM = `You prepare a person at a cleaning company for a phone call.
Write a call guide, not a script to read aloud. The caller should listen and adjust, so keep it short and conversational.
Use only the facts you are given. If a fact is missing, turn it into a question to ask. Never invent prices, dates, availability or promises.
Use these headings: Opening (one sentence), Confirm (what to check first), Ask (three to five questions), Listen for (signs of interest or concern), If they object (how to respond, briefly), Agree on (the next step to propose), Avoid (anything not to say).`;

// Pre-call guide for a lead or customer. Cached by its context, so the same situation is not paid for twice.
async function callScript(db, ai, { callId, leadId, customerId }) {
  if (!ai) throw httpErr(503, 'AI is off: add ANTHROPIC_API_KEY in Render to turn it on.');
  const call = callId ? db.prepare('SELECT * FROM calls WHERE id=?').get(callId) : null;
  if (callId && !call) throw httpErr(404, 'Call not found.');
  const lead = (leadId || (call && call.lead_id)) ? db.prepare('SELECT * FROM leads WHERE id=?').get(leadId || call.lead_id) : null;
  const customer = (customerId || (call && call.customer_id)) ? db.prepare('SELECT * FROM customers WHERE id=?').get(customerId || call.customer_id) : null;
  if (!lead && !customer && !call) throw httpErr(400, 'Choose a call, lead or customer first.');
  const kind = classify({ call, lead, customer });
  const ctx = scriptContext(db, { call, lead, customer });
  const model = SCRIPT_MODEL() || 'default', context = JSON.stringify({ kind, ctx });
  const hash = sha(context + '|' + model);
  const cached = db.prepare('SELECT script, model, cost_usd FROM call_ai_scripts WHERE context_hash=?').get(hash);
  if (cached) return { script: cached.script, kind: KIND_LABEL[kind], cached: true, model: cached.model, cost_usd: Number(cached.cost_usd) || 0 };
  let cost = 0;
  const opts = { __onUsage: u => { cost = u.cost; addCost(db, callId, u.cost); } };
  if (SCRIPT_MODEL()) opts.model = SCRIPT_MODEL();
  const script = String(await ai([{ role: 'user', content: `Kind of conversation: ${KIND_LABEL[kind]}\nFacts:\n${context}` }], SCRIPT_SYSTEM, 900, opts)).trim();
  if (!script) throw httpErr(502, 'The AI returned an empty guide. Try again.');
  db.prepare('INSERT OR IGNORE INTO call_ai_scripts(call_id,lead_id,customer_id,kind,context_hash,script,model,cost_usd,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(callId || null, lead ? lead.id : null, customer ? customer.id : null, kind, hash, script, model, cost, new Date().toISOString());
  return { script, kind: KIND_LABEL[kind], cached: false, model, cost_usd: cost };
}

module.exports = { migrate, callNotes, callScript, classify, parseNotes, NOTE_FIELDS, KIND_LABEL, NOTES_MODEL, SCRIPT_MODEL };

// Won-to-conversion. Marking a lead Won starts a controlled handoff: the lead is Won, but the sales responsibility stays open
// until the handoff is confirmed. Four required steps are verified against the real records each time the conversion runs:
//   verify_customer     the customer record exists and the lead is linked to it
//   link_awarded_work   the approved proposal for this lead is linked to the customer
//   contract_project    a signed contract exists for that proposal, and it has a project
//   ops_owner           an operations owner is named
// When all four pass, the conversion becomes 'ready'. Only an explicit confirm (confirmFor) closes the sales responsibility,
// and confirm re-verifies the steps first, so a step that is shown as complete is never trusted on its own.
// A missing customer or proposal FAILS the conversion and raises one exception item for management. An unsigned contract
// or a missing owner WAITS (no exception). Retry runs only the steps that are not done, so it never creates a second
// customer, contract or project. The sales owner (leads.assigned_to) and the sales history are never changed here.
const SIGNED = ['Signed', 'Executed', 'Fully signed', 'Customer signed'];
const REQUIRED = ['verify_customer', 'link_awarded_work', 'contract_project', 'ops_owner'];
// Owner and Manager only see customer identity, candidate matches and link decisions. These texts name customers or reveal a review.
const SENSITIVE = /#\d|already exists|Several customers|Possible matches|Owner or Manager|choose one/i;
const GENERIC_REVIEW = 'Owner or Manager review is needed before this lead can be converted.';
function safeText(text) { return text && SENSITIVE.test(String(text)) ? GENERIC_REVIEW : text; }
// Field-level filter for the conversion record. Owner and Manager get it unchanged.
function redactFor(c, canSee) {
  if (!c || canSee) return c;
  const out = { ...c };
  delete out.customer_id;
  out.failure_reason = safeText(out.failure_reason);
  out.steps = (out.steps || []).map(s => s.step !== 'verify_customer' ? s : { ...s, detail: s.status === 'done' ? 'Customer check complete.' : safeText(s.detail) });
  out.events = (out.events || []).filter(e => e.kind !== 'customer_link');
  return out;
}
// Lead records: the linked customer ID is shown to Owner and Manager only. Everyone else gets customer_linked (yes or no),
// which is conversion status and is enough for the lead list, filters and drawer. The ID stays on the server.
function leadFor(row, canSee) {
  if (!row) return row;
  const out = { ...row, customer_linked: !!row.customer_id };
  if (!canSee) { delete out.customer_id; delete out.intake_customer_id; }
  return out;
}
const now = () => new Date().toISOString();

let db = null, ops = null, WE = null, logAction = () => {}, recomputeFn = null;

function bind(deps) { ({ db, ops, logAction } = deps); recomputeFn = deps.recompute || null; WE = require('./work-engine'); ensureSchema(); }

function ensureSchema() {
  db.exec(`CREATE TABLE IF NOT EXISTS lead_conversions(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', customer_id INTEGER, estimate_id INTEGER, contract_id INTEGER, project_id INTEGER,
    ops_owner TEXT, failure_reason TEXT, notes TEXT, started_by TEXT, started_at TEXT, updated_at TEXT, completed_at TEXT, confirmed_by TEXT);
  CREATE INDEX IF NOT EXISTS lead_conversions_lead ON lead_conversions(lead_id);
  CREATE TABLE IF NOT EXISTS lead_conversion_steps(conversion_id INTEGER NOT NULL, step TEXT NOT NULL, status TEXT NOT NULL,
    detail TEXT, at TEXT, PRIMARY KEY(conversion_id, step));
  CREATE TABLE IF NOT EXISTS lead_conversion_events(id INTEGER PRIMARY KEY AUTOINCREMENT, conversion_id INTEGER NOT NULL,
    kind TEXT NOT NULL, detail TEXT, by_user TEXT, at TEXT);`);
  // Columns added after the first release: add them to an existing table.
  for (const [col, def] of [['notes', 'TEXT'], ['confirmed_by', 'TEXT']]) {
    try { db.exec(`ALTER TABLE lead_conversions ADD COLUMN ${col} ${def}`); } catch { /* already present */ }
  }
  // The customer a website inquiry created for this lead (set at intake only when no customer matched).
  try { db.exec('ALTER TABLE leads ADD COLUMN intake_customer_id INTEGER'); } catch { /* already present */ }
}

const openFor = leadId => db.prepare("SELECT * FROM lead_conversions WHERE lead_id=? AND status<>'done' ORDER BY id DESC LIMIT 1").get(Number(leadId));
const latestFor = leadId => db.prepare('SELECT * FROM lead_conversions WHERE lead_id=? ORDER BY id DESC LIMIT 1').get(Number(leadId));
const stepDone = (convId, step) => !!db.prepare("SELECT 1 FROM lead_conversion_steps WHERE conversion_id=? AND step=? AND status='done'").get(convId, step);
function setStep(convId, step, status, detail) {
  db.prepare(`INSERT INTO lead_conversion_steps(conversion_id,step,status,detail,at) VALUES(?,?,?,?,?)
    ON CONFLICT(conversion_id,step) DO UPDATE SET status=excluded.status, detail=excluded.detail, at=excluded.at`).run(convId, step, status, detail || null, now());
}
function event(convId, kind, detail, who) {
  db.prepare('INSERT INTO lead_conversion_events(conversion_id,kind,detail,by_user,at) VALUES(?,?,?,?,?)').run(convId, kind, detail || null, who || null, now());
}

// One exception item per lead that needs management (the engine returns the existing item when one is already open).
function exception(conv, title, who) {
  const lead = db.prepare('SELECT contact_name, company FROM leads WHERE id=?').get(conv.lead_id) || {};
  // Work items are visible to every follow role, so customer names and IDs are kept out of them.
  WE.create(db, { kind: 'other', ref_type: 'lead', ref_id: conv.lead_id, title: 'Won lead not converted: ' + (lead.company || lead.contact_name || ('lead #' + conv.lead_id)), detail: safeText(title), priority: 'high', by: who });
}

// A step that needs an Owner or Manager decision. The conversion stays open and the lead stays on the review list.
function review(conv, step, reason, who) {
  setStep(conv.id, step, 'review', reason);
  db.prepare("UPDATE lead_conversions SET status='open', failure_reason=?, updated_at=? WHERE id=?").run(reason, now(), conv.id);
  exception(conv, reason, who);
}

function fail(conv, step, reason, who) {
  setStep(conv.id, step, 'failed', reason);
  db.prepare("UPDATE lead_conversions SET status='failed', failure_reason=?, updated_at=? WHERE id=?").run(reason, now(), conv.id);
  exception(conv, reason, who);
}
function wait(conv, step, reason) {
  setStep(conv.id, step, 'waiting', reason);
  db.prepare("UPDATE lead_conversions SET status='open', failure_reason=?, updated_at=? WHERE id=?").run(reason, now(), conv.id);
}

const validCustomer = id => (id ? db.prepare('SELECT id FROM customers WHERE id=?').get(Number(id)) : null);

// Automatic matching, in this order (all decided here, never silently):
//   a unique customer with the same email AND company   -> linked ('matched')
//   several such customers                               -> review
//   email-only or company-only (or same phone) matches  -> review, nothing linked
//   no match, but the website inquiry created a customer  -> that customer is linked ('inquiry')
//   no match at all                                      -> a new customer is created and linked ('created')
function resolveCustomer(lead) {
  const m = ops.customerMatches(lead);
  const intakeId = validCustomer(lead.intake_customer_id) ? Number(lead.intake_customer_id) : null;
  if (m.both.length === 1) return { cid: m.both[0].id, decision: 'matched', reason: 'Same email and company as one customer.' };
  if (m.both.length > 1) return { review: 'Several customers match this email and company (' + m.both.map(c => '#' + c.id).join(', ') + '). An Owner or Manager must choose one, or create a new customer.' };
  const others = m.partial.filter(c => c.id !== intakeId);
  if (others.length) return { review: 'Possible matches need Owner or Manager review, and nothing was linked: ' + others.map(c => '#' + c.id + ' ' + (c.company || c.name || c.email || '')).join('; ') + '. Choose one, or create a new customer.' };
  if (intakeId) return { cid: intakeId, decision: 'inquiry', reason: 'Customer created from this website inquiry.' };
  if (!(lead.email || lead.company || lead.phone)) return { cid: null };
  const cid = ops.insertCustomer({ name: lead.contact_name, company: lead.company, email: lead.email, phone: lead.phone, address: lead.address }, 'won lead #' + lead.id);
  // Customer-creation policy: an existing record for this contact is offered for review, never refused as a duplicate.
  if (!cid) { const h = keyHolder(lead); return { review: h ? 'Customer #' + h + ' already holds this contact. An Owner or Manager must link it, or choose another customer.' : 'An Owner or Manager must choose the customer.' }; }
  return { cid, decision: 'created', reason: 'No matching customer; a new one was created.' };
}

// The customer record that already holds this lead's email key (or its company key when there is no email), if any.
function keyHolder(lead) {
  const email = String(lead.email || '').trim().toLowerCase();
  const company = String(lead.company || '').trim().toLowerCase();
  const key = email ? 'e:' + email : company ? 'c:' + company : null;
  const row = key && db.prepare('SELECT id FROM customers WHERE match_key=?').get(key);
  return row ? row.id : null;
}

// Records the link with the previous and new customer IDs, who made it, and when. The lead and the open or latest conversion both change.
function linkCustomer(lead, cid, decision, who, reason, conv) {
  const prev = lead.customer_id || null;
  db.prepare('UPDATE leads SET customer_id=?, updated_at=? WHERE id=?').run(cid, now(), lead.id);
  const detail = JSON.stringify({ previous_customer_id: prev, new_customer_id: cid, decision, reason: reason || null });
  const target = conv || latestFor(lead.id);
  if (target) { db.prepare('UPDATE lead_conversions SET customer_id=?, updated_at=? WHERE id=?').run(cid, now(), target.id); event(target.id, 'customer_link', detail, who); }
  try { require('./leadlog').record(db, lead.id, 'customer_link', 'Customer link ' + (prev ? '#' + prev + ' to ' : 'set to ') + '#' + cid + ' (' + decision + ')', who, detail); } catch (e) { console.error('lead timeline for customer link:', e.message); }
}

// Owner or Manager: links an existing customer or creates one, with the decision recorded. Refuses an unknown customer.
function setCustomer(leadId, body, who) {
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(leadId));
  if (!lead) throw new Error('Lead not found.');
  const reason = String(body.reason || '').trim().slice(0, 500);
  let cid, decision;
  if (body.create_new) {
    const intakeId = validCustomer(lead.intake_customer_id) ? Number(lead.intake_customer_id) : null;
    // C3: only this inquiry's own intake customer may be reused. Any other record that shares the contact's email or company is never selected here.
    if (intakeId) { cid = intakeId; decision = 'inquiry'; }
    else {
      cid = ops.insertCustomer({ name: lead.contact_name, company: lead.company, email: lead.email, phone: lead.phone, address: lead.address }, 'lead #' + lead.id + ' (chosen by ' + who + ')');
      if (!cid) throw new Error('A customer already holds this email or company. Choose that customer explicitly, so the link is recorded with your name.');
      decision = 'manual_created';
    }
  } else {
    cid = Number(body.customer_id);
    if (!validCustomer(cid)) throw new Error('That customer was not found.');
    decision = 'manual_linked';
  }
  if (lead.customer_id === cid) return;
  const conv = openFor(lead.id);
  linkCustomer(lead, cid, decision, who, reason, conv || latestFor(lead.id));
  if (conv) { setStep(conv.id, 'verify_customer', 'done', 'Customer #' + cid + ' (' + decision + ')'); run(conv.id, who); }
}

// The customers a lead could match, for the Owner or Manager review.
function matchesFor(leadId) {
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(leadId));
  if (!lead) throw new Error('Lead not found.');
  const m = ops.customerMatches(lead);
  const pick = c => ({ id: c.id, name: c.name, company: c.company, email: c.email, phone: c.phone, source: c.source });
  // The customer-link history: every link or change recorded on this lead, with previous and new IDs, who and when.
  const history = db.prepare("SELECT actor, detail, created_at FROM lead_activity WHERE lead_id=? AND kind='customer_link' ORDER BY id").all(lead.id)
    .map(h => ({ ...JSON.parse(h.detail || '{}'), actor: h.actor, at: h.created_at }));
  return {
    lead: { id: lead.id, contact_name: lead.contact_name, company: lead.company, email: lead.email, phone: lead.phone, address: lead.address },
    both: m.both.map(pick), partial: m.partial.map(pick),
    linked_customer_id: lead.customer_id || null, inquiry_customer_id: validCustomer(lead.intake_customer_id) ? lead.intake_customer_id : null,
    history
  };
}

// Verifies each required step against the records, in order. Sets the conversion to 'ready' only when all four pass.
function runSteps(convId, who) {
  db.prepare("UPDATE lead_conversions SET status='open', failure_reason=NULL, updated_at=? WHERE id=?").run(now(), convId);
  let conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(conv.lead_id);
  if (!lead) return fail(conv, 'verify_customer', 'The lead is no longer on file.', who);

  if (!stepDone(conv.id, 'verify_customer')) {
    // 1. A valid existing customer link is kept as it is.
    if (validCustomer(lead.customer_id)) {
      setStep(conv.id, 'verify_customer', 'done', 'Customer #' + lead.customer_id + ' (existing link kept)');
    } else {
      const pick = resolveCustomer(lead);
      if (pick.review) return review(conv, 'verify_customer', pick.review, who);
      if (!pick.cid) return fail(conv, 'verify_customer', 'Add a name, company, email or phone to the lead before it can be converted.', who);
      linkCustomer(lead, pick.cid, pick.decision, who, pick.reason, conv);
      setStep(conv.id, 'verify_customer', 'done', 'Customer #' + pick.cid + ' (' + pick.decision + ')');
    }
  }
  conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);

  if (!stepDone(conv.id, 'link_awarded_work')) {
    const est = db.prepare("SELECT id FROM estimates WHERE lead_id=? AND status='Approved' ORDER BY id DESC LIMIT 1").get(lead.id);
    if (!est) return fail(conv, 'link_awarded_work', 'No approved proposal is linked to this lead.', who);
    db.prepare('UPDATE lead_conversions SET estimate_id=? WHERE id=?').run(est.id, conv.id);
    setStep(conv.id, 'link_awarded_work', 'done', 'Proposal #' + est.id);
  }
  conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);

  if (!stepDone(conv.id, 'contract_project')) {
    const k = db.prepare("SELECT c.id, c.signature_status, (SELECT id FROM projects WHERE contract_id=c.id ORDER BY id LIMIT 1) AS pid FROM contracts c WHERE c.estimate_id=? AND c.status<>'Closed' ORDER BY c.id DESC LIMIT 1").get(conv.estimate_id);
    if (!k) return fail(conv, 'contract_project', 'No contract has been made for the approved proposal.', who);
    if (!SIGNED.includes(k.signature_status)) return wait(conv, 'contract_project', 'Waiting for the customer to sign the contract.');
    if (!k.pid) return fail(conv, 'contract_project', 'The signed contract has no project.', who);
    db.prepare('UPDATE lead_conversions SET contract_id=?, project_id=? WHERE id=?').run(k.id, k.pid, conv.id);
    setStep(conv.id, 'contract_project', 'done', 'Contract #' + k.id + ', project #' + k.pid);
  }
  conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);

  if (!conv.ops_owner) { setStep(conv.id, 'ops_owner', 'waiting', 'Name the operations owner.'); db.prepare("UPDATE lead_conversions SET status='open', failure_reason=?, updated_at=? WHERE id=?").run('Name the operations owner.', now(), conv.id); return; }
  setStep(conv.id, 'ops_owner', 'done', conv.ops_owner);

  // Every required step passed against the records. The handoff still needs an explicit confirm.
  db.prepare("UPDATE lead_conversions SET status='ready', failure_reason=NULL, updated_at=? WHERE id=?").run(now(), conv.id);
}

// Runs the steps, then refreshes the lead's stage so an open conversion keeps the lead in the open list.
function run(convId, who) {
  try { return runSteps(convId, who); }
  finally {
    // recompute() is also used by boot-time migrations, so it must not read this table. The open-conversion rule is applied here instead.
    const row = db.prepare('SELECT lead_id FROM lead_conversions WHERE id=?').get(convId);
    if (row && recomputeFn) recomputeFn(row.lead_id);
    if (row) db.prepare("UPDATE leads SET stage='worked' WHERE id=? AND status NOT IN ('Lost','Archived') AND stage IN ('done','converted') AND EXISTS (SELECT 1 FROM lead_conversions c WHERE c.lead_id=? AND c.status<>'done')").run(row.lead_id, row.lead_id);
  }
}

// Marks a lead Won and starts (or resumes) its conversion. Idempotent: one open conversion per lead.
function startFor(leadId, who) {
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(leadId));
  if (!lead) throw new Error('Lead not found.');
  if (['Lost', 'Archived'].includes(lead.status)) throw new Error('This lead is ' + lead.status.toLowerCase() + '. It cannot be won.');
  const finished = latestFor(lead.id);
  if (finished && finished.status === 'done') return finished;
  db.prepare("UPDATE leads SET status='Won', updated_at=? WHERE id=?").run(now(), lead.id);
  let conv = openFor(lead.id);
  if (!conv) {
    const id = db.prepare("INSERT INTO lead_conversions(lead_id,status,started_by,started_at,updated_at) VALUES(?,'open',?,?,?)").run(lead.id, who, now(), now()).lastInsertRowid;
    event(id, 'started', 'Marked Won; conversion started', who);
    conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(id);
  }
  run(conv.id, who);
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv.id);
}

function stateFor(leadId) {
  const conv = latestFor(leadId);
  if (!conv) return null;
  const steps = db.prepare('SELECT step, status, detail, at FROM lead_conversion_steps WHERE conversion_id=? ORDER BY rowid').all(conv.id);
  const events = db.prepare('SELECT kind, detail, by_user, at FROM lead_conversion_events WHERE conversion_id=? ORDER BY id DESC LIMIT 50').all(conv.id);
  const complete = REQUIRED.every(s => steps.some(x => x.step === s && x.status === 'done'));
  return { ...conv, steps, events, required: REQUIRED, can_confirm: conv.status === 'ready' && complete };
}

// Names or changes the operations owner. Every change is kept in the history with who made it.
function setOwner(leadId, owner, who) {
  const conv = openFor(leadId);
  if (!conv) throw new Error('This lead has no open conversion.');
  const name = String(owner).slice(0, 120);
  if (conv.ops_owner !== name) event(conv.id, 'owner', (conv.ops_owner ? 'Owner changed from ' + conv.ops_owner + ' to ' : 'Owner set to ') + name, who);
  db.prepare('UPDATE lead_conversions SET ops_owner=?, updated_at=? WHERE id=?').run(name, now(), conv.id);
  run(conv.id, who);
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv.id);
}

function setNotes(leadId, notes, who) {
  const conv = openFor(leadId);
  if (!conv) throw new Error('This lead has no open conversion.');
  const text = String(notes || '').slice(0, 4000);
  db.prepare('UPDATE lead_conversions SET notes=?, updated_at=? WHERE id=?').run(text, now(), conv.id);
  event(conv.id, 'notes', 'Handoff notes saved', who);
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv.id);
}

function retry(leadId, who) {
  const conv = openFor(leadId);
  if (!conv) throw new Error('This lead has no open conversion.');
  event(conv.id, 'retry', 'Retry requested', who);
  run(conv.id, who);
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv.id);
}

// Confirms the handoff. The steps are verified again first; the sales responsibility closes only if all of them pass.
function confirmFor(leadId, who) {
  const conv0 = openFor(leadId);
  if (!conv0) {
    const done = latestFor(leadId);
    if (done && done.status === 'done') return done;
    throw new Error('This lead has no open conversion.');
  }
  run(conv0.id, who);
  const conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv0.id);
  if (conv.status !== 'ready') {
    const missing = REQUIRED.filter(s => !stepDone(conv.id, s));
    throw new Error('The handoff is not ready. Still needed: ' + (conv.failure_reason || missing.join(', ')) + '.');
  }
  db.prepare("UPDATE lead_conversions SET status='done', failure_reason=NULL, completed_at=?, confirmed_by=?, updated_at=? WHERE id=?").run(now(), who, now(), conv.id);
  setStep(conv.id, 'confirm', 'done', 'Handoff confirmed by ' + who);
  event(conv.id, 'confirmed', 'Handoff confirmed; sales responsibility closed', who);
  db.prepare("UPDATE leads SET stage='converted', updated_at=? WHERE id=?").run(now(), conv.lead_id);
  try { if (WE.activeLeadItem(db, conv.lead_id)) WE.leadComplete(db, conv.lead_id, 'Converted. Operations owner: ' + conv.ops_owner, who); } catch { /* no open next step */ }
  const exc = db.prepare("SELECT id FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=? AND status IN ('open','in_progress','waiting') ORDER BY id DESC LIMIT 1").get(conv.lead_id);
  if (exc) { try { WE.act(db, exc.id, 'complete', { note: 'Converted' }, who); } catch { /* already closed */ } }
  try { require('./leadlog').record(db, conv.lead_id, 'converted', 'Converted to customer #' + conv.customer_id + '; operations owner ' + conv.ops_owner, who); }
  catch (e) { console.error('lead timeline for conversion:', e.message); } // the handoff is confirmed even if the timeline write fails
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(conv.id);
}

// Routes. Permission: the same roles that can change follow-ups (canWork).
function mount(app, { auth, logAction: log, canWork, canLink }) {
  const who = req => (req.user && req.user.email) || 'admin';
  // Error text can carry the failure reason, which names candidate customers. Only Owner and Manager see it unchanged.
  const wrap = fn => (req, res) => { if (!canWork(req)) return res.status(403).json({ error: 'Your role cannot change conversions.' }); try { res.json(fn(req)); } catch (e) { res.status(400).json({ error: canLink(req) ? e.message : (safeText(e.message) || 'The change could not be saved.') }); } };
  const view = (id, req) => ({ conversion: redactFor(stateFor(id), canLink(req)) });
  app.get('/api/admin/leads/:id/conversion', auth, (req, res) => res.json(view(req.params.id, req)));
  app.post('/api/admin/leads/:id/won', auth, wrap(req => { startFor(req.params.id, who(req)); log(req, 'marked lead won', 'lead', Number(req.params.id), ''); return view(req.params.id, req); }));
  app.post('/api/admin/leads/:id/conversion/owner', auth, wrap(req => { const name = String((req.body || {}).owner || '').trim(); if (!name) throw new Error('Name the operations owner.'); setOwner(req.params.id, name, who(req)); log(req, 'set conversion owner', 'lead', Number(req.params.id), name); return view(req.params.id, req); }));
  app.post('/api/admin/leads/:id/conversion/notes', auth, wrap(req => { setNotes(req.params.id, (req.body || {}).notes, who(req)); return view(req.params.id, req); }));
  app.post('/api/admin/leads/:id/conversion/retry', auth, wrap(req => { retry(req.params.id, who(req)); log(req, 'retried conversion', 'lead', Number(req.params.id), ''); return view(req.params.id, req); }));
  app.post('/api/admin/leads/:id/conversion/confirm', auth, wrap(req => { confirmFor(req.params.id, who(req)); log(req, 'confirmed lead conversion', 'lead', Number(req.params.id), ''); return view(req.params.id, req); }));
  // Owner and Manager only: the customer decision is recorded (previous and new customer IDs, who, when).
  const linkOnly = (req, res, fn) => { if (!canLink(req)) return res.status(403).json({ error: 'Only the Owner or Manager can choose the customer for a lead.' }); try { res.json(fn()); } catch (e) { res.status(400).json({ error: e.message }); } };
  app.get('/api/admin/leads/:id/customer-matches', auth, (req, res) => linkOnly(req, res, () => { if (!canLink(req)) throw new Error('forbidden'); return matchesFor(req.params.id); }));
  app.post('/api/admin/leads/:id/customer', auth, (req, res) => linkOnly(req, res, () => { setCustomer(req.params.id, req.body || {}, who(req)); log(req, 'set lead customer', 'lead', Number(req.params.id), JSON.stringify({ customer_id: (req.body || {}).customer_id || null, create_new: !!(req.body || {}).create_new })); return view(req.params.id, req); }));
}

module.exports = { bind, mount, startFor, stateFor, redactFor, leadFor, setOwner, setNotes, retry, confirmFor, openFor, setCustomer, matchesFor, resolveCustomer, SIGNED, REQUIRED };

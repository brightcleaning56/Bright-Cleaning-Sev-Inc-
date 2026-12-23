// Won-to-conversion. Marking a lead Won starts a controlled handoff: the lead is Won, but the sales responsibility stays open
// until every step has succeeded. Steps run in order and each one is recorded:
//   verify_customer     the customer record exists and the lead is linked to it
//   link_awarded_work   the approved proposal for this lead is linked to the customer
//   contract_project    a signed contract exists for that proposal, and it has a project
//   ops_owner           an operations owner is named
//   confirm             all steps are done: the sales responsibility closes and the handoff is recorded
// A missing customer or proposal FAILS the conversion and raises one exception item for management. An unsigned contract
// or a missing owner WAITS (the conversion stays open, no exception). Retry runs only the steps that are not done, so it never
// creates a second customer, contract or project. The lead keeps its Won status and stays in Needs Attention until confirmed.
const SIGNED = ['Signed', 'Executed', 'Fully signed', 'Customer signed'];
const now = () => new Date().toISOString();

let db = null, ops = null, WE = null, logAction = () => {};

let recomputeFn = null;
function bind(deps) { ({ db, ops, logAction } = deps); recomputeFn = deps.recompute || null; WE = require('./work-engine'); ensureSchema(); }

function ensureSchema() {
  db.exec(`CREATE TABLE IF NOT EXISTS lead_conversions(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', customer_id INTEGER, estimate_id INTEGER, contract_id INTEGER, project_id INTEGER,
    ops_owner TEXT, failure_reason TEXT, started_by TEXT, started_at TEXT, updated_at TEXT, completed_at TEXT);
  CREATE INDEX IF NOT EXISTS lead_conversions_lead ON lead_conversions(lead_id);
  CREATE TABLE IF NOT EXISTS lead_conversion_steps(conversion_id INTEGER NOT NULL, step TEXT NOT NULL, status TEXT NOT NULL,
    detail TEXT, at TEXT, PRIMARY KEY(conversion_id, step));`);
}

const openFor = leadId => db.prepare("SELECT * FROM lead_conversions WHERE lead_id=? AND status<>'done' ORDER BY id DESC LIMIT 1").get(Number(leadId));
const latestFor = leadId => db.prepare('SELECT * FROM lead_conversions WHERE lead_id=? ORDER BY id DESC LIMIT 1').get(Number(leadId));
const stepDone = (convId, step) => !!db.prepare("SELECT 1 FROM lead_conversion_steps WHERE conversion_id=? AND step=? AND status='done'").get(convId, step);
function setStep(convId, step, status, detail) {
  db.prepare(`INSERT INTO lead_conversion_steps(conversion_id,step,status,detail,at) VALUES(?,?,?,?,?)
    ON CONFLICT(conversion_id,step) DO UPDATE SET status=excluded.status, detail=excluded.detail, at=excluded.at`).run(convId, step, status, detail || null, now());
}

// One exception item per conversion that needs management (the engine returns the existing item when one is already open).
function exception(conv, title, detail, who) {
  const lead = db.prepare('SELECT contact_name, company FROM leads WHERE id=?').get(conv.lead_id) || {};
  WE.create(db, { kind: 'other', ref_type: 'lead', ref_id: conv.lead_id, title: 'Won lead not converted: ' + (lead.company || lead.contact_name || ('lead #' + conv.lead_id)), detail: title + (detail ? ' ' + detail : ''), priority: 'high', by: who });
}

function fail(conv, step, reason, who) {
  setStep(conv.id, step, 'failed', reason);
  db.prepare("UPDATE lead_conversions SET status='failed', failure_reason=?, updated_at=? WHERE id=?").run(reason, now(), conv.id);
  exception(conv, reason, '', who);
}
function wait(conv, step, reason) {
  setStep(conv.id, step, 'waiting', reason);
  db.prepare("UPDATE lead_conversions SET status='open', failure_reason=?, updated_at=? WHERE id=?").run(reason, now(), conv.id);
}

// Runs every step that is not done yet, in order. Returns the conversion row after the run.
function runSteps(convId, who) {
  let conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);
  db.prepare("UPDATE lead_conversions SET status='open', failure_reason=NULL, updated_at=? WHERE id=?").run(now(), convId);
  conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(conv.lead_id);
  if (!lead) return fail(conv, 'verify_customer', 'The lead is no longer on file.', who);

  if (!stepDone(conv.id, 'verify_customer')) {
    let cid = lead.customer_id;
    if (!cid) cid = ops.upsertCustomer({ name: lead.contact_name, company: lead.company, email: lead.email, phone: lead.phone, address: lead.address }, 'won lead #' + lead.id);
    if (!cid) return fail(conv, 'verify_customer', 'Add a name, company, email or phone to the lead before it can be converted.', who);
    db.prepare('UPDATE leads SET customer_id=? WHERE id=?').run(cid, lead.id);
    db.prepare('UPDATE lead_conversions SET customer_id=? WHERE id=?').run(cid, conv.id);
    setStep(conv.id, 'verify_customer', 'done', 'Customer #' + cid);
  }
  conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);

  if (!stepDone(conv.id, 'link_awarded_work')) {
    const est = db.prepare("SELECT id FROM estimates WHERE lead_id=? AND status='Approved' ORDER BY id DESC LIMIT 1").get(lead.id);
    if (!est) return fail(conv, 'link_awarded_work', 'No approved proposal is linked to this lead.', who);
    db.prepare('UPDATE estimates SET customer_id=COALESCE(customer_id,?) WHERE id=?').run(conv.customer_id, est.id);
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

  if (!stepDone(conv.id, 'ops_owner')) {
    if (!conv.ops_owner) return wait(conv, 'ops_owner', 'Name the operations owner.');
    setStep(conv.id, 'ops_owner', 'done', conv.ops_owner);
  }

  // Confirm: every step is done. Only now does the sales responsibility close.
  db.prepare("UPDATE lead_conversions SET status='done', failure_reason=NULL, completed_at=?, updated_at=? WHERE id=?").run(now(), now(), conv.id);
  setStep(conv.id, 'confirm', 'done', 'Handoff recorded');
  db.prepare("UPDATE leads SET stage='converted', updated_at=? WHERE id=?").run(now(), lead.id);
  try { if (WE.activeLeadItem(db, lead.id)) WE.leadComplete(db, lead.id, 'Converted. Operations owner: ' + conv.ops_owner, who); } catch { /* no open next step */ }
  // Close the management exception raised for this lead, if any.
  const exc = db.prepare("SELECT id FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=? AND status IN ('open','in_progress','waiting') ORDER BY id DESC LIMIT 1").get(lead.id);
  if (exc) { try { WE.act(db, exc.id, 'complete', { note: 'Converted' }, who); } catch { /* already closed */ } }
  try { require('./leadlog').record(db, lead.id, 'converted', 'Converted to customer #' + conv.customer_id + '; operations owner ' + conv.ops_owner, who); }
  catch (e) { console.error('lead timeline for conversion:', e.message); } // the handoff is confirmed even if the timeline write fails
  return db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(convId);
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
  // A lead whose handoff is already confirmed is not converted again.
  const finished = latestFor(lead.id);
  if (finished && finished.status === 'done') return finished;
  db.prepare("UPDATE leads SET status='Won', updated_at=? WHERE id=?").run(now(), lead.id);
  let conv = openFor(lead.id);
  if (!conv) {
    const id = db.prepare("INSERT INTO lead_conversions(lead_id,status,started_by,started_at,updated_at) VALUES(?,'open',?,?,?)").run(lead.id, who, now(), now()).lastInsertRowid;
    conv = db.prepare('SELECT * FROM lead_conversions WHERE id=?').get(id);
  }
  return run(conv.id, who);
}

function stateFor(leadId) {
  const conv = latestFor(leadId);
  if (!conv) return null;
  const steps = db.prepare('SELECT step, status, detail, at FROM lead_conversion_steps WHERE conversion_id=? ORDER BY rowid').all(conv.id);
  return { ...conv, steps };
}

function setOwner(leadId, owner, who) {
  const conv = openFor(leadId);
  if (!conv) throw new Error('This lead has no open conversion.');
  db.prepare('UPDATE lead_conversions SET ops_owner=?, updated_at=? WHERE id=?').run(String(owner).slice(0, 120), now(), conv.id);
  return run(conv.id, who);
}

function retry(leadId, who) {
  const conv = openFor(leadId);
  if (!conv) throw new Error('This lead has no open conversion.');
  return run(conv.id, who);
}

// Routes: Won, state, owner and retry. Permission: the same roles that can change follow-ups.
function mount(app, { auth, logAction: log, canWork }) {
  const who = req => (req.user && req.user.email) || 'admin';
  const wrap = fn => (req, res) => { if (!canWork(req)) return res.status(403).json({ error: 'Your role cannot change conversions.' }); try { res.json(fn(req)); } catch (e) { res.status(400).json({ error: e.message }); } };
  app.get('/api/admin/leads/:id/conversion', auth, (req, res) => res.json({ conversion: stateFor(req.params.id) }));
  app.post('/api/admin/leads/:id/won', auth, wrap(req => { const r = startFor(req.params.id, who(req)); log(req, 'marked lead won', 'lead', Number(req.params.id), r.status); return { conversion: stateFor(req.params.id) }; }));
  app.post('/api/admin/leads/:id/conversion/owner', auth, wrap(req => { const name = String((req.body || {}).owner || '').trim(); if (!name) throw new Error('Name the operations owner.'); setOwner(req.params.id, name, who(req)); log(req, 'set conversion owner', 'lead', Number(req.params.id), name); return { conversion: stateFor(req.params.id) }; }));
  app.post('/api/admin/leads/:id/conversion/retry', auth, wrap(req => { retry(req.params.id, who(req)); log(req, 'retried conversion', 'lead', Number(req.params.id), ''); return { conversion: stateFor(req.params.id) }; }));
}

module.exports = { bind, mount, startFor, stateFor, setOwner, retry, openFor, SIGNED };

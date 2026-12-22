const { schedInterval } = require('./sched-guard');
const { COMPANY_NAME } = require('./company');
// Lead classification: what kind of work the lead is (segment), what they are asking for (intent),
// whose address it is (a person, a company inbox, or a job inbox), and what the system may do about it.
// Rule-based on purpose: it works without the AI service, and every answer can be explained from the words in the lead.
// Nothing here sends email. It returns a draft and a permitted action; staff or an explicit setting decide what goes out.

const JOB_INBOX = /^(careers?|jobs?|job-?apply|hr|human-?resources|hiring|recruit\w*|employment|apply|applications?)$/i;
const ROLE_INBOX = /^(info|hello|contact|admin|office|billing|accounts?|accounting|sales|support|webmaster|no-?reply|donotreply|marketing|estimating|bids?|bidding|general|mail|team|service|services|reception|inquiries|inquiry)$/i;
const SEGMENTS = ['post_construction', 'multifamily', 'property_management', 'real_estate', 'single_family', 'residential', 'construction', 'commercial', 'unknown'];
const SEGMENT_LABEL = {
  post_construction: 'Post-construction cleaning', multifamily: 'Multifamily', property_management: 'Property management', real_estate: 'Real estate (agent, brokerage, investor)', single_family: 'Single-family',
  residential: 'Residential', construction: 'Construction (new build, general contractor)', commercial: 'Commercial', unknown: 'Not clear yet'
};
const INTENT_LABEL = { bidder_list: 'Asks to be added to a bidder / vendor list', bid_request: 'Asks for a bid, quote or walkthrough', inquiry: 'General inquiry or introduction', job_application: 'Job application (not a sales lead)' };
const COMPANY = { name: 'Bright Cleaning Sev Inc.', phone: '+1 (515) 303-3024', email: 'info@brightclean.net', city: 'Des Moines, Iowa' };

const SEGMENT_RULES = [
  ['post_construction', /post[\s-]?construction|construction clean|final clean|rough[\s-]?in clean|rough clean|punch[\s-]?list|touch[\s-]?up clean|make[\s-]?ready|turnover clean|builder clean/i],
  // Property management and real estate come before multifamily and commercial, so "office" or "units" in a realtor's or manager's text does not decide it.
  ['property_management', /property manag|property mgmt|management company|leasing office|manages? (the |their |our )?(buildings?|properties|units)/i],
  ['real_estate', /real estate|realtor|realty|brokerage|\bbroker\b|listing agent|home inspect|mortgage|home seller|home buyer|investor/i],
  ['multifamily', /multi[\s-]?family|apartment|unit turn|\bunits?\b|condo|senior living|affordable housing|\bhoa\b/i],
  ['single_family', /single[\s-]?family|\bhouse\b|homeowner|home owner|townhome|single[\s-]?home/i],
  ['residential', /residential|\bhome clean|house clean|maid/i],
  ['construction', /general contractor|\bGC\b|construction|builder|contractor|subcontract|developer|development/i],
  ['commercial', /commercial|office|janitorial|retail|medical|clinic|school|warehouse|facility|restaurant|church|bank/i]
];
const INTENT_RULES = [
  ['bidder_list', /bidder list|bid list|vendor (list|registration|application|form)|pre-?qualif|subcontractor (list|registration|application)|add (us|me|my company|our company|our firm) to|become (a |an )?(approved |preferred |qualified )?(vendor|subcontractor)|approved vendor|preferred vendor|qualified vendor/i],
  ['bid_request', /\bbids?\b|\bquotes?\b|\bestimates?\b|proposal|\brfp\b|\brfq\b|pricing|\bprice\b|walk-?through|site visit/i]
];

function text(l) {
  return [l.company, l.project_name, l.project_type, l.service, l.details, l.intake, l.contact_name].filter(Boolean).join(' \n ');
}

// The AI triage reads the lead's form, notes, emails and call summaries and records an industry. When it has one, that wins.
// Otherwise the words in the lead's own fields decide, as before.
function aiIndustry(l) {
  try {
    const a = JSON.parse(l.ai || 'null');
    if (a && !a.error && SEGMENTS.includes(a.industry) && a.industry !== 'unknown') return a.industry;
  } catch { /* no usable AI reading */ }
  return null;
}

function segmentOf(l) {
  const fromAi = aiIndustry(l);
  if (fromAi) return fromAi;
  const t = text(l);
  for (const [seg, re] of SEGMENT_RULES) if (re.test(t)) return seg;
  return 'unknown';
}

function intentOf(l) {
  if (l.kind === 'career') return 'job_application';
  const t = text(l);
  for (const [intent, re] of INTENT_RULES) if (re.test(t)) return intent;
  return 'inquiry';
}

function localPart(address) { return String(address || '').trim().toLowerCase().split('@')[0] || ''; }

function recipientOf(address) {
  const a = String(address || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)) return { address: a, type: 'missing' };
  const lp = localPart(a);
  if (JOB_INBOX.test(lp)) return { address: a, type: 'job_inbox' };
  if (ROLE_INBOX.test(lp)) return { address: a, type: 'company_inbox' };
  return { address: a, type: 'person' };
}

// Who may receive a sales email, and whether it can go automatically.
function permittedAction(l, seg, intent, recipient) {
  if (intent === 'job_application') return { action: 'none', why: 'Job applicants are not sales leads. Route to hiring, never a sales email.' };
  if (recipient.type === 'missing') return { action: 'needs_contact', why: 'No usable email address. Find the estimating or project contact first.' };
  if (recipient.type === 'job_inbox') return { action: 'needs_contact', why: 'This is a job inbox (careers, HR). Do not send sales email there. Find the estimating or preconstruction contact.' };
  const staffAdded = ['manual', 'import', 'outbound'].includes(l.origin) || !l.origin;
  if (recipient.type === 'company_inbox') return { action: 'draft_for_review', why: 'This is a shared company inbox. Confirm the right person before anything is sent.' };
  if (staffAdded) return { action: 'draft_for_review', why: 'Staff added this contact. Review the draft before it is sent; nothing is sent automatically.' };
  return { action: 'reply_allowed', why: 'The lead asked us directly. A reply can go out after staff review.' };
}

function firstName(l) { return String(l.contact_name || '').trim().split(/\s+/)[0] || ''; }

// Outreach runs in two stages, and this only drafts the note. Nothing here sends email.
//  - First note ("intro"): who we are, what we clean, how we work, how we can help with their project, and what we need to know.
//  - Follow-up ("follow_up"): sent after a first note went out to this address. Asks to be added to their bidder list for future
//    projects and construction cleaning on single-family homes, commercial buildings and multifamily properties.
const CO_PROFILE = 'We are a cleaning company in Des Moines, Iowa. We clean single-family homes, apartment and multifamily properties, and commercial buildings, and we handle construction cleanup: rough, final and touch-up cleaning after a build or renovation.';
const PRICING_LINE = 'We do not send prices by email. One of our people will walk the job with you and send a written proposal with one price.';
const HOW_WE_WORK = 'We start with a walkthrough, then send one written proposal with one price, so there are no surprises. Once you approve, we schedule the work, and our crew checks it against a written checklist before we call it done.';

// The reply draft. No prices. Only asks for what is missing.
function draftFor(l, seg, intent, stage = 'intro') {
  const co = l.company || 'your company';
  const hi = firstName(l) ? `Hello ${firstName(l)},` : 'Hello,';
  const intro = `This is ${COMPANY.name}. ${CO_PROFILE}`;
  const sign = `\n\nBright Cleaning Sev Inc. Team\n${COMPANY.name}\n${COMPANY.phone}\n${COMPANY.email}`;
  if (seg === 'post_construction' && intent === 'bidder_list') {
    return {
      subject: `${COMPANY_NAME}: bidder list and current projects for ${co}`,
      body: `${hi}\n\n${intro} We do post-construction cleaning for general contractors: rough-in, final clean, touch-up and punch list, and make-ready for multifamily and senior living.\n\nWe would like to be added to ${co}'s bidder list for post-construction cleaning. Could you tell us:\n1. How do you add a cleaning subcontractor to your bid list, and is there a registration form or prequalification packet?\n2. Do you have current or upcoming projects that need cleaning, and when are they due?\n3. Who should we contact for bid invitations?\n\nThank you for your time.${sign}`
    };
  }
  if (stage === 'follow_up' || intent === 'bidder_list') {
    return {
      subject: `${COMPANY_NAME}: bidder list for ${co}`,
      body: `${hi}\n\nWe reached out recently about cleaning services. ${CO_PROFILE}\n\nWe would like to be added to your bidder list for upcoming projects, and for any construction cleaning you need on single-family homes, commercial buildings or multifamily properties.\n\nCould you tell us:\n1. How do you add a cleaning vendor to your list, and is there a registration form or prequalification packet?\n2. Which upcoming projects will need cleaning, and when are they due?\n3. Who should we contact about bid invitations?\n\nThank you for your time.${sign}`
    };
  }
  if (seg === 'post_construction') {
    return {
      subject: `${COMPANY_NAME}: post-construction cleaning for ${co}`,
      body: `${hi}\n\n${intro} We do post-construction cleaning for general contractors and developers. ${HOW_WE_WORK} ${PRICING_LINE}\n\nDo you have projects that need rough, final, touch-up or make-ready cleaning? Please send the project name, address, phases needed and the target dates, and we will schedule a walkthrough and send a proposal. We can also send our insurance and licensing on request.${sign}`
    };
  }
  const area = { multifamily: 'apartment and multifamily properties, including common areas and unit turnovers', property_management: 'apartment and multifamily properties, including common areas and unit turnovers', real_estate: 'single-family homes, including move-in, move-out and recurring cleaning',single_family: 'single-family homes, including move-in, move-out and recurring cleaning', residential: 'residential cleaning', construction: 'construction cleanup', commercial: 'commercial cleaning' }[seg] || 'single-family homes, multifamily properties and commercial buildings';
  const ask = intent === 'bid_request'
    ? 'Thanks for the request. To put together a price we need: the project name and address, the scope (for example the number of units or square footage), the cleaning frequency or phases, and the bid due date. We can also set up a walkthrough.'
    : 'We would like to learn about your project and what you need cleaned. Would a short call or a walkthrough work for you?';
  return {
    subject: `${COMPANY_NAME}: cleaning services for ${co}`,
    body: `${hi}\n\n${intro} For you, that means ${area}. ${HOW_WE_WORK} ${PRICING_LINE}\n\n${ask}${sign}`
  };
}

function classify(l, stage = 'intro') {
  const seg = segmentOf(l), intent = intentOf(l), recipient = recipientOf(l.email);
  const perm = permittedAction(l, seg, intent, recipient);
  const notes = [];
  if (seg === 'unknown') notes.push('No segment words found. Ask the contact what kind of work they do.');
  if (intent === 'bidder_list') notes.push('Bidder-list request: answer the process question and ask for current projects to bid on.');
  const draft = intent === 'job_application' ? null : draftFor(l, seg, intent, stage);
  return { segment: seg, segment_label: SEGMENT_LABEL[seg], intent, intent_label: INTENT_LABEL[intent], recipient, action: perm.action, action_why: perm.why, notes, draft };
}

// A first email needs a real person to write to, and the job's address. Anything missing is listed for staff.
const CONTACT_FIELDS = [['contact_name', 'Contact name'], ['company', 'Company'], ['email', 'Email'], ['phone', 'Phone'], ['address', 'Site or mailing address']];
function contactCheck(l) {
  const missing = CONTACT_FIELDS.filter(([k]) => !String(l[k] || '').trim()).map(([, label]) => label);
  if ((l.contact_name || '').trim() && (l.contact_name || '').trim().split(/\s+/).length < 2) missing.push('Full name (first and last)');
  const rec = recipientOf(l.email);
  if (l.email && rec.type === 'job_inbox') missing.push('A person to write to (this is a job inbox)');
  else if (l.email && rec.type === 'company_inbox') missing.push('A person to write to (this is a shared company inbox)');
  return { complete: missing.length === 0, missing, recipient_type: rec.type };
}

// The first email must never mention a price. The check is a backstop; the template itself has no numbers.
function introIsSafe(draft) {
  return !!draft && !/\$\s?\d|\b\d[\d,]*(\.\d+)?\s?(\/|per)\s?(sq|sf|hour|hr|visit|month|unit)/i.test(draft.body + ' ' + draft.subject);
}

// Automatic introductions. The first email to a complete lead is always the introduction (never a follow-up),
// and a lead that has been contacted at all is never sent one again by this sweep. Owners can switch it off with the
// setting "auto_intro_email" (Settings > Automation). Limits: only leads from the last 14 days, at most 10 sends per run.
const INTRO_WINDOW_DAYS = 14, INTRO_MAX_PER_RUN = 10;
// A lead that has had an introduction is never introduced again (checked in the audit log too, so it holds even if mail logging is off).
const INTRO_MAX_FAILS = 3;
const introFailures = (db, id) => (db.prepare("SELECT COUNT(*) n FROM audit_log WHERE entity='lead' AND entity_id=? AND action='introduction email failed'").get(id) || { n: 0 }).n;
const introAlready = (db, id) => !!db.prepare("SELECT 1 FROM audit_log WHERE entity='lead' AND entity_id=? AND action='sent introduction email'").get(id);
// Which leads may get an automatic introduction. Only leads that came to us directly, and never private individuals
// named from fire or public-record reports, or contacts pulled from public listings.
// 'api' is the marketing and API feed (owner approved including it). Private-person and public-listing exclusions still apply below.
const AUTO_INTRO_ORIGINS = ['website', 'portal', 'inbound_call', 'api'];
const NO_AUTO_INTRO = /public record|house fire|garage fire|smoke damage|fire incident|source:\s*(public|listing|directory|weichert|re\/max|keller|iowa realty|exp realty|terrus|blue sky)/i;
function autoIntroAllowed(l) {
  const text = [l.details, l.project_name, l.project_type, l.service, l.contact_name, l.company].map(v => String(v || '')).join(' ');
  return AUTO_INTRO_ORIGINS.includes(l.origin) && !NO_AUTO_INTRO.test(text);
}

// A reading is only usable when it has a real reply body (not an empty or placeholder text).
const reply_body_ok = b => typeof b === 'string' && b.trim().length >= 40;

// afterSend(lead, subject) records the email on the lead (history, status, follow-up date). Optional for callers that only check.
async function sendIntro(db, mailer, l, afterSend) {
  const c = contactCheck(l);
  if (!c.complete || c.recipient_type !== 'person') return { sent: false, reason: 'contact incomplete' };
  if (!autoIntroAllowed(l)) return { sent: false, reason: 'not an eligible source' };
  if (db.prepare("SELECT COUNT(*) n FROM email_log WHERE lower(to_addr)=lower(?) AND status='sent'").get(l.email).n > 0 || introAlready(db, l.id)) return { sent: false, reason: 'already contacted' };
  // After three failed attempts the introduction stops for this lead; a person takes it from there.
  if (introFailures(db, l.id) >= INTRO_MAX_FAILS) return { sent: false, reason: 'stopped after ' + INTRO_MAX_FAILS + ' failed attempts' };
  // A reply, an open or decided proposal, or a customer record means a person is already handling it: no automatic intro.
  const holdIntro = require('./deal-state').automaticHold(db, l.id); if (holdIntro) return { sent: false, reason: holdIntro };
  // The first email answers what THIS lead wrote: the AI's reading of their message (ai.js triage). No template is used
  // for an automatic send, so a lead is never sent a pitch that does not match their request. No reading yet means wait.
  let reading = {}; try { reading = JSON.parse(l.ai || '{}') || {}; } catch { reading = {}; }
  if (reading.error || !reading.reply_subject || !reply_body_ok(reading.reply_body)) return { sent: false, reason: 'waiting for a reading of their message' };
  const draft = { subject: String(reading.reply_subject).slice(0, 200), body: String(reading.reply_body).trim() + '\n\n' + COMPANY.name };
  if (!introIsSafe(draft)) return { sent: false, reason: 'price guard' };
  const guard = require('./automation-guard').check(db, { address: l.email });
  if (!guard.ok) return { sent: false, reason: guard.reason };
  try {
    const r = await mailer.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || 'info@brightclean.net', to: l.email, subject: draft.subject, text: draft.body, automated: true });
    if (r && r.suppressed) return { sent: false, reason: 'blocked: ' + r.reason };
    require('./automation-guard').record(db, l.email, 'lead_intro', l.id);
    try { db.prepare('INSERT INTO ai_outcomes(created_at,kind,ref_id,outcome,draft,final) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(), 'intro', l.id, 'auto_sent', draft.body, draft.body); } catch { /* outcome log is optional */ }
    db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'sent introduction email', 'lead', l.id, draft.subject, new Date().toISOString());
    if (afterSend) afterSend(l, draft.subject); else require('./leadlog').advanceOnOutreach(db, l.id);
    return { sent: true, subject: draft.subject };
  } catch (e) {
    try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'introduction email failed', 'lead', l.id, String(e.message || '').slice(0, 300), new Date().toISOString()); } catch { /* logging is best effort */ }
    return { sent: false, reason: e.message };
  }
}
function startIntroSweep(db, getMailer, isOn, afterSend) {
  let busy = false;
  const sweep = async () => {
    if (busy || !isOn()) return;
    busy = true;
    try {
      const m = getMailer && getMailer(); if (!m) return;
      const since = new Date(Date.now() - INTRO_WINDOW_DAYS * 864e5).toISOString();
      const rows = db.prepare("SELECT * FROM leads WHERE status IN ('New','In Review') AND email IS NOT NULL AND email<>'' AND created_at>=? ORDER BY id LIMIT 100").all(since);
      let n = 0;
      for (const l of rows) {
        if (n >= INTRO_MAX_PER_RUN) break;
        if (/\btest\b/i.test(`${l.contact_name || ''} ${l.company || ''}`)) continue;
        if ((await sendIntro(db, m, l, afterSend)).sent) n++;
      }
    } catch (e) { console.error('intro sweep failed:', e.message); }
    finally { busy = false; }
  };
  const t = schedInterval(sweep, Number(process.env.INTRO_SWEEP_MS) || 600000);
  t.unref();
  return sweep;
}

// Follow-ups, on their own. A lead that has already had an email from us, whose follow-up date has come, gets one short
// check-in. Limits: at most 10 follow-up emails in any 24 hours, at most 3 per lead, at least 2 days since the last email
// to that lead, and only leads that passed the same source and contact checks as the introduction. The text has no price
// and no commitment; it asks for a call, a walkthrough, or a reply. A lead past its third follow-up is left for a person.
const FOLLOWUP_MAX_PER_DAY = 10, FOLLOWUP_MAX_PER_LEAD = 3, FOLLOWUP_MIN_GAP_HOURS = 48;
const FOLLOWUP_WINDOW_DAYS = 60;
function followUpDraft(l) {
  const first = String(l.contact_name || '').trim().split(/\s+/)[0] || '';
  const hi = first && /^[A-Za-z][A-Za-z'-]{1,30}$/.test(first) ? `Hi ${first},` : 'Hello,';
  const co = String(l.company || '').trim();
  return {
    subject: `${COMPANY.name}: following up${co ? ' for ' + co : ''}`,
    body: `${hi}\n\nWe are following up on your cleaning request. We are still glad to help, and we want to make sure we have the details right before we plan the work.\n\nWould a short call or a walkthrough this week work for you? Just reply to this email with a day and time that suits you.\n\n${COMPANY.name}`
  };
}
async function sendFollowUp(db, mailer, l, touch) {
  const c = contactCheck(l);
  if (!c.complete || c.recipient_type !== 'person') return { sent: false, reason: 'contact incomplete' };
  if (!autoIntroAllowed(l)) return { sent: false, reason: 'not an eligible source' };
  const sentCount = db.prepare("SELECT COUNT(*) n FROM email_log WHERE lower(to_addr)=lower(?) AND status='sent'").get(l.email).n;
  if (sentCount === 0) return { sent: false, reason: 'no earlier email to follow up on' };
  // Read first: the notes and earlier emails. A stop request or an unreadable record holds it; so does a message from them since our last email.
  const cx = require('./contact-context').readContext(db, { email: l.email, leadId: l.id });
  if (!cx.ok || cx.stop) return { sent: false, reason: 'held: ' + (cx.reason || cx.stop) };
  // Where the deal stands before anything is written: a reply, an open proposal, or a decision holds the email for a person.
  const ds = require('./deal-state').dealState(db, l.id);
  if (ds && ds.holds.length) return { sent: false, reason: ds.holds[0].reason };
  const followUps = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE entity='lead' AND entity_id=? AND action='sent follow-up email'").get(l.id).n;
  if (followUps >= FOLLOWUP_MAX_PER_LEAD) return { sent: false, reason: 'third follow-up reached; a person follows up' };
  const last = db.prepare("SELECT MAX(created_at) t FROM email_log WHERE lower(to_addr)=lower(?) AND status='sent'").get(l.email).t;
  if (last && Date.now() - new Date(last).getTime() < FOLLOWUP_MIN_GAP_HOURS * 36e5) return { sent: false, reason: 'emailed too recently' };
  const wroteSince = cx.thread.find(t => t.dir === 'from them' && last && new Date(t.at).getTime() >= new Date(last).getTime());
  if (wroteSince) return { sent: false, reason: 'they wrote to us after our last email; a person replies' };
  const draft = followUpDraft(l);
  if (!introIsSafe(draft)) return { sent: false, reason: 'price guard' };
  const guard = require('./automation-guard').check(db, { address: l.email });
  if (!guard.ok) return { sent: false, reason: guard.reason };
  try {
    const r = await mailer.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || 'info@brightclean.net', to: l.email, subject: draft.subject, text: draft.body, automated: true });
    if (r && r.suppressed) return { sent: false, reason: 'blocked: ' + r.reason };
    require('./automation-guard').record(db, l.email, 'lead_followup', l.id);
    // The follow-up is outreach too: it goes on the lead's history under its own angle, so replies can be compared.
    try { require('./leadlog').record(db, l.id, 'email_out', 'Follow-up email sent: ' + draft.subject, 'System', draft.body + (ds ? '\n\n[Where it stood when sent: ' + ds.summary + ']' : ''), undefined, 'AI follow-up email'); } catch { /* history is best effort */ }
    db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run('automation', 'sent follow-up email', 'lead', l.id, draft.subject, new Date().toISOString());
    // Schedule the next check (a new date, spread across days), so the lead comes back on its own.
    try { if (touch) { const plan = require('./leadlog').followUpPlan(db, l, require('./bizdate').today()); touch(l.id, plan.date, 'Follow-up email sent: ' + draft.subject, 'automation'); } }
    catch (e) { console.error('follow-up date not set:', e.message); }
    return { sent: true, subject: draft.subject };
  } catch (e) { return { sent: false, reason: e.message }; }
}
function startFollowUpSweep(db, getMailer, isOn, touch) {
  let busy = false;
  const sweep = async () => {
    if (busy || !isOn()) return;
    busy = true;
    try {
      const m = getMailer && getMailer(); if (!m) return;
      const day = new Date(Date.now() - 864e5).toISOString();
      const sentToday = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='sent follow-up email' AND created_at>=?").get(day).n;
      let budget = FOLLOWUP_MAX_PER_DAY - sentToday;
      if (budget <= 0) return;
      const since = new Date(Date.now() - FOLLOWUP_WINDOW_DAYS * 864e5).toISOString();
      const today = require('./bizdate').today();
      const rows = db.prepare("SELECT * FROM leads WHERE status IN ('New','In Review') AND customer_id IS NULL AND follow_up_date IS NOT NULL AND follow_up_date<>'' AND follow_up_date<=? AND email IS NOT NULL AND email<>'' AND created_at>=? ORDER BY follow_up_date, id LIMIT 100").all(today, since);
      for (const l of rows) {
        if (budget <= 0) break;
        if (/\btest\b/i.test(`${l.contact_name || ''} ${l.company || ''}`)) continue;
        if ((await sendFollowUp(db, m, l, touch)).sent) budget--;
      }
    } catch (e) { console.error('follow-up sweep failed:', e.message); }
    finally { busy = false; }
  };
  const t = schedInterval(sweep, Number(process.env.INTRO_SWEEP_MS) || 600000);
  t.unref();
  return sweep;
}

function mount(app, ctx) {
  const { db, auth, getMailer, logAction } = ctx;
  const introOn = () => { const r = db.prepare("SELECT value FROM ai_settings WHERE key='auto_intro_email'").get(); return r ? r.value === '1' : false; };
  const { markContacted } = require('./leadlog');
  const afterSend = (lead, subject) => markContacted(db, app, lead.id, 'Intro email sent: ' + subject, 'System', 'AI intro email');
  if (process.env.INTRO_SWEEP_MS !== '0') startIntroSweep(db, getMailer, introOn, afterSend);
  // Follow-ups are on by default (owner decision). Turn off with the setting auto_followup_email = 0.
  const followUpOn = () => { try { const r = db.prepare("SELECT value FROM ai_settings WHERE key='auto_followup_email'").get(); return r ? r.value === '1' : true; } catch { return true; } };
  const touchFromApp = (...a) => app.locals.touchLead && app.locals.touchLead(...a);
  if (process.env.INTRO_SWEEP_MS !== '0') startFollowUpSweep(db, getMailer, followUpOn, touchFromApp);
  const leadOf = id => db.prepare('SELECT * FROM leads WHERE id=?').get(Number(id));
  const priorSends = email => email ? db.prepare("SELECT COUNT(*) n FROM email_log WHERE lower(to_addr)=lower(?) AND status='sent'").get(email).n : 0;

  app.get('/api/admin/leads/:id/classification', auth, (req, res) => {
    const l = leadOf(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found.' });
    // First note if nothing has been sent to this address; otherwise a follow-up. Drafts only.
    const sent = priorSends(l.email);
    res.json({ ...classify(l, sent > 0 ? 'follow_up' : 'intro'), stage: sent > 0 ? 'follow_up' : 'intro', prior_sends: sent });
  });

  // Is this lead ready for a first email? Says what is missing, so staff can fill it in.
  app.get('/api/admin/leads/:id/contact-check', auth, (req, res) => {
    const l = leadOf(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found.' });
    const c = contactCheck(l), sent = priorSends(l.email);
    res.json({ ...c, prior_sends: sent, ready: c.complete && c.recipient_type === 'person' && sent === 0 });
  });

  // One introduction email, sent only when a person clicks Send and the contact is complete. No prices in it.
  app.post('/api/admin/leads/:id/intro-email', auth, async (req, res) => {
    const l = leadOf(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found.' });
    if (!(req.body && req.body.confirm === true)) return res.status(400).json({ error: 'Confirm the send first.' });
    const c = contactCheck(l);
    if (!c.complete) return res.status(409).json({ error: `Add the missing details first: ${c.missing.join(', ')}.`, missing: c.missing });
    if (!autoIntroAllowed(l)) return res.status(409).json({ error: 'This lead did not come to us directly (or it names a private person from a fire or public record). A person must write to it by hand after review.' });
    if (c.recipient_type !== 'person') return res.status(409).json({ error: 'Send only to a person, not a shared or job inbox.' });
    if (priorSends(l.email) > 0 || introAlready(db, l.id)) return res.status(409).json({ error: 'This contact was already introduced. Use the follow-up note instead.' });
    const m = getMailer && getMailer();
    if (!m) return res.status(503).json({ error: 'Email is not set up, so nothing was sent.' });
    const draft = draftFor(l, segmentOf(l), intentOf(l), 'intro');
    if (!introIsSafe(draft)) return res.status(409).json({ error: 'The introduction text mentions a price, so it was not sent. A person should write that note.' });
    try {
      const r = await m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || 'info@brightclean.net', to: l.email, subject: draft.subject, text: draft.body, automated: true });
      if (r && r.suppressed) return res.status(409).json({ error: `Not sent: this address is blocked (${r.reason}).` });
      const actor = req.user?.email || 'admin';
      db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(actor, 'sent introduction email', 'lead', l.id, draft.subject, new Date().toISOString());
      markContacted(db, app, l.id, 'Intro email sent: ' + draft.subject, actor);
      res.json({ ok: true, subject: draft.subject });
    } catch (e) {
      res.status(502).json({ error: 'The email could not be sent: ' + e.message });
    }
  });
}

module.exports = { classify, segmentOf, intentOf, recipientOf, permittedAction, draftFor, contactCheck, introIsSafe, sendIntro, startIntroSweep, sendFollowUp, followUpDraft, startFollowUpSweep, JOB_INBOX, SEGMENTS, mount };

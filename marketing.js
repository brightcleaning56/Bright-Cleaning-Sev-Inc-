'use strict';
const { schedInterval } = require('./sched-guard');
// Bright Clean Marketing & Growth module.
// Leads stay in the existing leads table (leads.id is canonical). Marketing keeps attribution
// (first touch, latest touch, touchpoints) and campaign/spend records, and receives lifecycle
// outcomes from the canonical handlers. Marketing never sets lead status and never writes
// invoices, payments or ledger entries. Provider OAuth and ad/post publishing are NOT implemented here.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA_FILE = path.join(__dirname, 'marketing-schema.sql');
const CHANNELS = ['google_ads', 'meta_ads', 'google_business_profile', 'facebook', 'instagram', 'email', 'organic', 'referral', 'other'];
const BUDGET_PERIODS = ['daily', 'weekly', 'monthly', 'lifetime'];
const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'ended'];
const CONTENT_STATUSES = ['draft', 'approved'];
const AREA_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'];
const AREA_CAPACITY = ['accepting', 'limited', 'not_accepting'];
// Where a territory may move. Activation and archiving are owner-only (checked in the route).
const AREA_MOVES = { draft: ['pending_approval', 'archived'], pending_approval: ['draft', 'active', 'archived'], active: ['paused', 'archived'], paused: ['active', 'archived'], archived: [] };
// A campaign's first touch counts only if it was seen within this many days before the lead came in (owner decision, 2026-12-09).
const ATTRIBUTION_WINDOW_DAYS = 30;
const EVENT_TYPES = ['contract_created', 'payment_received', 'refund_issued', 'lead_lost', 'lead_qualified', 'proposal_sent', 'proposal_approved', 'proposal_declined', 'project_completed', 'invoice_issued'];
// Lead statuses that count as qualified (a lead has been worked past intake). Shown on every report with this definition.
const QUALIFIED_STATUSES = ['Site Walkthrough', 'Proposal in Progress', 'Proposal Sent', 'Won'];

function migrate(db) {
  db.exec(fs.readFileSync(SCHEMA_FILE, 'utf8'));
  for (const col of ['impressions', 'clicks', 'conversions']) {
    if (!db.prepare("PRAGMA table_info(marketing_spend)").all().some(x => x.name === col)) db.exec(`ALTER TABLE marketing_spend ADD COLUMN ${col} REAL`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS lead_files(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, file TEXT NOT NULL, original_name TEXT NOT NULL, size INTEGER, uploaded_by TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS lead_files_lead ON lead_files(lead_id);`);
  // ZIP codes for service areas (added after the table first shipped).
  const areaCols = db.prepare('PRAGMA table_info(marketing_service_areas)').all();
  if (areaCols.length && !areaCols.some(c => c.name === 'zip_codes')) db.exec("ALTER TABLE marketing_service_areas ADD COLUMN zip_codes TEXT NOT NULL DEFAULT ''");
  // Territory statuses and fields were widened (draft, pending approval, archived; cities, services, capacity). A table
  // made before that is rebuilt once, keeping every row and its existing active or paused status.
  const areaDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='marketing_service_areas'").get();
  if (areaDef && /status IN \('active','paused'\)/.test(areaDef.sql)) {
    db.exec('BEGIN');
    try {
      db.exec(`CREATE TABLE marketing_service_areas_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, state TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending_approval','active','paused','archived')),
        notes TEXT NOT NULL DEFAULT '', zip_codes TEXT NOT NULL DEFAULT '', cities TEXT NOT NULL DEFAULT '', services TEXT NOT NULL DEFAULT '',
        capacity TEXT NOT NULL DEFAULT 'accepting' CHECK(capacity IN ('accepting','limited','not_accepting')),
        created_by TEXT, approved_by TEXT, approved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO marketing_service_areas_new(id,name,state,status,notes,zip_codes,created_by,created_at,updated_at)
          SELECT id,name,state,status,notes,zip_codes,created_by,created_at,updated_at FROM marketing_service_areas;
        DROP TABLE marketing_service_areas;
        ALTER TABLE marketing_service_areas_new RENAME TO marketing_service_areas;
        CREATE INDEX IF NOT EXISTS idx_marketing_service_areas_status ON marketing_service_areas(status,name);`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const areaNow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='marketing_service_areas'").get();
  if (areaNow && !/crew_ids/.test(areaNow.sql)) db.exec("ALTER TABLE marketing_service_areas ADD COLUMN crew_ids TEXT NOT NULL DEFAULT '[]'");
  // Lead status transitions are recorded by the database itself, so every route that changes a lead's status is covered.
  // Each lead is counted once per event type (INSERT OR IGNORE on the idempotency key). Qualified uses the status rule above.
  const qual = QUALIFIED_STATUSES.map(s => "'" + s.replace(/'/g, "''") + "'").join(',');
  const ts = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const ev = (type, when) => `CREATE TRIGGER IF NOT EXISTS marketing_${type}_on_lead AFTER UPDATE OF status ON leads
    WHEN ${when}
    BEGIN
      INSERT OR IGNORE INTO marketing_events(campaign_id,lead_id,event_type,source_module,source_record_id,idempotency_key,value_amount,currency,payload_json,occurred_at,created_at)
      VALUES((SELECT first_campaign_id FROM marketing_attribution WHERE lead_id=NEW.id), NEW.id, '${type}', 'leads', 'lead:' || NEW.id, '${type}:leads:lead:' || NEW.id, NULL, 'USD', '{}', ${ts}, ${ts});
    END;`;
  db.exec(ev('lead_lost', "NEW.status = 'Lost' AND (OLD.status IS NULL OR OLD.status <> 'Lost')"));
  db.exec(ev('lead_qualified', `NEW.status IN (${qual}) AND (OLD.status IS NULL OR OLD.status NOT IN (${qual}))`));
}

// Trims, strips control characters and caps length. Used for every attribution and marketing text field.
function text(v, max = 200) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null;
}
function positiveId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function money(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : null;
}
// Strict form for required amounts: a missing, blank or boolean value is refused, never read as zero.
function requiredAmount(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  return money(v);
}
function isDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));
}
// Landing paths must stay on this site: a path that starts with a single slash.
function landingPath(v) {
  const s = text(v, 300);
  return s && s.startsWith('/') && !s.startsWith('//') ? s : null;
}
// Referrers are reduced to the host name only, so full URLs with query strings are never stored.
function referrerHost(v) {
  const s = text(v, 500);
  if (!s) return null;
  try { return new URL(s).hostname.slice(0, 200) || null; } catch { return null; }
}

// ---------- Attribution (first touch immutable, latest touch separate, every touch appended) ----------
// touch: { utm_source, utm_medium, utm_campaign, utm_content, utm_term, campaign_id, landing_path, referrer, consent }
// Returns true when something was recorded. Never throws to the caller's intake path.
// Turns one browser touch into safe, length-limited columns. Campaign IDs are kept only when they exist.
function normalizeTouch(db, touch) {
  const campaignId = positiveId(touch.campaign_id);
  const validCampaign = campaignId && db.prepare('SELECT id FROM marketing_campaigns WHERE id=?').get(campaignId) ? campaignId : null;
  // A UTM campaign value links to our campaign when it is the ad platform's campaign ID (for example Google's {campaignid})
  // or the campaign's exact name. Without a link, the lead still counts as a touch but not as campaign-attributed.
  const utmCampaign = text(touch.utm_campaign, 200);
  const linked = !validCampaign && utmCampaign
    ? db.prepare('SELECT id FROM marketing_campaigns WHERE provider_campaign_id=? OR lower(name)=lower(?) ORDER BY id LIMIT 1').get(utmCampaign, utmCampaign)
    : null;
  return {
    source: text(touch.utm_source, 120), medium: text(touch.utm_medium, 120), campaign: utmCampaign,
    content: text(touch.utm_content, 200), term: text(touch.utm_term, 200), campaign_id: validCampaign || (linked ? linked.id : null),
    landing_path: landingPath(touch.landing_path), referrer: referrerHost(touch.referrer),
  };
}
const hasSignal = t => !!(t && (t.source || t.campaign || t.campaign_id || t.medium));

function firstTouchInWindow(first, at) {
  const seen = Date.parse(first && first.seen_at);
  const when = Date.parse(at);
  if (!Number.isFinite(seen) || !Number.isFinite(when)) return false;
  return seen <= when && when - seen <= ATTRIBUTION_WINDOW_DAYS * 86400000;
}

// touch: the touch on the page where the lead was created, optionally with touch.first (the first campaign touch this browser session).
function recordTouch(db, leadId, touch, at = new Date().toISOString()) {
  const id = positiveId(leadId);
  if (!id || !touch || typeof touch !== 'object') return false;
  if (touch.consent === 'declined') return false;
  if (!db.prepare('SELECT id FROM leads WHERE id=?').get(id)) return false;
  const t = normalizeTouch(db, touch);
  // A touch with no signal (direct visit with no campaign data) is not attribution.
  if (!hasSignal(t)) return false;
  // The stored first touch counts only if it was seen within the attribution window before this lead came in.
  // Otherwise (too old, or undated) the page where the lead was submitted is the first touch.
  const f = touch.first && typeof touch.first === 'object' && firstTouchInWindow(touch.first, at) && hasSignal(normalizeTouch(db, touch.first)) ? normalizeTouch(db, touch.first) : t;
  const consent = ['granted', 'declined', 'unknown'].includes(touch.consent) ? touch.consent : 'unknown';
  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM marketing_attribution WHERE lead_id=?').get(id);
    if (!existing) {
      db.prepare(`INSERT INTO marketing_attribution(lead_id,first_source,first_medium,first_campaign,first_campaign_id,first_content,first_term,first_landing_path,first_referrer,first_touch_at,
        latest_source,latest_medium,latest_campaign,latest_campaign_id,latest_content,latest_term,latest_landing_path,latest_referrer,latest_touch_at,consent_state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, f.source, f.medium, f.campaign, f.campaign_id, f.content, f.term, f.landing_path, f.referrer, at,
          t.source, t.medium, t.campaign, t.campaign_id, t.content, t.term, t.landing_path, t.referrer, at, consent, at, at);
    } else {
      // First-touch columns are never updated. Only the latest-touch columns move.
      db.prepare(`UPDATE marketing_attribution SET latest_source=?,latest_medium=?,latest_campaign=?,latest_campaign_id=?,latest_content=?,latest_term=?,latest_landing_path=?,latest_referrer=?,latest_touch_at=?,consent_state=?,updated_at=? WHERE lead_id=?`)
        .run(t.source, t.medium, t.campaign, t.campaign_id, t.content, t.term, t.landing_path, t.referrer, at, consent, at, id);
    }
    db.prepare(`INSERT INTO marketing_touchpoints(lead_id,campaign_id,event_type,source,medium,campaign_name,content,term,landing_path,referrer,occurred_at,metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, t.campaign_id, 'lead_intake', t.source, t.medium, t.campaign, t.content, t.term, t.landing_path, t.referrer, at, '{}');
    return true;
  })();
}

// Called by public intake after the lead row exists. Errors are contained so intake always succeeds.
function recordIntake(db, leadId, rawAttribution) {
  try {
    let touch = rawAttribution;
    if (typeof touch === 'string') touch = touch ? JSON.parse(touch.slice(0, 4000)) : null;
    return recordTouch(db, leadId, touch);
  } catch (err) {
    console.error('marketing attribution skipped:', err.message);
    return false;
  }
}

// ---------- Lifecycle events from canonical handlers ----------
// Resolves the original lead through verified joins. Returns null when the chain is not unambiguous.
function leadForEstimate(db, estimateId) {
  const r = db.prepare('SELECT lead_id FROM estimates WHERE id=?').get(positiveId(estimateId));
  return r && positiveId(r.lead_id);
}
function leadForContract(db, contractId) {
  const c = db.prepare('SELECT estimate_id FROM contracts WHERE id=?').get(positiveId(contractId));
  return c && c.estimate_id ? leadForEstimate(db, c.estimate_id) : null;
}
function leadForProject(db, projectId) {
  const p = db.prepare('SELECT contract_id FROM projects WHERE id=?').get(positiveId(projectId));
  return p && p.contract_id ? leadForContract(db, p.contract_id) : null;
}
function leadForInvoice(db, invoiceId) {
  const inv = db.prepare('SELECT project_id FROM invoices WHERE id=?').get(positiveId(invoiceId));
  if (!inv || !inv.project_id) return null;
  const p = db.prepare('SELECT contract_id FROM projects WHERE id=?').get(positiveId(inv.project_id));
  return p && p.contract_id ? leadForContract(db, p.contract_id) : null;
}

// One canonical emitter per transition. Duplicate deliveries are ignored by idempotency key.
// Unresolved chains are stored with lead_id NULL and appear in the exception list.
function emitLifecycle(db, eventType, { leadId = null, sourceModule, sourceRecordId, valueAmount = null, currency = 'USD', occurredAt, payload = {} }) {
  try {
    if (!EVENT_TYPES.includes(eventType)) return { ok: false, reason: 'unsupported event' };
    const lead = positiveId(leadId);
    const srcId = text(sourceRecordId, 120) || '';
    const key = `${eventType}:${sourceModule}:${srcId}`;
    const at = occurredAt || new Date().toISOString();
    let campaignId = null;
    if (lead) {
      const a = db.prepare('SELECT first_campaign_id FROM marketing_attribution WHERE lead_id=?').get(lead);
      campaignId = a ? a.first_campaign_id || null : null;
    }
    const r = db.prepare(`INSERT OR IGNORE INTO marketing_events(campaign_id,lead_id,event_type,source_module,source_record_id,idempotency_key,value_amount,currency,payload_json,occurred_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(campaignId, lead, eventType, text(sourceModule, 40) || 'unknown', srcId || null, key,
      money(valueAmount), text(currency, 3) || 'USD', JSON.stringify(payload || {}), at, new Date().toISOString());
    return { ok: true, inserted: r.changes > 0, unresolved: !lead };
  } catch (err) {
    console.error('marketing lifecycle event skipped:', eventType, err.message);
    return { ok: false, reason: err.message };
  }
}

// ---------- Visit-record retention and campaign money ----------
// Visit records (touchpoints, and a lead's first/latest campaign) are deleted after 12 months without a visit (owner decision, 2026-12-09).
// Leads and lifecycle events are kept.
// A lead that became a project keeps its campaign link (first_campaign_id), because campaign cost and revenue are matched through it.
// For those leads only the visit details (landing page, referrer, content and term) are cleared; the rest of the row stays.
const VISIT_RETENTION_DAYS = 365;
function purgeVisitRecords(db, now = new Date()) {
  const cutoff = new Date(now.getTime() - VISIT_RETENTION_DAYS * 86400000).toISOString();
  const touchpoints = db.prepare('DELETE FROM marketing_touchpoints WHERE occurred_at < ?').run(cutoff).changes;
  const withProjects = new Set();
  for (const p of db.prepare('SELECT id FROM projects').all()) { const l = leadForProject(db, p.id); if (l) withProjects.add(l); }
  const stale = db.prepare('SELECT lead_id FROM marketing_attribution WHERE latest_touch_at < ?').all(cutoff).map(r => r.lead_id);
  let attributions = 0, cleared = 0;
  db.transaction(() => {
    for (const id of stale) {
      if (withProjects.has(id)) {
        db.prepare(`UPDATE marketing_attribution SET first_content=NULL, first_term=NULL, first_landing_path=NULL, first_referrer=NULL,
          latest_content=NULL, latest_term=NULL, latest_landing_path=NULL, latest_referrer=NULL WHERE lead_id=?`).run(id);
        cleared++;
      } else {
        attributions += db.prepare('DELETE FROM marketing_attribution WHERE lead_id=?').run(id).changes;
      }
    }
  })();
  return { touchpoints, attributions, visit_details_cleared: cleared };
}

// Cash received and direct job cost, by campaign. Revenue is payments received on invoices for a lead from that campaign.
// Direct cost is the costs recorded on the projects of those leads. Leads with no campaign are not counted.
function financialsByCampaign(db) {
  const out = new Map();
  const slot = id => { if (!out.has(id)) out.set(id, { revenue_paid: 0, direct_cost: 0 }); return out.get(id); };
  for (const r of db.prepare(`SELECT campaign_id, COALESCE(SUM(value_amount),0) s FROM marketing_events
      WHERE event_type='payment_received' AND campaign_id IS NOT NULL GROUP BY campaign_id`).all()) slot(r.campaign_id).revenue_paid = Math.round(r.s * 100) / 100;
  for (const p of db.prepare('SELECT id FROM projects').all()) {
    const lead = leadForProject(db, p.id);
    if (!lead) continue;
    const a = db.prepare('SELECT first_campaign_id c FROM marketing_attribution WHERE lead_id=?').get(lead);
    if (!a || !a.c) continue;
    slot(a.c).direct_cost += db.prepare('SELECT COALESCE(SUM(amount),0) s FROM project_costs WHERE project_id=?').get(p.id).s;
  }
  for (const v of out.values()) v.direct_cost = Math.round(v.direct_cost * 100) / 100;
  return out;
}

// Fully paid invoices by campaign, on the same basis as the Autopilot ROAS: each invoice counted once, for the lead's first campaign.
// Returns null when this database has no invoice amount or status columns, so the screens show a dash, not zero.
function paidInvoiceRevenueByCampaign(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(invoices)').all().map(r => r.name));
  if (!['amount', 'status', 'project_id'].every(c => cols.has(c))) return null;
  const out = new Map();
  for (const r of db.prepare(`SELECT x.c, ROUND(COALESCE(SUM(x.amt),0),2) s FROM (SELECT DISTINCT a.first_campaign_id c, i.id, i.amount amt FROM invoices i JOIN projects p ON p.id=i.project_id JOIN contracts k ON k.id=p.contract_id JOIN estimates e ON e.id=k.estimate_id JOIN marketing_attribution a ON a.lead_id=e.lead_id WHERE i.status='Paid' AND a.first_campaign_id IS NOT NULL) x GROUP BY x.c`).all()) out.set(r.c, r.s);
  return out;
}

// ---------- Routes ----------
// ZIP codes: five-digit numbers only, separated by commas or spaces, de-duplicated and sorted.
function listText(v, max) {
  const parts = Array.isArray(v) ? v : String(v == null ? "" : v).split(/[,;\n]/);
  const items = [...new Set(parts.map(x => String(x).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80)).filter(Boolean))].slice(0, 40);
  return items.join(", ").slice(0, max);
}

function zipList(v) {
  const found = String(v == null ? '' : v).match(/\b\d{5}\b/g) || [];
  return [...new Set(found)].sort().join(', ');
}

function mount(app, ctx) {
  const { db, auth, logAction, upload, uploadDir, clean = (v, n = 500) => String(v == null ? '' : v).slice(0, n) } = ctx;
  // Owner check for the territory actions. The sign-in carries one admin role, so the owner is identified by email.
  const isOwner = req => { const e = (req.user || {}).email; return !!(e && typeof ctx.roleFor === "function" && ctx.roleFor(e) === "owner"); };
  // Crew capacity from the assigned employees and their time off. Booked hours need the schedule, so they are not counted yet.
  const parseCrew = v => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []; } catch { return []; } };
  const crewCapacity = row => {
    const ids = parseCrew(row.crew_ids);
    const base = { assigned: ids.length, active: 0, on_leave_today: 0, available: 0, weekly_hours: 0, booked_hours: null };
    if (!ids.length) return { ...base, note: "No crew assigned yet." };
    try {
      const today = require("./bizdate").today();
      const marks = ids.map(() => "?").join(",");
      const people = db.prepare(`SELECT id, active, max_week_hours FROM employees WHERE id IN (${marks})`).all(...ids);
      const leave = new Set(db.prepare(`SELECT DISTINCT employee_id FROM employee_timeoff WHERE employee_id IN (${marks}) AND start_date<=? AND end_date>=?`).all(...ids, today, today).map(r => r.employee_id));
      const active = people.filter(p => p.active === 1);
      const available = active.filter(p => !leave.has(p.id));
      return { ...base, active: active.length, on_leave_today: active.length - available.length, available: available.length,
        weekly_hours: Math.round(available.reduce((sum, p) => sum + (Number(p.max_week_hours) || 0), 0) * 10) / 10,
        note: "Open hours need the schedule, which is not connected yet. This is the crew available today." };
    } catch (e) { return { ...base, note: "Crew records are not available." }; }
  };
  const shapeArea = r => ({ ...r, crew_ids: parseCrew(r.crew_ids), crew_capacity: crewCapacity(r) });
  // Visit records older than the retention period are removed at start-up and then daily.
  if (!process.env.DISABLE_SCHEDULER) {
    const run = () => { try { purgeVisitRecords(db); } catch (e) { console.error('marketing retention skipped:', e.message); } };
    setTimeout(run, 5000).unref();
    schedInterval(run, 24 * 3600 * 1000).unref();
  }
  const now = () => new Date().toISOString();
  // Role limits (owner-only actions and the owner/manager group) are enforced once, in server.js ROLE_RULES.
  const audit = (req, action, entity, id, details = {}) => {
    const actor = (req.user && (req.user.email || req.user.id)) || 'admin';
    db.prepare('INSERT INTO marketing_audit(actor,action,entity_type,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?)')
      .run(String(actor), action, entity, id || null, JSON.stringify(details), now());
    if (typeof logAction === 'function') { try { logAction(req, action, 'marketing ' + entity, id || null, JSON.stringify(details).slice(0, 500)); } catch { /* audit side-channel only */ } }
  };
  const page = (q) => ({ limit: Math.min(Math.max(Number(q.limit) || 50, 1), 200), offset: Math.max(Number(q.offset) || 0, 0) });
  const handle = (res, fn) => { try { fn(); } catch (e) { console.error('marketing:', e.message); res.status(500).json({ error: 'Marketing request failed.' }); } };
  const campaignOr404 = (id) => db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id);
  // Google Ads and Meta connections: connect, callback, read-only spend sync (see marketing-providers.js).
  require('./marketing-providers')(app, { db, auth, logAction, audit, now });
  // Prospects: researched businesses with owner approval. Nothing is sent from there.
  require('./marketing-prospects')(app, { db, auth, logAction, handle, clean });
  // Location page drafts for Local SEO. Approval is owner-only and does not write any public file.
  require('./marketing-location-pages')(app, { db, auth, handle, clean, isOwner, audit });

  // The page shell is served only to signed-in admins. Its data comes from the API above, which is also signed-in only.
  // A signed-out browser visit goes to the admin sign-in page, not a raw JSON error. The check itself is the same auth.
  const pageAuth = (req, res, next) => {
    const r = Object.create(res);
    r.status = () => ({ json: () => res.redirect('/admin/') });
    return auth(req, r, next);
  };
  app.get('/admin/marketing', pageAuth, (req, res) => res.sendFile(path.join(__dirname, 'admin-private', 'marketing.html')));
  // Marketing Intelligence: only figures we can measure now. Impressions, reach, visits and ad clicks need the ad
  // platforms or web analytics, so they stay null until those are connected. Places come from the free-text lead
  // address: a 5-digit ZIP, or a city named in a recorded service area.
  app.get('/api/admin/marketing/intelligence', auth, (req, res) => handle(res, () => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const leads = db.prepare('SELECT id, address FROM leads WHERE created_at >= ?').all(since);
    const spend = db.prepare('SELECT COALESCE(SUM(amount),0) v FROM marketing_spend WHERE spend_date >= ?').get(since.slice(0, 10)).v;
    const adTotals = db.prepare("SELECT COUNT(impressions) AS ni, COALESCE(SUM(impressions),0) AS imp, COUNT(clicks) AS nc, COALESCE(SUM(clicks),0) AS clk FROM marketing_spend WHERE provider='google_ads' AND spend_date >= ?").get(since.slice(0, 10));
    const campaignLeads = db.prepare('SELECT COUNT(DISTINCT a.lead_id) n FROM marketing_attribution a JOIN leads l ON l.id = a.lead_id WHERE l.created_at >= ? AND a.first_campaign_id IS NOT NULL').get(since).n;
    const cities = new Set();
    db.prepare("SELECT cities FROM marketing_service_areas WHERE cities <> ''").all().forEach(r => String(r.cities).split(/[,;\n]/).forEach(c => { const t = c.trim(); if (t) cities.add(t); }));
    const cityList = [...cities].sort((a, b) => b.length - a.length);
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cityRes = cityList.map(c => [c, new RegExp('\\b' + esc(c) + '\\b', 'i')]);
    const places = new Map();
    let unplaced = 0;
    for (const l of leads) {
      const text = String(l.address || '');
      // A ZIP trails the address; a leading 5-digit number is a street number, so take the last one.
      const fives = text.match(/\b\d{5}\b/g) || [];
      const zip = fives.length ? fives[fives.length - 1] : '';
      const hit = cityRes.find(([, re]) => re.test(text));
      const city = hit ? hit[0] : '';
      if (!zip && !city) { unplaced++; continue; }
      const label = [city, zip].filter(Boolean).join(' ');
      places.set(label, (places.get(label) || 0) + 1);
    }
    const geography = [...places.entries()].map(([location, n]) => ({ location, leads: n })).sort((a, b) => b.leads - a.leads).slice(0, 15);
    res.json({
      period_days: days,
      headline: {
        impressions: adTotals.ni ? adTotals.imp : null, reach: null, website_visits: null, ad_clicks: adTotals.nc ? adTotals.clk : null,
        leads_generated: leads.length,
        spend: Math.round(spend * 100) / 100,
        cost_per_lead: spend > 0 && campaignLeads > 0 ? Math.round((spend / campaignLeads) * 100) / 100 : null,
      },
      geography, total_leads: leads.length, unplaced_leads: unplaced,
      services: db.prepare("SELECT service, COUNT(*) n FROM leads WHERE created_at >= ? AND service IS NOT NULL AND service <> '' GROUP BY service ORDER BY n DESC LIMIT 8").all(since).map(r => ({ service: r.service, leads: r.n })),
    });
  }));

  app.get('/api/admin/marketing/summary', auth, (req, res) => handle(res, () => {
    // Every figure here uses the same window: ?days=N (last N days), or all time when not given. The Overview sends its period,
    // so spend, leads, unattributed leads and payments all describe the same period on the screen.
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 0, 0), 3650);
    const sinceIso = days ? new Date(Date.now() - days * 864e5).toISOString() : '';
    const sinceDay = days ? sinceIso.slice(0, 10) : '0000-00-00';
    const campaigns = db.prepare("SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN status='active' THEN 1 ELSE 0 END),0) active FROM marketing_campaigns").get();
    // Campaign-attributed only: a lead counts here when its first touch carries a campaign. Leads that arrived
    // from a source with no campaign (for example an external bot feed) are not marketing-attributed.
    const attributed = db.prepare(`SELECT COUNT(DISTINCT l.id) n FROM leads l JOIN marketing_attribution a ON a.lead_id=l.id
      WHERE a.first_campaign_id IS NOT NULL AND (?='' OR l.created_at>=?)`).get(sinceIso, sinceIso).n;
    const qualified = db.prepare(`SELECT COUNT(DISTINCT l.id) n FROM leads l JOIN marketing_attribution a ON a.lead_id=l.id
      WHERE a.first_campaign_id IS NOT NULL AND (?='' OR l.created_at>=?) AND l.status IN (${QUALIFIED_STATUSES.map(() => '?').join(',')})`).get(sinceIso, sinceIso, ...QUALIFIED_STATUSES).n;
    const spend = db.prepare('SELECT COALESCE(SUM(amount),0) amount FROM marketing_spend WHERE spend_date>=?').get(sinceDay).amount;
    // CRM leads in the window, and the ones in it that have no campaign on their first touch (the same leads the Overview counts).
    const crmLeads = db.prepare("SELECT COUNT(*) n FROM leads WHERE (?='' OR created_at>=?)").get(sinceIso, sinceIso).n;
    const unattributed = db.prepare(`SELECT COUNT(*) n FROM leads l WHERE (?='' OR l.created_at>=?)
      AND NOT EXISTS (SELECT 1 FROM marketing_attribution a WHERE a.lead_id=l.id AND a.first_campaign_id IS NOT NULL)`).get(sinceIso, sinceIso).n;
    const contractsCreated = db.prepare("SELECT COUNT(DISTINCT lead_id) n FROM marketing_events WHERE event_type='contract_created' AND lead_id IS NOT NULL AND (?='' OR created_at>=?)").get(sinceIso, sinceIso).n;
    const paymentsRecorded = db.prepare("SELECT COALESCE(SUM(value_amount),0) amount, COUNT(*) n FROM marketing_events WHERE event_type='payment_received' AND lead_id IS NOT NULL AND (?='' OR created_at>=?)").get(sinceIso, sinceIso);
    res.json({
      campaigns, attributed_leads: attributed, qualified_leads: qualified, spend,
      crm_leads: crmLeads, unattributed_leads: unattributed,
      contracts_created: contractsCreated, payments_recorded: { count: paymentsRecorded.n, amount: paymentsRecorded.amount },
      window_days: days || null, period: days ? 'Last ' + days + ' days' : 'All time',
      definitions: { qualified_leads: 'Attributed leads whose lead status is ' + QUALIFIED_STATUSES.join(', ') + '.', spend: 'Imported provider spend (not yet reconciled to provider invoices).', unattributed_leads: 'Leads in the period whose first touch has no campaign.' },
      financials: 'not_reconciled',
    });
  }));

  app.get('/api/admin/marketing/campaigns', auth, (req, res) => handle(res, () => {
    const p = page(req.query);
    const total = db.prepare('SELECT COUNT(*) n FROM marketing_campaigns').get().n;
    const rows = db.prepare(`SELECT c.*, (SELECT COUNT(DISTINCT a.lead_id) FROM marketing_attribution a WHERE a.first_campaign_id=c.id) attributed_leads,
      (SELECT SUM(s.amount) FROM marketing_spend s WHERE s.campaign_id=c.id) spend
      FROM marketing_campaigns c ORDER BY c.id DESC LIMIT ? OFFSET ?`).all(p.limit, p.offset);
    res.json({ campaigns: rows, total, limit: p.limit, offset: p.offset });
  }));

  app.get('/api/admin/marketing/campaigns/:id', auth, (req, res) => handle(res, () => {
    const c = campaignOr404(positiveId(req.params.id));
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign: c });
  }));

  app.post('/api/admin/marketing/campaigns', auth, (req, res) => handle(res, () => {
    const b = req.body || {};
    const name = text(b.name, 160);
    if (!name) return res.status(400).json({ error: 'Campaign name is required' });
    if (!CHANNELS.includes(b.channel)) return res.status(400).json({ error: 'Unsupported channel' });
    const budget = money(b.budget_amount == null ? 0 : b.budget_amount);
    if (budget === null) return res.status(400).json({ error: 'Budget must be a non-negative number' });
    const period = BUDGET_PERIODS.includes(b.budget_period) ? b.budget_period : 'monthly';
    if (b.starts_at && !isDate(b.starts_at)) return res.status(400).json({ error: 'Start date must be YYYY-MM-DD' });
    if (b.ends_at && !isDate(b.ends_at)) return res.status(400).json({ error: 'End date must be YYYY-MM-DD' });
    const locations = Array.isArray(b.target_locations) ? b.target_locations.map(x => text(x, 100)).filter(Boolean).slice(0, 30) : [];
    const t = now();
    // Campaigns are always created as drafts with no approval. Status and budget changes go through the owner-only routes.
    const r = db.prepare(`INSERT INTO marketing_campaigns(name,channel,objective,service_key,service_label,target_locations,audience,landing_path,budget_amount,budget_period,status,starts_at,ends_at,owner_email,approval_status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,'not_required',?,?)`)
      .run(name, b.channel, text(b.objective, 60) || 'lead_generation', text(b.service_key, 80), text(b.service_label, 160), JSON.stringify(locations),
        text(b.audience, 1000), landingPath(b.landing_path), budget, period, b.starts_at || null, b.ends_at || null, text((req.user || {}).email, 254), t, t);
    audit(req, 'created', 'campaign', r.lastInsertRowid, { channel: b.channel });
    res.status(201).json({ campaign: campaignOr404(r.lastInsertRowid) });
  }));

  // Campaign drafts from the AI. The AI proposes a name, objective and audience only. Every draft is created with
  // budget 0, status draft and approval pending, so nothing can be activated, spend money, publish or send until the
  // owner approves and sets a budget. If AI is off, paused or unusable, a plain template draft is made instead.
  const CAMPAIGN_OBJECTIVES = ['lead_generation', 'brand_awareness', 'retention', 'referral'];
  const DRAFT_SYSTEM = 'You draft marketing campaign setup for a cleaning and property-service company. Reply with JSON only, no prose. Never include prices, discounts, guarantees or claims about results.';
  const DRAFT_CLAIM = /\$\s*\d|\d\s*%|\bpercent\b|discount|guarantee/i;
  const parseDraft = (raw) => {
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    if (!m) return null;
    let j; try { j = JSON.parse(m[0]); } catch { return null; }
    const name = text(j.name, 160), audience = text(j.audience, 1000);
    if (!name) return null;
    // The prompt forbids prices, discounts and guarantees, but the model can still write one. A draft that does is
    // thrown away, so the template draft is used instead. The owner approves drafts, but none should carry a claim.
    if (DRAFT_CLAIM.test(name) || DRAFT_CLAIM.test(audience)) return null;
    return { name, audience, objective: CAMPAIGN_OBJECTIVES.includes(j.objective) ? j.objective : 'lead_generation' };
  };
  const templateDraft = (service, channel, locations) => {
    const where = locations[0] ? ` in ${locations[0]}` : '';
    return { name: text(`${service}${where} (${channel.replace(/_/g, ' ')})`, 160), objective: 'lead_generation',
      audience: text(`Homeowners and property managers${where ? ' ' + where.trim() : ''} looking for ${service.toLowerCase()}.`, 1000) };
  };
  app.post('/api/admin/marketing/campaigns/generate', auth, async (req, res) => {
    try {
      const b = req.body || {};
      const service = text(b.service_label, 160);
      if (!service) return res.status(400).json({ error: 'Service is required' });
      if (!CHANNELS.includes(b.channel)) return res.status(400).json({ error: 'Unsupported channel' });
      const locations = Array.isArray(b.target_locations) ? b.target_locations.map(x => text(x, 100)).filter(Boolean).slice(0, 30) : [];
      let draft = null, source = 'template';
      const spendOk = !app.locals.aiSpendOk || app.locals.aiSpendOk();
      if (app.locals.aiOn && app.locals.aiOn() && app.locals.aiCall && spendOk) {
        try {
          const raw = await app.locals.aiCall([{ role: 'user', content: `Service: ${service}\nChannel: ${b.channel}\nLocations: ${locations.join(', ') || 'not set'}\n\nReturn JSON with keys: name (under 60 characters), objective (one of ${CAMPAIGN_OBJECTIVES.join(', ')}), audience (one or two sentences).` }], DRAFT_SYSTEM, 300);
          draft = parseDraft(raw);
          if (draft) source = 'ai';
        } catch (e) { console.error('campaign draft AI failed', e.message); }
      }
      if (!draft) draft = templateDraft(service, b.channel, locations);
      const t = now();
      const r = db.prepare(`INSERT INTO marketing_campaigns(name,channel,objective,service_key,service_label,target_locations,audience,landing_path,budget_amount,budget_period,status,starts_at,ends_at,owner_email,approval_status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,0,'monthly','draft',NULL,NULL,?,'pending_owner',?,?)`)
        .run(draft.name, b.channel, draft.objective, text(b.service_key, 80), service, JSON.stringify(locations), draft.audience,
          landingPath(b.landing_path), text((req.user || {}).email, 254), t, t);
      audit(req, 'generated draft', 'campaign', r.lastInsertRowid, { channel: b.channel, source });
      res.status(201).json({ campaign: campaignOr404(r.lastInsertRowid), source, note: 'Draft only. Budget is $0 and approval is pending. The owner approves and sets a budget before anything can run.' });
    } catch (e) {
      console.error('marketing:', e.message);
      res.status(500).json({ error: 'Marketing request failed.' });
    }
  });

  // Editable details only. Status, approval and budget have their own owner-only routes below.
  app.patch('/api/admin/marketing/campaigns/:id', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const c = id && campaignOr404(id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const b = req.body || {};
    if ('status' in b || 'approval_status' in b || 'budget_amount' in b) return res.status(400).json({ error: 'Use the status, approval or budget actions for those fields.' });
    const sets = [], vals = [];
    const fields = { name: 160, objective: 60, service_key: 80, service_label: 160, audience: 1000, landing_path: 300 };
    for (const [k, max] of Object.entries(fields)) {
      if (b[k] === undefined) continue;
      sets.push(`${k}=?`); vals.push(k === 'landing_path' ? landingPath(b[k]) : text(b[k], max));
    }
    if (b.budget_period !== undefined) { if (!BUDGET_PERIODS.includes(b.budget_period)) return res.status(400).json({ error: 'Unsupported budget period' }); sets.push('budget_period=?'); vals.push(b.budget_period); }
    if (b.starts_at !== undefined) { if (b.starts_at && !isDate(b.starts_at)) return res.status(400).json({ error: 'Start date must be YYYY-MM-DD' }); sets.push('starts_at=?'); vals.push(b.starts_at || null); }
    if (b.ends_at !== undefined) { if (b.ends_at && !isDate(b.ends_at)) return res.status(400).json({ error: 'End date must be YYYY-MM-DD' }); sets.push('ends_at=?'); vals.push(b.ends_at || null); }
    if (b.target_locations !== undefined) { sets.push('target_locations=?'); vals.push(JSON.stringify(Array.isArray(b.target_locations) ? b.target_locations.map(x => text(x, 100)).filter(Boolean).slice(0, 30) : [])); }
    if (!sets.length) return res.status(400).json({ error: 'No editable fields supplied' });
    sets.push('updated_at=?'); vals.push(now());
    db.prepare(`UPDATE marketing_campaigns SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
    audit(req, 'updated', 'campaign', id, { fields: sets.map(s => s.split('=')[0]) });
    res.json({ campaign: campaignOr404(id) });
  }));

  // Owner only: changing the budget. Budget changes are recorded with the old and new values.
  app.post('/api/admin/marketing/campaigns/:id/budget', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const c = id && campaignOr404(id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const amount = requiredAmount((req.body || {}).budget_amount);
    if (amount === null) return res.status(400).json({ error: 'Budget must be a non-negative number' });
    db.prepare('UPDATE marketing_campaigns SET budget_amount=?, updated_at=? WHERE id=?').run(amount, now(), id);
    audit(req, 'budget changed', 'campaign', id, { from: c.budget_amount, to: amount });
    res.json({ campaign: campaignOr404(id) });
  }));

  // Owner only: approval is required before a campaign can be activated.
  app.post('/api/admin/marketing/campaigns/:id/approve', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    if (!id || !campaignOr404(id)) return res.status(404).json({ error: 'Campaign not found' });
    db.prepare("UPDATE marketing_campaigns SET approval_status='approved', updated_at=? WHERE id=?").run(now(), id);
    audit(req, 'approved', 'campaign', id, {});
    res.json({ campaign: campaignOr404(id) });
  }));

  // Owner only. This sets Bright Clean's internal status. It does not start, pause or change any ad account.
  app.post('/api/admin/marketing/campaigns/:id/status', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const c = id && campaignOr404(id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    // A campaign linked to Google Ads takes its status from Google. A local change would be overwritten by the next sync.
    if (c.provider_campaign_id) return res.status(409).json({ error: 'This campaign is linked to Google Ads. Its status is set in Google Ads and shows here from the last sync.' });
    const next = (req.body || {}).status;
    if (!CAMPAIGN_STATUSES.includes(next)) return res.status(400).json({ error: 'Unsupported status' });
    if (next === 'active' && (c.approval_status !== 'approved' || !(c.budget_amount > 0))) {
      return res.status(409).json({ error: 'A campaign needs approval and a budget above zero before it can be activated.' });
    }
    db.prepare('UPDATE marketing_campaigns SET status=?, updated_at=? WHERE id=?').run(next, now(), id);
    audit(req, 'status changed', 'campaign', id, { from: c.status, to: next });
    res.json({ campaign: campaignOr404(id), note: 'Internal status only. No ad account was changed.' });
  }));

  app.get('/api/admin/marketing/leads', auth, (req, res) => handle(res, () => {
    const p = page(req.query);
    const total = db.prepare('SELECT COUNT(*) n FROM marketing_attribution').get().n;
    const rows = db.prepare(`SELECT l.id, l.kind, l.contact_name, l.company, l.status, l.origin, l.created_at,
        a.first_source, a.first_medium, a.first_campaign, a.first_campaign_id, a.first_touch_at,
        a.latest_source, a.latest_campaign, a.latest_campaign_id, a.latest_touch_at
      FROM marketing_attribution a JOIN leads l ON l.id=a.lead_id ORDER BY l.created_at DESC LIMIT ? OFFSET ?`).all(p.limit, p.offset);
    res.json({ leads: rows, total, limit: p.limit, offset: p.offset });
  }));

  // Attribution detail for one lead (for the Lead Portal detail panel). Contact fields are not included.
  // Files attached to a lead. Stored in the shared upload folder under a random name; the original name is kept.
  const leadFileUpload = upload ? [upload.array('files', 8)] : [];
  const leadExists = (id) => !!(id && db.prepare('SELECT 1 FROM leads WHERE id=?').get(id));
  app.get('/api/admin/marketing/leads/:id/files', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    if (!leadExists(id)) return res.status(404).json({ error: 'Lead not found' });
    res.json({ files: db.prepare('SELECT id, original_name, size, uploaded_by, created_at FROM lead_files WHERE lead_id=? ORDER BY id DESC').all(id) });
  }));
  app.post('/api/admin/marketing/leads/:id/files', auth, ...leadFileUpload, (req, res) => {
    const drop = () => { for (const f of req.files || []) { try { fs.unlinkSync(f.path); } catch (e) { /* already gone */ } } };
    const id = positiveId(req.params.id);
    if (!leadExists(id)) { drop(); return res.status(404).json({ error: 'Lead not found' }); }
    if (!upload) return res.status(503).json({ error: 'File uploads are not available.' });
    if (!(req.files || []).length) return res.status(400).json({ error: 'Choose at least one file.' });
    const t = new Date().toISOString();
    const ins = db.prepare('INSERT INTO lead_files(lead_id, file, original_name, size, uploaded_by, created_at) VALUES(?,?,?,?,?,?)');
    for (const f of req.files) ins.run(id, f.filename, clean(f.originalname, 200), f.size, clean((req.user || {}).email, 254), t);
    res.status(201).json({ saved: req.files.length });
  });
  app.get('/api/admin/marketing/leads/:id/files/:fid', auth, (req, res) => {
    const id = positiveId(req.params.id), fid = positiveId(req.params.fid);
    const row = id && fid && uploadDir ? db.prepare('SELECT file, original_name FROM lead_files WHERE id=? AND lead_id=?').get(fid, id) : null;
    const full = row ? path.join(uploadDir, path.basename(row.file)) : null;
    if (!full || !fs.existsSync(full)) return res.status(404).json({ error: 'File not found' });
    res.download(full, row.original_name);
  });

  // Lead detail for the attribution screen: history, quotes and contracts. Reads existing records only.
  app.get('/api/admin/marketing/leads/:id/detail', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const lead = id ? db.prepare('SELECT id, kind, contact_name, company, status, address, created_at FROM leads WHERE id=?').get(id) : null;
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json({
      lead,
      activity: db.prepare('SELECT id, kind, summary, detail, actor, created_at FROM lead_activity WHERE lead_id=? ORDER BY created_at DESC, id DESC LIMIT 100').all(id),
      quotes: db.prepare('SELECT id, project_name, status, proposal_total, created_at FROM estimates WHERE lead_id=? ORDER BY id DESC').all(id),
      contracts: db.prepare('SELECT c.id, c.title, c.status, c.signature_status, c.value, c.created_at FROM contracts c JOIN estimates e ON e.id=c.estimate_id WHERE e.lead_id=? ORDER BY c.id DESC').all(id),
    });
  }));

  // AI draft for a post or an improved local page. Returns text for a person to review; saves nothing.
  app.post('/api/admin/marketing/ai/draft', auth, async (req, res) => {
    const b = req.body || {};
    if (typeof app.locals.aiCall !== 'function') return res.status(503).json({ error: 'AI is off: add ANTHROPIC_API_KEY in Render to turn it on.' });
    const kind = b.kind === 'location_page' ? 'location_page' : 'content';
    const brief = clean(b.brief, 3000), title = clean(b.title, 200), metaIn = clean(b.meta_description, 400), bodyIn = clean(b.body, 8000), area = clean(b.area, 200);
    if (kind === 'content' && brief.length < 10) return res.status(400).json({ error: 'Describe what the post should say: the offer, proof points or instructions.' });
    if (kind === 'location_page' && !bodyIn) return res.status(400).json({ error: 'The page needs text before it can be improved. Write a draft first.' });
    const task = kind === 'content'
      ? `Write one ${clean(b.asset, 80) || 'social post'} for Bright Cleaning Sev Inc.\nGoal: ${clean(b.objective, 120) || 'generate quote requests'}\nLocation: ${clean(b.location, 120) || 'Des Moines, Iowa'}\nOffer, proof points or instructions from staff:\n${brief}`
      : `Improve this local service page for ${area || 'the service area'}. Keep every fact; make it clearer and more specific.\nCurrent title: ${title}\nCurrent meta description: ${metaIn}\nCurrent body:\n${bodyIn}`;
    const system = 'You write marketing copy for Bright Cleaning Sev Inc., a cleaning company in Iowa. Use only facts in the input. Never state a price, a guarantee, a license, insurance, certification, award, "best", "#1", "cheapest" or "lowest price", and never a number that is not in the input. Return ONLY JSON: {"title":"","body":"","meta_description":""}.';
    try {
      const out = String(await app.locals.aiCall([{ role: 'user', content: task }], system, 1200) || '');
      const found = out.match(/\{[\s\S]*\}/);
      let j = {};
      try { j = found ? JSON.parse(found[0]) : {}; } catch { j = {}; }
      const draft = { title: clean(j.title, 200), body: clean(j.body, 8000).trim(), meta_description: clean(j.meta_description, 400) };
      if (!draft.body) return res.status(502).json({ error: 'The AI returned no text. Try again with more detail.' });
      res.json({ draft });
    } catch (e) { res.status(e.code === 'AI_OFF' ? 503 : 502).json({ error: e.message }); }
  });


  app.get('/api/admin/marketing/leads/:id/attribution', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const a = id && db.prepare('SELECT * FROM marketing_attribution WHERE lead_id=?').get(id);
    if (!a) return res.status(404).json({ error: 'No attribution recorded for this lead' });
    const touches = db.prepare('SELECT event_type,source,medium,campaign_name,landing_path,referrer,occurred_at FROM marketing_touchpoints WHERE lead_id=? ORDER BY occurred_at, id').all(id);
    res.json({ attribution: a, touchpoints: touches, model: a.attribution_model });
  }));

  app.get('/api/admin/marketing/campaigns/:id/metrics', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const c = id && campaignOr404(id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const spend = db.prepare('SELECT COALESCE(SUM(amount),0) amount FROM marketing_spend WHERE campaign_id=?').get(id).amount;
    const attributed = db.prepare('SELECT COUNT(DISTINCT lead_id) n FROM marketing_attribution WHERE first_campaign_id=?').get(id).n;
    const statuses = db.prepare('SELECT l.status, COUNT(DISTINCT l.id) count FROM marketing_attribution a JOIN leads l ON l.id=a.lead_id WHERE a.first_campaign_id=? GROUP BY l.status').all(id);
    // Cost per lead uses the same qualified definition as the rest of the marketing reports. Null when there is nothing to divide by.
    const qualified = statuses.filter(s => QUALIFIED_STATUSES.includes(s.status)).reduce((n, s) => n + s.count, 0);
    const won = statuses.filter(s => s.status === 'Won').reduce((n, s) => n + s.count, 0);
    const per = (n) => (n > 0 ? Math.round((spend / n) * 100) / 100 : null);
    res.json({ campaign: c, spend, attributed_leads: attributed, qualified_leads: qualified, won_leads: won,
      cost_per_attributed_lead: per(attributed), cost_per_qualified_lead: per(qualified),
      statuses, attribution_model: 'first_touch', financials: 'not_reconciled' });
  }));

  // All campaigns side by side, with the same definitions as the per-campaign metrics. Each attributed lead has one
  // first-touch campaign, so the totals do not double count. Spend with no campaign is reported apart, not in totals.
  app.get('/api/admin/marketing/results', auth, (req, res) => handle(res, () => {
    const q = QUALIFIED_STATUSES.map(() => '?').join(',');
    const rows = db.prepare(`SELECT c.id, c.name, c.channel, c.status,
        (SELECT SUM(s.amount) FROM marketing_spend s WHERE s.campaign_id=c.id) spend,
        (SELECT COUNT(DISTINCT a.lead_id) FROM marketing_attribution a WHERE a.first_campaign_id=c.id) attributed,
        (SELECT COUNT(DISTINCT a.lead_id) FROM marketing_attribution a JOIN leads l ON l.id=a.lead_id WHERE a.first_campaign_id=c.id AND l.status IN (${q})) qualified,
        (SELECT COUNT(DISTINCT a.lead_id) FROM marketing_attribution a JOIN leads l ON l.id=a.lead_id WHERE a.first_campaign_id=c.id AND l.status='Won') won
      FROM marketing_campaigns c ORDER BY c.id DESC`).all(...QUALIFIED_STATUSES);
    // Null spend means no synced or imported spend exists for the campaign: show a dash, not zero.
    const per = (n, s) => (n > 0 && s != null ? Math.round((s / n) * 100) / 100 : null);
    // Revenue for ROI and gross profit is fully paid invoices (same basis as Autopilot ROAS). revenue_paid is cash received, kept for the Collected revenue figure.
    const fin = financialsByCampaign(db);
    const paidInv = paidInvoiceRevenueByCampaign(db);
    const roiOf = (spend, revenue, cost) => (spend > 0 && revenue > 0 ? Math.round((((revenue - cost) - spend) / spend) * 1000) / 10 : null);
    const campaigns = rows.map(r => {
      const f = fin.get(r.id) || { revenue_paid: 0, direct_cost: 0 };
      const paid = paidInv == null ? null : Math.round((paidInv.get(r.id) || 0) * 100) / 100;
      const reconciled = r.spend > 0 && paid > 0;
      return { ...r, cost_per_attributed_lead: per(r.attributed, r.spend), cost_per_qualified_lead: per(r.qualified, r.spend),
        revenue_paid: f.revenue_paid, paid_invoice_revenue: paid, direct_cost: f.direct_cost,
        gross_profit: reconciled ? Math.round((paid - f.direct_cost) * 100) / 100 : null,
        roi_pct: roiOf(r.spend, paid || 0, f.direct_cost) };
    });
    const sum = campaigns.reduce((t, c) => ({ spend: t.spend + c.spend, attributed: t.attributed + c.attributed, qualified: t.qualified + c.qualified, won: t.won + c.won,
      revenue_paid: t.revenue_paid + c.revenue_paid, paid_invoice_revenue: t.paid_invoice_revenue + (c.paid_invoice_revenue || 0), direct_cost: t.direct_cost + c.direct_cost }), { spend: 0, attributed: 0, qualified: 0, won: 0, revenue_paid: 0, paid_invoice_revenue: 0, direct_cost: 0 });
    sum.revenue_paid = Math.round(sum.revenue_paid * 100) / 100;
    sum.paid_invoice_revenue = paidInv == null ? null : Math.round(sum.paid_invoice_revenue * 100) / 100;
    sum.direct_cost = Math.round(sum.direct_cost * 100) / 100;
    res.json({
      campaigns,
      total: { ...sum, cost_per_attributed_lead: per(sum.attributed, sum.spend), cost_per_qualified_lead: per(sum.qualified, sum.spend),
        gross_profit: sum.paid_invoice_revenue > 0 && sum.spend > 0 ? Math.round((sum.paid_invoice_revenue - sum.direct_cost) * 100) / 100 : null,
        roi_pct: roiOf(sum.spend, sum.paid_invoice_revenue || 0, sum.direct_cost) },
      definitions: {
        spend: 'Imported provider spend recorded against the campaign.',
        attributed: 'Leads whose first touch carries this campaign.',
        qualified: 'Attributed leads whose lead status is ' + QUALIFIED_STATUSES.join(', ') + '.',
        cost_per_lead: 'Spend divided by the lead count. Null when there is nothing to divide by.',
        revenue_paid: 'Payments received on invoices for leads from this campaign (cash collected, including partial payments).',
        paid_invoice_revenue: 'Fully paid invoices on jobs from leads whose first touch is this campaign. Same basis as Autopilot ROAS. Null when this database has no invoice amounts.',
        direct_cost: 'Costs recorded on the projects of those leads.',
        gross_profit: 'Paid invoice revenue minus direct cost. Shown only when the campaign has spend and paid invoices.',
        roi_pct: '(Gross profit minus spend) divided by spend, as a percentage. Shown only when the campaign has spend and paid invoices.',
      },
      attribution_model: 'first_touch', attribution_window_days: ATTRIBUTION_WINDOW_DAYS, financials: 'paid_basis',
    });
  }));

  app.get('/api/admin/marketing/content', auth, (req, res) => handle(res, () => {
    const p = page(req.query);
    res.json({ content: db.prepare('SELECT * FROM marketing_content ORDER BY COALESCE(scheduled_at,created_at) DESC LIMIT ? OFFSET ?').all(p.limit, p.offset) });
  }));

  app.post('/api/admin/marketing/content', auth, (req, res) => handle(res, () => {
    const b = req.body || {};
    const title = text(b.title, 180), body = clean(b.body, 20000).trim();
    if (!title || !body) return res.status(400).json({ error: 'Title and body are required' });
    const campaignId = b.campaign_id == null || b.campaign_id === '' ? null : positiveId(b.campaign_id);
    if (b.campaign_id && (!campaignId || !campaignOr404(campaignId))) return res.status(400).json({ error: 'Campaign not found' });
    if (b.scheduled_at && Number.isNaN(Date.parse(b.scheduled_at))) return res.status(400).json({ error: 'Scheduled time is not a valid date' });
    const t = now();
    const r = db.prepare('INSERT INTO marketing_content(campaign_id,title,content_type,channel,body,status,scheduled_at,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(campaignId, title, text(b.content_type, 50) || 'social_post', text(b.channel, 50) || 'facebook', body, 'draft', b.scheduled_at || null, text((req.user || {}).email, 254), t, t);
    audit(req, 'created', 'content', r.lastInsertRowid, {});
    res.status(201).json({ content: db.prepare('SELECT * FROM marketing_content WHERE id=?').get(r.lastInsertRowid) });
  }));

  // Reschedule a content item. Published items cannot move. Nothing is sent by changing a time.
  app.patch('/api/admin/marketing/content/:id', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const row = id ? db.prepare('SELECT * FROM marketing_content WHERE id=?').get(id) : null;
    if (!row) return res.status(404).json({ error: 'Content not found' });
    if (row.status === 'published') return res.status(409).json({ error: 'Published content cannot be rescheduled' });
    const b = req.body || {};
    if (b.scheduled_at === undefined) return res.status(400).json({ error: 'Give a scheduled time' });
    const when = b.scheduled_at === null || b.scheduled_at === '' ? null : String(b.scheduled_at);
    if (when && Number.isNaN(Date.parse(when))) return res.status(400).json({ error: 'Scheduled time is not a valid date' });
    db.prepare('UPDATE marketing_content SET scheduled_at=?, updated_at=? WHERE id=?').run(when, now(), id);
    audit(req, 'rescheduled', 'content', id, { scheduled_at: when });
    res.json({ content: db.prepare('SELECT * FROM marketing_content WHERE id=?').get(id) });
  }));

  // Copies a content item as a new, unscheduled draft. The copy is never approved or sent automatically.
  app.post('/api/admin/marketing/content/:id/duplicate', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const row = id ? db.prepare('SELECT * FROM marketing_content WHERE id=?').get(id) : null;
    if (!row) return res.status(404).json({ error: 'Content not found' });
    const t = now();
    const r = db.prepare('INSERT INTO marketing_content(campaign_id,title,content_type,channel,body,status,scheduled_at,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(row.campaign_id, text(row.title + ' (copy)', 180), row.content_type, row.channel, row.body, 'draft', null, text((req.user || {}).email, 254), t, t);
    audit(req, 'duplicated', 'content', r.lastInsertRowid, { from: id });
    res.status(201).json({ content: db.prepare('SELECT * FROM marketing_content WHERE id=?').get(r.lastInsertRowid) });
  }));

  // Owner only: approval of content. Nothing is published from here; publishing is not built.
  app.post('/api/admin/marketing/content/:id/approve', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    if (!id || !db.prepare('SELECT id FROM marketing_content WHERE id=?').get(id)) return res.status(404).json({ error: 'Content not found' });
    db.prepare("UPDATE marketing_content SET status='approved', approved_by=?, updated_at=? WHERE id=?").run(text((req.user || {}).email, 254), now(), id);
    audit(req, 'approved', 'content', id, {});
    res.json({ content: db.prepare('SELECT * FROM marketing_content WHERE id=?').get(id) });
  }));

  // Spend import. Each row must name an existing campaign. Re-importing the same row is ignored (idempotent).
  app.post('/api/admin/marketing/spend/import', auth, (req, res) => handle(res, () => {
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length || rows.length > 1000) return res.status(400).json({ error: 'Provide 1 to 1000 spend rows' });
    const provider = text(b.provider, 40);
    if (!provider) return res.status(400).json({ error: 'Provider is required' });
    const batch = text(b.import_batch, 100) || crypto.randomBytes(6).toString('hex');
    const insert = db.prepare('INSERT OR IGNORE INTO marketing_spend(campaign_id,provider,spend_date,amount,currency,provider_record_id,import_batch,created_at) VALUES(?,?,?,?,?,?,?,?)');
    let inserted = 0;
    // Every row is checked before anything is written, so one bad row imports nothing.
    const checked = [];
    for (let i = 0; i < rows.length; i++) {
      const x = rows[i] || {};
      const campaignId = positiveId(x.campaign_id);
      const amount = requiredAmount(x.amount);
      let problem = null;
      if (!campaignId || !campaignOr404(campaignId)) problem = 'campaign not found';
      else if (amount === null) problem = 'amount must be a non-negative number';
      else if (!isDate(x.spend_date)) problem = 'date must be YYYY-MM-DD';
      // The provider record ID is what makes a re-import safe. Without it, SQLite would not treat the row as a duplicate.
      const recordId = text(x.provider_record_id, 180);
      if (!problem && !recordId) problem = 'provider record ID is required so re-imports are not counted twice';
      if (problem) return res.status(400).json({ error: `Row ${i + 1}: ${problem}. Nothing was imported.` });
      checked.push({ campaignId, amount, date: x.spend_date, currency: text(x.currency, 3) || 'USD', recordId });
    }
    db.transaction(() => {
      for (const r of checked) inserted += insert.run(r.campaignId, provider, r.date, r.amount, r.currency, r.recordId, batch, now()).changes;
    })();
    audit(req, 'imported', 'spend', null, { provider, rows: rows.length, inserted });
    res.json({ received: rows.length, inserted, duplicates_ignored: rows.length - inserted, import_batch: batch });
  }));

  // Owner only: unresolved lifecycle events. These are never attached to a lead by guessing.
  app.get('/api/admin/marketing/events/exceptions', auth, (req, res) => handle(res, () => {
    const p = page(req.query);
    res.json({ events: db.prepare('SELECT id,event_type,source_module,source_record_id,value_amount,occurred_at FROM marketing_events WHERE lead_id IS NULL ORDER BY id DESC LIMIT ? OFFSET ?').all(p.limit, p.offset) });
  }));

  // Connection metadata only. No provider is connected in this release, so the list is empty.
  app.get('/api/admin/marketing/connections', auth, (req, res) => handle(res, () => {
    res.json({ connections: db.prepare('SELECT id,provider,account_label,status,last_sync_at,last_error FROM marketing_connections ORDER BY provider').all() });
  }));


  // AI Autopilot operations center. This first operational layer audits live marketing records and
  // creates actionable, idempotent work items. It never publishes, spends, emails, or changes CRM status.
  app.get('/api/admin/marketing/autopilot/overview', auth, (req, res) => handle(res, () => {
    const crm = db.prepare('SELECT COUNT(*) n FROM leads').get().n;
    const attributed = db.prepare('SELECT COUNT(*) n FROM marketing_attribution WHERE first_campaign_id IS NOT NULL').get().n;
    const campaigns = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='draft' THEN 1 ELSE 0 END) drafts, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) active FROM marketing_campaigns").get();
    const content = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='draft' THEN 1 ELSE 0 END) drafts, SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) approved FROM marketing_content").get();
    const connections = db.prepare("SELECT provider,status,last_sync_at,last_error FROM marketing_connections ORDER BY provider").all();
    const tasks = db.prepare("SELECT id,job_type,payload_json,status,attempts,available_at,last_error,created_at,updated_at FROM marketing_jobs WHERE job_type LIKE 'autopilot:%' ORDER BY CASE status WHEN 'queued' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, id DESC LIMIT 100").all();
    const openTasks = tasks.filter(x => x.status === 'queued' || x.status === 'running').length;
    res.json({
      business: { crm_leads: crm, attributed_leads: attributed, unattributed_leads: Math.max(0, crm-attributed) },
      campaigns: campaigns || { total:0, drafts:0, active:0 }, content: content || { total:0, drafts:0, approved:0 },
      connections, tasks: tasks.map(x => ({...x, payload: (()=>{try{return JSON.parse(x.payload_json||'{}')}catch{return {}}})()})),
      controls: { autopilot_mode: 'supervised', external_execution_enabled: false, ai_provider_configured: Boolean(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY), note: 'Analysis and task creation are available. External publishing, ad spend and outbound email remain disabled until provider authorization and owner approval.' },
      open_tasks: openTasks
    });
  }));

  // Daily content proposals. Reads the last 30 days of requests, compares 14-day windows per service, and saves a few
  // draft posts for the owner. Drafts only: they are stored as marketing_content with status draft and are never
  // published. Draft text names the service and the website, and carries no prices, discounts, guarantees or results.
  const LEAD_GOAL_30D = 20; // default monthly request goal; the owner sets the real target
  const PROPOSAL_BY = 'system (daily proposal)';
  const PROPOSAL_MAX = 3;
  const proposeContent = (t) => {
    const nowMs = Date.parse(t);
    const back = (n) => new Date(nowMs - n * 24 * 60 * 60 * 1000).toISOString();
    const byService = db.prepare(`SELECT COALESCE(NULLIF(TRIM(service),''),'Unspecified') svc, COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? AND created_at<? GROUP BY svc`);
    const recent = Object.fromEntries(byService.all(back(14), t).map(r => [r.svc, r.n]));
    const prior = Object.fromEntries(byService.all(back(28), back(14)).map(r => [r.svc, r.n]));
    const total30 = db.prepare("SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=?").get(back(30)).n;
    const candidates = [];
    for (const s of new Set([...Object.keys(recent), ...Object.keys(prior)])) {
      if (s === 'Unspecified') continue;
      const r = recent[s] || 0, p = prior[s] || 0;
      if (p >= 2 && r === 0) candidates.push({ svc: s, angle: 'restart', score: p, why: `${s}: ${p} request(s) in the 14 days before that, none in the last 14 days.` });
      else if (r >= 3 && r > p) candidates.push({ svc: s, angle: 'reinforce', score: r - p, why: `${s}: requests rose from ${p} to ${r} over the last 14 days.` });
    }
    candidates.sort((a, b) => b.score - a.score);
    const picks = candidates.slice(0, PROPOSAL_MAX);
    if (total30 < LEAD_GOAL_30D) {
      const top = Object.entries(recent).sort((a, b) => b[1] - a[1]).find(([k]) => k !== 'Unspecified');
      picks.push({ svc: top ? top[0] : null, angle: 'general', score: 0, why: `Only ${total30} request(s) in the last 30 days against a default goal of ${LEAD_GOAL_30D}.` });
    }
    const seen = db.prepare("SELECT 1 FROM marketing_content WHERE created_by=? AND title=? AND created_at>=? LIMIT 1");
    const insert = db.prepare("INSERT INTO marketing_content(campaign_id,title,content_type,channel,body,status,scheduled_at,created_by,created_at,updated_at) VALUES(NULL,?,'social_post','google_business_profile',?,'draft',NULL,?,?,?)");
    const since = back(7);
    const drafts = [], reasons = [];
    for (const p of picks.slice(0, PROPOSAL_MAX)) {
      const label = p.svc || 'Bright Clean';
      const title = p.angle === 'general' ? 'Bright Clean: request a quote' : `${label}: ${p.angle === 'restart' ? 'bring back requests' : 'show the work'}`;
      if (seen.get(PROPOSAL_BY, title, since)) continue;
      const body = p.angle === 'general'
        ? 'Bright Clean cleans homes and businesses across the Des Moines metro. Request a quote at brightclean.net.'
        : `Looking for ${label.toLowerCase()} in the Des Moines metro? Request a quote at brightclean.net.`;
      drafts.push(Number(insert.run(title, body, PROPOSAL_BY, t, t).lastInsertRowid));
      reasons.push(p.why);
    }
    return { drafts, reasons, total30 };
  };

  // One review run: the owner's button and the daily job both use this. It only creates review tasks and draft content; it sends and spends nothing.
  const runAnalysis = (req) => {
    const t = now();
    const crm = db.prepare('SELECT COUNT(*) n FROM leads').get().n;
    const attributed = db.prepare('SELECT COUNT(*) n FROM marketing_attribution WHERE first_campaign_id IS NOT NULL').get().n;
    const campaigns = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='draft' AND approval_status<>'approved' THEN 1 ELSE 0 END) drafts, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) active FROM marketing_campaigns").get();
    const contentDrafts = db.prepare("SELECT COUNT(*) n FROM marketing_content WHERE status='draft' AND (created_by IS NULL OR created_by<>?)").get(PROPOSAL_BY).n;
    const proposal = proposeContent(t);
    const connections = db.prepare("SELECT COUNT(*) n FROM marketing_connections WHERE status='connected'").get().n;
    const recommendations = [];
    // Every recommendation carries its evidence: the data source, when it was analysed, the counted figures, and whether those
    // figures are verified (counted from stored records) or derived. Nothing here is a forecast.
    const ev = (source, figures, kind = 'verified') => ({ data_source: source, analysed_at: t, kind, figures });
    if (crm > attributed) recommendations.push({type:'attribution_review',title:'Review unattributed CRM leads',description:`${crm-attributed} CRM lead(s) have no first-touch campaign attribution. Review phone, referral, website and portal intake mappings.`,priority:'high',route:'/admin#leads',
      evidence: ev('CRM leads and marketing attribution', [{label:'CRM leads',value:crm},{label:'Attributed to a campaign',value:attributed},{label:'Without a campaign',value:crm-attributed}])});
    if (Number(campaigns.drafts||0)>0) recommendations.push({type:'campaign_approval',title:'Review campaign drafts',description:`${campaigns.drafts} campaign draft(s) need owner review before activation.`,priority:'high',route:'/admin/marketing',
      evidence: ev('Marketing campaigns', [{label:'Drafts awaiting approval',value:Number(campaigns.drafts)}])});
    if (contentDrafts>0) recommendations.push({type:'content_review',title:'Review creative drafts',description:`${contentDrafts} content item(s) are still drafts and are not publishable.`,priority:'medium',route:'/admin/marketing',
      evidence: ev('Marketing content records', [{label:'Content drafts',value:contentDrafts}])});
    if (proposal.drafts.length) recommendations.push({type:'content_proposal',title:`Review ${proposal.drafts.length} content draft(s) from today's data`,description:proposal.reasons.join(' ')+' Drafts are saved for review and are not published.',priority:'medium',route:'/admin/marketing',content_ids:proposal.drafts,
      evidence: ev('Records analysed for content proposals', [{label:'Drafts saved',value:proposal.drafts.length}], 'derived')});
    if (connections===0) recommendations.push({type:'provider_setup',title:'Connect marketing providers',description:'No marketing provider connection is verified. Connect authorized accounts before scheduling ads or social publishing.',priority:'high',route:'/admin/marketing',
      evidence: ev('Marketing provider connections', [{label:'Verified connections',value:connections}])});
    if (!recommendations.length) recommendations.push({type:'performance_review',title:'Review campaign performance',description:'No immediate setup gaps were found in the current marketing records. Review qualified leads and downstream outcomes before increasing spend.',priority:'medium',route:'/admin/marketing',
      evidence: ev('CRM leads and marketing attribution', [{label:'CRM leads',value:crm},{label:'Attributed to a campaign',value:attributed}])});
    // A task is created only when no open task of that type exists and none of that type was closed in the
    // last 7 days, so repeated runs do not pile up duplicates. Open tasks whose condition has cleared are resolved.
    const ALL_TYPES = ['attribution_review','campaign_approval','content_review','content_proposal','provider_setup','performance_review'];
    const wanted = new Set(recommendations.map(r => r.type));
    const openOf = db.prepare("SELECT 1 FROM marketing_jobs WHERE job_type=? AND status IN ('queued','running') LIMIT 1");
    const recentlyClosed = db.prepare("SELECT 1 FROM marketing_jobs WHERE job_type=? AND status IN ('completed','dismissed') AND updated_at>=? LIMIT 1");
    const since = new Date(Date.parse(t) - 7*24*60*60*1000).toISOString();
    const insert = db.prepare("INSERT INTO marketing_jobs(job_type,payload_json,status,attempts,available_at,idempotency_key,created_at,updated_at) VALUES(?,?,'queued',0,?,?,?,?)");
    const resolve = db.prepare("UPDATE marketing_jobs SET status='resolved',updated_at=? WHERE job_type=? AND status IN ('queued','running')");
    let created=0, resolved=0;
    db.transaction(()=>{
      for (const r of recommendations) {
        const jt = 'autopilot:'+r.type;
        if (openOf.get(jt) || recentlyClosed.get(jt, since)) continue;
        created += insert.run(jt, JSON.stringify(r), t, jt+':'+t, t, t).changes;
      }
      for (const type of ALL_TYPES) if (!wanted.has(type)) resolved += resolve.run(t, 'autopilot:'+type).changes;
    })();
    audit(req, 'analysis run', 'autopilot', null, { recommendations:recommendations.length, tasks_created:created, tasks_resolved:resolved });
    return { analyzed_at:t, recommendations, tasks_created:created, tasks_resolved:resolved, note:'This run analyzed existing Bright Clean marketing records. It did not send messages, publish content, alter ad accounts or spend money.' };
  };
  // Autopilot insights. Every figure comes from stored leads, attribution, spend and service-area records.
  // Leads are matched to a service area by its name, ZIP codes or cities appearing in the lead's address.
  const autopilotInsights = () => {
    const t = now();
    const back = n => new Date(Date.parse(t) - n * 864e5).toISOString();
    const day = n => back(n).slice(0, 10);
    const leadsIn = (from, to) => db.prepare("SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? AND created_at<?").get(from, to).n;
    const leads30 = leadsIn(back(30), t), prior30 = leadsIn(back(60), back(30));
    const byService = db.prepare("SELECT TRIM(service) svc, SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) recent, SUM(CASE WHEN created_at>=? AND created_at<? THEN 1 ELSE 0 END) prior FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? AND TRIM(COALESCE(service,''))<>'' GROUP BY TRIM(service)")
      .all(back(30), back(60), back(30), back(60));
    const pages = locationPages();
    const areas = db.prepare("SELECT * FROM marketing_service_areas WHERE status='active' ORDER BY name").all().map(a => {
      const terms = [...String(a.zip_codes || '').split(','), ...String(a.cities || '').split(','), a.name].map(s => s.trim()).filter(Boolean);
      const count = (from, to) => terms.length ? db.prepare(`SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? AND created_at<? AND (${terms.map(() => "lower(COALESCE(address,'')) LIKE ?").join(' OR ')})`).get(from, to, ...terms.map(x => '%' + x.toLowerCase() + '%')).n : 0;
      const slug = String(a.state || '').toLowerCase().replace(/\s+/g, '-');
      return { id: a.id, name: a.name, state: a.state, zip_codes: a.zip_codes, services: a.services, leads30: count(back(30), t), prior30: count(back(60), back(30)), page: pages.includes(slug + '.html') ? slug + '.html' : null };
    });
    // Revenue = fully paid invoices on jobs from leads a campaign first brought in. Null when the invoice columns are not in this database.
    const invCols = new Set(db.prepare('PRAGMA table_info(invoices)').all().map(r => r.name));
    const revenueSql = ['amount', 'status', 'project_id'].every(c => invCols.has(c))
      ? "(SELECT ROUND(COALESCE(SUM(x.amt),0),2) FROM (SELECT DISTINCT i.id, i.amount amt FROM invoices i JOIN projects p ON p.id=i.project_id JOIN contracts k ON k.id=p.contract_id JOIN estimates e ON e.id=k.estimate_id JOIN marketing_attribution a ON a.lead_id=e.lead_id WHERE a.first_campaign_id=c.id AND i.status='Paid') x)"
      : 'NULL';
    const campaigns = db.prepare(`SELECT c.id, c.name, c.channel, c.status, c.service_label,
        (SELECT COALESCE(SUM(s.amount),0) FROM marketing_spend s WHERE s.campaign_id=c.id AND s.spend_date>=?) spend30,
        (SELECT SUM(s.impressions) FROM marketing_spend s WHERE s.campaign_id=c.id AND s.spend_date>=?) impressions30,
        (SELECT SUM(s.clicks) FROM marketing_spend s WHERE s.campaign_id=c.id AND s.spend_date>=?) clicks30,
        (SELECT SUM(s.conversions) FROM marketing_spend s WHERE s.campaign_id=c.id AND s.spend_date>=?) conversions30,
        (SELECT COUNT(*) FROM marketing_attribution a WHERE a.first_campaign_id=c.id) leads,
        (SELECT COALESCE(SUM(s.amount),0) FROM marketing_spend s WHERE s.campaign_id=c.id) spend_all,
        ${revenueSql} revenue
      FROM marketing_campaigns c ORDER BY c.id`).all(day(30), day(30), day(30), day(30));
    // Ad platform totals for the window, from the synced campaign days. Null when no sync has stored any day.
    const adTotals = db.prepare('SELECT COUNT(*) days, COALESCE(SUM(amount),0) spend, COALESCE(SUM(impressions),0) impressions, COALESCE(SUM(clicks),0) clicks, COALESCE(SUM(conversions),0) conversions FROM marketing_spend WHERE spend_date>=? AND impressions IS NOT NULL').get(day(30));
    const crm = db.prepare('SELECT COUNT(*) n FROM leads').get().n;
    const attributed = db.prepare('SELECT COUNT(*) n FROM marketing_attribution WHERE first_campaign_id IS NOT NULL').get().n;
    const unattributed = Math.max(0, crm - attributed);
    const connections = db.prepare("SELECT provider,status FROM marketing_connections").all();
    const opportunities = [];
    byService.filter(s => s.recent >= 3 && s.recent > s.prior).forEach(s => opportunities.push({ key: 'service:' + s.svc, kind: 'expand_service', service: s.svc, area: null,
      title: s.prior ? `Expand ${s.svc}` : `New demand for ${s.svc}`, why: `${s.svc}: ${s.recent} request(s) in the last 30 days, up from ${s.prior} in the 30 days before.` }));
    areas.filter(a => a.leads30 > 0 && !a.page).forEach(a => opportunities.push({ key: 'page:' + a.id, kind: 'location_page', service: null, area: a.name,
      title: `Build a location page for ${a.name}`, why: `${a.leads30} request(s) in the last 30 days from ${a.name}, and no location page is published for its state.` }));
    areas.filter(a => a.leads30 === 0).forEach(a => opportunities.push({ key: 'quiet:' + a.id, kind: 'review_area', service: null, area: a.name,
      title: `Review targeting for ${a.name}`, why: `No requests from ${a.name} in the last 30 days.` }));
    campaigns.filter(c => c.spend30 > 0 && c.leads === 0).forEach(c => opportunities.push({ key: 'campaign:' + c.id, kind: 'review_campaign', service: c.service_label || null, area: null,
      title: `Review ${c.name}`, why: `${c.name} has $${Number(c.spend30).toFixed(2)} spend${c.impressions30 == null ? '' : `, ${Math.round(c.impressions30)} impressions`}${c.clicks30 == null ? '' : `, ${Math.round(c.clicks30)} clicks`}${c.conversions30 == null ? '' : ` and ${Math.round(c.conversions30)} conversions`} in the last 30 days, and no attributed leads.` }));
    // Cost per click against the account's own average, from the synced clicks and spend. Only flags campaigns with enough clicks to judge.
    const accountCpc = adTotals.clicks > 0 ? adTotals.spend / adTotals.clicks : null;
    if (accountCpc) campaigns.filter(c => c.clicks30 >= 20 && c.spend30 / c.clicks30 > 1.5 * accountCpc).forEach(c => {
      const cpc = c.spend30 / c.clicks30;
      opportunities.push({ key: 'cpc:' + c.id, kind: 'review_cpc', service: c.service_label || null, area: null,
        title: `Lower the cost per click for ${c.name}`,
        why: `${c.name} pays $${cpc.toFixed(2)} per click over ${Math.round(c.clicks30)} clicks, against an account average of $${accountCpc.toFixed(2)}. Review its keywords, negative keywords, bids and ad schedule. No change is made automatically.` });
    });
    if (unattributed > 0) opportunities.push({ key: 'attribution', kind: 'attribution', service: null, area: null,
      title: 'Review unattributed leads', why: `${unattributed} CRM lead(s) have no campaign source yet.` });
    const history = db.prepare("SELECT actor, action, entity_type, entity_id, details_json, created_at FROM marketing_audit WHERE entity_type LIKE 'autopilot%' OR entity_type='marketing_brief' ORDER BY id DESC LIMIT 25").all();
    // Daily requests and spend for the trend chart, and lead sources for the learning panel. Dates are UTC days.
    const dayKeys = Array.from({ length: 30 }, (_, i) => day(29 - i));
    const dailyLeads = Object.fromEntries(db.prepare("SELECT substr(created_at,1,10) d, COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? GROUP BY d").all(day(29) + 'T00:00:00').map(r => [r.d, r.n]));
    const dailySpend = Object.fromEntries(db.prepare("SELECT spend_date d, SUM(amount) amt FROM marketing_spend WHERE spend_date>=? GROUP BY spend_date").all(day(29)).map(r => [r.d, Number(r.amt)]));
    const daily = dayKeys.map(d => ({ date: d, leads: dailyLeads[d] || 0, spend: dailySpend[d] || 0 }));
    const sources = db.prepare("SELECT COALESCE(NULLIF(TRIM(a.first_source),''),'Unknown') source, COUNT(*) n FROM marketing_attribution a JOIN leads l ON l.id=a.lead_id WHERE l.created_at>=? GROUP BY source ORDER BY n DESC LIMIT 8").all(back(30));
    // Intent score per recent lead (rules only, no model call). Ranked for follow-up.
    const intent = require('./lead-intent').scoreRecent(db, { days: 30, limit: 50 });
    // Speed to lead from the lead history. The 60-minute target is a placeholder until the owner sets it.
    const speed = require('./speed-to-lead').speedToLead(db, { days: 30, targetMinutes: 60 });
    // Most urgent first, so the cap of 8 never drops a campaign that is spending with no leads.
    const priority = { review_cpc: 0, review_campaign: 0, attribution: 1, expand_service: 2, location_page: 3, review_area: 4 };
    opportunities.sort((a, b) => (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9));
    return { window_days: 30, leads30, prior30, byService, areas, campaigns, ad_totals: adTotals.days ? { days: adTotals.days, spend: Math.round(adTotals.spend * 100) / 100, impressions: adTotals.impressions, clicks: adTotals.clicks, conversions: adTotals.conversions } : null, crm, attributed, unattributed, connections, opportunities: opportunities.slice(0, 8), history, daily, sources, intent, speed };
  };

  // A brief turns one opportunity into a structured campaign brief. Fields the data cannot support are left for the owner.
  const briefFrom = (o, ins) => {
    const area = o.area ? ins.areas.find(a => a.name === o.area) : null;
    const svcRecent = o.service ? (ins.byService.find(s => s.svc === o.service) || { recent: 0 }).recent : null;
    return {
      opportunity: o.title,
      objective: o.kind === 'expand_service' ? `Qualified ${o.service} requests` : o.kind === 'location_page' ? `A location page for ${o.area}` : 'Decide the next step on this item',
      service: o.service || null, location: o.area || 'Active service areas',
      landing_page: o.kind === 'location_page' ? 'New page to be created' : (area && area.page ? '/service-areas/' + area.page : 'Owner to choose'),
      evidence: [o.why], audience: 'Owner to confirm', budget: 'Owner sets the budget. None is suggested.',
      keywords: 'Owner to confirm. Search Console terms appear here once connected.',
      messaging: 'Owner to write. No prices, discounts or guarantees.', creative: 'Owner to choose images',
      success_metrics: [`Qualified requests in the next 30 days (last 30 days: ${svcRecent != null ? svcRecent : (area ? area.leads30 : ins.leads30)})`]
    };
  };

  app.get('/api/admin/marketing/autopilot/insights', auth, (req, res) => handle(res, () => res.json(autopilotInsights())));

  app.post('/api/admin/marketing/autopilot/briefs', auth, (req, res) => handle(res, () => {
    const key = text((req.body || {}).key, 60);
    const ins = autopilotInsights();
    const o = key && ins.opportunities.find(x => x.key === key);
    if (!o) return res.status(404).json({ error: 'That opportunity is no longer open. Refresh the screen.' });
    const brief = briefFrom(o, ins);
    const t = now();
    const r = db.prepare("INSERT INTO marketing_content(campaign_id,title,content_type,channel,body,status,scheduled_at,created_by,created_at,updated_at) VALUES(NULL,?,'campaign_brief','ai_studio',?,'draft',NULL,?,?,?)")
      .run(text(o.title, 200), JSON.stringify(brief), text((req.user || {}).email, 254), t, t);
    audit(req, 'brief created', 'marketing_brief', r.lastInsertRowid, { opportunity: key });
    res.status(201).json({ id: Number(r.lastInsertRowid), brief });
  }));

  app.get('/api/admin/marketing/autopilot/briefs', auth, (req, res) => handle(res, () => {
    const rows = db.prepare("SELECT id,title,body,status,created_by,created_at FROM marketing_content WHERE content_type='campaign_brief' ORDER BY id DESC LIMIT 100").all();
    res.json({ briefs: rows.map(r => { let b = {}; try { b = JSON.parse(r.body || '{}'); } catch { /* keep empty */ } return { id: r.id, title: r.title, status: r.status, created_by: r.created_by, created_at: r.created_at, brief: b }; }) });
  }));

  app.post('/api/admin/marketing/autopilot/run', auth, (req, res) => handle(res, () => res.status(201).json(runAnalysis(req))));
  // Once per business day, the same review runs by itself, so the suggestions are waiting for the owner each morning.
  // Starts at 6am Central, after the overnight work. Runs only if today's run has not happened yet.
  const dailyAnalysis = () => {
    const bizdate = require('./bizdate'), today = bizdate.today();
    const hourCentral = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date())) % 24;
    if (hourCentral < 6) return;
    if (db.prepare('SELECT 1 FROM marketing_audit WHERE action=? AND details_json LIKE ?').get('daily review', '%' + today + '%')) return;
    try { runAnalysis({ user: { email: 'system (daily review)' } }); db.prepare('INSERT INTO marketing_audit(actor,action,entity_type,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?)').run('system', 'daily review', 'autopilot', null, JSON.stringify({ day: today }), now()); }
    catch (e) { console.error('marketing daily review failed:', e.message); }
  };
  const dailyTimer = schedInterval(dailyAnalysis, 30 * 60e3); dailyTimer.unref();

  app.post('/api/admin/marketing/autopilot/tasks/:id/complete', auth, (req, res) => handle(res, () => {
    const id=positiveId(req.params.id);
    const job=id && db.prepare("SELECT * FROM marketing_jobs WHERE id=? AND job_type LIKE 'autopilot:%'").get(id);
    if(!job) return res.status(404).json({error:'Autopilot task not found'});
    if(!['queued','running'].includes(job.status)) return res.status(409).json({error:'This task is already closed'});
    db.prepare("UPDATE marketing_jobs SET status='completed',updated_at=?,last_error=NULL WHERE id=?").run(now(),id);
    audit(req,'task completed','autopilot_task',id,{});
    res.json({id,status:'completed'});
  }));

  app.post('/api/admin/marketing/autopilot/tasks/:id/dismiss', auth, (req, res) => handle(res, () => {
    const id=positiveId(req.params.id);
    const job=id && db.prepare("SELECT * FROM marketing_jobs WHERE id=? AND job_type LIKE 'autopilot:%'").get(id);
    if(!job) return res.status(404).json({error:'Autopilot task not found'});
    if(!['queued','running'].includes(job.status)) return res.status(409).json({error:'This task is already closed'});
    db.prepare("UPDATE marketing_jobs SET status='dismissed',updated_at=? WHERE id=?").run(now(),id);
    audit(req,'task dismissed','autopilot_task',id,{});
    res.json({id,status:'dismissed'});
  }));

  // Service-area registry. Recording an area is internal: it does not publish a page or change any listing.
  // Location pages are the static pages under public/service-areas. Counted from the files on the server.
  function locationPages() {
    try { return fs.readdirSync(path.join(__dirname, 'public', 'service-areas')).filter(f => f.endsWith('.html')).sort(); } catch { return []; }
  }

  // Local SEO overview: counts and recent changes. Every figure comes from a stored record or a file on the server.
  app.get('/api/admin/marketing/local-seo/summary', auth, (req, res) => handle(res, () => {
    const byStatus = db.prepare('SELECT status, COUNT(*) n FROM marketing_service_areas GROUP BY status').all();
    const count = s => (byStatus.find(x => x.status === s) || { n: 0 }).n;
    const localLeads = db.prepare("SELECT COUNT(*) n FROM marketing_attribution WHERE first_landing_path LIKE '/service-areas%'").get().n;
    const recent = db.prepare("SELECT actor, action, entity_type, created_at FROM marketing_audit WHERE entity_type IN ('service_area','provider') ORDER BY id DESC LIMIT 8").all();
    // Paid invoices on projects whose lead first landed on a service-area page. Same join as campaign revenue; each invoice counted once.
    const localRevenue = db.prepare(`SELECT ROUND(COALESCE(SUM(x.amt),0),2) s, COUNT(*) n FROM (SELECT DISTINCT i.id, i.amount amt FROM invoices i JOIN projects p ON p.id=i.project_id JOIN contracts k ON k.id=p.contract_id JOIN estimates e ON e.id=k.estimate_id JOIN marketing_attribution a ON a.lead_id=e.lead_id WHERE i.status='Paid' AND a.first_landing_path LIKE '/service-areas%') x`).get();
    res.json({ active_areas: count('active'), paused_areas: count('paused'), local_leads: localLeads, local_revenue: localRevenue.s, local_revenue_invoices: localRevenue.n, location_pages: locationPages(), recent_activity: recent });
  }));

  // Territory list. Search covers name, cities, ZIP codes and services; status filters by lifecycle stage.
  app.get('/api/admin/marketing/service-areas', auth, (req, res) => handle(res, () => {
    const where = [], vals = [];
    const st = String(req.query.status || '');
    if (st && AREA_STATUSES.includes(st)) { where.push('status=?'); vals.push(st); }
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) { where.push("(name LIKE ? OR cities LIKE ? OR zip_codes LIKE ? OR services LIKE ?)"); const like = '%' + q + '%'; vals.push(like, like, like, like); }
    const rows = db.prepare(`SELECT * FROM marketing_service_areas ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY status, name`).all(...vals);
    res.json({ service_areas: rows.map(shapeArea) });
  }));

  // New territories always start as drafts. Nothing is active until the owner approves it.
  app.post('/api/admin/marketing/service-areas', auth, (req, res) => handle(res, () => {
    const b = req.body || {};
    const name = text(b.name, 120), state = text(b.state, 40) || null, notes = clean(b.notes, 2000).trim();
    if (!name) return res.status(400).json({ error: 'Service area name is required' });
    if (b.status && b.status !== 'draft') return res.status(400).json({ error: 'New territories start as drafts. Submit for approval, and the owner activates it.' });
    if (b.capacity !== undefined && !AREA_CAPACITY.includes(b.capacity)) return res.status(400).json({ error: 'Capacity must be accepting, limited or not_accepting' });
    if (db.prepare("SELECT id FROM marketing_service_areas WHERE lower(name)=lower(?) AND lower(COALESCE(state,''))=lower(?)").get(name, state || '')) {
      return res.status(409).json({ error: 'That service area is already recorded' });
    }
    const t = now();
    const r = db.prepare(`INSERT INTO marketing_service_areas(name,state,status,notes,zip_codes,cities,services,capacity,created_by,created_at,updated_at) VALUES(?,?,'draft',?,?,?,?,?,?,?,?)`)
      .run(name, state, notes, zipList(b.zip_codes), listText(b.cities, 1000), listText(b.services, 1000), b.capacity || 'accepting', text((req.user || {}).email, 254), t, t);
    audit(req, 'created', 'service_area', r.lastInsertRowid, { status: 'draft' });
    res.status(201).json({ service_area: shapeArea(db.prepare('SELECT * FROM marketing_service_areas WHERE id=?').get(r.lastInsertRowid)) });
  }));

  // Edits and status moves. Activating or archiving is owner-only. Activation needs services and ZIP codes or cities,
  // so an empty territory cannot be switched on. Every move is recorded in the audit log.
  app.patch('/api/admin/marketing/service-areas/:id', auth, (req, res) => handle(res, () => {
    const id = positiveId(req.params.id);
    const a = id && db.prepare('SELECT * FROM marketing_service_areas WHERE id=?').get(id);
    if (!a) return res.status(404).json({ error: 'Service area not found' });
    const b = req.body || {};
    const fields = {};
    if (b.zip_codes !== undefined) fields.zip_codes = zipList(b.zip_codes);
    if (b.cities !== undefined) fields.cities = listText(b.cities, 1000);
    if (b.services !== undefined) fields.services = listText(b.services, 1000);
    if (b.notes !== undefined) fields.notes = clean(b.notes, 2000).trim();
    if (b.state !== undefined) fields.state = text(b.state, 40) || null;
    if (b.capacity !== undefined) {
      if (!AREA_CAPACITY.includes(b.capacity)) return res.status(400).json({ error: 'Capacity must be accepting, limited or not_accepting' });
      fields.capacity = b.capacity;
    }
    if (b.crew_ids !== undefined) {
      if (!Array.isArray(b.crew_ids) || b.crew_ids.length > 100 || b.crew_ids.some(n => !Number.isInteger(Number(n)) || Number(n) <= 0)) return res.status(400).json({ error: "Crew must be a list of employee ids" });
      const uniq = [...new Set(b.crew_ids.map(Number))];
      if (uniq.length) {
        const found = db.prepare(`SELECT COUNT(*) n FROM employees WHERE id IN (${uniq.map(() => "?").join(",")})`).get(...uniq).n;
        if (found !== uniq.length) return res.status(400).json({ error: "One or more employees were not found" });
      }
      fields.crew_ids = JSON.stringify(uniq);
    }
    const hasStatus = b.status !== undefined;

    if (!hasStatus && !Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to change' });
    if (hasStatus && !AREA_STATUSES.includes(b.status)) return res.status(400).json({ error: 'Unsupported status' });
    const next = { ...a, ...fields };
    const t = now();
    const moving = hasStatus && b.status !== a.status;
    if (moving) {
      if (!(AREA_MOVES[a.status] || []).includes(b.status)) {
        return res.status(409).json({ error: `A ${a.status.replace('_', ' ')} territory cannot move to ${b.status.replace('_', ' ')}.` });
      }
      if ((b.status === 'active' || b.status === 'archived') && !isOwner(req)) {
        return res.status(403).json({ error: 'Only the owner can activate or archive a territory.' });
      }
      if (b.status === 'active' && (!next.services || !(next.zip_codes || next.cities))) {
        return res.status(409).json({ error: 'Add the services and at least one ZIP code or city before activating.' });
      }
      next.status = b.status;
      if (b.status === 'active') { next.approved_by = text((req.user || {}).email, 254); next.approved_at = t; }
    }
    db.prepare(`UPDATE marketing_service_areas SET state=?, status=?, notes=?, zip_codes=?, cities=?, services=?, capacity=?, crew_ids=?, approved_by=?, approved_at=?, updated_at=? WHERE id=?`)
      .run(next.state, next.status, next.notes, next.zip_codes, next.cities, next.services, next.capacity, next.crew_ids || "[]", next.approved_by || null, next.approved_at || null, t, id);
    if (moving) audit(req, 'status changed', 'service_area', id, { from: a.status, to: b.status });
    if (Object.keys(fields).length) audit(req, 'updated', 'service_area', id, { fields: Object.keys(fields) });
    res.json({ service_area: shapeArea(db.prepare('SELECT * FROM marketing_service_areas WHERE id=?').get(id)) });
  }));
}

module.exports = mount;
module.exports.migrate = migrate;
module.exports.recordTouch = recordTouch;
module.exports.recordIntake = recordIntake;
module.exports.emitLifecycle = emitLifecycle;
module.exports.leadForEstimate = leadForEstimate;
module.exports.leadForContract = leadForContract;
module.exports.leadForInvoice = leadForInvoice;
module.exports.leadForProject = leadForProject;
module.exports.CHANNELS = CHANNELS;
module.exports.EVENT_TYPES = EVENT_TYPES;
module.exports.purgeVisitRecords = purgeVisitRecords;
module.exports.financialsByCampaign = financialsByCampaign;
module.exports.paidInvoiceRevenueByCampaign = paidInvoiceRevenueByCampaign;

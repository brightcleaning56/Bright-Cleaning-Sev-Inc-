// Bright Clean roles: one place for who may do what. Enforced on the server (central gate in server.js);
// the admin UI only shows the pages a role can use. Cleaners use their private crew page; customers use their
// proposal/contract/invoice links — neither has an admin login.
const ROLES = {
  owner: { label: 'Owner', desc: 'Everything, including users, roles, backups and company settings.' },
  manager: { label: 'Manager', desc: 'All operations, approvals and finance. Can archive customers (with a reason) and see employee pay rates. Cannot permanently delete customers, change pay rates, manage users, roles or backups.' },
  supervisor: { label: 'Supervisor', desc: 'Field operations: schedule and dispatch, quality and complaints (corrective work, reinspections), issues, calls, projects, customers and documents. No pricing, proposals, contracts, invoices or financial reports.' },
  inspector: { label: 'Inspector', desc: 'Quality only: inspections, reinspections and complaint notes, with read-only schedule, customers and documents.' },
  sales: { label: 'Sales', desc: 'Leads, customers, estimates and proposals, contracts, calls, email and documents. No invoices, payments, financial reports, settings or user management.' },
  staff: { label: 'Office staff', desc: 'Day-to-day office work. Approvals, payments, financial reports and settings stay with managers.' }
};
const ALL_VIEWS = null; // null = every page
const VIEWS = {
  owner: ALL_VIEWS, manager: ALL_VIEWS,
  // Office staff: every page except Invoices, Reports and Settings (owner decision). The API refuses those areas too.
  // Hidden from staff (owner decision): Website and Subscriptions. Invoices, Reports and Settings were already hidden.
  staff: ['overview', 'workqueue', 'leads', 'customers', 'issues', 'calls', 'emails', 'clientmsgs', 'proposals', 'contracts', 'projects', 'schedule', 'quality', 'documents', 'scopes', 'takeoffs', 'activity', 'crewfacts', 'units', 'estimator', 'invoices', 'account'],
  supervisor: ['overview', 'workqueue', 'issues', 'calls', 'customers', 'schedule', 'units', 'quality', 'projects', 'documents', 'scopes', 'settings', 'account'],
  // Settings are hidden from inspectors (owner decision). Their own password and MFA still work through the API.
  inspector: ['quality', 'schedule', 'customers', 'documents', 'account'],
  // 'estimator' is the estimate builder that Build Estimate and New estimate open; without it sales were sent back to Leads.
  sales: ['overview', 'workqueue', 'leads', 'customers', 'proposals', 'estimator', 'contracts', 'projects', 'calls', 'emails', 'issues', 'documents', 'scopes', 'takeoffs', 'account']
};
const HOME = { inspector: 'quality', sales: 'leads' };
// Field and people writes that sales and office staff must not make (supervisors, managers and owners keep them).
const OFFICE_FIELD_DENY = [
  [/^POST$/, /^\/api\/admin\/(employees\/\d+\/timeoff|holidays|time)$/],
  [/^POST$/, /^\/api\/admin\/pm\/projects\/\d+\/(readiness|status|milestones)$/],
  [/^POST$/, /^\/api\/admin\/pm\/milestones\/\d+\/(done|bill)$/],
  [/^POST$/, /^\/api\/admin\/(qc\/inspections\/\d+\/(sign|reinspect)|quality\/complaints\/\d+\/reinspection)$/]
];
// Supervisor: everything a staff member may do EXCEPT money, sales and system administration.
const SUPERVISOR_DENY = [
  // AI call lessons: owner and manager only.
  /^\/api\/admin\/call-learning(\/|$)/, [/^POST$/, /^\/api\/admin\/calls\/\d+\/learn$/],
  /^\/api\/admin\/(invoices|next-invoice-number|financial-summary|estimates|bids|leads|approvals|approval-rules|templates|contracts|contracts2|takeoffs|emails|inbox|email-undeliverable|reports|ai|ai-receptionist|automation|backups|users|system-health|audit-log|m365)(\/|$)/,
  /^\/api\/admin\/settings(\/|$)/, // company settings and the reminder log (customer contact details); own password and name stay available
  // The pricebook (scopes): supervisors can read it for field work, but cannot change prices or add or remove items.
  [/^(POST|PATCH|DELETE)$/, /^\/api\/admin\/scopes(\/|$)/],
  /^\/api\/admin\/(dashboard|command-center|command-center\/divisions)$/,
  /^\/api\/admin\/pm\/.*cost/, /^\/api\/admin\/customers\/\d+\/(invoices|billing|statement)/,
  [/^(PUT|PATCH|POST|DELETE)$/, /^\/api\/admin\/(settings|business-profile|phone\/settings|phone\/callback-owner|issues\/config|quality\/settings)(\/|$)/]
];
// Sales: sales work (leads, estimates, proposals, contracts, calls, email). Refused: money, finance, settings and people admin.
const SALES_DENY = [
  ...OFFICE_FIELD_DENY,
  // Employee records (phone, email, pay): sales have no use for them.
  [/^GET$/, /^\/api\/admin\/employees(\/|$)/],
  // Dispatch, quality and visits: sales see only the two restricted summaries (sales-view.js). Other reads (crew candidates, inspection detail, reports, templates) and every change are refused.
  [/^GET$/, /^\/api\/admin\/(dispatch|qc|inspections|visits)(\/|$)/],
  [/^(POST|PUT|PATCH|DELETE)$/, /^\/api\/admin\/(dispatch|qc|inspections|visits|quality)(\/|$)/],
  // Crew records: office staff may edit them (pay fields stay owner-only); sales may not.
  [/^(POST|PATCH)$/, /^\/api\/admin\/employees(\/\d+)?$/],
  // AI call lessons: owner and manager only.
  /^\/api\/admin\/call-learning(\/|$)/, [/^POST$/, /^\/api\/admin\/calls\/\d+\/learn$/],
  // The company profile (name, phone, email, hours) appears on customer emails: owner and manager only.
  [/^(PUT|PATCH|POST|DELETE)$/, /^\/api\/admin\/business-profile(\/|$)/],
  // The pricebook: sales cannot change prices or items (proposals are priced from it).
  [/^(POST|PATCH|DELETE)$/, /^\/api\/admin\/scopes(\/|$)/],
  [/^PUT$/, /^\/api\/admin\/estimates\/\d+\/insurance$/],
  /^\/api\/admin\/(invoices|next-invoice-number|financial-summary|reports|audit-log|backups|users|system-health|automation|ai-receptionist|approval-rules|dashboard)(\/|$)/,
  /^\/api\/admin\/pm\/.*cost/, /^\/api\/admin\/customers\/\d+\/(invoices|billing|statement)/,
  /^\/api\/admin\/settings(\/|$)/, /^\/api\/admin\/ai\/reports(\/|$)/, /^\/api\/admin\/(ai\/settings|automation\/ai-settings)(\/|$)/,
  [/^(PUT|PATCH|POST|DELETE)$/, /^\/api\/admin\/(phone\/settings|phone\/callback-owner|issues\/config|quality\/settings)(\/|$)/]
];
// Office staff: settings, people, backups, approval rules and automation stay with managers. Their own password and name stay available.
const STAFF_DENY = [
  ...OFFICE_FIELD_DENY,
  // Quality is read-only for office staff (owner decision): no inspection create, edit, score, note, sign, approve, reinspect, waive or work-queue change.
  // The one exception is the correction submission for their own assigned work (checked in check() before this list).
  [/^(POST|PUT|PATCH|DELETE)$/, /^\/api\/admin\/(qc|inspections)(\/|$)/],
  // Website photos and subscriptions are hidden from office staff (owner decision).
  /^\/api\/admin\/(site-media|subscriptions)(\/|$)/,
  // Staff see their own assignments and assigned-work quality only: no crew availability for other jobs, no management report, no full inspection PDF.
  [/^GET$/, /^\/api\/admin\/dispatch\/visits\/\d+\/candidates$/],
  [/^GET$/, /^\/api\/admin\/qc\/report$/],
  [/^GET$/, /^\/api\/admin\/qc\/inspections\/\d+\/pdf$/],
  // AI call lessons: owner and manager only.
  /^\/api\/admin\/call-learning(\/|$)/, [/^POST$/, /^\/api\/admin\/calls\/\d+\/learn$/],
  // The pricebook: pricing stays with managers, so office staff can read it but not change it.
  [/^(POST|PATCH|DELETE)$/, /^\/api\/admin\/scopes(\/|$)/],
  // Office staff save drafts only (owner decision). Approving (review), sending, overriding, voiding and changing billing recipients or the project are for managers and owners.
  [/^POST$/, /^\/api\/admin\/invoices\/\d+\/(send|review|override|void-reason|recipients|move-project)$/],
  [/^(POST|PUT|DELETE)$/, /^\/api\/admin\/estimates\/\d+\/insurance(\/\d+)?$/],
  // Invoice tax and credit notes change what a customer owes: owner or manager only (refunds already are).
  [/^POST$/, /^\/api\/admin\/invoices\/\d+\/(tax|credit-note)$/],
  /^\/api\/admin\/(settings|backups|audit-log|system-health|reports)(\/|$)/,
  [/^(PUT|PATCH|POST|DELETE)$/, /^\/api\/admin\/(business-profile|phone\/settings|phone\/callback-owner|issues\/config|quality\/settings|outbound-callbacks|api-keys|users|approval-rules|ai\/settings|automation\/ai-settings|automation|ai-receptionist)(\/|$)/]
];
// Inspector: an explicit allow-list; anything not listed is refused.
const INSPECTOR_ALLOW = [
  [/^GET$/, /^\/api\/admin\/(me|prefs|qc|quality|inspections|visits|dispatch\/board|documents|docs|employees|holidays|scopes)(\/|$)/],
  // Full read of schedules and crew assignments, including who is available for a job (read only; assigning is refused by SCHEDULE_WRITE).
  [/^GET$/, /^\/api\/admin\/dispatch\/visits\/\d+\/candidates$/],
  [/^GET$/, /^\/api\/admin\/customers(\/\d+)?$/], [/^GET$/, /^\/api\/admin\/customers\/\d+\/links$/], [/^GET$/, /^\/api\/admin\/autopilot\/activity$/],
  [/^(POST|PATCH|PUT)$/, /^\/api\/admin\/(qc|inspections)(\/|$)/],
  [/^POST$/, /^\/api\/admin\/quality\/complaints\/\d+\/(reinspection|notes|customer-contact)$/],
  [/^(PUT)$/, /^\/api\/admin\/prefs\/[a-z_]+$/], [/^POST$/, /^\/api\/admin\/(events\/ticket|account\/password|account\/sign-out-everywhere)$/],
  // Own display name: every role can change its own name (same as office staff).
  [/^PUT$/, /^\/api\/admin\/account\/name$/],
  // Sign-in itself: two-step set-up, confirmation, cancel and sign-out must work for every role, or an inspector can never get in.
  [/^GET$/, /^\/api\/admin\/mfa$/], [/^POST$/, /^\/api\/admin\/(mfa\/setup|mfa\/enable|mfa\/cancel|mfa\/disable|mfa\/recovery-codes|logout)$/],
  // Own sessions: list and sign out one device (the current device is signed out with Sign out).
  [/^GET$/, /^\/api\/admin\/account\/sessions$/], [/^POST$/, /^\/api\/admin\/account\/sessions\/[a-f0-9-]{36}\/revoke$/]
];
function check(role, method, path) {
  // Clearing a lead's follow-up is not deleting a record. The roles that can set one (leadstage.js FOLLOW_ROLES) can clear it too.
  if (method === 'DELETE' && /^\/api\/admin\/leads\/\d+\/follow-up$/.test(path) && ['owner', 'manager', 'staff', 'sales'].includes(role)) return null;
  // Deleting records is for owners and managers only, on every delete route.
  // Sales may detach a certificate from an estimate (the route refuses once the estimate is final).
  if (method === 'DELETE' && role === 'sales' && /^\/api\/admin\/estimates\/\d+\/insurance\/\d+$/.test(path)) return null;
  if (method === 'DELETE' && !['owner', 'manager'].includes(role)) return 'Only an owner or manager can delete records.';
  // Invoice notes and issue date (the issue date sets the business day revenue is reported in): owner only, every other role refused.
  if (method === 'PATCH' && role !== 'owner' && /^\/api\/admin\/extra\/invoices\/\d+$/.test(path)) return 'Only the owner can change an invoice note or issue date.';
  if (method === 'POST' && SCHEDULE_WRITE.test(path) && !canRunOperations(role)) return 'Only an owner, manager or supervisor can assign, move, skip or dispatch crew work.';
  // Sales: the dispatch board and quality dashboard as restricted read-only summaries (projected in sales-view.js).
  if (role === 'sales' && method === 'GET' && /^\/api\/admin\/(dispatch\/board|qc\/dashboard)$/.test(path)) return null;
  // Office staff read the activity log for their own actions and their assigned jobs only (server.js filters the rows).
  if (role === 'staff' && method === 'GET' && /^\/api\/admin\/audit-log$/.test(path)) return null;
  // Office staff may submit a correction for a failed item on their own assigned job (qc.js checks the assignment).
  if (role === 'staff' && method === 'POST' && STAFF_CORRECTION.test(path)) return null;
  if (role === 'supervisor') {
    for (const r of SUPERVISOR_DENY) { const [m, p] = Array.isArray(r) ? r : [null, r]; if ((!m || m.test(method)) && p.test(path)) return 'Supervisors do not have access to this (pricing, sales, finance and system settings stay with managers).'; }
    return null;
  }
  if (role === 'sales') {
    for (const r of SALES_DENY) { const [m, p] = Array.isArray(r) ? r : [null, r]; if ((!m || m.test(method)) && p.test(path)) return /dispatch|\/qc|inspections|\/visits|quality/.test(path) ? 'Sales see only the dispatch and quality summaries. Scheduling, crew details and inspection records stay with operations and quality staff.' : 'Sales does not have access to this (invoices, finance, settings and user administration stay with managers).'; }
    return null;
  }
  if (role === 'staff') {
    for (const r of STAFF_DENY) { const [m, p] = Array.isArray(r) ? r : [null, r]; if ((!m || m.test(method)) && p.test(path)) return /qc|inspections/.test(path) ? 'Office staff can view quality records but cannot change them.' : 'Office staff do not have access to this (settings, users, backups and approval rules stay with managers).'; }
    return null;
  }
  if (role === 'inspector') return INSPECTOR_ALLOW.some(([m, p]) => m.test(method) && p.test(path)) ? null : 'Inspectors only have access to quality and inspections.';
  return null;
}
const isRole = r => Object.prototype.hasOwnProperty.call(ROLES, r);
// Operational authority (dispatch crews, move complaint cases, schedule corrective work).
const canRunOperations = r => ['owner', 'manager', 'supervisor'].includes(r);
// Crew pay and payroll fields on an employee record. Changing one is limited to the roles listed here.
const PAY_FIELD_ROLES = { hourly_rate: ['owner'], payroll_id: ['owner'], max_week_hours: ['owner', 'manager'] };
// Who may SEE a pay field on an employee record (round 7, owner decision R7-02). Managers see pay rates and hours limits for labor-cost
// planning. The payroll file number stays owner-only. Supervisors, office staff, inspectors and sales see none of these fields.
const PAY_VIEW_ROLES = { hourly_rate: ['owner', 'manager'], max_week_hours: ['owner', 'manager'], payroll_id: ['owner'] };
const canViewPayField = (r, field) => !PAY_VIEW_ROLES[field] || PAY_VIEW_ROLES[field].includes(r);
const canEditEmployeeField = (r, field) => !PAY_FIELD_ROLES[field] || PAY_FIELD_ROLES[field].includes(r);
// Scheduling writes (assign crew, move, skip, dispatch) are for owners, managers and supervisors only.
const SCHEDULE_WRITE = /^\/api\/admin\/dispatch\/visits\/\d+\/(crew|move|skip|dispatch)$/;
const STAFF_CORRECTION = /^\/api\/admin\/qc\/inspections\/\d+\/corrections\/\d+\/complete$/;
const canInspect = r => ['owner', 'manager', 'supervisor', 'inspector'].includes(r);
const seesMoney = r => ['owner', 'manager', 'staff'].includes(r); // sales figures (Command Center money) stay with managers and office staff

// ---- Route rules (moved from server.js). A rule says which roles may use a route; the first rule that matches decides. ----
const ROLE_RULES=[
  // A customer's properties (addresses, access notes, sizes) are added and changed by sales, office staff and managers.
  // Supervisors and inspectors can read them on the customer page but cannot add or change them.
  {m:/^(POST|PATCH)$/,p:/^\/api\/admin\/customers\/\d+\/properties(\/\d+)?$/,roles:['owner','manager','staff','sales'],why:'Only sales, office staff and managers can add or change a property.'},
  {m:/^GET$/,p:/^\/api\/admin\/crew-metrics$/,roles:['owner'],why:'Crew performance facts are limited to the owner.'},
  {m:/^(POST|DELETE)$/,p:/^\/api\/admin\/users(\/\d+)?$/,roles:['owner'],why:'Only an owner can add or remove users.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/security(\/unblock)?$/,roles:['owner'],why:'Only an owner can see sign-in and security events or lift a block.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/backups(\/.*)?$/,roles:['owner'],why:'Only an owner can create or download backups (they contain all company data).'},
  {m:/^GET$/,p:/^\/api\/admin\/integrity$/,roles:['owner'],why:'Only an owner can run the data integrity report.'},
  {m:/^(PUT|PATCH|POST)$/,p:/^\/api\/admin\/(settings|ai\/settings|automation\/ai-settings|issues\/config)$/,roles:['owner','manager'],why:'Only an owner or manager can change system settings.'},
  {m:/^GET$/,p:/^\/api\/admin\/users$/,roles:['owner','manager'],why:'Only an owner or manager can view the user list.'},
  {m:/^(GET|POST|DELETE)$/,p:/^\/api\/admin\/insurance(\/\d+|\/check-expiry)?$/,roles:['owner','manager'],why:'Insurance certificates are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/invoices\/\d+\/payment$/,roles:['owner','manager'],why:'Only an owner or manager can record payments.'},
  {m:/^GET$/,p:/^\/api\/admin\/reports\/(finance|aging|labor|pdf|tax|monthly)$/,roles:['owner','manager'],why:'Financial reports are limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/reports\/schedules(\/.*)?$/,roles:['owner','manager'],why:'Report schedules are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/insurance\/\d+\/(approve|reject)$/,roles:['owner','manager'],why:'Only an owner or manager can approve or reject an insurance certificate.'},
  // Customers (round 7, owner decision R7-01): managers archive with a reason; only the owner restores or permanently deletes.
  {m:/^DELETE$/,p:/^\/api\/admin\/customers\/\d+$/,roles:['owner'],why:'Only an owner can permanently delete a customer. A manager can archive the customer instead, with a reason.'},
  {m:/^POST$/,p:/^\/api\/admin\/customers\/\d+\/archive$/,roles:['owner','manager'],why:'Only an owner or manager can archive a customer.'},
  {m:/^POST$/,p:/^\/api\/admin\/customers\/\d+\/restore$/,roles:['owner'],why:'Only an owner can restore an archived customer.'},
  // Call transcripts (owner decision, 2026-12-25): owner and manager only. Other roles get no transcript content from these routes.
  {m:/^(POST|PATCH)$/,p:/^\/api\/admin\/calls\/\d+\/(ai-notes|transcribe|transcript)$/,roles:['owner','manager'],why:'Only an owner or manager can work with call transcripts.'},
  {m:/^GET$/,p:/^\/api\/admin\/(calls\/live\/[^/]+\/log|calls\/\d+\/transcribe-status|calls-intel)$/,roles:['owner','manager'],why:'Only an owner or manager can read call transcripts.'},
  {m:/^GET$/,p:/^\/api\/admin\/insurance\/approved$/,roles:['owner','manager','sales'],why:'Only current certificates are listed for attaching to a job. Company insurance records stay with owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/invoices\/\d+\/return$/,roles:['owner','manager'],why:'Only an owner or manager can return a draft for correction.'},
  {m:/^GET$/,p:/^\/api\/admin\/exports\/(accounting|payroll)(\/|$)/,roles:['owner','manager'],why:'Accounting and payroll exports are limited to owners and managers.'},
  {m:/^GET$/,p:/^\/api\/admin\/audit-log$/,roles:['owner','manager','staff'],why:'The activity log is limited to owners, managers and office staff (staff see only their own and assigned-job entries).'},
  {m:/^GET$/,p:/^\/api\/admin\/financial-summary$/,roles:['owner','manager'],why:'Financial totals are limited to owners and managers.'},
  {m:/^GET$/,p:/^\/api\/admin\/(ledger(\/.*)?|contract-value|projects\/\d+\/job-cost|blocked-intake)$/,roles:['owner','manager'],why:'Accounting, job-cost and intake-screen records are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/sync$/,roles:['owner','manager'],why:'Only an owner or manager can run the ledger sync.'},
  {m:/^DELETE$/,p:/^\/api\/admin\/payments\/\d+$/,roles:['owner'],why:'Only an owner can remove a payment that is not on the ledger.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/invoices\/\d+\/(deposit|earn)$/,roles:['owner','manager'],why:'Deposits and earned revenue are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/(adjustments|entries\/\d+\/reverse)$/,roles:['owner','manager'],why:'Only an owner or manager can post adjustments or reversals.'},
  {m:/^GET$/,p:/^\/api\/admin\/receivables\/tie-out$/,roles:['owner','manager'],why:'Receivables tie-out is limited to owners and managers.'},
  {m:/^(GET|POST|PATCH|PUT)$/,p:/^\/api\/admin\/expenses(\/\d+(\/(pay|approve|receipt|void|splits))?|\/close(\/approve)?)?$/,roles:['owner','manager'],why:'Bills, splits and payments are limited to owners and managers.'},
  {m:/^(POST|PATCH)$/,p:/^\/api\/admin\/marketing\/(campaigns\/\d+\/(budget|approve|status|link)|content\/\d+\/approve|spend\/import|providers\/(google_ads|meta_ads)\/(connect|sync|disconnect)|providers\/google_ads\/account|providers\/google_ads\/campaigns\/\d+\/(create-paused|build-paused|budget)|providers\/google_ads\/keywords\/(decision|ai))$/,roles:['owner'],why:'Budgets, approvals, spend imports, Google Ads campaign creation, build and budget changes, keyword decisions, content approval and provider connections are limited to the owner.'},
  {m:/^GET$/,p:/^\/api\/admin\/marketing\/events\/exceptions$/,roles:['owner'],why:'Unresolved marketing events are limited to the owner.'},
  {m:/^GET$/,p:/^\/api\/admin\/(pricing\/review|sales\/learning|sales\/learning-report)$/,roles:['owner','manager'],why:'Past proposal prices, results and sales suggestions are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/marketing\/prospects\/\d+\/(approve|reject|lead|outreach\/approve)$/,roles:['owner'],why:'Approving a prospect, adding it to the lead list, or approving an outreach draft is limited to the owner. Nothing is sent from here.'},
  {m:/^(GET|POST|PATCH)$/,p:/^\/api\/admin\/marketing(\/.*)?$/,roles:['owner','manager'],why:'Marketing is limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/ai\/expenses\/(intake|\d+\/(read-receipt|suggest-category))$/,roles:['owner','manager'],why:'Reading receipts with AI and creating bills from them are limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/recurring-bills(\/\d+\/stop)?$/,roles:['owner','manager'],why:'Monthly bills are standing rules: only owners and managers can set or stop them.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/periods\/close$/,roles:['owner'],why:'Only an owner can close the books for a period.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/rates$/,roles:['owner'],why:'Only an owner can change burden, sales tax or the overtime threshold.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/reconciliations$/,roles:['owner','manager'],why:'Bank reconciliations are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/invoices\/\d+\/tax$/,roles:['owner','manager'],why:'Only an owner or manager can set sales tax on an invoice.'},
  {m:/^GET$/,p:/^\/api\/admin\/accounting\/trace$/,roles:['owner','manager'],why:'Document traces are limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/invoices\/\d+\/(balance|refund|credit-note|tax-suggestion)$/,roles:['owner','manager'],why:'Refunds, credit notes and balances are limited to owners and managers.'},
  {m:/^POST$/,p:/^\/api\/admin\/ledger\/payroll-payment$/,roles:['owner'],why:'Only an owner can record payroll payments.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/payroll\/import\//,roles:['owner'],why:'Only an owner can import a pay register or post a pay run from one.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/vendors$/,roles:['owner','manager'],why:'The vendor list is limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/bank(\/.*)?$/,roles:['owner','manager'],why:'Bank statements and matching are limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/(projects\/\d+\/(task-costs|tasks\/\d+\/budget)|time-entries\/\d+\/task|project-costs\/\d+\/task)$/,roles:['owner','manager'],why:'Task budgets and task cost are limited to owners and managers.'},
  {m:/^(GET|POST)$/,p:/^\/api\/admin\/api-keys(\/\d+\/revoke)?$/,roles:['owner'],why:'Only an owner can create or revoke API keys.'},
  {m:/^(GET|PUT)$/,p:/^\/api\/admin\/labor-assumptions$/,roles:['owner','manager','staff'],why:'Labor assumptions are limited to owners, managers and office staff.'},
  {m:/^(GET|PUT)$/,p:/^\/api\/admin\/outbound-callbacks$/,roles:['owner'],why:'Only the owner can change automatic callbacks.'},
  {m:/^(GET|POST|PATCH|DELETE)$/,p:/^\/api\/admin\/site-media(\/(\d+|reorder))?$/,roles:['owner','manager','staff'],why:'Only owners, managers and office staff can change website photos and videos.'},
  {m:/^POST$/,p:/^\/api\/admin\/issues\/run-reminders$/,roles:['owner','manager'],why:'Only an owner or manager can run reminder emails manually.'}];

// Only the owner changes roles (also enforced by the route, so an edit here cannot open a second path).
ROLE_RULES.push({m:/^PATCH$/,p:/^\/api\/admin\/users\/\d+\/role$/,roles:['owner'],why:'Only an owner can change roles.'});

// Role lookup used by every route: the owner email is always owner; otherwise the stored role; otherwise staff.
function roleForEmail(db, ownerEmail, email){
  const e=String(email||'').toLowerCase();
  if(ownerEmail && e===String(ownerEmail).toLowerCase()) return 'owner';
  try{const r=db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return (r&&r.role)||'staff'}catch{return 'staff'}
}

// One decision for a request. role = null means no valid admin session.
// Returns null when allowed, or { code, why }: 401 (no session, rule needs one) or 403 (role not allowed).
function authorize(role, method, path){
  const rule = ROLE_RULES.find(r => r.m.test(method) && r.p.test(path));
  if(role){ const why = check(role, method, path); if(why) return { code: 403, why }; }
  if(!rule) return null;
  if(!role) return { code: 401, why: 'Authentication required' };
  if(rule.roles.includes(role)) return null;
  return { code: 403, why: rule.why };
}
module.exports = { ROLES, VIEWS, HOME, check, authorize, ROLE_RULES, roleForEmail, isRole, canRunOperations, canInspect, seesMoney, PAY_FIELD_ROLES, PAY_VIEW_ROLES, canViewPayField, canEditEmployeeField };

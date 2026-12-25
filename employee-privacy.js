// Employee information access policy (owner decision, 2026-12-25).
// Deny by default: an employee field that is not listed here is never returned by the API, to any role.
//
//   Field                 Owner  Manager  Supervisor  Staff  Sales  Inspector
//   Name, job title/role    yes    yes       yes       yes    yes      yes
//   Availability            yes    yes       yes       yes    no       no
//   Phone number            yes    yes       no        no     no       no
//   Email address           yes    yes       no        no     no       no
//   Pay rate                yes    yes       no        no     no       no
//   Payroll file number     yes    no        no        no     no       no
//
// Every route that returns employee data must pass its rows through this module (not only the UI).
const ALL = ['owner', 'manager', 'supervisor', 'staff', 'sales', 'inspector'];
const AVAILABILITY = ['owner', 'manager', 'supervisor', 'staff'];
const OWNER_MANAGER = ['owner', 'manager'];
const OWNER = ['owner'];
const CREW_LINK = ['owner', 'manager', 'supervisor']; // a crew link opens the crew page, so operations roles only (unchanged)

// Field -> roles allowed to receive it. Computed fields (availability, job counts) are listed too.
const FIELDS = {
  id: ALL, name: ALL, role: ALL, crew: ALL, skills: ALL, active: ALL, created_at: ALL, updated_at: ALL,
  work_days: AVAILABILITY, day_start: AVAILABILITY, day_end: AVAILABILITY,
  available: AVAILABILITY, off: AVAILABILITY, week_hours: AVAILABILITY, jobs_on_date: AVAILABILITY,
  phone: OWNER_MANAGER, email: OWNER_MANAGER,
  hourly_rate: OWNER_MANAGER, max_week_hours: OWNER_MANAGER,
  payroll_id: OWNER,
  crew_link: CREW_LINK,
};

// Pay fields that appear on time entries and labor totals (money derived from a pay rate).
const PAY_KEYS = ['hourly_rate', 'labor_rate', 'labor_cost', 'cost', 'pending_cost', 'rate'];

// Fields whose disclosure is written to the audit log.
const SENSITIVE = ['phone', 'email', 'hourly_rate', 'max_week_hours', 'payroll_id', 'labor_rate', 'labor_cost'];

const canSee = (role, field) => Array.isArray(FIELDS[field]) && FIELDS[field].includes(role);
const seesPay = role => OWNER_MANAGER.includes(role);
const seesAvailability = role => AVAILABILITY.includes(role);

// Return a copy of one employee object containing only the fields this role may receive.
function pickEmployee(role, emp) {
  const out = {};
  for (const [k, v] of Object.entries(emp || {})) if (canSee(role, k)) out[k] = v;
  return out;
}

// Remove pay-derived values from a time entry, a totals object or any object, unless the role may see pay.
function stripPay(role, obj) {
  if (!obj || seesPay(role)) return obj;
  for (const k of PAY_KEYS) delete obj[k];
  return obj;
}

// Pay-derived totals (labor cost, wage totals, figures that reveal one person's compensation) are owner and manager only.
// Revenue, invoices and customer totals are not pay-derived and are not touched here.
// Each listed key is set to null for other roles, and pay_hidden is set so the screen can say why a figure is blank.
const PAY_HIDDEN = 'pay_hidden';
function redactPay(obj, keys, role) {
  if (!obj || seesPay(role)) return obj;
  const out = { ...obj };
  for (const k of keys) if (k in out) out[k] = null;
  out[PAY_HIDDEN] = true;
  return out;
}

// Sensitive fields that an object actually carries (used to decide whether to audit).
function sensitiveIn(obj) {
  return SENSITIVE.filter(k => obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '');
}

module.exports = { FIELDS, SENSITIVE, PAY_KEYS, ALL, AVAILABILITY, OWNER_MANAGER, OWNER, CREW_LINK, PAY_HIDDEN, canSee, seesPay, seesAvailability, pickEmployee, stripPay, redactPay, sensitiveIn };

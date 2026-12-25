// Read-only inventory of assignee and actor fields that store sign-in emails.
// Opens the database read-only and changes nothing. Use it on a COPY of the database.
//   node scripts/assignee-inventory.js <path-to-brightclean.db> [--json]
// For each column it reports: rows, distinct values, values that look like email addresses,
// how many of those match a sign-in account (admin_users), how many match an employee record,
// how many match nothing (unmatched), and emails that match more than one employee (duplicates).
const path = require('path');
const Database = require('better-sqlite3');

// [table, column, kind]  kind: assignee = who is responsible; actor = who performed an action.
const INVENTORY = [
  ['customer_issues', 'assigned_to', 'assignee'],
  ['customer_issues', 'created_by', 'actor'],
  ['quality_complaints', 'assigned_manager', 'assignee'],
  ['quality_complaints', 'supervisor', 'assignee'],
  ['quality_complaint_actions', 'assigned_to', 'assignee'],
  ['ops_actions', 'owner', 'assignee'],
  ['ops_actions', 'decided_by', 'actor'],
  ['conversations', 'assigned_to', 'assignee'],
  ['conversation_state', 'owner', 'assignee'],
  ['call_next_action_history', 'next_action_owner', 'assignee'],
  ['call_next_action_history', 'changed_by', 'actor'],
  ['call_handoffs', 'accepted_by', 'actor'],
  ['leads', 'assigned_to', 'assignee'],
  ['work_items', 'assigned_to', 'assignee'],
  ['work_items', 'created_by', 'actor'],
  ['work_items', 'updated_by', 'actor'],
  ['inbox_state', 'assigned_to', 'assignee'],
  ['inbox_state', 'updated_by', 'actor'],
  ['maintenance_items', 'assigned_to', 'assignee'],
  ['project_tasks', 'assigned_to', 'assignee'],
  ['project_tasks', 'done_by', 'actor'],
  ['project_tasks', 'verified_by', 'actor'],
  ['projects', 'manager', 'assignee'],
  ['visits', 'assigned_to', 'assignee'],
  ['visits', 'created_by', 'actor'],
  ['inspections', 'inspector', 'assignee'],
  ['inspections', 'created_by', 'actor'],
  ['lead_conversions', 'ops_owner', 'assignee'],
  ['lead_conversions', 'started_by', 'actor'],
  ['lead_conversions', 'confirmed_by', 'actor'],
  ['visit_crew', 'assigned_by', 'actor'],
  ['time_entries', 'approved_by', 'actor'],
  ['employee_onboarding', 'done_by', 'actor'],
  ['employee_timeoff', 'created_by', 'actor'],
  ['estimate_approvals', 'approved_by', 'actor'],
  ['change_orders', 'approved_by', 'actor'],
  ['change_orders', 'created_by', 'actor'],
  ['unit_requests', 'approved_by', 'actor'],
  ['unit_requests', 'created_by', 'actor'],
  ['expense_bills', 'created_by', 'actor'],
  ['email_drafts', 'created_by', 'actor'],
  ['email_archive', 'archived_by', 'actor'],
  ['documents', 'uploaded_by', 'actor'],
  ['payments', 'recorded_by', 'actor'],
  ['refunds', 'recorded_by', 'actor'],
  ['credit_notes', 'recorded_by', 'actor'],
  ['ledger_entries', 'created_by', 'actor'],
  ['ledger_periods', 'closed_by', 'actor'],
];

function tableExists(db, t) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t); }
function columnExists(db, t, c) { return db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c); }

function inventory(db) {
  const admins = tableExists(db, 'admin_users') ? new Set(db.prepare('SELECT lower(email) e FROM admin_users').all().map(r => r.e)) : new Set();
  const emps = tableExists(db, 'employees') ? db.prepare('SELECT lower(email) e, COUNT(*) n FROM employees WHERE email IS NOT NULL AND email<>\'\' GROUP BY lower(email)').all() : [];
  const empCount = new Map(emps.map(r => [r.e, r.n]));
  const rows = [];
  for (const [table, column, kind] of INVENTORY) {
    if (!tableExists(db, table) || !columnExists(db, table, column)) { rows.push({ table, column, kind, present: false }); continue; }
    const vals = db.prepare(`SELECT ${column} v FROM ${table} WHERE ${column} IS NOT NULL AND trim(${column})<>''`).all().map(r => String(r.v).trim().toLowerCase());
    const emailish = vals.filter(v => v.includes('@'));
    const distinctEmails = [...new Set(emailish)];
    const rec = {
      table, column, kind, present: true,
      rows: vals.length,
      distinct_values: new Set(vals).size,
      email_rows: emailish.length,
      email_distinct: distinctEmails.length,
      matches_sign_in_account: distinctEmails.filter(e => admins.has(e)).length,
      matches_one_employee: distinctEmails.filter(e => empCount.get(e) === 1).length,
      matches_several_employees: distinctEmails.filter(e => (empCount.get(e) || 0) > 1).length,
      unmatched: distinctEmails.filter(e => !admins.has(e) && !empCount.get(e)).length,
      non_email_values: new Set(vals.filter(v => !v.includes('@'))).size,
    };
    rows.push(rec);
  }
  return rows;
}

module.exports = { INVENTORY, inventory };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/assignee-inventory.js <brightclean.db> [--json]'); process.exit(2); }
  const db = new Database(path.resolve(file), { readonly: true, fileMustExist: true });
  const out = inventory(db);
  db.close();
  if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
  else {
    console.log('table                      column               kind      rows  emails  sign-in  one-emp  several  unmatched');
    for (const r of out) {
      if (!r.present) { console.log(`${r.table.padEnd(26)} ${r.column.padEnd(20)} ${r.kind.padEnd(9)} (not in this database)`); continue; }
      console.log(`${r.table.padEnd(26)} ${r.column.padEnd(20)} ${r.kind.padEnd(9)} ${String(r.rows).padStart(5)} ${String(r.email_distinct).padStart(7)} ${String(r.matches_sign_in_account).padStart(8)} ${String(r.matches_one_employee).padStart(8)} ${String(r.matches_several_employees).padStart(8)} ${String(r.unmatched).padStart(10)}`);
    }
  }
}

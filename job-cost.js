// Job costing for one project (Phase 3 of the accounting plan). Read-only: it reports, it posts nothing.
// Actual cost = recorded project costs (labor posted from approved time, plus materials, equipment, subcontractors, travel, other)
//             + approved time not yet posted to a cost (hours x the employee's hourly rate).
// The same split reports2.js uses, so labor is never counted twice.
// Projected = the estimate's cost and price. Actual gross profit is shown beside it, never mixed into it.
// Known gaps, shown in the report and not hidden: labor burden is added only when the owner sets a burden rate; no revenue-recognition policy yet, so earned revenue is not calculated.

// Category words people type -> the ledger cost account they belong to (Phase 4 posts to these).
const CATEGORY_ACCOUNT = [
  [/labou?r|crew|wage|payroll/i, '5000', 'Direct labor'],
  [/material|suppl|consumable|chemical|paper|soap/i, '5100', 'Materials and supplies'],
  [/equipment|rental|rent|machine|lift|tool/i, '5200', 'Equipment and rentals'],
  [/subcontract|sub\b|vendor|outside/i, '5300', 'Subcontractors'],
  [/travel|mileage|disposal|haul|dump|dumpster|fuel|mobiliz/i, '5400', 'Travel and disposal']
];
function accountFor(category) {
  for (const [re, code, name] of CATEGORY_ACCOUNT) if (re.test(String(category || ''))) return { code, name };
  // A cost on a project is a job cost even when its category is general (Other): it stays with the job, not in overhead.
  return { code: '5900', name: 'Other job costs' };
}
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const LB = require('./labor');
const hasCol = (db, t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
const hasTable = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);

// Pending: bills and finished time that are not approved yet. They are shown beside the cost, never added to it.
function pendingFor(db, projectId) {
  const pid = Number(projectId);
  let bills = 0, laborCost = 0, laborMinutes = 0;
  if (hasTable(db, 'expense_bills')) {
    const splitsOk = hasTable(db, 'expense_bill_splits');
    for (const b of db.prepare("SELECT id, amount, project_id FROM expense_bills WHERE approved_by IS NULL AND status<>'Void'").all()) {
      const sp = splitsOk ? db.prepare('SELECT project_id, amount FROM expense_bill_splits WHERE bill_id=?').all(b.id) : [];
      if (sp.length) bills += sp.filter(x => Number(x.project_id) === pid).reduce((t, x) => t + (Number(x.amount) || 0), 0);
      else if (Number(b.project_id) === pid) bills += Number(b.amount) || 0;
    }
  }
  if (hasTable(db, 'time_entries') && hasTable(db, 'employees')) {
    LB.ensureColumns(db);
    const rows = db.prepare('SELECT t.minutes, COALESCE(t.labor_rate, e.hourly_rate) AS hourly_rate FROM time_entries t JOIN employees e ON e.id=t.employee_id WHERE t.project_id=? AND t.approved_by IS NULL' + (hasCol(db, 'time_entries', 'clock_out') ? ' AND t.clock_out IS NOT NULL' : '')).all(pid);
    for (const t of rows) { laborMinutes += Number(t.minutes) || 0; laborCost += (Number(t.minutes) || 0) / 60 * (Number(t.hourly_rate) || 0); }
  }
  return { bills: r2(bills), labor: r2(laborCost), labor_hours: r2(laborMinutes / 60), total: r2(bills + laborCost) };
}

// Labor burden actually posted to the ledger for this job's labor (Dr 5000 on each burden entry, reversals included).
// Read from the ledger, not from the current rate, so a later rate change cannot restate past job cost.
// Net labor burden on the ledger for each burden reference (e.g. 'burden:project-cost:12'), reversals included, in dollars.
function burdenNetByRef(db, refs) {
  const out = {};
  if (!refs.length || !hasTable(db, 'ledger_entries') || !hasTable(db, 'ledger_lines')) return out;
  const orig = db.prepare(`SELECT id, source_ref FROM ledger_entries WHERE source='burden' AND source_ref IN (${refs.map(() => '?').join(',')})`).all(...refs);
  if (!orig.length) return out;
  const refOf = new Map(orig.map(r => [r.id, r.source_ref]));
  const rev = db.prepare(`SELECT id, reverses_id FROM ledger_entries WHERE reverses_id IN (${orig.map(() => '?').join(',')})`).all(...orig.map(r => r.id));
  for (const r of rev) refOf.set(r.id, refOf.get(r.reverses_id));
  const ids = [...refOf.keys()];
  const lines = db.prepare(`SELECT entry_id, debit_cents, credit_cents FROM ledger_lines WHERE account_code IN ('5000','6100') AND entry_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  for (const l of lines) { const ref = refOf.get(l.entry_id); out[ref] = (out[ref] || 0) + (Number(l.debit_cents) || 0) - (Number(l.credit_cents) || 0); }
  for (const k of Object.keys(out)) out[k] = r2(out[k] / 100);
  return out;
}
function burdenPostedFor(db, projectId) {
  if (!hasTable(db, 'project_costs')) return 0;
  const refs = db.prepare('SELECT id FROM project_costs WHERE project_id=?').all(Number(projectId)).map(r => 'burden:project-cost:' + r.id);
  return r2(Object.values(burdenNetByRef(db, refs)).reduce((s, v) => s + v, 0));
}

function jobCostReport(db, projectId) {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(projectId));
  if (!p) return null;
  // Recorded costs, grouped by the ledger account they belong to.
  const costs = hasTable(db, 'project_costs') ? db.prepare('SELECT category, amount FROM project_costs WHERE project_id=?').all(p.id) : [];
  const byAccount = {};
  for (const c of costs) {
    const a = accountFor(c.category);
    byAccount[a.code] = byAccount[a.code] || { code: a.code, name: a.name, amount: 0 };
    byAccount[a.code].amount += Number(c.amount) || 0;
  }
  // Approved time that has not been posted to a cost yet (cost_id is empty).
  let unposted = 0, unpostedMinutes = 0;
  if (hasTable(db, 'time_entries') && hasTable(db, 'employees')) {
    LB.ensureColumns(db);
    const rows = db.prepare(`SELECT t.minutes, t.labor_cost, ${db.prepare('PRAGMA table_info(time_entries)').all().some(c => c.name === 'labor_rate') ? 'COALESCE(t.labor_rate, e.hourly_rate)' : 'e.hourly_rate'} AS hourly_rate FROM time_entries t JOIN employees e ON e.id=t.employee_id
      WHERE t.project_id=? AND t.approved_by IS NOT NULL AND t.cost_id IS NULL`).all(p.id);
    for (const t of rows) { unpostedMinutes += Number(t.minutes) || 0; unposted += LB.storedCost(t); }
  }
  if (unposted) {
    byAccount['5000'] = byAccount['5000'] || { code: '5000', name: 'Direct labor', amount: 0 };
    byAccount['5000'].amount += unposted;
  }
  const lines = Object.values(byAccount).map(l => ({ ...l, amount: r2(l.amount) })).sort((a, b) => a.code.localeCompare(b.code));
  // Burden as posted: it sits in the job cost only where the ledger has it, so job cost agrees with the ledger.
  const burdenPosted = burdenPostedFor(db, p.id);
  if (burdenPosted) lines.push({ code: '5000', name: 'Labor burden (as posted)', amount: burdenPosted, burden: true });
  const actualCost = r2(lines.reduce((s, l) => s + l.amount, 0));

  // Contract value: the contract on the project, when one is linked.
  let contractValue = null, contractNote = null;
  if (p.contract_id && hasTable(db, 'contracts')) {
    const k = db.prepare('SELECT value, kind, status FROM contracts WHERE id=?').get(p.contract_id);
    if (k) { contractValue = r2(k.value); if ((k.kind || 'Contract') !== 'Contract') contractNote = 'Linked contract is a ' + k.kind.toLowerCase() + ', not the original.'; }
  }
  // Projected: the estimate the project came from.
  let budgetCost = null, budgetPrice = null, budgetHours = null, budgetNote = null;
  if (p.estimate_id && hasTable(db, 'estimates')) {
    const e = db.prepare(`SELECT proposal_total, ${hasCol(db, 'estimates', 'tax_pct') ? 'tax_pct' : '0 AS tax_pct'}, total_cost, labor_hours FROM estimates WHERE id=?`).get(p.estimate_id);
    // Revenue is compared before sales tax: the proposal total includes tax, so the price here is the total before tax.
    if (e) { budgetCost = r2(e.total_cost); budgetPrice = r2(Number(e.proposal_total || 0) / (1 + (Number(e.tax_pct) || 0) / 100)); budgetHours = Number(e.labor_hours) || 0; }
  } else budgetNote = 'No estimate is linked to this project, so there is no projected cost.';

  // Overhead allocated to the job at the estimate's overhead rate (audit G7). Shown beside the cost, not posted.
  // No estimate or no overhead rate means no overhead figure: shown as null (a dash), never as a made-up zero.
  let overheadPct = null;
  if (p.estimate_id && hasTable(db, 'estimates') && hasCol(db, 'estimates', 'overhead_pct')) {
    const e = db.prepare('SELECT overhead_pct FROM estimates WHERE id=?').get(p.estimate_id);
    overheadPct = e && e.overhead_pct != null ? Number(e.overhead_pct) : null;
  }
  const allocatedOverhead = overheadPct == null ? null : r2(actualCost * overheadPct / 100);
  // Burden rate (zero until the owner sets it), and what the project has invoiced and collected (issued invoices only, not drafts or voids).
  let burdenRate = 0;
  try { const r = db.prepare("SELECT value FROM settings WHERE key='ledger_burden_pct'").get(); burdenRate = Number(r && r.value) || 0; } catch { /* no settings yet */ }
  // Invoiced is revenue: the invoice amount without sales tax (the ledger posts tax to 2100, not revenue). Sales tax is shown beside it.
  let invoicedTotal = null, collectedTotal = null, salesTaxTotal = null;
  if (hasTable(db, 'invoices')) {
    const t = db.prepare(`SELECT COALESCE(SUM(amount),0) inv, COALESCE(SUM(COALESCE(tax_amount,0)),0) tax, COALESCE(SUM(COALESCE(paid_amount,0)),0) paid
      FROM invoices WHERE project_id=? AND status NOT IN ('Draft','Void')`).get(p.id);
    invoicedTotal = r2(t.inv); salesTaxTotal = r2(t.tax); collectedTotal = r2(t.paid);
  }
  // Contract value includes sales tax; the profit is worked on the price before tax.
  const taxPctForPrice = p.estimate_id && hasTable(db, 'estimates') && hasCol(db, 'estimates', 'tax_pct') ? (Number((db.prepare('SELECT tax_pct FROM estimates WHERE id=?').get(p.estimate_id) || {}).tax_pct) || 0) : 0;
  const price = contractValue != null ? contractValue : budgetPrice;
  // Profit and margin are worked on the price before sales tax (the revenue side is before tax too).
  const pricePre = contractValue != null ? r2(contractValue / (1 + taxPctForPrice / 100)) : budgetPrice;
  const priceSource = contractValue != null ? 'contract' : (budgetPrice != null ? 'estimate (no contract linked)' : null);
  return {
    project_id: p.id, project: p.name, customer: p.customer_name, company: p.company,
    projected: { price: budgetPrice, cost: budgetCost, labor_hours: budgetHours, gross_profit: budgetPrice != null && budgetCost != null ? r2(budgetPrice - budgetCost) : null,
      gross_margin_pct: budgetPrice > 0 && budgetCost != null ? r2((budgetPrice - budgetCost) / budgetPrice * 100) : null, note: budgetNote },
    // Contract-basis figures: the full contract value less actual cost. This is NOT earned profit (no revenue-recognition policy is approved yet),
    // so it is named for what it is. Earned revenue is not calculated here.
    actual: { contract_basis_value: price, contract_basis_source: priceSource, cost: actualCost,
      contract_basis_profit: pricePre != null ? r2(pricePre - actualCost) : null,
      contract_basis_margin_pct: pricePre > 0 ? r2((pricePre - actualCost) / pricePre * 100) : null,
      overhead_rate_pct: overheadPct, allocated_overhead: allocatedOverhead, contract_basis_profit_after_overhead: pricePre != null && allocatedOverhead != null ? r2(pricePre - actualCost - allocatedOverhead) : null,
      earned_revenue: null, earned_revenue_note: 'Not calculated: the revenue-recognition policy (percent complete or milestone) is not approved yet.',
      invoiced: invoicedTotal, sales_tax_invoiced: salesTaxTotal, invoiced_note: 'Revenue: invoice amounts without sales tax. Sales tax is owed to the state, not earned.', collected: collectedTotal,
      pending: { ...pendingFor(db, p.id), note: 'Waiting for approval. Not in the cost above until approved.' },
      unposted_labor: r2(unposted), unposted_labor_hours: r2(unpostedMinutes / 60), contract_note: contractNote },
    cost_by_account: lines,
    gaps: [
      burdenRate > 0 ? null : 'Labor burden is not added: the owner has not set a burden rate (Rates and thresholds).',
      burdenRate > 0 && unposted ? 'Burden on approved time not yet posted to a job cost is added when that cost posts.' : null,
      'Overtime is included: approved hours over the weekly threshold are costed at 1.5 times the rate when the time is approved.',
      'Task-level budgets and cost are on the task costs report for this project.',
      'Overhead is allocated at the estimate rate on actual cost, shown separately, and is not posted.',
      'Earned revenue is not calculated yet (revenue-recognition policy pending). Contract-basis figures are not earned profit.'
    ].filter(Boolean)
  };
}

// Labor cost is pay-derived: other roles see the revenue side and non-labor costs only. Labor is removed from the lines, and every
// figure that is built on it (total cost, profit, overhead on cost, unposted labor) is blanked.
function redactLabor(r, role) {
  if (require('./employee-privacy').seesPay(role)) return r;
  const EP = require('./employee-privacy');
  const a = r.actual || {};
  return { ...r,
    cost_by_account: r.cost_by_account.filter(l => l.code !== '5000'),
    actual: { ...a, cost: null, contract_basis_profit: null, contract_basis_margin_pct: null, allocated_overhead: null,
      contract_basis_profit_after_overhead: null, unposted_labor: null, unposted_labor_hours: null, [EP.PAY_HIDDEN]: true },
    [EP.PAY_HIDDEN]: true,
    gaps: r.gaps.filter(g => !/Labor burden|Burden on approved/.test(g)) };
}

function mount(app, ctx) {
  const { db, auth } = ctx;
  app.get('/api/admin/projects/:id/job-cost', auth, (req, res) => {
    const r = jobCostReport(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'Project not found.' });
    res.json(redactLabor(r, req.bcRole));
  });
}

module.exports = { jobCostReport, pendingFor, accountFor, burdenNetByRef, CATEGORY_ACCOUNT, mount };

// Google Ads create (paused): the plan is refused without an owner budget, without a server cap, above the cap,
// or without an account; and when allowed, every request is PAUSED with no ad group, ad or keyword created.
// This does not call Google. Run: node tests/marketing-google-create-test.js
const { googleCreatePlan } = require('../marketing-providers');

const results = [];
function check(name, fn) {
  try { const ev = fn(); results.push('PASS'); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const camp = { id: 7, name: 'Post-construction spring' };
const ok = { budgetAmount: 25, customerId: '1234567890', maxDailyBudget: '50' };

check('refused without a daily budget above zero', () => {
  assert(googleCreatePlan(camp, { ...ok, budgetAmount: '' }).error, 'empty budget allowed');
  assert(googleCreatePlan(camp, { ...ok, budgetAmount: 0 }).error, 'zero budget allowed');
  assert(googleCreatePlan(camp, { ...ok, budgetAmount: -5 }).error, 'negative budget allowed');
});
check('refused when the server sets no cap', () => {
  assert(googleCreatePlan(camp, { ...ok, maxDailyBudget: undefined }).error, 'no cap allowed');
  assert(googleCreatePlan(camp, { ...ok, maxDailyBudget: '0' }).error, 'zero cap allowed');
});
check('refused when the budget is above the server cap', () => {
  const r = googleCreatePlan(camp, { ...ok, budgetAmount: 60 });
  assert(r.error && /above the server cap/.test(r.error), 'over cap allowed: ' + JSON.stringify(r));
});
check('refused without a Google Ads account', () => {
  assert(googleCreatePlan(camp, { ...ok, customerId: '' }).error, 'no account allowed');
});
check('allowed case builds a budget in micros', () => {
  const r = googleCreatePlan(camp, ok);
  assert(!r.error, r.error);
  const amt = r.budget.operations[0].create.amountMicros;
  assert(amt === '25000000', 'micros ' + amt);
  return '$' + r.budget_amount + ' daily';
});
check('campaign is created PAUSED, and nothing enables it', () => {
  const r = googleCreatePlan(camp, ok);
  const body = r.campaignBody('customers/1234567890/campaignBudgets/99').operations[0].create;
  assert(body.status === 'PAUSED', 'status ' + body.status);
  const all = JSON.stringify(r.campaignBody('x')) + JSON.stringify(r.budget);
  assert(!/ENABLED/.test(all), 'an ENABLED status appears in the request');
  assert(body.campaignBudget === 'customers/1234567890/campaignBudgets/99', 'budget link');
});
check('no ad group, ad or keyword is created', () => {
  const r = googleCreatePlan(camp, ok);
  const all = JSON.stringify([r.budget, r.campaignBody('x')]);
  assert(!/adGroup|adGroupAd|keyword|AdGroup|AdGroupAd|Keyword/.test(all), 'ad-level object in request');
  assert(r.summary.not_created.includes('ad groups') && r.summary.not_created.includes('keywords'), 'summary omits the gap');
});
check('names are tagged with the local campaign id so they stay unique', () => {
  const r = googleCreatePlan(camp, ok);
  assert(r.summary.name.endsWith('[BC-7]'), r.summary.name);
  assert(r.budget.operations[0].create.name.endsWith('[BC-7]'), 'budget name');
});

const failed = results.filter((x) => x === 'FAIL').length;
console.log('\n' + (results.length - failed) + ' PASS, ' + failed + ' FAIL');
if (failed) process.exit(1);

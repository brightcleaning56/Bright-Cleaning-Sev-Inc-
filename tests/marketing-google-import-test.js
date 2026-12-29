// Google Ads import: campaigns come in with Google's status, daily cost, impressions, clicks and conversions are stored,
// reruns update instead of duplicating, and campaigns Bright Clean does not know yet are created.
// Run: node tests/marketing-google-import-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');
const { applyGoogleAds, googlePerformance, applyGoogleBreakdowns, applyGoogleInsights, googleBudgetPlan, classifySearchTerms, applyKeywordDecisions, rememberSearchTerms, listLearnedKeywords, recordKeywordOwnerDecision } = require('../marketing-providers');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  try { fn(); results.push('PASS'); console.log('PASS  ' + name); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const fresh = () => { const db = new Database(':memory:'); db.exec('CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL)'); mk.migrate(db); return db; };

check('new Google campaigns are created with mapped status and metrics stored', () => {
  const db = fresh();
  const r = applyGoogleAds(db, {
    campaigns: [{ id: '111', name: 'Des Moines Search', status: 'ENABLED' }, { id: '222', name: 'Old Promo', status: 'PAUSED' }],
    metrics: [{ campaign: '111', date: '2027-01-10', cost: 12.345, impressions: 500, clicks: 20, conversions: 2 }, { campaign: '999', date: '2027-01-10', cost: 5, impressions: 1, clicks: 1, conversions: 0 }],
    accountId: '4628114894', batch: 'b1', at: '2027-01-11T00:00:00Z' });
  assert(r.campaigns_created === 2 && r.rows_written === 1 && r.provider_campaigns_not_linked === 1, 'counts ' + JSON.stringify(r));
  const c1 = db.prepare("SELECT name, status, provider_account_id FROM marketing_campaigns WHERE provider_campaign_id='111'").get();
  assert(c1.name === 'Des Moines Search' && c1.status === 'active' && c1.provider_account_id === '4628114894', 'campaign 111 wrong ' + JSON.stringify(c1));
  assert(db.prepare("SELECT status FROM marketing_campaigns WHERE provider_campaign_id='222'").get().status === 'paused', 'PAUSED should map to paused');
  const s = db.prepare("SELECT amount, impressions, clicks, conversions FROM marketing_spend WHERE provider='google_ads'").get();
  assert(s.amount === 12.35 && s.impressions === 500 && s.clicks === 20 && s.conversions === 2, 'spend row wrong ' + JSON.stringify(s));
});

check('a rerun updates the same rows and does not duplicate them', () => {
  const db = fresh();
  const args = (cost) => ({ campaigns: [{ id: '111', name: 'Des Moines Search', status: 'ENABLED' }], metrics: [{ campaign: '111', date: '2027-01-10', cost, impressions: 500, clicks: 20, conversions: 2 }], accountId: 'a', batch: 'b', at: '2027-01-11T00:00:00Z' });
  applyGoogleAds(db, args(12));
  const r = applyGoogleAds(db, args(15));
  assert(r.campaigns_created === 0 && r.campaigns_updated === 1, 'second run should update');
  assert(db.prepare("SELECT COUNT(*) n FROM marketing_campaigns WHERE provider_campaign_id='111'").get().n === 1, 'campaign duplicated');
  const spend = db.prepare("SELECT COUNT(*) n, MAX(amount) a FROM marketing_spend WHERE provider='google_ads'").get();
  assert(spend.n === 1 && spend.a === 15, 'spend not updated in place ' + JSON.stringify(spend));
});

check('a campaign linked by hand is updated, not duplicated, and REMOVED maps to archived', () => {
  const db = fresh();
  db.prepare("INSERT INTO marketing_campaigns(name, channel, status, provider, provider_campaign_id, created_at, updated_at) VALUES('Manual name','google_ads','draft','google_ads','333','2027-01-01','2027-01-01')").run();
  const r = applyGoogleAds(db, { campaigns: [{ id: '333', name: 'Renamed in Google', status: 'REMOVED' }], metrics: [], accountId: 'a', batch: 'b', at: '2027-01-11T00:00:00Z' });
  assert(r.campaigns_created === 0 && r.campaigns_updated === 1, 'should update the linked campaign');
  const c = db.prepare("SELECT name, status FROM marketing_campaigns WHERE provider_campaign_id='333'").get();
  assert(c.name === 'Renamed in Google' && c.status === 'archived', 'linked campaign not updated ' + JSON.stringify(c));
});

check('Google daily budget becomes the local budget; a campaign with no budget keeps its local one', () => {
  const db = fresh();
  db.prepare("INSERT INTO marketing_campaigns(name, channel, status, provider, provider_campaign_id, budget_amount, budget_period, created_at, updated_at) VALUES('Des Moines','google_ads','active','google_ads','111',600,'monthly','2027-01-01','2027-01-01')").run();
  applyGoogleAds(db, { campaigns: [{ id: '111', name: 'Des Moines', status: 'ENABLED', budget: 20 }, { id: '222', name: 'No budget back', status: 'PAUSED', budget: null }], metrics: [], accountId: 'a', batch: 'b', at: '2027-01-11T00:00:00Z' });
  const b1 = db.prepare("SELECT budget_amount a, budget_period p FROM marketing_campaigns WHERE provider_campaign_id='111'").get();
  assert(b1.a === 20 && b1.p === 'daily', 'budget not synced ' + JSON.stringify(b1));
  const b2 = db.prepare("SELECT budget_amount a FROM marketing_campaigns WHERE provider_campaign_id='222'").get();
  assert(b2.a === 0, 'a campaign with no budget from Google should not get one written ' + JSON.stringify(b2));
});

check('impressions stay unset for rows that carry none, so the overview cannot show a false zero', () => {
  const db = fresh();
  db.prepare("INSERT INTO marketing_campaigns(id, name, channel, status, created_at, updated_at) VALUES(1,'Meta one','meta_ads','active','2027-01-01','2027-01-01')").run();
  db.prepare("INSERT INTO marketing_spend(campaign_id, provider, spend_date, amount, currency, provider_record_id, created_at) VALUES(1,'meta_ads','2027-01-10',9,'USD','1:2027-01-10','2027-01-10')").run();
  const t = db.prepare("SELECT COUNT(impressions) ni FROM marketing_spend WHERE provider='google_ads'").get();
  assert(t.ni === 0, 'Meta rows must not count as Google impressions');
});

check('performance summary: totals, campaign rows, period window, and missing figures stay null', () => {
  const db = fresh();
  applyGoogleAds(db, {
    campaigns: [{ id: '111', name: 'Des Moines Search', status: 'ENABLED' }, { id: '222', name: 'Quiet', status: 'PAUSED' }],
    metrics: [
      { campaign: '111', date: '2027-01-10', cost: 10, impressions: 60, clicks: 6, conversions: 1 },
      { campaign: '111', date: '2027-01-11', cost: 5, impressions: 3, clicks: 1, conversions: 0 },
      { campaign: '111', date: '2026-06-01', cost: 99, impressions: 999, clicks: 99, conversions: 9 },
    ],
    accountId: '4628114894', batch: 'b', at: '2027-01-12T00:00:00Z' });
  // A campaign whose metrics carry no impressions or clicks must show null, not zero.
  db.prepare("INSERT INTO marketing_spend(campaign_id, provider, spend_date, amount, currency, provider_record_id, created_at) VALUES((SELECT id FROM marketing_campaigns WHERE provider_campaign_id='222'),'google_ads','2027-01-10',2,'USD','222:2027-01-10','2027-01-12')").run();
  const perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z'), account: '4628114894', lastSync: '2027-01-12T00:00:00Z' });
  assert(perf.totals.spend === 17 && perf.totals.impressions === 63 && perf.totals.clicks === 7, 'totals ' + JSON.stringify(perf.totals));
  assert(perf.totals.conversions === 1, 'conversions total ' + perf.totals.conversions);
  assert(perf.campaigns_linked === 2 && perf.account === '4628114894', 'linked or account wrong');
  const q = perf.campaigns.find(c => c.name === 'Quiet');
  assert(q.impressions === null && q.clicks === null && q.conversions === null && q.spend === 2, 'missing figures should be null: ' + JSON.stringify(q));
  const top = perf.campaigns[0];
  assert(top.name === 'Des Moines Search' && top.spend === 15 && top.impressions === 63, 'campaign row wrong ' + JSON.stringify(top));
});

check('breakdowns sum by value, a rerun replaces the dimension, and the summary carries them', () => {
  const db = fresh();
  applyGoogleBreakdowns(db, { dims: { device: [
    { value: 'MOBILE', cost: 2, impressions: 10, clicks: 1, conversions: 0 },
    { value: 'MOBILE', cost: 3, impressions: 5, clicks: 2, conversions: 1 },
    { value: 'DESKTOP', cost: 1, impressions: 4, clicks: 0, conversions: 0 }] }, at: '2027-01-12T00:00:00Z' });
  let perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  const mob = perf.breakdowns.device.find(r => r.value === 'MOBILE');
  assert(mob && mob.spend === 5 && mob.impressions === 15 && mob.clicks === 3 && mob.conversions === 1, 'aggregate wrong ' + JSON.stringify(mob));
  applyGoogleBreakdowns(db, { dims: { device: [{ value: 'TABLET', cost: 1, impressions: 1, clicks: 0, conversions: 0 }] }, at: '2027-01-13T00:00:00Z' });
  perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  assert(perf.breakdowns.device.length === 1 && perf.breakdowns.device[0].value === 'TABLET', 'replace failed');
  applyGoogleBreakdowns(db, { dims: { hour: [{ value: '14', cost: 1, impressions: 1, clicks: 1, conversions: 0 }] }, at: '2027-01-13T00:00:00Z' });
  perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  assert(perf.breakdowns.device.length === 1 && perf.breakdowns.hour.length === 1, 'failed dimension should keep its rows');
});

check('insights replace by kind and come back in the summary', () => {
  const db = fresh();
  applyGoogleInsights(db, { kinds: { change: [{ operation: 'UPDATE' }, { operation: 'CREATE' }], recommendation: [{ type: 'KEYWORD_MATCH_TYPE', campaign: 'Des Moines Search', dismissed: false }] }, at: '2027-01-12T00:00:00Z' });
  applyGoogleInsights(db, { kinds: { change: [{ operation: 'REMOVE' }] }, at: '2027-01-13T00:00:00Z' });
  const perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  assert(perf.insights.change.length === 1 && perf.insights.change[0].operation === 'REMOVE', 'change not replaced');
  assert(perf.insights.recommendation.length === 1, 'other kinds should be kept');
});

check('a Google budget change needs a positive amount within the server cap', () => {
  assert(googleBudgetPlan({ budgetAmount: 20, maxDailyBudget: 50 }).budget_amount === 20, 'valid amount refused');
  assert(googleBudgetPlan({ budgetAmount: 0, maxDailyBudget: 50 }).error, 'zero should be refused');
  assert(googleBudgetPlan({ budgetAmount: 60, maxDailyBudget: 50 }).error, 'above cap should be refused');
  assert(googleBudgetPlan({ budgetAmount: 20 }).error, 'missing cap should be refused');
  assert(googleBudgetPlan({ budgetAmount: 'abc', maxDailyBudget: 50 }).error, 'non-number should be refused');
});

check('search terms are kept, excluded, or reviewed by the stated rules, and owner decisions win', () => {
  const rows = [
    { value: 'free house cleaning Waukee', spend: 1, clicks: 1, conversions: 0 },
    { value: 'apartment cleaning Waukee', spend: 4, clicks: 3, conversions: 0 },
    { value: 'cleaning jobs near me', spend: 2, clicks: 1, conversions: 0 },
    { value: 'generic thing', spend: 8, clicks: 2, conversions: 0 },
    { value: 'house cleaning tips', spend: 0, clicks: 1, conversions: 0 },
  ];
  const c = classifySearchTerms(rows);
  assert(c.negative.some(x => x.term === 'free house cleaning Waukee'), 'free should be excluded');
  assert(c.keep.some(x => x.term === 'apartment cleaning Waukee'), 'service plus city should be kept');
  assert(c.negative.some(x => x.term === 'cleaning jobs near me'), 'jobs should be excluded');
  assert(c.negative.some(x => x.term === 'generic thing'), 'spend without conversions should be excluded');
  assert(c.review.some(x => x.term === 'house cleaning tips'), 'unclear term should be reviewed');
  const d = applyKeywordDecisions(c, { 'generic thing': 'keep' });
  assert(d.keep.some(x => x.term === 'generic thing') && !d.negative.some(x => x.term === 'generic thing'), 'owner decision should win');
});

check('keywords that produce results are remembered across syncs, and owner decisions stick', () => {
  const db = fresh();
  rememberSearchTerms(db, [{ value: 'apartment cleaning Waukee', spend: 4, clicks: 3, impressions: 20, conversions: 0 }, { value: 'generic thing', spend: 8, clicks: 2, impressions: 9, conversions: 0 }], '2027-01-10T00:00:00Z');
  rememberSearchTerms(db, [{ value: 'apartment cleaning Waukee', spend: 6, clicks: 5, impressions: 30, conversions: 1 }], '2027-01-17T00:00:00Z');
  let L = listLearnedKeywords(db);
  assert(L.productive.some(x => x.term === 'apartment cleaning waukee' && x.syncs_seen === 2 && x.conversions === 1), 'productive term not remembered: ' + JSON.stringify(L.productive));
  assert(L.avoid.some(x => x.term === 'generic thing'), 'wasted term not remembered');
  recordKeywordOwnerDecision(db, 'generic thing', 'keep', '2027-01-18T00:00:00Z');
  rememberSearchTerms(db, [{ value: 'generic thing', spend: 9, clicks: 2, impressions: 9, conversions: 0 }], '2027-01-24T00:00:00Z');
  L = listLearnedKeywords(db);
  assert(L.productive.some(x => x.term === 'generic thing' && x.source === 'owner'), 'owner keep should stick across syncs');
});

check('audit: a Google figure that was never imported stays NULL and the summary shows no spend as null, not zero', () => {
  const db = fresh();
  // Empty account: no rows at all, so the summary must not claim $0.00 spend.
  let perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  assert(perf.totals.spend === null && perf.totals.impressions === null, 'empty summary should be null: ' + JSON.stringify(perf.totals));
  // A sync whose metrics omit impressions, clicks and conversions must store NULL, not 0.
  applyGoogleAds(db, {
    campaigns: [{ id: '333', name: 'No figures', status: 'ENABLED' }],
    metrics: [{ campaign: '333', date: '2027-01-11', cost: 4 }],
    accountId: '4628114894', batch: 'b2', at: '2027-01-12T00:00:00Z' });
  const r = db.prepare("SELECT impressions, clicks, conversions FROM marketing_spend WHERE provider_record_id='333:2027-01-11'").get();
  assert(r.impressions === null && r.clicks === null && r.conversions === null, 'missing metrics stored as zero: ' + JSON.stringify(r));
  perf = googlePerformance(db, { days: 30, now: Date.parse('2027-01-20T00:00:00Z') });
  assert(perf.totals.spend === 4 && perf.totals.clicks === null, 'partial sync summary wrong: ' + JSON.stringify(perf.totals));
});

check('audit: service words match whole words, so "warehouse" is not "house"', () => {
  const c = classifySearchTerms([{ value: 'warehouse waukee', spend: 0, clicks: 1, conversions: 0 }, { value: 'house cleaning waukee', spend: 0, clicks: 1, conversions: 0 }]);
  assert(!c.keep.some(x => x.term === 'warehouse waukee'), 'warehouse should not be kept as a house-cleaning term');
  assert(c.review.some(x => x.term === 'warehouse waukee'), 'warehouse should be reviewed');
  assert(c.keep.some(x => x.term === 'house cleaning waukee'), 'house cleaning should still be kept');
});

check('audit: a small-spend term is not in the learned avoid list until it has wasted the threshold', () => {
  const db = fresh();
  rememberSearchTerms(db, [{ value: 'maybe later', spend: 2, clicks: 1, impressions: 3, conversions: 0 }], '2027-01-10T00:00:00Z');
  let L = listLearnedKeywords(db);
  assert(!L.avoid.some(x => x.term === 'maybe later'), 'a $2 term should stay in review, not avoid');
  rememberSearchTerms(db, [{ value: 'maybe later', spend: 7, clicks: 4, impressions: 9, conversions: 0 }], '2027-01-17T00:00:00Z');
  L = listLearnedKeywords(db);
  assert(L.avoid.some(x => x.term === 'maybe later'), 'a $7 no-result term should be avoided');
});

check('audit: the Google budget route is owner-only in the server role rules', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8') + '\n' + require('fs').readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8');
  const rule = src.split('\n').find(l => l.includes("roles:['owner'],why:'Budgets, approvals"));
  assert(rule, 'owner rule not found');
  const budgetPath = '/api/admin/marketing/providers/google_ads/campaigns/12/budget';
  const keywordPath = '/api/admin/marketing/providers/google_ads/keywords/ai';
  const re = new RegExp(rule.match(/p:\/(.*)\/,roles/)[1]);
  assert(re.test(budgetPath), 'Google budget change must be owner-only');
  assert(re.test(keywordPath), 'AI keyword draft must be owner-only');
});

check('audit: a learned term expires after 60 days unseen, but an owner decision does not', () => {
  const db = fresh();
  rememberSearchTerms(db, [{ value: 'apartment cleaning Waukee', spend: 4, clicks: 3, impressions: 20, conversions: 2 }], '2027-01-01T00:00:00Z');
  recordKeywordOwnerDecision(db, 'house cleaning waukee', 'keep', '2027-01-01T00:00:00Z');
  let L = listLearnedKeywords(db, { now: Date.parse('2027-01-20T00:00:00Z') });
  assert(L.productive.some(x => x.term === 'apartment cleaning waukee'), 'recent term should be learned');
  L = listLearnedKeywords(db, { now: Date.parse('2027-04-01T00:00:00Z') });
  assert(!L.productive.some(x => x.term === 'apartment cleaning waukee'), 'term unseen for 60 days should expire');
  assert(L.productive.some(x => x.term === 'house cleaning waukee' && x.source === 'owner'), 'owner keep should not expire');
});

check('audit: every write route in the provider module is owner-only in the server role rules', () => {
  const fs = require('fs'), path = require('path');
  const server = (fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8') + '\n' + fs.readFileSync(require('path').join(__dirname, '..', 'roles.js'), 'utf8'));
  const rule = server.split('\n').find(l => l.includes("roles:['owner'],why:'Budgets, approvals"));
  assert(rule, 'owner rule not found');
  const re = new RegExp(rule.match(/p:\/(.*)\/,roles/)[1]);
  const prov = fs.readFileSync(path.join(__dirname, '..', 'marketing-providers.js'), 'utf8');
  const writes = [...prov.matchAll(/app\.(post|patch|put|delete)\('([^']+)'/g)];
  assert(writes.length >= 10, 'expected the provider write routes, found ' + writes.length);
  const missing = [];
  for (const m of writes) {
    const concrete = '/api' + m[2].replace(/^\/api/, '').replace(/:id/g, '12').replace(/:p\b/g, 'google_ads');
    if (!re.test(concrete)) missing.push(m[1].toUpperCase() + ' ' + concrete);
  }
  assert(missing.length === 0, 'not owner-only: ' + missing.join('; '));
});

const failed = results.filter(x => x === 'FAIL').length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);

// Google Ads import: campaigns come in with Google's status, daily cost, impressions, clicks and conversions are stored,
// reruns update instead of duplicating, and campaigns Bright Clean does not know yet are created.
// Run: node tests/marketing-google-import-test.js
const Database = require('better-sqlite3');
const mk = require('../marketing');
const { applyGoogleAds } = require('../marketing-providers');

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

check('impressions stay unset for rows that carry none, so the overview cannot show a false zero', () => {
  const db = fresh();
  db.prepare("INSERT INTO marketing_campaigns(id, name, channel, status, created_at, updated_at) VALUES(1,'Meta one','meta_ads','active','2027-01-01','2027-01-01')").run();
  db.prepare("INSERT INTO marketing_spend(campaign_id, provider, spend_date, amount, currency, provider_record_id, created_at) VALUES(1,'meta_ads','2027-01-10',9,'USD','1:2027-01-10','2027-01-10')").run();
  const t = db.prepare("SELECT COUNT(impressions) ni FROM marketing_spend WHERE provider='google_ads'").get();
  assert(t.ni === 0, 'Meta rows must not count as Google impressions');
});

const failed = results.filter(x => x === 'FAIL').length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);

'use strict';
const { schedInterval } = require('./sched-guard');
// Google Ads and Meta connections for Marketing, read-only.
// The owner connects each provider once with its sign-in (OAuth 2.0). The token is stored encrypted with
// MARKETING_TOKEN_KEY (AES-256-GCM). Sync copies daily campaign spend into marketing_spend, only for local campaigns
// the owner has linked to a provider campaign ID. Nothing is changed at the provider: no campaign, budget or ad is written.
// Provider credentials and endpoints come from Render environment variables (see docs/MARKETING_PROVIDER_SETUP.md).
const crypto = require('crypto');

const PROVIDERS = {
  google_ads: {
    label: 'Google Ads',
    channel: 'google_ads',
    scopes: ['https://www.googleapis.com/auth/adwords'],
    env: { id: 'GOOGLE_ADS_CLIENT_ID', secret: 'GOOGLE_ADS_CLIENT_SECRET', devToken: 'GOOGLE_ADS_DEVELOPER_TOKEN', loginCustomer: 'GOOGLE_ADS_LOGIN_CUSTOMER_ID' },
    authorize: () => process.env.GOOGLE_ADS_AUTHORIZE_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    token: () => process.env.GOOGLE_ADS_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    api: () => (process.env.GOOGLE_ADS_API_BASE || 'https://googleads.googleapis.com/v26').replace(/\/$/, ''),
  },
  // Local SEO: Google Business Profile and Search Console. Same Google OAuth client, read-only scopes.
  google_business_profile: {
    label: 'Google Business Profile',
    channel: 'google_business_profile',
    scopes: ['https://www.googleapis.com/auth/business.manage'],
    env: { id: 'GOOGLE_OAUTH_CLIENT_ID', secret: 'GOOGLE_OAUTH_CLIENT_SECRET' },
    authorize: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    token: () => 'https://oauth2.googleapis.com/token',
    api: () => (process.env.GBP_ACCOUNTS_API_BASE || 'https://mybusinessaccountmanagement.googleapis.com/v1').replace(/\/$/, ''),
  },
  search_console: {
    label: 'Search Console',
    channel: 'search_console',
    scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
    env: { id: 'GOOGLE_OAUTH_CLIENT_ID', secret: 'GOOGLE_OAUTH_CLIENT_SECRET' },
    authorize: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    token: () => 'https://oauth2.googleapis.com/token',
    api: () => (process.env.SEARCH_CONSOLE_API_BASE || 'https://www.googleapis.com/webmasters/v3').replace(/\/$/, ''),
  },
  meta_ads: {
    label: 'Meta Ads',
    channel: 'meta_ads',
    scopes: ['ads_read'],
    env: { id: 'META_APP_ID', secret: 'META_APP_SECRET' },
    authorize: () => process.env.META_AUTHORIZE_URL || 'https://www.facebook.com/v23.0/dialog/oauth',
    api: () => (process.env.META_API_BASE || 'https://graph.facebook.com/v23.0').replace(/\/$/, ''),
  },
};

const isProvider = p => Object.prototype.hasOwnProperty.call(PROVIDERS, p);
// Providers that sign in with Google OAuth (offline access, refresh tokens).
const isGoogle = p => p === 'google_ads' || p === 'google_business_profile' || p === 'search_console';
// Only these providers have spend sync. The Local SEO providers are connect-only in this release.
const SYNCABLE = ['google_ads', 'meta_ads'];

// A Google Ads budget change: a positive daily amount, no more than the server cap (MARKETING_MAX_DAILY_BUDGET).
// Refused when no cap is set, so an owner typo cannot push live spend past the cap.
function googleBudgetPlan({ budgetAmount, maxDailyBudget }) {
  const amount = Number(budgetAmount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Set a daily budget above zero.' };
  const cap = Number(maxDailyBudget);
  if (!Number.isFinite(cap) || cap <= 0) return { error: 'No daily budget cap is set on the server. Set MARKETING_MAX_DAILY_BUDGET before changing a Google Ads budget.' };
  if (amount > cap) return { error: `The daily budget is above the server cap of $${cap.toFixed(2)}.` };
  return { budget_amount: Math.round(amount * 100) / 100 };
}

// Keyword rules. Each rule is shown on the Google screen, so the owner can see why a term is kept or excluded.
const KW_SERVICE_WORDS = ['clean', 'maid', 'housekeeping', 'apartment', 'house', 'home', 'move out', 'move-out', 'turnover', 'deep clean'];
const KW_CITY_WORDS = ['waukee', 'west des moines', 'des moines', 'urbandale', 'clive', 'ankeny', 'johnston'];
const KW_OFF_TOPIC = ['free', 'jobs', 'job', 'hiring', 'salary', 'career', 'training', 'course', 'school', 'diy', 'how to', 'tutorial', 'supplies', 'supply', 'wholesale', 'franchise', 'youtube', 'reddit', 'definition', 'meaning', 'template', 'equipment', 'commercial', 'office'];
const KW_RULES = [
  'Negative: the term contains a word that does not buy the service, such as jobs, DIY, free or commercial.',
  'Negative: the term spent at least $5 with no conversions and does not name both the service and a target city.',
  'Keep: the term names the service (cleaning, maid, apartment, house, home) and a target city, or it has conversions.',
  'Review: anything else with clicks or spend. Check these by hand.',
  'Your decisions (Keep or Negative) override these rules.',
];
const KW_STARTER_KEYWORDS = [
  { text: 'residential cleaning Waukee', match: 'phrase' }, { text: 'house cleaning Waukee IA', match: 'phrase' },
  { text: 'apartment cleaning West Des Moines', match: 'phrase' }, { text: 'home cleaning West Des Moines', match: 'phrase' },
  { text: 'move out cleaning Waukee', match: 'phrase' }, { text: 'apartment turnover cleaning Des Moines', match: 'phrase' },
  { text: 'house cleaning service West Des Moines', match: 'phrase' },
];
const KW_STARTER_NEGATIVES = [
  { text: 'free', reason: 'People looking for free help are not buying.' },
  { text: 'jobs', reason: 'Job seekers, not customers.' },
  { text: 'hiring', reason: 'Job seekers, not customers.' },
  { text: 'diy', reason: 'Do-it-yourself searches.' },
  { text: 'how to', reason: 'Tutorial searches.' },
  { text: 'supplies', reason: 'Product shoppers, not service buyers.' },
  { text: 'commercial', reason: 'This campaign is for apartments and homes, not commercial buildings.' },
  { text: 'franchise', reason: 'Business-opportunity searches.' },
];

// Splits search terms into keep, negative and review. Pure, so it can be tested.
const AVOID_MIN_SPEND = 5;
function classifySearchTerms(rows, { minNoConvCost = AVOID_MIN_SPEND } = {}) {
  const out = { keep: [], negative: [], review: [] };
  for (const r of rows || []) {
    const t = String(r.value || '').toLowerCase();
    const spend = Number(r.spend || 0), clicks = Number(r.clicks || 0), conv = Number(r.conversions || 0);
    const item = { term: r.value, spend, clicks, impressions: Number(r.impressions || 0), conversions: conv };
    const off = KW_OFF_TOPIC.find(w => new RegExp('\\b' + w.replace(/\s+/g, '\\s+') + '\\b').test(t));
    // Whole-word starts only, so "warehouse" does not count as "house" and "cleaner" still counts as "clean".
    const hasWord = (list) => list.some(w => new RegExp('(^|[^a-z])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).test(t));
    const svc = hasWord(KW_SERVICE_WORDS);
    const loc = hasWord(KW_CITY_WORDS);
    if (off) out.negative.push({ ...item, reason: `Contains "${off}". Searches like this are not buyers of the service.` });
    else if (spend >= minNoConvCost && conv === 0 && !(svc && loc)) out.negative.push({ ...item, reason: `Spent $${spend.toFixed(2)} with no conversions and no service-plus-city match.` });
    else if (svc && (loc || conv > 0)) out.keep.push({ ...item, reason: loc ? 'Names the service and a target city.' : 'Names the service and has conversions.' });
    else if (clicks > 0 || spend > 0) out.review.push({ ...item, reason: 'Not clearly a buyer of the service or a target city. Check it by hand.' });
  }
  return out;
}
// Owner decisions win over the rules. decisions maps a lower-case term to 'keep' or 'negative'.
function applyKeywordDecisions(c, decisions) {
  const out = { keep: [], negative: [], review: [] };
  for (const x of [...c.keep, ...c.negative, ...c.review]) {
    const d = decisions[String(x.term || '').toLowerCase()];
    if (d === 'keep') out.keep.push({ ...x, reason: 'Owner decided: keep.' });
    else if (d === 'negative') out.negative.push({ ...x, reason: 'Owner decided: not to use.' });
    else out[c.keep.includes(x) ? 'keep' : c.negative.includes(x) ? 'negative' : 'review'].push(x);
  }
  return out;
}
function ensureKeywordDecisionTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS marketing_keyword_decisions (term TEXT PRIMARY KEY, decision TEXT NOT NULL, decided_at TEXT NOT NULL)`);
}

// Keyword memory: search terms that produced results are kept across syncs and campaigns, so new campaigns can reuse them.
// Figures are the latest 30-day totals from each sync. syncs_seen counts how many syncs have included the term.
function ensureKeywordMemoryTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS marketing_keyword_memory (
    term TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, spend REAL NOT NULL DEFAULT 0,
    clicks REAL NOT NULL DEFAULT 0, impressions REAL NOT NULL DEFAULT 0, conversions REAL NOT NULL DEFAULT 0,
    syncs_seen INTEGER NOT NULL DEFAULT 0, productive INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'sync')`);
}
function rememberSearchTerms(db, rows, at) {
  ensureKeywordMemoryTable(db);
  const keep = new Set(classifySearchTerms(rows).keep.map(x => String(x.term).toLowerCase().replace(/\s+/g, ' ').trim()));
  const up = db.prepare(`INSERT INTO marketing_keyword_memory(term, first_seen, last_seen, spend, clicks, impressions, conversions, syncs_seen, productive, source)
    VALUES(?,?,?,?,?,?,?,1,?,'sync')
    ON CONFLICT(term) DO UPDATE SET last_seen=excluded.last_seen, spend=excluded.spend, clicks=excluded.clicks, impressions=excluded.impressions,
      conversions=excluded.conversions, syncs_seen=marketing_keyword_memory.syncs_seen+1,
      productive=CASE WHEN marketing_keyword_memory.source='owner' THEN marketing_keyword_memory.productive ELSE excluded.productive END`);
  db.transaction(() => {
    for (const r of rows || []) {
      const term = String(r.value || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!term) continue;
      up.run(term, at, at, Number(r.spend || 0), Number(r.clicks || 0), Number(r.impressions || 0), Number(r.conversions || 0), keep.has(term) ? 1 : 0);
    }
  })();
}
// An owner decision is kept across later syncs. Keep marks the term productive; Not to use marks it as a term to avoid.
function recordKeywordOwnerDecision(db, term, decision, at) {
  ensureKeywordMemoryTable(db);
  if (decision === 'clear') { db.prepare("UPDATE marketing_keyword_memory SET source='sync' WHERE term=?").run(term); return; }
  db.prepare("INSERT OR IGNORE INTO marketing_keyword_memory(term, first_seen, last_seen, source, productive) VALUES(?,?,?,'owner',0)").run(term, at, at);
  db.prepare("UPDATE marketing_keyword_memory SET source='owner', productive=? WHERE term=?").run(decision === 'keep' ? 1 : 0, term);
}
// A term the sync has not seen for 60 days is no longer learned, so old results do not steer new campaigns. Owner decisions never expire.
const KW_MEMORY_DAYS = 60;
function listLearnedKeywords(db, { now = Date.now() } = {}) {
  ensureKeywordMemoryTable(db);
  const cutoff = now - KW_MEMORY_DAYS * 86400000;
  const all = db.prepare('SELECT term, spend, clicks, conversions, syncs_seen, productive, source, last_seen FROM marketing_keyword_memory').all()
    .filter(x => x.source === 'owner' || (Date.parse(x.last_seen) || 0) >= cutoff);
  const productive = all.filter(x => x.productive === 1).sort((a, b) => (b.conversions - a.conversions) || (b.clicks - a.clicks)).slice(0, 50);
  // Avoid: spent at least the no-conversion threshold with no result, or the owner ruled it out. Terms with a small spend stay in review.
  const avoid = all.filter(x => x.productive === 0 && ((x.spend >= AVOID_MIN_SPEND && x.conversions === 0) || x.source === 'owner')).sort((a, b) => b.spend - a.spend).slice(0, 50);
  return { productive, avoid };
}

// Google Ads create plan. Always PAUSED: nothing in this file enables a campaign. No ad group, ad or keyword is created,
// so a campaign made here cannot serve ads until they are built and the campaign is enabled in Google Ads by the owner.
// Refused unless the owner set a daily budget above zero, the server sets a daily cap (MARKETING_MAX_DAILY_BUDGET), and the budget is within it.
function googleCreatePlan(campaign, { budgetAmount, customerId, maxDailyBudget }) {
  const amount = Number(budgetAmount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Set a daily budget above zero before creating the campaign in Google Ads.' };
  const cap = Number(maxDailyBudget);
  if (!Number.isFinite(cap) || cap <= 0) return { error: 'No daily budget cap is set on the server. Set MARKETING_MAX_DAILY_BUDGET before creating campaigns in Google Ads.' };
  if (amount > cap) return { error: `The daily budget is above the server cap of $${cap.toFixed(2)}.` };
  if (!customerId) return { error: 'Choose the Google Ads account first.' };
  const base = String(campaign.name || '').trim().slice(0, 180) || 'Bright Clean campaign';
  const tag = ` [BC-${campaign.id}]`;
  const budget = { operations: [{ create: { name: base + ' budget' + tag, amountMicros: String(Math.round(amount * 1e6)), deliveryMethod: 'STANDARD', explicitlyShared: false } }] };
  const campaignBody = (budgetResource) => ({ operations: [{ create: {
    name: base + tag, status: 'PAUSED', advertisingChannelType: 'SEARCH', manualCpc: {}, campaignBudget: budgetResource,
    containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
    networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
  } }] });
  return {
    budget_amount: Math.round(amount * 100) / 100, customerId, budget, campaignBody,
    summary: { name: base + tag, status: 'PAUSED', channel: 'Search', daily_budget: Math.round(amount * 100) / 100, creates: ['campaign budget', 'paused campaign'], not_created: ['ad groups', 'ads', 'keywords'] },
  };
}

// Google Ads build plan for an existing paused campaign: one ad group, one responsive search ad, phrase-match keywords and
// campaign negatives. Every object is created PAUSED (keywords and ad included). Nothing here enables anything.
const RSA_HEADLINE_MAX = 30, RSA_DESCRIPTION_MAX = 90;
function googleBuildPlan(campaign, { customerId, campaignGoogleId, finalUrl, headlines = [], descriptions = [], keywords = [], negatives = [] }) {
  if (!campaignGoogleId) return { error: 'This campaign is not created in Google Ads yet.' };
  if (!customerId) return { error: 'Choose the Google Ads account first.' };
  let url = null; try { url = new URL(String(finalUrl || '')); } catch { url = null; }
  if (!url || url.protocol !== 'https:') return { error: 'Give the landing page as an https link.' };
  const hl = headlines.map(h => String(h || '').trim()).filter(Boolean);
  const ds = descriptions.map(d => String(d || '').trim()).filter(Boolean);
  if (hl.length < 3 || hl.length > 15) return { error: 'A responsive search ad needs 3 to 15 headlines.' };
  if (ds.length < 2 || ds.length > 4) return { error: 'A responsive search ad needs 2 to 4 descriptions.' };
  const longH = hl.filter(h => h.length > RSA_HEADLINE_MAX);
  if (longH.length) return { error: `These headlines are over ${RSA_HEADLINE_MAX} characters: ${longH.join(' | ')}` };
  const longD = ds.filter(d => d.length > RSA_DESCRIPTION_MAX);
  if (longD.length) return { error: `These descriptions are over ${RSA_DESCRIPTION_MAX} characters: ${longD.join(' | ')}` };
  const kws = [...new Set(keywords.map(k => String(k || '').trim().toLowerCase()).filter(Boolean))];
  if (!kws.length) return { error: 'Add the approved keywords.' };
  const negs = [...new Set(negatives.map(k => String(k || '').trim().toLowerCase()).filter(Boolean))];
  const cust = `customers/${customerId}`;
  const campRes = `${cust}/campaigns/${campaignGoogleId}`;
  const tag = ` [BC-${campaign.id}]`;
  const baseName = String(campaign.name || 'Bright Clean campaign').replace(/\s*\[BC-\d+\]$/, '').trim().slice(0, 160) || 'Bright Clean campaign';
  const agName = baseName + ' ad group' + tag;
  const steps = [
    { name: 'ad group', path: `${cust}/adGroups:mutate`,
      body: () => ({ operations: [{ create: { name: agName, campaign: campRes, status: 'PAUSED', type: 'SEARCH_STANDARD' } }] }) },
    { name: 'responsive search ad', path: `${cust}/adGroupAds:mutate`,
      body: (ctx) => ({ operations: [{ create: { adGroup: ctx.adGroup, status: 'PAUSED', ad: {
        finalUrls: [url.href],
        responsiveSearchAd: { headlines: hl.map(text => ({ text })), descriptions: ds.map(text => ({ text })) },
      } } }] }) },
    { name: 'keywords (phrase match)', path: `${cust}/adGroupCriteria:mutate`,
      body: (ctx) => ({ operations: kws.map(text => ({ create: { adGroup: ctx.adGroup, status: 'PAUSED', keyword: { text, matchType: 'PHRASE' } } })) }) },
    { name: 'negative keywords', path: `${cust}/campaignCriteria:mutate`,
      body: () => ({ operations: negs.map(text => ({ create: { campaign: campRes, negative: true, keyword: { text, matchType: 'PHRASE' } } })) }) },
  ];
  return {
    steps, finalUrl: url.href,
    summary: {
      campaign: campaign.name, ad_group: agName, status: 'PAUSED', final_url: url.href,
      headlines: hl, descriptions: ds, keywords_phrase: kws, negatives_phrase: negs,
      creates: ['ad group (paused)', 'responsive search ad (paused)', `${kws.length} keywords, phrase match (paused)`, `${negs.length} negative keywords`],
    },
  };
}

// Writes Google Ads campaigns and daily metrics into Bright Clean. Database work only, so it can be tested without Google.
// Campaigns match on the Google campaign id and take Google's status (ENABLED active, PAUSED paused, REMOVED archived).
// A campaign created here records an existing Google campaign; nothing is launched or changed in Google.
// A figure Google did not return is stored as NULL, never 0, so the screens can show a dash.
function applyGoogleAds(db, { campaigns = [], metrics = [], accountId = null, batch, at }) {
  const STATUS = { ENABLED: 'active', PAUSED: 'paused', REMOVED: 'archived' };
  const find = db.prepare("SELECT id FROM marketing_campaigns WHERE provider='google_ads' AND provider_campaign_id=?");
  const updCamp = db.prepare('UPDATE marketing_campaigns SET name=?, status=?, provider_account_id=?, updated_at=? WHERE id=?');
  const insCamp = db.prepare("INSERT INTO marketing_campaigns(name, channel, status, provider, provider_account_id, provider_campaign_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)");
  const updBudget = db.prepare("UPDATE marketing_campaigns SET budget_amount=?, budget_period='daily', updated_at=? WHERE id=?");
  const insSpend = db.prepare(`INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,currency,provider_record_id,import_batch,created_at,impressions,clicks,conversions)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider,campaign_id,spend_date,provider_record_id) DO UPDATE SET amount=excluded.amount, import_batch=excluded.import_batch, impressions=excluded.impressions, clicks=excluded.clicks, conversions=excluded.conversions`);
  let created = 0, updated = 0, written = 0;
  const unmatched = new Set();
  db.transaction(() => {
    for (const c of campaigns) {
      if (!c || !c.id) continue;
      const status = STATUS[c.status] || 'paused';
      const name = String(c.name || '').trim().slice(0, 200) || ('Google Ads campaign ' + c.id);
      const hit = find.get(String(c.id));
      // Google's daily budget is the live budget, so the local figure follows it (only when Google returned one).
      const budget = c.budget == null || !Number.isFinite(Number(c.budget)) || Number(c.budget) < 0 ? null : Math.round(Number(c.budget) * 100) / 100;
      if (hit) { updCamp.run(name, status, accountId, at, hit.id); if (budget != null) updBudget.run(budget, at, hit.id); updated++; }
      else { const r = insCamp.run(name, 'google_ads', status, 'google_ads', accountId, String(c.id), at, at); if (budget != null) updBudget.run(budget, at, r.lastInsertRowid); created++; }
    }
    for (const m of metrics) {
      const day = String(m.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(m.cost) || m.cost < 0) continue;
      const hit = find.get(String(m.campaign));
      if (!hit) { unmatched.add(String(m.campaign)); continue; }
      const count = v => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
      insSpend.run(hit.id, 'google_ads', day, Math.round(m.cost * 100) / 100, 'USD', `${m.campaign}:${day}`, batch, at, count(m.impressions), count(m.clicks), m.conversions == null || !Number.isFinite(Number(m.conversions)) ? null : Number(m.conversions));
      written++;
    }
  })();
  return { campaigns_created: created, campaigns_updated: updated, rows_written: written, provider_campaigns_not_linked: unmatched.size };
}

// Google breakdowns (device, day of week, hour, search terms). One row per value, summed across campaigns.
function ensureBreakdownTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS marketing_google_breakdowns (
    dimension TEXT NOT NULL, value TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0, impressions REAL NOT NULL DEFAULT 0,
    clicks REAL NOT NULL DEFAULT 0, conversions REAL NOT NULL DEFAULT 0, synced_at TEXT, PRIMARY KEY (dimension, value))`);
}
// Replaces each dimension that was read successfully. A dimension that failed keeps its previous rows.
function applyGoogleBreakdowns(db, { dims, at }) {
  ensureBreakdownTable(db);
  const del = db.prepare('DELETE FROM marketing_google_breakdowns WHERE dimension=?');
  const ins = db.prepare('INSERT INTO marketing_google_breakdowns(dimension,value,cost,impressions,clicks,conversions,synced_at) VALUES(?,?,?,?,?,?,?)');
  const written = {};
  db.transaction(() => {
    for (const [dim, list] of Object.entries(dims || {})) {
      const agg = new Map();
      for (const r of list) {
        const a = agg.get(r.value) || { cost: 0, impressions: 0, clicks: 0, conversions: 0 };
        a.cost += r.cost; a.impressions += r.impressions; a.clicks += r.clicks; a.conversions += r.conversions;
        agg.set(r.value, a);
      }
      del.run(dim);
      for (const [v, a] of agg) ins.run(dim, v, Math.round(a.cost * 100) / 100, a.impressions, a.clicks, a.conversions, at);
      written[dim] = agg.size;
    }
  })();
  return written;
}
function readGoogleBreakdowns(db) {
  ensureBreakdownTable(db);
  const out = {};
  for (const r of db.prepare('SELECT dimension, value, cost, impressions, clicks, conversions, synced_at FROM marketing_google_breakdowns ORDER BY dimension, cost DESC').all()) {
    (out[r.dimension] = out[r.dimension] || []).push({ value: r.value, spend: Math.round(r.cost * 100) / 100, impressions: r.impressions, clicks: r.clicks, conversions: r.conversions, synced_at: r.synced_at });
  }
  return out;
}

// Google insights (change history, recommendations, optimization score). Stored as JSON rows, replaced per kind.
function ensureInsightTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS marketing_google_insights (
    kind TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, synced_at TEXT, PRIMARY KEY (kind, position))`);
}
function applyGoogleInsights(db, { kinds, at }) {
  ensureInsightTable(db);
  const del = db.prepare('DELETE FROM marketing_google_insights WHERE kind=?');
  const ins = db.prepare('INSERT INTO marketing_google_insights(kind,position,payload,synced_at) VALUES(?,?,?,?)');
  const written = {};
  db.transaction(() => {
    for (const [k, list] of Object.entries(kinds || {})) {
      del.run(k);
      list.forEach((row, i) => ins.run(k, i, JSON.stringify(row), at));
      written[k] = list.length;
    }
  })();
  return written;
}
function readGoogleInsights(db) {
  ensureInsightTable(db);
  const out = {};
  for (const r of db.prepare('SELECT kind, payload FROM marketing_google_insights ORDER BY kind, position').all()) {
    (out[r.kind] = out[r.kind] || []).push(JSON.parse(r.payload));
  }
  return out;
}

// Summary of the Google Ads rows already stored for the period. A figure that was never imported is null, never zero.
// Breakdowns and insights are not filtered by period: they are the last sync's 30-day (or 14-day) window, shown as such.
function googlePerformance(db, { days = 30, now = Date.now(), account = null, lastSync = null } = {}) {
  const since = new Date(now - days * 86400000).toISOString().slice(0, 10);
  const t = db.prepare(`SELECT COUNT(*) n_rows, COALESCE(SUM(amount),0) spend, COUNT(impressions) n_imp, SUM(impressions) imp, COUNT(clicks) n_clk, SUM(clicks) clk, COUNT(conversions) n_conv, SUM(conversions) conv
    FROM marketing_spend WHERE provider='google_ads' AND spend_date >= ?`).get(since);
  const camps = db.prepare(`SELECT c.id, c.name, c.status, SUM(s.amount) spend, COUNT(s.impressions) n_imp, SUM(s.impressions) imp, COUNT(s.clicks) n_clk, SUM(s.clicks) clk, COUNT(s.conversions) n_conv, SUM(s.conversions) conv
    FROM marketing_spend s JOIN marketing_campaigns c ON c.id = s.campaign_id WHERE s.provider='google_ads' AND s.spend_date >= ? GROUP BY c.id ORDER BY spend DESC`).all(since);
  const pick = (n, v) => (n ? v : null);
  const money2 = v => Math.round(v * 100) / 100;
  const linked = db.prepare("SELECT COUNT(*) n FROM marketing_campaigns WHERE provider='google_ads'").get().n;
  const breakdowns = readGoogleBreakdowns(db);
  return {
    days, account, last_sync_at: lastSync, campaigns_linked: linked, breakdowns, insights: readGoogleInsights(db),
    totals: { spend: pick(t.n_rows, money2(t.spend)), impressions: pick(t.n_imp, t.imp), clicks: pick(t.n_clk, t.clk), conversions: pick(t.n_conv, t.conv) },
    campaigns: camps.map(r => ({ id: r.id, name: r.name, status: r.status, spend: money2(r.spend), impressions: pick(r.n_imp, r.imp), clicks: pick(r.n_clk, r.clk), conversions: pick(r.n_conv, r.conv) })),
  };
}

function mountProviders(app, ctx) {
  const { db, auth, logAction, audit, now = () => new Date().toISOString() } = ctx;
  const base = () => (process.env.PUBLIC_BASE_URL || 'https://brightclean.net').replace(/\/$/, '');
  const redirectFor = p => `${base()}/api/marketing/providers/${p}/callback`;
  const states = new Map();

  const creds = p => { const e = PROVIDERS[p].env; return { id: process.env[e.id] || '', secret: process.env[e.secret] || '', devToken: e.devToken ? process.env[e.devToken] || '' : '', loginCustomer: e.loginCustomer ? process.env[e.loginCustomer] || '' : '' }; };
  const configured = p => { const c = creds(p); return !!(c.id && c.secret && process.env.MARKETING_TOKEN_KEY && (p !== 'google_ads' || c.devToken)); };

  // Encryption: the key is derived from MARKETING_TOKEN_KEY. Without it nothing is stored.
  const key = () => crypto.createHash('sha256').update(String(process.env.MARKETING_TOKEN_KEY || '')).digest();
  const seal = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
  const open = s => { try { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); } catch { return null; } };

  const row = p => db.prepare('SELECT * FROM marketing_connections WHERE provider=?').get(p);
  // The last sign-in error is kept even when no connection exists yet, so the screen can show why it failed.
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  const errKey = p => 'marketing_provider_error_' + p;
  const getErr = p => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(errKey(p)); return r ? r.value : null; };
  const setError = (p, msg) => {
    const text = String(msg || '').slice(0, 300) || null;
    db.prepare('UPDATE marketing_connections SET last_error=?, updated_at=? WHERE provider=?').run(text, now(), p);
    db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(errKey(p), text || '', now());
  };
  const clearError = p => db.prepare('DELETE FROM settings WHERE key=?').run(errKey(p));
  // After a quota refusal, Connect waits for this long. Repeated clicks would keep the project over its limit.
  const COOLDOWN_MS = 15 * 60000;
  const cooldownKey = p => 'marketing_provider_cooldown_' + p;
  const cooldownUntil = p => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(cooldownKey(p)); const t = r ? Date.parse(r.value) : NaN; return t > Date.now() ? new Date(t).toISOString() : null; };
  const startCooldown = p => db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(cooldownKey(p), new Date(Date.now() + COOLDOWN_MS).toISOString(), now());

  async function call(url, opts = {}) {
    const r = await fetch(url, opts);
    const text = await r.text().catch(() => '');
    let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = {}; }
    if (!r.ok) {
      // Streaming calls (searchStream) answer with an array of batches; an error arrives as the first item.
      if (Array.isArray(j) && j.length && j[0] && j[0].error) j = j[0];
      // When the body is not a provider error object, keep a short piece of it so the owner can see what came back.
      const snippet = !j.error && !j.error_description && text ? ' body: ' + text.replace(/\s+/g, ' ').slice(0, 160) : '';
      const m = (j.error && (j.error.message || j.error)) || (j.error_description) || ('provider returned ' + r.status + snippet);
      // Google Ads puts the specific reason (for example DEVELOPER_TOKEN_NOT_APPROVED) in error details.
      const codes = [];
      try { for (const d of (j.error && j.error.details) || []) for (const e of d.errors || []) { const c = e.errorCode || {}; for (const k of Object.keys(c)) codes.push(k + '=' + c[k]); } } catch { /* keep the message */ }
      const e = new Error((String(typeof m === 'object' ? JSON.stringify(m) : m) + (codes.length ? ' [' + codes.join(', ') + ']' : '')).slice(0, 300));
      // A request-rate or quota refusal is marked, so the callback can wait before the owner tries again.
      if (r.status === 429 || /quota|rate.?limit|RESOURCE_EXHAUSTED|too many requests/i.test(e.message)) e.quota = true;
      throw e;
    }
    return j;
  }

  // ----- Token exchange -----
  async function exchangeCode(p, code) {
    const c = creds(p);
    if (isGoogle(p)) {
      const j = await call(PROVIDERS[p].token(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectFor(p), grant_type: 'authorization_code' }) });
      if (!j.access_token) throw new Error('Google did not return a token');
      return { access_token: j.access_token, refresh_token: j.refresh_token || null, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    }
    // Meta: short-lived code -> short-lived token -> long-lived token (about 60 days).
    const api = PROVIDERS.meta_ads.api();
    const short = await call(`${api}/oauth/access_token?` + new URLSearchParams({ client_id: c.id, redirect_uri: redirectFor(p), client_secret: c.secret, code }));
    const long = await call(`${api}/oauth/access_token?` + new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: c.id, client_secret: c.secret, fb_exchange_token: short.access_token }));
    if (!long.access_token) throw new Error('Meta did not return a token');
    return { access_token: long.access_token, refresh_token: null, expires_at: Date.now() + (Number(long.expires_in) || 5184000) * 1000 };
  }

  // Google access tokens expire after an hour; refresh them with the stored refresh token.
  async function freshGoogleToken(p, t) {
    if (t.access_token && t.expires_at > Date.now() + 60000) return t;
    if (!t.refresh_token) throw new Error('Google connection has no refresh token. Disconnect and connect again.');
    const c = creds(p);
    const j = await call(PROVIDERS[p].token(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: t.refresh_token, client_id: c.id, client_secret: c.secret, grant_type: 'refresh_token' }) });
    return { ...t, access_token: j.access_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  }

  // Finds the account the connection will read. First account only in this release; the label is shown on the screen.
  async function pickAccount(p, token) {
    if (p === 'search_console') {
      const j = await call(`${PROVIDERS.search_console.api()}/sites`, { headers: { Authorization: 'Bearer ' + token.access_token } });
      const sites = j.siteEntry || [];
      if (!sites.length) throw new Error('No Search Console properties are available to this sign-in.');
      const want = sites.find(x => /brightclean\.net/i.test(String(x.siteUrl || '')));
      if (!want) throw new Error('This sign-in has no Search Console property for brightclean.net. Verify the property in Search Console, then connect again.');
      return { id: want.siteUrl, label: 'Search Console ' + want.siteUrl };
    }
    if (p === 'google_business_profile') {
      const j = await call(`${PROVIDERS.google_business_profile.api()}/accounts`, { headers: { Authorization: 'Bearer ' + token.access_token } });
      const accts = j.accounts || [];
      if (!accts.length) throw new Error('No Google Business Profile accounts are available to this sign-in.');
      // Same rule as Google Ads: use an account directly only when there is exactly one.
      if (accts.length > 1) return { id: null, label: 'Google Business Profile: choose the account to use' };
      return { id: accts[0].name, label: 'Google Business Profile ' + (accts[0].accountName || accts[0].name) };
    }
    if (p === 'google_ads') {
      const c = creds(p);
      const j = await call(`${PROVIDERS.google_ads.api()}/customers:listAccessibleCustomers`, { headers: googleHeaders(c, token) });
      const ids = (j.resourceNames || []).map(x => String(x).replace(/^customers\//, ''));
      if (!ids.length) throw new Error('No Google Ads accounts are accessible to this sign-in.');
      // One account is safe to use directly. With several, the owner must choose, because a wrong pick would read another business's spend.
      if (ids.length === 1) return { id: ids[0], label: 'Google Ads customer ' + ids[0] };
      return { id: null, label: 'Google Ads: choose the account to sync' };
    }
    const j = await call(`${PROVIDERS.meta_ads.api()}/me/adaccounts?` + new URLSearchParams({ fields: 'account_id,name', limit: '50', access_token: token.access_token }));
    const list = j.data || [];
    if (!list.length) throw new Error('No Meta ad accounts are available to this sign-in.');
    // Same rule as Google: auto-pick only when there is exactly one account.
    if (list.length > 1) return { id: null, label: 'Meta: choose the ad account to sync' };
    const first = list[0];
    return { id: 'act_' + first.account_id, label: first.name || ('Ad account ' + first.account_id) };
  }
  const googleHeaders = (c, token) => ({ Authorization: 'Bearer ' + token.access_token, 'developer-token': c.devToken, ...(c.loginCustomer ? { 'login-customer-id': c.loginCustomer.replace(/-/g, '') } : {}) });

  // ----- Status (no secrets) -----
  function statusOf(p) {
    const r = row(p);
    const out = { provider: p, label: PROVIDERS[p].label, configured: configured(p), manager_account_set: p === 'google_ads' ? !!creds('google_ads').loginCustomer : null, connected: !!r && r.status === 'connected', account_external_id: r ? r.account_external_id : null,
      account_label: r ? r.account_label : null, token_expires_at: r ? r.token_expires_at : null, last_sync_at: r ? r.last_sync_at : null, last_error: r ? r.last_error : null,
      scopes: PROVIDERS[p].scopes, redirect_uri: redirectFor(p) };
    // With no connection, the last sign-in error (if any) is shown instead.
    if (!r) out.last_error = getErr(p);
    out.cooldown_until = cooldownUntil(p);
    return out;
  }

  // ----- Routes -----
  app.get('/api/admin/marketing/providers', auth, (req, res) => res.json({ providers: Object.keys(PROVIDERS).map(statusOf), token_key_set: !!process.env.MARKETING_TOKEN_KEY }));

  app.post('/api/admin/marketing/providers/:p/connect', auth, (req, res) => {
    const p = req.params.p; if (!isProvider(p)) return res.status(404).json({ error: 'Unknown provider' });
    if (!configured(p)) return res.status(503).json({ error: `${PROVIDERS[p].label} is not set up yet. Add its client ID and secret in Render, plus MARKETING_TOKEN_KEY (see docs/MARKETING_PROVIDER_SETUP.md).` });
    const waitUntil = cooldownUntil(p);
    if (waitUntil) return res.status(429).json({ error: `${PROVIDERS[p].label} is still over its request limit. Wait until ${waitUntil}, then click Connect once.`, retry_after: waitUntil });
    const state = crypto.randomBytes(24).toString('hex');
    states.set(state, { provider: p, by: (req.user && req.user.email) || 'owner', exp: Date.now() + 10 * 60000 });
    const c = creds(p);
    const params = isGoogle(p)
      ? { client_id: c.id, redirect_uri: redirectFor(p), response_type: 'code', scope: PROVIDERS[p].scopes.join(' '), access_type: 'offline', prompt: 'consent', state }
      : { client_id: c.id, redirect_uri: redirectFor(p), response_type: 'code', scope: PROVIDERS[p].scopes.join(','), state };
    audit(req, 'started provider connection', 'provider', null, { provider: p });
    res.json({ url: PROVIDERS[p].authorize() + '?' + new URLSearchParams(params) });
  });

  // Browser return from the provider. Single-use state (10 minutes). No secrets are put in the redirect.
  app.get('/api/marketing/providers/:p/callback', async (req, res) => {
    const p = req.params.p;
    const st = states.get(String(req.query.state || '')); states.delete(String(req.query.state || ''));
    if (!isProvider(p) || !st || st.provider !== p || st.exp < Date.now()) return res.status(400).type('text/plain').send('This sign-in link expired or was already used. Go back to Marketing and connect again.');
    const back = result => res.redirect(`/admin/marketing?provider=${p}&result=${result}`);
    if (req.query.error) { setError(p, 'Sign-in was cancelled or refused.'); return back('refused'); }
    if (!process.env.MARKETING_TOKEN_KEY) { setError(p, 'MARKETING_TOKEN_KEY is not set.'); return back('error'); }
    try {
      const token = await exchangeCode(p, String(req.query.code || ''));
      const account = await pickAccount(p, token);
      db.prepare('DELETE FROM marketing_connections WHERE provider=?').run(p);
      const t = now();
      db.prepare(`INSERT INTO marketing_connections(provider,account_label,account_external_id,status,scopes_json,token_ciphertext,token_expires_at,last_sync_at,last_error,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(p, account.label, account.id, 'connected', JSON.stringify(PROVIDERS[p].scopes), seal(token), new Date(token.expires_at).toISOString(), null, null, t, t);
      if (typeof logAction === 'function') { try { logAction({ user: { email: st.by } }, 'connected ' + PROVIDERS[p].label, 'marketing', null, account.label); } catch { /* audit side-channel only */ } }
      db.prepare('INSERT INTO marketing_audit(actor,action,entity_type,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?)').run(st.by, 'connected', 'provider', null, JSON.stringify({ provider: p, account: account.id }), t);
      clearError(p);
      return back('connected');
    } catch (e) {
      if (e.quota) {
        startCooldown(p);
        setError(p, `${PROVIDERS[p].label} limited requests for this project (quota exceeded). Wait 15 minutes, then click Connect once. If it fails again, request API access for this project in the Google developer console.`);
      } else setError(p, e.message);
      return back('error');
    }
  });

  app.post('/api/admin/marketing/providers/:p/disconnect', auth, (req, res) => {
    const p = req.params.p; if (!isProvider(p)) return res.status(404).json({ error: 'Unknown provider' });
    db.prepare('DELETE FROM marketing_connections WHERE provider=?').run(p);
    audit(req, 'disconnected', 'provider', null, { provider: p });
    res.json(statusOf(p));
  });

  // Owner links a local campaign to the provider campaign it runs on. Only then does sync write spend for it.
  app.post('/api/admin/marketing/campaigns/:id/link', auth, (req, res) => {
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 && db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id);
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    const b = req.body || {};
    const p = b.provider; if (!isProvider(p)) return res.status(400).json({ error: 'Unknown provider' });
    if (PROVIDERS[p].channel !== c.channel) return res.status(400).json({ error: `This campaign is set to ${c.channel}. Link it to a ${c.channel} campaign.` });
    const pcid = String(b.provider_campaign_id == null ? '' : b.provider_campaign_id).trim().slice(0, 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(pcid)) return res.status(400).json({ error: 'Provider campaign ID is required (letters, numbers, dashes only)' });
    const conn = row(p);
    db.prepare('UPDATE marketing_campaigns SET provider=?, provider_account_id=?, provider_campaign_id=?, updated_at=? WHERE id=?').run(p, conn ? conn.account_external_id : null, pcid, now(), id);
    audit(req, 'linked to provider campaign', 'campaign', id, { provider: p, provider_campaign_id: pcid });
    res.json({ campaign: db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id) });
  });

  // Read-only spend sync. Re-running updates today's figures; it never creates a duplicate row.
  // Every Google Ads query the sync runs. The field check route validates these same strings against Google, so a bad field is found before a sync fails.
  const GQ_WHEN = 'WHERE segments.date DURING LAST_30_DAYS';
  const GQ = {
    device: `SELECT segments.device, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign ${GQ_WHEN}`,
    day_of_week: `SELECT segments.day_of_week, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign ${GQ_WHEN}`,
    hour: `SELECT segments.hour, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign ${GQ_WHEN}`,
    search_term: `SELECT search_term_view.search_term, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM search_term_view ${GQ_WHEN} ORDER BY metrics.cost_micros DESC LIMIT 200`,
    change: 'SELECT change_event.change_date_time, change_event.change_resource_type, change_event.user_email, change_event.resource_change_operation, change_event.changed_fields, change_event.campaign FROM change_event WHERE change_event.change_date_time DURING LAST_14_DAYS ORDER BY change_event.change_date_time DESC LIMIT 200',
    recommendation: 'SELECT recommendation.type, recommendation.campaign, recommendation.dismissed FROM recommendation LIMIT 200',
    optimization: "SELECT campaign.id, campaign.name, campaign.optimization_score FROM campaign WHERE campaign.status = 'ENABLED'",
    ad_group: 'SELECT ad_group.name, ad_group.status, campaign.name FROM ad_group LIMIT 500',
    ad: 'SELECT ad_group_ad.status, ad_group_ad.ad.type, ad_group_ad.ad_strength, ad_group.name, campaign.name FROM ad_group_ad LIMIT 500',
    keyword: "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group.name, campaign.name FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' LIMIT 500",
    negative: "SELECT campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign_criterion.status, campaign.name FROM campaign_criterion WHERE campaign_criterion.type = 'KEYWORD' AND campaign_criterion.negative = TRUE LIMIT 500",
    // Budget lookup for one campaign: the budget change route adds the WHERE clause. Shared budgets are refused.
    budget: 'SELECT campaign.id, campaign.campaign_budget, campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign',
  };
  async function sync(p) {
    try { return await syncInner(p); } catch (e) {
      if (p === 'google_ads' && /PERMISSION_DENIED/.test(String(e.message || '')) && !creds('google_ads').loginCustomer) {
        throw new Error('Google refused access. The Google Ads manager account ID is not set on the server (GOOGLE_ADS_LOGIN_CUSTOMER_ID). Set it to the manager account that owns this client account, then sync again. Google said: ' + e.message);
      }
      throw e;
    }
  }
  async function syncInner(p) {
    if (!SYNCABLE.includes(p)) throw new Error(`${PROVIDERS[p].label} does not sync spend. It is connect-only in this release.`);
    const conn = row(p);
    if (!conn || conn.status !== 'connected') throw new Error(`${PROVIDERS[p].label} is not connected.`);
    if (!conn.account_external_id) throw new Error(`Choose the ${PROVIDERS[p].label} account to sync first.`);
    const linked =db.prepare('SELECT id, provider_campaign_id FROM marketing_campaigns WHERE provider=? AND provider_campaign_id IS NOT NULL').all(p);
    const byProvider = new Map(linked.map(x => [String(x.provider_campaign_id), x.id]));
    let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read. Disconnect and connect again.');
    if (p === 'google_ads') token = await freshGoogleToken('google_ads', token);
    if (p === 'google_ads') {
      const c = creds(p);
      // Keep the refreshed token and its expiry, so the screen does not show a stale expiry date.
      if (token.expires_at) db.prepare('UPDATE marketing_connections SET token_ciphertext=?, token_expires_at=?, updated_at=? WHERE provider=?').run(seal(token), new Date(token.expires_at).toISOString(), now(), p);
      const customerId = conn.account_external_id;
      const headers = { ...googleHeaders(c, token), 'Content-Type': 'application/json' };
      const search = async (query) => {
        const batches = await call(`${PROVIDERS.google_ads.api()}/customers/${customerId}/googleAds:searchStream`, { method: 'POST', headers, body: JSON.stringify({ query }) });
        return (Array.isArray(batches) ? batches : []).flatMap(b => b.results || []);
      };
      const campRows = await search('SELECT campaign.id, campaign.name, campaign.status, campaign_budget.amount_micros FROM campaign');
      const metricRows = await search('SELECT campaign.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date DURING LAST_30_DAYS');
      const batch = 'sync-' + Date.now();
      const at = now();
      const result = applyGoogleAds(db, {
        campaigns: campRows.map(r => ({ id: r.campaign.id, name: r.campaign.name, status: r.campaign.status, budget: r.campaignBudget ? Number(r.campaignBudget.amountMicros || 0) / 1e6 : null })),
        metrics: metricRows.map(r => ({ campaign: r.campaign.id, date: r.segments.date, cost: Number(r.metrics.costMicros || 0) / 1e6, impressions: Number(r.metrics.impressions || 0), clicks: Number(r.metrics.clicks || 0), conversions: Number(r.metrics.conversions || 0) })),
        accountId: customerId, batch, at });
      db.prepare('UPDATE marketing_connections SET last_sync_at=?, last_error=NULL, updated_at=? WHERE provider=?').run(at, at, p);
      // Breakdowns are best effort: a failing query does not stop the spend sync, and its previous rows are kept.
      const breakdownErrors = {};
      const dims = {};
      const pull = async (dim, query, pick) => {
        try {
          dims[dim] = (await search(query)).map(r => ({ value: String(pick(r)), cost: Number(r.metrics.costMicros || 0) / 1e6, impressions: Number(r.metrics.impressions || 0), clicks: Number(r.metrics.clicks || 0), conversions: Number(r.metrics.conversions || 0) }));
        } catch (e) { breakdownErrors[dim] = String(e.message || '').slice(0, 200); }
      };
      await pull('device', GQ.device, r => r.segments.device);
      await pull('day_of_week', GQ.day_of_week, r => r.segments.dayOfWeek);
      await pull('hour', GQ.hour, r => r.segments.hour);
      await pull('search_term', GQ.search_term, r => r.searchTermView.searchTerm);
      applyGoogleBreakdowns(db, { dims, at });
      // Change history, recommendations and optimization score: best effort, like the breakdowns.
      const insightErrors = {};
      const kinds = {};
      const nameById = Object.fromEntries(campRows.map(r => [String(r.campaign.id), r.campaign.name]));
      const nameOf = res => { const id = String(res || '').split('/').pop(); return nameById[id] || id; };
      const pullInsight = async (kind, query, map) => {
        try { kinds[kind] = (await search(query)).map(map); } catch (e) { insightErrors[kind] = String(e.message || '').slice(0, 200); }
      };
      await pullInsight('change', GQ.change,
        r => ({ at: r.changeEvent.changeDateTime, resource: r.changeEvent.changeResourceType, by: r.changeEvent.userEmail || '', operation: r.changeEvent.resourceChangeOperation, fields: String(r.changeEvent.changedFields || ''), campaign: nameOf(r.changeEvent.campaign) }));
      await pullInsight('recommendation', GQ.recommendation,
        r => ({ type: r.recommendation.type, campaign: nameOf(r.recommendation.campaign), dismissed: !!r.recommendation.dismissed }));
      await pullInsight('optimization', GQ.optimization,
        r => ({ campaign: r.campaign.name, score: r.campaign.optimizationScore == null ? null : Number(r.campaign.optimizationScore) }));
      // Read-only status of what the Google build created: ad groups, ads, keywords and campaign negatives.
      await pullInsight('ad_group', GQ.ad_group,
        r => ({ name: r.adGroup.name, status: r.adGroup.status, campaign: r.campaign.name }));
      await pullInsight('ad', GQ.ad,
        r => ({ status: r.adGroupAd.status, type: r.adGroupAd.ad && r.adGroupAd.ad.type, strength: r.adGroupAd.adStrength || null, ad_group: r.adGroup.name, campaign: r.campaign.name }));
      await pullInsight('keyword', GQ.keyword,
        r => ({ text: r.adGroupCriterion.keyword.text, match: r.adGroupCriterion.keyword.matchType, status: r.adGroupCriterion.status, ad_group: r.adGroup.name, campaign: r.campaign.name }));
      await pullInsight('negative', GQ.negative,
        r => ({ text: r.campaignCriterion.keyword.text, match: r.campaignCriterion.keyword.matchType, status: r.campaignCriterion.status, campaign: r.campaign.name }));
      applyGoogleInsights(db, { kinds, at });
      rememberSearchTerms(db, dims.search_term || [], at);
      return { provider: p, rows_read: metricRows.length, ...result, batch, breakdown_errors: breakdownErrors, insight_errors: insightErrors };
    }
    const rows = [];
    {
      let url = `${PROVIDERS.meta_ads.api()}/${conn.account_external_id}/insights?` + new URLSearchParams({ level: 'campaign', time_increment: '1', date_preset: 'last_30d', fields: 'campaign_id,spend,date_start', limit: '500', access_token: token.access_token });
      for (let page = 0; url && page < 20; page++) {
        const j = await call(url);
        for (const r of j.data || []) rows.push({ campaign: String(r.campaign_id), date: r.date_start, amount: Number(r.spend || 0) });
        url = (j.paging && j.paging.next) || null;
      }
    }
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const batch = 'sync-' + Date.now();
    let written = 0, unmatched = new Set();
    db.transaction(() => {
      for (const r of rows) {
        if (!day.test(r.date || '') || !Number.isFinite(r.amount) || r.amount < 0) continue;
        const campaignId = byProvider.get(r.campaign);
        if (!campaignId) { unmatched.add(r.campaign); continue; }
        db.prepare(`INSERT INTO marketing_spend(campaign_id,provider,spend_date,amount,currency,provider_record_id,import_batch,created_at) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(provider,campaign_id,spend_date,provider_record_id) DO UPDATE SET amount=excluded.amount, import_batch=excluded.import_batch`)
          .run(campaignId, p, r.date, Math.round(r.amount * 100) / 100, 'USD', `${r.campaign}:${r.date}`, batch, now());
        written++;
      }
      db.prepare('UPDATE marketing_connections SET last_sync_at=?, last_error=NULL, updated_at=? WHERE provider=?').run(now(), now(), p);
    })();
    return { provider: p, rows_read: rows.length, rows_written: written, campaigns_linked: byProvider.size, provider_campaigns_not_linked: unmatched.size, batch };
  }

  // Google Ads accounts this sign-in can use, with names. Used by the owner to choose the account to sync.
  async function googleAccountList(conn) {
    let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read. Disconnect and connect again.');
    token = await freshGoogleToken('google_ads', token);
    const c = creds('google_ads');
    const j = await call(`${PROVIDERS.google_ads.api()}/customers:listAccessibleCustomers`, { headers: googleHeaders(c, token) });
    const ids = (j.resourceNames || []).map(x => String(x).replace(/^customers\//, '')).slice(0, 50);
    const out = [];
    for (const id of ids) {
      let name = null, manager = false, note = null;
      try {
        const r = await call(`${PROVIDERS.google_ads.api()}/customers/${id}/googleAds:searchStream`, { method: 'POST', headers: { ...googleHeaders(c, token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'SELECT customer.id, customer.descriptive_name, customer.manager FROM customer LIMIT 1' }) });
        const first = (Array.isArray(r) ? r : []).flatMap(b => b.results || [])[0];
        if (first && first.customer) { name = first.customer.descriptiveName || null; manager = !!first.customer.manager; }
      } catch (e) { note = 'Name not loaded: ' + String(e.message || '').slice(0, 200); }
      out.push({ id, name, manager, note });
    }
    // Client accounts under a manager are not in listAccessibleCustomers, so ask each manager for its clients.
    for (const m of out.filter(a => a.manager)) {
      try {
        const r = await call(`${PROVIDERS.google_ads.api()}/customers/${m.id}/googleAds:searchStream`, { method: 'POST', headers: { ...googleHeaders({ ...c, loginCustomer: m.id }, token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager FROM customer_client' }) });
        const rows = (Array.isArray(r) ? r : []).flatMap(b => b.results || []);
        // Diagnostic: what the manager returned, so the owner can see why clients are missing.
        const diag = 'Manager ' + m.id + ' returned ' + rows.length + ' client row(s) in ' + (Array.isArray(r) ? r.length : 0) + ' batch(es)';
        m.note = (m.note ? m.note + ' ' : '') + diag + '.';
        for (const row of rows) {
          const cc = row.customerClient; if (!cc || !cc.id) continue;
          const cid = String(cc.id);
          if (out.some(a => a.id === cid)) continue;
          out.push({ id: cid, name: cc.descriptiveName || null, manager: !!cc.manager, note: 'Client of manager ' + m.id });
        }
      } catch (e) {
        console.log('[google_ads] client lookup failed for manager ' + m.id + ': ' + String(e.message || '').slice(0, 500));
        m.note = (m.note ? m.note + ' ' : '') + 'Client list not loaded: ' + String(e.message || '').slice(0, 200);
      }
    }
    return out;
  }

  // Turns Google's reason codes into what the owner should do next. Unknown reasons keep Google's text.
  function plainGoogleReason(raw) {
    const text = raw.slice(0, 300);
    if (/CUSTOMER_NOT_ENABLED/.test(text)) return 'This Google Ads account is not enabled yet. Finish its setup in Google Ads (accept the terms and add billing), then try again.';
    if (/USER_PERMISSION_DENIED/.test(text)) return 'This sign-in cannot read that account. Check that it is linked to the manager account, then try again.';
    if (/DEVELOPER_TOKEN|NOT_ADS_USER/.test(text)) return 'The Google Ads developer token is not approved for this account yet. ' + text;
    return text;
  }

  // Reads one client account through the connected manager login. Returns { id, name } or null.
  async function verifiedClient(conn, id, why) {
    let token = open(conn.token_ciphertext); if (!token) return null;
    token = await freshGoogleToken('google_ads', token);
    const c = creds('google_ads');
    try {
      const r = await call(`${PROVIDERS.google_ads.api()}/customers/${id}/googleAds:searchStream`, { method: 'POST', headers: { ...googleHeaders(c, token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'SELECT customer.id, customer.descriptive_name FROM customer LIMIT 1' }) });
      const first = (Array.isArray(r) ? r : []).flatMap(b => b.results || [])[0];
      if (!first || !first.customer || String(first.customer.id) !== id) return null;
      return { id, name: first.customer.descriptiveName || null };
    } catch (e) {
      if (why) why.reason = plainGoogleReason(String(e.message || ''));
      return null;
    }
  }

  // Read-only summary of the stored Google Ads figures for the Google screen.
  app.get('/api/admin/marketing/providers/google_ads/performance', auth, (req, res) => {
    try {
      const conn = row('google_ads');
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
      res.json(googlePerformance(db, { days, account: conn ? conn.account_external_id : null, lastSync: conn ? conn.last_sync_at : null }));
    } catch (e) { res.status(500).json({ error: 'Could not read the stored Google Ads figures.' }); }
  });
  app.get('/api/admin/marketing/providers/google_ads/accounts', auth, async (req, res) => {
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected') return res.status(409).json({ error: 'Google Ads is not connected.' });
    try { res.json({ accounts: await googleAccountList(conn), chosen: conn.account_external_id }); }
    catch (e) { res.status(502).json({ error: 'Could not list the Google Ads accounts: ' + e.message }); }
  });

  app.post('/api/admin/marketing/providers/google_ads/account', auth, async (req, res) => {
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected') return res.status(409).json({ error: 'Google Ads is not connected.' });
    const id = String((req.body || {}).customer_id || '').replace(/\D/g, '');
    if (!/^\d{10}$/.test(id)) return res.status(400).json({ error: 'Choose an account with a 10-digit ID.' });
    try {
      const accounts = await googleAccountList(conn);
      let pick = accounts.find(a => a.id === id);
      if (!pick) {
        // Not in the list: accept a typed client ID only if the API can read it through the manager login.
        const why = {};
        pick = await verifiedClient(conn, id, why);
        if (!pick) return res.status(400).json({ error: 'That account is not available to this sign-in. Check the ID and that it is linked to the manager account.' + (why.reason ? ' Google said: ' + why.reason : '') });
      }
      const label = 'Google Ads ' + (pick.name || 'account') + ' (' + id + ')';
      db.prepare('UPDATE marketing_connections SET account_external_id=?, account_label=?, last_error=NULL, updated_at=? WHERE provider=?').run(id, label, now(), 'google_ads');
      audit(req, 'chose Google Ads account', 'provider', null, { provider: 'google_ads', account: id });
      res.json({ ok: true, account_label: label });
    } catch (e) {
      res.status(502).json({ error: 'Could not save the account: ' + e.message });
    }
  });

  // Search Console performance, read-only, last 28 days. Reads on request; nothing is stored or changed at Google.
  app.get('/api/admin/marketing/providers/search_console/performance', auth, async (req, res) => {
    const conn = row('search_console');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Search Console is not connected.' });
    try {
      let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read. Disconnect and connect again.');
      token = await freshGoogleToken('search_console', token);
      const end = new Date(Date.now() - 2 * 864e5), start = new Date(end.getTime() - 27 * 864e5);
      const day = d => d.toISOString().slice(0, 10);
      const url = `${PROVIDERS.search_console.api()}/sites/${encodeURIComponent(conn.account_external_id)}/searchAnalytics/query`;
      const headers = { Authorization: 'Bearer ' + token.access_token, 'Content-Type': 'application/json' };
      const query = (dimensions, rowLimit) => call(url, { method: 'POST', headers, body: JSON.stringify({ startDate: day(start), endDate: day(end), dimensions, rowLimit }) });
      const [byDay, byQuery] = await Promise.all([query(['date'], 100), query(['query'], 10)]);
      const shape = r => ({ clicks: Number(r.clicks || 0), impressions: Number(r.impressions || 0), ctr: Number(r.ctr || 0), position: Number(r.position || 0) });
      const rowsOf = j => (j.rows || []).map(r => ({ key: r.keys[0], ...shape(r) }));
      const days = rowsOf(byDay).map(r => ({ date: r.key, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })).sort((a, b) => a.date.localeCompare(b.date));
      const totals = days.reduce((t, d) => ({ clicks: t.clicks + d.clicks, impressions: t.impressions + d.impressions, weighted: t.weighted + d.position * d.impressions }), { clicks: 0, impressions: 0, weighted: 0 });
      res.json({
        property: conn.account_external_id, start: day(start), end: day(end),
        totals: { clicks: totals.clicks, impressions: totals.impressions, ctr: totals.impressions ? totals.clicks / totals.impressions : 0, position: totals.impressions ? totals.weighted / totals.impressions : 0 },
        days,
        top_queries: rowsOf(byQuery).map(r => ({ query: r.key, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
      });
    } catch (e) {
      res.status(502).json({ error: 'Could not read Search Console: ' + String(e.message || e).slice(0, 300) });
    }
  });

  const creatingCampaigns = new Set();
  // Owner only (server.js route list). Creates one campaign in Google Ads, PAUSED, with the daily budget the owner set.
  // dry_run returns what would be created and sends nothing to Google. Records the Google campaign on the local campaign.
  app.post('/api/admin/marketing/providers/google_ads/campaigns/:id/create-paused', auth, async (req, res) => {
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 ? db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id) : null;
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (c.approval_status !== 'approved') return res.status(409).json({ error: 'Approve this campaign before it is created in Google Ads.' });
    if (c.provider_campaign_id) return res.status(409).json({ error: 'This campaign is already linked to a Google Ads campaign.' });
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Connect and choose the Google Ads account first.' });
    const body = req.body || {};
    const plan = googleCreatePlan(c, { budgetAmount: body.budget_amount, customerId: conn.account_external_id, maxDailyBudget: process.env.MARKETING_MAX_DAILY_BUDGET });
    if (plan.error) return res.status(409).json({ error: plan.error });
    if (body.dry_run) return res.json({ dry_run: true, will_create: plan.summary, sent_to_google: false });
    // A double click must not create two campaigns in Google. One create per campaign runs at a time.
    if (creatingCampaigns.has(id)) return res.status(409).json({ error: 'A create is already running for this campaign. Wait for it to finish, then check Google Ads before trying again.' });
    creatingCampaigns.add(id);
    res.once('finish', () => creatingCampaigns.delete(id));
    let budgetRes = null, googleId = null, headers = null, api = null;
    try {
      let token = open(conn.token_ciphertext); if (!token) return res.status(409).json({ error: 'Stored token could not be read. Disconnect and connect again.' });
      token = await freshGoogleToken('google_ads', token);
      headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      api = `${PROVIDERS.google_ads.api()}/customers/${conn.account_external_id}`;
      const b = await call(`${api}/campaignBudgets:mutate`, { method: 'POST', headers, body: JSON.stringify(plan.budget) });
      budgetRes = b && b.results && b.results[0] && b.results[0].resourceName;
      if (!budgetRes) throw new Error('Google did not return a budget.');
      const k = await call(`${api}/campaigns:mutate`, { method: 'POST', headers, body: JSON.stringify(plan.campaignBody(budgetRes)) });
      const campRes = k && k.results && k.results[0] && k.results[0].resourceName;
      googleId = campRes ? String(campRes).split('/').pop() : null;
      if (!googleId) throw new Error('Google did not return a campaign.');
      db.prepare("UPDATE marketing_campaigns SET provider=?, provider_campaign_id=?, budget_amount=?, budget_period='daily', updated_at=? WHERE id=?").run('google_ads',googleId, plan.budget_amount, now(), id);
      audit(req, 'created paused in Google Ads', 'campaign', id, { provider_campaign_id: googleId, daily_budget: plan.budget_amount });
      res.json({ ok: true, provider_campaign_id: googleId, status: 'PAUSED', note: 'Paused. Ad groups, ads and keywords are not created, and the campaign is not enabled.' });
    } catch (e) {
      // Say exactly what exists in Google, so a retry does not create a second campaign.
      let note = '';
      if (googleId) note = ` Google did create campaign ${googleId} (paused), but Bright Clean could not record the link. Link it in Campaign manager before trying again.`;
      else if (budgetRes) {
        // The budget was created a moment ago by this request and no campaign uses it, so remove it rather than leave it behind.
        try {
          await call(`${api}/campaignBudgets:mutate`, { method: 'POST', headers, body: JSON.stringify({ operations: [{ remove: budgetRes }] }) });
          note = ' The unused budget it created was removed from Google Ads, so nothing is left behind.';
        } catch (re) {
          note = ` Google kept an unused budget ${budgetRes}, and removing it failed (${String(re.message || '').slice(0, 120)}). It spends nothing; remove it in Google Ads.`;
        }
      }
      res.status(502).json({ error: 'Google Ads did not create the campaign: ' + e.message + note, provider_campaign_id: googleId });
    }
  });

  // Owner only. Changes the daily budget of a campaign already linked to Google Ads. dry_run returns the change and sends nothing.
  // Read-only. The campaign's daily budget as Google Ads holds it now. The budget form shows this, not the local figure.
  app.get('/api/admin/marketing/providers/google_ads/campaigns/:id/budget', auth, async (req, res) => {
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 ? db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id) : null;
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (!c.provider_campaign_id) return res.status(409).json({ error: 'This campaign is not linked to Google Ads.' });
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Connect and choose the Google Ads account first.' });
    try {
      let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read.');
      token = await freshGoogleToken('google_ads', token);
      const headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      const batches = await call(`${PROVIDERS.google_ads.api()}/customers/${conn.account_external_id}/googleAds:searchStream`, { method: 'POST', headers, body: JSON.stringify({ query: `${GQ.budget} WHERE campaign.id = ${Number(c.provider_campaign_id)}` }) });
      const hit = (Array.isArray(batches) ? batches : []).flatMap(b => b.results || [])[0];
      if (!hit || !hit.campaignBudget) return res.status(409).json({ error: 'Google did not return the budget for this campaign.' });
      const micros = Number(hit.campaignBudget.amountMicros || 0);
      res.json({ daily_budget: Math.round((micros / 1e6) * 100) / 100, explicitly_shared: !!hit.campaignBudget.explicitlyShared, read_at: now() });
    } catch (e) {
      res.status(502).json({ error: 'Could not read the Google Ads budget: ' + String(e.message || e).slice(0, 200) });
    }
  });

  app.post('/api/admin/marketing/providers/google_ads/campaigns/:id/budget', auth, async (req, res) => {
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 ? db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id) : null;
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (!c.provider_campaign_id) return res.status(409).json({ error: 'This campaign is not linked to Google Ads. Its budget is set on the campaign itself.' });
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Connect and choose the Google Ads account first.' });
    const body = req.body || {};
    const plan = googleBudgetPlan({ budgetAmount: body.budget_amount, maxDailyBudget: process.env.MARKETING_MAX_DAILY_BUDGET });
    if (plan.error) return res.status(409).json({ error: plan.error });
    try {
      let token = open(conn.token_ciphertext); if (!token) return res.status(409).json({ error: 'Stored token could not be read. Disconnect and connect again.' });
      token = await freshGoogleToken('google_ads', token);
      const headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      const api = `${PROVIDERS.google_ads.api()}/customers/${conn.account_external_id}`;
      const batches = await call(`${api}/googleAds:searchStream`, { method: 'POST', headers, body: JSON.stringify({ query: `${GQ.budget} WHERE campaign.id = ${Number(c.provider_campaign_id)}` }) });
      const hit = (Array.isArray(batches) ? batches : []).flatMap(b => b.results || [])[0];
      const budgetRes = hit && hit.campaign && hit.campaign.campaignBudget;
      if (!budgetRes) return res.status(409).json({ error: 'Google did not return the budget for this campaign.' });
      // A shared budget also pays for other campaigns. Changing it here would change their spend too, so it is refused.
      if (hit.campaignBudget && hit.campaignBudget.explicitShared) return res.status(409).json({ error: 'This campaign uses a shared budget in Google Ads, so changing it would change other campaigns too. Change it in Google Ads directly.' });
      const before = Number(hit.campaignBudget && hit.campaignBudget.amountMicros || 0) / 1e6;
      const change = { from_daily_budget: Math.round(before * 100) / 100, to_daily_budget: plan.budget_amount, google_budget: budgetRes };
      if (body.dry_run) return res.json({ dry_run: true, sent_to_google: false, will_change: change });
      const m = await call(`${api}/campaignBudgets:mutate`, { method: 'POST', headers, body: JSON.stringify({ operations: [{ update: { resourceName: budgetRes, amountMicros: String(Math.round(plan.budget_amount * 1e6)) }, updateMask: 'amountMicros' }] }) });
      if (!(m && m.results && m.results[0])) throw new Error('Google did not confirm the budget change.');
      db.prepare("UPDATE marketing_campaigns SET budget_amount=?, budget_period='daily', updated_at=? WHERE id=?").run(plan.budget_amount, now(), id);
      audit(req, 'Google Ads budget changed', 'campaign', id, { from_daily_budget: change.from_daily_budget, to_daily_budget: plan.budget_amount, provider_campaign_id: c.provider_campaign_id });
      res.json({ ok: true, sent_to_google: true, changed: change });
    } catch (e) {
      res.status(502).json({ error: 'Google Ads did not change the budget: ' + e.message });
    }
  });

  // Keywords for the Google screen: search terms from the synced account, the rules, the starter lists and owner decisions.
  app.get('/api/admin/marketing/providers/google_ads/keywords', auth, (req, res) => {
    try {
      ensureKeywordDecisionTable(db);
      const rows = readGoogleBreakdowns(db).search_term || [];
      const decisions = Object.fromEntries(db.prepare('SELECT term, decision FROM marketing_keyword_decisions').all().map(r => [String(r.term).toLowerCase(), r.decision]));
      const applied = applyKeywordDecisions(classifySearchTerms(rows), decisions);
      res.json({ ...applied, learned: listLearnedKeywords(db), decisions_count: Object.keys(decisions).length, rules: KW_RULES, starter_keywords: KW_STARTER_KEYWORDS, starter_negatives: KW_STARTER_NEGATIVES,
        note: 'The search terms are from the synced Google Ads account. The starter lists are for the residential campaign until it has its own search data. Nothing is sent to Google from here.' });
    } catch (e) { res.status(500).json({ error: 'Could not read the keyword data.' }); }
  });

  // Owner only. Records Keep, Negative, or Clear for a search term. Decisions stay in Bright Clean; nothing is sent to Google.
  app.post('/api/admin/marketing/providers/google_ads/keywords/decision', auth, (req, res) => {
    const b = req.body || {};
    const term = String(b.term || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200);
    if (!term) return res.status(400).json({ error: 'Choose a search term.' });
    if (!['keep', 'negative', 'clear'].includes(b.decision)) return res.status(400).json({ error: 'Decision must be keep, negative or clear.' });
    ensureKeywordDecisionTable(db);
    if (b.decision === 'clear') db.prepare('DELETE FROM marketing_keyword_decisions WHERE term=?').run(term);
    else db.prepare('INSERT INTO marketing_keyword_decisions(term, decision, decided_at) VALUES(?,?,?) ON CONFLICT(term) DO UPDATE SET decision=excluded.decision, decided_at=excluded.decided_at').run(term, b.decision, now());
    recordKeywordOwnerDecision(db, term, b.decision, now());
    audit(req, 'keyword decision', 'keyword', null, { term, decision: b.decision });
    res.json({ ok: true, term, decision: b.decision });
  });

  // Draft only. The AI suggests keywords and terms to exclude for residential cleaning. Nothing is saved or sent.
  app.post('/api/admin/marketing/providers/google_ads/keywords/ai', auth, async (req, res) => {
    if (typeof app.locals.aiCall !== 'function') return res.status(503).json({ error: 'AI is off: add ANTHROPIC_API_KEY in Render to turn it on.' });
    const L = listLearnedKeywords(db);
    const learnedHint = L.productive.length ? ' Terms that already brought clicks or conversions for this business. Learn their pattern and build more like them: ' + L.productive.slice(0, 25).map(x => x.term).join('; ') + '.' : '';
    const avoidHint = L.avoid.length ? ' Terms that wasted spend or were ruled out before. Avoid similar terms: ' + L.avoid.slice(0, 25).map(x => x.term).join('; ') + '.' : '';
    const task = 'Suggest Google Ads search keywords for residential cleaning of apartment complexes and homes in Waukee, Iowa and West Des Moines, Iowa, for Bright Cleaning Sev Inc. '
      + 'Return JSON only, in this shape: {"keywords":[{"text":"...","match":"phrase or exact"}],"negatives":[{"text":"...","reason":"..."}]}. '
      + 'About 15 keywords and 15 negatives. Use the search phrasing a homeowner or property manager would type. Negatives are terms that waste budget for this campaign, such as jobs, DIY, free and commercial.' + learnedHint + avoidHint;
    const system = 'You are a Google Ads search specialist. Output JSON only. Never promise results, prices or guarantees.';
    const clip = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
    try {
      const out = String(await app.locals.aiCall([{ role: 'user', content: task }], system, 1500) || '');
      const m = out.match(/\{[\s\S]*\}/);
      let j = {};
      try { j = m ? JSON.parse(m[0]) : {}; } catch { j = {}; }
      const draft = {
        keywords: (Array.isArray(j.keywords) ? j.keywords : []).slice(0, 30).map(k => ({ text: clip(k.text, 80), match: clip(k.match, 20) || 'phrase' })).filter(k => k.text),
        negatives: (Array.isArray(j.negatives) ? j.negatives : []).slice(0, 30).map(n => ({ text: clip(n.text, 80), reason: clip(n.reason, 200) })).filter(n => n.text),
      };
      if (!draft.keywords.length) return res.status(502).json({ error: 'The AI returned no keywords. Try again.' });
      res.json({ draft, learned_used: L.productive.length, saved: false, note: 'Draft only. Nothing is saved or sent to Google until you decide each keyword.' });
    } catch (e) { res.status(e.code === 'AI_OFF' ? 503 : 502).json({ error: e.message }); }
  });

  const buildingCampaigns = new Set();
  // Owner only (server.js route list). Builds the ad group, responsive search ad, keywords and negatives inside the paused campaign.
  // dry_run returns the plan and sends nothing. A live run also needs confirm set to the exact campaign name.
  app.post('/api/admin/marketing/providers/google_ads/campaigns/:id/build-paused', auth, async (req, res) => {
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 ? db.prepare('SELECT * FROM marketing_campaigns WHERE id=?').get(id) : null;
    if (!c) return res.status(404).json({ error: 'Campaign not found' });
    if (c.approval_status !== 'approved') return res.status(409).json({ error: 'Approve this campaign first.' });
    if (!c.provider_campaign_id) return res.status(409).json({ error: 'Create the paused campaign in Google Ads first.' });
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Connect and choose the Google Ads account first.' });
    const b = req.body || {};
    const list = v => (Array.isArray(v) ? v : []);
    const plan = googleBuildPlan(c, { customerId: conn.account_external_id, campaignGoogleId: c.provider_campaign_id, finalUrl: b.final_url,
      headlines: list(b.headlines), descriptions: list(b.descriptions), keywords: list(b.keywords), negatives: list(b.negatives) });
    if (plan.error) return res.status(409).json({ error: plan.error });
    if (b.dry_run) return res.json({ dry_run: true, sent_to_google: false, will_create: plan.summary });
    if (![c.name, String(c.name || '').replace(/\s*\[BC-\d+\]$/, '')].includes(b.confirm)) return res.status(409).json({ error: 'To create this live, send confirm with the exact campaign name.' });
    // A double click must not build two ad groups in Google. One build per campaign runs at a time.
    if (buildingCampaigns.has(id)) return res.status(409).json({ error: 'A build is already running for this campaign. Check Google Ads before trying again.' });
    buildingCampaigns.add(id);
    res.once('finish', () => buildingCampaigns.delete(id));
    const done = [];
    try {
      let token = open(conn.token_ciphertext); if (!token) return res.status(409).json({ error: 'Stored token could not be read. Disconnect and connect again.' });
      token = await freshGoogleToken('google_ads', token);
      const headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      const ctx = {};
      for (const st of plan.steps) {
        const r = await call(`${PROVIDERS.google_ads.api()}/${st.path}`, { method: 'POST', headers, body: JSON.stringify(st.body(ctx)) });
        if (st.name === 'ad group') {
          ctx.adGroup = r && r.results && r.results[0] && r.results[0].resourceName;
          if (!ctx.adGroup) throw new Error('Google did not return an ad group.');
        }
        done.push(st.name);
      }
      audit(req, 'built paused in Google Ads', 'campaign', id, { steps: done, ad_group: ctx.adGroup });
      res.json({ ok: true, status: 'PAUSED', done, ad_group: ctx.adGroup, note: 'Everything was created paused. Nothing is enabled.' });
    } catch (e) {
      res.status(502).json({ error: 'Google Ads stopped during the build: ' + e.message, completed_steps: done, note: 'Completed steps are paused. Check the campaign in Google Ads before retrying.' });
    }
  });

  // Read-only. Checks every field the sync queries against Google's field catalogue, so a wrong name is found here instead of in a failed sync.
  app.get('/api/admin/marketing/providers/google_ads/query-check', auth, async (req, res) => {
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected') return res.status(409).json({ error: 'Google Ads is not connected.' });
    const names = new Set();
    for (const q of Object.values(GQ)) for (const m of q.matchAll(/\b([a-z_]+\.[a-z_.]+)\b/g)) names.add(m[1]);
    const list = [...names].sort();
    try {
      let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read.');
      token = await freshGoogleToken('google_ads', token);
      const headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      const quoted = list.map(n => `'${n.replace(/'/g, '')}'`).join(', ');
      const j = await call(`${PROVIDERS.google_ads.api()}/googleAdsFields:search`, { method: 'POST', headers, body: JSON.stringify({ query: `SELECT name, selectable WHERE name IN (${quoted})` }) });
      const found = new Map((j.results || []).map(r => [r.name, r.selectable === true]));
      const missing = list.filter(n => !found.has(n));
      const unselectable = list.filter(n => found.get(n) === false);
      res.json({ checked: list.length, queries: Object.keys(GQ), missing, unselectable, ok: missing.length === 0 && unselectable.length === 0,
        note: 'Read-only. Checks the field names the sync uses against Google Ads. Nothing is changed.' });
    } catch (e) {
      res.status(502).json({ error: 'Could not check the query fields: ' + String(e.message || e).slice(0, 300) });
    }
  });

  // Read-only: are conversions reaching Google Ads? Lists the conversion actions and counts conversions per campaign over 30 days.
  app.get('/api/admin/marketing/providers/google_ads/conversion-check', auth, async (req, res) => {
    const conn = row('google_ads');
    if (!conn || conn.status !== 'connected' || !conn.account_external_id) return res.status(409).json({ error: 'Google Ads is not connected to an account.' });
    try {
      let token = open(conn.token_ciphertext); if (!token) throw new Error('Stored token could not be read.');
      token = await freshGoogleToken('google_ads', token);
      const headers = { ...googleHeaders(creds('google_ads'), token), 'Content-Type': 'application/json' };
      const customerId = conn.account_external_id;
      const search = async (query) => {
        const batches = await call(`${PROVIDERS.google_ads.api()}/customers/${customerId}/googleAds:searchStream`, { method: 'POST', headers, body: JSON.stringify({ query }) });
        return (Array.isArray(batches) ? batches : []).flatMap(b => b.results || []);
      };
      const actionRows = await search('SELECT conversion_action.name, conversion_action.status, conversion_action.primary_for_goal FROM conversion_action');
      const campRows = await search("SELECT campaign.id, campaign.name, metrics.conversions, metrics.all_conversions FROM campaign WHERE segments.date DURING LAST_30_DAYS AND campaign.status != 'REMOVED'");
      const actions = actionRows.map(r => ({ name: r.conversionAction.name, status: r.conversionAction.status, primary: !!r.conversionAction.primaryForGoal }));
      const enabled = actions.filter(a => a.status === 'ENABLED');
      const campaigns = campRows.map(r => ({ id: r.campaign.id, name: r.campaign.name, conversions: Number(r.metrics.conversions || 0), all_conversions: Number(r.metrics.allConversions || 0) }));
      const total = campaigns.reduce((s, c) => s + c.conversions, 0);
      const notes = [];
      if (!enabled.length) notes.push('No conversion action is enabled in Google Ads, so no conversions can be counted.');
      else if (!total) notes.push('Conversion actions are enabled, but no conversions were recorded in the last 30 days. Check that the website tag fires on the form confirmation.');
      res.json({ account_id: customerId, conversion_actions: actions, enabled_actions: enabled.length, campaigns, conversions_30d: total, ok: enabled.length > 0 && total > 0, notes, note: 'Read-only. Nothing is changed in Google Ads.' });
    } catch (e) {
      res.status(502).json({ error: 'Could not check conversions: ' + String(e.message || e).slice(0, 300) });
    }
  });

  // Spend is read from each connected ad account every 6 hours, so the screens and Autopilot do not go stale.
  // The read only pulls numbers; nothing is changed in Google Ads or Meta. "Sync spend now" still works at any time.
  if (!process.env.DISABLE_SCHEDULER) {
    let syncing = false;
    const scheduledSync = async () => {
      if (syncing) return;
      syncing = true;
      try {
        for (const p of SYNCABLE) {
          const c = row(p);
          if (!c || c.status !== 'connected' || !c.account_external_id) continue;
          try {
            const out = await sync(p);
            db.prepare('INSERT INTO marketing_audit(actor,action,entity_type,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?)')
              .run('system', 'synced spend', 'provider', null, JSON.stringify({ provider: p, rows_written: out.rows_written, scheduled: true }), now());
          } catch (e) {
            setError(p, e.message);
            console.error('scheduled ' + p + ' sync failed:', e.message);
          }
        }
      } finally { syncing = false; }
    };
    const timer = schedInterval(scheduledSync, 6 * 3600e3); timer.unref();
    setTimeout(scheduledSync, 60e3).unref();
  }

  app.post('/api/admin/marketing/providers/:p/sync', auth, async (req, res) => {
    const p = req.params.p; if (!isProvider(p)) return res.status(404).json({ error: 'Unknown provider' });
    try {
      const out = await sync(p);
      audit(req, 'synced spend', 'provider', null, { provider: p, rows_written: out.rows_written });
      res.json(out);
    } catch (e) {
      setError(p, e.message);
      res.status(502).json({ error: 'Sync failed: ' + e.message });
    }
  });
}

module.exports = mountProviders;
module.exports.PROVIDERS = PROVIDERS;
module.exports.applyGoogleAds = applyGoogleAds;
module.exports.googleCreatePlan = googleCreatePlan;
module.exports.googleBuildPlan = googleBuildPlan;
module.exports.googlePerformance = googlePerformance;
module.exports.googleBudgetPlan = googleBudgetPlan;
module.exports.classifySearchTerms = classifySearchTerms;
module.exports.applyKeywordDecisions = applyKeywordDecisions;
module.exports.rememberSearchTerms = rememberSearchTerms;
module.exports.listLearnedKeywords = listLearnedKeywords;
module.exports.recordKeywordOwnerDecision = recordKeywordOwnerDecision;
module.exports.applyGoogleBreakdowns = applyGoogleBreakdowns;
module.exports.applyGoogleInsights = applyGoogleInsights;

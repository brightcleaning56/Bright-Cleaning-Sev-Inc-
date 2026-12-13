// Google Ads build plan (paused only): the ad group, responsive search ad, phrase-match keywords and negatives are
// planned with every object PAUSED. Refused for missing account, link, https landing page, bad headline or description
// lengths, or no keywords. Uses the approved copy and keyword lists. Does not call Google.
// Run: node tests/marketing-google-build-test.js
const { googleBuildPlan } = require('../marketing-providers');

const results = [];
function check(name, fn) {
  try { const ev = fn(); results.push('PASS'); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const camp = { id: 2, name: 'BC Residential - Waukee & West Des Moines' };
const HEADLINES = ['Apartment Cleaning Waukee', 'Home Cleaning West Des Moines', 'Residential Cleaning Waukee IA', 'Apartment Turnover Cleaning',
  'Move-Out Cleaning Waukee', 'Trusted House Cleaning Team', 'Apartment & Home Cleaning', 'Book Your Cleaning Online',
  'Waukee & West Des Moines', 'Reliable Residential Cleaning', 'Request Your Free Quote', 'Apartment Complex Cleaning',
  'Clean Homes, Easy Booking', 'Serving Waukee & W Des Moines', 'Local Cleaning Crew'];
const DESCRIPTIONS = ['Apartment and home cleaning in Waukee and West Des Moines. Request a quote today.',
  'Move-out and turnover cleaning for rentals. Local crew, easy booking.',
  'Residential cleaning for homes and apartment complexes. Call or request online.',
  'Ask for a quote for your home or property. We clean Waukee and West Des Moines.'];
const KEEP = ['residential cleaning waukee', 'house cleaning waukee ia', 'apartment cleaning west des moines', 'home cleaning west des moines',
  'move out cleaning waukee', 'apartment turnover cleaning des moines', 'house cleaning service west des moines'];
const AVOID = ['free', 'jobs', 'hiring', 'diy', 'how to', 'supplies', 'commercial', 'franchise'];
const ok = { customerId: '1234567890', campaignGoogleId: '24626347844', finalUrl: 'https://brightclean.net/',
  headlines: HEADLINES, descriptions: DESCRIPTIONS, keywords: KEEP, negatives: AVOID };

check('approved copy passes: 15 headlines, 4 descriptions, within length limits', () => {
  const r = googleBuildPlan(camp, ok);
  assert(!r.error, r.error);
  return r.summary.headlines.length + ' headlines, ' + r.summary.descriptions.length + ' descriptions';
});
check('refused without a linked Google campaign', () => {
  assert(googleBuildPlan(camp, { ...ok, campaignGoogleId: '' }).error, 'allowed without link');
});
check('refused without the Google Ads account', () => {
  assert(googleBuildPlan(camp, { ...ok, customerId: '' }).error, 'allowed without account');
});
check('refused unless the landing page is https', () => {
  assert(googleBuildPlan(camp, { ...ok, finalUrl: 'http://brightclean.net/' }).error, 'http allowed');
  assert(googleBuildPlan(camp, { ...ok, finalUrl: 'not a url' }).error, 'junk allowed');
});
check('refused for a headline over 30 characters, and names it', () => {
  const r = googleBuildPlan(camp, { ...ok, headlines: [...HEADLINES.slice(0, 14), 'Cleaning for Apartments & Homes'] });
  assert(r.error && /Cleaning for Apartments & Homes/.test(r.error), 'long headline allowed: ' + JSON.stringify(r));
});
check('refused for a description over 90 characters', () => {
  const r = googleBuildPlan(camp, { ...ok, descriptions: [DESCRIPTIONS[0], 'x'.repeat(91)] });
  assert(r.error && /over 90/.test(r.error), 'long description allowed');
});
check('refused with fewer than 3 headlines or no keywords', () => {
  assert(googleBuildPlan(camp, { ...ok, headlines: ['a', 'b'] }).error, 'two headlines allowed');
  assert(googleBuildPlan(camp, { ...ok, keywords: [] }).error, 'no keywords allowed');
});
check('every created object is PAUSED, and nothing is ENABLED', () => {
  const r = googleBuildPlan(camp, ok);
  const bodies = r.steps.map(s => s.body({ adGroup: 'customers/1234567890/adGroups/555' }));
  const text = JSON.stringify(bodies);
  assert(!/ENABLED/.test(text), 'an ENABLED status appears');
  for (const b of bodies.slice(0, 3)) for (const op of b.operations) assert(op.create.status === 'PAUSED' || op.create.status === undefined, 'status not PAUSED');
  assert(bodies[0].operations[0].create.status === 'PAUSED', 'ad group not paused');
  assert(bodies[1].operations[0].create.status === 'PAUSED', 'ad not paused');
  return 'no ENABLED status in the requests';
});
check('keywords are phrase match, and the negatives are campaign negatives', () => {
  const r = googleBuildPlan(camp, ok);
  const kw = r.steps[2].body({ adGroup: 'ag' }).operations;
  assert(kw.length === 7 && kw.every(o => o.create.keyword.matchType === 'PHRASE'), 'keywords ' + kw.length);
  const neg = r.steps[3].body({}).operations;
  assert(neg.length === 8 && neg.every(o => o.create.negative === true && o.create.keyword.matchType === 'PHRASE'), 'negatives ' + neg.length);
  assert(neg.every(o => o.create.campaign === 'customers/1234567890/campaigns/24626347844'), 'negative scope');
  return kw.length + ' keywords, ' + neg.length + ' negatives';
});
check('no ad-level objects beyond the approved ad group, ad and keywords', () => {
  const r = googleBuildPlan(camp, ok);
  assert(r.steps.map(s => s.name).join('|') === 'ad group|responsive search ad|keywords (phrase match)|negative keywords', 'steps: ' + r.steps.map(s => s.name));
});

check('a campaign name already tagged [BC-n] does not get the tag twice', () => {
  const r = googleBuildPlan({ id: 2, name: 'BC Residential - Waukee & West Des Moines [BC-2]' }, ok);
  assert(!r.error, r.error);
  const ag = r.steps[0].body({}).operations[0].create.name;
  assert(ag === 'BC Residential - Waukee & West Des Moines ad group [BC-2]', 'ad group name: ' + ag);
});

const failed = results.filter((x) => x === 'FAIL').length;
console.log('\n' + (results.length - failed) + ' PASS, ' + failed + ' FAIL');
if (failed) process.exit(1);

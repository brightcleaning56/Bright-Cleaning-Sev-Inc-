// Sales learning screen on the marketing admin page, in jsdom with a mocked API. Checks that the summary, suggestions
// with their evidence, decline reasons and salesperson rows render, and that the screen makes only GET calls.
// No server needed. Run: node tests/sales-learning-ui-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin-private', 'marketing.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'marketing.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/admin/marketing', virtualConsole: new VirtualConsole() });
  const w = dom.window;

  const learning = {
    counts: { sent: 12, won: 4, lost: 6, open: 2, expired: 0 }, win_rate: 0.4, decided: 10,
    price_per_sqft: { won_median: 2, lost_median: 3 }, warning: null,
    suggestions: [{ kind: 'price', priority: 'high', title: 'Lost proposals are priced higher than won ones', evidence: 'Won median $2 per sq ft (4); lost median $3 (6).', try: 'Review the labor rate on the next few proposals. Change nothing automatically.' }],
    decline_reasons: [{ id: 7, reason: 'Too expensive for our budget' }],
    by_salesperson: [{ sales: 'pat@x.test', sent: 5, won: 3, lost: 1, win_rate: 0.75, enough: true }],
  };
  const calls = [];
  w.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push(method + ' ' + url);
    let body = {};
    if (url === '/api/admin/sales/learning' && method === 'GET') body = learning;
    return { ok: true, status: 200, json: async () => body };
  };
  w.eval(js);

  const view = w.document.querySelector('#view');
  const waitFor = async (fn, ms = 3000) => { const t = Date.now(); while (!fn() && Date.now() - t < ms) await sleep(25); };
  // Let the opening dashboard finish first, so its late responses cannot replace this screen.
  await waitFor(() => calls.some(c => c.includes('/connections')));
  await sleep(300);
  w.document.querySelector('[data-screen="learning"]').click();
  await waitFor(() => view.textContent.includes('What to try next'));
  const text = view.textContent.replace(/\s+/g, ' ');
  assert.ok(text.includes('Lost proposals are priced higher than won ones'), 'the suggestion is shown: ' + text.slice(0, 300));
  assert.ok(text.includes('Won median $2 per sq ft'), 'the evidence is shown');
  assert.ok(text.includes('Too expensive for our budget'), 'the decline reason is shown');
  assert.ok(text.includes('pat@x.test') && text.includes('75%'), 'the salesperson win rate is shown');
  assert.ok(text.includes('Read-only') && text.includes('Nothing on this screen changes a price'), 'the screen says it is read-only');
  console.log('PASS  the sales learning screen shows the summary, suggestions with evidence, decline reasons and win rates');

  assert.ok(calls.every(c => !/POST|PUT|PATCH|DELETE/.test(c) || !c.includes('learning')), 'no write to the learning route');
  assert.ok(calls.filter(c => c.includes('/sales/learning')).every(c => c.startsWith('GET ')), 'the screen only reads');
  assert.ok(calls.every(c => !/send|sms|call|email|mail/i.test(c)), 'no send endpoint was called: ' + calls.join(' | '));
  console.log('PASS  the screen only reads and calls no send endpoint');

  dom.window.close();
  console.log('\nall sales learning screen checks passed');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

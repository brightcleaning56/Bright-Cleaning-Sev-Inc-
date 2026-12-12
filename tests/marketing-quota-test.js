// Business Profile quota handling, checked in-process with a mocked Google endpoint (no real account is contacted).
// Covers: a quota refusal at sign-in is recognised, the status says what to do, Connect refuses further clicks for the
// cooldown, and an ordinary (non-quota) error does not start a cooldown. Run: node tests/marketing-quota-test.js
const Database = require('better-sqlite3');
const assert = require('assert');

process.env.MARKETING_TOKEN_KEY = 'quota-test-key-0123456789abcdef0123456789';
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';

const mountProviders = require('../marketing-providers');
const results = [];
async function check(name, fn) {
  try { const ev = await fn(); results.push(1); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push(0); console.log('FAIL  ' + name + ' -> ' + e.message); }
}

// Mocked Google: the token exchange succeeds, then the account lookup answers with the mode set below.
let accountsMode = 'quota';
const realFetch = global.fetch;
global.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://oauth2.googleapis.com/token')) {
    return new Response(JSON.stringify({ access_token: 'tok-test', refresh_token: 'ref-test', expires_in: 3600 }), { status: 200 });
  }
  if (u.startsWith('https://mybusinessaccountmanagement.googleapis.com')) {
    if (accountsMode === 'quota') {
      return new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded for quota metric Requests per minute', status: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
    }
    return new Response(JSON.stringify({ error: { code: 403, message: 'Caller does not have permission' } }), { status: 403 });
  }
  return realFetch(url);
};

function build() {
  const routes = {};
  const app = {
    get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
    post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
  };
  const db = new Database(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS marketing_connections(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT, account_label TEXT, account_external_id TEXT, status TEXT, scopes_json TEXT, token_ciphertext TEXT, token_expires_at TEXT, last_sync_at TEXT, last_error TEXT, created_at TEXT, updated_at TEXT);' +
    'CREATE TABLE IF NOT EXISTS marketing_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity_type TEXT, entity_id INTEGER, details_json TEXT, created_at TEXT);');
  mountProviders(app, { db, auth: (q, s, n) => n(), audit: () => {}, logAction: () => {} });
  return { db, routes };
}

async function connectAndReturn(ctx) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  await ctx.routes['POST /api/admin/marketing/providers/:p/connect']({ params: { p: 'google_business_profile' }, user: { email: 'owner@example.test' } }, res);
  return res;
}

async function returnFromGoogle(ctx, state) {
  let location = null;
  const res = { redirect(u) { location = u; }, status() { return this; }, type() { return this; }, send() { return this; } };
  await ctx.routes['GET /api/marketing/providers/:p/callback']({ params: { p: 'google_business_profile' }, query: { state, code: 'g-code' } }, res);
  return location;
}

(async () => {
  await check('a quota refusal at sign-in says what to do and starts a cooldown', async () => {
    const ctx = build();
    const c = await connectAndReturn(ctx);
    assert.strictEqual(c.code, 200, 'connect failed: ' + c.code);
    const state = new URL(c.body.url).searchParams.get('state');
    const location = await returnFromGoogle(ctx, state);
    assert.ok(/result=error/.test(location), 'callback did not report error: ' + location);
    const err = ctx.db.prepare("SELECT value FROM settings WHERE key='marketing_provider_error_google_business_profile'").get();
    assert.ok(err && /quota exceeded/.test(err.value) && /Wait 15 minutes/.test(err.value), 'error text not actionable: ' + (err && err.value));
    const cd = ctx.db.prepare("SELECT value FROM settings WHERE key='marketing_provider_cooldown_google_business_profile'").get();
    assert.ok(cd, 'no cooldown was started');
    return 'cooldown until ' + cd.value;
  });

  await check('Connect is refused during the cooldown, with the time to wait', async () => {
    const ctx = build();
    const first = await connectAndReturn(ctx);
    await returnFromGoogle(ctx, new URL(first.body.url).searchParams.get('state'));
    const again = await connectAndReturn(ctx);
    assert.strictEqual(again.code, 429, 'second Connect was not refused: ' + again.code);
    assert.ok(again.body.retry_after, 'no retry time given');
    return 'refused with status 429';
  });

  await check('an ordinary error does not start a cooldown', async () => {
    const ctx = build();
    accountsMode = 'forbidden';
    const c = await connectAndReturn(ctx);
    const location = await returnFromGoogle(ctx, new URL(c.body.url).searchParams.get('state'));
    accountsMode = 'quota';
    assert.ok(/result=error/.test(location), 'callback did not report error');
    const cd = ctx.db.prepare("SELECT value FROM settings WHERE key='marketing_provider_cooldown_google_business_profile'").get();
    assert.ok(!cd, 'a cooldown was started by a non-quota error');
    const again = await connectAndReturn(ctx);
    assert.strictEqual(again.code, 200, 'Connect was blocked after an ordinary error');
    return 'Connect still allowed';
  });

  await check('status shows the cooldown time', async () => {
    const ctx = build();
    const c = await connectAndReturn(ctx);
    await returnFromGoogle(ctx, new URL(c.body.url).searchParams.get('state'));
    const res = { json(o) { this.body = o; return this; } };
    await ctx.routes['GET /api/admin/marketing/providers']({}, res);
    const gbp = res.body.providers.find(p => p.provider === 'google_business_profile');
    assert.ok(gbp && gbp.cooldown_until, 'status has no cooldown_until');
    return 'status reports ' + gbp.cooldown_until;
  });

  global.fetch = realFetch;
  const failed = results.filter(x => x === 0).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

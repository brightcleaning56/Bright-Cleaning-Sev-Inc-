// Live check of the marketing module on a real server: every marketing page and API route answers, signed-out
// requests are refused, and the prospects flow works over HTTP (add, approve, draft, approve text, list).
// Nothing is sent. Run: node tests/marketing-live-test.js
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const PORT = 4200 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { const ev = await fn(); results.push(true); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push(false); console.log('FAIL  ' + name + '  -> ' + e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-mkt-'));
  const env = { ...process.env, PORT: String(PORT), RATE_LIMIT_PUBLIC: '5000', NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'),
    ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), DISABLE_SCHEDULER: '1' };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
    const api = async (m, u, j, t) => {
      const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(m !== 'GET' ? { 'X-BC-CSRF': '1' } : {}) }, body: j ? JSON.stringify(j) : undefined });
      let data = {}; try { data = await r.json(); } catch { }
      return { status: r.status, data };
    };
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, PW);
    assert(T, 'owner sign-in returned no token');

    await check('signed-out marketing API is refused', async () => {
      const r = await api('GET', '/api/admin/marketing/prospects');
      assert(r.status === 401 || r.status === 403, 'expected refusal, got ' + r.status);
      return 'status ' + r.status;
    });

    // Every marketing read route answers for the owner (not 404 or 500).
    const reads = ['/api/admin/marketing/summary', '/api/admin/marketing/campaigns', '/api/admin/marketing/leads', '/api/admin/marketing/content',
      '/api/admin/marketing/connections', '/api/admin/marketing/autopilot/overview', '/api/admin/marketing/prospects', '/api/admin/marketing/events/exceptions'];
    await check('every marketing read route answers for the owner', async () => {
      const bad = [];
      for (const u of reads) { const r = await api('GET', u, null, T); if (r.status !== 200) bad.push(u + ' ' + r.status); }
      assert(!bad.length, bad.join('; '));
      return reads.length + ' routes';
    });

    await check('the marketing page is served to a signed-in owner', async () => {
      const r = await fetch(B + '/admin/marketing', { headers: { Authorization: 'Bearer ' + T } });
      assert(r.status === 200, 'page status ' + r.status);
      const html = await r.text();
      assert(html.includes('data-screen="prospects"'), 'Prospects nav missing from served page');
      return 'page loaded, Prospects nav present';
    });

    let pid;
    await check('prospect: add over HTTP', async () => {
      const r = await api('POST', '/api/admin/marketing/prospects', { company: 'Lakeview Apartments', prospect_type: 'apartment_management', city: 'Des Moines', state: 'IA', contact_name: 'Jamie Lee', contact_email: 'jamie@lakeview.example', website: 'https://lakeview.example/' }, T);
      assert(r.status === 201, 'status ' + r.status + ' ' + JSON.stringify(r.data));
      pid = r.data.prospect.id;
      assert(r.data.prospect.status === 'researched', 'starts researched');
      return 'id ' + pid;
    });

    await check('prospect: duplicate is refused over HTTP', async () => {
      const r = await api('POST', '/api/admin/marketing/prospects', { company: 'lakeview apartments', prospect_type: 'apartment_management', city: 'des moines' }, T);
      assert(r.status === 409, 'status ' + r.status);
    });

    await check('prospect: outreach refused before approval', async () => {
      const r = await api('POST', `/api/admin/marketing/prospects/${pid}/outreach-draft`, {}, T);
      assert(r.status === 409, 'status ' + r.status);
    });

    await check('prospect: approve, template draft, approve text', async () => {
      const a = await api('POST', `/api/admin/marketing/prospects/${pid}/approve`, {}, T);
      assert(a.status === 200 && a.data.prospect.status === 'approved', 'approve ' + a.status);
      const d = await api('POST', `/api/admin/marketing/prospects/${pid}/outreach-draft`, {}, T);
      assert(d.status === 200 && d.data.prospect.outreach_status === 'draft', 'draft ' + d.status + ' ' + JSON.stringify(d.data));
      const o = await api('POST', `/api/admin/marketing/prospects/${pid}/outreach/approve`, {}, T);
      assert(o.status === 200 && o.data.prospect.outreach_status === 'approved', 'outreach approve ' + o.status);
      return 'approved, drafted, text approved';
    });

    await check('prospect: the list shows the stored state', async () => {
      const r = await api('GET', '/api/admin/marketing/prospects?status=approved', null, T);
      const p = r.data.prospects.find(x => x.id === pid);
      assert(p && p.outreach && p.outreach.body.includes('walk the property'), 'state not stored');
    });

    await check('prospect: a price in a custom draft is refused over HTTP', async () => {
      const r = await api('POST', `/api/admin/marketing/prospects/${pid}/outreach-draft`, { subject: 'Offer', body: 'Our rate is $0.25 per square foot.' }, T);
      assert(r.status === 400, 'status ' + r.status);
    });

    await check('prospect: approved prospect goes on the lead list once, over HTTP', async () => {
      const a = await api('POST', `/api/admin/marketing/prospects/${pid}/lead`, {}, T);
      assert(a.status === 201 && a.data.created === true, 'first add ' + a.status);
      const b = await api('POST', `/api/admin/marketing/prospects/${pid}/lead`, {}, T);
      assert(b.status === 200 && b.data.created === false && b.data.lead_id === a.data.lead_id, 'second add ' + b.status);
      return 'lead #' + a.data.lead_id;
    });

    // Role limits over HTTP: a manager may use marketing but not the owner-only steps; sales may not open marketing at all.
    const MGR = 'manager@brightclean.test', SALES = 'sales@brightclean.test', RPW = 'staff-password-1234';
    await check('manager and sales accounts are created by the owner', async () => {
      const m = await api('POST', '/api/admin/users', { email: MGR, name: 'Test Manager', password: RPW, role: 'manager' }, T);
      const s = await api('POST', '/api/admin/users', { email: SALES, name: 'Test Sales', password: RPW, role: 'sales' }, T);
      assert(m.status === 201 && s.status === 201, 'create ' + m.status + ' ' + s.status);
    });
    const MT = await signIn(MGR, RPW), ST = await signIn(SALES, RPW);
    await check('manager can read and add prospects over HTTP', async () => {
      const r = await api('GET', '/api/admin/marketing/prospects', null, MT);
      assert(r.status === 200, 'list ' + r.status);
      const c = await api('POST', '/api/admin/marketing/prospects', { company: 'Manager Test Co', prospect_type: 'other' }, MT);
      assert(c.status === 201, 'add ' + c.status);
    });
    await check('manager cannot approve, reject or add a prospect to the lead list', async () => {
      const bad = [];
      for (const u of [`/api/admin/marketing/prospects/${pid}/approve`, `/api/admin/marketing/prospects/${pid}/reject`, `/api/admin/marketing/prospects/${pid}/lead`]) {
        const r = await api('POST', u, {}, MT);
        if (r.status !== 403) bad.push(u.split('/').slice(-1)[0] + ' ' + r.status);
      }
      assert(!bad.length, 'not refused: ' + bad.join('; '));
      return '3 owner-only steps refused';
    });
    await check('manager cannot open the owner-only exceptions list', async () => {
      const r = await api('GET', '/api/admin/marketing/events/exceptions', null, MT);
      assert(r.status === 403, 'status ' + r.status);
    });
    await check('pricing review: manager reads it, sales cannot', async () => {
      const m = await api('GET', '/api/admin/pricing/review', null, MT);
      const s = await api('GET', '/api/admin/pricing/review', null, ST);
      assert(m.status === 200 && m.data.counts, 'manager ' + m.status);
      assert(s.status === 403, 'sales ' + s.status);
      const l = await api('GET', '/api/admin/sales/learning', null, MT);
      const ls = await api('GET', '/api/admin/sales/learning', null, ST);
      assert(l.status === 200 && Array.isArray(l.data.suggestions), 'learning for manager ' + l.status);
      assert(ls.status === 403, 'learning for sales ' + ls.status);
    });
    await check('sales cannot open any marketing route', async () => {
      const r = await api('GET', '/api/admin/marketing/prospects', null, ST);
      assert(r.status === 403, 'status ' + r.status);
    });
  } finally {
    child.kill();
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} live marketing checks passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

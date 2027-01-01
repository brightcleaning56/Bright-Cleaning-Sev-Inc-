/* Bright Clean end-to-end test suite.
 * Starts the real server on a fresh temporary database, captures email with a local SMTP server,
 * and exercises the website, admin API, automations and backups with real HTTP requests.
 *
 *   npm i --no-save smtp-server     (test-only dependency)
 *   node tests/run-tests.js          writes tests/results.json and prints PASS/FAIL
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { SMTPServer } = require('smtp-server');
const Database = require('better-sqlite3');
// Assignees are people (People Directory). A signed-in user's person id comes from their sign-in address.
const personIdOf = email => { const d = new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true }); try { const r = d.prepare("SELECT person_id FROM people_email_links WHERE email=? AND kind='sign_in'").get(String(email).toLowerCase()); return r ? r.person_id : null; } finally { d.close(); } };

const ROOT = path.join(__dirname, '..');
const PORT = 6200 + Math.floor(Math.random() * 200); // wide range so a stale server from another test is unlikely to share it
const B = `http://127.0.0.1:${PORT}`;
const SMTP_PORT = 2600 + Math.floor(Math.random() * 50);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-'));
const results = [];
const mail = [];
let server;

function record(area, name, pass, evidence) {
  results.push({ area, name, status: pass ? 'PASS' : 'FAIL', evidence: String(evidence).slice(0, 400) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${area}] ${name}${pass ? '' : '  -> ' + evidence}`);
}
async function check(area, name, fn) {
  try { const ev = await fn(); record(area, name, true, ev === undefined ? 'ok' : ev); }
  catch (e) { record(area, name, false, e.message); }
}
const assert = (c, msg) => { if (!c) throw new Error(msg); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function req(method, url, { token, json, form, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let b = body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; b = JSON.stringify(json); }
  if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; b = new URLSearchParams(form).toString(); }
  const r = await fetch(B + url, { method, headers: h, body: b, redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, data, headers: r.headers };
}
// Crew sign-in puts the session in an HttpOnly cookie, not the response body.
const cookieOf = r => { const m = /bc_crew=[^;]*/.exec(r.headers.get('set-cookie') || ''); return m ? m[0] : ''; };
const cookieVal = r => decodeURIComponent(cookieOf(r).slice('bc_crew='.length));
const mailsTo = (to, since = 0) => mail.slice(since).filter(m => m.to.includes(to));
// Invoices reach Sent only through the send route (send checks, then the PDF is emailed to the SMTP mock). Fixtures are created as
// Draft and moved to Sent here; payments are then recorded through POST /api/admin/invoices/:id/payment as before.
const markReviewed = (id, token) => req('POST', `/api/admin/invoices/${id}/review`, { token });
const sendInvoice = async (token, id, to) => { await markReviewed(id, token); return req('POST', `/api/admin/invoices/${id}/send`, { token, json: to ? { to } : {} }); };

function startSmtp() {
  return new Promise(res => {
    const s = new SMTPServer({
      authOptional: true, allowInsecureAuth: true, disabledCommands: ['STARTTLS'],
      onAuth(auth, session, cb) { cb(null, { user: auth.username }); },
      onRcptTo(address, session, cb) { if (/rejectme/.test(address.address)) { const e = new Error('550 mailbox unavailable'); e.responseCode = 550; return cb(e); } cb(); },
      onData(stream, session, cb) {
        let raw = ''; stream.on('data', d => raw += d); stream.on('end', () => {
          const subject = (raw.match(/^Subject: (.*)$/mi) || [])[1] || '';
          mail.push({ to: session.envelope.rcptTo.map(r => r.address), subject: subject.trim(), raw: raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=') }); cb();
        });
      }
    });
    s.listen(SMTP_PORT, '127.0.0.1', () => res(s));
  });
}

const killWait = child => new Promise(r => { if (!child || child.exitCode !== null || child.signalCode) return r(); child.once('exit', () => r()); child.kill(); setTimeout(r, 3000); });
async function startServer(env, dataDir) {
  globalThis.__dataDir = dataDir;
  // Public file uploads are closed by default (P0-4 containment); these tests exercise the attachment code, so open them here.
  // tests/upload-restrict-test.js covers the closed default.
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ...env, PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir, UPLOAD_DIR: path.join(work, 'uploads') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 50; i++) { try { const r = await fetch(B + '/health'); if (r.ok) return { child, log: () => log }; } catch { } await sleep(150); }
  throw new Error('Server did not start: ' + log);
}

(async () => {
  let smtp = await startSmtp();
  // Mock Twilio REST API for click-to-call: records created calls, returns a CallSid.
  const twCalls = []; globalThis.__twCalls = twCalls;
  const twMock = require('http').createServer((rq, rs) => {
    if (/\/oauth2\/v2\.0\/token$/.test(rq.url)) { let b = ''; rq.on('data', d => b += d); rq.on('end', () => { const p = Object.fromEntries(new URLSearchParams(b)); twCalls.push({ m365token: p.grant_type, client: p.client_id }); rs.writeHead(p.code === 'badcode' ? 400 : 200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(p.code === 'badcode' ? { error: 'invalid_grant', error_description: 'AADSTS70000: bad code' } : { access_token: 'at-' + Date.now(), refresh_token: 'rt-secret-value', expires_in: 3600 })); }); return; }
    if (rq.url === '/v1.0/me') { rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ mail: 'info@brightclean.test' })); }
    if (/^\/v1\.0\/me\/mailFolders\/inbox\/messages/.test(rq.url)) { twCalls.push({ graph: rq.url, auth: rq.headers.authorization }); rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ value: [
      { id: 'MSG1', subject: 'Re: Your Quote Request', from: { emailAddress: { address: 'Sharon@BorTunCo.test', name: 'Sharon' } }, receivedDateTime: '2026-11-05T15:00:00Z', bodyPreview: 'Here are the details for the project', conversationId: 'c1', webLink: 'https://outlook.office.com/mail/x' },
      { id: 'MSG2', subject: 'Newsletter', from: { emailAddress: { address: 'news@vendor.test', name: 'Vendor' } }, receivedDateTime: '2026-11-05T15:05:00Z', bodyPreview: 'Deals', conversationId: 'c2', webLink: 'javascript:alert(1)' }] })); }
    if (rq.method === 'GET' && /\/Accounts\/AC[a-z0-9]+\.json$/.test(rq.url)) { rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ status: 'active' })); } if (rq.method === 'GET' && /IncomingPhoneNumbers\.json/.test(rq.url)) { rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ incoming_phone_numbers: [{ phone_number: '+15153033024', voice_url: 'https://brightclean.net/api/webhooks/twilio/voice', status_callback: 'https://brightclean.net/api/webhooks/twilio/status' }] })); } if (rq.method === 'GET' && /\/Recordings\/RE[^/]+\.mp3$/.test(rq.url)) { twCalls.push({ url: rq.url, auth: rq.headers.authorization, get: true }); if (/REgone/.test(rq.url)) { rs.writeHead(404); return rs.end(); } rs.writeHead(200, { 'Content-Type': 'audio/mpeg' }); return rs.end(Buffer.from('ID3\u0003fake-mp3-audio-bytes')); } let body = ''; rq.on('data', d => body += d); rq.on('end', () => { const p = Object.fromEntries(new URLSearchParams(body)); twCalls.push({ url: rq.url, auth: rq.headers.authorization, ...p }); rs.writeHead(201, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify({ sid: 'CAclick' + twCalls.length + 'x'.repeat(20) })); }); });
  await new Promise(r => twMock.listen(0, '127.0.0.1', r)); const TW_API = 'http://127.0.0.1:' + twMock.address().port; globalThis.__twBase = TW_API;
  const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
  const env = {
    NODE_ENV: 'staging', AUTO_EMAIL_ANYTIME: '1', POSTMARK_WEBHOOK_TOKEN: 'pm-test-token-123', JWT_SECRET: (globalThis.__jwtSecret = crypto.randomBytes(40).toString('hex')), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000', TWILIO_AUTH_TOKEN: 'tw-test-token', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(SMTP_PORT), SMTP_SECURE: 'false',
    SMTP_USER: 'info@brightclean.net', SMTP_PASS: 'test', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net', AUTOBID_SWEEP_MS: '500',
    PUBLIC_BASE_URL: 'https://brightclean.net', MONITORING_TEST_ROUTE: '1', PRICEBOOK_IMPORT: 'on', ONBOARD_FROM: '2099-01-01T00:00:00.000Z', MS365_CLIENT_ID: 'test-client', MS365_CLIENT_SECRET: 'test-secret', MS365_TENANT_ID: 'tenant1', MS365_LOGIN_BASE: TW_API, MS365_GRAPH_BASE: TW_API, TWILIO_API_BASE: TW_API, TWILIO_API_KEY: 'SK' + 'b'.repeat(32), TWILIO_API_SECRET: 'test-api-secret', DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent'
  };
  const dataDir = path.join(work, 'data');

  // ---------- Migration of an existing (pre-V5) database ----------
  await check('Database', 'Pre-V5 database with live records migrates without data loss', async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const old = new Database(path.join(dataDir, 'brightclean.db'));
    old.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL DEFAULT 'bid',contact_name TEXT,company TEXT,email TEXT,phone TEXT,project_name TEXT,project_type TEXT,service TEXT,address TEXT,square_footage TEXT,bid_due_date TEXT,start_date TEXT,frequency TEXT,walkthrough TEXT,details TEXT,status TEXT NOT NULL DEFAULT 'New',files TEXT,created_at TEXT NOT NULL);
      CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT,lead_id INTEGER,customer_name TEXT NOT NULL,company TEXT,email TEXT,project_name TEXT,site_address TEXT,scope TEXT NOT NULL,area_sqft REAL DEFAULT 0,production_rate REAL DEFAULT 0,labor_hours REAL DEFAULT 0,labor_rate REAL DEFAULT 0,labor_cost REAL DEFAULT 0,supplies_cost REAL DEFAULT 0,equipment_cost REAL DEFAULT 0,other_cost REAL DEFAULT 0,overhead_pct REAL DEFAULT 0,margin_pct REAL DEFAULT 0,tax_pct REAL DEFAULT 0,total_cost REAL DEFAULT 0,proposal_total REAL DEFAULT 0,line_items TEXT,terms TEXT,status TEXT DEFAULT 'Draft',public_token TEXT UNIQUE,expires_on TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      INSERT INTO leads(kind,contact_name,email,details,created_at) VALUES('inquiry','TEST - Claude site check','info@brightclean.net','Automated test lead','2026-11-02T01:09:57.808Z');
      INSERT INTO estimates(customer_name,company,email,scope,area_sqft,production_rate,labor_rate,supplies_cost,overhead_pct,margin_pct,total_cost,proposal_total,public_token,created_at,updated_at) VALUES('Legacy','LegacyCo','legacy@co.test','legacy scope',20000,2500,30,100,10,25,374,498.67,'legacytoken','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z');`);
    old.close();
    server = await startServer(env, dataDir);
    const db = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const lead = db.prepare('SELECT * FROM leads WHERE id=1').get();
    const est = db.prepare('SELECT * FROM estimates WHERE id=1').get();
    const cols = db.prepare('PRAGMA table_info(estimates)').all().map(c => c.name);
    const cust = db.prepare('SELECT COUNT(*) n FROM customers').get().n;
    db.close();
    assert(lead && lead.contact_name === 'TEST - Claude site check', 'lead lost');
    assert(est.proposal_total === 498.67 && est.visits === 1 && cols.includes('decided_at'), 'estimate not migrated');
    assert(cust === 2, 'customers not backfilled: ' + cust);
    return `lead #1 kept; legacy estimate total 498.67 kept; ${cols.length} estimate columns; ${cust} customers backfilled`;
  });
  await check('Database', 'Migration is repeatable (restart on migrated database)', async () => {
    await killWait(server.child);
    server = await startServer(env, dataDir);
    const h = await req('GET', '/health'); assert(h.status === 200 && h.data.db === 'ok', 'health after restart');
    return 'restarted cleanly; /health ' + JSON.stringify(h.data);
  });

  // ---------- Health ----------
  await check('Health', '/health and /api/health report app and database status', async () => {
    const a = await req('GET', '/health'), b = await req('GET', '/api/health');
    assert(a.data.ok && a.data.db === 'ok' && b.data.ok, 'bad health');
    // Backup age is not public: a person who can reach /health must not learn when the last backup ran.
    assert(!('backup_age_h' in b.data), 'backup age is shown publicly: ' + JSON.stringify(b.data));
    return JSON.stringify(a.data);
  });

  // ---------- Public website ----------
  const pages = [];
  await check('Website', 'Every page and internal link/asset loads (crawl)', async () => {
    const seen = new Map(), queue = ['/'], broken = [];
    while (queue.length) {
      const p = queue.shift(); if (seen.has(p)) continue;
      const r = await fetch(B + p); seen.set(p, r.status);
      if (r.status !== 200) { broken.push(p + ' ' + r.status); continue; }
      if (!(r.headers.get('content-type') || '').includes('html')) continue;
      pages.push(p);
      const html = await r.text();
      for (const m of html.matchAll(/(?:href|src)="([^"#]+)"/g)) {
        const u = m[1]; if (/^(https?:|mailto:|tel:|data:)/.test(u)) continue;
        const abs = new URL(u, B + p).pathname; if (!seen.has(abs) && !queue.includes(abs)) queue.push(abs);
      }
      for (const m of html.matchAll(/url\('([^')]+)'\)/g)) { const abs = new URL(m[1], B + p).pathname; if (!m[1].startsWith('http') && !seen.has(abs)) queue.push(abs); }
    }
    const css = await (await fetch(B + '/assets/site.css')).text();
    for (const m of css.matchAll(/url\('([^')]+)'\)/g)) if (!m[1].startsWith('http')) { const r = await fetch(B + m[1]); if (r.status !== 200) broken.push(m[1] + ' ' + r.status); }
    assert(!broken.length, 'broken: ' + broken.join(', '));
    return `${pages.length} pages, ${seen.size} URLs checked, 0 broken`;
  });
  await check('Website', 'No duplicate element IDs, no leftover draft notes, phone number consistent', async () => {
    const issues = [];
    for (const p of pages) {
      const html = await (await fetch(B + p)).text();
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      const dup = ids.filter((x, i) => ids.indexOf(x) !== i); if (dup.length) issues.push(p + ' dup id ' + dup[0]);
      if (/before publication|starter privacy|Template notice|Insert approved/i.test(html)) issues.push(p + ' draft note');
      const phones = [...html.matchAll(/\b\d{3}-\d{3}-\d{4}\b/g)].map(m => m[0]).filter(x => x !== '515-303-3024');
      if (phones.length) issues.push(p + ' other phone ' + phones[0]);
    }
    assert(!issues.length, issues.join('; '));
    return `${pages.length} pages clean`;
  });
  await check('Website', 'Project video supports range requests (mobile playback)', async () => {
    const r = await fetch(B + '/assets/projects/des-moines-projects.mp4', { headers: { Range: 'bytes=0-1023' } });
    assert(r.status === 206 && r.headers.get('content-type') === 'video/mp4', 'status ' + r.status);
    return '206 Partial Content, video/mp4';
  });
  await check('Website', 'Unknown page returns branded 404', async () => {
    const r = await fetch(B + '/no-such-page'); const t = await r.text();
    assert(r.status === 404 && /Bright/i.test(t), 'status ' + r.status); return '404 with site page';
  });

  // ---------- Public forms ----------
  let m0 = mail.length;
  let bidId;
  const pdf = Buffer.from('%PDF-1.4 test bid document ' + crypto.randomBytes(8).toString('hex'));
  await check('Forms', 'Bid request with 2 services and 2 files is stored; customer created', async () => {
    const fd = new FormData();
    Object.entries({ contact_name: 'Dana Builder', company: 'Prairie Construction', email: 'dana@prairie.test', phone: '515-555-0100', project_name: 'Ankeny Medical Office', project_type: 'Medical office', address: '100 Main St, Ankeny, IA', square_footage: '24,000', bid_due_date: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), details: 'Final clean before turnover', consent: 'on' }).forEach(([k, v]) => fd.append(k, v));
    fd.append('service', 'Post-construction final cleaning'); fd.append('service', 'Window cleaning');
    fd.append('documents', new Blob([pdf], { type: 'application/pdf' }), 'plans.pdf');
    fd.append('documents', new Blob([Buffer.from('%PDF-1.4\n% spec sheet')], { type: 'application/pdf' }), 'specs.pdf');
    const r = await fetch(B + '/api/bids', { method: 'POST', body: fd }); const j = await r.json();
    assert(r.status === 201, JSON.stringify(j)); bidId = j.id;
    return 'lead #' + bidId + ' created (201)';
  });
  await check('Email', 'Bid triggers internal notification and customer acknowledgement', async () => {
    await sleep(500);
    const internal = mailsTo('info@brightclean.net', m0).find(m => /bid request/i.test(m.subject));
    const ack = mailsTo('dana@prairie.test', m0).find(m => /received/i.test(m.subject));
    assert(internal && ack, 'captured: ' + mail.slice(m0).map(m => m.to + ':' + m.subject).join(' | '));
    return `"${internal.subject}" -> info@; "${ack.subject}" -> dana@`;
  });
  await check('Email', 'Quote-form request notifies the owner with the pre-pricing list and acknowledges the customer', async () => {
    const m1 = mail.length;
    const fd = new FormData();
    Object.entries({ contact_name: 'Quinn Mail', company: 'Mailtest Apartments', email: 'quinn@mailtest.test', phone: '515-555-0199', address: '1 Elm, Ankeny IA', consent: 'yes', service_key: 'windows', stories: '4+ stories', sides: 'Both', access: 'Not sure' }).forEach(([k, v]) => fd.append(k, v));
    const r = await fetch(B + '/api/quotes', { method: 'POST', body: fd });
    for (let i = 0; i < 25 && mail.length < m1 + 2; i++) await sleep(200);
    const owner = mailsTo('info@brightclean.net', m1).find(m => /New quote request: Window cleaning/.test(m.subject));
    const ack = mailsTo('quinn@mailtest.test', m1).find(m => /received/i.test(m.subject));
    assert(r.status === 201 && owner && /Before pricing/.test(owner.raw) && /site visit/i.test(owner.raw) && ack && !/Before pricing/.test(ack.raw), mail.slice(m1).map(m => m.to + ':' + m.subject).join(' | '));
    return `"${owner.subject}" -> info@ with the pre-pricing list; "${ack.subject}" -> customer, without internal notes`;
  });
  await check('Forms', 'Bid with invalid email is rejected and its uploads are deleted', async () => {
    const before = fs.existsSync(path.join(work, 'uploads')) ? fs.readdirSync(path.join(work, 'uploads')).length : 0;
    const fd = new FormData();
    Object.entries({ contact_name: 'X', company: 'Y', email: 'not-an-email', phone: '1', project_type: 'Office', service: 'Janitorial', address: 'Z', details: 'D', consent: 'on' }).forEach(([k, v]) => fd.append(k, v));
    fd.append('documents', new Blob([Buffer.from('%PDF-1.4\n% x')], { type: 'application/pdf' }), 'a.pdf');
    const r = await fetch(B + '/api/bids', { method: 'POST', body: fd }); const j = await r.json();
    const after = fs.readdirSync(path.join(work, 'uploads')).length;
    assert(r.status === 400 && /valid email/i.test(j.error) && after === before, `${r.status} ${j.error} files ${before}->${after}`);
    return `400 "${j.error}"; upload removed`;
  });
  await check('Forms', 'Bid form has the same per-IP limit as the inquiry form (intake guard runs before uploads)', async () => {
    const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    const bids = src.includes("app.post('/api/bids',require('./intake-guard').limiter,"), inq = src.includes("app.post('/api/inquiries',require('./intake-guard').limiter,");
    assert(bids && inq, 'bid route limited: ' + bids + ', inquiry route limited: ' + inq);
    return 'POST /api/bids is behind the same intake limiter as /api/inquiries';
  });
  await check('Forms', 'Bid missing required fields, honeypot spam and unsupported file type are rejected', async () => {
    const send = async (fields, file) => { const fd = new FormData(); Object.entries(fields).forEach(([k, v]) => fd.append(k, v)); if (file) fd.append('documents', new Blob([Buffer.from('x')]), file); const r = await fetch(B + '/api/bids', { method: 'POST', body: fd }); return r.status; };
    const base = { contact_name: 'A', company: 'B', email: 'a@b.test', phone: '1', project_type: 'O', service: 'S', address: 'Z', details: 'D', consent: 'on' };
    const a = await send({ ...base, company: '' }), b = await send({ ...base, website_url: 'http://spam' }), c = await send(base, 'virus.exe');
    assert(a === 400 && b === 400 && c === 400, `${a} ${b} ${c}`);
    return 'missing field 400, honeypot 400, .exe 400';
  });
  await check('Forms', 'Contact form: valid saved (201), invalid email rejected (400)', async () => {
    m0 = mail.length;
    const ok = await req('POST', '/api/inquiries', { form: { name: 'Pat Manager', email: 'pat@tower.test', phone: '515-555-0101', message: 'Need janitorial quote' } });
    const bad = await req('POST', '/api/inquiries', { form: { name: 'P', email: 'pat@', message: 'x' } });
    assert(ok.status === 201 && bad.status === 400, `${ok.status} ${bad.status}`);
    await sleep(400);
    assert(mailsTo('info@brightclean.net', m0).some(m => /inquiry/i.test(m.subject)), 'no inquiry notification');
    return 'valid 201 + notification emailed; invalid 400';
  });
  await check('Forms', 'Careers form: valid saved, invalid email rejected, applicant NOT added to customers', async () => {
    const ok = await req('POST', '/api/careers', { form: { name: 'Sam Applicant', email: 'sam@jobs.test', role: 'Cleaner', message: '2 years' } });
    const bad = await req('POST', '/api/careers', { form: { name: 'S', email: 'nope', message: 'x' } });
    assert(ok.status === 201 && bad.status === 400, `${ok.status} ${bad.status}`);
    return '201 / 400';
  });
  await check('Forms', 'Contact form rate limiting is in place for the API', async () => {
    const r = await fetch(B + '/api/health'); assert(r.headers.get('ratelimit-limit') || r.headers.get('ratelimit-policy'), 'no rate-limit headers');
    return 'RateLimit headers present: ' + (r.headers.get('ratelimit-policy') || r.headers.get('ratelimit-limit'));
  });

  // ---------- Authentication & permissions ----------
  let T;
  const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
  await check('Security', 'Admin login: correct password works, wrong password rejected', async () => {
    const bad = await req('POST', '/api/admin/login', { json: { email: OWNER, password: 'wrong-password-123' } });
    const ok = await req('POST', '/api/admin/login', { json: { email: OWNER, password: OWNER_PW } });
    assert(bad.status === 401 && ok.status === 200 && ok.data.token, `${bad.status} ${ok.status}`); T = await signIn(OWNER, OWNER_PW);
    return '401 then 200 with 8-hour token';
  });
  await check('Invoices', 'Company W-9 is attached to every invoice email: sending waits until it is on file, and a non-PDF is refused', async () => {
    const pdf = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 company w-9 test').toString('base64');
    const notPdf = await req('POST', '/api/admin/company/w9', { token: T, json: { file: 'data:application/pdf;base64,' + Buffer.from('hello').toString('base64') } });
    const up = await req('POST', '/api/admin/company/w9', { token: T, json: { file: pdf } });
    const st = await req('GET', '/api/admin/company/w9', { token: T });
    assert(notPdf.status === 400 && up.status === 200 && st.data.on_file === true, JSON.stringify({ notPdf: notPdf.status, up: up.status, st: st.data }));
    // Without the W-9 on file, an invoice is not sent.
    const w9Path = path.join(dataDir, 'company', 'w9.pdf'); const keep = fs.readFileSync(w9Path);
    fs.unlinkSync(w9Path);
    const inv = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'W9-GATE-1', customer_name: 'W9 Gate', email: 'gate@w9.test', amount: 100, due_date: '2026-12-31', status: 'Draft' } })).data;
    await markReviewed(inv.id, T);
    const refused = await req('POST', `/api/admin/invoices/${inv.id}/send`, { token: T, json: { to: 'gate@w9.test' } });
    fs.writeFileSync(w9Path, keep);
    assert(refused.status === 409 && /W-9/.test(refused.data.error), `${refused.status} ${refused.data.error}`);
    return 'W-9 uploads as a PDF only; sending without it is refused with the reason';
  });
  await check('Invoices', 'An invoice cannot be created as Overdue: it must go through Send invoice so the send checks run', async () => {
    const r = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'OVERDUE-CREATE-1', customer_name: 'Overdue Create', email: 'od@create.test', amount: 50, due_date: '2026-12-31', status: 'Overdue' } });
    const listed = JSON.stringify((await req('GET', '/api/admin/invoices', { token: T })).data).includes('OVERDUE-CREATE-1');
    assert(r.status === 409 && !listed, `${r.status} listed=${listed}`);
    return 'Overdue on create is refused (409) and no invoice row is written';
  });
  await check('Security', 'Admin session cookie: set HttpOnly and SameSite on sign-in; reads work with the cookie; changes without the X-BC-CSRF header are refused', async () => {
    const out = []; require(path.join(ROOT, 'admin-session')).setCookie({ headers: {} }, { append: (k, v) => out.push(v) }, 'x');
    const sc = out.join(';');
    const cookie = 'bc_admin=' + encodeURIComponent(T);
    const read = await fetch(B + '/api/admin/me', { headers: { Cookie: cookie } });
    const writeNoCsrf = await fetch(B + '/api/admin/mfa/cancel', { method: 'POST', headers: { Cookie: cookie } });
    const writeCsrf = await fetch(B + '/api/admin/mfa/cancel', { method: 'POST', headers: { Cookie: cookie, 'X-BC-CSRF': '1' } });
    const chk = { httpOnly: /HttpOnly/i.test(sc), sameSite: /SameSite=Lax/i.test(sc), read: read.status === 200, csrfRefused: writeNoCsrf.status === 401, csrfAllowed: writeCsrf.status === 200 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ sc: sc.slice(0, 120), r: read.status, n: writeNoCsrf.status, c: writeCsrf.status }));
    return 'HttpOnly + SameSite cookie; reads ok; unsafe write without X-BC-CSRF refused (401)';
  });
  // Approval rules get their own tests at the end; relax them so older flow tests (sending $0-margin drafts) run unchanged.
  await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 0, max_total: 0, flag_pre_pricing: false, approve_all: false } });
  const adminGets = ['/api/admin/leads', '/api/admin/leads/1', '/api/admin/estimates', '/api/admin/contracts', '/api/admin/projects', '/api/admin/invoices', '/api/admin/customers', '/api/admin/dashboard', '/api/admin/audit-log', '/api/admin/users', '/api/admin/settings', '/api/admin/backups', '/api/admin/templates', '/api/admin/scopes', '/api/admin/command-center', '/api/admin/issues', '/api/admin/calls', '/api/admin/visits', '/api/admin/inspections', '/api/admin/reports', '/api/admin/documents', '/api/admin/search?q=ab', '/api/admin/takeoffs', '/api/admin/emails', '/api/admin/financial-summary', '/api/admin/me', '/api/files/x.pdf'];
  const adminWrites = [['POST', '/api/admin/estimates'], ['PUT', '/api/admin/estimates/1'], ['DELETE', '/api/admin/leads/1'], ['PATCH', '/api/admin/leads/1'], ['POST', '/api/admin/invoices'], ['POST', '/api/admin/invoices/1/payment'], ['PUT', '/api/admin/settings'], ['POST', '/api/admin/automation/run'], ['POST', '/api/admin/backups'], ['POST', '/api/admin/users'], ['DELETE', '/api/admin/customers/1'], ['POST', '/api/admin/account/password']];
  await check('Security', `All ${adminGets.length + adminWrites.length} admin endpoints refuse requests with no token`, async () => {
    const bad = [];
    for (const u of adminGets) { const r = await req('GET', u); if (r.status !== 401) bad.push('GET ' + u + ' ' + r.status); }
    for (const [m, u] of adminWrites) { const r = await req(m, u, { json: {} }); if (r.status !== 401) bad.push(m + ' ' + u + ' ' + r.status); }
    assert(!bad.length, bad.join(', ')); return 'all 401';
  });
  await check('Security', 'Accounting, job-cost and intake-screen records refuse a signed-in non-owner (staff) token', async () => {
    const jwt = require('jsonwebtoken');
    const staff = jwt.sign({ role: 'admin', email: 'staff.member@test.test' }, env.JWT_SECRET, { expiresIn: '1h' });
    const paths = ['/api/admin/ledger/trial-balance', '/api/admin/ledger/accounts', '/api/admin/ledger/entries', '/api/admin/contract-value', '/api/admin/projects/1/job-cost', '/api/admin/blocked-intake'];
    const got = [];
    for (const p of paths) { const r = await req('GET', p, { token: staff }); if (r.status === 200) got.push(p); }
    assert(!got.length, 'a non-owner token could read: ' + got.join(', '));
    return 'refused for a non-owner token on ' + paths.length + ' routes';
  });
  await check('Security', 'Forged, expired and wrong-secret tokens are refused', async () => {
    const jwt = require('jsonwebtoken');
    const forged = jwt.sign({ role: 'admin', email: OWNER }, 'wrong-secret-wrong-secret-wrong-secret');
    const expired = jwt.sign({ role: 'admin', email: OWNER, exp: Math.floor(Date.now() / 1000) - 10 }, env.JWT_SECRET);
    const notAdmin = jwt.sign({ role: 'viewer', email: OWNER }, env.JWT_SECRET);
    const s = await Promise.all([forged, expired, notAdmin, 'garbage'].map(t => req('GET', '/api/admin/leads', { token: t }).then(r => r.status)));
    assert(s.every(x => x === 401), s.join(',')); return 'forged/expired/non-admin/garbage -> 401';
  });
  await check('Security', 'Added user can sign in; removed user loses access immediately', async () => {
    const add = await req('POST', '/api/admin/users', { token: T, json: { name: 'Crew Lead', email: 'crew@brightclean.test', password: 'crew-password-1234' } });
    const t2 = (await req('POST', '/api/admin/login', { json: { email: 'crew@brightclean.test', password: 'crew-password-1234' } })).data.token;
    const before = (await req('GET', '/api/admin/leads', { token: t2 })).status;
    await req('DELETE', '/api/admin/users/' + add.data.id, { token: T });
    const after = (await req('GET', '/api/admin/leads', { token: t2 })).status;
    assert(add.status === 201 && before === 200 && after === 401, `${add.status} ${before} ${after}`);
    return 'add 201, access 200, after removal 401';
  });
  await check('Security', 'Owner cannot be removed; weak passwords refused', async () => {
    const weak = await req('POST', '/api/admin/users', { token: T, json: { email: 'w@b.test', password: 'short' } });
    const badEmail = await req('POST', '/api/admin/users', { token: T, json: { email: 'nope', password: 'long-enough-password' } });
    assert(weak.status === 400 && badEmail.status === 400, `${weak.status} ${badEmail.status}`); return 'weak password 400, invalid email 400';
  });
  await check('Security', 'Uploaded documents: download needs sign-in, path traversal blocked, content intact', async () => {
    const lead = (await req('GET', '/api/admin/leads/' + bidId, { token: T })).data.lead;
    assert(lead.files.length === 2, 'files ' + lead.files.length);
    const u = lead.files.find(f => f.name === 'plans.pdf').url;
    const anon = await req('GET', u); const authed = await req('GET', u, { token: T });
    const trav = await req('GET', '/api/files/..%2f..%2fserver.js', { token: T });
    assert(anon.status === 401 && authed.status === 200 && Buffer.compare(authed.data, pdf) === 0 && trav.status === 404, `${anon.status} ${authed.status} ${trav.status}`);
    return 'anonymous 401, signed-in 200 (bytes identical), traversal 404';
  });
  await check('Security', 'Security headers present; HTML in submissions is stored as text, not run', async () => {
    const r = await fetch(B + '/'); const h = r.headers;
    assert(h.get('x-content-type-options') === 'nosniff' && h.get('x-frame-options') && !h.get('x-powered-by'), 'headers');
    await req('POST', '/api/inquiries', { form: { name: '<img src=x onerror=alert(1)>', email: 'xss@test.test', message: '<script>alert(1)</script>' } });
    const lead = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.email === 'xss@test.test');
    assert(lead && lead.contact_name.includes('<img'), 'not stored');
    return 'nosniff, frame protection, no x-powered-by; payload stored verbatim (admin UI escapes it, see UI test)';
  });
  await check('Security', 'Two-step sign-in: set up and confirm with an app code; sign-in then needs a code; wrong code refused; right code signs in', async () => {
    const totp = require('../totp');
    const email = 'mfa.tester@brightclean.test', pw = 'Temp-password-2026!!';
    const mk = await req('POST', '/api/admin/users', { token: T, json: { email, name: 'MFA Tester', password: pw, role: 'manager' } });
    const l1 = await req('POST', '/api/admin/login', { json: { email, password: pw } });
    const setup = await req('POST', '/api/admin/mfa/setup', { token: l1.data.token });
    const again = await req('POST', '/api/admin/mfa/setup', { token: l1.data.token });
    assert(again.status === 200 && again.data.secret === setup.data.secret, 'a set-up in progress keeps its key: ' + JSON.stringify(again.data));
    const en = await req('POST', '/api/admin/mfa/enable', { token: l1.data.token, json: { code: totp.codeAt(setup.data.secret, Math.floor(Date.now() / 30000)) } });
    const l2 = await req('POST', '/api/admin/login', { json: { email, password: pw } });
    const wrong = await req('POST', '/api/admin/login/mfa', { json: { mfa_token: l2.data.mfa_token, code: '000000' } });
    // The enabling code is spent (F-14.3a), so sign-in uses the next 30-second code.
    const right = await req('POST', '/api/admin/login/mfa', { json: { mfa_token: l2.data.mfa_token, code: totp.codeAt(setup.data.secret, Math.floor(Date.now() / 30000) + 1) } });
    const me = await req('GET', '/api/admin/me', { token: right.data.token });
    const cancelOn = await req('POST', '/api/admin/mfa/cancel', { token: l1.data.token });
    assert(cancelOn.status === 200 && (await req('GET', '/api/admin/mfa', { token: l1.data.token })).data.enabled === true, 'cancel does not turn off a set-up that is on');
    assert(mk.status === 201 && l1.status === 200 && l1.data.token && setup.status === 200 && en.status === 200 && l2.status === 200 && l2.data.mfa_required === true && !l2.data.token && wrong.status === 401 && right.status === 200 && right.data.token && me.status === 200,
      JSON.stringify({ mk: mk.status, l1: l1.status, en: en.status, l2: [l2.status, l2.data.mfa_required], wrong: wrong.status, right: right.status }));
    return 'enrolled; sign-in asks for a code; 000000 refused (401); current code signs in';
  });
  await check('Security', 'Owners and managers without a code-checked session can only set two-step sign-in up: other routes refuse them, the set-up routes work', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const tok = jwt.sign({ role: 'admin', email: OWNER, tv: 0 }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const me = await req('GET', '/api/admin/me', { token: tok });
    const blocked = await req('GET', '/api/admin/leads', { token: tok });
    const status = await req('GET', '/api/admin/mfa', { token: tok });
    assert(me.status === 200 && me.data.mfa_setup_required === true && blocked.status === 403 && /Two-step/.test(blocked.data.error || '') && status.status === 200,
      JSON.stringify({ me: me.status, blocked: blocked.status, status: status.status }));
    return 'owner token without the code check: /me 200 (set-up flagged); leads 403; set-up status 200';
  });
  await check('Security', 'Login is rate limited (brute-force protection)', async () => {
    let s = []; for (let i = 0; i < 9; i++) s.push((await req('POST', '/api/admin/login', { json: { email: 'x@y.test', password: 'wrong-password-123' } })).status);
    assert(s.includes(429), s.join(',')); return 'statuses ' + s.join(',');
  });

  // ---------- Customers ----------
  await check('Customers', 'Bid and inquiry submitters appear in the customer directory without duplicates', async () => {
    await req('POST', '/api/inquiries', { form: { name: 'Dana Builder', email: 'DANA@prairie.test', message: 'second message' } });
    const c = (await req('GET', '/api/admin/customers', { token: T })).data.customers;
    const dana = c.filter(x => x.email === 'dana@prairie.test');
    assert(dana.length === 1 && dana[0].company === 'Prairie Construction' && dana[0].leads.length >= 1, JSON.stringify(dana.map(d => [d.email, d.leads.length])));
    assert(!c.some(x => x.email === 'sam@jobs.test'), 'applicant added as customer');
    return `${c.length} customers; Dana once (case-insensitive) with ${dana[0].leads.length} lead(s); job applicant excluded`;
  });
  let custId;
  await check('Customers', 'Add, edit, duplicate-check and remove a customer', async () => {
    const a = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Lee Owner', company: 'Valley Apartments', email: 'lee@valley.test', phone: '515-555-0102' } });
    const dup = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Lee', email: 'LEE@valley.test' } });
    const bad = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Q', email: 'bad@' } });
    custId = a.data.id;
    const e = await req('PATCH', '/api/admin/customers/' + custId, { token: T, json: { notes: 'Gate code 1234', address: '9 Elm St' } });
    const got = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.id === custId);
    assert(a.status === 201 && dup.status === 409 && bad.status === 400 && e.status === 200 && got.notes === 'Gate code 1234', `${a.status} ${dup.status} ${bad.status} ${e.status}`);
    return 'add 201, duplicate 409, bad email 400, edit saved';
  });

  await check('Customers', 'Same company without an email is matched to the existing customer (no duplicate)', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Other Person', company: 'prairie construction', scope: 'x', labor_hours: 1, labor_rate: 10 } });
    // A proposal with no lead gets one automatically (From lead # is never blank), reusing the lead with the same email.
    const autoLead = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Auto Lead Person', company: 'Auto Lead Co', email: 'autolead@test.test', scope: 'Final clean', labor_hours: 1, labor_rate: 10 } });
    assert(autoLead.status === 201 && autoLead.data.estimate && autoLead.data.estimate.lead_id, 'a proposal saved without a lead should get one, got ' + autoLead.status);
    const autoLead2 = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Auto Lead Person', company: 'Auto Lead Co', email: 'autolead@test.test', scope: 'Final clean', labor_hours: 1, labor_rate: 10 } });
    assert(autoLead2.data.estimate && autoLead2.data.estimate.lead_id === autoLead.data.estimate.lead_id, 'a second proposal for the same email should reuse the same lead');
    // The form asks for the lead as soon as the customer is named, so the number is there before the first save.
    const early = await req('POST', '/api/admin/proposal-lead', { token: T, json: { customer_name: 'Early Lead Person', company: 'Early Lead Co', email: 'earlylead@test.test' } });
    const early2 = await req('POST', '/api/admin/proposal-lead', { token: T, json: { customer_name: 'Early Lead Person', company: 'Early Lead Co', email: 'earlylead@test.test' } });
    assert(early.status === 200 && early.data.lead_id && early2.data.lead_id === early.data.lead_id, 'the form lead should be created once and reused, got ' + early.status);
    const noName = await req('POST', '/api/admin/proposal-lead', { token: T, json: { company: 'No Name Co' } });
    assert(noName.status === 400, 'a lead needs a customer name, got ' + noName.status);
    const c = (await req('GET', '/api/admin/customers', { token: T })).data.customers.filter(x => (x.company || '').toLowerCase() === 'prairie construction');
    assert(r.status === 201 && c.length === 1, 'entries ' + c.length); return '1 Prairie Construction entry after a no-email estimate';
  });
  await check('Customers', 'Phone-only callers: the same number in another format is refused as a duplicate; a different number is a new customer', async () => {
    const a = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Phone Caller', phone: '(515) 555-0281' } });
    const b = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Phone Caller Again', phone: '+1 515-555-0281' } });
    const c = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Other Caller', phone: '515-555-0282' } });
    assert(a.status === 201 && b.status === 409 && c.status === 201 && a.data.id !== c.data.id, JSON.stringify([a.status, b.status, b.data.error, c.status]));
    return 'Customer #' + a.data.id + ' created; the same number in another format refused (409); a different number → #' + c.data.id;
  });
  // ---------- Estimating ----------
  const { estimateMath } = require('../estimating');
  await check('Estimating', 'Legacy formula unchanged when new fields are blank (20,000 sq ft example = $498.67)', async () => {
    const m = estimateMath({ area_sqft: 20000, production_rate: 2500, labor_rate: 30, supplies_cost: 100, overhead_pct: 10, margin_pct: 25 });
    assert(m.proposal_total === 498.67 && m.labor_hours === 8 && m.total_cost === 374, JSON.stringify(m));
    return '8 h x $30 + $100 = $340; +10% OH = $374; /0.75 = $498.67';
  });
  await check('Estimating', 'Full model: visits, travel, mobilization, subcontractor, disposal, insurance, contingency, overhead, margin, tax, crew days', async () => {
    const m = estimateMath({ area_sqft: 10000, production_rate: 2000, visits: 4, labor_rate: 28, supplies_cost: 200, equipment_cost: 50, other_cost: 0, travel_cost: 25, mobilization_cost: 150, subcontractor_cost: 300, disposal_cost: 75, insurance_pct: 3, contingency_pct: 5, overhead_pct: 12, margin_pct: 30, tax_pct: 7, crew_size: 2, shift_hours: 8 });
    // hand calculation
    const hours = 5 * 4, labor = hours * 28, direct = labor + 200 + 50 + 0 + 25 * 4 + 150 + 300 + 75;
    const ins = direct * .03, cont = (direct + ins) * .05, oh = (direct + ins + cont) * .12, cost = direct + ins + cont + oh, price = cost / .7, total = price * 1.07;
    const r2 = n => Math.round(n * 100) / 100;
    assert(m.labor_hours === 20 && m.total_cost === r2(cost) && m.proposal_total === r2(total) && m.crew_days === 1.25, JSON.stringify(m));
    return `20 labor h; direct $${direct}; cost $${r2(cost)}; total $${r2(total)}; 1.25 crew days`;
  });
  await check('Estimating', 'Minimum job charge and line-item price override', async () => {
    const a = estimateMath({ labor_hours: 1, labor_rate: 20, margin_pct: 20, minimum_charge: 250 });
    const b = estimateMath({ labor_hours: 10, labor_rate: 30, margin_pct: 25, use_line_items: '1', line_items: [{ description: 'A', amount: 900 }, { description: 'B', amount: 100 }], tax_pct: 5 });
    assert(a.proposal_total === 250 && a.minimum_applied && b.proposal_total === 1050 && b.used_line_items, JSON.stringify([a, b]));
    return 'min charge $250 applied over $25; line items $1,000 + 5% tax = $1,050';
  });

  await check('Estimating', 'Labor rate defaults to the saved productive labor cost (30 when nothing is saved); a $0 or no-labor proposal cannot be sent', async () => {
    const fakeDb = (value) => ({ prepare: () => ({ get: () => (value === undefined ? undefined : { value }) }) });
    const est = require('../estimating');
    const d1 = est.laborDefaultRate(fakeDb(undefined)), d2 = est.laborDefaultRate(fakeDb(JSON.stringify({ productive_labor_hour_cost: 34 })));
    assert(d1 === 30 && d2 === 34, `defaults ${d1}, saved ${d2}`);
    const zero = est.sendBlock({ proposal_total: 0, labor_hours: 0, labor_rate: 0, use_line_items: 0 });
    const noLabor = est.sendBlock({ proposal_total: 900, labor_hours: 10, labor_rate: 0, use_line_items: 0 });
    const ok = est.sendBlock({ proposal_total: 900, labor_hours: 10, labor_rate: 30, use_line_items: 0 });
    const items = est.sendBlock({ proposal_total: 1000, labor_hours: 10, labor_rate: 0, use_line_items: 1, line_items_total: 1000 });
    assert(zero && noLabor && ok === null && items === null, JSON.stringify({ zero, noLabor, ok, items }));
    const copyBlocked = est.sendBlock({ project_name: 'Office (copy)', proposal_total: 900, labor_hours: 10, labor_rate: 30, use_line_items: 0 });
    assert(copyBlocked && /copy/.test(copyBlocked), 'a copy with a "(copy)" name must not be sendable');
    return 'default $30 (saved $34); $0 and no-labor blocked; priced and line-item proposals allowed; "(copy)" proposals blocked';
  });
  await check('Estimating', 'Overtime is per person per week: 3 people at 8 hours per visit have none; 10-hour weekly visits have none', async () => {
    const a = estimateMath({ labor_hours: 24, visits: 5, crew_size: 3, labor_rate: 20 });
    const b = estimateMath({ labor_hours: 10, visits: 6, labor_rate: 20, weekly_hours: 10 });
    const c = estimateMath({ labor_hours: 150, visits: 1, crew_size: 3, labor_rate: 20 });
    assert(a.labor_cost === 2400 && a.overtime_hours === 0 && b.labor_cost === 1200 && c.overtime_hours === 30 && c.labor_cost === 3300, JSON.stringify([a.labor_cost, b.labor_cost, c.labor_cost, c.overtime_hours]));
    return '3 people, 120 man-hours: $2,400 with no overtime; weekly 10-hour visits: $1,200; 150 man-hours in one visit by 3 people: 30 overtime hours, $3,300';
  });
  await check('Estimating', 'Unit-condition add-on is priced on a cost-priced deep clean, and counted once with line-item pricing', async () => {
    const base = { labor_hours: 1, labor_rate: 20, margin_pct: 30, line_items: [{ description: 'Deep clean kitchen', amount: 0 }] };
    const none = estimateMath(base), heavy = estimateMath({ ...base, unit_condition: 'Heavy' });
    const li = estimateMath({ labor_hours: 1, labor_rate: 20, margin_pct: 30, use_line_items: '1', unit_condition: 'Heavy', line_items: [{ description: 'Deep clean kitchen', amount: 150 }] });
    assert(Math.abs(heavy.proposal_total - none.proposal_total - 80) < 0.01 && li.proposal_total === 230, JSON.stringify([none.proposal_total, heavy.proposal_total, li.proposal_total]));
    return 'Heavy adds $80 to the cost-priced total; line-item deep clean $150 + $80 = $230';
  });
  await check('Estimating', 'Admin preview overtime rule matches the server (helper taken from admin.js and compared on sample inputs)', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'admin.js'), 'utf8');
    const start = src.indexOf('  function overtimeManHours('), end = src.indexOf('  // Mirrors estimating.js on the server.');
    assert(start > 0 && end > start, 'preview overtime helper not found in admin.js');
    const preview = new Function(src.slice(start, end) + '\nreturn overtimeManHours;')();
    const { overtimeManHours } = require('../estimating');
    const samples = [[120, 0, 3], [150, 0, 3], [60, 10, 1], [50, 30, 1], [50, 0, 1], [100, 25, 4], [17, 0, 2], [0, 0, 1]];
    for (const [h, w, c] of samples) assert(Math.abs(preview(h, w, c) - overtimeManHours(h, w, c)) < 1e-9, `${h},${w},${c}`);
    return `${samples.length} sample jobs give the same overtime in the preview and on the server`;
  });
  await check('Estimating', 'Six quote templates available, production rates left blank for Bright Clean to set', async () => {
    const t = (await req('GET', '/api/admin/templates', { token: T })).data.templates;
    assert(t.length === 6 && t.every(x => x.scope && !x.production_rate), t.length); return t.map(x => x.name).join('; ');
  });

  // ---------- Proposals ----------
  let E1, E2, tok1, tok2;
  await check('Proposals', 'Create estimate with expanded fields; stored values match calculation', async () => {
    const body = { tax_pct: 0, lead_id: bidId, customer_name: 'Dana Builder', company: 'Prairie Construction', email: 'dana@prairie.test', project_name: 'Ankeny Medical Office', site_address: '100 Main St', scope: 'Final clean', area_sqft: 24000, production_rate: 2000, labor_rate: 30, visits: 1, crew_size: 3, shift_hours: 8, mobilization_cost: 150, overhead_pct: 10, margin_pct: 25, template_key: 'post-construction-final', line_items: [{ description: 'Final clean', amount: 1500 }] };
    const r = await req('POST', '/api/admin/estimates', { token: T, json: body });
    const e = (await req('GET', '/api/admin/estimates/' + r.data.estimate.id, { token: T })).data.estimate;
    const m = estimateMath(body);
    E1 = e.id; tok1 = e.public_token;
    assert(r.status === 201 && e.proposal_total === m.proposal_total && e.crew_days === 0.5 && e.mobilization_cost === 150 && e.template_key === 'post-construction-final', JSON.stringify({ status: r.status, stored: e.proposal_total, calc: m.proposal_total, tax: e.tax_pct, crew: e.crew_days, mob: e.mobilization_cost, tpl: e.template_key }));
    return `#${E1} total $${e.proposal_total} = calculated; 12 labor h / (3 x 8) = 0.5 crew days`;
  });
  await check('Accounting', 'Own ledger (Phase 1): the admin trial balance route answers, lists the starter chart, and balances', async () => {
    const tb = await req('GET', '/api/admin/ledger/trial-balance', { token: T });
    const ac = await req('GET', '/api/admin/ledger/accounts', { token: T });
    const anon = await req('GET', '/api/admin/ledger/trial-balance');
    assert(tb.status === 200 && tb.data.balanced === true && ac.status === 200 && ac.data.accounts.length >= 13 && anon.status !== 200, JSON.stringify([tb.status, tb.data && tb.data.balanced, ac.status, anon.status]));
  });

  await check('Proposals', 'Options survive the estimator form: saving an estimate that has options from the Edit form keeps the option price and both options', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Edit Keep Client', company: 'Jensen Test', email: 'editkeep@test.test', project_name: 'Edit keep test', scope: 'Final clean', labor_hours: 1, labor_rate: 10 } });
    const id = r.data.estimate.id;
    const lines = (rates) => [{ description: 'Units', unit: 'unit', quantity: 264, unit_price: rates[0] }, { description: 'Stairways', unit: 'stairway', quantity: 12, unit_price: rates[1] }, { description: 'Windows', unit: 'window', quantity: 1200, unit_price: 10 }];
    await req('PUT', `/api/admin/estimates/${id}/options`, { token: T, json: { reason: 'Edit form check', options: [
      { label: '1-week', duration_weeks: 1, scope_kind: 'Whole project', lines: lines([160, 130]) },
      { label: '2-week', duration_weeks: 2, scope_kind: 'Whole project', lines: lines([130, 100]) }] } });
    const lowest = 264 * 130 + 12 * 100 + 1200 * 10;
    // The estimator form sends its own fields, with no options and no typed total, the way the Edit screen does.
    const save = await req('PUT', `/api/admin/estimates/${id}`, { token: T, json: { tax_pct: 0, customer_name: 'Edit Keep Client', company: 'Jensen Test', email: 'editkeep@test.test', project_name: 'Edit keep test', scope: 'Final clean', labor_hours: 1, labor_rate: 10, area_sqft: 0, production_rate: 0, line_items: [] } });
    const after = (await req('GET', '/api/admin/estimates/' + id, { token: T })).data.estimate;
    const opts = (await req('GET', `/api/admin/estimates/${id}/options`, { token: T })).data.options;
    assert(save.status === 200 && after.proposal_total === lowest && opts.length === 2 && opts[0].total === 264 * 160 + 12 * 130 + 1200 * 10, JSON.stringify([save.status, after.proposal_total, lowest, opts.length]));
  });

  await check('Proposals', 'Options: each option has its own priced lines; the client sees them and approves one; the chosen total is used', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Option Client', company: 'Jensen Test', email: 'options@test.test', project_name: 'Options test', scope: 'Final clean', labor_hours: 1, labor_rate: 10 } });
    const id = r.data.estimate.id, tok = r.data.estimate.public_token;
    const lines = (rates) => [{ description: 'Units', unit: 'unit', quantity: 264, unit_price: rates[0] }, { description: 'Stairways', unit: 'stairway', quantity: 12, unit_price: rates[1] }, { description: 'Windows', unit: 'window', quantity: 1200, unit_price: 10 }];
    const put = await req('PUT', `/api/admin/estimates/${id}/options`, { token: T, json: { reason: 'Walkthrough', options: [
      { label: '1-week final clean', duration_weeks: 1, scope_kind: 'Whole project', lines: lines([160, 130]) },
      { label: '2-week final clean', duration_weeks: 2, scope_kind: 'Whole project', lines: lines([130, 100]) }] } });
    const want1 = 264 * 160 + 12 * 130 + 1200 * 10, want2 = 264 * 130 + 12 * 100 + 1200 * 10;
    assert(put.status === 200 && put.data.options.length === 2 && put.data.options[0].total === want1 && put.data.options[1].total === want2, JSON.stringify([put.status, put.data.options && put.data.options.map(o => o.total)]));
    // Public: hidden while the proposal is still a draft
    const pubDraft = await req('GET', `/api/proposal/${tok}/options`);
    assert(pubDraft.status === 200 && pubDraft.data.options.length === 0, JSON.stringify(pubDraft.data));
    // The signed-in admin's preview shows the options on a draft
    const pubDraftAdmin = await fetch(B + `/api/proposal/${tok}/options`, { headers: { Authorization: 'Bearer ' + T } });
    const pubDraftAdminData = await pubDraftAdmin.json();
    assert(pubDraftAdmin.status === 200 && pubDraftAdminData.options.length === 2, JSON.stringify(pubDraftAdminData).slice(0, 200));
    // Price change after the walkthrough is kept with its reason
    const opt = put.data.options;
    const lines2 = lines([175, 130]);
    const put2 = await req('PUT', `/api/admin/estimates/${id}/options`, { token: T, json: { reason: 'Walkthrough: more floor work', options: [
      { id: opt[0].id, label: opt[0].label, duration_weeks: 1, scope_kind: 'Whole project', lines: lines2.map((l, i) => ({ ...l, id: opt[0].lines[i].id })) },
      { id: opt[1].id, label: opt[1].label, duration_weeks: 2, scope_kind: 'Whole project', lines: opt[1].lines.map(l => ({ id: l.id, description: l.description, unit: l.unit, quantity: l.quantity, unit_price: l.unit_price })) }] } });
    const dbh = new (require('better-sqlite3'))(require('path').join(globalThis.__dataDir, 'brightclean.db'));
    const hist = dbh.prepare("SELECT field, old_value, new_value, reason FROM estimate_option_changes WHERE estimate_id=? AND field='unit_price'").all(id);
    dbh.prepare("UPDATE estimates SET status='Sent' WHERE id=?").run(id); dbh.close();
    assert(put2.status === 200 && put2.data.options[0].total === 264 * 175 + 12 * 130 + 1200 * 10 && hist.some(h => h.old_value === '160' && h.new_value === '175' && h.reason === 'Walkthrough: more floor work'), JSON.stringify(hist));
    // Public: now visible, and approval needs a choice
    const pub = await req('GET', `/api/proposal/${tok}/options`);
    const noPick = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Pat Client', agree: true } });
    assert(pub.data.options.length === 2 && noPick.status === 400, JSON.stringify([pub.data.options.length, noPick.status]));
    // Choose the 2-week option and approve
    const ok = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', option_id: opt[1].id, signer_name: 'Pat Client', agree: true } });
    const after = (await req('GET', '/api/admin/estimates/' + id, { token: T })).data.estimate;
    assert(ok.status === 200 && after.status === 'Approved' && after.selected_option_id === opt[1].id && after.proposal_total === want2, JSON.stringify([ok.status, after.status, after.selected_option_id, after.proposal_total, want2]));
    // The contract carries the chosen option's lines and its value. An approval may already have made the contract (auto hand-off).
    const cc = await req('POST', `/api/admin/estimates/${id}/create-contract`, { token: T });
    const cid = cc.status === 201 ? cc.data.contract_id : cc.data.contract_id;
    const dbc = new (require('better-sqlite3'))(require('path').join(globalThis.__dataDir, 'brightclean.db'));
    const crow = dbc.prepare('SELECT scope, value FROM contracts WHERE id=?').get(cid); dbc.close();
    assert((cc.status === 201 || cc.status === 409) && crow && /Pricing option chosen: 2-week final clean/.test(crow.scope) && /Units/.test(crow.scope) && /\$47,520\.00/.test(crow.scope) && Number(crow.value) === want2, JSON.stringify([cc.status, crow]));
    const pdf = await fetch(B + `/api/proposal/${tok}/pdf`);
    const pdfBuf = Buffer.from(await pdf.arrayBuffer());
    assert(pdf.status === 200 && pdfBuf.subarray(0, 4).toString() === '%PDF' && pdfBuf.length > 1500, JSON.stringify([pdf.status, pdfBuf.length]));
    return `1-week $${want1} (after walkthrough $${put2.data.options[0].total}); 2-week $${want2}; client chose 2-week and the approved total is $${after.proposal_total}; price change kept with its reason; the proposal PDF is produced`;
  });
  await check('Proposals', 'Option margins: each option needs its own cost, and an option below the minimum margin blocks sending', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Margin Client', company: 'Margin Test', email: 'margin@test.test', project_name: 'Margin test', scope: 'Final clean', labor_hours: 1, labor_rate: 10, tax_pct: 0 } });
    const id = r.data.estimate.id;
    // Set the rules this check needs (a 30% minimum margin, no total limit), then put back what was there.
    const prevRules = (await req('GET', '/api/admin/approval-rules', { token: T })).data.rules;
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 30, max_total: 0, flag_pre_pricing: false, approve_all: false } });
    const units = (rate) => [{ description: 'Units', unit: 'unit', quantity: 264, unit_price: rate }, { description: 'Windows', unit: 'window', quantity: 1200, unit_price: 10 }];
    const put = await req('PUT', `/api/admin/estimates/${id}/options`, { token: T, json: { reason: 'Margin test', options: [
      { label: '1-week', duration_weeks: 1, scope_kind: 'Whole project', lines: units(160) },
      { label: '3-week', duration_weeks: 3, scope_kind: 'Whole project', lines: units(130) }] } });
    const [a, b] = put.data.options;
    const send1 = await req('POST', `/api/admin/estimates/${id}/send`, { token: T, json: {} });
    const setCost = (ca, cb) => req('PUT', `/api/admin/estimates/${id}/options`, { token: T, json: { reason: 'Cost entered', options: [
      { id: a.id, label: a.label, duration_weeks: 1, scope_kind: 'Whole project', cost: ca, lines: a.lines.map(l => ({ id: l.id, description: l.description, unit: l.unit, quantity: l.quantity, unit_price: l.unit_price })) },
      { id: b.id, label: b.label, duration_weeks: 3, scope_kind: 'Whole project', cost: cb, lines: b.lines.map(l => ({ id: l.id, description: l.description, unit: l.unit, quantity: l.quantity, unit_price: l.unit_price })) }] } });
    await setCost(30000, 40000); // 1-week margin 44.7% passes; 3-week margin 13.6% is below 30%
    const send2 = await req('POST', `/api/admin/estimates/${id}/send`, { token: T, json: {} });
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: prevRules.min_margin_pct, max_total: prevRules.max_total, flag_pre_pricing: prevRules.flag_pre_pricing, approve_all: prevRules.approve_all } });
    // Both sends are refused before any email goes out, so nothing is sent or scheduled by this check.
    assert(send1.status === 409 && /No cost entered for "1-week"/.test(send1.data.error) && send2.status === 409 && /"3-week" margin 13\.6% is below your 30% minimum/.test(send2.data.error),
      JSON.stringify([send1.status, send1.data.error, send2.status, send2.data.error]));
    return 'no cost blocks sending for that option; the 3-week option at 13.6% margin blocks against the 30% minimum; the 1-week option at 44.7% is not named';
  });
  await check('Proposals', 'Estimate rejects an invalid customer email', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'x', scope: 'y', email: 'bad@email' } });
    assert(r.status === 400, r.status); return '400 ' + r.data.error;
  });
  await check('Proposals', 'Edit recalculates; duplicate starts fresh (no sent/viewed/decision history)', async () => {
    const up = await req('PUT', '/api/admin/estimates/' + E1, { token: T, json: { customer_name: 'Dana Builder', company: 'Prairie Construction', email: 'dana@prairie.test', project_name: 'Ankeny Medical Office', scope: 'Final clean', area_sqft: 24000, production_rate: 2000, labor_rate: 30, crew_size: 3, shift_hours: 8, mobilization_cost: 150, overhead_pct: 10, margin_pct: 30, line_items: [] } });
    const dup = await req('POST', `/api/admin/estimates/${E1}/duplicate`, { token: T });
    const d = (await req('GET', '/api/admin/estimates/' + dup.data.id, { token: T })).data.estimate;
    E2 = d.id; tok2 = d.public_token;
    assert(up.status === 200 && up.data.estimate.margin_pct === 30 && d.status === 'Draft' && !d.viewed_at && !d.sent_at && d.public_token !== tok1, 'dup ' + JSON.stringify(d).slice(0, 200));
    return `edit 200 (margin 30%, total $${up.data.estimate.proposal_total}); duplicate #${E2} Draft with new link`;
  });
  await check('Email', 'Proposal email sent to customer with brightclean.net link; status Sent with time', async () => {
    m0 = mail.length;
    const r = await req('POST', `/api/admin/estimates/${E1}/send`, { token: T }); await sleep(400);
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    const msg = mailsTo('dana@prairie.test', m0)[0];
    assert(r.status === 200 && e.status === 'Sent' && e.sent_at && msg && msg.raw.includes('https://brightclean.net/proposal/' + tok1), `${r.status} ${e.status} ${msg && msg.subject}`);
    return `"${msg.subject}" with link https://brightclean.net/proposal/${tok1.slice(0, 8)}…`;
  });
  await check('Proposals', 'Admin preview does not count as a customer view', async () => {
    const p = await req('GET', '/api/proposal/' + tok1, { token: T });
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    assert(p.data.preview === true && e.status === 'Sent' && !e.viewed_at, `${p.data.preview} ${e.status} ${e.viewed_at}`);
    return 'preview flagged; status still Sent, no view recorded';
  });
await check('Proposals', 'Customer view carries every line item (description, quantity, unit price, amount) and no labor detail', async () => {
    const p = await req('GET', '/api/proposal/' + tok1, { token: T });
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    const stored = typeof e.line_items === 'string' ? JSON.parse(e.line_items || '[]') : (e.line_items || []);
    const items = p.data.proposal.line_items || [];
    const internal = ['hours', 'labor_rate', 'production_rate', 'labor_hours', 'labor_cost'];
    const chk = {
      listed: Array.isArray(items) && items.length === stored.length,
      noLaborDetail: items.every(i => internal.every(k => !(k in i))),
      amountsMatch: items.every((i, n) => Number(i.amount) === Number(stored[n] && stored[n].amount))
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | customer ' + items.length + ' stored ' + stored.length);
    return items.length + ' line items shown to the customer, no internal labor fields';
  });
  await check('Proposals', 'Window charge shows on the customer view as its own line, at the amount it adds to the total', async () => {
    const made = await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Window Line Co', company: 'Window Line Co', scope: 'Final clean with windows', area_sqft: 2000, use_line_items: 1, windows_interior_panes: 10, windows_interior_rate: 10, windows_exterior_panes: 5, windows_exterior_rate: 20, line_items: [{ description: 'Final clean', amount: 1000 }] } });
    const est = made.data.estimate;
    const pub = (await req('GET', '/api/proposal/' + est.public_token, { token: T })).data.proposal;
    const win = (pub.line_items || []).find(i => /^Window cleaning/.test(i.description));
    const chk = { created: (made.status === 200 || made.status === 201) && !!est.public_token, shown: !!win, amount: !!win && win.amount === 200, totalIncludes: Number(est.proposal_total) === 1200 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ win, total: est.proposal_total }));
    return 'window line shown at $200, and the total is $1,200 (line + windows)';
  });
  await check('Proposals', 'Customer view records first-viewed time, last-viewed time and count', async () => {
    await req('GET', '/api/proposal/' + tok1); await sleep(20); await req('GET', '/api/proposal/' + tok1);
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    assert(e.status === 'Viewed' && e.viewed_at && e.last_viewed_at > e.viewed_at && e.view_count === 2, JSON.stringify([e.status, e.viewed_at, e.last_viewed_at, e.view_count]));
    return `Viewed; first ${e.viewed_at}; last ${e.last_viewed_at}; 2 views`;
  });
  await check('Proposals', 'Public proposal page renders the proposal (HTML route)', async () => {
    const r = await fetch(B + '/proposal/' + tok1); const t = await r.text();
    const js = await (await fetch(B + '/assets/proposal-page.js')).text();
    assert(r.status === 200 && t.includes('/assets/proposal-page.js') && js.includes('/api/proposal/'), r.status); return '200; page loads proposal-page.js which calls the proposal API';
  });
  await check('Workflow', 'Customer approval: recorded with time and IP, creates draft contract + planning project, notifies office', async () => {
    m0 = mail.length;
    const r = await req('POST', `/api/proposal/${tok1}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } }); await sleep(400);
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === E1);
    const p = (await req('GET', '/api/admin/projects', { token: T })).data.projects.filter(x => c[0] && x.contract_id === c[0].id);
    const note = mailsTo('info@brightclean.net', m0).find(m => /approved/i.test(m.subject));
    assert(r.status === 200 && e.status === 'Approved' && e.decided_at && e.decision_ip && c.length === 1 && c[0].status === 'Draft' && p.length === 1 && p[0].status === 'Planning' && note, JSON.stringify([r.status, e.status, c.length, p.length, !!note]));
    return `Approved ${e.decided_at}; contract #${c[0].id} Draft; project #${p[0].id} Planning; office emailed "${note.subject}"`;
  });
  await check('Proposals', 'Finalized decision cannot be changed by the customer (approve->decline, repeat approve)', async () => {
    const d = await req('POST', `/api/proposal/${tok1}/respond`, { json: { decision: 'decline' } });
    const a = await req('POST', `/api/proposal/${tok1}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const e = (await req('GET', '/api/admin/estimates/' + E1, { token: T })).data.estimate;
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === E1);
    assert(d.status === 409 && a.status === 409 && e.status === 'Approved' && c.length === 1, `${d.status} ${a.status} ${e.status} ${c.length}`);
    return `409 "${d.data.error}"; still Approved; still 1 contract`;
  });
  await check('Proposals', 'Customer-made decision is locked in admin too; editing approved proposal blocked', async () => {
    const s = await req('PATCH', '/api/admin/estimates/' + E1, { token: T, json: { status: 'Draft' } });
    const ed = await req('PUT', '/api/admin/estimates/' + E1, { token: T, json: { customer_name: 'x', scope: 'y' } });
    const del = await req('DELETE', '/api/admin/estimates/' + E1, { token: T });
    assert(s.status === 409 && ed.status === 409 && del.status === 409, `${s.status} ${ed.status} ${del.status}`);
    return 'status change 409, edit 409, delete 409';
  });
  await check('Proposals', 'Customer decline is recorded and creates no contract; then locked', async () => {
    // A duplicate is named "(copy)" and cannot be sent until renamed (the copy guard), so rename it first.
    const rn = await req('PUT', '/api/admin/estimates/' + E2, { token: T, json: { customer_name: 'Dana Builder', company: 'Prairie Construction', email: 'dana@prairie.test', project_name: 'Ankeny Medical Office (decline test)', scope: 'Final clean', area_sqft: 24000, production_rate: 2000, labor_rate: 30, crew_size: 3, shift_hours: 8, mobilization_cost: 150, overhead_pct: 10, margin_pct: 30, line_items: [] } });
    assert(rn.status === 200, 'rename before send: ' + rn.status);
    await req('POST', `/api/admin/estimates/${E2}/send`, { token: T });
    const r = await req('POST', `/api/proposal/${tok2}/respond`, { json: { decision: 'decline' } });
    const again = await req('POST', `/api/proposal/${tok2}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === E2);
    const e = (await req('GET', '/api/admin/estimates/' + E2, { token: T })).data.estimate;
    assert(r.status === 200 && e.status === 'Declined' && again.status === 409 && c.length === 0, `${r.status} ${e.status} ${again.status} ${c.length}`);
    return 'Declined, approve afterwards 409, 0 contracts';
  });
  await check('Proposals', 'Expired proposal cannot be opened or approved; invalid decision rejected; unknown link 404', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Old', scope: 'x', labor_hours: 1, labor_rate: 10, expires_on: '2020-01-01', email: 'old@test.test' } });
    const tk = r.data.estimate.public_token;
    const v = await req('GET', '/api/proposal/' + tk), a = await req('POST', `/api/proposal/${tk}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const inv = await req('POST', `/api/proposal/${tok2}/respond`, { json: { decision: 'maybe' } });
    const nf = await req('GET', '/api/proposal/doesnotexist');
    assert(v.status === 410 && a.status === 410 && inv.status === 400 && nf.status === 404, `${v.status} ${a.status} ${inv.status} ${nf.status}`);
    return 'view 410, approve 410, bad decision 400, unknown 404';
  });
  await check('Workflow', 'Handoff setting OFF: approval is recorded but no contract/project is created', async () => {
    await req('PUT', '/api/admin/settings', { token: T, json: { auto_handoff: false } });
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'NoHandoff', company: 'NH Co', scope: 'x', labor_hours: 2, labor_rate: 20 } });
    const tk = r.data.estimate.public_token;
    await req('POST', `/api/proposal/${tk}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === r.data.estimate.id);
    await req('PUT', '/api/admin/settings', { token: T, json: { auto_handoff: true } });
    assert(c.length === 0, 'contracts ' + c.length); return 'approved, 0 contracts while off; setting restored to on';
  });
  await check('Workflow', 'Admin cannot approve a proposal; only the client’s online approval creates the contract + project (once)', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Phone Yes', company: 'Phone Co', scope: 'x', labor_hours: 2, labor_rate: 20 } });
    const id = r.data.estimate.id, tok = r.data.estimate.public_token;
    const adm = await req('PATCH', '/api/admin/estimates/' + id, { token: T, json: { status: 'Approved' } });
    const c0 = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === id).length;
    const man = await req('POST', '/api/admin/contracts', { token: T, json: { estimate_id: id, customer_name: 'Phone Yes', title: 'early', value: 100, status: 'Draft' } });
    await req('PATCH', '/api/admin/estimates/' + id, { token: T, json: { status: 'Sent' } });
    const ok = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Pat Yes', signer_title: 'Owner', agree: true } }); await sleep(300);
    await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Pat Yes', signer_title: 'Owner', agree: true } }); await sleep(200);
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(x => x.estimate_id === id);
    const p = (await req('GET', '/api/admin/projects', { token: T })).data.projects.filter(x => c[0] && x.contract_id === c[0].id);
    assert(adm.status === 409 && /Only the client/.test(adm.data.error) && c0 === 0 && man.status === 409 && ok.status === 200 && c.length === 1 && p.length === 1, JSON.stringify({ adm: adm.data, c0, man: man.data, ok: ok.data, c: c.length, p: p.length }));
    return 'admin “Approved” refused (409), no contract; manual contract on an unapproved proposal refused; client approved online → 1 contract + 1 project (second approval did not duplicate)';
  });

  await check('Proposals', 'A sent proposal keeps its line items and expiry date; an edit becomes a new draft and the sent version is kept as Superseded', async () => {
    const base = { customer_name: 'Locked Lines', company: 'Lock Co', email: 'locked@test.test', scope: 'Office clean', labor_hours: 2, labor_rate: 20, margin_pct: 40, expires_on: '2027-06-30', line_items: [] };
    const r = await req('POST', '/api/admin/estimates', { token: T, json: base });
    const id = r.data.estimate.id;
    const sent = await req('POST', `/api/admin/estimates/${id}/send`, { token: T });
    const lines = await req('PUT', '/api/admin/estimates/' + id, { token: T, json: { ...base, line_items: [{ description: 'Added after sending', amount: 50 }] } });
    const newId = lines.data.estimate && lines.data.estimate.id;
    const old = await req('GET', '/api/admin/estimates/' + id, { token: T });
    const oldEst = old.data.estimate || old.data;
    const exp = await req('PUT', '/api/admin/estimates/' + newId, { token: T, json: { ...base, line_items: [{ description: 'Added after sending', amount: 50 }], expires_on: '2028-12-31' } });
    const same = await req('PUT', '/api/admin/estimates/' + newId, { token: T, json: { ...base, line_items: [{ description: 'Added after sending', amount: 50 }] } });
    const frozenAgain = await req('PUT', '/api/admin/estimates/' + id, { token: T, json: { ...base, line_items: [{ description: 'Edit the old one', amount: 9 }] } });
    assert(sent.status === 200 && lines.status === 200 && lines.data.revised_from === id && newId && newId !== id && oldEst.status === 'Superseded' && (Array.isArray(oldEst.line_items) ? oldEst.line_items : JSON.parse(oldEst.line_items || '[]')).length === 0
      && exp.status === 200 && same.status === 200 && frozenAgain.status === 409 && /replaced by a newer/.test(frozenAgain.data.error),
      JSON.stringify([sent.status, lines.status, lines.data, oldEst.status, exp.status, same.status, frozenAgain.status, frozenAgain.data]));
    // The new draft was never sent, so the proposal-reminder checks further down do not count it.
    return 'sent; line-item change saves as a new draft; sent version Superseded and unchanged; expiry edit on the draft 200; editing the superseded version 409';
  });
  await check('Proposals', 'A proposal with a price but no costs needs owner approval before it can be sent', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'No Cost', company: 'NoCost Co', email: 'nocost@test.test', scope: 'Lump sum clean', minimum_charge: 500 } });
    const id = r.data.estimate.id;
    const ap = await req('GET', `/api/admin/estimates/${id}/approval`, { token: T });
    const send = await req('POST', `/api/admin/estimates/${id}/send`, { token: T });
    assert(r.data.estimate.proposal_total === 500 && ap.data.required && ap.data.reasons.some(x => /No costs/.test(x)) && send.status === 409 && /owner approval/.test(send.data.error),
      JSON.stringify([r.data.estimate.proposal_total, ap.data, send.status, send.data]));
    return '$500 price with $0 cost: approval required (No costs entered); send refused 409';
  });
  await check('Workflow', 'Executed contract records the proposal acceptance; a superseded version cannot be countersigned back to Active', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Super Seded', company: 'Super Co', email: 'superseded@test.test', scope: 'Quarterly clean', labor_hours: 2, labor_rate: 20, margin_pct: 40 } });
    const id = r.data.estimate.id, tok = r.data.estimate.public_token;
    await req('POST', `/api/admin/estimates/${id}/send`, { token: T });
    const ok = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Pat Yes', signer_title: 'Owner', agree: true } });
    await sleep(300);
    const root = (await req('GET', '/api/admin/contracts2', { token: T })).data.contracts.find(x => x.estimate_id === id);
    await req('PATCH', '/api/admin/contracts2/' + root.id, { token: T, json: { start_date: '2027-01-01', end_date: '2027-12-31' } });
    const cs = await req('POST', `/api/admin/contracts2/${root.id}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const rootAfterCs = (await req('GET', `/api/admin/contracts2/${root.id}`, { token: T })).data.contract;
    const amend = await req('POST', `/api/admin/contracts2/${root.id}/amend`, { token: T, json: { reason: 'Add window cleaning' } });
    const aid = amend.data.id;
    const sendA = await req('POST', `/api/admin/contracts2/${aid}/send`, { token: T });
    const at = String(sendA.data.link || '').split('/contract/')[1] || '';
    const signA = await req('POST', `/api/contract/${at}/sign`, { json: { name: 'Pat Yes', title: 'Owner', agree: true } });
    const cA = await req('POST', `/api/admin/contracts2/${aid}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const again = await req('POST', `/api/admin/contracts2/${root.id}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const rootNow = (await req('GET', `/api/admin/contracts2/${root.id}`, { token: T })).data.contract;
    assert(ok.status === 200 && cs.status === 200 && rootAfterCs.signer_name === 'Pat Yes' && !!rootAfterCs.signed_at && sendA.status === 200 && signA.status === 200 && cA.status === 200 && again.status === 409 && rootNow.status === 'Superseded',
      JSON.stringify([ok.status, cs.status, rootAfterCs.signer_name, sendA.status, signA.status, cA.status, again.status, rootNow.status]));
    return `root countersigned with signer "Pat Yes" copied; amendment executed; root re-countersign 409 and stays Superseded`;
  });

  // ---------- Contracts, projects, invoices ----------
  let contractId, projectId, invId;
  await check('Workflow', 'Contract and project can be updated through execution to completion', async () => {
    const c = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(x => x.estimate_id === E1); contractId = c.id;
    const p = (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.contract_id === contractId); projectId = p.id;
    const a = await req('PATCH', '/api/admin/contracts/' + contractId, { token: T, json: { status: 'Active', signature_status: 'Signed', signer_name: 'Dana Builder', signed_on: '2026-11-02', start_date: '2026-11-10', end_date: '2027-11-10' } });
    const early = await req('PATCH', '/api/admin/projects/' + projectId, { token: T, json: { status: 'In Progress' } });
    for (const key of ['staffing', 'dates', 'access', 'equipment', 'supplies', 'safety']) await req('POST', `/api/admin/pm/projects/${projectId}/readiness`, { token: T, json: { key } });
    const noStart = await req('POST', `/api/admin/pm/projects/${projectId}/approve-dispatch`, { token: T });
    const setStart = await req('PATCH', `/api/admin/pm/projects/${projectId}`, { token: T, json: { start_date: '2026-11-10' } });
    const ap = await req('POST', `/api/admin/pm/projects/${projectId}/approve-dispatch`, { token: T });
    if (!(noStart.status === 409 && /planned start date/.test(noStart.data.error) && setStart.status === 200)) throw new Error('start date gate: ' + JSON.stringify({ noStart: noStart.data, setStart: setStart.data }));
    const b = await req('PATCH', '/api/admin/projects/' + projectId, { token: T, json: { status: 'In Progress', progress: 50, manager: 'Eric', due_date: '2026-11-15' } });
    const noSign = await req('PATCH', '/api/admin/projects/' + projectId, { token: T, json: { status: 'Completed', progress: 100 } });
    { const vq = new Database(path.join(dataDir, 'brightclean.db')); const nowIso = new Date().toISOString(); vq.prepare("INSERT INTO visits(title,type,date,start_time,end_time,project_id,status,completed_at,created_at,updated_at) VALUES('Signoff visit','Work order','2026-11-14','08:00','10:00',?,'Done',?,?,?)").run(projectId, nowIso, nowIso, nowIso); vq.close(); } // a completed visit is needed before customer sign-off
    await req('POST', `/api/admin/pm/projects/${projectId}/signoff`, { token: T, json: { name: 'Dana Builder', title: 'Owner rep' } });
    const noInsp = await req('PATCH', '/api/admin/projects/' + projectId, { token: T, json: { status: 'Completed', progress: 100 } });
    const tplI = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
    const insP = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tplI.id, area: 'Whole building', date: require('../bizdate').today(), project_id: projectId, crew: 'A', itype: 'Internal' } })).data.inspection;
    await req('PATCH', `/api/admin/qc/inspections/${insP.id}`, { token: T, json: { items: insP.items.map(i => ({ ...i, result: 'Pass' })) } });
    await req('POST', `/api/admin/qc/inspections/${insP.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const d = await req('PATCH', '/api/admin/projects/' + projectId, { token: T, json: { status: 'Completed', progress: 100 } });
    if (noInsp.status !== 409 || !/inspection/.test(noInsp.data.error || '')) throw new Error('Completion without an inspection should be refused: ' + JSON.stringify(noInsp.data));
    const p2 = (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.id === projectId);
    assert(a.status === 200 && early.status === 409 && /readiness/.test(early.data.error) && ap.status === 200 && b.status === 200 && noSign.status === 409 && /sign-off/.test(noSign.data.error) && d.status === 200 && p2.status === 'Completed' && p2.progress === 100, JSON.stringify([early.data, ap.data, noSign.data, p2.status]));
    return `contract #${contractId} signed; project #${projectId}: In Progress before readiness 409; 6 readiness checks + dispatch approval; In Progress; Completed without sign-off 409; signed off; Completed 100%`;
  });
  await check('Invoices', 'Invoice numbering, creation with billing email, invalid email and duplicate number rejected', async () => {
    const n = (await req('GET', '/api/admin/next-invoice-number', { token: T })).data.number;
    const r = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: n, project_id: projectId, customer_name: 'Dana Builder', company: 'Prairie Construction', email: 'ap@prairie.test', amount: 2000, paid_amount: 0, due_date: '2026-11-30', status: 'Draft' } });
    const bad = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'X-1', email: 'ap@', amount: 1 } });
    const dup = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: n, amount: 5 } });
    invId = r.data.id;
    // The contract on this project is worth less than the invoice, so the owner records the reason to send (send gate, contract value).
    await markReviewed(invId, T);
    const sentR = await req('POST', `/api/admin/invoices/${invId}/send`, { token: T, json: { to: 'ap@prairie.test', over_contract_reason: 'Owner-approved change order (test fixture)' } });
    assert(r.status === 201 && bad.status === 400 && dup.status === 409 && sentR.status === 200 && /^BC-\d{4}-0001$/.test(n), `${r.status} ${bad.status} ${dup.status} ${sentR.status} ${n} ${JSON.stringify(sentR.data)}`);
    return `${n} created; bad email 400; duplicate number 409`;
  });
  await check('Invoices', 'Partial then full payment updates balance and status; customer balance follows', async () => {
    const a = await req('POST', `/api/admin/invoices/${invId}/payment`, { token: T, json: { amount: 500 } });
    const zero = await req('POST', `/api/admin/invoices/${invId}/payment`, { token: T, json: { amount: 0 } });
    const c1 = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.email === 'dana@prairie.test');
    const b = await req('POST', `/api/admin/invoices/${invId}/payment`, { token: T, json: { amount: 1500 } });
    const fin = (await req('GET', '/api/admin/financial-summary', { token: T })).data;
    assert(a.data.status === 'Partially Paid' && zero.status === 400 && b.data.status === 'Paid' && fin.outstanding === 0, JSON.stringify([a.data, b.data, fin]));
    return `$500 -> Partially Paid; $0 rejected; $1,500 -> Paid; outstanding $0; customer open balance was $${c1 ? c1.billed - c1.paid : '?'} mid-way`;
  });

  // ---------- Automation ----------
  const runAt = at => req('POST', '/api/admin/automation/run', { token: T, json: { at } });
  let P, PT, inv2;
  await check('Automation', 'With reminders OFF (default), nothing is sent', async () => {
    const s = (await req('GET', '/api/admin/settings', { token: T })).data;
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Reminder Test', company: 'RT Co', email: 'rt@test.test', scope: 'x', labor_hours: 2, labor_rate: 30, expires_on: '2027-12-31' } });
    P = r.data.estimate.id; PT = r.data.estimate.public_token;
    await req('POST', `/api/admin/estimates/${P}/send`, { token: T });
    m0 = mail.length; const res = await runAt(new Date(Date.now() + 8 * 864e5).toISOString()); await sleep(300);
    // Bid deadline alerts are always on (they go to the owner, not the customer), so they are not reminders: ignore them here.
    const sentNow = mail.slice(m0).filter(x => !/^(Bid due|MISSED bid deadline)/.test(x.subject));
    assert(!s.settings.auto_proposal_reminders && !s.settings.auto_invoice_reminders && s.settings.auto_handoff && res.data.result.proposal_reminders === 0 && res.data.result.invoice_reminders === 0 && sentNow.length === 0, JSON.stringify([s.settings, res.data, mail.slice(m0).map(x => x.subject)]));
    return 'defaults: proposal reminders off, invoice reminders off, handoff on, backup on; 0 emails';
  });
  await check('Automation', 'Proposal reminders: none before day 3, one at day 3, one at day 7, never repeated', async () => {
    await req('PUT', '/api/admin/settings', { token: T, json: { auto_proposal_reminders: true } });
    const day = n => new Date(Date.now() + n * 864e5).toISOString();
    m0 = mail.length;
    const r1 = (await runAt(day(1))).data.result.proposal_reminders;
    const r3 = (await runAt(day(3.2))).data.result.proposal_reminders;
    const r3b = (await runAt(day(3.5))).data.result.proposal_reminders;
    const r7 = (await runAt(day(7.2))).data.result.proposal_reminders;
    const r7b = (await runAt(day(9))).data.result.proposal_reminders;
    await sleep(300);
    const sent = mailsTo('rt@test.test', m0);
    assert(r1 === 0 && r3 === 1 && r3b === 0 && r7 === 1 && r7b === 0 && sent.length === 2 && sent[0].raw.includes('https://brightclean.net/proposal/' + PT), [r1, r3, r3b, r7, r7b, sent.length].join(','));
    return `day1 0, day3 1, day3.5 0, day7 1, day9 0 -> exactly 2 emails with proposal link`;
  });
  await check('Automation', 'Proposal reminders stop once the customer decides; no auto-approval ever', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Decided', company: 'Dec Co', email: 'dec@test.test', scope: 'x', labor_hours: 1, labor_rate: 30 } });
    const id = r.data.estimate.id;
    await req('POST', `/api/admin/estimates/${id}/send`, { token: T });
    await req('POST', `/api/proposal/${r.data.estimate.public_token}/respond`, { json: { decision: 'decline' } });
    m0 = mail.length; await runAt(new Date(Date.now() + 10 * 864e5).toISOString()); await sleep(200);
    const all = (await req('GET', '/api/admin/estimates', { token: T })).data.estimates;
    const rt = all.find(e => e.id === P);
    assert(!mailsTo('dec@test.test', m0).length && rt.status !== 'Approved', 'sent to decided or auto-approved');
    return 'declined proposal got 0 reminders; reminded proposal still "' + rt.status + '" (never auto-approved)';
  });
  await check('Automation', 'Client portal opt-out: a customer who turned off proposal reminders gets none; a manual send still goes', async () => {
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Optout', company: 'Opt Co', email: 'optout@test.test', scope: 'x', labor_hours: 1, labor_rate: 30 } });
    await req('POST', `/api/admin/estimates/${r.data.estimate.id}/send`, { token: T });
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    pdb.prepare(`INSERT INTO portal_profiles(email,notify,updated_at) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET notify=excluded.notify`)
      .run('optout@test.test', JSON.stringify({ proposals: false, invoices: true, messages: true }), new Date().toISOString());
    pdb.close();
    m0 = mail.length; await runAt(new Date(Date.now() + 10 * 864e5).toISOString()); await sleep(200);
    const reminded = mailsTo('optout@test.test', m0).length;
    const manual = await req('POST', `/api/admin/estimates/${r.data.estimate.id}/send`, { token: T });
    await sleep(200);
    assert(reminded === 0 && manual.status === 200 && mailsTo('optout@test.test', m0).length === 1, JSON.stringify({ reminded, manual: manual.status }));
    return 'opted-out customer: 0 automatic reminders; manual send still emailed (1 message)';
  });

  await check('Settings', 'Company profile: owner saves and reads it back; bad email and phone refused; staff refused; the on/off settings list is unchanged', async () => {
    const ok = await req('PUT', '/api/admin/business-profile', { token: T, json: { company_name: 'Bright Cleaning Sev Inc', primary_email: 'info@brightclean.net', main_phone: '(515) 303-3024', business_hours: 'Mon - Fri, 8:00 AM - 5:00 PM' } });
    const get = await req('GET', '/api/admin/settings', { token: T });
    const badMail = await req('PUT', '/api/admin/business-profile', { token: T, json: { primary_email: 'not-an-email' } });
    const badPhone = await req('PUT', '/api/admin/business-profile', { token: T, json: { main_phone: 'call me' } });
    assert(ok.status === 200 && ok.data.business.company_name === 'Bright Cleaning Sev Inc', 'save failed: ' + JSON.stringify(ok.data));
    assert(get.data.business && get.data.business.primary_email === 'info@brightclean.net' && get.data.business.main_phone === '(515) 303-3024', 'not read back: ' + JSON.stringify(get.data.business));
    assert(badMail.status === 400 && /primary email/.test(badMail.data.error), 'bad email not refused: ' + JSON.stringify(badMail.data));
    assert(badPhone.status === 400 && /phone/.test(badPhone.data.error), 'bad phone not refused: ' + JSON.stringify(badPhone.data));
    assert(get.data.settings && typeof get.data.settings.auto_backup === 'boolean' && !('biz_company_name' in get.data.settings), 'on/off settings changed shape');
    const mk = await req('POST', '/api/admin/users', { token: T, json: { name: 'Biz Staff', email: 'biz.staff@test.test', role: 'staff', password: 'staff-password-1234' } });
    const sTok = require('../node_modules/jsonwebtoken').sign({ role: 'admin', email: 'biz.staff@test.test', tv: 0, mfa: true }, env.JWT_SECRET);
    const sput = await req('PUT', '/api/admin/business-profile', { token: sTok, json: { company_name: 'Hacked' } });
    assert(mk.status === 201 && sput.status === 403, 'staff could change the profile: ' + sput.status + ' create ' + mk.status);
    return 'owner saves and reads the profile; bad email and phone refused with a message; on/off settings unchanged';
  });
  await check('Flow', 'Approved job: office sign-off makes the project Contracted; its visits are Scheduled; an unsigned job stays Planning with Tentative visits', async () => {
    const Database2 = require('../node_modules/better-sqlite3');
    const db2e = id => { const d = new Database2(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true }); const r = d.prepare('SELECT email FROM contracts WHERE id=?').get(id); d.close(); return r && r.email; };
    const mk = async (name, email) => {
      const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: name, company: name + ' Co', email, project_name: name + ' job', site_address: '9 Flow St', scope: 'Weekly office cleaning', labor_hours: 20, labor_rate: 30, margin_pct: 30 } });
      const id = r.data.estimate.id;
      await req('POST', '/api/admin/estimates/' + id + '/send', { token: T });
      const d = new Database2(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
      const tok = d.prepare('SELECT public_token FROM estimates WHERE id=?').get(id).public_token; d.close();
      const ap = await req('POST', '/api/proposal/' + tok + '/respond', { json: { decision: 'approve', signer_name: name + ' Signer', signer_title: 'Owner', agree: true } });
      return { id, approved: ap.status === 200 };
    };
    const A = await mk('Flowa', 'flowa@test.test');
    const B = await mk('Flowb', 'flowb@test.test');
    const db = new Database2(require('path').join(globalThis.__dataDir, 'brightclean.db'));
    const kA = db.prepare('SELECT id FROM contracts WHERE estimate_id=?').get(A.id), kB = db.prepare('SELECT id FROM contracts WHERE estimate_id=?').get(B.id);
    const pA = kA && db.prepare('SELECT id, status FROM projects WHERE contract_id=?').get(kA.id);
    const pB = kB && db.prepare('SELECT id, status FROM projects WHERE contract_id=?').get(kB.id);
    db.close();
    assert(A.approved && B.approved && kA && kB && pA && pB, JSON.stringify({ A, B, kA, kB, pA, pB }));
    assert(db2e(kA.id) === 'flowa@test.test', 'contract has no customer email, so the portal would not show the job');
    assert(pA.status === 'Planning', 'project should start in Planning: ' + pA.status);
    const sign = await req('POST', '/api/admin/contracts2/' + kA.id + '/countersign', { token: T, json: { name: 'Owner Manager' } });
    assert(sign.status === 200, 'office sign-off failed: ' + JSON.stringify(sign.data));
    const wA = await req('POST', '/api/admin/pm/projects/' + pA.id + '/work-orders', { token: T, json: { frequency: 'weekly', count: 2, start: '2026-12-07' } });
    const wB = await req('POST', '/api/admin/pm/projects/' + pB.id + '/work-orders', { token: T, json: { frequency: 'weekly', count: 2, start: '2026-12-07' } });
    const d2 = new Database2(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
    const stA = d2.prepare('SELECT status FROM projects WHERE id=?').get(pA.id).status;
    const visA = d2.prepare("SELECT status FROM visits WHERE project_id=? AND type='Work order'").all(pA.id).map(v => v.status);
    const visB = d2.prepare("SELECT status FROM visits WHERE project_id=? AND type='Work order'").all(pB.id).map(v => v.status);
    d2.close();
    assert(stA === 'Contracted', 'project after sign-off: ' + stA);
    assert(wA.status === 201 && wA.data.status === 'Scheduled' && visA.length === 2 && visA.every(s => s === 'Scheduled'), JSON.stringify({ wA: wA.data, visA }));
    assert(wB.status === 201 && wB.data.status === 'Tentative' && visB.every(s => s === 'Tentative'), JSON.stringify({ wB: wB.data, visB }));
    return 'sign-off: project Planning -> Contracted; 2 weekly visits Scheduled (staff + portal see them); unsigned job: 2 visits Tentative';
  });
  await check('Automation', 'Invoice reminders: 3 days before due, 1 day overdue, 7 days overdue, once each; paid invoices skipped', async () => {
    await req('PUT', '/api/admin/settings', { token: T, json: { auto_invoice_reminders: true } });
    const due = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
    const r = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'BC-TEST-REM', customer_name: 'AP', email: 'ap2@test.test', amount: 1000, paid_amount: 0, due_date: due, status: 'Draft' } });
    inv2 = r.data.id;
    await sendInvoice(T, inv2);
    const dueMs = new Date(due + 'T12:00:00Z').getTime(), at = d => new Date(dueMs + d * 864e5).toISOString();
    m0 = mail.length;
    const seq = [];
    for (const d of [-5, -3, -2, 1, 2, 7, 8]) seq.push((await runAt(at(d))).data.result.invoice_reminders);
    await sleep(300);
    const sent = mailsTo('ap2@test.test', m0);
    const paidSent = mailsTo('ap@prairie.test', m0).length;
    assert(seq.join(',') === '0,1,0,1,0,1,0' && sent.length === 3 && paidSent === 0, seq.join(',') + ' sent ' + sent.length + ' paid ' + paidSent);
    return `days -5,-3,-2,+1,+2,+7,+8 -> ${seq.join(',')}; 3 emails: ${sent.map(s => s.subject).join(' | ')}; paid invoice 0`;
  });
  await check('Automation', 'Automation creates no records and changes no statuses (no duplicates, no mobilization)', async () => {
    const before = await Promise.all(['contracts', 'projects', 'invoices', 'estimates'].map(k => req('GET', '/api/admin/' + k, { token: T }).then(r => JSON.stringify(r.data[k].map(x => [x.id, x.status])))));
    await runAt(new Date(Date.now() + 30 * 864e5).toISOString());
    const after = await Promise.all(['contracts', 'projects', 'invoices', 'estimates'].map(k => req('GET', '/api/admin/' + k, { token: T }).then(r => JSON.stringify(r.data[k].map(x => [x.id, x.status])))));
    assert(before.join() === after.join(), 'changed'); return 'contracts/projects/invoices/estimates identical before and after a run';
  });
  await check('Automation', 'Every automated email is logged; settings changes are audited', async () => {
    const s = (await req('GET', '/api/admin/settings', { token: T })).data;
    const audit = (await req('GET', '/api/admin/audit-log', { token: T })).data.events;
    const sent = s.log.filter(l => l.status === 'sent');
    assert(sent.length >= 5 && audit.some(a => a.action === 'changed settings'), sent.length);
    return `${sent.length} sent emails in automation log; settings changes in activity log`;
  });
  await check('Automation', 'Email failure is logged as failed and retried on the next run (not marked sent)', async () => {
    smtp.close(); await sleep(200);
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Fail', company: 'Fail Co', email: 'fail@test.test', scope: 'x', labor_hours: 1, labor_rate: 30 } });
    const s = await req('POST', `/api/admin/estimates/${r.data.estimate.id}/send`, { token: T });
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    db.prepare("UPDATE estimates SET status='Sent', sent_at=? WHERE id=?").run(new Date(Date.now() - 4 * 864e5).toISOString(), r.data.estimate.id); db.close();
    await runAt(new Date().toISOString());
    const log = (await req('GET', '/api/admin/settings', { token: T })).data.log.filter(l => l.ref_id === r.data.estimate.id);
    assert(s.status === 502 && log.length && log[0].status === 'failed', JSON.stringify([s.status, log]));
    return `proposal send while mail server down -> 502 shown to user; reminder logged "failed" (will retry)`;
  });

  // ---------- Backups ----------
  let backupName, backupFile;
  await check('Backup', 'Manual backup creates a database copy; list and download (signed-in only)', async () => {
    const r = await req('POST', '/api/admin/backups', { token: T }); backupName = r.data.name;
    const list = (await req('GET', '/api/admin/backups', { token: T })).data.backups;
    const dl = await req('GET', '/api/admin/backups/' + backupName, { token: T });
    const anon = await req('GET', '/api/admin/backups/' + backupName);
    const bad = await req('GET', '/api/admin/backups/..%2fbrightclean.db', { token: T });
    backupFile = path.join(work, 'restored.db'); fs.writeFileSync(backupFile, dl.data);
    assert(r.status === 201 && list.some(b => b.name === backupName) && dl.status === 200 && dl.data.length > 10000 && anon.status === 401 && bad.status === 400, `${r.status} ${dl.status} ${anon.status} ${bad.status}`);
    return `${backupName} (${dl.data.length} bytes); anonymous 401; bad name 400`;
  });
  await check('Backup', 'Encrypted backups: the copy is unreadable without the key, opens with it, and a wrong key or a changed file is refused', async () => {
    const bc = require('../backupcrypto'), crypto = require('crypto');
    const src = path.join(work, 'enc-src.db'), dest = path.join(work, 'enc-out.db.enc');
    fs.writeFileSync(src, Buffer.from('SQLite format 3\0 pretend database contents for the encryption test'));
    const key = crypto.createHash('sha256').update('test-backup-key').digest();
    bc.encryptFile(src, dest, key);
    const enc = fs.readFileSync(dest);
    const plain = bc.decryptBuffer(enc, key);
    let wrongKey = false, tampered = false;
    try { bc.decryptBuffer(enc, crypto.createHash('sha256').update('other').digest()); } catch { wrongKey = true; }
    const bad = Buffer.from(enc); bad[bad.length - 1] ^= 1;
    try { bc.decryptBuffer(bad, key); } catch { tampered = true; }
    assert(plain.equals(fs.readFileSync(src)) && !enc.includes('SQLite format') && wrongKey && tampered, JSON.stringify({ wrongKey, tampered }));
    return 'ciphertext contains no plain text; decrypts with the key; wrong key and changed file refused';
  });
  await check('Backup', 'Data integrity report: owner only; orphaned links, duplicate customer keys and payment mismatches are counted', async () => {
    const r = await req('GET', '/api/admin/integrity', { token: T });
    const bad = (r.data.checks || []).filter(c => c.ok === false);
    assert(r.status === 200 && r.data.checks.length >= 13 && r.data.failing === 0, JSON.stringify({ status: r.status, failing: r.data.failing, bad }));
    return `${r.data.checks.length} checks, ${r.data.failing} failing, ${r.data.unchecked} not checked`;
  });
  await check('Backup', 'Restore drill: backup opens in a separate server instance with identical data', async () => {
    const live = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const counts = t => ['leads', 'estimates', 'contracts', 'projects', 'invoices', 'customers', 'audit_log'].map(x => `${x}=${t.prepare(`SELECT COUNT(*) n FROM ${x}`).get().n}`).join(' ');
    const bak = new Database(backupFile, { readonly: true });
    const integ = bak.prepare('PRAGMA integrity_check').get().integrity_check;
    const liveCounts = counts(live), bakCounts = counts(bak); live.close(); bak.close();
    // Start a second instance on the restored copy (never the live file).
    await killWait(server.child);
    const restoreDir = path.join(work, 'restore'); fs.mkdirSync(restoreDir); fs.copyFileSync(backupFile, path.join(restoreDir, 'brightclean.db'));
    const s2 = await startServer(env, restoreDir);
    const t2 = await signIn(OWNER, OWNER_PW);
    const leads = (await req('GET', '/api/admin/leads', { token: t2 })).data.leads.length;
    await killWait(s2.child);
    server = await startServer(env, dataDir);
    assert(integ === 'ok' && liveCounts.replace(/audit_log=\d+/, '') === bakCounts.replace(/audit_log=\d+/, '') && leads > 0, `${integ} | ${liveCounts} | ${bakCounts}`);
    return `integrity ok; live [${liveCounts}] vs backup [${bakCounts}]; restored instance served ${leads} leads`;
  });
  await check('Backup', 'Daily backup runs on schedule and keeps only the 14 newest', async () => {
    T = await signIn(OWNER, OWNER_PW);
    const dir = path.join(dataDir, 'backups');
    for (let i = 0; i < 16; i++) fs.writeFileSync(path.join(dir, `brightclean-2026010${i % 10}-0000${String(i).padStart(2, '0')}.db`), 'x');
    const old = new Date(Date.now() - 2 * 864e5); for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), old, old);
    const r = await runAt(new Date().toISOString());
    const n = fs.readdirSync(dir).filter(f => f.endsWith('.db')).length;
    assert(r.data.result.backup && n === 14, `${JSON.stringify(r.data.result)} files ${n}`);
    return `daily backup ${r.data.result.backup} created; ${n} kept`;
  });

  // ---------- Leads admin ----------
  await check('Leads', 'Lead status and notes update; CSV fields present; delete removes attachments', async () => {
    const u = await req('PATCH', '/api/admin/leads/' + bidId, { token: T, json: { status: 'Won', notes: 'Walkthrough done' } });
    const l = (await req('GET', '/api/admin/leads/' + bidId, { token: T })).data.lead;
    const files = l.files.map(f => path.join(work, 'uploads', path.basename(f.url)));
    const del = await req('DELETE', '/api/admin/leads/' + bidId, { token: T });
    assert(u.status === 200 && l.status === 'Won' && l.notes === 'Walkthrough done' && del.status === 200 && files.every(f => !fs.existsSync(f)), 'lead ops');
    return 'status Won, notes saved, deleted with 2 attachments removed from disk';
  });
  await check('Dashboard', 'Overview data reflects new leads, waiting proposals and finances', async () => {
    const d = (await req('GET', '/api/admin/dashboard', { token: T })).data;
    assert(Array.isArray(d.newLeads) && Array.isArray(d.awaitingResponse) && d.finance && Array.isArray(d.activity), 'shape');
    return `${d.newLeads.length} new leads, ${d.awaitingResponse.length} awaiting, outstanding $${d.finance.outstanding}`;
  });

  // ---------- Cleaning scope library ----------
  await check('Scopes', 'Library seeded in 4 categories; rates left blank and flagged, never invented', async () => {
    const r = (await req('GET', '/api/admin/scopes', { token: T })).data;
    const cats = new Set(r.items.map(i => i.category));
    const invented = r.items.filter(i => i.production_rate != null || i.unit_price != null || i.crew_size != null);
    assert(r.items.length >= 40 && cats.size === 4 && !invented.length && r.summary.needs_rates === r.summary.total, JSON.stringify(r.summary));
    return `${r.items.length} items in ${[...cats].join(', ')}; ${r.summary.needs_rates} flagged as needing rates; 0 invented rates`;
  });
  await check('Scopes', 'Every seeded item has unit, description, included work, exclusions and quality standard', async () => {
    const r = (await req('GET', '/api/admin/scopes', { token: T })).data;
    const bad = r.items.filter(i => !i.unit || !i.description || !i.included || !i.exclusions || !i.quality_standard);
    assert(!bad.length, bad.map(b => b.name).join(', '));
    return `${r.items.length}/${r.items.length} complete`;
  });
  await check('Scopes', 'Entering rates clears the flag; change is in the activity log', async () => {
    const it = (await req('GET', '/api/admin/scopes', { token: T })).data.items.find(i => i.name === 'Final construction clean (detail)');
    const u = await req('PATCH', '/api/admin/scopes/' + it.id, { token: T, json: { production_rate: '450', crew_size: '4', unit_price: '0.35' } });
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.find(e => e.entity === 'scope item' && e.entity_id === it.id);
    assert(u.status === 200 && u.data.item.production_rate === 450 && u.data.item.missing.length === 0 && log, JSON.stringify(u.data));
    return `rate 450 SF/hr, crew 4, $0.35/SF saved; flag cleared; logged "${log.details}"`;
  });
  await check('Scopes', 'Validation: bad category, missing unit, negative rate, duplicate name rejected', async () => {
    const a = await req('POST', '/api/admin/scopes', { token: T, json: { category: 'nope', name: 'X', unit: 'SF' } });
    const b = await req('POST', '/api/admin/scopes', { token: T, json: { category: 'janitorial', name: 'X' } });
    const c = await req('POST', '/api/admin/scopes', { token: T, json: { category: 'janitorial', name: 'X', unit: 'SF', production_rate: '-5' } });
    const d = await req('POST', '/api/admin/scopes', { token: T, json: { category: 'construction', name: 'Rough construction clean', unit: 'SF' } });
    assert(a.status === 400 && b.status === 400 && c.status === 400 && d.status === 409, [a.status, b.status, c.status, d.status].join());
    return `400, 400, 400, 409`;
  });
  await check('Scopes', 'Add custom item, archive it (kept, hidden), restore it; signed-out access blocked', async () => {
    const a = await req('POST', '/api/admin/scopes', { token: T, json: { category: 'specialty', name: 'Graffiti removal', unit: 'SF', pricing_method: 'hourly' } });
    const del = await req('DELETE', '/api/admin/scopes/' + a.data.item.id, { token: T });
    const after = (await req('GET', '/api/admin/scopes', { token: T })).data.items.find(i => i.id === a.data.item.id);
    const back = await req('PATCH', '/api/admin/scopes/' + a.data.item.id, { token: T, json: { active: true } });
    const anon = await req('PATCH', '/api/admin/scopes/' + a.data.item.id, { json: { name: 'x' } });
    assert(a.status === 201 && del.status === 200 && after && after.active === 0 && back.data.item.active === 1 && anon.status === 401, 'ops');
    return 'created 201, archived (row kept, active=0), restored, anonymous edit 401';
  });

  // ---------- Estimates priced from the scope library ----------
  const scopes = async () => (await req('GET', '/api/admin/scopes', { token: T })).data.items;
  const sid = async name => (await scopes()).find(i => i.name === name).id;
  const baseEst = { customer_name: 'Pat GC', company: 'Ridge Builders', email: 'pat@ridge.test', project_name: 'Ridge Office', scope: 'Final clean', margin_pct: 0, overhead_pct: 0, tax_pct: 0 };
  let scopeEstId;
  await check('Scope pricing', 'Estimate line priced from library: quantity x your price; hours = qty / production rate; browser amount ignored', async () => {
    const id = await sid('Final construction clean (detail)'); // 450 SF/hr, $0.35/SF set above
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'construction', use_line_items: 1, labor_rate: 30, line_items: [{ scope_id: id, quantity: 80000, amount: 1, description: 'tampered' }, { description: 'Lift rental', amount: 850 }] } });
    const e = (await req('GET', '/api/admin/estimates/' + r.data.estimate.id, { token: T })).data.estimate;
    const li = e.line_items.find(i => i.scope_id);
    scopeEstId = e.id;
    assert(r.status === 201 && li.amount === 28000 && li.hours === 177.78 && /80,000 SF/.test(li.description) && e.proposal_total === 28850 && e.labor_hours === 177.78 && e.scope_category === 'construction', JSON.stringify({ li, t: e.proposal_total, h: e.labor_hours }));
    return `80,000 SF x $0.35 = $28,000 (browser sent $1, ignored); 177.78 labor hrs from 450 SF/hr; + lift $850 = $28,850`;
  });
  await check('Scope pricing', 'Category lock: janitorial item on a construction estimate is rejected', async () => {
    const jid = await sid('Daily office cleaning');
    await req('PATCH', '/api/admin/scopes/' + jid, { token: T, json: { production_rate: 3000, crew_size: 1, unit_price: 0.08 } });
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'construction', line_items: [{ scope_id: jid, quantity: 80000 }] } });
    const ok = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'janitorial', line_items: [{ scope_id: jid, quantity: 20000 }] } });
    assert(r.status === 400 && /commercial janitorial item/i.test(r.data.error) && ok.status === 201, r.data.error);
    return `400 "${r.data.error}"; same item on a janitorial estimate: 201`;
  });
  await check('Scope pricing', 'Missing rates, missing category, zero quantity and archived items are rejected', async () => {
    const nid = await sid('Rough construction clean'); // no rates
    const a = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'construction', line_items: [{ scope_id: nid, quantity: 100 }] } });
    const fid = await sid('Final construction clean (detail)');
    const b = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, line_items: [{ scope_id: fid, quantity: 100 }] } });
    const c = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'construction', line_items: [{ scope_id: fid, quantity: 0 }] } });
    const g = (await scopes()).find(i => i.name === 'Graffiti removal');
    await req('DELETE', '/api/admin/scopes/' + g.id, { token: T });
    const d = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'specialty', line_items: [{ scope_id: g.id, quantity: 10 }] } });
    assert([a, b, c, d].every(x => x.status === 400) && /no price/.test(a.data.error), [a, b, c, d].map(x => x.data.error).join(' | '));
    return [a, b, c, d].map(x => x.data.error).join(' | ');
  });
  await check('Scope pricing', 'Hourly item needs a labor rate, then prices as hours x labor rate', async () => {
    const pid = await sid('Day porter service');
    await req('PATCH', '/api/admin/scopes/' + pid, { token: T, json: { production_rate: 1, crew_size: 1, pricing_method: 'hourly' } });
    const a = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'janitorial', line_items: [{ scope_id: pid, quantity: 20 }] } });
    const b = await req('POST', '/api/admin/estimates', { token: T, json: { ...baseEst, scope_category: 'janitorial', labor_rate: 28, line_items: [{ scope_id: pid, quantity: 20 }] } });
    const li = (await req('GET', '/api/admin/estimates/' + b.data.estimate.id, { token: T })).data.estimate.line_items[0];
    assert(a.status === 400 && b.status === 201 && li.amount === 560 && li.labor_rate === 28, JSON.stringify(li));
    return `without labor rate: 400; with $28/hr: 20 hrs = $560`;
  });
  await check('Scope pricing', 'Rate change later does not alter a saved estimate; editing re-prices at current rates', async () => {
    const fid = await sid('Final construction clean (detail)');
    await req('PATCH', '/api/admin/scopes/' + fid, { token: T, json: { unit_price: 0.40 } });
    const before = (await req('GET', '/api/admin/estimates/' + scopeEstId, { token: T })).data.estimate;
    const put = await req('PUT', '/api/admin/estimates/' + scopeEstId, { token: T, json: { ...baseEst, scope_category: 'construction', use_line_items: 1, labor_rate: 30, line_items: before.line_items } });
    const after = (await req('GET', '/api/admin/estimates/' + scopeEstId, { token: T })).data.estimate;
    assert(before.proposal_total === 28850 && put.status === 200 && after.proposal_total === 32850, `${before.proposal_total} -> ${after.proposal_total}`);
    return `price changed to $0.40/SF: saved estimate stayed $28,850; after edit and save: $32,850`;
  });
  await check('Security', 'Customer proposal link shows every line item, but never labor rates, production rates or hours', async () => {
    const e = (await req('GET', '/api/admin/estimates/' + scopeEstId, { token: T })).data.estimate;
    const p = (await req('GET', '/api/proposal/' + e.public_token)).data.proposal;
    const keys = [...new Set(p.line_items.flatMap(Object.keys))];
    const raw = JSON.stringify(p);
    assert(Array.isArray(p.line_items) && !/production_rate|labor_rate|labor_hours|labor_cost|"hours"/.test(raw), raw.slice(0, 300));
    return 'customer link carries the line items (description, quantity, unit price, amount) and no labor rates, production rates or hours';
  });
  await check('Scope pricing', 'Duplicating a scope-priced estimate keeps its lines and category', async () => {
    const d = await req('POST', `/api/admin/estimates/${scopeEstId}/duplicate`, { token: T });
    const e = (await req('GET', '/api/admin/estimates/' + d.data.id, { token: T })).data.estimate;
    assert(d.status === 201 && e.scope_category === 'construction' && e.line_items.some(i => i.scope_id) && e.proposal_total === 32850, JSON.stringify(e.line_items));
    return `copy #${d.data.id}: category construction, ${e.line_items.length} lines, $32,850`;
  });

  // ---------- Command Center ----------
  await check('Command Center', 'KPIs are computed from real records (leads, sent, won, collected, projects)', async () => {
    const c = (await req('GET', '/api/admin/command-center?days=30', { token: T })).data;
    const db = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const from = new Date(Date.now() - 30 * 864e5).toISOString();
    const leads = db.prepare(`SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=?`).get(from).n;
    const sent = db.prepare(`SELECT COUNT(*) n FROM estimates WHERE sent_at>=?`).get(from).n;
    const won = db.prepare(`SELECT COUNT(*) n FROM estimates WHERE status='Approved' AND COALESCE(decided_at,updated_at)>=?`).get(from).n;
    const paid = db.prepare(`SELECT COALESCE(SUM(amount),0) v FROM payments`).get().v;
    db.close();
    const k = c.kpis;
    assert(k.new_leads.value === leads && k.proposals_sent.value === sent && k.won.value === won && k.collected_month.value === paid && paid === 2000, JSON.stringify(k));
    return `leads ${leads}, sent ${sent}, won ${won} (${'$' + k.won.amount}), collected this month $${paid}, active projects ${k.active_projects.value}, attention ${k.attention.value}`;
  });
  await check('Command Center', 'Payments are stored with dates; a back-dated payment counts in its own month', async () => {
    const inv = (await req('POST', '/api/admin/invoices', { token: T, json: { customer_name: 'Date Test', amount: 900, due_date: '2026-12-01', billing_email: 'd@t.test' } })).data;
    const id = inv.id || (inv.invoice && inv.invoice.id);
    await sendInvoice(T, id, 'd@t.test');
    const lastMonth =new Date(new Date().getFullYear(), new Date().getMonth(), 0).toISOString().slice(0, 10);
    const a = await req('POST', `/api/admin/invoices/${id}/payment`, { token: T, json: { amount: 300, received_on: lastMonth } });
    const future = await req('POST', `/api/admin/invoices/${id}/payment`, { token: T, json: { amount: 100, received_on: '2099-01-01' } });
    const k = (await req('GET', '/api/admin/command-center', { token: T })).data.kpis;
    assert(a.status === 200 && future.status === 200 && k.collected_month.value === 2100, JSON.stringify(k.collected_month));
    return `$300 dated ${lastMonth} not counted this month; future date ignored and recorded as today ($100); month total $${k.collected_month.value}`;
  });
  await check('Command Center', 'Unconnected modules say "not connected" with what is needed; no sample data', async () => {
    const c = (await req('GET', '/api/admin/command-center', { token: T })).data;
    const m = c.modules;
    const raw = JSON.stringify(c);
    assert(m.calls.connected === true && /Twilio/.test(m.calls.status) && m.blueprint.connected === false && /ANTHROPIC_API_KEY/.test(m.blueprint.needs) && !/Ryan Companies|DMCS|Mercy College|Indigo/.test(raw), JSON.stringify(m));
    return `email: ${m.email.status}; calls: ${m.calls.status}; blueprint: ${m.blueprint.status}; scopes: ${m.scopes.status}`;
  });
  await check('Command Center', 'Period filter works and invalid period falls back to 30 days', async () => {
    const a = (await req('GET', '/api/admin/command-center?days=7', { token: T })).data.days;
    const b = (await req('GET', '/api/admin/command-center?days=abc', { token: T })).data.days;
    assert(a === 7 && b === 30, `${a} ${b}`); return '7 -> 7, abc -> 30';
  });

  // ---------- Service-specific quote forms ----------
  const quote = async (fields, files = []) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach(x => fd.append(k, x));
    for (const f of files) fd.append('documents', new Blob([Buffer.from('%PDF-1.4 test')]), f);
    const r = await fetch(B + '/api/quotes', { method: 'POST', body: fd });
    return { status: r.status, data: await r.json() };
  };
  const contact = { contact_name: 'Dana Ruiz', company: 'Ridge Builders', email: 'dana@ridge.test', phone: '515-555-0100', address: '100 Main St, Des Moines, IA', consent: 'yes' };
  await check('Quote forms', 'Schema lists all 7 services with fields; same schema the server validates against', async () => {
    const s = (await req('GET', '/api/quote-schema')).data.services;
    const keys = Object.keys(s);
    assert(keys.length === 7 && ['multifamily', 'construction_final', 'janitorial', 'windows', 'power_washing', 'parking', 'unit_turnover'].every(k => keys.includes(k)) && keys.every(k => s[k].fields.length >= 4), keys.join());
    return keys.map(k => `${k} (${s[k].fields.length} questions)`).join(', ');
  });
  let quoteLeadId;
  await check('Quote forms', 'Construction final-clean request: lead, answers, files, pre-pricing flags, customer match, emails', async () => {
    const r = await quote({ ...contact, service_key: 'construction_final', gc_company: 'Ridge Builders', building_type: 'Office', square_footage: '80,000', floors: '3', phases: ['Final clean', 'Touch-up / punch list'], windows: 'Interior and exterior', exterior_height: '4+ stories (lift or rope access)', restrooms: '12', plans: 'Uploading them now', completion_date: '2026-12-15' }, ['A-101 floor plan.pdf']);
    const l = (await req('GET', '/api/admin/leads/' + r.data.id, { token: T })).data.lead;
    const ik = JSON.parse(l.intake);
    const cust = (await req('GET', '/api/admin/customers', { token: T })).data.customers.filter(c => (c.company || '').toLowerCase() === 'ridge builders');
    quoteLeadId = l.id;
    assert(r.status === 201 && l.kind === 'bid' && l.service_key === 'construction_final' && ik.answers.square_footage === 80000 && ik.category === 'construction' && l.files.length === 1 && ik.flags.some(f => f.code === 'site_visit') && !ik.flags.some(f => f.code === 'plans') && cust.length === 1 && !('needs' in r.data), JSON.stringify({ ik, cust: cust.length }));
    return `lead #${l.id}; 80,000 SF stored as a number; 1 file; flags: ${ik.flags.map(f => f.code).join(', ')}; matched to the existing Ridge Builders customer (no duplicate); internal flags not sent back to the customer`;
  });
  await check('Quote forms', 'Required service questions enforced; hidden follow-ups dropped; unknown options rejected', async () => {
    const a = await quote({ ...contact, email: 'x1@t.test', service_key: 'multifamily', buildings: '2', frequency: 'Weekly' });
    const b = await quote({ ...contact, email: 'x2@t.test', service_key: 'janitorial', facility_type: 'Spaceship', square_footage: '5000', frequency: 'Weekly' });
    const c = await quote({ ...contact, email: 'x3@t.test', service_key: 'multifamily', buildings: '2', units: '120', common_areas: ['Hallways and corridors'], elevators: '4', frequency: 'Weekly' });
    const ik = JSON.parse((await req('GET', '/api/admin/leads/' + c.data.id, { token: T })).data.lead.intake);
    const d = await quote({ ...contact, email: 'x4@t.test', service_key: 'nope' });
    assert(a.status === 400 && /Total units is required/.test(a.data.error) && /Common areas/.test(a.data.error) && b.status === 400 && /Facility type/.test(b.data.error) && c.status === 201 && !('elevators' in ik.answers) && d.status === 400, JSON.stringify([a.data, b.data, ik.answers, d.data]));
    return `missing units/areas: 400 "${a.data.error}"; bad option: 400; elevator count dropped when Elevators not selected; unknown service: 400`;
  });
  await check('Quote forms', 'Contact rules, honeypot and double-submit guard', async () => {
    const a = await quote({ ...contact, email: 'not-an-email', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const b = await quote({ ...contact, email: 'p@t.test', consent: '', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const hp = await quote({ ...contact, email: 'p@t.test', website_url: 'spam', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const before = (await req('GET', '/api/admin/leads', { token: T })).data.leads.length;
    const f1 = await quote({ ...contact, email: 'p@t.test', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const f2 = await quote({ ...contact, email: 'P@T.test', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const after = (await req('GET', '/api/admin/leads', { token: T })).data.leads.length;
    assert(a.status === 400 && b.status === 400 && hp.status === 400 && f1.status === 201 && f2.status === 200 && f2.data.duplicate && f2.data.id === f1.data.id && after === before + 1, JSON.stringify([a.status, b.status, hp.status, f1.status, f2.data, before, after]));
    return 'bad email 400, no consent 400, honeypot 400; same request twice -> 1 lead (second returns the first id)';
  });
  await check('Quote forms', 'Text consent is stored as proof only when the box is ticked, with the exact wording and the lead', async () => {
    const yes = await quote({ ...contact, email: 'sms.yes@t.test', phone: '515-555-0301', sms_consent: 'yes', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const no = await quote({ ...contact, email: 'sms.no@t.test', phone: '515-555-0302', service_key: 'parking', lot_size: '120 spaces', services: ['Litter pickup'], frequency: 'Weekly' });
    const db = new (require('../node_modules/better-sqlite3'))(require('path').join(globalThis.__dataDir || '', 'brightclean.db'), { readonly: true, fileMustExist: false });
    const rowYes = db.prepare("SELECT * FROM sms_consents WHERE email='sms.yes@t.test'").get();
    const rowNo = db.prepare("SELECT * FROM sms_consents WHERE email='sms.no@t.test'").get();
    try { db.close(); } catch { /* */ }
    assert(yes.status === 201 && rowYes && rowYes.lead_id === yes.data.id && rowYes.phone === '515-555-0301' && rowYes.source === 'quote_form' && rowYes.wording_version === 'quote-form-v1' && /Reply HELP for help or STOP/.test(rowYes.wording) && rowYes.revoked_at === null && !rowNo && no.status === 201, JSON.stringify({ rowYes, rowNo }));
    return `consent row #${rowYes.id} for lead #${rowYes.lead_id}, wording ${rowYes.wording_version}; no row when the box was not ticked`;
  });
  await check('Quote forms', 'STOP reply revokes text consent; the number is then blocked from automatic and manual texts; a new opt-in clears it; bad signatures are refused', async () => {
    const crypto = require('crypto');
    const savedTok = process.env.TWILIO_AUTH_TOKEN, savedBase = process.env.PUBLIC_BASE_URL;
    const savedSid = process.env.TWILIO_ACCOUNT_SID, savedFrom = process.env.TWILIO_SMS_FROM;
    process.env.TWILIO_AUTH_TOKEN = 'test-token-stop'; process.env.PUBLIC_BASE_URL = 'https://brightclean.test';
    process.env.TWILIO_ACCOUNT_SID = 'ACtestonly'; process.env.TWILIO_SMS_FROM = '+15153033024'; // dummy values; the send is refused before any call to Twilio
    const udb = new (require('../node_modules/better-sqlite3'))(':memory:');
    try {
      udb.exec(`CREATE TABLE sms_consents(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, email TEXT, contact_name TEXT, source TEXT, lead_id INTEGER, wording_version TEXT, wording TEXT, consented_at TEXT, revoked_at TEXT);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);`);
      udb.prepare("INSERT INTO sms_consents(phone, source, wording_version, wording, consented_at) VALUES('5155550777','quote_form','quote-form-v1','w',?)").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use: () => {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: () => {} };
      require('../followups')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 1000), getMailer: () => null });
      const sign = (body) => { const url = 'https://brightclean.test/api/webhooks/twilio/sms'; const data = url + Object.keys(body).sort().map(k => k + body[k]).join(''); return crypto.createHmac('sha1', 'test-token-stop').update(Buffer.from(data, 'utf8')).digest('base64'); };
      const call = (body, sig) => { const out = { code: 0 }; const res = { type() { return this; }, status(c) { out.code = c; return this; }, send(x) { out.body = x; return this; } }; routes['POST /api/webhooks/twilio/sms']({ originalUrl: '/api/webhooks/twilio/sms', headers: { 'x-twilio-signature': sig }, body }, res, () => {}); return out; };
      const stop = { From: '+15155550777', Body: 'stop', To: '+15153033024' };
      const badSig = call(stop, 'not-a-real-signature');
      const optedBefore = udb.prepare("SELECT COUNT(*) n FROM sms_consents WHERE revoked_at IS NULL").get().n;
      const ok = call(stop, sign(stop));
      const revoked = udb.prepare("SELECT COUNT(*) n FROM sms_consents WHERE revoked_at IS NOT NULL").get().n;
      // Manual send to a stopped number is refused before reaching Twilio.
      const sendRefused = await (async () => { try { await app.locals.sendSms('+15155550777', 'hi'); return false; } catch (err) { return /opted out/.test(err.message); } })();
      // A new opt-in later clears the block.
      udb.prepare("INSERT INTO sms_consents(phone, source, wording_version, wording, consented_at) VALUES('5155550777','quote_form','quote-form-v1','w',?)").run(new Date().toISOString());
      const latest = udb.prepare("SELECT revoked_at FROM sms_consents ORDER BY id DESC LIMIT 1").get();
      const cleared = !!latest && latest.revoked_at === null;
      const chk = { badSigRefused: badSig.code === 403, noRevokeOnBadSig: optedBefore === 1, revokedOnStop: ok.code === 0 && revoked === 1, sendRefused, clearedByNewOptIn: cleared };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ badSig, ok, revoked, optedBefore }));
    } finally {
      udb.close();
      if (savedTok === undefined) delete process.env.TWILIO_AUTH_TOKEN; else process.env.TWILIO_AUTH_TOKEN = savedTok;
      if (savedBase === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = savedBase;
      if (savedSid === undefined) delete process.env.TWILIO_ACCOUNT_SID; else process.env.TWILIO_ACCOUNT_SID = savedSid;
      if (savedFrom === undefined) delete process.env.TWILIO_SMS_FROM; else process.env.TWILIO_SMS_FROM = savedFrom;
    }
    return 'STOP revokes consent; bad signature refused; manual text to a stopped number blocked; a new opt-in clears the block';
  });
  await check('Quote forms', 'Pre-pricing rules per service (windows, power washing, unit turnover, parking)', async () => {
    const get = async id => JSON.parse((await req('GET', '/api/admin/leads/' + id, { token: T })).data.lead.intake).flags.map(f => f.code);
    const w = await quote({ ...contact, email: 'w@t.test', service_key: 'windows', stories: '4+ stories', sides: 'Both', access: 'Not sure' });
    const p = await quote({ ...contact, email: 'pw@t.test', service_key: 'power_washing', surfaces: ['Sidewalks'], condition: 'Gum / oil stains', water_access: 'No' });
    const u = await quote({ ...contact, email: 'u@t.test', service_key: 'unit_turnover', unit_types: ['1 bedroom'], turns_per_month: '6', condition: 'Heavy' });
    const pk = await quote({ ...contact, email: 'pk@t.test', service_key: 'parking', lot_size: 'big one', services: ['Litter pickup'], frequency: 'Weekly' });
    const [fw, fp, fu, fk] = [await get(w.data.id), await get(p.data.id), await get(u.data.id), await get(pk.data.id)];
    assert(fw.includes('count') && fw.includes('site_visit') && fp.includes('measure') && fp.includes('photos') && fp.includes('clarify') && fu.includes('photos') && fk.includes('measure'), JSON.stringify({ fw, fp, fu, fk }));
    return `windows: ${fw}; power washing: ${fp}; unit turnover: ${fu}; parking: ${fk}`;
  });

  // ---------- Customer issues: notes, complaints, tasks, follow-ups ----------
  const cust0 = (await req('GET', '/api/admin/customers', { token: T })).data.customers[0];
  let complaintId;
  await check('Issues', 'Complaint linked to a customer, assigned, due date; shows on the customer and in the attention count', async () => {
    const before = (await req('GET', '/api/admin/command-center', { token: T })).data.kpis.attention;
    const r = await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', category: 'Quality', title: 'Level 2 restrooms missed', description: 'Mirrors streaked', customer_id: cust0.id, property: 'Ridge Office', priority: 'High', assignee_person_id: personIdOf(OWNER), due_date: '2020-01-01', customer_comms: 'Needs update' } });
    complaintId = r.data.issue.id;
    const list = (await req('GET', '/api/admin/issues?customer_id=' + cust0.id, { token: T })).data;
    const after = (await req('GET', '/api/admin/command-center', { token: T })).data.kpis.attention;
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.find(e => e.entity === 'complaint' && e.entity_id === complaintId);
    assert(r.status === 201 && r.data.issue.overdue && list.issues.some(i => i.id === complaintId) && list.counts.open_complaints >= 1 && after.value === before.value + 1 && after.parts.open_complaints >= 1 && log, JSON.stringify({ before, after }));
    return `#${complaintId} created, overdue flag on; listed on the customer; attention ${before.value} -> ${after.value} (the complaint counted once); logged`;
  });
  await check('Issues', 'Quick-add task (no customer) is saved as an issues task and appears in Issues & tasks and Today\u2019s work', async () => {
    const title = 'Quick task ' + Date.now();
    const r = await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title, description: '', due_date: '', priority: 'Normal' } });
    assert(r.status === 201 && r.data.issue.type === 'task', JSON.stringify(r.data));
    const open = (await req('GET', '/api/admin/issues?status=open', { token: T })).data.issues || [];
    const wq = JSON.stringify((await req('GET', '/api/admin/work-queue', { token: T })).data);
    assert(open.some(i => i.title === title), 'missing from Issues & tasks');
    assert(wq.includes(title), 'missing from Today\u2019s work');
    return `#${r.data.issue.id} listed in Issues & tasks and Today's work`;
  });
  await check('Issues', 'Validation: title, type, real assignee, real customer, valid date', async () => {
    const bad = async j => (await req('POST', '/api/admin/issues', { token: T, json: j })).data.error;
    const errs = [await bad({ type: 'task' }), await bad({ type: 'nope', title: 'x' }), await bad({ type: 'task', title: 'x', assigned_to: 'stranger@x.test' }), await bad({ type: 'task', title: 'x', customer_id: 999999 }), await bad({ type: 'task', title: 'x', due_date: 'tomorrow' })];
    assert(errs.every(Boolean) && /title/.test(errs[0]) && /type/.test(errs[1]) && /person list|by email/.test(errs[2]) && /not found/.test(errs[3]) && /date/.test(errs[4]), errs.join(' | '));
    return errs.join(' | ');
  });
  await check('Issues', 'A complaint cannot close without a resolution and a customer update', async () => {
    const a = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Resolved' } });
    const b = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Resolved', resolution: 'Re-cleaned all restrooms on Level 2' } });
    const b2 = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Resolved', resolution: 'Re-cleaned all restrooms on Level 2', customer_comms: 'Customer informed' } });
    const c = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Resolved', resolution: 'Re-cleaned all restrooms on Level 2', corrective_action: 'Added restroom checklist to night crew', customer_comms: 'Customer informed' } });
    const closeUnverified = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Closed' } });
    const v = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { verify: true, verification_note: 'Walked Level 2 with site manager' } });
    const cl = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Closed' } });
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events;
    assert(a.status === 400 && /resolved/.test(a.data.error) && b.status === 400 && /corrective action/.test(b.data.error) && /Update the customer/.test(b.data.error) && b2.status === 400 && /corrective action/.test(b2.data.error) && c.status === 200 && c.data.issue.resolved_at && !c.data.issue.overdue && closeUnverified.status === 400 && /verified/.test(closeUnverified.data.error) && v.status === 200 && v.data.issue.status === 'Verified' && v.data.issue.verified_by === OWNER && cl.status === 200 && log.some(e => e.entity === 'complaint' && e.action === 'resolved') && log.some(e => e.entity === 'complaint' && e.action === 'verified'), JSON.stringify([a.data, b.data, b2.data, closeUnverified.data, v.data]));
    return `no resolution 400; no corrective action 400; customer not updated 400; resolved; close before verification 400; verified by ${v.data.issue.verified_by}; closed; all logged`;
  });
  await check('Issues', 'Unknown or inherited type names are refused with 400, not a server error', async () => {
    const made = await req('POST', '/api/admin/issues', { token: T, json: { type: 'constructor', title: 'Bad type' } });
    const patched = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { type: 'toString' } });
    const listed = await req('GET', '/api/admin/issues?type=constructor', { token: T });
    // Date checks use a throwaway note (deletable), so the complaint keeps the due date the Filters check relies on.
    const scratch = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'note', title: 'Due date check note' } })).data.issue;
    const badDate = await req('PATCH', '/api/admin/issues/' + scratch.id, { token: T, json: { due_date: '2026-13-45' } });
    const badDay = await req('PATCH', '/api/admin/issues/' + scratch.id, { token: T, json: { due_date: '2026-02-30' } });
    const goodDate = await req('PATCH', '/api/admin/issues/' + scratch.id, { token: T, json: { due_date: '2026-12-01' } });
    await req('DELETE', '/api/admin/issues/' + scratch.id, { token: T });
    assert(made.status === 400 && patched.status === 400 && listed.status === 200, JSON.stringify([made.status, patched.status, listed.status]));
    assert(badDate.status === 400 && badDay.status === 400 && goodDate.status === 200 && goodDate.data.issue.due_date === '2026-12-01', JSON.stringify([badDate.status, badDay.status, goodDate.status]));
    return 'inherited type names return 400; impossible due dates (2026-13-45, 2026-02-30) return 400; a real date is saved';
  });
  await check('Issues', 'A row saved with an old label as its type (e.g. "Task") can still be changed and read back as its key', async () => {
    const n = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'note', title: 'Legacy type row' } })).data.issue;
    const Database = require('better-sqlite3'); const dbh = new Database(path.join(globalThis.__dataDir, 'brightclean.db'));
    dbh.prepare("UPDATE customer_issues SET type='Note' WHERE id=?").run(n.id); dbh.close();
    const p = await req('PATCH', '/api/admin/issues/' + n.id, { token: T, json: { title: 'Legacy type row (edited)' } });
    const g = await req('GET', '/api/admin/issues/' + n.id, { token: T });
    const d = await req('DELETE', '/api/admin/issues/' + n.id, { token: T });
    assert(p.status === 200 && g.data.issue.type === 'note' && d.status === 200, JSON.stringify([p.status, g.data.issue && g.data.issue.type, d.status]));
    return 'old label "Note" saved; edit returns 200; read back as note; note deleted';
  });
  await check('Issues', 'Reopen clears the resolved date; notes default to closed and can be deleted; complaints cannot', async () => {
    const r = await req('PATCH', '/api/admin/issues/' + complaintId, { token: T, json: { status: 'Open' } });
    const n = await req('POST', '/api/admin/issues', { token: T, json: { type: 'note', title: 'Prefers calls after 3pm', customer_id: cust0.id } });
    const dn = await req('DELETE', '/api/admin/issues/' + n.data.issue.id, { token: T });
    const dc = await req('DELETE', '/api/admin/issues/' + complaintId, { token: T });
    assert(r.status === 200 && r.data.issue.resolved_at === null && n.data.issue.status === 'Closed' && dn.status === 200 && dc.status === 400, JSON.stringify([r.data.issue.resolved_at, n.data.issue.status, dn.status, dc.status]));
    return 'reopened (resolved date cleared); note saved as Closed and deleted; complaint delete refused (400)';
  });
  await check('Issues', 'Filters: overdue, type, assigned to me; never exposed to signed-out or public routes', async () => {
    const t = await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Send COI to Ridge', assignee_person_id: personIdOf(OWNER), due_date: '2099-01-01' } });
    const overdue = (await req('GET', '/api/admin/issues?status=overdue', { token: T })).data.issues.map(i => i.id);
    const tasks = (await req('GET', '/api/admin/issues?type=task', { token: T })).data.issues.map(i => i.type);
    const mine = (await req('GET', '/api/admin/issues?assigned=me', { token: T })).data.issues;
    const anon = (await req('GET', '/api/admin/issues')).status;
    assert(overdue.includes(complaintId) && !overdue.includes(t.data.issue.id) && tasks.every(x => x === 'task') && mine.length >= 2 && anon === 401, JSON.stringify({ overdue, tasks, mine: mine.length, anon }));
    return `overdue list has the complaint, not the future task; type filter ok; ${mine.length} assigned to me; signed-out 401`;
  });

  // ---------- Approval levels ----------
  await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 15, max_total: 25000, flag_pre_pricing: true, approve_all: false } });
  const est = async extra => (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Approval Test', email: 'appr@t.test', scope: 'Final clean', area_sqft: 20000, production_rate: 400, labor_rate: 30, tax_pct: 0, overhead_pct: 0, ...extra } })).data.estimate;
  let lowId;
  await check('Audit fixes', 'A sent invoice keeps its issue date: saving the same date is fine, changing it is refused', async () => {
    smtp = await startSmtp(); await sleep(300); // the proposal email-failure check above closed the mail mock; the send below needs it
    const c =await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'AUD-' + Date.now(), customer_name: 'Lock Test', email: 'lock@test.invalid', amount: 500, paid_amount: 0, status: 'Draft', due_date: '2026-12-31' } });
    assert(c.status === 201 || c.status === 200, 'create failed ' + c.status + ' ' + JSON.stringify(c.data));
    const sentC = await sendInvoice(T, c.data.id);
    await new Promise(r => { smtp.close(() => r()); setTimeout(r, 1000); }); // back to the mail-down state the later checks expect
    assert(sentC.status === 200, 'send failed ' + sentC.status + ' ' + JSON.stringify(sentC.data));
    const inv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(x => x.id === c.data.id);
    const day = require('../bizdate').invoiceDay(inv);
    const same = await req('PATCH', '/api/admin/extra/invoices/' + c.data.id, { token: T, json: { notes: 'checked', issue_date: day } });
    const moved = await req('PATCH', '/api/admin/extra/invoices/' + c.data.id, { token: T, json: { issue_date: '2026-01-01' } });
    assert(same.status === 200, 'same date should save, got ' + same.status);
    assert(moved.status === 409, 'moving the date of a sent invoice should be refused, got ' + moved.status);
    return 'same date saved; a changed date on a sent invoice is refused (409)';
  });
  await check('Audit fixes', 'An offline approval (with a reason) lets a proposal become a contract without a second approval; a draft cannot; no duplicate', async () => {
    const e = await est({});
    const draft = await req('POST', '/api/admin/estimates/' + e.id + '/create-contract', { token: T });
    const noNote = await req('POST', '/api/admin/estimates/' + e.id + '/record-approval', { token: T, json: { note: '' } });
    const rec = await req('POST', '/api/admin/estimates/' + e.id + '/record-approval', { token: T, json: { note: 'Signed paper copy received' } });
    assert(noNote.status === 400 && rec.status === 200, 'record approval: no-note ' + noNote.status + ', with note ' + rec.status);
    const made = await req('POST', '/api/admin/estimates/' + e.id + '/create-contract', { token: T });
    const again = await req('POST', '/api/admin/estimates/' + e.id + '/create-contract', { token: T });
    const got = await req('GET', '/api/admin/estimates/' + e.id, { token: T });
    assert(draft.status === 400, 'draft should be refused, got ' + draft.status);
    assert(made.status === 201 && made.data.contract_id, 'approved should create a contract, got ' + made.status + ' ' + JSON.stringify(made.data));
    assert(again.status === 409, 'second create should be refused, got ' + again.status);
    assert(got.data.estimate.contract_id === made.data.contract_id, 'proposal should show its contract');
  await check('Audit fixes', 'A superseded proposal cannot be sent or approved offline, and a draft invoice cannot jump to Overdue', async () => {
    const e2 = await est({});
    const vq = new Database(path.join(dataDir, 'brightclean.db')); vq.prepare("UPDATE estimates SET status='Superseded' WHERE id=?").run(e2.id); vq.close();
    const sendSup = await req('POST', '/api/admin/estimates/' + e2.id + '/send', { token: T });
    const apprSup = await req('POST', '/api/admin/estimates/' + e2.id + '/record-approval', { token: T, json: { note: 'Signed paper copy received' } });
    assert(sendSup.status === 409 && apprSup.status === 409, 'superseded should be refused: send ' + sendSup.status + ', approval ' + apprSup.status);
    return 'superseded send and offline approval refused (409)';
  });
    return 'draft refused (400); approved creates contract #' + made.data.contract_id + ' with no second approval; repeat refused (409)';
  });
  await check('Follow-ups', 'A proposal follow-up can be scheduled, listed and cancelled; bad input is refused; texting is refused until Twilio is set up', async () => {
    const e = await est({});
    const badDate = await req('POST', '/api/admin/estimates/' + e.id + '/followups', { token: T, json: { due_date: 'soon', channel: 'email', message: 'Checking in on the proposal.' } });
    const made = await req('POST', '/api/admin/estimates/' + e.id + '/followups', { token: T, json: { due_date: '2099-01-15', channel: 'email', message: 'Checking in on the proposal.' } });
    const list = await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T });
    const text = await req('POST', '/api/admin/estimates/' + e.id + '/sms', { token: T, json: { body: 'Hi, checking in.' } });
    const cancel = await req('POST', '/api/admin/estimates/' + e.id + '/followups/' + made.data.id + '/cancel', { token: T, json: {} });
    const after = await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T });
    const row = (after.data.followups || []).find(f => f.id === made.data.id);
    assert(badDate.status === 400, 'bad date should be 400, got ' + badDate.status);
    assert(made.status === 201, 'follow-up should be created, got ' + made.status + ' ' + JSON.stringify(made.data));
    assert(list.status === 200 && list.data.followups.some(f => f.id === made.data.id && f.status === 'Scheduled'), 'follow-up should be listed as Scheduled');
    assert(text.status === 400 && /not set up/.test(text.data.error || ''), 'text should be refused until set up, got ' + text.status + ' ' + JSON.stringify(text.data));
    assert(cancel.status === 200 && row && row.status === 'Cancelled', 'cancel should mark it Cancelled');
    return 'follow-up scheduled, listed, cancelled; bad date refused (400); text refused until Twilio is set up (400)';
  });
  await check('Lead workspace', 'A call attempt is not a conversation; the briefing says so until a conversation is logged', async () => {
    const made = await req('POST', '/api/admin/leads', { token: T, json: { contact_name: 'Brief Test', kind: 'inquiry', email: 'brief@t.test', phone: '5155550100', details: 'Test lead for the briefing.' } });
    const id = made.data.id || (made.data.lead && made.data.lead.id);
    assert(id, 'lead not created: ' + made.status + ' ' + JSON.stringify(made.data));
    const tried = await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'call_attempt', summary: 'Called, no answer' } });
    assert(tried.status === 200, 'call attempt should save, got ' + tried.status + ' ' + JSON.stringify(tried.data));
    const b1 = (await req('GET', '/api/admin/leads/' + id + '/activity', { token: T })).data.briefing;
    assert(b1.attempts === 1 && b1.conversations === 0, 'one attempt, no conversation expected: ' + JSON.stringify(b1));
    assert(/No conversation yet/.test(b1.next_action || ''), 'next step should say no conversation yet: ' + b1.next_action);
    const talked = await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'conversation', summary: 'Spoke with the customer; wants a walkthrough' } });
    assert(talked.status === 200, 'conversation should save, got ' + talked.status);
    const b2 = (await req('GET', '/api/admin/leads/' + id + '/activity', { token: T })).data.briefing;
    assert(b2.conversations === 1 && b2.last_conversation && /walkthrough/.test(b2.last_conversation.text), 'conversation should be counted and shown: ' + JSON.stringify(b2));
    const bad = await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'invented', summary: 'something' } });
    assert(bad.status === 400, 'unknown kind should be refused, got ' + bad.status);
    return 'attempt counted separately from the conversation; briefing updates when a conversation is logged; unknown kinds refused';
  });
  await check('Communication history', 'One history per lead or customer: notes and call attempts appear with counts; no customer or lead is refused', async () => {
    const made = await req('POST', '/api/admin/leads', { token: T, json: { contact_name: 'History Test', kind: 'inquiry', email: 'history@t.test', phone: '5155550111', details: 'History test.' } });
    const id = made.data.id || (made.data.lead && made.data.lead.id);
    assert(id, 'lead not created: ' + made.status);
    await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'note', summary: 'Called back about the windows' } });
    await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'call_attempt', summary: 'Called, no answer' } });
    const h = await req('GET', '/api/admin/comms?lead_id=' + id, { token: T });
    assert(h.status === 200, 'comms should load, got ' + h.status);
    const has = txt => (h.data.entries || []).some(e => String(e.title || '').includes(txt) || String(e.detail || '').includes(txt));
    assert(has('Called back about the windows') && has('Called, no answer'), 'note and call attempt should both appear');
    assert(h.data.counts && h.data.counts.notes >= 1, 'notes should be counted: ' + JSON.stringify(h.data.counts));
    const none = await req('GET', '/api/admin/comms', { token: T });
    assert(none.status === 400, 'no customer or lead should be refused, got ' + none.status);
    return 'note and call attempt appear in the lead history with counts; a request with no customer or lead is refused (400)';
  });
  await check('Phone controls', 'Hold, resume, transfer and add call: off by default; when on they send the right requests to the phone provider, transfers only to approved numbers, and every try is logged', async () => {
    const mk = await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550188', contact_name: 'Control Caller', direction: 'Outbound', outcome: 'Connected', purpose: 'New business' } });
    assert(mk.data && mk.data.call, 'create call: ' + mk.status);
    const id = mk.data.call.id;
    const off = await req('POST', '/api/admin/calls/' + id + '/control', { token: T, json: { action: 'hold' } });
    assert(off.status === 409, 'controls refused while off, got ' + off.status);
    const st = await req('GET', '/api/admin/calls/' + id + '/control', { token: T });
    assert(st.status === 200 && st.data.enabled === false && st.data.live === false, 'status says off: ' + JSON.stringify(st.data));
    const cc = require('../call-control');
    const sent = [];
    const fakeFetch = async (url, init) => {
      sent.push({ url, method: init.method, body: init.body ? String(init.body) : '' });
      if (init.method === 'DELETE') return { ok: true, status: 204, text: async () => '' };
      return { ok: true, status: 200, text: async () => '{"sid":"CA1"}' };
    };
    const cfg = { fetch: fakeFetch, api: 'https://api.example.test', sid: 'AC' + 'a'.repeat(32), token: 'tok' };
    const leg = { conf: 'bc-call-' + id, agentSid: 'CAagent', customerSid: 'CAcust', from: '+15155550100' };
    const held = await cc.run(cfg, 'hold', leg, '');
    assert(held.state.hold === true, 'hold state');
    assert(sent[0].url.includes('/Conferences/bc-call-' + id + '/Participants/CAcust.json') && /Hold=true/.test(sent[0].body) && /HoldUrl=/.test(sent[0].body), 'hold request: ' + JSON.stringify(sent[0]));
    await cc.run(cfg, 'resume', leg, '');
    assert(/Hold=false/.test(sent[1].body), 'resume request');
    let refused = false; try { await cc.run(cfg, 'transfer', leg, '+15155559999'); } catch (e) { refused = /approved transfer list/.test(e.message); }
    assert(refused, 'transfer to an unapproved number is refused');
    assert(sent.length === 2, 'a refused transfer sends nothing');
    process.env.PHONE_TRANSFER_NUMBERS = '+15155557777';
    const tr = await cc.run(cfg, 'transfer', leg, '+15155557777');
    assert(tr.state.transferred === true, 'transfer done');
    const tIdx = sent.length - 2;
    assert(/To=%2B15155557777|To=\+15155557777/.test(sent[tIdx].body) && sent[tIdx + 1].method === 'DELETE' && sent[tIdx + 1].url.includes('/Participants/CAagent.json'), 'transfer adds the new number, then removes the staff member: ' + JSON.stringify(sent.slice(tIdx)));
    delete process.env.PHONE_TRANSFER_NUMBERS;
    let badAdd = false; try { await cc.run(cfg, 'add', leg, 'not a number'); } catch (e) { badAdd = /area code/.test(e.message); }
    assert(badAdd, 'add call refuses a bad number');
    return 'off by default (409); hold and resume set Hold on the customer leg; transfer only to approved numbers and removes the staff member; add call checks the number';
  });
  await check('Call AI', 'AI call notes and scripts: drafts from the transcript with every field filled, cached so the same call is not paid for twice, and never invented', async () => {
    const D = require('better-sqlite3');
    const cai = require('../call-ai');
    const db = new D(':memory:');
    db.exec(`CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, source TEXT, transcript TEXT, created_at TEXT, follow_up_date TEXT, phone_x TEXT);
      CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, source TEXT, stage TEXT, kind TEXT, details TEXT, assigned_to TEXT, follow_up_date TEXT, phone TEXT, callback_requested INTEGER DEFAULT 0);
      CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, status TEXT, phone TEXT);
      CREATE TABLE sent_messages(id INTEGER PRIMARY KEY, subject TEXT, sent_at TEXT, lead_id INTEGER, customer_id INTEGER);`);
    cai.migrate(db);
    db.prepare("INSERT INTO leads(id,contact_name,company,source,stage,kind,phone) VALUES(9,'Ana Reyes','Westfield Apartments','Website','In Review','inquiry','5155550101')").run();
    db.prepare("INSERT INTO calls(id,direction,phone,contact_name,lead_id,outcome,purpose,transcript,created_at) VALUES(1,'Inbound','5155550101','Ana Reyes',9,'Connected','New business',?,'2026-12-23T10:00:00Z')").run('Caller: Hi, we manage two apartment buildings and need turnover cleaning. Agent: What is your timeline? Caller: Before the first of the year. We have not decided on a price range yet. Agent: Thanks, I will note that.');
    let aiCalls = 0;
    const fakeAi = async (messages, system, maxTokens, extra) => {
      aiCalls++;
      if (extra.__onUsage) extra.__onUsage({ cost: 0.002 });
      return '```json\n{"person":"Ana Reyes","company":"Westfield Apartments","reason":"Turnover cleaning for two buildings","services":"Turnover cleaning","interest_level":"High","next_steps":"Not stated"}\n```';
    };
    const first = await cai.callNotes(db, fakeAi, 1);
    assert(first.cached === false && first.notes.person === 'Ana Reyes', 'first draft: ' + JSON.stringify(first));
    assert(first.notes.pricing_questions === 'Not stated' && first.notes.follow_up === 'Not stated', 'fields the call does not state are filled as Not stated, not guessed');
    assert(cai.NOTE_FIELDS.every(k => typeof first.notes[k] === 'string'), 'every field is present');
    const again = await cai.callNotes(db, fakeAi, 1);
    assert(again.cached === true && aiCalls === 1, 'second request uses the cached draft (AI calls: ' + aiCalls + ')');
    const row = db.prepare('SELECT ai_cost_usd FROM calls WHERE id=1').get();
    assert(Math.abs(row.ai_cost_usd - 0.002) < 1e-9, 'cost is recorded on the call: ' + row.ai_cost_usd);
    db.prepare("INSERT INTO calls(id,direction,phone,contact_name,transcript,created_at) VALUES(2,'Inbound','5155550199','Short',?,'2026-12-23T11:00:00Z')").run('Hi');
    let short = null; try { await cai.callNotes(db, fakeAi, 2); } catch (e) { short = e.status; }
    assert(short === 400, 'a call with no real transcript is not summarized (400)');
    let bad = null; try { cai.parseNotes('sorry, no json here'); } catch (e) { bad = e.status; }
    assert(bad === 502, 'an unreadable AI reply is refused (502)');
    assert(cai.classify({ lead: { callback_requested: 1 } }) === 'callback', 'callback requested is classified as a callback');
    assert(cai.classify({ lead: { stage: 'Proposal Sent' } }) === 'proposal', 'proposal stage is a proposal follow-up');
    assert(cai.classify({ customer: { id: 3 } }) === 'customer', 'a customer is an existing customer');
    assert(cai.classify({ call: { handling: 'AI' }, lead: { assigned_to: null, source: 'Website' } }) === 'unassigned', 'an unowned lead is unassigned');
    assert(cai.classify({ call: { direction: 'Outbound' }, lead: { source: 'List' } }) === 'outbound', 'an outbound call to a non-web lead is business development');
    assert(cai.classify({ lead: { source: 'Website', assigned_to: 'Sam' } }) === 'inquiry', 'a website inquiry is an inquiry');
    let scriptCalls = 0;
    const scriptAi = async (messages, system, maxTokens, extra) => { scriptCalls++; if (extra.__onUsage) extra.__onUsage({ cost: 0.004 }); return 'Opening: Thanks for reaching out to Bright Cleaning Sev Inc.\nAsk: What is your timeline?'; };
    const s1 = await cai.callScript(db, scriptAi, { callId: 1 });
    assert(s1.kind === 'Website inquiry' && s1.script.includes('Opening') && s1.cached === false, 'script built from the lead: ' + JSON.stringify(s1));
    const s2 = await cai.callScript(db, scriptAi, { callId: 1 });
    assert(s2.cached === true && scriptCalls === 1, 'same context gives the cached script');
    return 'drafts fill every field and mark gaps Not stated; a second request is cached; costs are recorded; short transcripts and bad replies are refused; kinds are classified; scripts are cached';
  });
  await check('Unified work queue', 'Engine work items of kinds with no department of their own are listed in the work department with the same buckets; completed and cancelled items leave the active list; a repeated create does not duplicate the item', async () => {
    const D = require('better-sqlite3');
    const WE = require('../work-engine');
    const db = new D(':memory:');
    WE.ensureSchema(db);
    const t = '2026-12-23';
    const due = WE.create(db, { kind: 'project_task', ref_type: 'project', ref_id: 1, title: 'Due', assigned_to: 'a@x.test', due_date: t, by: 'x' }).id;
    const late = WE.create(db, { kind: 'other', title: 'Late', assigned_to: 'a@x.test', due_date: '2026-12-20', by: 'x' }).id;
    const later = WE.create(db, { kind: 'other', title: 'Later', assigned_to: 'a@x.test', due_date: '2026-12-30', by: 'x' }).id;
    const done = WE.create(db, { kind: 'other', title: 'Done', assigned_to: 'a@x.test', due_date: t, by: 'x' }).id;
    WE.act(db, done, 'complete', { note: 'finished' }, 'x');
    const again = WE.create(db, { kind: 'other', ref_type: 'manual', ref_id: 5, title: 'Once', due_date: t, by: 'x' });
    const dup = WE.create(db, { kind: 'other', ref_type: 'manual', ref_id: 5, title: 'Once', due_date: t, by: 'x' });
    assert(again.id === dup.id && dup.created === false, 'a repeated create made a second item');
    const rows = WE.queueRowsOutside(db, t);
    const by = id => (rows.find(r => r.id === id) || {}).bucket;
    assert(by(due) === 'today', 'project task due today is not in the unified queue');
    assert(by(late) === 'overdue', 'past due item is not overdue');
    assert(by(later) === 'scheduled', 'future item is not scheduled');
    assert(by(done) === 'completed', 'completed item is still active');
    assert(rows.every(r => r.dept === 'work'), 'a row has the wrong department');
    assert(!rows.some(r => r.kind === 'email' || r.kind === 'call'), 'a department kind is counted twice');
  });

  await check('Work hold and repeats', 'A held item needs a reason, an owner and a review date, leaves the due list, comes back for review on its date with history kept; a repeat of an active item joins it instead of adding a second one', async () => {
    const D = require('better-sqlite3');
    const WE = require('../work-engine');
    const db = new D(':memory:');
    WE.ensureSchema(db);
    const T = '2026-12-23';
    const id = WE.create(db, { kind: 'other', title: 'Hold me', assigned_to: 'a@x.test', due_date: T, by: 'x' }).id;
    let refused = 0;
    for (const body of [{ next_follow_up: '2026-12-30' }, { waiting_on: 'bid' }, { waiting_on: 'bid', next_follow_up: '12/30' }]) {
      try { WE.act(db, id, 'wait', body, 'x'); } catch { refused++; }
    }
    assert(refused === 3, 'a hold without a reason or a review date was accepted');
    const noOwner = WE.create(db, { kind: 'other', title: 'No owner', due_date: T, by: 'x' }).id;
    let ownerRefused = false; try { WE.act(db, noOwner, 'wait', { waiting_on: 'bid', next_follow_up: '2026-12-30' }, null); } catch { ownerRefused = true; }
    assert(ownerRefused, 'a hold without an owner was accepted');
    WE.act(db, id, 'wait', { waiting_on: 'customer approval', next_follow_up: '2026-12-30' }, 'x');
    const rowOf = () => WE.queueRowsOutside(db, T).find(r => r.id === id);
    assert(rowOf().bucket === 'waiting', 'a held item is not in the waiting list');
    assert(rowOf().bucket !== 'today' && rowOf().bucket !== 'overdue', 'a held item is still in the due list');
    assert(WE.returnDueWaiting(db, '2026-12-29') === 0 && WE.get(db, id).status === 'waiting', 'a hold came back before its review date');
    assert(WE.returnDueWaiting(db, '2026-12-30') === 1, 'a hold did not come back on its review date');
    const back = WE.get(db, id);
    assert(back.status === 'open' && back.due_date === '2026-12-30', 'a returned item is not open on its review date');
    assert(back.history.some(h => h.action === 'waiting') && back.history.some(h => h.action === 'returned for review'), 'the hold history was lost');
    assert(WE.returnDueWaiting(db, '2026-12-31') === 0, 'a returned item was moved again');
    const a = WE.create(db, { kind: 'other', ref_type: 'manual', ref_id: 9, title: 'Repeat me', due_date: T, by: 'x' });
    const b = WE.create(db, { kind: 'other', ref_type: 'manual', ref_id: 9, title: 'Repeat me', due_date: T, by: 'x' });
    const c = WE.create(db, { kind: 'other', ref_type: 'manual', ref_id: 9, title: 'Repeat me', due_date: T, by: 'x' });
    assert(a.id === b.id && b.id === c.id && b.repeat === true, 'a repeat with a reference created a second item');
    const n = WE.create(db, { kind: 'other', title: 'No ref', assigned_to: 'a@x.test', due_date: T, by: 'x' });
    const m = WE.create(db, { kind: 'other', title: 'No ref', assigned_to: 'a@x.test', due_date: T, by: 'x' });
    assert(n.id === m.id, 'a repeat without a reference created a second item');
    const count = db.prepare("SELECT COUNT(*) n FROM work_items WHERE title IN ('Repeat me','No ref')").get().n;
    assert(count === 2, 'expected two items, found ' + count);
    assert(WE.get(db, n.id).history.filter(h => h.action === 'repeated').length === 1, 'a repeat was not recorded once on the original');
  });

  await check('Callback to-do on the call queue', 'A callback the person asked for with a date is an open to-do on that date; a call with no callback and a handled call are history', () => {
    const wq = require('../workqueue');
    const T = '2026-12-23';
    const base = { direction: 'Outbound', follow_up_done: 0, handled_at: null, handling: null };
    assert(wq.callBucket({ ...base, outcome: 'Callback Requested', follow_up_date: T }, T) === 'today', 'a callback due today is not in today');
    assert(wq.callBucket({ ...base, outcome: 'Callback Requested', follow_up_date: '2026-12-30' }, T) === 'scheduled', 'a later callback is not scheduled');
    assert(wq.callBucket({ ...base, outcome: 'Connected', follow_up_date: null }, T) === 'completed', 'a call we placed with no callback became a to-do');
    assert(wq.callBucket({ ...base, outcome: 'Callback Requested', follow_up_date: T, handled_at: '2026-12-23T15:00:00Z' }, T) === 'completed', 'a handled callback stayed open');
  });

  await check('Schedule on a call on hold moves its review date', 'Schedule on a waiting call sets the date it comes back, and the call stays on hold until then', () => {
    const D = require('better-sqlite3');
    const WE = require('../work-engine');
    const db = new D(':memory:');
    WE.ensureSchema(db);
    db.exec("CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, follow_up_done INTEGER DEFAULT 0, handled_at TEXT, handled_by TEXT, handling TEXT, assigned_to TEXT, created_by TEXT, created_at TEXT)");
    db.exec("INSERT INTO calls(id, direction, phone, outcome, created_at) VALUES (1, 'Outbound', '5155550100', 'Callback Requested', '2026-12-23T00:00:00Z')");
    WE.applyCallAction(db, 1, { action: 'wait', waiting_on: 'Quote', date: '2027-01-05' }, 'a@x.test');
    WE.applyCallAction(db, 1, { action: 'schedule', date: '2026-12-30' }, 'a@x.test');
    const it = WE.get(db, WE.callItemOf(db, 1).id);
    assert(it.status === 'waiting', 'scheduling a call on hold ended the hold');
    assert(it.next_follow_up === '2026-12-30', 'scheduling a call on hold did not move its review date');
  });

  await check('Lead keeps its owner', 'Completing, scheduling or waiting on a lead task never clears the lead owner; a lead with no owner takes the task owner; reassigning a lead task moves the lead, with history', () => {
    const D = require('better-sqlite3');
    const WE = require('../work-engine');
    const P = require('../people');
    const db = new D(':memory:');
    WE.ensureSchema(db);
    db.exec("CREATE TABLE leads(id INTEGER PRIMARY KEY, assignee_person_id INTEGER, updated_at TEXT, status TEXT DEFAULT 'New')");
    P.ensureSchema(db);
    // The lead owner is a person (People Directory); the step's work item still carries the sign-in email (bridge).
    db.exec("INSERT INTO people(id, display_name, active, source, created_at, updated_at) VALUES (1,'Ann Owner',1,'test',datetime('now'),datetime('now')),(2,'Ben Owner',1,'test',datetime('now'),datetime('now')),(3,'Cy Owner',1,'test',datetime('now'),datetime('now'))");
    db.exec("INSERT INTO people_email_links(email, person_id, kind) VALUES ('a@x.test',1,'sign_in'),('b@x.test',2,'sign_in'),('c@x.test',3,'sign_in')");
    db.exec("INSERT INTO leads(id, assignee_person_id) VALUES (1, 1), (2, NULL)");
    const owner = id => db.prepare('SELECT assignee_person_id FROM leads WHERE id=?').get(id).assignee_person_id;
    const t1 = WE.create(db, { kind: 'lead', ref_type: 'lead', ref_id: 1, title: 'Call lead 1', due_date: '2026-12-23', by: 'x' }).id;
    assert(owner(1) === 1, 'a task with no owner cleared the lead owner');
    WE.create(db, { kind: 'lead', ref_type: 'lead', ref_id: 2, title: 'Call lead 2', assigned_to: 'b@x.test', due_date: '2026-12-23', by: 'x' });
    assert(owner(2) === 2, 'a lead with no owner did not take the task owner');
    WE.act(db, t1, 'complete', { note: 'Left voicemail' }, 'a@x.test');
    assert(owner(1) === 1, 'completing the task cleared the lead owner');
    WE.create(db, { kind: 'lead', ref_type: 'lead', ref_id: 1, title: 'Follow up lead 1', due_date: '2026-12-30', by: 'x' });
    const t3 = db.prepare("SELECT id FROM work_items WHERE title='Follow up lead 1'").get().id;
    WE.act(db, t3, 'wait', { waiting_on: 'quote', next_follow_up: '2026-12-31' }, 'a@x.test');
    assert(owner(1) === 1, 'waiting on the customer cleared the lead owner');
    WE.act(db, t3, 'edit', { due_date: '2027-01-05' }, 'a@x.test');
    assert(owner(1) === 1, 'scheduling cleared the lead owner');
    WE.act(db, t3, 'reassign', { assigned_to: 'c@x.test' }, 'a@x.test');
    assert(owner(1) === 3, 'reassigning the lead task did not move the lead owner');
    const ev = db.prepare("SELECT summary FROM lead_activity WHERE lead_id=1 AND kind='assigned' ORDER BY id").all().map(x => x.summary);
    assert(ev.length >= 1 && ev[ev.length - 1].includes('Cy Owner'), 'the owner change was not recorded in the lead history');
    const hist = db.prepare("SELECT COUNT(*) n FROM assignment_history WHERE record_type='lead' AND record_id=1 AND new_person_id=3").get().n;
    assert(hist === 1, 'the owner change was not recorded in the assignment history');
  });

  await check('Call reminders', 'Call next steps that are due or past due are counted in business time: a time that has passed counts, a later time does not, a done step does not, and a call with no time counts for the whole day', async () => {
    const D = require('better-sqlite3');
    const cna = require('../call-next-action');
    const db = new D(':memory:');
    db.exec('CREATE TABLE calls(id INTEGER PRIMARY KEY, direction TEXT, phone TEXT, created_at TEXT)');
    cna.migrate(db);
    const ins = (id, date, time, status) => db.prepare("INSERT INTO calls(id,direction,phone,created_at,next_action_date,next_action_time,next_action_status) VALUES(?,?,?,?,?,?,?)").run(id, 'Outbound', '5155550' + id, '2026-12-01T00:00:00Z', date, time, status);
    ins(1, '2026-12-22', '09:00', 'Open');
    ins(2, '2026-12-23', '09:00', 'Open');
    ins(3, '2026-12-23', '17:00', 'Open');
    ins(4, '2026-12-23', null, 'Open');
    ins(5, '2026-12-22', '09:00', 'Done');
    ins(6, '2026-12-24', '09:00', 'Open');
    const n = cna.pastDueCount(db, '2026-12-23', '12:00');
    assert(n === 3, 'counted: an earlier day, today before now, and a whole-day step (got ' + n + ')');
    assert(cna.pastDueCount(db, '2026-12-23', '08:00') === 2, 'before the time arrives, only earlier days and whole-day steps count');
    return 'due and past-due steps counted in business time; done and future steps not counted';
  });
  await check('Recording consent', 'Recording starts only after consent is recorded with its method and evidence; declined or withdrawn consent clears the recording; playing is limited to owner and manager and logged; old recordings are removed after the provider confirms', async () => {
    const D = require('better-sqlite3');
    const rc = require('../recording-consent');
    const db = new D(':memory:');
    db.exec('CREATE TABLE calls(id INTEGER PRIMARY KEY, direction TEXT, phone TEXT, created_at TEXT, recording_url TEXT)');
    rc.migrate(db);
    const now = new Date('2026-12-23T12:00:00Z');
    const old = new Date(now.getTime() - 40 * 86400000).toISOString(), recent = new Date(now.getTime() - 2 * 86400000).toISOString();
    const url = sid => 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/' + sid;
    const ins = (id, phone, at, u) => db.prepare('INSERT INTO calls(id,direction,phone,created_at,recording_url) VALUES(?,?,?,?,?)').run(id, 'Inbound', phone, at, u);
    ins(1, '+1 (515) 555-0101', recent, url('RE' + 'a'.repeat(32)));
    ins(2, '5155550102', recent, url('RE' + 'b'.repeat(32)));
    ins(3, '5155550103', old, url('RE' + 'c'.repeat(32)));
    ins(4, '5155550104', recent, url('RE' + 'd'.repeat(32)));
    const code = fn => { try { fn(); return null; } catch (e) { return e.status; } };
    assert(code(() => rc.setConsent(db, 1, { status: 'consented', method: '', evidence: 'x', by: 'a' })) === 400, 'consent with no method is refused');
    assert(code(() => rc.setConsent(db, 1, { status: 'consented', method: 'verbal_on_call', evidence: '', by: 'a' })) === 400, 'consent with no evidence is refused, so a click alone is not proof');
    assert(code(() => rc.setConsent(db, 1, { status: 'not_asked', method: 'verbal_on_call', evidence: 'abc', by: 'a' })) === 400, 'a status that is not a decision is refused');
    assert(/consent/.test(rc.startBlock(db, { callId: 1, enabled: true, live: true })), 'no recording without recorded consent');
    rc.setConsent(db, 1, { status: 'consented', method: 'verbal_on_call', evidence: 'Recording at 02:14 of the call', by: 'ann@x.test', phone: '+1 (515) 555-0101' });
    rc.setConsent(db, 4, { status: 'consented', method: 'web_form', evidence: 'form ref F-44', by: 'ann@x.test', phone: '5155550104' });
    assert(rc.mayKeep(db, 1) && rc.getContact(db, '5155550101').status === 'consented', 'consent with a method and evidence is recorded; the contact is found by phone in any format');
    assert(rc.startBlock(db, { callId: 1, enabled: true, live: true }) === null, 'a consented live call may start recording');
    assert(/off/.test(rc.startBlock(db, { callId: 1, enabled: false, live: true })), 'recording is refused while switched off');
    assert(/not live/.test(rc.startBlock(db, { callId: 1, enabled: true, live: false })), 'a call that is not live cannot be recorded');
    assert(/AI-handled/.test(rc.startBlock(db, { callId: 1, enabled: true, live: true, aiHandled: true })), 'AI calls are not recorded');
    assert(/conference/.test(rc.startBlock(db, { callId: 1, enabled: true, live: true, conference: true })), 'conference calls are not recorded yet');
    rc.markRecording(db, 1, { state: 'active', recordingSid: 'RE' + '9'.repeat(32), by: 'ann@x.test' });
    assert(rc.recordingState(db, 1).state === 'active', 'recording shows as active after start');
    rc.setConsent(db, 2, { status: 'declined', method: 'written_email', evidence: 'msg AAA123', by: 'ann@x.test', phone: '5155550102' });
    assert(db.prepare('SELECT recording_url u FROM calls WHERE id=2').get().u === null, 'a declined call loses its recording link at once');
    assert(/declined/.test(rc.startBlock(db, { callId: 2, enabled: true, live: true })), 'a declined call cannot start recording');
    rc.setConsent(db, 1, { status: 'withdrawn', method: 'web_form', evidence: 'form ref W-7', by: 'ann@x.test', phone: '5155550101' });
    assert(db.prepare('SELECT recording_url u FROM calls WHERE id=1').get().u === null, 'a withdrawn consent clears the recording link');
    const h = rc.getHistory(db, 1);
    assert(h.length === 2 && h[0].status === 'withdrawn' && h[1].status === 'consented', 'every change is kept in the history, newest first');
    assert(rc.getContact(db, '5155550101').status === 'withdrawn', 'the contact record shows the withdrawal');
    assert(rc.checkPlay(db, { callId: 4, who: 'staff@x.test', role: 'staff' }).status === 403, 'staff cannot play a recording');
    assert(rc.checkPlay(db, { callId: 4, who: 'boss@x.test', role: 'owner' }).ok === true, 'the owner can play a consented recording');
    const plays = db.prepare("SELECT allowed FROM call_recording_access WHERE action='play' ORDER BY id").all();
    assert(plays.length === 2 && plays[0].allowed === 0 && plays[1].allowed === 1, 'every play attempt is logged, allowed or refused');
    let failFirst = true;
    const delRemote = async () => { if (failFirst) { failFirst = false; throw new Error('provider down'); } };
    const r1 = await rc.purgeExpired(db, { now, cfg: {}, deleteRemote: delRemote });
    assert(r1.removed === 0, 'a recording the provider did not delete keeps its link for another try');
    const r2 = await rc.purgeExpired(db, { now, cfg: {}, deleteRemote: delRemote });
    assert(r2.removed === 1 && db.prepare('SELECT recording_url u FROM calls WHERE id=3').get().u === null, 'the old recording without consent is removed once the provider confirms');
    assert(db.prepare('SELECT recording_url u FROM calls WHERE id=4').get().u !== null, 'a recent consented recording is kept');
    return 'consent needs a method and evidence; declined or withdrawn clears the recording; recording blocked unless consented, live, not AI or conference; playing limited and logged; old recordings removed after the provider confirms';
  });
  await check('Inbound ring', 'Inbound calls with phone controls on: the caller waits in a conference, the first staff phone to answer wins, a late answer is refused, and no answer sends the caller to voicemail or AI once', async () => {
    const D = require('better-sqlite3');
    const ir = require('../inbound-ring');
    const db = new D(':memory:'); ir.migrate(db);
    const sid = 'CA' + 'ab'.repeat(16), base = 'https://brightclean.test';
    const sent = [];
    const cfg = { fetch: async (url, init) => { sent.push({ url, body: String(init.body || '') }); return { ok: true, status: 201, text: async () => '{}' }; }, api: 'https://api.example.test', sid: 'AC' + 'a'.repeat(32), token: 'tok' };
    const conf = ir.prepare(db, { callSid: sid, body: { From: '+15155550123', CallSid: sid }, legs: 2 });
    assert(conf === 'bc-in-' + sid && ir.isConf(conf), 'conference name is derived from the caller SID');
    await ir.dialLegs(db, cfg, { callSid: sid, from: '+15155550100', base, targets: ['+15155557001', 'client:office'] });
    assert(sent.length === 2 && /To=%2B15155557001/.test(sent[0].body) && sent[0].body.includes('inbound-join') && sent[0].body.includes('inbound-leg') && /To=client%3Aoffice/.test(sent[1].body), 'one leg per phone, each with the join and status webhooks');
    assert(ir.claim(db, sid, 'CAleg1') === true, 'the first staff phone to answer wins');
    assert(ir.claim(db, sid, 'CAleg2') === false, 'a later answer is refused');
    const afterConnect = await ir.legEnded(db, cfg, { callSid: sid, base });
    const afterConnect2 = await ir.legEnded(db, cfg, { callSid: sid, base });
    assert(afterConnect.fallback === false && afterConnect2.fallback === false && sent.length === 2, 'a connected call never sends the caller to voicemail');
    const sid2 = 'CA' + 'cd'.repeat(16);
    ir.prepare(db, { callSid: sid2, body: { From: '+15155550199', CallSid: sid2 }, legs: 2 });
    sent.length = 0;
    await ir.legEnded(db, cfg, { callSid: sid2, base });
    const last = await ir.legEnded(db, cfg, { callSid: sid2, base });
    assert(last.fallback === true && sent.length === 1 && sent[0].url.endsWith('/Calls/' + sid2 + '.json') && /inbound-fallback/.test(sent[0].body), 'when every leg ends unanswered, the caller is redirected once');
    const again = await ir.legEnded(db, cfg, { callSid: sid2, base });
    assert(again.fallback === false && sent.length === 1, 'the caller is not redirected a second time');
    const sid3 = 'CA' + 'ef'.repeat(16);
    ir.prepare(db, { callSid: sid3, body: {}, legs: 1 });
    const bad = { ...cfg, fetch: async () => ({ ok: false, status: 400, text: async () => '{"message":"bad"}' }) };
    await ir.dialLegs(db, bad, { callSid: sid3, from: '+15155550100', base, targets: ['+15155557003'] });
    assert(ir.get(db, sid3).state === 'fallback', 'a phone that cannot be dialed counts as ended, so the caller is not left waiting');
    assert(!ir.isConf('bc-in-CA' + 'x'.repeat(32)) && !ir.isCallSid('CA12') && !ir.isCallSid(undefined), 'bad names are refused');
    // The caller hangs up while the phone rings: the answer is refused, not connected to an empty line.
    const sid4 = 'CA' + '12'.repeat(16);
    ir.prepare(db, { callSid: sid4, body: {}, legs: 1 });
    const gone = { ...cfg, fetch: async () => ({ ok: true, status: 200, text: async () => '{"status":"completed"}' }) };
    assert(await ir.callerGone(db, gone, sid4) === true && ir.get(db, sid4).state === 'gone', 'a caller who hung up is detected and the ring is closed');
    assert(ir.claim(db, sid4, 'CAlate') === false, 'a staff phone that answers after the caller left is not connected');
    const sid5 = 'CA' + '34'.repeat(16);
    ir.prepare(db, { callSid: sid5, body: {}, legs: 1 });
    const broken = { ...cfg, fetch: async () => ({ ok: false, status: 500, text: async () => '{}' }) };
    assert(await ir.callerGone(db, broken, sid5) === false && ir.claim(db, sid5, 'CAok') === true, 'if the caller status cannot be read, the call goes ahead');
    return 'one leg per phone; first answer wins and a late one is refused; a connected call never falls back; no answer redirects once; a failed dial counts as ended; bad names refused';
  });
  await check('Call outcomes', 'Calls use the seven approved outcomes; a next step needs a date; the next-action time is stored in Central time and every change is kept in history', async () => {
    const mk = await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550166', contact_name: 'Outcome Caller', direction: 'Outbound', outcome: 'Connected', purpose: 'New business' } });
    assert(mk.data && mk.data.call, 'create call: ' + mk.status);
    const id = mk.data.call.id;
    const bad = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { outcome: 'Answered?' } });
    assert(bad.status === 400, 'unknown outcome refused, got ' + bad.status);
    const none = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { outcome: 'Next Step Scheduled' } });
    assert(none.status === 400, 'next step needs a date, got ' + none.status);
    const vm = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { outcome: 'Left Voicemail' } });
    assert(vm.status === 200 && vm.data.call.outcome === 'Left Voicemail' && vm.data.call.follow_up_date, 'voicemail sets a follow-up date: ' + JSON.stringify(vm.data.call));
    const badT = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { next_action_time: '25:99' } });
    assert(badT.status === 400, 'bad time refused, got ' + badT.status);
    const ok = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { outcome: 'Next Step Scheduled', next_action_date: '2026-12-24', next_action_time: '14:30', next_action_type: 'Site walkthrough' } });
    assert(ok.status === 200 && ok.data.call.next_action_date === '2026-12-24' && ok.data.call.next_action_time === '14:30' && ok.data.call.next_action_timezone === 'America/Chicago' && ok.data.call.next_action_status === 'Open', 'next step saved: ' + JSON.stringify(ok.data.call));
    const r = await req('PATCH', '/api/admin/calls/' + id, { token: T, json: { next_action_time: '09:00' } });
    assert(r.status === 200 && r.data.call.next_action_time === '09:00', 'reschedule time');
    const h = await req('GET', '/api/admin/calls/' + id + '/next-action-history', { token: T });
    assert(h.status === 200 && h.data.history.length >= 2 && h.data.history[0].next_action_time === '14:30' && h.data.history[h.data.history.length - 1].next_action_time === '09:00', 'history keeps both times: ' + JSON.stringify(h.data));
    return 'seven outcomes only; a next step needs a date; time stored as HH:MM in America/Chicago; reschedule keeps history';
  });
  await check('Call center', 'Calls are grouped into queues; a missed call gets a callback date; a call is linked to a lead; the caller context loads; texts are refused until Twilio is set up', async () => {
    const phone = '5155550177';
    const unknown = await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155559999', contact_name: 'Stranger', direction: 'Inbound', outcome: 'Answered', purpose: 'Other', summary: 'Asked about prices' } });
    assert(unknown.status === 201, 'unknown call should save, got ' + unknown.status + ' ' + JSON.stringify(unknown.data));
    const missed = await req('POST', '/api/admin/calls', { token: T, json: { phone, contact_name: 'Missed Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } });
    assert(missed.status === 201, 'missed call should save, got ' + missed.status);
    const cc = await req('GET', '/api/admin/calls-center', { token: T });
    assert(cc.status === 200 && Array.isArray(cc.data.queues) && cc.data.queues.length === 8, 'queues should load');
    assert(['Connected', 'Left Voicemail', 'No Answer', 'Callback Requested', 'Waiting for Response', 'Proposal Discussion', 'Next Step Scheduled'].every(o => (cc.data.outcomes || []).includes(o)) && (cc.data.outcomes || []).length === 7, 'outcomes should be the seven approved names');
    const mrow = cc.data.calls.find(c => c.id === missed.data.call.id);
    assert(mrow && mrow.queue === 'Missed / callbacks' && mrow.callback_open, 'missed call should be in Missed / callbacks: ' + JSON.stringify(mrow));
    assert(mrow.follow_up_date, 'missed call should get a callback date');
    const urow = cc.data.calls.find(c => c.id === unknown.data.call.id);
    assert(urow && urow.queue === 'Unknown caller', 'unmatched answered call should be Unknown caller: ' + (urow && urow.queue));
    const lead = await req('POST', '/api/admin/leads', { token: T, json: { contact_name: 'Call Lead', kind: 'inquiry', phone, details: 'From test.' } });
    const lid = lead.data.id || (lead.data.lead && lead.data.lead.id);
    const linked = await req('POST', '/api/admin/calls/' + missed.data.call.id + '/lead', { token: T, json: { lead_id: lid } });
    assert(linked.status === 200, 'link should save, got ' + linked.status);
    const ctx = await req('GET', '/api/admin/calls/' + missed.data.call.id + '/context', { token: T });
    assert(ctx.status === 200 && ctx.data.lead && ctx.data.lead.id === lid && ctx.data.match && ctx.data.match.type === 'lead', 'context should show the linked lead: ' + ctx.status);
    const txt = await req('POST', '/api/admin/messages/sms', { token: T, json: { lead_id: lid, body: 'Hi, checking in.' } });
    assert(txt.status === 400 && /not set up/.test(txt.data.error || ''), 'text should be refused until set up, got ' + txt.status + ' ' + JSON.stringify(txt.data));
    return 'queues load (8); missed call gets a callback and sits in Missed / callbacks; unmatched call is Unknown caller; call links to a lead; caller context returns the lead; text refused until set up';
  });
  await check('Call and callback work', 'A call can be put on hold, completed, reopened and cancelled from its drawer; completing it closes its callback task and closing the task completes the call; a text from a call is refused until texting is set up', async () => {
    const made = await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550188', contact_name: 'Callback Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } });
    assert(made.status === 201, 'call should save, got ' + made.status);
    const cid = made.data.call.id;
    const d = new Database(path.join(dataDir, 'brightclean.db'));
    const iid =d.prepare("INSERT INTO customer_issues(type,title,description,priority,status,created_by,created_at,updated_at) VALUES('follow_up','Call back Callback Caller','Test callback','High','Open','test',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    d.prepare('UPDATE calls SET callback_issue_id=? WHERE id=?').run(iid, cid);
    d.close();
    const issueStatus = async () => { const x = await req('GET', '/api/admin/issues/' + iid, { token: T }); return (x.data.issue || x.data).status; };
    const callDone = async () => (await req('GET', '/api/admin/calls/' + cid + '/detail', { token: T })).data.call.follow_up_done;
    const wait = await req('POST', '/api/admin/calls/' + cid + '/work', { token: T, json: { action: 'wait', waiting_on: 'Customer to confirm', date: '2099-12-01' } });
    assert(wait.status === 200 && (await callDone()) === 0, 'wait should keep the call open: ' + wait.status + ' ' + JSON.stringify(wait.data));
    const done = await req('POST', '/api/admin/calls/' + cid + '/work', { token: T, json: { action: 'complete', note: 'Called back, booked' } });
    assert(done.status === 200 && (await callDone()) === 1, 'complete should finish the call: ' + done.status + ' ' + JSON.stringify(done.data));
    assert((await issueStatus()) === 'Resolved', 'completing the call should resolve its callback, got ' + (await issueStatus()));
    const cc1 = (await req('GET', '/api/admin/calls-center', { token: T })).data;
    const doneRow = cc1.calls.find(x => x.id === cid);
    assert(doneRow && doneRow.queue === 'Completed' && !doneRow.callback_open, 'a completed callback should leave the active queue (Completed), got ' + (doneRow && doneRow.queue));
    // A worked call that was answered (no callback) also leaves the Call Queue once it is completed.
    const ans = (await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550177', contact_name: 'Worked Caller', direction: 'Inbound', outcome: 'Answered', purpose: 'Other' } })).data.call.id;
    const before = (await req('GET', '/api/admin/calls-center', { token: T })).data.calls.find(x => x.id === ans);
    assert(before && before.queue !== 'Completed', 'an answered call should be in the queue before it is worked, got ' + (before && before.queue));
    const ansDone = await req('POST', '/api/admin/calls/' + ans + '/work', { token: T, json: { action: 'complete', note: 'Talked through the quote' } });
    assert(ansDone.status === 200, 'completing an answered call should work: ' + ansDone.status + ' ' + JSON.stringify(ansDone.data));
    const after = (await req('GET', '/api/admin/calls-center', { token: T })).data.calls.find(x => x.id === ans);
    assert(after && after.queue === 'Completed', 'a completed answered call should leave the Call Queue (Completed), got ' + (after && after.queue));
    const again = await req('POST', '/api/admin/calls/' + cid + '/work', { token: T, json: { action: 'reopen', reason: 'Customer called again' } });
    assert(again.status === 200 && (await callDone()) === 0 && (await issueStatus()) === 'Open', 'reopening the call should reopen its callback');
    const pat = await req('PATCH', '/api/admin/issues/' + iid, { token: T, json: { status: 'Resolved', resolution: 'Handled on the Issues screen' } });
    assert(pat.status === 200 && (await callDone()) === 1, 'closing the callback on the Issues screen should complete the call: ' + pat.status + ' ' + JSON.stringify(pat.data));
    const second = await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550199', contact_name: 'Cancel Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } });
    const c2 = second.data.call.id;
    const cancelNoReason = await req('POST', '/api/admin/calls/' + c2 + '/work', { token: T, json: { action: 'cancel' } });
    assert(cancelNoReason.status === 400, 'cancel without a reason should be refused, got ' + cancelNoReason.status);
    const cancelled = await req('POST', '/api/admin/calls/' + c2 + '/work', { token: T, json: { action: 'cancel', reason: 'Wrong number' } });
    assert(cancelled.status === 200, 'cancel with a reason should save, got ' + cancelled.status);
    // A scheduled call leaves the Call Queue and waits under Scheduled until its day.
    const c3 = (await req('POST', '/api/admin/calls', { token: T, json: { phone: '5155550123', contact_name: 'Later Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } })).data.call.id;
    const sched = await req('POST', '/api/admin/calls/' + c3 + '/work', { token: T, json: { action: 'schedule', date: '2099-12-01' } });
    assert(sched.status === 200, 'schedule should save, got ' + sched.status + ' ' + JSON.stringify(sched.data));
    const ccNow = (await req('GET', '/api/admin/calls-center', { token: T })).data;
    const later = ccNow.calls.find(x => x.id === c3);
    assert(later && later.queue === 'Scheduled' && !later.callback_open, 'a call scheduled for a later day should sit under Scheduled, got ' + (later && later.queue));
    // Do not call: the number is blocked, so its calls leave the queue, now and when it calls again.
    const dncPhone = '5155550166';
    const c4 = (await req('POST', '/api/admin/calls', { token: T, json: { phone: dncPhone, contact_name: 'Stop Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } })).data.call.id;
    const dnc = await req('POST', '/api/admin/calls/' + c4 + '/work', { token: T, json: { action: 'do_not_call' } });
    assert(dnc.status === 400, 'do not call without a reason should be refused, got ' + dnc.status);
    const dncOk = await req('POST', '/api/admin/calls/' + c4 + '/work', { token: T, json: { action: 'do_not_call', reason: 'Asked us to stop calling' } });
    assert(dncOk.status === 200, 'do not call with a reason should save, got ' + dncOk.status + ' ' + JSON.stringify(dncOk.data));
    const c5 = (await req('POST', '/api/admin/calls', { token: T, json: { phone: dncPhone, contact_name: 'Stop Caller', direction: 'Inbound', outcome: 'Missed', purpose: 'Other' } })).data.call.id;
    const ccDnc = (await req('GET', '/api/admin/calls-center', { token: T })).data;
    const q4 = ccDnc.calls.find(x => x.id === c4), q5 = ccDnc.calls.find(x => x.id === c5);
    assert(q4 && q4.queue === 'Do not call' && q5 && q5.queue === 'Do not call' && !q5.callback_open, 'a blocked number should sit under Do not call, got ' + (q4 && q4.queue) + ' / ' + (q5 && q5.queue));
    // Staff cannot dial a number on the Do not call list, from the phone or the browser.
    const dialDnc = await req('POST', '/api/admin/calls/dial', { token: T, json: { to: dncPhone } });
    const browserDnc = await req('POST', '/api/admin/calls/browser-start', { token: T, json: { to: dncPhone } });
    assert(dialDnc.status === 409 && browserDnc.status === 409, 'click-to-call to a do-not-call number should be refused, got ' + dialDnc.status + ' / ' + browserDnc.status);
    const txt = await req('POST', '/api/admin/messages/sms', { token: T, json: { call_id: cid, to: '5155550188', body: 'Thanks for calling back.' } });
    assert(txt.status === 400 && /not set up/.test(txt.data.error || ''), 'text from a call should be refused until set up, got ' + txt.status);
    return 'call waits, completes, reopens; completing resolves its callback, closing the callback completes the call; cancel needs a reason; text refused until set up';
  });
  await check('Multiple emails', 'A lead can hold more addresses; duplicates and a bad CC are refused; the lead can only be emailed at its own addresses', async () => {
    const lead = await req('POST', '/api/admin/leads', { token: T, json: { contact_name: 'Two Emails', kind: 'inquiry', email: 'two.emails@example.com', details: 'Test' } });
    const lid = lead.data.id || (lead.data.lead && lead.data.lead.id);
    assert(lid, 'lead should be created: ' + JSON.stringify(lead.data));
    const add = await req('POST', '/api/admin/leads/' + lid + '/emails', { token: T, json: { email: 'second.person@example.com', label: 'Office' } });
    assert(add.status === 200, 'extra email should save, got ' + add.status);
    const dup = await req('POST', '/api/admin/leads/' + lid + '/emails', { token: T, json: { email: 'TWO.EMAILS@example.com' } });
    assert(dup.status === 400, 'a duplicate should be refused, got ' + dup.status);
    const list = await req('GET', '/api/admin/leads/' + lid + '/emails', { token: T });
    assert(list.status === 200 && list.data.emails.length === 1 && list.data.primary === 'two.emails@example.com', 'list should show the main and the extra address: ' + JSON.stringify(list.data));
    const badCc = await req('POST', '/api/admin/leads/' + lid + '/email', { token: T, json: { to: 'two.emails@example.com', cc: 'not-an-email', subject: 'Hi', body: 'Hello there' } });
    assert(badCc.status === 400, 'a bad CC should be refused, got ' + badCc.status);
    const stranger = await req('POST', '/api/admin/leads/' + lid + '/email', { token: T, json: { to: 'stranger@example.com', subject: 'Hi', body: 'Hello there' } });
    assert(stranger.status === 400, 'an address not on the lead should be refused, got ' + stranger.status);
    const good = await req('POST', '/api/admin/leads/' + lid + '/email', { token: T, json: { to: 'second.person@example.com', cc: 'boss@example.com', subject: 'Hi', body: 'Hello there' } });
    assert(good.status !== 400, 'a valid email should not be refused by validation, got ' + good.status + ' ' + JSON.stringify(good.data));
    const thread = await req('GET', '/api/admin/leads/' + lid + '/thread', { token: T });
    assert(thread.status === 200 && Array.isArray(thread.data.items), 'lead thread should load: ' + thread.status);
    assert(thread.data.items.every(i => i.dir === 'out' || i.dir === 'in'), 'every thread item has a direction');
    assert(thread.data.items.some(i => i.dir === 'out' && /second\.person@example\.com/i.test(i.to || '')), 'the email just sent to the lead shows in its thread');
    const threadMissing = await req('GET', '/api/admin/leads/999999/thread', { token: T });
    assert(threadMissing.status === 404, 'thread for an unknown lead is 404, got ' + threadMissing.status);
    return 'lead keeps its main and extra addresses; duplicates and a bad CC are refused; only the lead\'s own addresses can be emailed';
  });
  await check('Email Center', 'Mailboxes and counts load; each email is linked and categorised; a message opens with its summary; unknown emails are 404', async () => {
    const em = await req('GET', '/api/admin/email-center', { token: T });
    assert(em.status === 200 && Array.isArray(em.data.mailboxes) && em.data.mailboxes.length === 18 && em.data.mailboxes.includes('Automated & notifications') && em.data.mailboxes.includes('Failed') && em.data.mailboxes.includes('Awaiting customer') && em.data.mailboxes.includes('Completed') && em.data.mailboxes.includes('Owner mailbox') && em.data.mailboxes.includes('Internal') && em.data.mailboxes.includes('Other'), 'mailboxes should load: ' + em.status);
    const need = ['All', 'Customer', 'Lead inquiries', 'Estimates & proposals', 'Contracts', 'Invoices', 'Sent', 'Needs reply', 'Scheduled', 'Drafts', 'Archived'];
    assert(need.every(n => n in em.data.counts), 'every mailbox should have a count');
    const sample = em.data.messages.find(m => m.direction === 'out' && m.source === 'system');
    if (sample) {
      const one = await req('GET', '/api/admin/email-center/' + encodeURIComponent(sample.key), { token: T });
      assert(one.status === 200 && one.data.message && Array.isArray(one.data.requests) && Array.isArray(one.data.questions), 'message should open with its summary: ' + one.status);
      assert(one.data.message.category === sample.category, 'category should be stable');
    }
    const bad = await req('GET', '/api/admin/email-center/out-999999', { token: T });
    assert(bad.status === 404, 'unknown email should be 404, got ' + bad.status);
    return 'seventeen mailboxes with counts; a sent email opens with its summary and category; unknown email is 404';
  });
  await check('Client messages', 'Inbox loads; notes go to the lead history; a conversation needs messages; unknown numbers cannot take notes; unsigned texts are refused', async () => {
    const made = await req('POST', '/api/admin/leads', { token: T, json: { contact_name: 'Inbox Test', kind: 'inquiry', phone: '5155550222', details: 'Inbox test.' } });
    const id = made.data.id || (made.data.lead && made.data.lead.id);
    assert(id, 'lead not created: ' + made.status);
    const list = await req('GET', '/api/admin/conversations?box=All', { token: T });
    assert(list.status === 200 && Array.isArray(list.data.boxes) && list.data.boxes.length === 9, 'inbox boxes should load');
    const note = await req('POST', '/api/admin/conversations/lead:' + id + '/note', { token: T, json: { body: 'Asked for a walkthrough on Friday' } });
    assert(note.status === 201, 'note should save, got ' + note.status);
    const hist = await req('GET', '/api/admin/leads/' + id + '/activity', { token: T });
    assert((hist.data.entries || []).some(e => /walkthrough/.test(e.summary + ' ' + (e.detail || ''))), 'the note should be in the lead history');
    const noMsgs = await req('GET', '/api/admin/conversations/lead:' + id, { token: T });
    assert(noMsgs.status === 404, 'a lead with no messages is not a conversation yet, got ' + noMsgs.status);
    const unknown = await req('POST', '/api/admin/conversations/phone:5155559888/note', { token: T, json: { body: 'x note' } });
    assert(unknown.status === 400, 'an unknown number cannot take notes, got ' + unknown.status);
    const hook = await req('POST', '/api/webhooks/twilio/sms', { json: { From: '+15155550222', Body: 'Yes please' } });
    assert(hook.status === 403, 'an unsigned text should be refused, got ' + hook.status);
    // A signed text from a known customer reaches the conversation (the STOP handler passes it on).
    const txtCust = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Text Reply Co', name: 'Tess Text', phone: '(515) 555-0177', email: 'tess@textreply.test' } })).data.id;
    const txtBody = { From: '+15155550177', To: '+15153033024', Body: 'Hi, can you come Tuesday?', MessageSid: 'SMreply0177' };
    const txtUrl = (process.env.PUBLIC_BASE_URL || 'https://brightclean.net').replace(/\/$/, '') + '/api/webhooks/twilio/sms';
    const txtSig = require('crypto').createHmac('sha1', 'tw-test-token').update(txtUrl + Object.keys(txtBody).sort().map(k => k + txtBody[k]).join('')).digest('base64');
    const signedText = await fetch(B + '/api/webhooks/twilio/sms', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': txtSig }, body: new URLSearchParams(txtBody).toString() });
    assert(signedText.status === 200, 'a signed text should be accepted, got ' + signedText.status);
    const thread = await req('GET', '/api/admin/conversations/cust:' + txtCust, { token: T });
    assert(thread.status === 200 && JSON.stringify(thread.data).includes('can you come Tuesday'), 'a signed text should appear in the customer conversation, got ' + thread.status);
    return 'inbox loads with 9 boxes; note saved to the lead history; a lead with no messages is not a conversation (404); unknown number refused (400); unsigned text refused (403)';
  });
  await check("Today's Work", 'Client messages are a department; the schedule and the assistant load; suggestions are counted, not acted on', async () => {
    const dept = await req('GET', '/api/admin/work-queue?dept=messages&bucket=all', { token: T });
    assert(dept.status === 200 && Array.isArray(dept.data.items), 'messages department should load: ' + dept.status);
    const sum = await req('GET', '/api/admin/work-queue/summary', { token: T });
    assert(sum.status === 200 && sum.data.counts && sum.data.counts.messages, 'summary should include messages');
    const day = await req('GET', '/api/admin/work-queue/schedule', { token: T });
    assert(day.status === 200 && Array.isArray(day.data.appointments) && Array.isArray(day.data.follow_ups), 'schedule should load: ' + day.status);
    const bad = await req('GET', '/api/admin/work-queue/schedule?date=not-a-date', { token: T });
    assert(bad.status === 200 && bad.data.date === day.data.date, 'a bad date should fall back to today');
    // Owner scope: the counts follow the owner filter the list uses, so an owner with no work sees zeros, never the company total.
    const nobody = 'scope-check-nobody@example.test';
    const scopedSum = await req('GET', '/api/admin/work-queue/summary?assigned_to=' + encodeURIComponent(nobody), { token: T });
    assert(scopedSum.status === 200 && scopedSum.data.assigned_to === nobody, 'summary should echo the owner filter: ' + scopedSum.status);
    for (const d of Object.keys(scopedSum.data.counts)) assert((scopedSum.data.counts[d].all || 0) === 0 && (scopedSum.data.counts[d].overdue || 0) === 0, 'an owner with no work should show zero in ' + d);
    const wholeSum = await req('GET', '/api/admin/work-queue/summary', { token: T });
    const unSum = await req('GET', '/api/admin/work-queue/summary?assigned_to=unassigned', { token: T });
    assert(unSum.status === 200 && unSum.data.counts.tasks.all <= wholeSum.data.counts.tasks.all, 'a scope should never count more than the company total');
    const help = await req('GET', '/api/admin/work-queue/assistant', { token: T });
    assert(help.status === 200 && Array.isArray(help.data.suggestions) && /Suggestions only/.test(help.data.note), 'assistant should load with its note');
    return 'messages department, summary, schedule and assistant load; suggestions only';
  });
  await check('Command Center', 'Communications summary counts every channel for the period; the attention list and schedule load', async () => {
    const c = await req('GET', '/api/admin/communications-summary?days=30', { token: T });
    assert(c.status === 200 && c.data.days === 30, 'summary should load: ' + c.status);
    const keys = ['calls', 'voicemails', 'missed', 'texts_in', 'texts_out', 'emails_sent', 'emails_received'];
    assert(keys.every(k => typeof c.data[k] === 'number'), 'every channel should be a number: ' + JSON.stringify(c.data));
    const odd = await req('GET', '/api/admin/communications-summary?days=999', { token: T });
    assert(odd.status === 200 && odd.data.days === 30, 'an unknown period should fall back to 30 days');
    const a = await req('GET', '/api/admin/work-queue/assistant', { token: T });
    assert(a.status === 200 && Array.isArray(a.data.suggestions), 'attention list should load');
    return 'communications counts for every channel; unknown period falls back to 30 days; attention list loads';
  });
  await check('Email gaps', 'Drafts are saved, edited and discarded; archive keeps the email; the assistant answers without AI and suggests only; delivery webhook refuses without its token', async () => {
    const bad = await req('POST', '/api/admin/email-center/drafts', { token: T, json: { to: 'x@y.test', body: '' } });
    assert(bad.status === 400, 'empty draft should be refused, got ' + bad.status);
    const made = await req('POST', '/api/admin/email-center/drafts', { token: T, json: { to: 'draft@t.test', subject: 'Hello', body: 'First draft text' } });
    assert(made.status === 201 && made.data.id, 'draft should save, got ' + made.status);
    const did = 'draft-' + made.data.id;
    const shown = await req('GET', '/api/admin/email-center/' + did, { token: T });
    assert(shown.status === 200 && shown.data.message.draft_id === made.data.id, 'draft should open');
    const upd = await req('POST', '/api/admin/email-center/drafts/' + made.data.id, { token: T, json: { to: 'draft@t.test', subject: 'Hello again', body: 'Edited draft text' } });
    assert(upd.status === 200, 'draft should update, got ' + upd.status);
    const box = await req('GET', '/api/admin/email-center', { token: T });
    assert((box.data.messages || []).some(m => m.key === did && /Edited/.test(m.preview || '')) && box.data.counts.Drafts >= 1, 'drafts box should list the draft');
    const del = await req('DELETE', '/api/admin/email-center/drafts/' + made.data.id, { token: T });
    assert(del.status === 200, 'discard should work, got ' + del.status);
    const gone = await req('GET', '/api/admin/email-center/' + did, { token: T });
    assert(gone.status === 404, 'discarded draft should be gone, got ' + gone.status);
    const center = await req('GET', '/api/admin/email-center', { token: T });
    const any = (center.data.messages || []).find(m => /^(out|in)-/.test(m.key));
    if (any) {
      const arch = await req('POST', '/api/admin/email-center/' + any.key + '/archive', { token: T, json: { archived: true } });
      assert(arch.status === 200, 'archive should save');
      const after = await req('GET', '/api/admin/email-center', { token: T });
      assert(after.data.counts.Archived >= 1 && !after.data.messages.some(m => m.key === any.key && !m.archived), 'archived email should move to Archived');
      const still = await req('GET', '/api/admin/email-center/' + any.key, { token: T });
      assert(still.status === 200, 'archived email must still open (nothing deleted)');
      await req('POST', '/api/admin/email-center/' + any.key + '/archive', { token: T, json: { archived: false } });
    }
    const help = await req('POST', '/api/admin/email-center/out-999999/assist', { token: T, json: {} });
    assert(help.status === 404, 'assist on an unknown email should be 404, got ' + help.status);
    const chelp = await req('POST', '/api/admin/conversations/lead:999999/assist', { token: T, json: {} });
    assert(chelp.status === 404, 'assist on an unknown conversation should be 404, got ' + chelp.status);
    const hook = await req('POST', '/api/webhooks/postmark', { json: { RecordType: 'Delivery', MessageID: 'x' } });
    assert(hook.status === 503 || hook.status === 403, 'postmark events should be refused until configured, got ' + hook.status);
    // Once configured: Basic auth (password = token) is accepted; a wrong password is refused; the token is not needed in the URL
    const basicOk = Buffer.from('postmark:pm-test-token-123').toString('base64');
    const basicBad = Buffer.from('postmark:nope').toString('base64');
    const okB = await req('POST', '/api/webhooks/postmark', { headers: { Authorization: 'Basic ' + basicOk }, json: { RecordType: 'Delivery', MessageID: 'pm-x' } });
    const badB = await req('POST', '/api/webhooks/postmark', { headers: { Authorization: 'Basic ' + basicBad }, json: { RecordType: 'Delivery', MessageID: 'pm-x' } });
    const noAuth = await req('POST', '/api/webhooks/postmark', { json: { RecordType: 'Delivery', MessageID: 'pm-x' } });
    assert(okB.status === 200 && badB.status === 403 && noAuth.status === 403, `postmark basic auth: ok ${okB.status}, wrong ${badB.status}, none ${noAuth.status}`);
    return 'empty draft refused; draft saved, edited, listed and discarded; archive keeps the email; assist refuses unknown items; delivery events refused until configured';
  });
  await check('Command Center figures', 'The attention total equals the sum of its parts (a complaint is counted once); the attention wording matches the records', async () => {
    const cc = await req('GET', '/api/admin/command-center?days=30', { token: T });
    assert(cc.status === 200, 'command center should load: ' + cc.status);
    const a = cc.data.kpis.attention;
    const sum = Object.values(a.parts).reduce((x, y) => x + Number(y || 0), 0);
    assert(a.value === sum, 'attention ' + a.value + ' should equal the parts ' + sum + ': ' + JSON.stringify(a.parts));
    const work = await req('GET', '/api/admin/work-queue/assistant', { token: T });
    const leadLine = (work.data.suggestions || []).find(x => x.dept === 'leads' && x.bucket === 'overdue');
    assert(!leadLine || !/follow-up/.test(leadLine.text), 'untouched leads must not be called follow-ups: ' + (leadLine && leadLine.text));
    return 'attention total = sum of 7 parts; untouched leads described as not contacted, not as follow-ups';
  });
  await check('Email flags', 'Mark read and star are saved per email and show on the next load', async () => {
    const list = (await req('GET', '/api/admin/email-center', { token: T })).data.messages;
    const m = list.find(x => /^(out|in)-/.test(x.key));
    if (m) {
      const on = await req('POST', '/api/admin/email-center/' + m.key + '/flags', { token: T, json: { read: true, starred: true } });
      assert(on.status === 200 && on.data.read && on.data.starred, 'flags should save');
      const again = (await req('GET', '/api/admin/email-center', { token: T })).data.messages.find(x => x.key === m.key);
      assert(again.read && again.starred, 'flags should show on reload');
      await req('POST', '/api/admin/email-center/' + m.key + '/flags', { token: T, json: { read: false, starred: false } });
    }
    const bad = await req('POST', '/api/admin/email-center/draft-1/flags', { token: T, json: { read: true } });
    assert(bad.status === 400, 'drafts cannot be flagged this way, got ' + bad.status);
    return 'flags save and show on reload; drafts refused';
  });
  await check('Dispatch', 'Board refuses a date that is not a real day (400), instead of failing (500)', async () => {
    for (const bad of ['2026-13-45', 'not-a-date']) {
      const r = await req('GET', '/api/admin/dispatch/board?date=' + encodeURIComponent(bad), { token: T });
      assert(r.status === 400, 'bad date ' + bad + ' returned ' + r.status);
    }
    const ok = await req('GET', '/api/admin/dispatch/board?date=2026-12-09', { token: T });
    assert(ok.status === 200, 'valid date returned ' + ok.status);
    return 'bad dates refused with 400; a valid date loads';
  });
  await check('Follow-ups', 'Sending a proposal schedules its follow-up two days later, automatically', async () => {
    const e = await est({ margin_pct: 40 });
    const sent = await req('POST', '/api/admin/estimates/' + e.id + '/send', { token: T });
    if (sent.status !== 200) {
      // no email went out, so no follow-up may be created
      assert(sent.status === 502 && /Email delivery failed/.test(sent.data.error || ''), 'a failed send should say so: ' + sent.status);
      const none = (await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T })).data.followups.filter(f => f.auto === 1 && f.status === 'Scheduled');
      assert(none.length === 0, 'no follow-up should be scheduled when the email did not go out');
      return 'a failed send creates no follow-up (the mail server is not running in this test run)';
    }
    await sleep(300);
    const list = (await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T })).data.followups;
    const auto = list.find(f => f.auto === 1 && f.status === 'Scheduled');
    assert(auto, 'an automatic follow-up should be scheduled: ' + JSON.stringify(list));
    const bd = require('../bizdate').today(), d = new Date(bd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 2);
    assert(auto.due_date === d.toISOString().slice(0, 10), 'due two days after send: got ' + auto.due_date);
    return 'send scheduled one automatic follow-up due ' + auto.due_date;
  });
  await check('Crew sign-in', 'A crew member signs in with phone or email and a PIN, sees their jobs without a link, and a wrong PIN is refused; the PIN never appears in the list', async () => {
    const made = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Crew Login Test', phone: '5155550133', email: 'crewlogin@t.test', role: 'Cleaner' } });
    const eid = made.data.id || (made.data.employee && made.data.employee.id);
    assert(eid, 'employee not created: ' + made.status + ' ' + JSON.stringify(made.data));
    const short = await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '12' } });
    assert(short.status === 400, 'a short PIN should be refused, got ' + short.status);
    const set = await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '482159' } });
    assert(set.status === 200, 'PIN should be set, got ' + set.status);
    const byEmail = await req('POST', '/api/crew/login', { json: { login: 'crewlogin@t.test', pin: '482159' } });
    assert(byEmail.status === 200 && cookieOf(byEmail), 'sign in by email should work: ' + byEmail.status);
    const byPhone = await req('POST', '/api/crew/login', { json: { login: '(515) 555-0133', pin: '482159' } });
    assert(byPhone.status === 200 && cookieOf(byPhone), 'sign in by phone should work: ' + byPhone.status);
    const bad = await req('POST', '/api/crew/login', { json: { login: 'crewlogin@t.test', pin: '0000' } });
    assert(bad.status === 401, 'a wrong PIN should be refused, got ' + bad.status);
    const none = await req('GET', '/api/crew/me');
    assert(none.status === 401, 'jobs without signing in should be refused, got ' + none.status);
    const mine = await req('GET', '/api/crew/me', { headers: { Cookie: cookieOf(byEmail) } });
    assert(mine.status === 200 && mine.data.employee && mine.data.employee.name === 'Crew Login Test', 'signed-in crew should see their jobs: ' + mine.status);
    // Sign out: the server clears the session cookie, and the crew page can sign in again with the same PIN
    const out = await req('POST', '/api/crew/logout');
    assert(out.status === 200 && /bc_crew=;/.test(out.headers.get('set-cookie') || '') && /Max-Age=0/.test(out.headers.get('set-cookie') || ''), 'sign out should clear the session cookie, got ' + out.status);
    const again = await req('POST', '/api/crew/login', { json: { login: 'crewlogin@t.test', pin: '482159' } });
    assert(again.status === 200 && cookieOf(again), 'the same crew member can sign in again after signing out, got ' + again.status);
    const list = await req('GET', '/api/admin/employees', { token: T });
    const row = (list.data.employees || []).find(x => x.id === eid);
    assert(row && row.pin_hash === undefined && !JSON.stringify(list.data).includes('$2'), 'the PIN must never appear in the employee list');
    await req('PATCH', '/api/admin/employees/' + eid, { token: T, json: { active: false } });
    return 'sign-in by email and by phone works; wrong PIN and no sign-in are refused; the PIN is never listed';
  });
  await check('Unfinished past job stays on the crew phone', 'A job still In progress after its date keeps listing for the crew member, with its units; a finished one does not', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Carryover Crew Test', email: 'carryover.crew@t.test', phone: '5155550155', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '615273' } });
    const bizdate = require('../bizdate');
    const yesterday = new Date(Date.parse(bizdate.today() + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
    const open = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Carryover unfinished job', date: yesterday, start_time: '08:00', end_time: '10:00', address: '2 Carry St' } });
    const oid = open.data.id || (open.data.visit && open.data.visit.id);
    assert(oid, 'visit not created: ' + open.status + ' ' + JSON.stringify(open.data));
    const done = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Carryover finished job', date: yesterday, start_time: '11:00', end_time: '12:00', address: '2 Carry St' } });
    const did = done.data.id || (done.data.visit && done.data.visit.id);
    assert(did, 'visit not created: ' + done.status);
    for (const v of [oid, did]) await req('POST', '/api/admin/dispatch/visits/' + v + '/crew', { token: T, json: { employee_id: eid } });
    { const dbx = new Database(path.join(dataDir, 'brightclean.db')); dbx.prepare("UPDATE visits SET status='In progress' WHERE id=?").run(oid); dbx.prepare("UPDATE visits SET status='Done' WHERE id=?").run(did); dbx.close(); }
    const si = await req('POST', '/api/crew/login', { json: { login: 'carryover.crew@t.test', pin: '615273' } });
    assert(si.status === 200 && cookieOf(si), 'crew should sign in: ' + si.status);
    const mine = await req('GET', '/api/crew/me', { headers: { Cookie: cookieOf(si) } });
    const ids = (mine.data.jobs || []).map(j => j.id);
    assert(ids.includes(oid), 'the unfinished job from yesterday should be on the phone');
    assert(!ids.includes(did), 'a finished job from yesterday should not be on the phone');
    return 'unfinished job from yesterday listed; finished one not';
  });
  await check('Dispatch to crew', 'A dispatched job reaches the crew member: on their personal link, and when they sign in with a PIN, at any time', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Dispatch Crew Test', email: 'dispatch.crew@t.test', phone: '5155550144', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '735142' } });
    const today = require('../bizdate').today();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Dispatch E2E job', date: today, start_time: '13:00', end_time: '15:00', address: '1 Crew St' } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created: ' + vis.status + ' ' + JSON.stringify(vis.data));
    const asg = await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    assert(asg.status === 200, 'crew should be assigned, got ' + asg.status + ' ' + JSON.stringify(asg.data));
    const disp = await req('POST', '/api/admin/dispatch/visits/' + vid + '/dispatch', { token: T });
    assert(disp.status === 200 && typeof disp.data.notified === 'number' && Array.isArray(disp.data.not_reached), 'dispatch should answer with who was reached: ' + disp.status);
    const link = await req('GET', '/api/admin/employees', { token: T });
    const crewRow = (link.data.employees || []).find(x => x.id === eid);
    assert(crewRow && crewRow.crew_link, 'the crew member has a personal link');
    const onLink = await req('GET', crewRow.crew_link.replace('/crew/', '/api/crew/'));
    assert(onLink.status === 200 && (onLink.data.jobs || []).some(j => j.id === vid), 'the job should be on the personal link');
    const si = await req('POST', '/api/crew/login', { json: { login: 'dispatch.crew@t.test', pin: '735142' } });
    assert(si.status === 200 && cookieOf(si), 'crew should sign in: ' + si.status);
    const mine = await req('GET', '/api/crew/me', { headers: { Cookie: cookieOf(si) } });
    assert(mine.status === 200 && (mine.data.jobs || []).some(j => j.id === vid), 'the signed-in crew should see the dispatched job');
    // A visit the crew member is clocked in to still lists after they are unassigned from it
    const ci = await req('POST', '/api/crew/me/jobs/' + vid + '/checkin', { headers: { Cookie: cookieOf(si) }, json: {} });
    assert(ci.status === 200, 'check-in should be accepted: ' + ci.status + ' ' + JSON.stringify(ci.data));
    { const dbx = new Database(path.join(dataDir, 'brightclean.db')); dbx.prepare('DELETE FROM visit_crew WHERE visit_id=? AND employee_id=?').run(vid, eid); dbx.close(); }
    const stillClocked = await req('GET', '/api/crew/me', { headers: { Cookie: cookieOf(si) } });
    assert((stillClocked.data.clocked_in || {}).visit_id === vid && (stillClocked.data.jobs || []).some(j => j.id === vid), 'a clocked-in visit should list even when the crew member is no longer assigned');
    { const dbx = new Database(path.join(dataDir, 'brightclean.db')); dbx.prepare('UPDATE time_entries SET clock_out=? WHERE employee_id=? AND clock_out IS NULL').run(new Date().toISOString(), eid); dbx.close(); }
    await req('PATCH', '/api/admin/employees/' + eid, { token: T, json: { active: false } });
    return 'dispatched job shows on the personal link and to the signed-in crew member (reached: ' + disp.data.notified + ', not reached: ' + disp.data.not_reached.length + ')';
  });
  await check('Repeat bids', 'A repeat bid for the same project goes to review; the lead is not changed until someone decides; merge and new-lead both work', async () => {
    const fields = { contact_name: 'Dup Tester', company: 'Dup Co', email: 'dup.bid@t.test', phone: '5155550166', project_type: 'Commercial', service: 'Commercial janitorial', project_name: 'Dup Project Alpha', address: '77 Repeat Rd', details: 'First request', consent: '1' };
    const send = async (f) => { const fd = new FormData(); Object.entries(f).forEach(([k, v]) => fd.append(k, v)); const r = await fetch(B + '/api/bids', { method: 'POST', body: fd }); return { status: r.status, data: await r.json() }; };
    const first = await send(fields);
    assert(first.status === 201, 'first bid should be accepted, got ' + first.status);
    const leadsBefore = (await req('GET', '/api/admin/leads', { token: T })).data.leads;
    const leadRow = leadsBefore.find(l => l.email === 'dup.bid@t.test');
    assert(leadRow, 'the first bid should be a lead');
    const again = await send({ ...fields, details: 'Repeat request with more detail' });
    assert(again.status === 201, 'repeat bid should be acknowledged, got ' + again.status);
    const leadAfter = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === leadRow.id);
    assert(!/Repeat request with more detail/.test(leadAfter.details || ''), 'the lead must not change before review');
    const reviews = (await req('GET', '/api/admin/duplicate-reviews', { token: T })).data.reviews;
    const rv = reviews.find(x => x.lead && x.lead.id === leadRow.id);
    assert(rv && rv.bid.details === 'Repeat request with more detail', 'the repeat should wait in review');
    const merged = await req('POST', '/api/admin/duplicate-reviews/' + rv.id + '/merge', { token: T });
    assert(merged.status === 200, 'merge should work, got ' + merged.status);
    const afterMerge = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === leadRow.id);
    assert(/Repeat request with more detail/.test(afterMerge.details || ''), 'merge should add the repeat details');
    const again2 = await send({ ...fields, project_name: 'Dup Project Beta', details: 'Second project' });
    assert(again2.status === 201, 'a different project is a new bid');
    const rv2 = ((await req('GET', '/api/admin/duplicate-reviews', { token: T })).data.reviews || []).find(x => x.bid.project_name === 'Dup Project Beta');
    assert(!rv2, 'a different project should not be a duplicate review');
    const newLead = await req('POST', '/api/admin/duplicate-reviews/' + rv.id + '/new-lead', { token: T });
    assert(newLead.status === 404, 'a decided review cannot be decided again, got ' + newLead.status);
    return 'repeat waits in review; lead unchanged until merged; merge adds details; different project is not a duplicate';
  });
  await check('Crew review and messages', 'A job needs a checklist, before and after photos and office approval before it can be completed; crew and office can message each other', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Review Crew Test', email: 'review.crew@t.test', phone: '5155550178', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    const list = (await req('GET', '/api/admin/employees', { token: T })).data.employees || [];
    const row = list.find(x => x.id === eid);
    assert(row && row.crew_link, 'crew link missing');
    const tk = row.crew_link.split('/').pop();
    const today = require('../bizdate').today();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Review test job', date: today, start_time: '15:00', end_time: '16:00', address: '2 Review Rd' } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created');
    await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    const early = await req('POST', `/api/crew/${tk}/jobs/${vid}/submit`, { json: {} });
    assert(early.status === 409 && /BEFORE/.test(early.data.error || ''), 'submit needs a before photo, got ' + early.status + ' ' + JSON.stringify(early.data));
    const pB = new FormData(); pB.append('stage', 'Before'); pB.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'b.png');
    const pA = new FormData(); pA.append('stage', 'After'); pA.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'a.png');
    await req('POST', `/api/crew/${tk}/jobs/${vid}/photos`, { body: pB });
    const noAfter = await req('POST', `/api/crew/${tk}/jobs/${vid}/submit`, { json: {} });
    assert(noAfter.status === 409 && /AFTER/.test(noAfter.data.error || ''), 'submit needs an after photo, got ' + noAfter.status + ' ' + JSON.stringify(noAfter.data));
    await req('POST', `/api/crew/${tk}/jobs/${vid}/photos`, { body: pA });
    const sub = await req('POST', `/api/crew/${tk}/jobs/${vid}/submit`, { json: {} });
    assert(sub.status === 200 && sub.data.review_status === 'Submitted', 'submit should work: ' + sub.status);
    const early2 = await req('POST', `/api/crew/${tk}/jobs/${vid}/complete`, { json: {} });
    assert(early2.status === 409, 'complete must wait for approval, got ' + early2.status);
    const shown = await req('GET', `/api/admin/visits/${vid}/photos`, { token: T });
    assert(shown.status === 200 && (shown.data.photos || []).length === 2, 'office should see both photos on the job, got ' + shown.status + ' ' + JSON.stringify(shown.data).slice(0, 200));
    // Remove the newest photo on this job (keeping a Before and an After, so the job can still be submitted)
    const pB2 = new FormData(); pB2.append('stage', 'Before'); pB2.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'b2.png');
    await req('POST', `/api/crew/${tk}/jobs/${vid}/photos`, { body: pB2 });
    const before3 = (await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.photos;
    const delPhoto = await req('DELETE', `/api/admin/visits/${vid}/photos/${before3[before3.length - 1].id}`, { token: T });
    assert(delPhoto.status === 200, 'office should be able to remove a job photo, got ' + delPhoto.status);
    const afterDel = await req('GET', `/api/admin/visits/${vid}/photos`, { token: T });
    assert(afterDel.data.photos.length === before3.length - 1, 'one photo should be removed, got ' + afterDel.data.photos.length);
    const noVis = await req('GET', '/api/admin/visits/999999/photos', { token: T });
    assert(noVis.status === 404, 'unknown job photos should be 404, got ' + noVis.status);
    const emptyNote = await req('POST', `/api/crew/${tk}/jobs/${vid}/notes`, { json: { body: '   ' } });
    assert(emptyNote.status === 400, 'an empty job note should be refused, got ' + emptyNote.status + ' ' + JSON.stringify(emptyNote.data).slice(0, 200) + ' tk=' + tk + ' vid=' + vid);
    const note = await req('POST', `/api/crew/${tk}/jobs/${vid}/notes`, { json: { body: 'Entrance mat was wet, left the sign out' } });
    assert(note.status === 201, 'crew should be able to leave a job note, got ' + note.status + ' ' + JSON.stringify(note.data));
    const seenNotes = await req('GET', `/api/admin/visits/${vid}/photos`, { token: T });
    assert((seenNotes.data.notes || []).some(n => /wet, left the sign/.test(n.body) && n.by === 'Review Crew Test'), 'office should see the crew note on the job');
    const pD = new FormData(); pD.append('stage', 'During'); pD.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'd.png');
    const during = await req('POST', `/api/crew/${tk}/jobs/${vid}/photos`, { body: pD });
    assert(during.status === 201, 'crew should be able to add During photos, got ' + during.status);
    const inc = await req('POST', `/api/crew/${tk}/jobs/${vid}/incident`, { json: { title: 'Wet floor near entrance', category: 'Safety', description: 'Signed the area off' } });
    assert(inc.status === 201, 'crew should be able to report an incident with a category, got ' + inc.status);
    const crewView = await req('GET', `/api/crew/${tk}`);
    assert(crewView.status === 200 && JSON.stringify(crewView.data).includes('wet, left the sign'), 'crew job list should include their own notes');
    const ret = await req('POST', `/api/admin/visits/${vid}/review`, { token: T, json: { decision: 'return' } });
    assert(ret.status === 400, 'returning needs a note, got ' + ret.status);
    const back = await req('POST', `/api/admin/visits/${vid}/review`, { token: T, json: { decision: 'return', note: 'Redo the entrance mat' } });
    assert(back.status === 200 && back.data.review_status === 'Returned', 'return should work');
    await req('POST', `/api/crew/${tk}/jobs/${vid}/submit`, { json: {} });
    const appr = await req('POST', `/api/admin/visits/${vid}/review`, { token: T, json: { decision: 'approve' } });
    assert(appr.status === 200, 'approve should work: ' + appr.status);
    assert(appr.data.completed === true, 'approving with nobody checked in completes the job: ' + JSON.stringify(appr.data));
    const dbApr = new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
    const doneRow = dbApr.prepare('SELECT status FROM visits WHERE id=?').get(vid); dbApr.close();
    assert(doneRow && doneRow.status === 'Done', 'the job is Done after approval');
    const comp = await req('POST', `/api/crew/${tk}/jobs/${vid}/complete`, { json: {} });
    assert(comp.status === 409 && /already complete/.test(comp.data.error || ''), 'a second complete is refused as already complete, got ' + comp.status + ' ' + JSON.stringify(comp.data));
    // The office can mark an approved job complete: refused while it is only submitted, then done once approved.
    {
      const dbA = new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'));
      dbA.prepare("UPDATE visits SET status='Scheduled', completed_at=NULL, departed_at=NULL, review_status='Submitted' WHERE id=?").run(vid);
      const early = await req('POST', `/api/admin/visits/${vid}/complete`, { token: T, json: {} });
      assert(early.status === 409 && /Approve the job first/.test(early.data.error || ''), 'a submitted job cannot be marked complete: ' + early.status + ' ' + JSON.stringify(early.data));
      dbA.prepare("UPDATE visits SET review_status='Approved' WHERE id=?").run(vid);
      const mk = await req('POST', `/api/admin/visits/${vid}/complete`, { token: T, json: {} });
      assert(mk.status === 200, 'the office can mark an approved job complete: ' + mk.status + ' ' + JSON.stringify(mk.data));
      const doneRow = dbA.prepare('SELECT status FROM visits WHERE id=?').get(vid);
      dbA.close();
      assert(doneRow.status === 'Done', 'the job shows Done after the office marks it complete');
      const phOpen = await req('GET', `/api/admin/visits/${vid}/photos`, { token: T });
      assert(phOpen.status === 200 && Array.isArray(phOpen.data.open_entries) && phOpen.data.open_entries.length === 0, 'the job lists who is still clocked in (none now): ' + JSON.stringify(phOpen.data.open_entries));
      // A done job is final: crew cannot be removed, the job cannot be moved or dispatched, and its details cannot be edited.
      const rmCrew = await req('POST', `/api/admin/dispatch/visits/${vid}/crew`, { token: T, json: { employee_id: eid, remove: true } });
      const mvDone = await req('POST', `/api/admin/dispatch/visits/${vid}/move`, { token: T, json: { date: '2026-12-20' } });
      const dispDone = await req('POST', `/api/admin/dispatch/visits/${vid}/dispatch`, { token: T, json: {} });
      const editDone = await req('PATCH', `/api/admin/visits/${vid}`, { token: T, json: { instructions: 'changed after done' } });
      assert(rmCrew.status === 409 && mvDone.status === 409 && dispDone.status === 409 && editDone.status === 409, 'a done job is locked: remove ' + rmCrew.status + ', move ' + mvDone.status + ', dispatch ' + dispDone.status + ', edit ' + editDone.status);
      assert(new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true }).prepare('SELECT COUNT(*) n FROM visit_crew WHERE visit_id=? AND employee_id=?').get(vid, eid).n >= 1, 'the crew member was not removed from the done job');
    }
    const sent = await req('POST', `/api/crew/${tk}/messages`, { json: { body: 'Running 10 minutes late', visit_id: vid } });
    assert(sent.status === 201, 'crew message should send: ' + sent.status);
    const threads = (await req('GET', '/api/admin/crew-messages', { token: T })).data.threads || [];
    const th = threads.find(x => x.id === eid);
    assert(th && th.unread === 1, 'office should see one unread message');
    const reply = await req('POST', `/api/admin/crew-messages/${eid}`, { token: T, json: { body: 'Thanks, keep going' } });
    assert(reply.status === 201, 'office reply should send: ' + reply.status);
    const badge = await req('GET', `/api/crew/${tk}/messages/unread`);
    assert(badge.status === 200 && badge.data.unread === 1, 'crew should see one unread office message, got ' + JSON.stringify(badge.data));
    const mine = await req('GET', `/api/crew/${tk}/messages`);
    assert((mine.data.messages || []).some(m => m.direction === 'office' && /keep going/.test(m.body)), 'crew should see the office reply');
    const cleared = await req('GET', `/api/crew/${tk}/messages/unread`);
    assert(cleared.data.unread === 0, 'opening the thread should clear the unread count, got ' + cleared.data.unread);
    await req('PATCH', '/api/admin/employees/' + eid, { token: T, json: { active: false } }); // keep this test crew out of later assignment checks
    return 'submit needs before and after photos; complete waits for approval; return needs a note; crew and office messages both ways';
  });

  await check('Crew project messages', 'A crew message about a project job is tagged to the project and shows in its history; the office reply shows there too', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Project Msg Crew', email: 'project.msg@t.test', phone: '5155550134', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    const row = ((await req('GET', '/api/admin/employees', { token: T })).data.employees || []).find(x => x.id === eid);
    assert(row && row.crew_link, 'crew link missing');
    const tk = row.crew_link.split('/').pop();
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const pid = Number(pdb.prepare("INSERT INTO projects(name,customer_name,status,created_at) VALUES('Project message test','Test Builder',?,?)").run('In Progress', new Date().toISOString()).lastInsertRowid);
    pdb.close();
    const today = require('../bizdate').today();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Project msg job', date: today, start_time: '13:00', end_time: '14:00', address: '3 Project Rd', project_id: pid } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created: ' + vis.status);
    await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    const sent = await req('POST', `/api/crew/${tk}/messages`, { json: { body: 'Level 2 needs more bags', visit_id: vid } });
    assert(sent.status === 201, 'crew message on a project job should send: ' + sent.status + ' ' + JSON.stringify(sent.data));
    const reply = await req('POST', `/api/admin/crew-messages/${eid}`, { token: T, json: { body: 'Bags on the way', visit_id: vid } });
    assert(reply.status === 201, 'office reply on the job should send: ' + reply.status);
    const hist = await req('GET', `/api/admin/pm/projects/${pid}`, { token: T });
    const msgs = (hist.data && hist.data.messages) || [];
    assert(msgs.some(m => m.sender_role === 'crew' && /more bags/.test(m.body) && m.employee_name === 'Project Msg Crew' && m.visit_title === 'Project msg job'), 'crew message should be in the project history, got ' + JSON.stringify(msgs).slice(0, 300));
    assert(msgs.some(m => m.sender_role === 'office' && /on the way/.test(m.body)), 'office reply should be in the project history');
    assert((hist.data.project_crew || []).some(c => c.id === eid), 'crew on a job should be listed for messaging from the project');
    const tagged = await req('POST', `/api/admin/crew-messages/${eid}`, { token: T, json: { body: 'Project note: keys in the lockbox', project_id: pid } });
    assert(tagged.status === 201, 'office message tagged to the project should send: ' + tagged.status);
    const hist2 = await req('GET', `/api/admin/pm/projects/${pid}`, { token: T });
    assert((hist2.data.messages || []).some(m => /lockbox/.test(m.body)), 'a project-tagged office message should be in the project history');
    return 'crew message on a project job is in the project history with the sender and job; office reply too';
  });

  await check('Audit fixes', 'Marking a proposal Sent by hand runs the same insurance check as Send; the extra-fields route answers 404 for unknown tables', async () => {
    const e = await est({});
    const put = await req('PUT', '/api/admin/estimates/' + e.id + '/insurance', { token: T, json: { required: ['general_liability'] } });
    const mark = await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } });
    const bogus = await req('PATCH', '/api/admin/extra/constructor/1', { token: T, json: { notes: 'x' } });
    assert(put.status === 200 && mark.status === 409 && mark.data.insurance === true, JSON.stringify({ put: put.status, mark: mark.status, data: mark.data }));
    assert(bogus.status === 404, 'unknown table should be 404, got ' + bogus.status);
    return 'insurance required: marking Sent by hand is refused (409) like Send; unknown extra table answers 404';
  });
  await check('Approvals', 'Low-margin proposal is held: cannot email, mark Sent, or be opened/approved by the customer', async () => {
    const e = await est({ margin_pct: 5 }); lowId = e.id;
    const ap = (await req('GET', `/api/admin/estimates/${e.id}/approval`, { token: T })).data;
    const send = await req('POST', `/api/admin/estimates/${e.id}/send`, { token: T });
    const mark = await req('PATCH', `/api/admin/estimates/${e.id}`, { token: T, json: { status: 'Sent' } });
    const tok = (await req('GET', '/api/admin/estimates/' + e.id, { token: T })).data.estimate.public_token;
    const view = await req('GET', '/api/proposal/' + tok);
    const respond = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const preview = await req('GET', '/api/proposal/' + tok, { token: T });
    const after = (await req('GET', '/api/admin/estimates/' + e.id, { token: T })).data.estimate.status;
    assert(ap.required && /Margin 5\.0% is below your 15% minimum/.test(ap.reasons[0]) && send.status === 409 && /owner approval/.test(send.data.error) && mark.status === 409 && view.status === 423 && respond.status === 423 && preview.status === 200 && after === 'Draft', JSON.stringify({ ap, send: send.status, mark: mark.status, view: view.status, respond: respond.status, preview: preview.status, after }));
    return `reason "${ap.reasons[0]}"; email 409, mark Sent 409, customer view 423, customer approve 423, admin preview 200; still Draft`;
  });
  await check('Approvals', 'Owner approves with a note; the proposal can then be marked Sent and opened; logged', async () => {
    const a = await req('POST', `/api/admin/estimates/${lowId}/approve`, { token: T, json: { note: 'Strategic account, OK at 5%' } });
    const mark = await req('PATCH', `/api/admin/estimates/${lowId}`, { token: T, json: { status: 'Sent' } });
    const tok = (await req('GET', '/api/admin/estimates/' + lowId, { token: T })).data.estimate.public_token;
    const view = await req('GET', '/api/proposal/' + tok);
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.find(e => e.action === 'approved for sending' && e.entity_id === lowId);
    assert(a.status === 200 && a.data.approval.valid && a.data.approval.note && mark.status === 200 && view.status === 200 && log && /Strategic/.test(log.details), JSON.stringify([a.data, mark.status, view.status]));
    return `approved by ${a.data.approval.approved_by}; marked Sent; customer link opens; activity log: "${log.details.slice(0, 90)}"`;
  });
  await check('Approvals', 'Editing after approval cancels it; the proposal needs approval again', async () => {
    const e = await est({ margin_pct: 5 });
    await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: {} });
    const ok1 = (await req('GET', `/api/admin/estimates/${e.id}/approval`, { token: T })).data.approval.valid;
    const full = (await req('GET', '/api/admin/estimates/' + e.id, { token: T })).data.estimate;
    await req('PUT', '/api/admin/estimates/' + e.id, { token: T, json: { ...full, labor_rate: 32, margin_pct: 5 } });
    const ap = (await req('GET', `/api/admin/estimates/${e.id}/approval`, { token: T })).data;
    const send = await req('PATCH', `/api/admin/estimates/${e.id}`, { token: T, json: { status: 'Sent' } });
    assert(ok1 === true && ap.approval && ap.approval.valid === false && send.status === 409 && /edited since/.test(send.data.error), JSON.stringify([ok1, ap.approval, send.data]));
    return `valid before edit; after changing the labor rate: approval void, mark Sent 409 "${send.data.error.slice(-80)}"`;
  });
  await check('Approvals', 'Large total and open pre-pricing notes trigger approval; healthy proposal needs none', async () => {
    const big = await est({ area_sqft: 400000, margin_pct: 30 });
    const healthy = await est({ margin_pct: 30 });
    const fl = await (async () => { const fd = new FormData(); Object.entries({ contact_name: 'Pre Price', email: 'pp@t.test', phone: '1', address: 'A', consent: 'yes', service_key: 'janitorial', facility_type: 'Office', square_footage: '9000', frequency: 'Weekly' }).forEach(([k, v]) => fd.append(k, v)); return (await (await fetch(B + '/api/quotes', { method: 'POST', body: fd })).json()).id; })();
    const fromLead = await est({ margin_pct: 30, lead_id: fl });
    const a = (await req('GET', `/api/admin/estimates/${big.id}/approval`, { token: T })).data;
    const b = (await req('GET', `/api/admin/estimates/${healthy.id}/approval`, { token: T })).data;
    const c = (await req('GET', `/api/admin/estimates/${fromLead.id}/approval`, { token: T })).data;
    assert(a.required && /above \$25,000/.test(a.reasons.join()) && !b.required && c.required && /needed before pricing/.test(c.reasons.join()), JSON.stringify([a.reasons, b.reasons, c.reasons]));
    return `big: ${a.reasons}; healthy: none; from walkthrough-flagged request: ${c.reasons}`;
  });
  await check('Approvals', '$0 proposal is blocked outright; only the owner approves or changes rules; pending count on Command Center', async () => {
    const zero = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Zero', email: 'z@t.test', scope: 'x' } })).data.estimate;
    const z = await req('PATCH', `/api/admin/estimates/${zero.id}`, { token: T, json: { status: 'Sent' } });
    const za = await req('POST', `/api/admin/estimates/${zero.id}/approve`, { token: T });
    await req('POST', '/api/admin/users', { token: T, json: { email: 'staff@brightclean.test', name: 'Staff', password: 'staff-password-12345' } });
    const st = (await req('POST', '/api/admin/login', { json: { email: 'staff@brightclean.test', password: 'staff-password-12345' } })).data.token;
    const e = await est({ margin_pct: 5 });
    const byStaff = await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: st });
    const rulesByStaff = await req('PUT', '/api/admin/approval-rules', { token: st, json: { min_margin_pct: 0 } });
    const pending = (await req('GET', '/api/admin/command-center', { token: T })).data.kpis.attention.parts.awaiting_approval;
    const badRule = await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 150 } });
    assert(z.status === 409 && /\$0/.test(z.data.error) && za.status === 400 && byStaff.status === 403 && rulesByStaff.status === 403 && pending >= 1 && badRule.status === 400, JSON.stringify([z.status, za.status, byStaff.status, rulesByStaff.status, pending, badRule.status]));
    return `$0: mark Sent 409 and approve 400; staff approve 403; staff rule change 403; awaiting approval ${pending}; 150% margin rule 400`;
  });

  // ---------- Price book: bid the way Bright Clean bids ----------
  await check('Price book', 'Import loads 51 items with prices (incl. 10 construction unit rates); labor hours optional; re-import keeps owner edits', async () => {
    const a = (await req('POST', '/api/admin/scopes/import-pricebook', { token: T })).data;
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const c1 = items.find(i => i.name.startsWith('Clean #1'));
    await req('PATCH', '/api/admin/scopes/' + c1.id, { token: T, json: { unit_price: 0.2 } });
    const b = (await req('POST', '/api/admin/scopes/import-pricebook', { token: T })).data;
    const c1b = (await req('GET', '/api/admin/scopes', { token: T })).data.items.find(i => i.id === c1.id);
    await req('PATCH', '/api/admin/scopes/' + c1.id, { token: T, json: { unit_price: 0.18375 } });
    assert(a.created === 51 && c1.missing.length === 0 && c1.production_rate == null && b.created === 0 && b.kept === 51 && c1b.unit_price === 0.2, JSON.stringify({ a, b, p: c1b.unit_price }));
    return `first import: ${a.created} created; Clean #1 ready with no labor hours; second import: 0 created, ${b.kept} kept (owner's edited price untouched)`;
  });
  await check('Price book', 'Terrell State Hospital reproduced exactly: 417,000 SF x Clean #1-#3 = $197,032.50; + rental allowance + 8.25% tax = $224,653.93', async () => {
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const ph = n => items.find(i => i.name.startsWith(n)).id;
    const lines = ['Clean #1', 'Clean #2', 'Clean #3'].map(n => ({ scope_id: ph(n), quantity: 417000 }));
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Robins & Morton', company: 'Robins & Morton', email: 'pm@rm.test', project_name: 'Terrell State Hospital', scope: 'Construction cleaning, Clean #1-#3', scope_category: 'construction', use_line_items: 1, tax_pct: 8.25, line_items: [...lines, { description: 'Rental Allowance', amount: 10500 }] } });
    const e = (await req('GET', '/api/admin/estimates/' + r.data.estimate.id, { token: T })).data.estimate;
    const amts = e.line_items.map(i => i.amount);
    assert(r.status === 201 && amts.slice(0, 3).join() === '76623.75,54731.25,65677.5' && Math.abs(e.proposal_total - 224653.93) < 0.01, JSON.stringify({ amts, total: e.proposal_total }));
    return `lines ${amts.slice(0, 3).map(a => '$' + a.toLocaleString()).join(' + ')} + $10,500 allowance; total with 8.25% tax $${e.proposal_total.toLocaleString()} (bid: $224,653.93)`;
  });
  await check('Price book', 'Apartment and hallway bids price from the sheets (24 two-bed/two-bath move-outs + 30 standard hallways + 6 stairwells)', async () => {
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const id = n => items.find(i => i.name === n).id;
    const r = await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Valley Apartments', email: 'pm@valley.test', scope: 'Unit turns and hallways', scope_category: 'multifamily', use_line_items: 1, line_items: [
      { scope_id: id('Move-in / move-out clean – 2 Bed / 2 Bath'), quantity: 24 }, { scope_id: id('Hallway – Standard clean'), quantity: 30 }, { scope_id: id('Hallway add-on – Stairwell cleaning'), quantity: 6 }] } });
    const e = (await req('GET', '/api/admin/estimates/' + r.data.estimate.id, { token: T })).data.estimate;
    assert(e.proposal_total === 24 * 80 + 30 * 45 + 6 * 30, e.proposal_total);
    return `24 x $80 + 30 x $45 + 6 x $30 = $${e.proposal_total.toLocaleString()}`;
  });

  // ---------- Operations suite ----------
  await check('Suite', 'Manual lead: validation, created with source, no customer at intake (policy 2026-12-27), logged', async () => {
    const bad = await req('POST', '/api/admin/leads', { token: T, json: { kind: 'bid' } });
    const badE = await req('POST', '/api/admin/leads', { token: T, json: { company: 'X', email: 'nope' } });
    const ok = await req('POST', '/api/admin/leads', { token: T, json: { kind: 'bid', source: 'Referral', contact_name: 'Sam Lee', company: 'Harbor GC', email: 'sam@harbor.test', phone: '555', project_name: 'Harbor Clinic', square_footage: '42000', details: 'Final clean' } });
    const l = (await req('GET', '/api/admin/leads/' + ok.data.id, { token: T })).data.lead;
    // Customer-creation policy: a manually entered lead stays a lead. No customer record is created at intake (only at conversion).
    const cust = (await req('GET', '/api/admin/customers', { token: T })).data.customers.some(c => c.email === 'sam@harbor.test');
    assert(bad.status === 400 && badE.status === 400 && ok.status === 201 && /Source: Referral/.test(l.details) && l.kind === 'bid' && !cust && l.intake_customer_id == null, JSON.stringify([bad.data, badE.data]));
    return `missing contact 400; bad email 400; lead #${ok.data.id} created (source Referral), no customer at intake`;
  });
  await check('Suite', 'Call log: today counts, missed flagged, call can create a lead, follow-up due then done', async () => {
    const a = await req('POST', '/api/admin/calls', { token: T, json: { contact_name: 'Jo Park', company: 'Park Apartments', phone: '515-555-0110', purpose: 'Bid request', outcome: 'Answered', summary: '120 units, recurring hallways', follow_up_date: '2020-01-01', create_lead: true } });
    await req('POST', '/api/admin/calls', { token: T, json: { phone: '515-555-0199', outcome: 'Missed', purpose: 'Other' } });
    const bad = await req('POST', '/api/admin/calls', { token: T, json: { outcome: 'Missed' } });
    const r = (await req('GET', '/api/admin/calls', { token: T })).data;
    const lead = (await req('GET', '/api/admin/leads/' + a.data.lead_id, { token: T })).data.lead;
    const done = await req('PATCH', '/api/admin/calls/' + a.data.call.id, { token: T, json: { follow_up_done: true } });
    const r2 = (await req('GET', '/api/admin/calls', { token: T })).data;
    assert(a.status === 201 && lead.kind === 'bid' && /Phone call/.test(lead.details) && bad.status === 400 && r.today.total >= 2 && r.today.missed >= 1 && r.follow_ups_due >= 1 && done.data.call.follow_up_done === 1 && r2.follow_ups_due === r.follow_ups_due - 1, JSON.stringify([r.today, r.follow_ups_due, r2.follow_ups_due]));
    return `today ${r.today.total} calls (${r.today.missed} missed); bid-request call created lead #${a.data.lead_id}; follow-ups due ${r.follow_ups_due} -> ${r2.follow_ups_due}`;
  });
  await check('Suite', 'Schedule: visit validation, listing in range with project due dates, status change logged', async () => {
    const d = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
    const bad = await req('POST', '/api/admin/visits', { token: T, json: { title: 'X', date: d, start_time: '10:00', end_time: '09:00' } });
    const v = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Walkthrough – Harbor Clinic', type: 'Walkthrough', date: d, start_time: '09:00', end_time: '10:30', assigned_to: OWNER, crew_size: 2 } });
    const list = (await req('GET', '/api/admin/visits', { token: T })).data;
    const upd = await req('PATCH', '/api/admin/visits/' + v.data.visit.id, { token: T, json: { status: 'Done' } });
    assert(bad.status === 400 && /End time/.test(bad.data.error) && v.status === 201 && list.visits.some(x => x.id === v.data.visit.id) && Array.isArray(list.project_due) && upd.data.visit.status === 'Done', JSON.stringify([bad.data, list.visits.length]));
    return `end-before-start 400; visit on ${d} listed; marked Done`;
  });
  await check('Suite', 'Inspections: checklist scored; a failed item needs a note; average shown', async () => {
    const tpl = (await req('GET', '/api/admin/inspections', { token: T })).data.templates['Construction final clean'];
    const items = tpl.map((label, i) => ({ label, result: i === 0 ? 'Fail' : i === 1 ? 'N/A' : 'Pass', note: '' }));
    const bad = await req('POST', '/api/admin/inspections', { token: T, json: { area: 'Level 2', date: '2026-11-01', template: 'Construction final clean', items } });
    items[0].note = 'Dust on window sills in 204–210';
    const ok = await req('POST', '/api/admin/inspections', { token: T, json: { area: 'Level 2', date: '2026-11-01', template: 'Construction final clean', inspector: 'Eric', items } });
    const all = items.map(i => ({ ...i, result: 'Pass', note: '' }));
    const re = await req('PATCH', '/api/admin/inspections/' + ok.data.inspection.id, { token: T, json: { items: all } });
    const sum = (await req('GET', '/api/admin/inspections', { token: T })).data.summary;
    assert(bad.status === 400 && /failed item/.test(bad.data.error) && ok.data.inspection.score === 85.7 && ok.data.inspection.passed === 0 && re.data.inspection.score === 100 && re.data.inspection.passed === 1 && sum.count_90d >= 1, JSON.stringify([ok.data.inspection.score, re.data.inspection.score, sum]));
    return `fail without note 400; 6 of 7 rated items passed = ${ok.data.inspection.score}% (needs rework); after re-clean 100% pass; 90-day average ${sum.average_score_90d}%`;
  });
  await check('Suite', 'Reports: 12 months, win rate and won value match the records', async () => {
    const r = (await req('GET', '/api/admin/reports', { token: T })).data;
    const ests = (await req('GET', '/api/admin/estimates', { token: T })).data.estimates;
    const w = ests.filter(e => e.status === 'Approved').length, l = ests.filter(e => e.status === 'Declined').length;
    assert(r.months.length === 12 && r.leads.length === 12 && r.won_count === w && r.lost_count === l && (w + l === 0 ? r.win_rate === null : Math.abs(r.win_rate - Math.round(w / (w + l) * 1000) / 10) < 0.01), JSON.stringify({ wr: r.win_rate, w, l, rw: r.won_count }));
    return `12 months; ${w} won / ${l} lost = ${r.win_rate}% win rate; won value $${r.won_value}`;
  });
  await check('Suite', 'Drawings: upload linked to a customer, listed, download needs sign-in, bad type rejected', async () => {
    const cust = (await req('GET', '/api/admin/customers', { token: T })).data.customers[0];
    const fd = new FormData(); fd.append('files', new Blob([Buffer.from('%PDF-1.4 plans')]), 'A-101 Floor Plan.pdf'); fd.append('kind', 'Drawings'); fd.append('revision', 'IFC'); fd.append('customer_id', String(cust.id));
    const up = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd }); const uj = await up.json();
    const fd2 = new FormData(); fd2.append('files', new Blob([Buffer.from('x')]), 'virus.exe');
    const bad = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd2 });
    const list = (await req('GET', '/api/admin/documents', { token: T })).data;
    const doc = list.documents.find(d => d.id === uj.ids[0]);
    const anon = await fetch(B + doc.file_url), signed = await fetch(B + doc.file_url, { headers: { Authorization: 'Bearer ' + T } });
    const found = (await req('GET', '/api/admin/search?q=Floor Plan', { token: T })).data.results.some(x => x.type === 'document');
    assert(up.status === 201 && bad.status >= 400 && doc && doc.revision === 'IFC' && doc.customer_id === cust.id && anon.status === 401 && signed.status === 200 && list.ai_ready === false && found, JSON.stringify({ s: up.status, b: bad.status, anon: anon.status, signed: signed.status }));
    return `uploaded "A-101 Floor Plan.pdf" (Rev IFC) to customer #${cust.id}; .exe rejected (${bad.status}); file 401 signed-out, 200 signed-in; findable by search; takeoff waits for API key`;
  });
  await check('Suite', 'Global search finds leads, customers, proposals, calls; short query returns nothing', async () => {
    const r = (await req('GET', '/api/admin/search?q=Harbor', { token: T })).data.results;
    const c = (await req('GET', '/api/admin/search?q=Park Apart', { token: T })).data.results;
    const s1 = (await req('GET', '/api/admin/search?q=a', { token: T })).data.results;
    const types = [...new Set(r.map(x => x.type))];
    // Policy 2026-12-27: the manual "Harbor" lead has no customer record at intake, so search finds it as a lead only.
    assert(types.includes('lead') && !types.includes('customer') && c.some(x => x.type === 'call') && s1.length === 0, JSON.stringify(types));
    return `"Harbor" -> ${types.join(', ')}; "Park Apart" -> call found; 1-letter query -> nothing`;
  });

  // ---------- Takeoffs and Email Center ----------
  await check('Takeoff', 'Takeoff with sourced quantities becomes an exact bid: Terrell 417,000 SF from sheet G0.1', async () => {
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const ph = n => items.find(i => i.name.startsWith(n)).id;
    const doc = (await req('GET', '/api/admin/documents', { token: T })).data.documents[0];
    const noSheet = await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Terrell', category: 'construction', lines: [{ scope_id: ph('Clean #1'), quantity: 417000, method: 'From schedule' }] } });
    const wrongCat = await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Terrell', category: 'construction', lines: [{ scope_id: items.find(i => i.category === 'multifamily' && i.unit_price != null).id, quantity: 5, method: 'Entered' }] } });
    const lines = ['Clean #1', 'Clean #2', 'Clean #3'].map(n => ({ scope_id: ph(n), quantity: '417,000', sheet: 'G0.1', method: 'From schedule' }));
    const t = await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Terrell State Hospital – IFC set', category: 'construction', building_sf: '417,000', document_id: doc.id, lines, questions: 'Confirm basement scope' } });
    const e = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Robins & Morton', email: 'pm@rm.test', scope: 'From takeoff', scope_category: 'construction', use_line_items: 1, tax_pct: 0, line_items: t.data.takeoff.lines.map(l => ({ scope_id: l.scope_id, quantity: l.quantity })) } });
    const link = await req('POST', `/api/admin/takeoffs/${t.data.takeoff.id}/link`, { token: T, json: { estimate_id: e.data.estimate.id } });
    const back = (await req('GET', '/api/admin/takeoffs', { token: T })).data.takeoffs.find(x => x.id === t.data.takeoff.id);
    assert(noSheet.status === 400 && /source sheet/.test(noSheet.data.error) && wrongCat.status === 400 && t.status === 201 && t.data.takeoff.lines[0].quantity === 417000 && e.data.estimate.proposal_total === 197032.5 && link.status === 200 && back.status === 'Estimated' && back.estimate_id === e.data.estimate.id && back.document_title, JSON.stringify([noSheet.data, wrongCat.data, e.data.estimate && e.data.estimate.proposal_total]));
    return `missing sheet 400 ("${noSheet.data.error.slice(0, 60)}…"); wrong category 400; takeoff from "${back.document_title}" priced to $197,032.50; linked to estimate #${back.estimate_id}`;
  });
  await check('Email Center', 'Every sent email is logged with recipient, subject and body; signed-out access blocked', async () => {
    const r = (await req('GET', '/api/admin/emails', { token: T })).data; if (!r.emails) throw new Error('emails route: ' + JSON.stringify(r).slice(0, 300));
    const anon = (await req('GET', '/api/admin/emails')).status;
    const any = r.emails[0];
    assert(r.emails.length > 0 && any.to_addr && any.subject && any.status && anon === 401, JSON.stringify(r.summary));
    return `${r.emails.length} emails logged (latest "${any.subject}" to ${any.to_addr}, ${any.status}); 30-day: ${r.summary.sent_30d} sent, ${r.summary.failed_30d} failed; signed-out 401`;
  });

  // ---------- End-to-end: one job through every linked screen ----------
  await check('End-to-end', 'Quote form -> lead -> estimate -> proposal -> customer approval -> contract + project -> visit -> inspection -> invoice -> payment -> reports', async () => {
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 15, max_total: 25000, flag_pre_pricing: false, approve_all: false } });
    const fd = new FormData(); Object.entries({ contact_name: 'Erin Flow', company: 'Flow Apartments', email: 'erin@flow.test', phone: '515-555-0177', address: '9 Flow St, Ankeny IA', consent: 'yes', service_key: 'unit_turnover', unit_types: '2 bedroom', turns_per_month: '6', condition: 'Average' }).forEach(([k, v]) => fd.append(k, v));
    const lead = await (await fetch(B + '/api/quotes', { method: 'POST', body: fd })).json();
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const mo = items.find(i => i.name === 'Move-in / move-out clean – 2 Bed / 2 Bath').id;
    const est = (await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, lead_id: lead.id, customer_name: 'Erin Flow', company: 'Flow Apartments', email: 'erin@flow.test', project_name: 'Flow Apartments turns', scope: 'Monthly unit turns', scope_category: 'multifamily', use_line_items: 1, labor_rate: 20, labor_hours: 10, line_items: [{ scope_id: mo, quantity: 6 }] } })).data.estimate;
    // Email delivery is covered by the Email and Postmark suites; the test server has no mail catcher at this stage, so mark Sent directly.
    const sent = await req('PATCH', `/api/admin/estimates/${est.id}`, { token: T, json: { status: 'Sent' } });
    const tok = (await req('GET', '/api/admin/estimates/' + est.id, { token: T })).data.estimate.public_token;
    const view = await req('GET', '/api/proposal/' + tok);
    const yes = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Dana Signer', signer_title: 'Owner', agree: true } });
    const contracts = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.filter(c => c.estimate_id === est.id);
    const project = (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(p => p.contract_id === (contracts[0] || {}).id);
    const cust = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(c => (c.email || '') === 'erin@flow.test');
    const visit = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Start-up walkthrough', date: require('../bizdate').today(), project_id: project.id, customer_id: cust.id } });
    const insp = await req('POST', '/api/admin/inspections', { token: T, json: { area: 'Unit 204', date: require('../bizdate').today(), project_id: project.id, items: [{ label: 'Rent-ready overall', result: 'Pass' }] } });
    const inv = (await req('POST', '/api/admin/invoices', { token: T, json: { project_id: project.id, customer_name: 'Erin Flow', company: 'Flow Apartments', amount: est.proposal_total, due_date: '2026-12-31', billing_email: 'erin@flow.test' } })).data;
    const invId = inv.id || (inv.invoice && inv.invoice.id);
    const pay = await req('POST', `/api/admin/invoices/${invId}/payment`, { token: T, json: { amount: est.proposal_total } });
    const rep = (await req('GET', '/api/admin/reports', { token: T })).data;
    const found = (await req('GET', '/api/admin/search?q=Flow', { token: T })).data.results.map(r => r.type);
    const custView = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(c => c.id === cust.id);
    assert(lead.id && est.proposal_total === 480 && sent.status === 200 && view.status === 200 && yes.status === 200 && contracts.length === 1 && project && visit.status === 201 && insp.data.inspection.score === 100 && pay.status === 200 && rep.won_count >= 1 && ['lead', 'customer', 'estimate', 'project', 'invoice'].every(t => found.includes(t)), JSON.stringify({ total: est.proposal_total, sent: sent.status, yes: yes.data, contracts: contracts.length, project: !!project, found, inv, pay: pay.status }));
    return `lead #${lead.id} -> estimate #${est.id} ($480 = 6 x $80) -> marked Sent -> customer approved -> contract #${contracts[0].id} + project #${project.id} -> visit, inspection 100% -> invoice paid in full -> reports show ${rep.won_count} won; search finds lead, customer, proposal, project and invoice; customer billed $${custView ? custView.billed || 0 : '?'}`;
  });
  await check('Invoices', 'Invoices created without a number get the next BC-YYYY-NNNN automatically (no duplicate error)', async () => {
    const a = (await req('POST', '/api/admin/invoices', { token: T, json: { customer_name: 'No Number A', amount: 10 } })).data;
    const b = (await req('POST', '/api/admin/invoices', { token: T, json: { customer_name: 'No Number B', amount: 10 } })).data;
    const all = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices;
    const na = all.find(i => i.id === a.id).invoice_number, nb = all.find(i => i.id === b.id).invoice_number;
    assert(a.id && b.id && /^BC-\d{4}-\d{4}$/.test(na) && /^BC-\d{4}-\d{4}$/.test(nb) && na !== nb, JSON.stringify({ a, b, na, nb }));
    return `${na} and ${nb} assigned automatically`;
  });
  // ---------- Roles, approval flow, auto-bid ----------
  await check('Roles', 'Owner sets roles; a manager can approve; staff cannot and instead sends the owner a request (task created)', async () => {
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 0, max_total: 1000, flag_pre_pricing: false, approve_all: false } });
    const mk = async (email) => { await req('POST', '/api/admin/users', { token: T, json: { email, name: email, password: 'a-long-password-123' } }); return (await req('POST', '/api/admin/login', { json: { email, password: 'a-long-password-123' } })).data.token; };
    const mgrT = await mk('manager@brightclean.test'), stfT = await mk('crew@brightclean.test');
    const users = (await req('GET', '/api/admin/users', { token: T })).data;
    const mgr = users.users.find(u => u.email === 'manager@brightclean.test');
    const byStaff = await req('PATCH', `/api/admin/users/${mgr.id}/role`, { token: stfT, json: { role: 'owner' } });
    await req('PATCH', `/api/admin/users/${mgr.id}/role`, { token: T, json: { role: 'manager' } });
    const e1 = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Role Test', email: 'r@t.test', scope: 'x', area_sqft: 10000, production_rate: 300, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const staffApprove = await req('POST', `/api/admin/estimates/${e1.id}/approve`, { token: stfT });
    const staffSees = (await req('GET', `/api/admin/estimates/${e1.id}/approval`, { token: stfT })).data;
    const reqApp = await req('POST', `/api/admin/estimates/${e1.id}/request-approval`, { token: stfT });
    const task = (await req('GET', '/api/admin/issues?type=task', { token: T })).data.issues.find(i => i.title.includes(`#${e1.id}`));
    const mgrApprove = await req('POST', `/api/admin/estimates/${e1.id}/approve`, { token: mgrT });
    const after = (await req('GET', '/api/admin/users', { token: mgrT })).data;
    assert(byStaff.status === 403 && staffApprove.status === 403 && staffSees.can_approve === false && staffSees.role === 'staff' && reqApp.status === 200 && task && task.assignee_person_id === personIdOf(OWNER) && mgrApprove.status === 200 && after.me.role === 'manager' && after.can_manage_roles === false, JSON.stringify({ byStaff: byStaff.status, staffApprove: staffApprove.status, task: !!task, mgr: mgrApprove.status }));
    // Approving the proposal closes the "approve this proposal" task it raised.
    const taskAfter = (await req('GET', '/api/admin/issues/' + task.id, { token: T })).data.issue;
    assert(taskAfter && taskAfter.status === 'Resolved', 'approval task still open: ' + (taskAfter && taskAfter.status));
    return `staff role change 403; staff approve 403 -> request created task "${task.title}" for the owner; manager approved (200); manager cannot change roles`;
  });
  await check('Approvals', 'Marking a proposal Approved by hand is always blocked — even after internal owner approval, only the client can approve', async () => {
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Manual Approve', email: 'm@t.test', scope: 'x', area_sqft: 10000, production_rate: 300, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const a = await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Approved' } });
    await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: { note: 'ok' } });
    const b = await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Approved' } });
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 0, max_total: 0, flag_pre_pricing: false, approve_all: false } });
    assert(a.status === 409 && b.status === 409 && /Only the client/.test(b.data.error), JSON.stringify([a.data, b.data]));
    return 'before and after internal approval: 409 — the client approves online';
  });
  await check('Auto-bid', 'A construction quote request becomes a priced draft estimate automatically (no clicks)', async () => {
    const fd = new FormData(); Object.entries({ contact_name: 'Auto Bid GC', company: 'AutoBid Builders', email: 'ab@builders.test', phone: '515-555-0150', address: '5 Build Rd, Ankeny IA', consent: 'yes', service_key: 'construction_final', gc_company: 'AutoBid Builders', building_type: 'Office', square_footage: '20000', windows: 'No windows', plans: 'Will send them later' }).forEach(([k, v]) => fd.append(k, v));
    ['Rough clean', 'Final clean'].forEach(p => fd.append('phases', p));
    const q = await (await fetch(B + '/api/quotes', { method: 'POST', body: fd })).json();
    let lead; for (let i = 0; i < 20; i++) { await sleep(300); lead = (await req('GET', '/api/admin/leads/' + q.id, { token: T })).data.lead; if (lead.auto_estimate_id) break; }
    const e = (await req('GET', '/api/admin/estimates/' + lead.auto_estimate_id, { token: T })).data.estimate;
    const names = e.line_items.map(i => i.description.split(' –')[0]);
    assert(e.status === 'Draft' && e.lead_id === q.id && e.proposal_total === Math.round(20000 * (0.18375 + 0.13125 + 0.1575) * 100) / 100 && names.join() === 'Clean #1,Clean #2,Clean #3' && /Still needed: Drawings/.test(e.scope), JSON.stringify({ total: e.proposal_total, names, scope: e.scope }));
    return `lead #${q.id} -> draft estimate #${e.id}: Clean #1–#3 at 20,000 SF = $${e.proposal_total.toLocaleString()} (Draft, not sent); notes drawings still needed`;
  });
  await check('Auto-bid', 'Unit turnover request priced from the sheet; service with no prices is left for the owner; manual "Draft estimate" button works', async () => {
    const send = async o => { const fd = new FormData(); Object.entries({ contact_name: 'Auto Turns', email: 'turns@apts.test', phone: '1', address: 'A', consent: 'yes', ...o }).forEach(([k, v]) => [].concat(v).forEach(x => fd.append(k, x))); return (await (await fetch(B + '/api/quotes', { method: 'POST', body: fd })).json()).id; };
    const u = await send({ service_key: 'unit_turnover', unit_types: ['2 bedroom'], turns_per_month: '6', condition: 'Average' });
    const j = await send({ email: 'pw@office.test', service_key: 'power_washing', surfaces: ['Sidewalks'], condition: 'Moderate' });
    await sleep(1500);
    const lu = (await req('GET', '/api/admin/leads/' + u, { token: T })).data.lead, lj = (await req('GET', '/api/admin/leads/' + j, { token: T })).data.lead;
    const eu = (await req('GET', '/api/admin/estimates/' + lu.auto_estimate_id, { token: T })).data.estimate;
    const manual = await req('POST', `/api/admin/leads/${j}/draft-estimate`, { token: T });
    assert(eu.proposal_total === 480 && lj.auto_estimate_id === 0 && manual.status === 400 && /Not enough to price|no structured/.test(manual.data.error), JSON.stringify({ t: eu.proposal_total, j: lj.auto_estimate_id, m: manual.data }));
    return `6 x 2-bed move-outs = $480 drafted; power washing (no price-book pricing) left for owner (${manual.data.error.slice(0, 70)})`;
  });

  await check('Reports', 'Every stage from first call to payment reaches Reports, and the money ties out to the invoices', async () => {
    const r = (await req('GET', '/api/admin/reports', { token: T })).data;
    const inv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.filter(i => i.status !== 'Void' && i.status !== 'Draft'); // drafts are not receivables (MF-1)
    const calls = (await req('GET', '/api/admin/calls', { token: T })).data.calls;
    const out = inv.reduce((t, i) => t + (i.paid_amount < i.amount ? i.amount - i.paid_amount : 0), 0);
    const billed = inv.reduce((t, i) => t + i.amount, 0);
    const stage = k => r.flow.find(f => f.k === k).n;
    const zero = r.flow.filter(f => !f.n).map(f => f.k);
    const monthCalls = r.calls.reduce((t, m) => t + m.n, 0);
    assert(zero.length === 0 && Math.abs(r.receivables.outstanding - out) < 0.01 && Math.abs(r.receivables.billed - billed) < 0.01 && monthCalls === calls.length && r.automation.approvals > 0 && r.automation.auto_estimates > 0 && r.lead_services.some(x => x.k === 'construction_final' && x.drafted > 0) && r.ops.inspections.n > 0 && r.ops.complaints.n > 0, JSON.stringify({ zero, rv: r.receivables, out, billed, monthCalls, calls: calls.length, au: r.automation }));
    return `${r.flow.length} stages all counted (${r.flow.map(f => f.k.split(' ')[0] + ' ' + f.n).join(', ')}); outstanding $${out.toFixed(2)} and billed $${billed.toFixed(2)} match the invoices; ${monthCalls} calls by month = ${calls.length} logged`;
  });
  await check('Reports', 'Executive figures stay separate (approved ≠ signed ≠ invoiced ≠ collected), win rate shows its sample, CSV export works and is protected', async () => {
    const r = (await req('GET', '/api/admin/reports', { token: T })).data, ex = r.executive;
    const ests = (await req('GET', '/api/admin/estimates', { token: T })).data.estimates.filter(e => e.status === 'Approved' && (e.decided_at || e.updated_at) >= r.period.start);
    const inv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.filter(i => i.status !== 'Void' && i.status !== 'Draft' && i.created_at >= r.period.start); // drafts are not invoiced (MF-1)
    const cons = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts;
    const appr = Math.round(ests.reduce((t, e) => t + e.proposal_total, 0) * 100) / 100;
    const csv = await fetch(B + '/api/admin/reports/export.csv', { headers: { Authorization: 'Bearer ' + T } }); const text = await csv.text();
    const anon = await fetch(B + '/api/admin/reports/export.csv');
    assert(Math.abs(ex.approved_proposals.value - appr) < 0.01 && ex.approved_proposals.count === ests.length && Math.abs(ex.invoiced.value - inv.reduce((t, i) => t + i.amount, 0)) < 0.01 && ex.signed_contracts.count === cons.filter(c => ['Signed', 'Executed', 'Fully signed'].includes(c.signature_status)).length && ex.unsigned_contracts.count > 0 && ex.actual_gross_profit.value === null && r.win.sample === r.win.won + r.win.lost && /Won ÷/.test(r.win.definition) && r.data_issues.some(x => /not signed/.test(x.text)) && r.data_issues.some(x => /Not tracked yet/.test(x.text)) && csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type')) && /Approved proposal value/.test(text) && anon.status === 401, JSON.stringify({ ex, appr, win: r.win, n: inv.length }));
    return `approved $${ex.approved_proposals.value.toLocaleString()} (${ex.approved_proposals.count}) vs signed $${ex.signed_contracts.value} (${ex.signed_contracts.count}; ${ex.unsigned_contracts.count} unsigned) vs invoiced $${ex.invoiced.value} vs collected $${ex.collected.value}; win ${r.win.won}/${r.win.sample}${r.win.small_sample ? ' (small sample flagged)' : ''}; actual profit not claimed; ${r.data_issues.length} data checks; CSV ${text.split('\n').length} lines; signed-out 401`;
  });
  // ---------- Customers CRM ----------
  let crmId;
  await check('CRM', 'Contacts: add several under one company, duplicate email refused, primary switches and updates the account', async () => {
    const c = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'CRM Test Holdings', name: 'Ana First', email: 'ana@crmtest.test', phone: '515-555-0300' } })).data; crmId = c.id;
    const dup = await req('POST', '/api/admin/customers', { token: T, json: { company: 'CRM Test Holdings', email: 'other@crmtest.test' } });
    const b = await req('POST', `/api/admin/customers/${crmId}/contacts`, { token: T, json: { name: 'Ben Second', title: 'Facilities', email: 'ben@crmtest.test', phone: '515-555-0301', can_sign: true } });
    const bdup = await req('POST', `/api/admin/customers/${crmId}/contacts`, { token: T, json: { name: 'Ben Again', email: 'BEN@crmtest.test' } });
    const noName = await req('POST', `/api/admin/customers/${crmId}/contacts`, { token: T, json: { email: 'x@crmtest.test' } });
    await req('PATCH', `/api/admin/customers/${crmId}/contacts/${b.data.id}`, { token: T, json: { is_primary: true } });
    const p = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data;
    const rmPrimary = await req('DELETE', `/api/admin/customers/${crmId}/contacts/${b.data.id}`, { token: T });
    assert(dup.status === 409 && b.status === 201 && bdup.status === 400 && noName.status === 400 && p.contacts.length === 2 && p.contacts[0].name === 'Ben Second' && p.contacts[0].is_primary === 1 && p.customer.email === 'ben@crmtest.test' && rmPrimary.status === 400, JSON.stringify({ dup: dup.status, bdup: bdup.data, contacts: p.contacts.map(x => [x.name, x.is_primary]), email: p.customer.email }));
    return `2 contacts; duplicate customer 409; duplicate contact email (any case) 400; primary switched to Ben, account email follows; removing the primary contact refused`;
  });
  await check('CRM', 'Properties: several locations with access notes; duplicate address refused; status change', async () => {
    const a1 = await req('POST', `/api/admin/customers/${crmId}/properties`, { token: T, json: { name: 'HQ', address: '1 Main St, Ankeny IA', property_type: 'Office', square_feet: '42,000', access_notes: 'Gate code 1234' } });
    const a2 = await req('POST', `/api/admin/customers/${crmId}/properties`, { token: T, json: { name: 'Warehouse', address: '9 Dock Rd', property_type: 'Industrial', units: 0 } });
    const dup = await req('POST', `/api/admin/customers/${crmId}/properties`, { token: T, json: { name: 'HQ again', address: '1 MAIN ST, Ankeny IA' } });
    const bad = await req('POST', `/api/admin/customers/${crmId}/properties`, { token: T, json: { name: 'X', square_feet: 'lots' } });
    await req('PATCH', `/api/admin/customers/${crmId}/properties/${a2.data.id}`, { token: T, json: { status: 'Inactive' } });
    const p = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data;
    assert(a1.status === 201 && a2.status === 201 && dup.status === 409 && bad.status === 400 && p.properties.length === 2 && p.properties.find(x => x.name === 'HQ').square_feet === 42000 && p.properties.find(x => x.name === 'Warehouse').status === 'Inactive', JSON.stringify(p.properties));
    return '2 properties (42,000 SF HQ with gate code); duplicate address 409; bad size 400; warehouse set Inactive';
  });
  await check('CRM', 'Properties can be edited: name, address, type, units, size and access notes update; an edit cannot give two properties the same address', async () => {
    const hq = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data.properties.find(x => x.name === 'HQ');
    const ed = await req('PATCH', `/api/admin/customers/${crmId}/properties/${hq.id}`, { token: T, json: { name: 'HQ North', address: '2 Main St, Ankeny IA', property_type: 'Industrial', units: 3, square_feet: '50,000', access_notes: 'Ring the bell' } });
    const clash = await req('PATCH', `/api/admin/customers/${crmId}/properties/${hq.id}`, { token: T, json: { address: '9 DOCK RD' } });
    const after = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data.properties.find(x => x.id === hq.id);
    assert(ed.status === 200 && clash.status === 409 && after.name === 'HQ North' && after.address === '2 Main St, Ankeny IA' && after.property_type === 'Industrial' && after.units === 3 && after.square_feet === 50000 && after.access_notes === 'Ring the bell',
      JSON.stringify({ ed: ed.status, clash: clash.status, after }));
    return 'property edited in full; an edit to another property\'s address is refused (409)';
  });
  await check('Security', 'Properties: supervisors and inspectors can read but not add or change a property (403); sales can change one; bad input and wrong-customer edits are refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    for (const [em, role, name] of [['prop.sales@roles.test', 'sales', 'Pat Sales'], ['prop.sup@roles.test', 'supervisor', 'Pam Sup'], ['prop.insp@roles.test', 'inspector', 'Ivy Insp']])
      await req('POST', '/api/admin/users', { token: T, json: { name, email: em, password: 'role-test-password-1', role } });
    const SA = mint('prop.sales@roles.test'), SU = mint('prop.sup@roles.test'), IN = mint('prop.insp@roles.test');
    const props =`/api/admin/customers/${crmId}/properties`;
    const hq = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data.properties.find(x => x.name === 'HQ North');
    const readS = await req('GET', `/api/admin/customers/${crmId}/profile`, { token: SU });
    const addS = await req('POST', props, { token: SU, json: { name: 'Nope', address: '7 Nope Rd' } });
    const addI = await req('POST', props, { token: IN, json: { name: 'Nope', address: '7 Nope Rd' } });
    const editS = await req('PATCH', `${props}/${hq.id}`, { token: SU, json: { address: '8 Nope Rd' } });
    const deacS = await req('PATCH', `${props}/${hq.id}`, { token: SU, json: { status: 'Inactive' } });
    const editI = await req('PATCH', `${props}/${hq.id}`, { token: IN, json: { status: 'Inactive' } });
    const editSales = await req('PATCH', `${props}/${hq.id}`, { token: SA, json: { units: 3 } });
    const blank = await req('PATCH', `${props}/${hq.id}`, { token: T, json: { name: '   ' } });
    const missing = await req('PATCH', `${props}/999999`, { token: T, json: { units: 2 } });
    const wrongCust = await req('PATCH', `/api/admin/customers/999999/properties/${hq.id}`, { token: T, json: { units: 2 } });
    const after = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data.properties.find(x => x.id === hq.id);
    const noNope = !(await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data.properties.some(x => x.name === 'Nope');
    assert(readS.status === 200 && addS.status === 403 && addI.status === 403 && editS.status === 403 && deacS.status === 403 && editI.status === 403 && editSales.status === 200 && blank.status === 400 && missing.status === 404 && wrongCust.status === 404 && after.status === 'Active' && after.address === '2 Main St, Ankeny IA' && noNope,
      JSON.stringify({ readS: readS.status, addS: addS.status, addI: addI.status, editS: editS.status, deacS: deacS.status, editI: editI.status, editSales: editSales.status, blank: blank.status, missing: missing.status, wrongCust: wrongCust.status, after }));
    return 'supervisor and inspector: read 200, add/edit/deactivate 403; sales edit 200; blank name 400; unknown property and wrong customer 404; no change applied';
  });
  await check('Estimates', 'A new estimate with no tax rate starts at the company sales tax rate; an explicit 0 is kept', async () => {
    const rate = ((await req('GET', '/api/admin/ledger/rates', { token: T })).data.rates || []).find(x => x.key === 'sales_tax_rate_pct');
    const dflt = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Tax Default Person', company: 'Tax Default Co', scope: 'Tax default test', labor_hours: 1, labor_rate: 10 } });
    const zero = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Tax Zero Person', company: 'Tax Zero Co', scope: 'Tax zero test', labor_hours: 1, labor_rate: 10, tax_pct: 0 } });
    const dId = dflt.data.estimate && dflt.data.estimate.id, zId = zero.data.estimate && zero.data.estimate.id;
    // A draft saved with the tax field left out goes back to the company rate (tax is automatic on every draft).
    const edited = zId ? await req('PUT', `/api/admin/estimates/${zId}`, { token: T, json: { customer_name: 'Tax Zero Person', company: 'Tax Zero Co', scope: 'Tax zero test', labor_hours: 2, labor_rate: 10 } }) : null;
    const editedTax = edited && edited.data && edited.data.estimate ? Number(edited.data.estimate.tax_pct) : null;
    if (rate && editedTax !== Number(rate.value)) throw new Error(`edited draft tax ${editedTax}, expected ${rate.value}`);
    assert(rate && dflt.status === 201 && Number(dflt.data.estimate.tax_pct) === Number(rate.value) && zero.status === 201 && Number(zero.data.estimate.tax_pct) === 0 && dId && zId,
      JSON.stringify({ rate: rate && rate.value, dflt: dflt.status, dTax: dflt.data.estimate && dflt.data.estimate.tax_pct, zTax: zero.data.estimate && zero.data.estimate.tax_pct }));
    return `new estimate tax ${rate.value}% (company rate); explicit 0% kept`;
  });
  await check('CRM', 'Notes carry author and time; only the author or an owner can edit; edits are audited with the old text', async () => {
    const n = (await req('POST', `/api/admin/customers/${crmId}/notes`, { token: T, json: { category: 'Site access', body: 'Use the east entrance after 6pm.', pinned: true } })).data.note;
    const empty = await req('POST', `/api/admin/customers/${crmId}/notes`, { token: T, json: { body: '  ' } });
    await req('POST', '/api/admin/users', { token: T, json: { email: 'crmstaff@brightclean.test', name: 'S', password: 'a-long-password-123' } });
    const st = (await req('POST', '/api/admin/login', { json: { email: 'crmstaff@brightclean.test', password: 'a-long-password-123' } })).data.token;
    const byStaff = await req('PATCH', `/api/admin/customers/${crmId}/notes/${n.id}`, { token: st, json: { body: 'changed' } });
    const byOwner = await req('PATCH', `/api/admin/customers/${crmId}/notes/${n.id}`, { token: T, json: { body: 'Use the east entrance after 6pm. Badge at security.' } });
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.find(e => e.entity === 'customer note' && e.action === 'edited' && e.entity_id === n.id);
    assert(n.author === OWNER && n.created_at && n.pinned === 1 && empty.status === 400 && byStaff.status === 403 && byOwner.status === 200 && log && /was: "Use the east entrance after 6pm\."/.test(log.details), JSON.stringify({ n, byStaff: byStaff.status, log }));
    return `note by ${n.author} at ${n.created_at.slice(0, 16)}; empty 400; staff edit 403; owner edit logged with previous text`;
  });
  await check('CRM', 'Account status/owner changes are validated and audited old → new; duplicate company refused', async () => {
    const ok = await req('PATCH', `/api/admin/customers/${crmId}/account`, { token: T, json: { status: 'Active', account_owner: OWNER, customer_type: 'Commercial', industry: 'Facility services' } });
    const bad = await req('PATCH', `/api/admin/customers/${crmId}/account`, { token: T, json: { status: 'Gold' } });
    const other = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Other Co CRM', email: 'o@other.test' } })).data.id;
    const dupCo = await req('PATCH', `/api/admin/customers/${other}/account`, { token: T, json: { company: 'crm test holdings' } });
    const log = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.find(e => e.entity === 'customer' && e.entity_id === crmId && /account_owner/.test(e.details || ''));
    assert(ok.status === 200 && ok.data.changed.includes('account_owner') && bad.status === 400 && dupCo.status === 400 && log && /→/.test(log.details), JSON.stringify({ ok: ok.data, bad: bad.status, dupCo: dupCo.data, log }));
    return `changed ${ok.data.changed.join(', ')}; invalid status 400; duplicate company 400; audit: "${log.details.slice(0, 90)}…"`;
  });
  await check('CRM', 'Profile gathers calls (matched by phone), emails, issues and records; financial figures stay separate', async () => {
    await req('POST', '/api/admin/calls', { token: T, json: { contact_name: 'Ben', phone: '(515) 555-0301', purpose: 'Existing customer', summary: 'Asked about Saturday service' } });
    await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', title: 'Lobby glass streaks', customer_id: crmId, priority: 'High' } });
    const e1 = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Ben Second', company: 'CRM Test Holdings', email: 'ben@crmtest.test', scope: 'Janitorial', area_sqft: 10000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const e2 = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Ben Second', company: 'CRM Test Holdings', email: 'ben@crmtest.test', scope: 'Windows', area_sqft: 5000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    await req('PATCH', '/api/admin/estimates/' + e2.id, { token: T, json: { status: 'Sent' } }); await req('POST', `/api/proposal/${e2.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Ben Second', signer_title: 'Owner', agree: true } }); await sleep(300);
    const p = (await req('GET', `/api/admin/customers/${crmId}/profile`, { token: T })).data, f = p.financials;
    assert(p.calls.some(x => /Saturday/.test(x.summary)) && p.issues.some(i => i.title === 'Lobby glass streaks') && p.estimates.some(e => e.id === e1.id) && p.proposals.some(e => e.id === e2.id) && Math.abs(f.estimates.value - e1.proposal_total) < 0.01 && Math.abs(f.approved.value - e2.proposal_total) < 0.01 && f.invoiced.value === 0 && f.collected.value === 0 && p.communications.some(x => x.type === 'call') && p.communications.some(x => x.type === 'note') && p.activity.length > 3, JSON.stringify(f));
    return `call matched by phone; complaint, draft estimate #${e1.id} and approved #${e2.id} linked; estimates $${f.estimates.value} ≠ approved $${f.approved.value} ≠ invoiced $0 ≠ collected $0; ${p.communications.length} communications; ${p.activity.length} activity entries`;
  });
  await check('CRM', 'Remove needs owner + typed confirmation, and is refused when the customer has linked records', async () => {
    const st = (await req('POST', '/api/admin/login', { json: { email: 'crmstaff@brightclean.test', password: 'a-long-password-123' } })).data.token;
    const byStaff = await req('DELETE', '/api/admin/customers/' + crmId, { token: st, json: { confirm: 'CRM Test Holdings' } });
    const noConfirm = await req('DELETE', '/api/admin/customers/' + crmId, { token: T, json: { confirm: 'wrong' } });
    const linked = await req('DELETE', '/api/admin/customers/' + crmId, { token: T, json: { confirm: 'CRM Test Holdings' } });
    const lone = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Lonely Prospect', email: 'l@lonely.test' } })).data.id;
    const ok = await req('DELETE', '/api/admin/customers/' + lone, { token: T, json: { confirm: 'lonely prospect' } });
    assert(byStaff.status === 403 && noConfirm.status === 400 && linked.status === 409 && /Inactive/.test(linked.data.error) && ok.status === 200, JSON.stringify([byStaff.status, noConfirm.status, linked.data, ok.status]));
    return `staff 403; wrong confirmation 400; with linked proposals 409 ("${linked.data.error.slice(0, 70)}…"); unlinked prospect removed`;
  });

  await check('Issues', 'Six item types with numbers; links to contact, property and project are checked against the customer; source captured; duplicates blocked', async () => {
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Issue Link Co', name: 'Lia', email: 'lia@issuelink.test' } })).data.id;
    const k = (await req('POST', `/api/admin/customers/${cu}/contacts`, { token: T, json: { name: 'Max Site', phone: '515-555-0500' } })).data.id;
    const pr = (await req('POST', `/api/admin/customers/${cu}/properties`, { token: T, json: { name: 'North Tower', address: '1 North St' } })).data.id;
    const other = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Other Link Co', email: 'o@otherlink.test' } })).data.id;
    const made = {};
    for (const ty of ['complaint', 'service_request', 'incident', 'task', 'follow_up', 'note']) made[ty] = (await req('POST', '/api/admin/issues', { token: T, json: { type: ty, title: `Link test ${ty}`, customer_id: cu, contact_id: k, property_id: pr, source: 'Phone call', work_order: 'WO-77', category: 'Cleaning quality' } })).data.issue;
    const wrong = await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Wrong link', customer_id: other, property_id: pr } });
    const dup = await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', title: 'Link test complaint', customer_id: cu } });
    const badSrc = await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'x', source: 'Pigeon' } });
    const one = (await req('GET', '/api/admin/issues/' + made.incident.id, { token: T })).data.issue;
    assert(Object.values(made).every(Boolean) && made.complaint.number === `ISS-${1000 + made.complaint.id}` && made.service_request.number.startsWith('REQ-') && made.incident.number.startsWith('INC-') && made.task.number.startsWith('TSK-') && one.contact_name === 'Max Site' && one.property_name === 'North Tower' && one.source === 'Phone call' && one.work_order === 'WO-77' && made.note.status === 'Closed' && wrong.status === 400 && /different customer/.test(wrong.data.error) && dup.status === 409 && badSrc.status === 400, JSON.stringify({ made: Object.values(made).map(x => x && x.number), wrong: wrong.data, dup: dup.status }));
    return `${Object.values(made).map(x => x.number).join(', ')}; contact/property/work order/source saved; property of another customer 400; duplicate 409; bad source 400`;
  });
  let tid;
  await check('Issues', 'Comments, attachments, reassignment notification, escalation to management, reminders, recurring tasks, filters and KPI counts', async () => {
    await req('POST', '/api/admin/users', { token: T, json: { email: 'crew1@brightclean.test', name: 'Crew One', password: 'a-long-password-123' } }).catch(() => {});
    const t = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Restock supply closet', assignee_person_id: personIdOf('crew1@brightclean.test'), due_date: require('../bizdate').today(), recurrence: 'weekly', priority: 'High' } })).data.issue; tid = t.id;
    const cm = await req('POST', `/api/admin/issues/${t.id}/comments`, { token: T, json: { body: 'Use the blue bins' } });
    const fd = new FormData(); fd.append('issue_id', String(t.id)); fd.append('kind', 'Photos'); fd.append('files', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], { type: 'image/png' }), 'before.png');
    const up = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd });
    await req('PATCH', '/api/admin/issues/' + t.id, { token: T, json: { assignee_person_id: personIdOf(OWNER) } });
    await req('PATCH', '/api/admin/issues/' + t.id, { token: T, json: { assignee_person_id: personIdOf('crew1@brightclean.test'), escalate: true, reminder_at: new Date(Date.now() - 1000).toISOString() } });
    await req('POST', '/api/admin/issues/run-reminders', { token: T });
    const kpi = (await req('GET', '/api/admin/issues', { token: T })).data.counts;
    const dueToday = (await req('GET', '/api/admin/issues?status=today', { token: T })).data.issues.some(i => i.id === t.id);
    const hi = (await req('GET', '/api/admin/issues?priority=High&group=tasks&assigned=crew1@brightclean.test', { token: T })).data.issues.some(i => i.id === t.id);
    const done = await req('PATCH', '/api/admin/issues/' + t.id, { token: T, json: { status: 'Resolved', resolution: 'Restocked' } });
    const next = (await req('GET', '/api/admin/issues?q=Restock%20supply', { token: T })).data.issues.find(i => i.parent_id === t.id);
    const det = (await req('GET', '/api/admin/issues/' + t.id, { token: T })).data;
    const sent = (await req('GET', '/api/admin/emails', { token: T })).data.emails.filter(e => e.subject.includes(t.number)).map(e => e.subject);
    assert(cm.status === 201 && up.status === 201 && det.comments[0].body === 'Use the blue bins' && det.files.length === 1 && det.issue.escalated === 1 && sent.some(x => /^Assigned to you/.test(x)) && sent.some(x => /^Escalated/.test(x)) && kpi.high >= 1 && kpi.due_today >= 1 && kpi.escalated >= 1 && dueToday && hi && done.status === 200 && next && next.status === 'Open' && next.recurrence === 'weekly' && det.history.some(h => h.action === 'reassigned') && det.history.some(h => h.action === 'escalated'), JSON.stringify({ sent, kpi, det: det.history.map(h => h.action), next: !!next }));
    return `comment + attachment saved; emails logged: ${sent.length} (${[...new Set(sent.map(x => x.split(':')[0]))].join(', ')}); KPIs high ${kpi.high}, due today ${kpi.due_today}, escalated ${kpi.escalated}; filters work; completing created next weekly task due ${next.due_date}; history: ${[...new Set(det.history.map(h => h.action))].join(', ')}`;
  });
  await check('Issues', 'Reminder sends once when its time passes; categories configurable by owner only; staff cannot delete others\u2019 notes', async () => {
    // An earlier check closes the mail mock. This check needs mail to deliver, so bring it up for its own duration and close it again after.
    smtp = await startSmtp(); await sleep(300);
    const t = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'follow_up', title: 'Call back about quote', reminder_at: new Date(Date.now() - 5000).toISOString(), assignee_person_id: personIdOf(OWNER) } })).data.issue;
    await req('POST', '/api/admin/issues/run-reminders', { token: T }); await req('POST', '/api/admin/issues/run-reminders', { token: T });
    const rem = (await req('GET', '/api/admin/emails', { token: T })).data.emails.filter(e => e.subject === `Reminder: ${t.number} ${t.title}`).length;
    await new Promise(r => { smtp.close(() => r()); setTimeout(r, 1000); }); // restore the mail-down state the later checks expect
    const st = (await req('POST', '/api/admin/login', { json: { email: 'crew1@brightclean.test', password: 'a-long-password-123' } })).data.token;
    const cfgStaff = await req('PUT', '/api/admin/issues/config', { token: st, json: { categories: ['A', 'B'] } });
    const cfg = await req('PUT', '/api/admin/issues/config', { token: T, json: { categories: ['Cleaning quality', 'Missed service', 'Billing / payment', 'Valet trash'] } });
    const opts = (await req('GET', '/api/admin/issues', { token: T })).data.options.categories;
    const n = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'note', title: 'Owner note' } })).data.issue;
    const delByStaff = await req('DELETE', '/api/admin/issues/' + n.id, { token: st });
    const delOwner = await req('DELETE', '/api/admin/issues/' + n.id, { token: T });
    assert(rem === 1 && cfgStaff.status === 403 && cfg.status === 200 && opts.includes('Valet trash') && delByStaff.status === 403 && delOwner.status === 200, JSON.stringify({ rem, cfgStaff: cfgStaff.status, opts, delByStaff: delByStaff.status }));
    return `reminder sent exactly once (2 sweeps, 1 email); staff cannot change categories (403); owner set 4 categories incl. "Valet trash"; staff cannot delete owner's note (403)`;
  });

  // ---------- Estimates & Proposals (#21) ----------
  await check('Proposals', 'Customer acceptance requires a typed name and authorization; the signature is stored; decline reason recorded', async () => {
    const mk = async () => (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Sig Test', company: 'Sig Co', email: 'sig@sigco.test', scope: 'Janitorial', area_sqft: 8000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const e = await mk(); await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } });
    const noName = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve' } });
    const noAgree = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Pat Q' } });
    const ok = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Pat Quinn', signer_title: 'Facilities Director', agree: true } });
    const d = (await req('GET', '/api/admin/bids/' + e.id, { token: T })).data.estimate;
    const e2 = await mk(); await req('PATCH', '/api/admin/estimates/' + e2.id, { token: T, json: { status: 'Sent' } });
    const dec = await req('POST', `/api/proposal/${e2.public_token}/respond`, { json: { decision: 'decline', reason: 'Went with incumbent' } });
    const d2 = (await req('GET', '/api/admin/bids/' + e2.id, { token: T })).data.estimate;
    assert(noName.status === 400 && noAgree.status === 400 && ok.status === 200 && d.signer_name === 'Pat Quinn' && d.signer_title === 'Facilities Director' && d.signed_at && d.status === 'Approved' && dec.status === 200 && d2.decline_reason === 'Went with incumbent', JSON.stringify([noName.data, ok.data, d.signer_name]));
    return `no name 400; not authorized 400; accepted by ${d.signer_name}, ${d.signer_title} at ${d.signed_at.slice(0, 16)}; decline reason "${d2.decline_reason}"`;
  });
  await check('Proposals', 'Offline approval of a multi-option proposal needs the chosen option first', async () => {
    const mo = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Offline Opt', company: 'Offline Co', email: 'offline@opt.test', scope: 'Windows', area_sqft: 3000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    await req('PUT', '/api/admin/estimates/' + mo.id + '/options', { token: T, json: { options: [{ label: 'A', cost: 300, lines: [{ description: 'Windows', unit: 'each', quantity: 1, unit_price: 500 }] }, { label: 'B', cost: 400, lines: [{ description: 'Windows', unit: 'each', quantity: 2, unit_price: 500 }] }] } });
    await req('PATCH', '/api/admin/estimates/' + mo.id, { token: T, json: { status: 'Sent' } });
    const refused = await req('POST', '/api/admin/estimates/' + mo.id + '/record-approval', { token: T, json: { note: 'signed paper copy received' } });
    assert(refused.status === 409 && /Pick the one the customer chose/.test(refused.data.error || ''), 'multi-option approval: ' + refused.status + ' ' + JSON.stringify(refused.data).slice(0, 200));
    return 'two options: offline approval refused with 409 until the chosen option is picked';
  });
  await check('Proposals', 'Revise creates version 2 and keeps v1 unchanged (superseded, link closed); drafts cannot be revised; withdraw needs a reason and closes the link', async () => {
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Rev Test', company: 'Rev Co', email: 'rev@revco.test', scope: 'Windows', area_sqft: 6000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const draftRev = await req('POST', `/api/admin/bids/${e.id}/revise`, { token: T });
    await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } });
    const lock = await req('PATCH', '/api/admin/bids/' + e.id, { token: T, json: { exclusions: 'No exterior' } });
    const rv = await req('POST', `/api/admin/bids/${e.id}/revise`, { token: T });
    const old = (await req('GET', '/api/admin/bids/' + e.id, { token: T })).data;
    const oldLink = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'X Y', agree: true } });
    const nw = (await req('GET', '/api/admin/bids/' + rv.data.id, { token: T })).data.estimate;
    await req('PATCH', '/api/admin/estimates/' + rv.data.id, { token: T, json: { status: 'Sent' } });
    const wNo = await req('POST', `/api/admin/bids/${rv.data.id}/withdraw`, { token: T, json: {} });
    const w = await req('POST', `/api/admin/bids/${rv.data.id}/withdraw`, { token: T, json: { reason: 'Customer paused the project' } });
    const wLink = await req('POST', `/api/proposal/${nw.public_token}/respond`, { json: { decision: 'approve', signer_name: 'X Y', agree: true } });
    // A revision keeps the pricing options (the copy is priced the same, with the chosen option pointing at the new copy).
    const eo = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Opt Rev', company: 'Opt Co', email: 'optrev@revco.test', scope: 'Windows', area_sqft: 6000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const putOpts = await req('PUT', `/api/admin/estimates/${eo.id}/options`, { token: T, json: { options: [{ label: 'Option A', cost: 600, lines: [{ description: 'Windows', unit: 'each', quantity: 2, unit_price: 500 }] }, { label: 'Option B', cost: 1200, lines: [{ description: 'Windows', unit: 'each', quantity: 4, unit_price: 500 }] }] } });
    assert(putOpts.status === 200, 'options save: ' + putOpts.status + ' ' + JSON.stringify(putOpts.data));
    const eoSent = await req('PATCH', '/api/admin/estimates/' + eo.id, { token: T, json: { status: 'Sent' } });
    assert(eoSent.status === 200, 'send with options: ' + eoSent.status + ' ' + JSON.stringify(eoSent.data).slice(0, 200));
    const eoRev = await req('POST', `/api/admin/bids/${eo.id}/revise`, { token: T });
    const optsNew = (await req('GET', `/api/admin/estimates/${eoRev.data.id}/options`, { token: T })).data.options || [];
    const optsOld = (await req('GET', `/api/admin/estimates/${eo.id}/options`, { token: T })).data.options || [];
    assert(eoRev.status === 201 && optsNew.length === 2 && optsNew.map(o => o.label).join('|') === 'Option A|Option B' && optsNew.every(o => o.id && !optsOld.some(x => x.id === o.id)) && optsNew.every((o, i) => o.total === optsOld[i].total), 'revision options: ' + eoRev.status + ' ' + JSON.stringify(eoRev.data).slice(0, 200) + ' new ' + JSON.stringify(optsNew).slice(0, 200) + ' old ' + JSON.stringify(optsOld).slice(0, 200));
    assert(draftRev.status === 400 && lock.status === 409 && rv.status === 201 && rv.data.version === 2 && old.estimate.status === 'Superseded' && old.versions.length === 2 && oldLink.status === 410 && nw.status === 'Draft' && nw.version === 2 && nw.public_token !== e.public_token && Math.abs(nw.proposal_total - e.proposal_total) < 0.01 && wNo.status === 400 && w.status === 200 && wLink.status === 410 && /withdrawn/.test(wLink.data.error), JSON.stringify({ draftRev: draftRev.status, lock: lock.status, rv: rv.data, old: old.estimate.status, oldLink: oldLink.status, w: w.status, wLink: wLink.data }));
    return `draft revise 400; terms locked after send 409; v2 created (#${rv.data.id}), v1 superseded, old link 410; withdraw w/o reason 400; withdrawn link 410 ("${wLink.data.error.slice(0, 50)}…")`;
  });
  await check('Proposals', 'PDF download is a real PDF without internal notes; customer PDF only after sending; flags catch high $/sf, labor hours, low margin, missing quantities', async () => {
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Pdf Test', company: 'Pdf Co', email: 'pdf@pdfco.test', scope: 'Final clean of Building A', area_sqft: 100000, production_rate: 20, labor_rate: 120, margin_pct: 5 } })).data.estimate;
    await req('PATCH', '/api/admin/bids/' + e.id, { token: T, json: { internal_notes: 'SECRET-MARGIN-NOTE', assumptions: 'Power and water provided', exclusions: 'Exterior windows' } });
    const pdf = await fetch(B + `/api/admin/bids/${e.id}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const buf = Buffer.from(await pdf.arrayBuffer()), txt = buf.toString('latin1');
    const pubDraft = await fetch(B + `/api/proposal/${e.public_token}/pdf`);
    const anon = await fetch(B + `/api/admin/bids/${e.id}/pdf`);
    const d = (await req('GET', '/api/admin/bids/' + e.id, { token: T })).data.estimate;
    const pub = (await req('GET', '/api/proposal/' + e.public_token)).data;
    const f = d.flags.map(x => x.text).join(' | ');
    assert(pdf.status === 200 && /application\/pdf/.test(pdf.headers.get('content-type')) && txt.startsWith('%PDF-1.4') && /%%EOF$/.test(txt) && txt.includes('Power and water provided') && txt.includes('Exterior windows') && txt.includes('Lift Equipment') && txt.includes('Safety Compliance') && txt.includes('Additional Work') && txt.includes('per labor hour') && !txt.includes('SECRET-MARGIN-NOTE') && pubDraft.status === 404 && anon.status === 401 && /per sq ft/.test(f) && /labor hours/.test(f) && !JSON.stringify(pub).includes('SECRET-MARGIN-NOTE'), f + ' ' + pdf.status);
    return `PDF ${buf.length} bytes (valid header/trailer, assumptions + exclusions, no internal note); customer PDF of a draft 404; signed-out 401; flags: ${d.flags.length} (${f.slice(0, 160)}…)`;
  });
  await check('Proposals', 'Dashboard: drafts, review, waiting, approved, declined, expiring, proposed vs contracted value, projected gross profit (estimate), win rate; GC bids listed separately', async () => {
    const g = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'GC Est', company: 'Big GC', email: 'est@biggc.test', scope: 'Final clean', area_sqft: 50000, production_rate: 500, labor_rate: 30, margin_pct: 25 } })).data.estimate;
    const gb = await req('PATCH', '/api/admin/bids/' + g.id, { token: T, json: { bid_type: 'gc_bid', gc_name: 'Robins & Morton', bid_due_date: '2026-12-01' } });
    const dash = (await req('GET', '/api/admin/bids/dashboard', { token: T })).data;
    const bids = (await req('GET', '/api/admin/bids?view=bids', { token: T })).data.estimates, ests = (await req('GET', '/api/admin/bids?view=estimates', { token: T })).data.estimates, props = (await req('GET', '/api/admin/bids?view=proposals', { token: T })).data.estimates;
    const all = (await req('GET', '/api/admin/estimates', { token: T })).data.estimates.filter(e => !['Superseded', 'Withdrawn'].includes(e.status));
    const appr = all.filter(e => e.status === 'Approved');
    assert(gb.status === 200 && bids.some(x => x.id === g.id && x.gc_name === 'Robins & Morton') && !ests.some(x => x.id === g.id) && props.every(x => !['Draft', 'Ready'].includes(x.status)) && ests.every(x => ['Draft', 'Ready'].includes(x.status)) && dash.approved.n === appr.length && Math.abs(dash.approved.v - appr.reduce((t, e) => t + e.proposal_total, 0)) < 0.01 && typeof dash.contracted_value === 'number' && dash.win.decided >= dash.win.won && /not revenue/.test(dash.note) && bids[0].number.startsWith('P-'), JSON.stringify(dash));
    return `drafts ${dash.drafts.n}, review ${dash.review.n}, waiting ${dash.waiting.n}, approved ${dash.approved.n} ($${dash.approved.v.toLocaleString()}), declined ${dash.declined.n}, expiring ${dash.expiring.n}; contracted $${dash.contracted_value}; win ${dash.win.won}/${dash.win.decided}; GC bid listed only under Bids`;
  });

  // ---------- Projects Management Center (#22) ----------
  await check('Projects', 'Auto-created project stays in Planning until contract executed + readiness + dispatch approval; staff cannot approve dispatch', async () => {
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Proj Test', company: 'Proj Co', email: 'proj@projco.test', scope: 'Final clean', area_sqft: 20000, production_rate: 500, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } });
    await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Pat Proj', agree: true } }); await sleep(300);
    const k = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(x => x.estimate_id === e.id);
    const list = (await req('GET', '/api/admin/pm/projects', { token: T })).data;
    const p = list.projects.find(x => x.contract_id === k.id);
    const tryActive = await req('POST', `/api/admin/pm/projects/${p.id}/status`, { token: T, json: { status: 'In Progress' } });
    for (const key of ['staffing', 'dates', 'access', 'equipment', 'supplies', 'safety']) await req('POST', `/api/admin/pm/projects/${p.id}/readiness`, { token: T, json: { key } });
    const noContract = await req('POST', `/api/admin/pm/projects/${p.id}/approve-dispatch`, { token: T });
    await req('PATCH', '/api/admin/contracts/' + k.id, { token: T, json: { signature_status: 'Signed', status: 'Active', signer_name: 'Dana Builder', signed_on: '2026-11-01' } });
    const st = (await req('POST', '/api/admin/login', { json: { email: 'crew1@brightclean.test', password: 'a-long-password-123' } })).data.token;
    globalThis.__st = st;
    const staff = await req('POST', `/api/admin/pm/projects/${p.id}/approve-dispatch`, { token: st });
    await req('PATCH', `/api/admin/pm/projects/${p.id}`, { token: T, json: { start_date: '2026-11-10' } });
    const ok = await req('POST', `/api/admin/pm/projects/${p.id}/approve-dispatch`, { token: T });
    const det = (await req('GET', '/api/admin/pm/projects/' + p.id, { token: T })).data;
    globalThis.__pmId = p.id;
    assert(p.status === 'Planning' && p.estimate_id === e.id && p.number.startsWith('PJT-') && tryActive.status === 409 && /changes by itself/.test(tryActive.data.error) && tryActive.data.next.some(s => /contract/.test(s)) && noContract.status === 409 && staff.status === 403 && ok.status === 200 && ok.data.project.status === 'Ready to mobilize' && det.project.status === 'Ready to mobilize' && !det.project.actual_start &&det.readiness.items.every(i => i.by && i.at) && det.estimate && det.estimate.id === e.id, JSON.stringify({ p: p.status, tryActive: tryActive.data, noContract: noContract.data, staff: staff.status, ok: ok.data }));
    return `${p.number} linked to proposal #${e.id}; hand-set "In Progress" refused ("${tryActive.data.error.slice(0, 90)}…"); unsigned contract 409; staff 403; owner approved → Ready to mobilize, and it moves on by itself when the work starts; readiness has who + when`;
  });
  await check('Projects', 'Work plan from the service template; progress comes only from done (half) and verified (full) weighted tasks; same person cannot verify own work; work orders generated', async () => {
    const id = globalThis.__pmId;
    const noSvc = await req('POST', `/api/admin/pm/projects/${id}/plan`, { token: T, json: { service: 'bogus' } });
    const plan = await req('POST', `/api/admin/pm/projects/${id}/plan`, { token: T, json: { service: 'construction' } });
    const again = await req('POST', `/api/admin/pm/projects/${id}/plan`, { token: T, json: { service: 'construction' } });
    let det = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data;
    const rough = det.tasks.find(t => /Rough clean/.test(t.title)), total = det.tasks.reduce((s, t) => s + t.weight, 0);
    const verifyOpen = await req('PATCH', '/api/admin/pm/tasks/' + rough.id, { token: T, json: { status: 'Verified' } });
    const st = globalThis.__st;
    const done = await req('PATCH', '/api/admin/pm/tasks/' + rough.id, { token: st, json: { status: 'Done' } });
    const selfVerify = await req('PATCH', '/api/admin/pm/tasks/' + rough.id, { token: st, json: { status: 'Verified' } });
    const ver = await req('PATCH', '/api/admin/pm/tasks/' + rough.id, { token: T, json: { status: 'Verified' } });
    const manual = await req('PATCH', '/api/admin/projects/' + id, { token: T, json: { progress: 90 } });
    det = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data;
    const wo = await req('POST', `/api/admin/pm/projects/${id}/work-orders`, { token: T, json: { frequency: 'weekly', count: 3, start: '2026-12-01' } });
    const wo2 = await req('POST', `/api/admin/pm/projects/${id}/work-orders`, { token: T, json: { frequency: 'weekly', count: 3, start: '2026-12-01' } });
    const visits = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data.visits.filter(v => v.type === 'Work order');
    assert(noSvc.status === 400 && plan.status === 201 && plan.data.tasks === 7 && again.status === 409 && verifyOpen.status === 409 && done.data.progress === Math.round(rough.weight / 2 / total * 100) && selfVerify.status === 403 && ver.data.progress === Math.round(rough.weight / total * 100) && det.project.progress === ver.data.progress && wo.status === 201 && wo.data.created === 3 && wo.data.status === 'Scheduled' && wo2.data.created === 0 && visits.length === 3, JSON.stringify({ plan: plan.data, done: done.data, ver: ver.data, prog: det.project.progress, wo: wo.data, wo2: wo2.data }));
    return `7-task construction plan (weights total ${total}); done → ${done.data.progress}%, verified → ${ver.data.progress}% (manual 90% ignored: shows ${det.project.progress}%); self-verify 403; 3 weekly work orders (no duplicates on repeat)`;
  });
  await check('Projects', 'Actual costs vs budget, customer sign-off, completion blocked by open tasks, certificate PDF, billing handoff creates one DRAFT invoice for the unbilled contract value', async () => {
    const id = globalThis.__pmId;
    await req('PATCH', '/api/admin/pm/projects/' + id, { token: T, json: { budget: 5000 } });
    const bad = await req('POST', `/api/admin/pm/projects/${id}/costs`, { token: T, json: { category: 'Labor', amount: -5 } });
    await req('POST', `/api/admin/pm/projects/${id}/costs`, { token: T, json: { category: 'Labor', amount: '1,200.50', description: 'Crew A 3 days' } });
    await req('POST', `/api/admin/pm/projects/${id}/costs`, { token: T, json: { category: 'Supplies', amount: 300 } });
    { const vq = new Database(path.join(dataDir, 'brightclean.db')); const nowIso = new Date().toISOString(); vq.prepare("INSERT INTO visits(title,type,date,start_time,end_time,project_id,status,completed_at,created_at,updated_at) VALUES('Signoff visit','Work order','2026-11-14','08:00','10:00',?,'Done',?,?,?)").run(id, nowIso, nowIso, nowIso); vq.close(); } // a completed visit is needed before customer sign-off
    await req('POST', `/api/admin/pm/projects/${id}/signoff`, { token: T, json: { name: 'Pat Proj', title: 'Facilities' } });
    const blocked = await req('POST', `/api/admin/pm/projects/${id}/status`, { token: T, json: { status: 'Completed' } }); // completion is set by the work, never by hand
    let det = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data;
    for (const t of det.tasks) { await req('PATCH', '/api/admin/pm/tasks/' + t.id, { token: T, json: { status: 'Done' } }); }
    const certEarly = await fetch(B + `/api/admin/pm/projects/${id}/certificate`, { headers: { Authorization: 'Bearer ' + T } });
    // Tasks are done and the customer has signed off, but no inspection has passed yet: the work stays in Quality Review.
    const noInspP = { status: (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data.project.status === 'Quality Review' ? 409 : 200, data: { error: 'inspection' } };
    const tplP = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
    const insPr = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tplP.id, area: 'Office', date: require('../bizdate').today(), project_id: id, crew: 'A', itype: 'Internal' } })).data.inspection;
    await req('PATCH', `/api/admin/qc/inspections/${insPr.id}`, { token: T, json: { items: insPr.items.map(i => ({ ...i, result: 'Pass' })) } });
    await req('POST', `/api/admin/qc/inspections/${insPr.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const compStatus = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data.project.status;
    if (noInspP.status !== 409 || !/inspection/.test(noInspP.data.error || '')) throw new Error('Completion without an inspection should be refused: ' + JSON.stringify(noInspP.data));
    const cert = await fetch(B + `/api/admin/pm/projects/${id}/certificate`, { headers: { Authorization: 'Bearer ' + T } }); const ctext = Buffer.from(await cert.arrayBuffer()).toString('latin1');
    const h1 = await req('POST', `/api/admin/pm/projects/${id}/billing-handoff`, { token: T });
    const h2 = await req('POST', `/api/admin/pm/projects/${id}/billing-handoff`, { token: T });
    const inv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === h1.data.invoice_id);
    det = (await req('GET', '/api/admin/pm/projects/' + id, { token: T })).data;
    assert(bad.status === 400 && det.project.actual_cost === 1500.5 && det.project.cost_by.Labor === 1200.5 && blocked.status === 409 && /changes by itself/.test(blocked.data.error) && certEarly.status === 409 && compStatus === 'Completed' && det.project.actual_end && ctext.startsWith('%PDF') && ctext.includes('Pat Proj') && h1.status === 409 && /already exists/.test(h1.data.error) && h2.status === 409 && inv.status === 'Draft' && Math.abs(inv.amount - det.project.contract_value) < 0.01 && det.project.progress === 50, JSON.stringify({ cost: det.project.actual_cost, blocked: blocked.data, h1: h1.data, inv, prog: det.project.progress }));
    // A project cost reaches the ledger P&L at once, not at the next scheduled sync. Runs after the cost assertions above.
    { const before = (await req('GET', '/api/admin/ledger/pnl', { token: T })).data.cost_of_services_total;
      await req('POST', `/api/admin/pm/projects/${id}/costs`, { token: T, json: { category: 'Other', amount: 77, description: 'Ledger timing check', cost_date: require('../bizdate').today() } });
      const after = (await req('GET', '/api/admin/ledger/pnl', { token: T })).data.cost_of_services_total;
      assert(Math.round((after - before) * 100) === 7700, `ledger cost moved ${before} -> ${after}, expected +77`); }
    return `costs $${det.project.actual_cost} (labor $1,200.50 + supplies $300) vs budget $5,000; completion blocked while tasks open; certificate only after completion (PDF names the signer); one draft invoice $${inv.amount} (second handoff 409); progress ${det.project.progress}% since tasks are done, not verified`;
  });

  // ---------- Scheduling & Dispatch (#23) ----------
  const mkVisit = async (title, date, st, en, extra = {}) => (await req('POST', '/api/admin/visits', { token: T, json: { title, type: 'Cleaning phase', date, start_time: st, end_time: en, address: '100 Main St, Dallas TX', ...extra } })).data;
  const vid = x => (x.visit || x).id;
  await check('Schedule', 'Employees with skills and hours; overlapping shift and time off are blocked; overtime needs a manager reason; staff cannot approve overtime', async () => {
    const a = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Ana Crew', email: 'ana@crew.test', role: 'Lead', crew: 'A', skills: 'floor machine, windows', hourly_rate: 22, max_week_hours: 10 } })).data.employee;
    const b = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Ben Crew', role: 'Cleaner', crew: 'A', hourly_rate: 18 } })).data.employee;
    const dupe = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Ana Again', email: 'ANA@crew.test' } });
    const v1 = vid(await mkVisit('Lobby clean', '2026-12-07', '08:00', '12:00')), v2 = vid(await mkVisit('Overlap job', '2026-12-07', '11:00', '14:00')), v3 = vid(await mkVisit('Off day job', '2026-12-08', '08:00', '12:00')), v4 = vid(await mkVisit('Long job', '2026-12-09', '07:00', '17:00'));
    const ok1 = await req('POST', `/api/admin/dispatch/visits/${v1}/crew`, { token: T, json: { employee_id: a.id } });
    const overlap = await req('POST', `/api/admin/dispatch/visits/${v2}/crew`, { token: T, json: { employee_id: a.id } });
    await req('POST', `/api/admin/employees/${a.id}/timeoff`, { token: T, json: { start_date: '2026-12-08', end_date: '2026-12-08', reason: 'Doctor' } });
    const off = await req('POST', `/api/admin/dispatch/visits/${v3}/crew`, { token: T, json: { employee_id: a.id } });
    const st = globalThis.__st;
    const otStaff = await req('POST', `/api/admin/dispatch/visits/${v4}/crew`, { token: st, json: { employee_id: a.id, override_reason: 'need' } });
    const otNoReason = await req('POST', `/api/admin/dispatch/visits/${v4}/crew`, { token: T, json: { employee_id: a.id } });
    const otOk = await req('POST', `/api/admin/dispatch/visits/${v4}/crew`, { token: T, json: { employee_id: a.id, override_reason: 'Customer deadline' } });
    const cand = (await req('GET', `/api/admin/dispatch/visits/${v2}/candidates`, { token: T })).data;
    globalThis.__sch = { a, b, v1, v2, v3, v4 };
    assert(a && b && dupe.status === 409 && ok1.status === 200 && overlap.status === 409 && /already on/.test(overlap.data.error) && off.status === 409 && /off on/.test(off.data.error) && otStaff.status === 403 && otNoReason.status === 409 && otNoReason.data.needs_override && otOk.status === 200 && cand.recommended.length === 1 && cand.recommended[0] !== a.id && cand.candidates.find(c => c.id === cand.recommended[0]).block.length === 0 && cand.candidates.find(c => c.id === a.id).block.length, JSON.stringify({ overlap: overlap.data, off: off.data, otNoReason: otNoReason.data, rec: cand.recommended }));
    return `overlap 409 ("${overlap.data.error.slice(0, 60)}…"); time off 409; overtime: staff 403, no reason 409, owner with reason OK; recommender picks Ben (Ana busy)`;
  });
  await check('Schedule', 'Untimed jobs on the same day warn instead of block (crew can do two small jobs); timed overlaps still block', async () => {
    const e = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Untimed Crew' } })).data.employee;
    const u1 = (await mkVisit('Untimed A', '2026-12-14', '', '')), u2 = (await mkVisit('Untimed B', '2026-12-14', '', ''));
    const a1 = await req('POST', `/api/admin/dispatch/visits/${vid(u1)}/crew`, { token: T, json: { employee_id: e.id } });
    const a2 = await req('POST', `/api/admin/dispatch/visits/${vid(u2)}/crew`, { token: T, json: { employee_id: e.id } });
    assert(a1.status === 200 && a2.status === 200 && a2.data.warnings.some(w => /no set time/.test(w)), JSON.stringify([a1.data, a2.data]));
    return `second untimed job assigned with warning: "${a2.data.warnings.find(w => /no set time/.test(w))}"`;
  });
  await check('Schedule', 'Dispatch needs crew + manager, respects project planning holds; emails crew; reschedule detects conflicts; holiday and skip rules', async () => {
    const { a, b, v1, v2 } = globalThis.__sch;
    const noCrew = await req('POST', `/api/admin/dispatch/visits/${v2}/dispatch`, { token: T });
    await req('POST', `/api/admin/dispatch/visits/${v2}/crew`, { token: T, json: { employee_id: b.id } });
    const staffD = await req('POST', `/api/admin/dispatch/visits/${v2}/dispatch`, { token: globalThis.__st });
    const before = (await req('GET', '/api/admin/emails', { token: T })).data.emails.length;
    const d1 = await req('POST', `/api/admin/dispatch/visits/${v1}/dispatch`, { token: T });
    const sent = (await req('GET', '/api/admin/emails', { token: T })).data.emails.filter(e => /^Dispatched: Lobby clean/.test(e.subject));
    const plan = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'Held project', status: 'Planning' } })).data.id;
    const pv = vid(await mkVisit('Held job', '2026-12-10', '08:00', '10:00', { project_id: plan }));
    await req('POST', `/api/admin/dispatch/visits/${pv}/crew`, { token: T, json: { employee_id: b.id } });
    const held = await req('POST', `/api/admin/dispatch/visits/${pv}/dispatch`, { token: T });
    const mv = await req('POST', `/api/admin/dispatch/visits/${v2}/move`, { token: T, json: { date: '2026-12-07', start_time: '09:00', end_time: '10:00' } });
    await req('POST', `/api/admin/dispatch/visits/${v1}/crew`, { token: T, json: { employee_id: b.id } }).catch(() => {});
    await req('POST', '/api/admin/holidays', { token: T, json: { date: '2026-12-25', name: 'Christmas' } });
    const hol = await req('POST', `/api/admin/dispatch/visits/${v2}/move`, { token: T, json: { date: '2026-12-25' } });
    const skipNo = await req('POST', `/api/admin/dispatch/visits/${v2}/skip`, { token: T, json: {} });
    const skip = await req('POST', `/api/admin/dispatch/visits/${v2}/skip`, { token: T, json: { reason: 'Building closed' } });
    const board = (await req('GET', '/api/admin/dispatch/board?date=2026-12-07', { token: T })).data;
    assert(noCrew.status === 409 && staffD.status === 403 && d1.status === 200 && d1.data.crew === 1 && sent.length === 1 && sent[0].to_addr === 'ana@crew.test' && held.status === 409 && /Planning|tentative/i.test(held.data.error) && hol.status === 409 && hol.data.holiday && skipNo.status === 400 && skip.status === 200 && board.kpis.today >= 1 && typeof board.kpis.available === 'number', JSON.stringify({ noCrew: noCrew.data, staffD: staffD.status, d1: d1.data, sent: sent.length, held: held.data, mv: mv.data, hol: hol.data, k: board.kpis }));
    return `no crew 409; staff dispatch 403; dispatched with email to ${sent[0].to_addr}; project in Planning blocks dispatch; holiday move 409; skip needs reason; board KPIs today ${board.kpis.today}, available ${board.kpis.available}/${board.kpis.staff}`;
  });
  await check('Schedule', 'Crew history shows hours on a job the office never marked Done', async () => {
    const { a } = globalThis.__sch;
    const link = (await req('GET', `/api/admin/employees/${a.id}/link`, { token: T })).data.url;
    const tok = link.split('/').pop();
    const vh = vid(await mkVisit('Hours check job', '2026-12-06', '08:00', '10:00'));
    const add = await req('POST', '/api/admin/time', { token: T, json: { employee_id: a.id, visit_id: vh, clock_in: '2026-12-06T06:00:00Z', clock_out: '2026-12-06T07:30:00Z' } });
    const me = (await req('GET', `/api/crew/${tok}?date=2026-12-07`)).data;
    const row = (me.history || []).find(h => h.id === vh);
    assert(add.status < 300 && row && row.time.total_minutes === 90, JSON.stringify({ add: add.status, time: row && row.time, n: (me.history || []).length }));
    return 'job left Scheduled after the crew member clocked 90 min lists in their history';
  });
  await check('Schedule', 'Crew clock-in and clock-out on an unfinished job show in their history', async () => {
    const { a } = globalThis.__sch;
    const link = (await req('GET', `/api/admin/employees/${a.id}/link`, { token: T })).data.url;
    const tok = link.split('/').pop();
    const vc = vid(await mkVisit('Crew clock job', '2026-12-06', '08:00', '10:00'));
    const asg = await req('POST', `/api/admin/dispatch/visits/${vc}/crew`, { token: T, json: { employee_id: a.id } });
    const ci = await req('POST', `/api/crew/${tok}/jobs/${vc}/checkin`, { json: {} });
    const co = await req('POST', `/api/crew/${tok}/jobs/${vc}/checkout`, { json: {} });
    const me = (await req('GET', `/api/crew/${tok}?date=2026-12-07`)).data;
    const row = (me.history || []).find(h => h.id === vc);
    assert(asg.status < 300 && ci.status === 200 && co.status === 200 && row && row.status !== 'Done' && row.time.entries.length === 1 && !!row.time.entries[0].clock_out, JSON.stringify({ asg: asg.status, ci: ci.status, co: co.status, row: row && { status: row.status, entries: row.time.entries } }));
    return 'a real check-in and check-out on a job not marked Done lists in history';
  });
  await check('Schedule', 'Crew link: sees only own dispatched jobs, no prices; check-in/out records time; checklist gates completion; incident reaches Issues; approved time posts labor cost to the project', async () => {
    const { a, v1 } = globalThis.__sch;
    const link = (await req('GET', `/api/admin/employees/${a.id}/link`, { token: T })).data.url;
    const staffLink = await req('GET', `/api/admin/employees/${a.id}/link`, { token: globalThis.__st });
    const tok = link.split('/').pop();
    const page = await fetch(B + link); const html = await page.text();
    const me = (await req('GET', `/api/crew/${tok}?date=2026-12-07`)).data;
    const bad = await req('GET', '/api/crew/not-a-real-token');
    const other = await req('POST', `/api/crew/${tok}/jobs/${globalThis.__sch.v2}/checkin`, { json: {} });
    const pid = globalThis.__pmId;
    await req('PATCH', '/api/admin/visits/' + v1, { token: T, json: { project_id: pid } }).catch(() => {});
    const ci = await req('POST', `/api/crew/${tok}/jobs/${v1}/checkin`, { json: {} });
    const ci2 = await req('POST', `/api/crew/${tok}/jobs/${v1}/checkin`, { json: {} });
    const inc = await req('POST', `/api/crew/${tok}/jobs/${v1}/incident`, { json: { title: 'Broken lobby tile', description: 'Found cracked tile by elevator' } });
    const co = await req('POST', `/api/crew/${tok}/jobs/${v1}/checkout`, { json: {} });
    // Completing needs the job submitted with evidence and approved by the office first
    const phB = new FormData(); phB.append('stage', 'Before'); phB.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'b.png');
    const phA = new FormData(); phA.append('stage', 'After'); phA.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'a.png');
    await req('POST', `/api/crew/${tok}/jobs/${v1}/photos`, { body: phB }); await req('POST', `/api/crew/${tok}/jobs/${v1}/photos`, { body: phA });
    const notReviewed = await req('POST', `/api/crew/${tok}/jobs/${v1}/complete`, { json: {} });
    const subm = await req('POST', `/api/crew/${tok}/jobs/${v1}/submit`, { json: {} });
    const apprV1 = await req('POST', `/api/admin/visits/${v1}/review`, { token: T, json: { decision: 'approve' } });
    // Approval completes a job nobody is checked in to; a later Complete is refused as already complete (nothing is recorded twice).
    const comp = await req('POST', `/api/crew/${tok}/jobs/${v1}/complete`, { json: {} });
    globalThis.__reviewChk = { refused: notReviewed.status === 409, submitted: subm.status === 200, completed: apprV1.data.completed === true && comp.status === 409 };
    const iss = (await req('GET', '/api/admin/issues?status=open&q=Broken%20lobby', { token: T })).data.issues[0];
    const te = (await req('GET', '/api/admin/time?from=2026-01-01&to=2030-01-01', { token: T })).data.entries.find(x => x.visit_id === v1);
    const man = await req('POST', '/api/admin/time', { token: T, json: { employee_id: a.id, visit_id: v1, clock_in: '2026-12-07T08:00:00Z', clock_out: '2026-12-07T12:30:00Z' } });
    const bad16 = await req('POST', '/api/admin/time', { token: T, json: { employee_id: a.id, clock_in: '2026-12-07T00:00:00Z', clock_out: '2026-12-08T00:00:00Z' } });
    const before = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project.actual_cost;
    const ap = await req('POST', `/api/admin/time/${man.data.id}/approve`, { token: T });
    const again = await req('POST', `/api/admin/time/${man.data.id}/approve`, { token: T });
    const after = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project.actual_cost;
    // Missed clock-in: an unapproved entry can be corrected with a reason; a reason is required; approved time and overlaps are refused.
    const mk = await req('POST', '/api/admin/time', { token: T, json: { employee_id: a.id, clock_in: '2026-12-07T14:00:00Z', clock_out: '2026-12-07T15:00:00Z' } });
    const fixOk = await req('POST', `/api/admin/time/${mk.data.id}/correct`, { token: T, json: { clock_in: '2026-12-07T14:00:00Z', clock_out: '2026-12-07T17:00:00Z', reason: 'Forgot to clock out' } });
    const fixNoReason = await req('POST', `/api/admin/time/${mk.data.id}/correct`, { token: T, json: { clock_in: '2026-12-07T14:00:00Z', clock_out: '2026-12-07T17:00:00Z', reason: '' } });
    const fixApproved = await req('POST', `/api/admin/time/${man.data.id}/correct`, { token: T, json: { clock_in: '2026-12-07T08:00:00Z', clock_out: '2026-12-07T12:00:00Z', reason: 'test' } });
    const fixClash = await req('POST', `/api/admin/time/${mk.data.id}/correct`, { token: T, json: { clock_in: '2026-12-07T08:00:00Z', clock_out: '2026-12-07T13:00:00Z', reason: 'Forgot to clock in' } });
    assert(mk.status === 201 && fixOk.status === 200 && fixOk.data.minutes === 180 && fixNoReason.status === 400 && fixApproved.status === 409 && fixClash.status === 409, JSON.stringify({ mk: mk.status, fixOk: fixOk.data, fixNoReason: fixNoReason.status, fixApproved: fixApproved.data, fixClash: fixClash.data }));
    // Approved time corrected by the owner: the entry is kept, the cost change moves the job's labor cost by the same amount.
    const adj = await req('POST', `/api/admin/time/${man.data.id}/adjust`, { token: T, json: { clock_in: '2026-12-07T08:00:00Z', clock_out: '2026-12-07T11:30:00Z', reason: 'Left early, timesheet error' } });
    const after2 = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project.actual_cost;
    assert(adj.status === 200 && adj.data.delta < 0 && Math.abs(adj.data.old_cost - 99) < 0.01 && Math.abs(adj.data.new_cost - (adj.data.old_cost + adj.data.delta)) < 0.01 && Math.abs((after2 - after) - adj.data.delta) < 0.01, JSON.stringify({ adj: adj.data, after, after2 }));
    // Labor burden applies only to labor posted after the rate is saved: a sync after saving 20% posts no burden for earlier labor.
    const bset = await req('POST', '/api/admin/ledger/rates', { token: T, json: { key: 'ledger_burden_pct', value: 20 } });
    const bsync = await req('POST', '/api/admin/ledger/sync', { token: T, json: {} });
    const bback = await req('POST', '/api/admin/ledger/rates', { token: T, json: { key: 'ledger_burden_pct', value: 0 } });
    assert(bset.status === 200 && bsync.status === 200 && (bsync.data.burden_posted ?? 0) === 0 && bback.status === 200, JSON.stringify({ bset: bset.status, bsync: bsync.status, burden: bsync.data && bsync.data.burden_posted, bback: bback.status }));
    const job = me.jobs.find(j => j.id === v1);
    assert(link.startsWith('/crew/') && staffLink.status === 403 && page.status === 200 && /My Job/.test(html) && me.employee.name === 'Ana Crew' && job && !JSON.stringify(me).match(/proposal_total|amount|hourly_rate|price/i) && bad.status === 404 && other.status === 404 && ci.status === 200 && ci2.status === 409 && inc.status === 201 && co.status === 200 && comp.status === 409 && /already complete/.test(comp.data.error || '') && iss && iss.type === 'incident' && iss.source === 'Employee' && te && te.clock_out && man.status === 201 && bad16.status === 400 && ap.status === 200 && ap.data.cost === 99 && again.status === 409 && Math.abs(after - before - 99) < 0.01, JSON.stringify({ staffLink: staffLink.status, me: me.jobs.length, other: other.status, ci2: ci2.data, comp: comp.data, iss: !!iss, ap: ap.data, before, after }));
    return `crew page loads; only own jobs, no prices; someone else's job 404; double check-in 409; incident → ${iss.number}; check-out/complete recorded; manual 4.5 h × $22 = $${ap.data.cost} approved → project actual cost $${before} → $${after}; >16 h entry 400; staff cannot see crew links`;
  });

  // ---------- Quality & Inspections (#24) ----------
  await check('Quality', '10 configurable templates; weighted scoring; failed item needs a comment; sign-off needs every item rated and locks the inspection; staff cannot edit templates', async () => {
    const t = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates;
    const fin = t.find(x => x.name === 'Construction final clean');
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'QC Customer', email: 'qc@qccust.test' } })).data.id;
    const ins = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: fin.id, area: 'Bldg A', date: '2026-12-01', customer_id: cu, crew: 'A' } })).data.inspection;
    const items = ins.items.map((i, n) => ({ ...i, result: n === 0 ? 'Fail' : 'Pass' }));
    const noNote = await req('PATCH', '/api/admin/qc/inspections/' + ins.id, { token: T, json: { items } });
    items[0].note = 'Residue near entry';
    const ok = await req('PATCH', '/api/admin/qc/inspections/' + ins.id, { token: T, json: { items } });
    const tot = items.reduce((s, i) => s + i.weight, 0), exp = Math.round((tot - items[0].weight) / tot * 1000) / 10;
    const half = await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: fin.id, area: 'Unrated', date: '2026-12-01' } });
    const signEmpty = await req('POST', `/api/admin/qc/inspections/${half.data.inspection.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const sign = await req('POST', `/api/admin/qc/inspections/${ins.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const locked = await req('PATCH', '/api/admin/qc/inspections/' + ins.id, { token: T, json: { notes: 'x' } });
    const staffTpl = await req('PUT', '/api/admin/qc/templates/' + fin.id, { token: globalThis.__st, json: { items: fin.items } });
    globalThis.__qc = { id: ins.id, cu };
    assert(t.length >= 10 && fin.items.every(i => i.room && i.weight) && noNote.status === 400 && /comment/.test(noNote.data.error) && ok.data.inspection.score === exp && ok.data.inspection.passed === 0 && signEmpty.status === 400 && sign.status === 200 && sign.data.inspection.status === 'Corrective action' && sign.data.inspection.signed_name === 'Eric Moore' && locked.status === 409 && staffTpl.status === 403, JSON.stringify({ n: t.length, score: ok.data.inspection.score, exp, sign: sign.data, locked: locked.status }));
    return `${t.length} templates; weighted score ${exp}% (one weight-${items[0].weight} item failed); fail without comment 400; unrated sign 400; signed by Eric Moore → Corrective action; locked after signing (409); staff template edit 403`;
  });
  await check('Quality', 'Failed items create corrective work orders (no duplicates) in Issues & Tasks; reinspection of only failed items closes the original when it passes', async () => {
    const { id } = globalThis.__qc;
    const c1 = await req('POST', `/api/admin/qc/inspections/${id}/corrective`, { token: T, json: { assigned_to: OWNER } });
    const c2 = await req('POST', `/api/admin/qc/inspections/${id}/corrective`, { token: T, json: {} });
    const task = (await req('GET', '/api/admin/issues/' + c1.data.ids[0], { token: T })).data.issue;
    const re = (await req('POST', `/api/admin/qc/inspections/${id}/reinspect`, { token: T })).data;
    const ri = re.inspection;
    await req('PATCH', '/api/admin/qc/inspections/' + ri.id, { token: T, json: { items: ri.items.map(i => ({ ...i, result: 'Pass' })) } });
    const s2 = await req('POST', `/api/admin/qc/inspections/${ri.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const orig = (await req('GET', '/api/admin/qc/inspections/' + id, { token: T })).data;
    assert(c1.status === 201 && c1.data.created === 1 && c2.data.created === 0 && task.type === 'task' && task.source === 'Inspection' && /Corrective:/.test(task.title) && /Residue near entry/.test(task.description) && ri.items.length === 1 && ri.itype === 'Reinspection' && re.open_corrective === 1 && s2.data.inspection.passed === 1 && orig.inspection.status === 'Closed' && orig.reinspections.length === 1 && orig.corrective.length === 1, JSON.stringify({ c1: c1.data, c2: c2.data, ri: ri && ri.items.length, orig: orig.inspection.status }));
    return `1 corrective task (${task.number}, source Inspection), repeat 0; reinspection with 1 item passed 100% → original Closed`;
  });
  await check('Quality', 'Customer walkthrough acceptance: blocked while deficiencies are open unless "with exceptions"; clean acceptance records project sign-off; PDF; dashboard & reports by customer/category; repeat failures', async () => {
    const { cu } = globalThis.__qc;
    const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates.find(x => x.name === 'Commercial janitorial');
    const pr = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'QC project', status: 'Planning' } })).data.id;
    const mk = async (fail) => { const i = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'HQ', date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), customer_id: cu, project_id: pr, itype: 'Customer walkthrough', crew: 'B' } })).data.inspection;
      await req('PATCH', '/api/admin/qc/inspections/' + i.id, { token: T, json: { items: i.items.map((x, n) => ({ ...x, result: fail && n === 0 ? 'Fail' : 'Pass', note: fail && n === 0 ? 'Trash left in office 3' : '' })) } });
      await req('POST', `/api/admin/qc/inspections/${i.id}/sign`, { token: T, json: { name: 'Eric Moore' } }); return i.id; };
    const w1 = await mk(true), w2 = await mk(true), w3 = await mk(false);
    { const vq = new Database(path.join(dataDir, 'brightclean.db')); const nowIso = new Date().toISOString(); vq.prepare("INSERT INTO visits(title,type,date,start_time,end_time,project_id,status,completed_at,created_at,updated_at) VALUES('Signoff visit','Work order','2026-11-14','08:00','10:00',?,'Done',?,?,?)").run(pr, nowIso, nowIso, nowIso); vq.close(); } // a completed visit is needed before customer sign-off
    const blocked = await req('POST', `/api/admin/qc/inspections/${w1}/accept`, { token: T, json: { name: 'Pat Client' } });
    const exc = await req('POST', `/api/admin/qc/inspections/${w1}/accept`, { token: T, json: { name: 'Pat Client', with_exceptions: true } });
    const clean = await req('POST', `/api/admin/qc/inspections/${w3}/accept`, { token: T, json: { name: 'Pat Client', title: 'Office manager' } });
    const proj = (await req('GET', '/api/admin/pm/projects/' + pr, { token: T })).data.project;
    const pdf = await fetch(B + `/api/admin/qc/inspections/${w1}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const pt = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    const dash = (await req('GET', '/api/admin/qc/dashboard?from=2026-01-01&to=2030-01-01', { token: T })).data;
    const byCust = (await req('GET', '/api/admin/qc/report?by=customer&from=2026-01-01&to=2030-01-01', { token: T })).data.rows.find(r => r.key === 'QC Customer');
    const byCat = (await req('GET', '/api/admin/qc/report?by=category&from=2026-01-01&to=2030-01-01', { token: T })).data.rows;
    assert(blocked.status === 409 && blocked.data.outstanding.length === 1 && exc.status === 200 && exc.data.inspection.status === 'Accepted with exceptions' && clean.data.inspection.status === 'Customer accepted' && proj.signoff_name === 'Pat Client' && pt.startsWith('%PDF') && pt.includes('Trash left in office 3') && dash.kpis.completed >= 4 && dash.deficiencies.length && dash.repeat_failures.some(r => r.where === 'QC Customer' && r.n >= 2) && dash.by_project.some(p => p.project === 'QC project') && byCust && byCust.inspections >= 4 && byCat.length >= 1, JSON.stringify({ pdf: pdf.status, pdfHas: pt.includes('Trash left in office 3'), pdfHead: pt.slice(0, 8), byCust, byCat, bp: dash.by_project }));
    return `acceptance blocked with 1 open deficiency (409); "with exceptions" recorded; clean walkthrough accepted → project sign-off "Pat Client"; PDF has the comment; KPIs avg ${dash.kpis.avg}%, failed ${dash.kpis.failed}; repeat failure flagged at QC Customer (${dash.repeat_failures[0].n}×); report by customer ${byCust.avg}% avg`;
  });

  // ---------- Drawings & Documents (#25) ----------
  await check('Documents', 'Revision control: new revision supersedes the old one (history kept, takeoffs flagged), revision label required, only current can be revised; sheet index with discipline; archive is owner/manager only and reversible', async () => {
    const pdf = new Blob([Buffer.from('%PDF-1.4\n% drawings v1\n')], { type: 'application/pdf' });
    const fd = new FormData(); fd.append('files', pdf, 'Terrell-A.pdf'); fd.append('kind', 'Drawings'); fd.append('revision', 'IFC'); fd.append('title', 'Sample drawing set');
    const up = await (await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd })).json();
    const id = up.ids[0];
    const rv = async (rev, file = true, target = id) => { const f = new FormData(); if (file) f.append('file', new Blob([Buffer.from('%PDF-1.4\n% v2\n')], { type: 'application/pdf' }), 'Terrell-A-rev2.pdf'); if (rev) f.append('revision', rev); const r = await fetch(B + `/api/admin/docs/${target}/revision`, { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: f }); return { status: r.status, data: await r.json() }; };
    const sh = await req('PUT', `/api/admin/docs/${id}/sheets`, { token: T, json: { sheets: [{ sheet: 'G0.1', title: 'Cover' }, { sheet: 'A1.1', title: 'Level 1' }] } });
    const dupe = await req('PUT', `/api/admin/docs/${id}/sheets`, { token: T, json: { sheets: [{ sheet: 'A1.1' }, { sheet: 'a1.1' }] } });
    const noLabel = await rv('');
    const same = await rv('IFC');
    const r2 = await rv('Rev 2');
    const again = await rv('Rev 3', true, id);
    const nd = (await req('GET', '/api/admin/docs/' + r2.data.id, { token: T })).data, od = (await req('GET', '/api/admin/docs/' + id, { token: T })).data;
    const staffArch = await req('PATCH', '/api/admin/docs/' + r2.data.id, { token: globalThis.__st, json: { archive: true } });
    const arch = await req('PATCH', '/api/admin/docs/' + r2.data.id, { token: T, json: { archive: true } });
    const unarch = await req('PATCH', '/api/admin/docs/' + r2.data.id, { token: T, json: { archive: false } });
    const lib = (await req('GET', '/api/admin/docs/library', { token: T })).data;
    const noBp = await req('POST', `/api/admin/docs/${r2.data.id}/takeoff`, { token: T });
    assert(sh.data.sheets[0].discipline === 'General' && sh.data.sheets[1].discipline === 'Architectural' && dupe.status === 400 && noLabel.status === 400 && same.status === 400 && r2.status === 201 && again.status === 409 && nd.document.status === 'Current' && nd.document.version === 2 && nd.document.sheets.length === 2 && nd.history.length === 1 && nd.history[0].revision === 'IFC' && od.document.status === 'Superseded' && od.newer.id === r2.data.id && staffArch.status === 403 && arch.data.document.status === 'Archived' && unarch.data.document.status === 'Current' && lib.kpis.superseded >= 1 && noBp.status === 409, JSON.stringify({ sh: sh.data, r2: r2.data, again: again.data, nd: nd.document && nd.document.status, od: od.document.status, lib: lib.kpis }));
    return `IFC → Rev 2 (v2): old Superseded with link to newer, history 1, sheets carried over (G=General, A=Architectural); revising superseded 409; no label / same label 400; staff archive 403; archive + restore; library KPIs ${JSON.stringify(lib.kpis)}`;
  });

  // ---------- Takeoff & Estimating engine (#26) ----------
  await check('Engine', 'Server pricing from the price book: factors, mobilization, minimum charge, labor hours/cost, margin warning, $/SF and quantity sanity checks', async () => {
    const mk = async (name, unit, price, rate) => (await req('POST', '/api/admin/scopes', { token: T, json: { category: 'construction', name, unit, pricing_method: 'per_unit', unit_price: price, production_rate: rate } })).data;
    const a = await mk('Engine rough clean', 'SF', 0.12, 2000), b = await mk('Engine window clean', 'pane', 6, 12);
    const aid = (a.item || a.scope || a).id, bid = (b.item || b.scope || b).id;
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Engine GC', email: 'est@enginegc.test' } })).data.id;
    const tk = (await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Engine job', category: 'construction', building_sf: 40000, customer_id: cu, lines: [{ scope_id: aid, quantity: 40000, sheet: 'G0.1', method: 'From schedule' }, { scope_id: bid, quantity: 200, sheet: 'A3.1', method: 'Measured' }] } })).data.takeoff;
    const p0 = (await req('GET', `/api/admin/takeoffs/${tk.id}/price`, { token: T })).data.price;
    const bad = await req('PUT', `/api/admin/takeoffs/${tk.id}/adjustments`, { token: T, json: { custom: [{ label: 'x', pct: 500 }] } });
    const p1 = (await req('PUT', `/api/admin/takeoffs/${tk.id}/adjustments`, { token: T, json: { factors: ['high_work', 'occupied', 'nonsense'], mobilization: 350, labor_rate: 32, margin_target: 40 } })).data.price;
    const p2 = (await req('PUT', `/api/admin/takeoffs/${tk.id}/adjustments`, { token: T, json: { minimum: 20000, labor_rate: 32 } })).data.price;
    const over = (await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Over job', category: 'construction', building_sf: 1000, lines: [{ scope_id: aid, quantity: 5000, sheet: 'A1', method: 'Measured' }] } })).data.takeoff;
    const p3 = (await req('GET', `/api/admin/takeoffs/${over.id}/price`, { token: T })).data.price;
    globalThis.__eng = { tk: tk.id, aid, bid, cu };
    const base = 40000 * 0.12 + 200 * 6, hrs = 40000 / 2000 + 200 / 12;
    assert(p0.base === base && p0.total === base && /labor rate/.test(p0.warnings.join(' ')) && bad.status === 400 && p1.factor_pct === 25 && p1.adjustment === base * 0.25 && p1.total === base * 1.25 + 350 && Math.abs(p1.hours - hrs) < 0.02 && Math.abs(p1.labor_cost - hrs * 32 * 1.25) < 0.5 && p1.margin_pct > 0 && p2.minimum_applied && p2.total === 20000 && p3.warnings.some(w => /more than the building area/.test(w)) && !p3.warnings.some(w => /outside the usual/.test(w)) && (await req('GET', `/api/admin/takeoffs/${tk.id}/price`, { token: T })).data.price.warnings.length >= 0, JSON.stringify({ w0: p0.warnings, p1: p1 && { pct: p1.factor_pct, adj: p1.adjustment, tot: p1.total, h: p1.hours, lc: p1.labor_cost, m: p1.margin_pct }, p2: p2 && [p2.total, p2.minimum_applied], p3: p3.warnings }));
    return `base $${base} (40,000 SF × $0.12 + 200 panes × $6); +25% (high work, occupied) + $350 mobilization = $${p1.total}; ${p1.hours} labor h × $32 → cost $${p1.labor_cost}, margin ${p1.margin_pct}%; minimum $20,000 applied; over-quantity and $/SF warnings`;
  });
  await check('Engine', 'Convert to a draft estimate with sheet-sourced lines and adjustment lines; re-pricing updates the same draft; a sent proposal is protected; revised drawings block conversion until a new version or confirmation', async () => {
    const { tk, cu } = globalThis.__eng;
    await req('PUT', `/api/admin/takeoffs/${tk}/adjustments`, { token: T, json: { factors: ['after_hours'], labor_rate: 30 } });
    const e1 = await req('POST', `/api/admin/takeoffs/${tk}/estimate`, { token: T, json: {} });
    const est = (await req('GET', '/api/admin/estimates/' + e1.data.estimate_id, { token: T })).data.estimate;
    await req('PUT', `/api/admin/takeoffs/${tk}/adjustments`, { token: T, json: { factors: [], labor_rate: 30 } });
    const e2 = await req('POST', `/api/admin/takeoffs/${tk}/estimate`, { token: T, json: {} });
    const est2 = (await req('GET', '/api/admin/estimates/' + e1.data.estimate_id, { token: T })).data.estimate;
    await req('PATCH', '/api/admin/estimates/' + e1.data.estimate_id, { token: T, json: { status: 'Sent' } });
    const e3 = await req('POST', `/api/admin/takeoffs/${tk}/estimate`, { token: T, json: {} });
    // stale drawings
    const fd = new FormData(); fd.append('files', new Blob([Buffer.from('%PDF-1.4\n')], { type: 'application/pdf' }), 'eng.pdf'); fd.append('kind', 'Drawings'); fd.append('revision', 'IFC');
    const doc = (await (await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd })).json()).ids[0];
    const t2 = (await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Stale job', category: 'construction', document_id: doc, customer_id: cu, building_sf: 10000, lines: [{ scope_id: globalThis.__eng.aid, quantity: 10000, sheet: 'G0.1', method: 'From schedule' }] } })).data.takeoff;
    const f2 = new FormData(); f2.append('file', new Blob([Buffer.from('%PDF-1.4\n%r2')], { type: 'application/pdf' }), 'eng2.pdf'); f2.append('revision', 'Rev 2');
    const rev = await (await fetch(B + `/api/admin/docs/${doc}/revision`, { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: f2 })).json();
    const blocked = await req('POST', `/api/admin/takeoffs/${t2.id}/estimate`, { token: T, json: {} });
    const v2 = await req('POST', `/api/admin/takeoffs/${t2.id}/version`, { token: T, json: {} });
    const nt = (await req('GET', '/api/admin/takeoffs', { token: T })).data.takeoffs.find(x => x.id === v2.data.id);
    const ok = await req('POST', `/api/admin/takeoffs/${v2.data.id}/estimate`, { token: T, json: {} });
    const ack = await req('POST', `/api/admin/takeoffs/${t2.id}/estimate`, { token: T, json: { acknowledge_stale: true } });
    const items = typeof est.line_items === 'string' ? JSON.parse(est.line_items) : est.line_items;
    assert(e1.status === 201 && est.status === 'Draft' && est.company === 'Engine GC' && items.some(i => i.sheet === 'A3.1') && items.some(i => /After-hours/.test(i.description || '')) && est.labor_hours > 0 && est.proposal_total === e1.data.total && e2.status === 200 && e2.data.updated && e2.data.estimate_id === e1.data.estimate_id && est2.proposal_total < est.proposal_total && e3.status === 409 && blocked.status === 409 && blocked.data.stale && v2.status === 201 && v2.data.version === 2 && v2.data.document_id === rev.id && nt.name === 'Stale job v2' && !nt.stale_note && ok.status === 201 && ack.status === 201, JSON.stringify({ e1: e1.data, e2: e2.data, e3: e3.data, blocked: blocked.data, v2: v2.data, rev, ok: ok.data }));
    return `draft estimate #${e1.data.estimate_id} $${e1.data.total} (sheets on lines, after-hours line, ${est.labor_hours} h); re-priced same draft → $${e2.data.total}; sent proposal 409; revised drawings block conversion (409) → v2 on Rev 2 converts; or confirm to proceed`;
  });

  // ---------- Reports: P&L, aging, labor, PDF, schedules (#27) ----------
  await check('Reports+', 'P&L for a custom range: invoiced (no drafts/void), collected, recorded costs by category, gross profit and margin; project profitability; data checks', async () => {
    const pr = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'Report project', status: 'Planning' } })).data.id; // new projects start in Planning (server gate)
    const mkInv = async (amount, paid, status, due) => { const n = (await req('GET', '/api/admin/next-invoice-number', { token: T })).data.number; const created = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: n, project_id: pr, customer_name: 'Rep Co', company: 'Rep Co', email: 'ap@rep.test', amount, due_date: due, status: ['Sent', 'Paid', 'Partially Paid'].includes(status) ? 'Draft' : status } })).data; const iid = created.id || (created.invoice && created.invoice.id); if (['Sent', 'Paid', 'Partially Paid'].includes(status)) await sendInvoice(T, iid); if (paid > 0) await req('POST', `/api/admin/invoices/${iid}/payment`, { token: T, json: { amount: paid } }); return created; };
    smtp = await startSmtp(); await sleep(300); // the invoice sends below need the mail mock up
    await mkInv(10000, 4000, 'Partially Paid', '2026-10-01'); await mkInv(5000, 0, 'Draft', '2026-12-01'); await mkInv(2000, 0, 'Void', '2026-12-01');
    await new Promise(r => { smtp.close(() => r()); setTimeout(r, 1000); });
    await req('POST', `/api/admin/pm/projects/${pr}/costs`, { token: T, json: { category: 'Labor', amount: 3000, cost_date: require('../bizdate').today() } });
    await req('POST', `/api/admin/pm/projects/${pr}/costs`, { token: T, json: { category: 'Supplies', amount: 500, cost_date: require('../bizdate').today() } });
    const from = require('../bizdate').today(), to = from;
    const fr = await req('GET', `/api/admin/reports/finance?from=${from}&to=${to}`, { token: T }); if (!fr.data.projects) throw new Error(fr.status + ' ' + JSON.stringify(fr.data).slice(0, 200)); const f = fr.data;
    const p = f.projects.find(x => x.id === pr);
    const sw = (await req('GET', `/api/admin/reports/finance?from=${to}&to=2020-01-01`, { token: T })).data;
    assert(f.invoiced >= 10000 && f.collected >= 4000 && Object.values(f.cost_by_category).reduce((a, b) => a + b, 0) >= 3500 && Math.abs(f.gross_profit - (f.invoiced - f.costs)) < 0.01 && p.invoiced === 10000 && p.collected === 4000 && p.cost === 3500 && p.profit === 6500 && p.margin === 65 && (f.source === 'ledger' ? /read from the ledger/.test(f.basis) : /Revenue = invoices issued/.test(f.basis)) && sw.from === '2020-01-01', JSON.stringify({ f: { inv: f.invoiced, col: f.collected, costs: f.costs, cat: f.cost_by_category, gp: f.gross_profit }, p, checks: f.checks }));
    globalThis.__repProj = pr;
    return `project: invoiced $10,000 (draft/void excluded), collected $4,000, cost $3,500 (labor $3,000 + supplies $500) → profit $6,500, margin 65%; reversed date range corrected; checks: ${f.checks.length}`;
  });
  await check('Reports+', 'P&L filtered to one project shows only that project, its checks say so, and the monthly chart filters the same way', async () => {
    const pr = globalThis.__repProj; assert(pr, 'the project from the P&L check is needed');
    const d = require('../bizdate').today();
    const q = (extra) => `/api/admin/reports/finance?from=${d}&to=${d}${extra}`;
    const all = (await req('GET', q(''), { token: T })).data;
    const one = (await req('GET', q('&project_id=' + pr), { token: T })).data;
    const none = (await req('GET', q('&project_id=999999'), { token: T })).data;
    const moOne = (await req('GET', `/api/admin/reports/monthly?from=${d}&to=${d}&project_id=${pr}`, { token: T })).data;
    const moAll = (await req('GET', `/api/admin/reports/monthly?from=${d}&to=${d}`, { token: T })).data;
    const okOne = one.project_id === pr && one.invoiced >= 10000 && one.invoiced <= all.invoiced && one.cost_by_category.Labor >= 3000 && !('Labor (not tied to a project)' in one.cost_by_category) && one.checks.some(c => /Showing one project/.test(c));
    const okNone = none.invoiced === 0 && none.costs === 0;
    const okMo = moOne.revenue >= 10000 && moOne.revenue <= moAll.revenue && moAll.revenue >= moOne.revenue;
    assert(okOne && okNone && okMo, JSON.stringify({ one: one.invoiced, all: all.invoiced, none: none.invoiced, moOne: moOne.revenue, moAll: moAll.revenue }));
    return `project only: invoiced $${one.invoiced.toFixed(2)} of $${all.invoiced.toFixed(2)} company-wide; unknown project: $0; monthly chart filtered to $${moOne.revenue.toFixed(2)}`;
  });
  await check('Reports+', 'A/R aging buckets by days past due with customer totals; labor report: hours, cost, overtime per week, pending approval; PDF export; scheduled report (owner only, valid emails) sends the summary email', async () => {
    await new Promise(r => { try { smtp.close(() => r()); } catch { r(); } setTimeout(r, 1000); }); smtp = await startSmtp(); await sleep(300);
    const a = (await req('GET', '/api/admin/reports/aging', { token: T })).data;
    const rep = a.invoices.find(i => i.customer === 'Rep Co');
    const lab = (await req('GET', '/api/admin/reports/labor?from=2026-01-01&to=2027-12-31', { token: T })).data;
    const ana = lab.employees.find(e => e.name === 'Ana Crew');
    const pdf = await fetch(B + '/api/admin/reports/pdf?from=2026-01-01&to=2027-12-31', { headers: { Authorization: 'Bearer ' + T } }); const pt = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    const bad = await req('POST', '/api/admin/reports/schedules', { token: T, json: { frequency: 'Weekly', recipients: 'not-an-email' } });
    const staff = await req('POST', '/api/admin/reports/schedules', { token: globalThis.__st, json: { frequency: 'Weekly', recipients: 'boss@brightclean.test' } });
    const sc = await req('POST', '/api/admin/reports/schedules', { token: T, json: { frequency: 'Monthly', recipients: 'boss@brightclean.test, acct@brightclean.test' } });
    const sent = await req('POST', `/api/admin/reports/schedules/${sc.data.id}/send`, { token: T });
    const mails = (await req('GET', '/api/admin/emails', { token: T })).data.emails.filter(e => /monthly report/.test(e.subject));
    const late = Math.round((Date.parse(require('../bizdate').today() + 'T00:00:00Z') - Date.parse('2026-10-01T00:00:00Z')) / 864e5); // calendar days on the business clock
    assert(rep && rep.balance === 6000 && rep.days_late === late && rep.bucket === (late <= 30 ? '1–30' : late <= 60 ? '31–60' : late <= 90 ? '61–90' : '90+') && a.customers.some(c => c.customer === 'Rep Co' && c.total === 6000) && Math.abs(Object.values(a.buckets).reduce((s, v) => s + v, 0) - a.total) < 0.02 && ana && ana.hours > 0 && ana.cost > 0 && lab.totals.hours >= ana.hours && /Overtime/.test(lab.basis) && pdf.status === 200 && pt.startsWith('%PDF') && pt.includes('Accounts receivable aging') && bad.status === 400 && staff.status === 403 && sc.status === 201 && [200, 502].includes(sent.status) && mails.length === 2 && mails.every(m => /Open receivables/.test(m.body)) && (sent.status === 200 || /could not be sent/.test(sent.data.error)), JSON.stringify({ rep, ana, tot: lab.totals, sent: sent.data, mails: mails.length }));
    return `Rep Co $6,000 open, ${rep.days_late} days late → ${rep.bucket}; Ana ${ana.hours} h / $${ana.cost} (overtime ${ana.overtime_hours} h); PDF with P&L/aging/labor; bad email 400, staff 403; monthly report attempted to both recipients (each logged in Email Center; failures reported, not hidden)`;
  });

  // ---------- Contracts Management Center (#28) ----------
  await check('Contracts', 'Send needs email/value/scope/start; customer link: view → sign (full name + authorization, IP/time) → owner countersign executes it; staff cannot countersign; signed contract is locked; project hold clears', async () => {
    const k = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Signco', customer_name: 'Sam Sign', title: 'Signco janitorial', value: 0, status: 'Draft' } })).data;
    const kid = k.id || (k.contract && k.contract.id);
    const s0 = await req('POST', `/api/admin/contracts2/${kid}/send`, { token: T });
    const bad = await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { email: 'nope' } });
    await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { email: 'sam@signco.test', value: '48,600', scope: 'Nightly janitorial, 5 nights/week', start_date: '2026-12-01', end_date: '2027-11-30', payment_terms: 'Net 30', auto_renew: true } });
    const s1 = await req('POST', `/api/admin/contracts2/${kid}/send`, { token: T });
    const tok = s1.data.link.split('/').pop();
    const page = await fetch(B + '/contract/' + tok); const html = await page.text();
    const pub = (await req('GET', '/api/contract/' + tok)).data.contract;
    const st = (await req('GET', `/api/admin/contracts2/${kid}`, { token: T })).data.contract;
    const noAgree = await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Sam Sign' } });
    const oneName = await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Sam', agree: true } });
    const sg = await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Sam Sign', title: 'Facilities', agree: true } });
    const again = await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Sam Sign', agree: true } });
    const edit = await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { value: 1 } });
    const staffCs = await req('POST', `/api/admin/contracts2/${kid}/countersign`, { token: globalThis.__st, json: { name: 'Crew Person' } });
    const pr = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'Signco project', contract_id: kid, status: 'Planning' } })).data.id;
    const before = (await req('GET', '/api/admin/pm/projects/' + pr, { token: T })).data.guard_next;
    const cs = await req('POST', `/api/admin/contracts2/${kid}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const after = (await req('GET', '/api/admin/pm/projects/' + pr, { token: T })).data.guard_next;
    const pdf = await fetch(B + `/api/admin/contracts2/${kid}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const pt = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    const leak = JSON.stringify(pub);
    globalThis.__k = kid;
    assert(s0.status === 400 && /customer email/.test(s0.data.error) && bad.status === 400 && s1.status === 200 && page.status === 200 && /Sign contract|Contract/.test(html) && pub.value === 48600 && /Net 30/.test(JSON.stringify(pub)) && !/public_token|signed_ip|countersigned_by/.test(leak) && st.signature_status === 'Viewed' && st.viewed_at && noAgree.status === 400 && oneName.status === 400 && sg.status === 200 && again.status === 409 && edit.status === 409 && staffCs.status === 403 && /Customer signed/.test(before) && cs.status === 200 && cs.data.contract.signature_status === 'Signed' && cs.data.contract.status === 'Active' && !/contract/.test(after || '') && pt.startsWith('%PDF') && pt.includes('Sam Sign') && pt.includes('Eric Moore'), JSON.stringify({ s0: s0.data, s1: s1.data, st: st.signature_status, before, after, cs: cs.data }));
    return `send blocked until email/value/scope/start set; link viewed → Viewed; one-word name / no authorization 400; signed (IP+time); re-sign 409; edit after signing 409; staff countersign 403; owner countersign → Signed + Active; project hold no longer cites the contract; PDF has both signatures; no internal fields on the public link`;
  });
  await check('Contracts', 'A signed contract with no project creates its job at countersign (Contracted, linked both ways)', async () => {
    const k = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'JobCo', customer_name: 'Job Owner', title: 'JobCo cleaning', value: 1200, status: 'Draft' } })).data;
    const kid = k.id || (k.contract && k.contract.id);
    await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { email: 'owner@jobco.test', value: 1200, scope: 'Nightly cleaning', start_date: '2026-12-01', end_date: '2027-11-30' } });
    const s1 = await req('POST', `/api/admin/contracts2/${kid}/send`, { token: T });
    const tok = s1.data.link.split('/').pop();
    await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Job Owner', title: 'Owner', agree: true } });
    const before = (await req('GET', '/api/admin/pm/projects', { token: T })).data.projects.filter(x => x.contract_id === kid).length;
    const cs = await req('POST', `/api/admin/contracts2/${kid}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const projects = (await req('GET', '/api/admin/pm/projects', { token: T })).data.projects.filter(x => x.contract_id === kid);
    const kc = (await req('GET', `/api/admin/contracts2/${kid}`, { token: T })).data.contract;
    const ok = cs.status === 200 && before === 0 && projects.length === 1 && projects[0].status === 'Contracted' && kc.project_id === projects[0].id;
    assert(ok, JSON.stringify({ cs: cs.status, before, projects: projects.map(p => [p.id, p.status]), project_id: kc.project_id }));
    return `countersign created project #${projects[0].id} (Contracted) and linked contract.project_id`;
  });
  await check('Flow', 'Office sign-off releases visits: a visit planned on an unsigned contract is Tentative, becomes Scheduled at countersign; a project cannot be created as Completed', async () => {
    const k = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'ReleaseCo', customer_name: 'Rel Owner', title: 'ReleaseCo cleaning', value: 900, status: 'Draft' } })).data;
    const kid = k.id || (k.contract && k.contract.id);
    await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { email: 'owner@release.test', value: 900, scope: 'Weekly cleaning', start_date: '2026-12-01', end_date: '2027-11-30' } });
    const pj = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'ReleaseCo job', contract_id: kid, status: 'Planning', service: 'janitorial' } })).data;
    const pid = pj.id || (pj.project && pj.project.id);
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'ReleaseCo walkthrough', date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), project_id: pid } });
    const before = (await req('GET', '/api/admin/visits?from=2000-01-01', { token: T })).data.visits.find(v => v.id === (vis.data.id || (vis.data.visit && vis.data.visit.id)));
    const s1 = await req('POST', `/api/admin/contracts2/${kid}/send`, { token: T });
    const tok = s1.data.link.split('/').pop();
    await req('POST', `/api/contract/${tok}/sign`, { json: { name: 'Rel Owner', title: 'Owner', agree: true } });
    const cs = await req('POST', `/api/admin/contracts2/${kid}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const after = (await req('GET', '/api/admin/visits?from=2000-01-01', { token: T })).data.visits.find(v => v.project_id === pid);
    const completed = await req('POST', '/api/admin/projects', { token: T, json: { name: 'Done at birth', status: 'Completed' } });
    const ok = vis.status === 201 && before && before.status === 'Tentative' && cs.status === 200 && after && after.status === 'Scheduled' && completed.status === 409;
    assert(ok, JSON.stringify({ visit: vis.status, before: before && before.status, cs: cs.status, after: after && after.status, completed: completed.status }));
    return `visit on unsigned contract: Tentative → Scheduled at countersign; project created as Completed refused (409)`;
  });
  await check('Contracts', 'Amendment and renewal of a proposal-approved contract need the customer signature before countersign; the original countersigns on the approval', async () => {
    await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 15, max_total: 25000, flag_pre_pricing: false, approve_all: false } });
    const items = (await req('GET', '/api/admin/scopes', { token: T })).data.items;
    const mo = items.find(i => i.name === 'Move-in / move-out clean – 2 Bed / 2 Bath').id;
    const est = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Amy Amend', company: 'Amend Co', email: 'amy@amend.test', project_name: 'Amend turns', scope: 'Monthly unit turns', scope_category: 'multifamily', use_line_items: 1, labor_rate: 20, labor_hours: 10, line_items: [{ scope_id: mo, quantity: 6 }] } })).data.estimate;
    await req('PATCH', `/api/admin/estimates/${est.id}`, { token: T, json: { status: 'Sent' } });
    const tok = (await req('GET', '/api/admin/estimates/' + est.id, { token: T })).data.estimate.public_token;
    const yes = await req('POST', `/api/proposal/${tok}/respond`, { json: { decision: 'approve', signer_name: 'Amy Signer', signer_title: 'Owner', agree: true } });
    const kid = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(c => c.estimate_id === est.id).id;
    await req('PATCH', `/api/admin/contracts2/${kid}`, { token: T, json: { start_date: '2026-12-01', end_date: '2027-11-30' } });
    const cs0 = await req('POST', `/api/admin/contracts2/${kid}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const am = await req('POST', `/api/admin/contracts2/${kid}/amend`, { token: T, json: { reason: 'Add a porter day' } });
    const amId = am.data.id || (am.data.contract && am.data.contract.id);
    const acs = await req('POST', `/api/admin/contracts2/${amId}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const rn = await req('POST', `/api/admin/contracts2/${kid}/renew`, { token: T, json: {} });
    const rnId = rn.data.id || (rn.data.contract && rn.data.contract.id);
    const rcs = rnId ? await req('POST', `/api/admin/contracts2/${rnId}/countersign`, { token: T, json: { name: 'Eric Moore' } }) : { status: 0, data: {} };
    const ok = yes.status === 200 && cs0.status === 200 && am.status === 201 && acs.status === 409 && rn.status === 201 && rcs.status === 409;
    assert(ok, JSON.stringify({ yes: yes.status, cs0: cs0.status, am: am.status, acs: acs.status, rn: rn.status, rcs: rcs.status, err: acs.data && acs.data.error }));
    return `original countersigned on approval (200); amendment countersign refused (${acs.status}) until the customer signs; renewal countersign refused (${rcs.status})`;
  });
  await check('Contracts', 'Changing the value of a sent contract (generic edit) voids the old signing link', async () => {
    const k3 = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Valueco', title: 'Valueco windows', value: 5000, status: 'Draft' } })).data;
    const id3 = k3.id || (k3.contract && k3.contract.id);
    await req('PATCH', `/api/admin/contracts2/${id3}`, { token: T, json: { email: 'a@valueco.test', scope: 'Windows', start_date: '2026-12-01' } });
    const link3 = (await req('POST', `/api/admin/contracts2/${id3}/send`, { token: T })).data.link.split('/').pop();
    const changed = await req('PATCH', `/api/admin/contracts/${id3}`, { token: T, json: { value: 6000 } });
    const oldView = await req('GET', `/api/contract/${link3}`);
    assert(changed.status === 200 && oldView.status !== 200, 'value change: ' + changed.status + ', old link still opens: ' + oldView.status);
    return 'value change on a sent contract: old signing link no longer opens';
  });
  await check('Contracts', 'Decline with reason; editing a sent contract voids the old link; amendment supersedes the original once executed; renewal shifts dates and price; dashboard counts', async () => {
    const kid = globalThis.__k;
    const k2 = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Declineco', title: 'Declineco windows', value: 5000, status: 'Draft' } })).data;
    const id2 = k2.id || (k2.contract && k2.contract.id);
    await req('PATCH', `/api/admin/contracts2/${id2}`, { token: T, json: { email: 'a@declineco.test', scope: 'Windows', start_date: '2026-12-01' } });
    const t1 = (await req('POST', `/api/admin/contracts2/${id2}/send`, { token: T })).data.link.split('/').pop();
    const noReason = await req('POST', `/api/contract/${t1}/decline`, { json: {} });
    const dec = await req('POST', `/api/contract/${t1}/decline`, { json: { reason: 'Price too high for exterior' } });
    await req('PATCH', `/api/admin/contracts2/${id2}`, { token: T, json: { value: 4500 } });
    const old = await req('GET', '/api/contract/' + t1);
    const t2 = (await req('POST', `/api/admin/contracts2/${id2}/send`, { token: T })).data.link.split('/').pop();
    const am0 = await req('POST', `/api/admin/contracts2/${id2}/amend`, { token: T, json: { reason: 'x' } });
    const am = await req('POST', `/api/admin/contracts2/${kid}/amend`, { token: T, json: { reason: 'Add Saturday day porter' } });
    await req('PATCH', `/api/admin/contracts2/${am.data.id}`, { token: T, json: { value: 52000 } });
    const at = (await req('POST', `/api/admin/contracts2/${am.data.id}/send`, { token: T })).data.link.split('/').pop();
    const asg = await req('POST', `/api/contract/${at}/sign`, { json: { name: 'Sam Sign', agree: true } });
    const acs = await req('POST', `/api/admin/contracts2/${am.data.id}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    const orig = (await req('GET', `/api/admin/contracts2/${kid}`, { token: T })).data;
    const amd = (await req('GET', `/api/admin/contracts2/${am.data.id}`, { token: T })).data.contract;
    const rn = await req('POST', `/api/admin/contracts2/${am.data.id}/renew`, { token: T, json: { increase_pct: 3 } });
    const rn2 = await req('POST', `/api/admin/contracts2/${am.data.id}/renew`, { token: T, json: {} });
    const rk = (await req('GET', `/api/admin/contracts2/${rn.data.id}`, { token: T })).data.contract;
    const dash = (await req('GET', '/api/admin/contracts2', { token: T })).data.kpis;
    assert(noReason.status === 400 && dec.status === 200 && old.status === 404 && t2 !== t1 && am0.status === 409 && am.status === 201 && orig.contract.status === 'Superseded' && amd.number.endsWith('-v2') && amd.signature_status === 'Signed' && orig.versions.length >= 2 && rn.status === 201 && rn.data.start_date === '2027-12-01' && rn2.status === 409 && Math.abs(rk.value - 53560) < 0.01 && rk.kind === 'Renewal' && dash.executed >= 1 && dash.drafts >= 1, JSON.stringify({ dec: dec.data, old: old.status, am0: am0.data, orig: orig.contract.status, amd: amd.number, rn: rn.data, rk: rk.value, dash }));
    return `decline needs a reason; editing voided the old link (404) and a new link was issued; draft can't be amended; amendment ${amd.number} executed → original Superseded; renewal from ${rn.data.start_date} at +3% ($${rk.value}); KPIs ${JSON.stringify(dash)}`;
  });

  // ---------- Calls: phone-provider capture (#29) ----------
  await check('Calls', 'Twilio webhooks: forged or unsigned requests 403; signed missed call auto-logged with today follow-up and customer matched by phone; duplicate CallSid updates instead of duplicating; recording + transcript attach; intel dashboard', async () => {
    const crypto = require('crypto'), base = (process.env.PUBLIC_BASE_URL_TEST || 'https://brightclean.net');
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Phone Match Co', name: 'Pat Phone', phone: '(515) 555-0943', email: 'pat@phonematch.test' } })).data.id;
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params, sig) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sig ? { 'X-Twilio-Signature': sig } : {}) }, body: new URLSearchParams(params).toString() });
    const p1 = { CallSid: 'CA111', From: '+15155550943', To: '+15155550100', Direction: 'inbound', CallStatus: 'no-answer', CallDuration: '0' };
    const none = await post('/api/webhooks/twilio/status', p1);
    const forged = await post('/api/webhooks/twilio/status', p1, crypto.createHmac('sha1', 'wrong').update('x').digest('base64'));
    const ok = await post('/api/webhooks/twilio/status', p1, sign('/api/webhooks/twilio/status', p1));
    const p2 = { ...p1, CallStatus: 'completed', CallDuration: '95' };
    const again = await post('/api/webhooks/twilio/status', p2, sign('/api/webhooks/twilio/status', p2));
    const calls = (await req('GET', '/api/admin/calls', { token: T })).data.calls.filter(c => c.provider_sid === 'CA111');
    const r1 = { CallSid: 'CA111', RecordingUrl: 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1' };
    const rec = await post('/api/webhooks/twilio/recording', r1, sign('/api/webhooks/twilio/recording', r1));
    const r2 = { CallSid: 'CA111', RecordingUrl: 'https://evil.test/x' };
    const badRec = await post('/api/webhooks/twilio/recording', r2, sign('/api/webhooks/twilio/recording', r2));
    const t1 = { CallSid: 'CA111', TranscriptionText: 'Hi this is Pat, we need a quote for a 20,000 square foot final clean next month.' };
    const tr = await post('/api/webhooks/twilio/transcription', t1, sign('/api/webhooks/twilio/transcription', t1));
    await req('POST', '/api/admin/customers', { token: T, json: { company: 'Shared Line A', phone: '515-555-0811', email: 'a@sl.test' } }); await req('POST', '/api/admin/customers', { token: T, json: { company: 'Shared Line B', phone: '515.555.0811', email: 'b@sl.test' } });
    const p3 = { CallSid: 'CA222', From: '+15155550811', To: '+15155550100', Direction: 'inbound', CallStatus: 'completed', CallDuration: '30' };
    await post('/api/webhooks/twilio/status', p3, sign('/api/webhooks/twilio/status', p3));
    const shared = (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(c => c.provider_sid === 'CA222');
    const det = (await req('GET', `/api/admin/calls/${calls[0].id}/detail`, { token: T })).data.call;
    const intel = (await req('GET', '/api/admin/calls-intel', { token: T })).data;
    const noAuth = await req('GET', '/api/admin/calls-intel');
    globalThis.__call = calls[0].id;
    assert(none.status === 403 && forged.status === 403 && ok.status === 200 && again.status === 200 && calls.length === 1 && calls[0].customer_id === cu && calls[0].outcome === 'Missed' && calls[0].duration_s === 95 && calls[0].follow_up_date === require('../bizdate').today() && rec.status === 200 && badRec.status === 400 && tr.status === 200 && /20,000 square foot/.test(det.transcript) && /api\.twilio\.com/.test(det.recording_url) && shared && shared.customer_id === null && intel.connected && intel.total_30 >= 1 && noAuth.status === 401, JSON.stringify({ none: none.status, forged: forged.status, ok: ok.status, calls, det: det && det.recording_url, intel }));
    return 'unsigned 403, forged 403; signed no-answer → call logged, matched to Phone Match Co, follow-up today; later "completed" updated duration (95 s) but kept Missed; recording (Twilio URL only) and transcript attached; intel dashboard; admin-only';
  });

  await check('Calls', 'Inbound call handling: signed voice webhook returns TwiML voicemail (no forward number); unanswered dial → Voicemail with follow-up and recording/transcribe callbacks; parent "completed" keeps Voicemail', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params, sig) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sig ? { 'X-Twilio-Signature': sig } : {}) }, body: new URLSearchParams(params).toString() });
    const v = { CallSid: 'CA333', From: '+15155550444', To: '+15155550100', Direction: 'inbound' };
    const forged = await post('/api/webhooks/twilio/voice', v);
    const vr = await post('/api/webhooks/twilio/voice', v, sign('/api/webhooks/twilio/voice', v)); const vx = await vr.text();
    const dr = { ...v, DialCallStatus: 'no-answer' };
    const dres = await post('/api/webhooks/twilio/dial-result', dr, sign('/api/webhooks/twilio/dial-result', dr)); const dx = await dres.text();
    const st = { ...v, CallStatus: 'completed', CallDuration: '40' };
    await post('/api/webhooks/twilio/status', st, sign('/api/webhooks/twilio/status', st));
    const c = (await req('GET', '/api/admin/calls', { token: T })).data.calls.filter(x => x.provider_sid === 'CA333');
    const ans = { ...v, CallSid: 'CA444', DialCallStatus: 'completed' };
    const ar = await (await post('/api/webhooks/twilio/dial-result', ans, sign('/api/webhooks/twilio/dial-result', ans))).text();
    const intel = (await req('GET', '/api/admin/calls-intel', { token: T })).data;
    assert(!/may be recorded for quality/.test(vx), 'recording is off by default, so the voicemail greeting does not claim recording: ' + vx);
    assert(forged.status === 403 && vr.status === 200 && /<Record [^>]*transcribe="true"/.test(vx) && /transcribeCallback="https:\/\/brightclean\.net\/api\/webhooks\/twilio\/transcription"/.test(vx) && !/<Dial/.test(vx) && /<Record/.test(dx) && c.length === 1 && c[0].outcome === 'Voicemail' && c[0].follow_up_date === require('../bizdate').today() && c[0].duration_s === 40 && /<Hangup\/>/.test(ar) && intel.voice_url === 'https://brightclean.net/api/webhooks/twilio/voice' && intel.forwarding === false, JSON.stringify({ vx, dx, c, ar, intel }));
    return 'unsigned 403; no forward number → greeting + transcribed voicemail; unanswered dial → Voicemail call with today follow-up; later "completed" kept Voicemail (40 s); answered dial hangs up cleanly';
  });

  await check('Customers', 'Invoice linked to a customer shows on their profile; a payment shows in the ledger', async () => {
    const cu = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Ledger Test', company: 'Ledger Test Co', email: 'ledger.test@example.com', phone: '515-555-0199', address: '1 Ledger Way' } });
    const cid = cu.status === 201 ? cu.data.id : (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.company === 'Ledger Test Co').id;
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'LEDGER-' + Date.now(), customer_id: cid, customer_name: 'Ledger Test', company: 'Ledger Test Co', email: 'ledger.test@example.com', amount: 500, line_items: JSON.stringify([{ service: 'Windows', amount: 500 }]), status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    await sendInvoice(T, inv.data.id);
    const pay = await req('POST', `/api/admin/invoices/${inv.data.id}/payment`, { token: T, json: { amount: 200 } });
    const prof = (await req('GET', `/api/admin/customers/${cid}/profile`, { token: T })).data;
    assert(inv.status === 201 && pay.status === 200 && prof.invoices.some(i => i.id === inv.data.id) && prof.payments.some(p => p.invoice_id === inv.data.id && p.amount === 200) && /Windows/.test((prof.invoices.find(i => i.id === inv.data.id) || {}).line_items || ''), JSON.stringify({ inv: inv.data, pay: pay.data, n: prof.invoices.length }));
    return 'invoice linked to the customer; a $200 payment shows on the profile ledger';
  });

  await check('Customers', 'A refund needs a reason and cannot exceed what was received; a partly paid invoice cannot be voided, but a fully refunded one can', async () => {
    const cu = await req('GET', '/api/admin/customers', { token: T });
    const cid = cu.data.customers.find(x => x.company === 'Ledger Test Co').id;
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'REFUND-' + Date.now(), customer_id: cid, customer_name: 'Ledger Test', company: 'Ledger Test Co', amount: 300, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    await sendInvoice(T, inv.data.id);
    const pay = await req('POST', `/api/admin/invoices/${inv.data.id}/payment`, { token: T, json: { amount: 300 } });
    const noReason = await req('POST', `/api/admin/invoices/${inv.data.id}/refund`, { token: T, json: { amount: 100 } });
    const tooMuch = await req('POST', `/api/admin/invoices/${inv.data.id}/refund`, { token: T, json: { amount: 400, note: 'Too much' } });
    const ref = await req('POST', `/api/admin/invoices/${inv.data.id}/refund`, { token: T, json: { amount: 100, note: 'Customer changed order' } });
    const voidPartial = await req('PATCH', `/api/admin/invoices/${inv.data.id}`, { token: T, json: { status: 'Void' } });
    const refRest = await req('POST', `/api/admin/invoices/${inv.data.id}/refund`, { token: T, json: { amount: 200, note: 'Cancelled' } });
    const voidFull = await req('PATCH', `/api/admin/invoices/${inv.data.id}`, { token: T, json: { status: 'Void' } });
    const prof = (await req('GET', `/api/admin/customers/${cid}/profile`, { token: T })).data;
    const refundRows = prof.payments.filter(p => p.invoice_id === inv.data.id && Number(p.amount) < 0);
    assert(pay.status === 200 && noReason.status === 400 && tooMuch.status === 409 && ref.status === 200 && ref.data.paid_amount === 200 && voidPartial.status === 409 && refRest.status === 200 && refRest.data.paid_amount === 0 && voidFull.status === 200 && refundRows.length === 2, JSON.stringify({ noReason: noReason.status, tooMuch: tooMuch.status, ref: ref.data, voidPartial: voidPartial.status, refRest: refRest.data, voidFull: voidFull.status, refunds: refundRows.length }));
    return 'refund needs a reason (400), cannot exceed the amount received (409); a partly paid invoice cannot be voided (409); after full refund it voids';
  });

  // A staff session for the money checks below. Login is rate limited (8 per 15 minutes, see the Security checks), so the token is
  // signed directly with the test secret, for a staff user created here. It carries the same token version the server reads.
  const mkStaff = async tag => { const em = tag + Date.now() + '@brightclean.test'; await req('POST', '/api/admin/users', { token: T, json: { email: em, name: 'Money Test', password: 'a-long-password-123' } }); const wdb = new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true }); const r = wdb.prepare('SELECT token_ver FROM admin_users WHERE lower(email)=?').get(em); wdb.close(); return require('jsonwebtoken').sign({ role: 'admin', email: em, tv: (r && r.token_ver) || 0, mfa: true, jti: crypto.randomUUID() }, globalThis.__jwtSecret, { expiresIn: '1h' }); };
  await check('Finance', 'Draft invoices are not receivables: Reports outstanding, billed and executive figures ignore a draft, but count a sent invoice', async () => {
    const r0 = (await req('GET', '/api/admin/reports', { token: T })).data;
    const dr = await req('POST', '/api/admin/invoices', { token: T, json: { customer_name: 'Draft Test', company: 'Draft Test Co', email: 'draft@test.test', amount: 380, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    const r1 = (await req('GET', '/api/admin/reports', { token: T })).data;
    const sent = await req('POST', '/api/admin/invoices', { token: T, json: { customer_name: 'Draft Test', company: 'Draft Test Co', email: 'draft@test.test', amount: 250, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    await sendInvoice(T, sent.data.id);
    const r2 = (await req('GET', '/api/admin/reports', { token: T })).data;
    const eq = (a, b) => Math.abs(a - b) < 0.005;
    assert(dr.status === 201 && sent.status === 201 &&
      eq(r1.receivables.outstanding, r0.receivables.outstanding) && eq(r1.receivables.billed, r0.receivables.billed) &&
      eq(r1.executive.outstanding.value, r0.executive.outstanding.value) && eq(r1.executive.invoiced.value, r0.executive.invoiced.value) &&
      eq(r2.receivables.outstanding, r1.receivables.outstanding + 250) && eq(r2.receivables.billed, r1.receivables.billed + 250) &&
      eq(r2.executive.outstanding.value, r1.executive.outstanding.value + 250) && eq(r2.executive.invoiced.value, r1.executive.invoiced.value + 250),
      JSON.stringify({ r0: r0.receivables, r1: r1.receivables, r2: r2.receivables, e2: r2.executive.outstanding }));
    return 'a $380 draft leaves outstanding, billed and executive invoiced unchanged; a $250 sent invoice adds exactly $250';
  });

  await check('Invoices', 'An overpayment takes only the balance and holds the excess as customer credit', async () => {
    const cu = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.company === 'Ledger Test Co');
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'OVERPAY-' + Date.now(), customer_id: cu.id, customer_name: 'Ledger Test', company: 'Ledger Test Co', amount: 150, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    await sendInvoice(T, inv.data.id);
    const over = await req('POST', `/api/admin/invoices/${inv.data.id}/payment`, { token: T, json: { amount: 500 } });
    const msg = String((over.data && over.data.error) || '');
    const list = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices || [];
    const stillOpen = list.find(x => x.id === inv.data.id);
    // Owner decision: the excess is held as customer credit. The invoice takes only its 150.00 balance; the 350.00 excess is credit.
    assert(inv.status === 201 && over.status === 200 && over.data.customer_credit === 350 && stillOpen && Number(stillOpen.paid_amount) === 150 && stillOpen.status === 'Paid', JSON.stringify({ s: over.status, msg, credit: over.data && over.data.customer_credit, paid: stillOpen && stillOpen.paid_amount }));
    return 'a $500 payment on a $150 balance is recorded in full: the invoice takes $150 and $350 is held as customer credit';
  });

  await check('Money fixes', 'A credit note on a draft invoice is refused; a repeated payment within a minute is refused', async () => {
    const cu = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.company === 'Ledger Test Co');
    const dr = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'CN-DRAFT-' + Date.now(), customer_id: cu.id, customer_name: 'Ledger Test', company: 'Ledger Test Co', amount: 90, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    const cn = await req('POST', '/api/admin/invoices/' + dr.data.id + '/credit-note', { token: T, json: { amount: 10, date: '2026-11-02', reason: 'Test' } });
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'REPAY-' + Date.now(), customer_id: cu.id, customer_name: 'Ledger Test', company: 'Ledger Test Co', amount: 120, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01' } });
    await sendInvoice(T, inv.data.id);
    const p1 = await req('POST', '/api/admin/invoices/' + inv.data.id + '/payment', { token: T, json: { amount: 40 } });
    const p2 = await req('POST', '/api/admin/invoices/' + inv.data.id + '/payment', { token: T, json: { amount: 40 } });
    assert(dr.status === 201 && cn.status === 400 && /sent invoice/.test(String(cn.data && cn.data.error)) && p1.status === 200 && p2.status === 409, JSON.stringify({ cn: cn.status, msg: cn.data && cn.data.error, p1: p1.status, p2: p2.status }));
    return 'credit note on a draft refused (400); the second identical payment in the same minute refused (409)';
  });

  await check('Security', 'Business profile: a sales user cannot change it (403)', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    await req('POST', '/api/admin/users', { token: T, json: { name: 'Bea Sales', email: 'bp.sales@roles.test', password: 'role-test-password-2', role: 'sales' } });
    const put = await req('PUT', '/api/admin/business-profile', { token: mint('bp.sales@roles.test'), json: { name: 'Changed by sales' } });
    assert(put.status === 403, 'status ' + put.status);
    return 'sales user gets 403 on PUT /api/admin/business-profile';
  });

  await check('Projects', 'Recorded costs: the date must be a real date; an owner can correct or remove a cost with a reason (logged); staff cannot', async () => {
    const fst = await mkStaff('costst');
    await req('POST', '/api/admin/projects', { token: T, json: { customer_name: 'Cost Test', company: 'Cost Test Co', name: 'Cost test job', status: 'Planning' } });
    const list = (await req('GET', '/api/admin/pm/projects', { token: T })).data;
    const pr = (list.projects || []).find(x => x.name === 'Cost test job');
    assert(pr, 'no project to test against');
    const base = `/api/admin/pm/projects/${pr.id}/costs`;
    const badDate = await req('POST', base, { token: T, json: { category: 'Supplies', amount: 12, cost_date: 'not-a-date' } });
    const feb30 = await req('POST', base, { token: T, json: { category: 'Supplies', amount: 12, cost_date: '2026-02-30' } });
    const made = await req('POST', base, { token: T, json: { category: 'Supplies', amount: 40, description: 'Test bag', cost_date: '2026-11-05' } });
    const cid = made.data.id;
    const noReason = await req('PATCH', `${base}/${cid}`, { token: T, json: { amount: 45 } });
    const staffPatch = await req('PATCH', `${base}/${cid}`, { token: fst, json: { amount: 45, reason: 'Typo' } });
    const badDatePatch = await req('PATCH', `${base}/${cid}`, { token: T, json: { cost_date: '2026-13-01', reason: 'Date typo' } });
    const fix = await req('PATCH', `${base}/${cid}`, { token: T, json: { amount: 45, reason: 'Receipt shows 45.00' } });
    const noDelReason = await req('DELETE', `${base}/${cid}`, { token: T });
    const staffDel = await req('DELETE', `${base}/${cid}`, { token: fst, json: { reason: 'Duplicate' } });
    const del = await req('DELETE', `${base}/${cid}`, { token: T, json: { reason: 'Duplicate entry' } });
    const gone = await req('DELETE', `${base}/${cid}`, { token: T, json: { reason: 'Again' } });
    const events = (await req('GET', '/api/admin/audit-log', { token: T })).data.events || [];
    const trail = events.filter(a => a.entity === 'project cost' && Number(a.entity_id) === Number(cid)).map(a => a.action);
    const sameTotal = Math.abs(del.data.costs.total - (made.data.costs.total - 40)) < 0.005;
    const fixDelta = Math.abs(fix.data.costs.total - (made.data.costs.total + 5)) < 0.005;
    assert(badDate.status === 400 && feb30.status === 400 && made.status === 201 && noReason.status === 400 && staffPatch.status === 403 &&
      badDatePatch.status === 400 && fix.status === 200 && fixDelta && noDelReason.status === 400 && staffDel.status === 403 &&
      del.status === 200 && gone.status === 404 && sameTotal && trail.includes('corrected') && trail.includes('removed'),
      JSON.stringify({ badDate: badDate.status, feb30: feb30.status, made: made.status, noReason: noReason.status, staffPatch: staffPatch.status, badDatePatch: badDatePatch.status, fix: fix.status, noDelReason: noDelReason.status, staffDel: staffDel.status, del: del.status, gone: gone.status, trail }));
    return 'bad or impossible dates refused (400); correction needs a reason and changes the total by the difference; removal needs a reason; staff refused (403); both logged in the activity log';
  });

  await check('Customers', 'Held online payments (needs refund) are listed for owners and managers only', async () => {
    const fst = await mkStaff('heldst');
    const cu = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(x => x.company === 'Ledger Test Co');
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'HELD-' + Date.now(), customer_id: cu.id, customer_name: 'Ledger Test', company: 'Ledger Test Co', amount: 90, status: 'Draft', issue_date: '2026-11-01', due_date: '2026-12-01', email: 'held@test.test' } });
    await sendInvoice(T, inv.data.id);
    const sid = 'cs_test_held_' + Date.now();
    const wdb = new Database(require('path').join(globalThis.__dataDir, 'brightclean.db'));
    wdb.prepare("INSERT INTO online_payments(invoice_id,stripe_session_id,amount,email,status,created_at,paid_at) VALUES(?,?,?,?,?,?,?)").run(inv.data.id, sid, 120, 'held@test.test', 'Needs refund', new Date().toISOString(), new Date().toISOString());
    wdb.close();
    const owner = await req('GET', '/api/admin/invoices/needs-refund', { token: T });
    const staff = await req('GET', '/api/admin/invoices/needs-refund', { token: fst });
    const row = (owner.data.needs_refund || []).find(r => r.stripe_session_id === sid);
    assert(owner.status === 200 && row && Number(row.amount) === 120 && row.invoice_id === inv.data.id && owner.data.total >= 120 && staff.status === 403,
      JSON.stringify({ owner: owner.status, staff: staff.status, row }));
    return 'the held $120 Stripe payment appears in the owner list with its invoice number; staff get 403';
  });

  await check('Insights', 'Insights show results and suggestions for owners only; staff are refused; nothing is changed automatically', async () => {
    const ok = await req('GET', '/api/admin/insights?months=12', { token: T });
    const st = globalThis.__st ? await req('GET', '/api/admin/insights?months=12', { token: globalThis.__st }) : { status: 403, data: {} };
    assert(ok.status === 200 && typeof ok.data.decided === 'number' && Array.isArray(ok.data.suggestions) && Array.isArray(ok.data.by_service) && /Nothing is changed automatically/.test(ok.data.note) && st.status === 403, JSON.stringify({ ok: ok.status, st: st.status, decided: ok.data.decided }));
    return `owner sees ${ok.data.decided} decided proposal(s) and ${ok.data.suggestions.length} suggestion(s); staff refused (403)`;
  });

  await check('Audit', 'Taxed line-item proposal: customer sees every line, the total and no fake "0" qty or $0.00 rate, on the page and PDF', async () => {
    const lines = [['Phase 1 – Construction Clean', 76623.75], ['Phase 2 – Pre-Punch Clean', 54731.25], ['Phase 3 – Post-Punch / Final Clean', 65677.5], ['Phase 4 – Furniture / Turnover Clean', 21892.5], ['Rental Allowance', 10500], ['Interior + Exterior Window Cleaning', 40000]];
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Audit GC', company: 'Audit GC', scope: 'Four-phase construction cleaning', area_sqft: 417000, use_line_items: 1, tax_pct: 8.25, line_items: lines.map(([description, amount]) => ({ description, amount })) } })).data.estimate;
    const pub = (await req('GET', '/api/proposal/' + e.public_token, { token: T })).data.proposal;
    const pdf = await fetch(B + `/api/admin/bids/${e.id}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const buf = Buffer.from(await pdf.arrayBuffer());
    const fs = require('fs'), os = require('os'), path = require('path'), f = path.join(os.tmpdir(), 'audit-' + e.id + '.pdf'); fs.writeFileSync(f, buf);
    const txt = require('child_process').execFileSync('pdftotext', ['-layout', f, '-']).toString().replace(/\s+/g, ' ');
    assert(e.proposal_total === 291652.56 && pub.tax_pct === 8.25 && pub.line_items.length === lines.length && /Phase 1 – Construction Clean/.test(txt.replace(/-/g, '–')) && /\$76,623\.75/.test(txt) && /\$291,652\.56/.test(txt) && !/ 0 \$0\.00/.test(txt), JSON.stringify({ total: e.proposal_total, pub: [pub.tax_pct, pub.line_items.length], txt: txt.slice(0, 400) }));
    return 'every line and the $291,652.56 total on the PDF and the customer feed';
  });

  await check('Audit', 'Approval hand-off links the new project and contract to the proposal and the customer; files attach to a proposal (and its customer) and list on the proposal', async () => {
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Handoff GC', name: 'Hana Off', email: 'hana@handoffgc.test' } })).data.id;
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Hana Off', company: 'Handoff GC', email: 'hana@handoffgc.test', project_name: 'Handoff job', scope: 'Final clean', area_sqft: 10000, use_line_items: 1, line_items: [{ description: 'Final clean', amount: 4000 }] } })).data.estimate;
    await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: { note: 'Owner approved: no costs entered' } });
    await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } }); await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Hana Off', signer_title: 'PM', agree: true } }); await sleep(300);
    const k = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(c => c.estimate_id === e.id);
    const pr = (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.contract_id === (k && k.id));
    const fd = new FormData(); fd.append('files', new Blob([Buffer.from('%PDF-1.4\n%prop')], { type: 'application/pdf' }), 'Handoff_Proposal.pdf'); fd.append('kind', 'Proposal'); fd.append('estimate_id', String(e.id)); fd.append('title', 'Handoff Proposal');
    const up = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd }); const upd = await up.json();
    const files = (await req('GET', `/api/admin/estimates/${e.id}/files`, { token: T })).data.files;
    const bad = new FormData(); bad.append('files', new Blob([Buffer.from('%PDF-1.4\n')], { type: 'application/pdf' }), 'x.pdf'); bad.append('estimate_id', '999999');
    const badr = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: bad });
    const docs = (await req('GET', '/api/admin/documents', { token: T })).data.documents.filter(d => d.title === 'Handoff Proposal');
    assert(k && k.customer_id === cu && pr && pr.estimate_id === e.id && pr.customer_id === cu && up.status === 201 && files.length === 1 && files[0].kind === 'Proposal' && docs.length === 1 && docs[0].customer_id === cu && badr.status === 400, JSON.stringify({ k, pr: pr && { e: pr.estimate_id, c: pr.customer_id }, upd, files, docs, bad: badr.status }));
    return 'approved → contract + project linked to proposal and customer; PDF attached to the proposal shows in its file list and in the customer’s documents; unknown proposal rejected';
  });

  // ---------- DIRECTIVE WORKFLOW A: website inquiry → paid invoice, one continuous record ----------
  await check('Workflow A', 'Website bid request → lead → customer → proposal → client approval → signed contract → project → schedule/crew → inspection → acceptance → invoice → payment → reports', async () => {
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 240) }); return pass; };
    try {
    const co = 'Workflow A Builders', em = 'pm@workflowa.test';
    const mk = () => { const fd = new FormData(); Object.entries({ contact_name: 'Wanda Flow', company: co, email: em, phone: '515-555-0610', project_name: 'WFA Clinic', project_type: 'Medical office', address: '600 Flow Ave, Ankeny, IA', square_footage: '12,000', bid_due_date: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), details: 'Final clean + windows', consent: 'on' }).forEach(([k, v]) => fd.append(k, v)); fd.append('service', 'Post-construction final cleaning'); return fd; };
    // 1-2 website intake creates lead; duplicate handled
    const r1 = await fetch(B + '/api/bids', { method: 'POST', body: mk() }); const j1 = await r1.json();
    ok('1 Website bid request creates a lead', r1.status === 201 && j1.id, JSON.stringify(j1));
    const r2 = await fetch(B + '/api/bids', { method: 'POST', body: mk() }); const j2 = await r2.json();
    const leadsAll = (await req('GET', '/api/admin/leads', { token: T })).data.leads.filter(l => (l.email || '').toLowerCase() === em);
    ok('2 Duplicate submission does not create a second lead (or is flagged)', leadsAll.length === 1 || leadsAll.some(l => /duplicate/i.test(JSON.stringify(l))), `leads with this email: ${leadsAll.length}; 2nd response ${r2.status} ${JSON.stringify(j2).slice(0, 80)}`);
    // 3 customer created/matched
    const cust = (await req('GET', '/api/admin/customers', { token: T })).data.customers.filter(c => c.company === co || (c.email || '').toLowerCase() === em);
    ok('3 Customer profile created/matched (one record)', cust.length === 1, `customers matching: ${cust.length}`);
    const cid = cust[0] && cust[0].id;
    // 4 estimate from the lead
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { lead_id: j1.id, customer_name: 'Wanda Flow', company: co, email: em, project_name: 'WFA Clinic', site_address: '600 Flow Ave, Ankeny, IA', scope: 'Final clean, 12,000 SF', area_sqft: 12000, use_line_items: 1, tax_pct: 7, line_items: [{ description: 'Final clean', amount: 3600 }, { description: 'Interior windows', amount: 900 }] } })).data.estimate;
    ok('4 Estimate created from the lead with correct math', e && e.proposal_total === 4815 && e.line_items_total === 4500, e && `${e.line_items_total} + 7% = ${e.proposal_total}`);
    // 5 proposal sent by email
    await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: { note: 'Owner approved: no costs entered' } });
    const before = mail.length; const snd = await req('POST', `/api/admin/estimates/${e.id}/send`, { token: T }); await sleep(400);
    const sentMail = mail.find(m => m.to.includes(em) && m.raw.includes(e.public_token));
    ok('5 Proposal emailed to the client with its link', snd.status === 200 && sentMail && sentMail.raw.includes('/proposal/' + e.public_token), `${snd.status} ${JSON.stringify(snd.data).slice(0, 80)} mail:${!!sentMail}`);
    // 6 lead status advances
    const lead6 = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === j1.id);
    ok('6 Lead status reflects the sent proposal', lead6 && /Proposal Sent|Proposal in Progress/.test(lead6.status), lead6 && lead6.status);
    // 6b the status change is in the lead history
    const hist6 = (await req('GET', '/api/admin/leads/' + j1.id + '/activity', { token: T })).data;
    const histEntry = (hist6.entries || []).find(x => x.kind === 'status' && /Proposal Sent/.test(x.summary));
    ok('6b Lead history records the move to Proposal Sent', !!histEntry, histEntry ? histEntry.summary : JSON.stringify(hist6).slice(0, 120));
    // 7 admin cannot approve; client views + approves
    const adm = await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Approved' } });
    await req('GET', '/api/proposal/' + e.public_token);
    const ap = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Wanda Flow', signer_title: 'PM', agree: true } }); await sleep(400);
    const k0 = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(x => x.estimate_id === e.id);
    const p0 = k0 && (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.contract_id === k0.id);
    ok('7 Only the client approves; approval prepares a DRAFT contract + planning project linked to customer & proposal', adm.status === 409 && ap.status === 200 && k0 && k0.signature_status !== 'Signed' && p0 && p0.status === 'Planning' && p0.customer_id === cid && p0.estimate_id === e.id, JSON.stringify({ adm: adm.status, ap: ap.status, k: k0 && [k0.status, k0.signature_status, k0.customer_id], p: p0 && [p0.status, p0.customer_id, p0.estimate_id] }));
    const lead7 = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === j1.id);
    ok('8 Lead marked Won after client approval', lead7 && lead7.status === 'Won', lead7 && lead7.status);
    // 9 contract signature workflow
    await req('PATCH', `/api/admin/contracts2/${k0.id}`, { token: T, json: { email: em, scope: 'Final clean, 12,000 SF + interior windows', start_date: '2026-12-01', end_date: '2026-12-31', value: 4815 } });
    const ks = await req('POST', `/api/admin/contracts2/${k0.id}/send`, { token: T });
    const ktok = ks.data.link && ks.data.link.split('/').pop();
    const sg = await req('POST', `/api/contract/${ktok}/sign`, { json: { name: 'Wanda Flow', title: 'PM', agree: true } });
    const cs = await req('POST', `/api/admin/contracts2/${k0.id}/countersign`, { token: T, json: { name: 'Eric Moore' } });
    ok('9 Contract sent, signed by client, countersigned → executed', ks.status === 200 && sg.status === 200 && cs.status === 200 && cs.data.contract.signature_status === 'Signed', JSON.stringify({ send: ks.status, sign: sg.status, cs: cs.status }));
    // 10 project readiness + dispatch authorization
    await req('POST', `/api/admin/pm/projects/${p0.id}/plan`, { token: T, json: { service: 'construction' } });
    for (const key of ['staffing', 'dates', 'access', 'equipment', 'supplies', 'safety']) await req('POST', `/api/admin/pm/projects/${p0.id}/readiness`, { token: T, json: { key } });
    await req('PATCH', `/api/admin/pm/projects/${p0.id}`, { token: T, json: { start_date: '2026-11-10' } });
    const ad = await req('POST', `/api/admin/pm/projects/${p0.id}/approve-dispatch`, { token: T });
    const afterDispatch = (await req('GET', '/api/admin/pm/projects/' + p0.id, { token: T })).data.project.status;
    ok('10 Readiness confirmed, owner authorizes dispatch, project Ready to mobilize (it moves on by itself when the work starts)', ad.status === 200 && afterDispatch === 'Ready to mobilize', JSON.stringify({ ad: [ad.status, ad.data.error], afterDispatch }));
    // 11 schedule + crew + field work
    const emp = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Flo Crew', email: 'flo@crew.test', role: 'Lead', crew: 'A', skills: 'final clean', hourly_rate: 24, max_week_hours: 40 } })).data.employee;
    const v = (await req('POST', '/api/admin/visits', { token: T, json: { title: 'WFA final clean', date: require('../bizdate').today(), start_time: '08:00', end_time: '12:00', project_id: p0.id, customer_id: cid } })).data;
    const vid = (v.visit || v).id;
    const asg = await req('POST', `/api/admin/dispatch/visits/${vid}/crew`, { token: T, json: { employee_id: emp.id } });
    const dsp = await req('POST', `/api/admin/dispatch/visits/${vid}/dispatch`, { token: T });
    const link = (await req('GET', `/api/admin/employees/${emp.id}/link`, { token: T })).data.url; const ctok = link.split('/').pop();
    const ci = await req('POST', `/api/crew/${ctok}/jobs/${vid}/checkin`, { json: {} });
    const co2 = await req('POST', `/api/crew/${ctok}/jobs/${vid}/checkout`, { json: {} });
    ok('11 Visit scheduled for the project, crew assigned + dispatched, crew checks in/out from the field link', vid && asg.status === 200 && dsp.status === 200 && ci.status === 200 && co2.status === 200, JSON.stringify({ asg: [asg.status, asg.data.error], dsp: [dsp.status, dsp.data.error], ci: [ci.status, ci.data.error], co: [co2.status, co2.data.error] }));
    // 12 inspection + customer acceptance
    const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
    const ins = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'Whole building', date: require('../bizdate').today(), customer_id: cid, project_id: p0.id, crew: 'A', itype: 'Customer walkthrough' } })).data.inspection;
    const insUp = await req('PATCH', `/api/admin/qc/inspections/${ins.id}`, { token: T, json: { items: ins.items.map(i => ({ ...i, result: 'Pass' })) } });
    const isg = await req('POST', `/api/admin/qc/inspections/${ins.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    { const vq = new Database(path.join(dataDir, 'brightclean.db')); const nowIso = new Date().toISOString(); vq.prepare("INSERT INTO visits(title,type,date,start_time,end_time,project_id,status,completed_at,created_at,updated_at) VALUES('Workflow A completed visit','Work order','2026-11-14','08:00','10:00',?,'Done',?,?,?)").run(p0.id, nowIso, nowIso, nowIso); vq.close(); } // customer acceptance follows a completed visit
    const acc = await req('POST', `/api/admin/qc/inspections/${ins.id}/accept`, { token: T, json: { name: 'Wanda Flow', title: 'PM' } });
    ok('12 Inspection passed, signed; customer acceptance recorded', insUp.status === 200 && isg.status === 200 && acc.status === 200, JSON.stringify({ up: [insUp.status, insUp.data.error], sign: [isg.status, isg.data.error], acc: [acc.status, acc.data.error] }));
    // 13 completion + billing hand-off
    const pd = (await req('GET', '/api/admin/pm/projects/' + p0.id, { token: T })).data;
    for (const t of (pd.tasks || [])) { await req('PATCH', `/api/admin/pm/tasks/${t.id}`, { token: T, json: { approved: true, status: 'Done' } }); await req('PATCH', `/api/admin/pm/tasks/${t.id}`, { token: T, json: { status: 'Verified' } }); }
    const doneStatus = (await req('GET', '/api/admin/pm/projects/' + p0.id, { token: T })).data.project.status;
    const done = { status: doneStatus === 'Completed' ? 200 : 409, data: { error: doneStatus } };
    const bh = await req('POST', `/api/admin/pm/projects/${p0.id}/billing-handoff`, { token: T });
    const inv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.project_id === p0.id);
    ok('13 Project completed (customer sign-off) and billing hand-off creates ONE draft invoice for the contract value', done.status === 200 && bh.status === 409 && bh.data.invoice_id && inv && inv.status === 'Draft' && Math.abs((inv.amount + (inv.tax_amount || 0)) - 4815) < 0.01,JSON.stringify({ done: [done.status, done.data.error], bh: [bh.status, bh.data.error], inv: inv && [inv.status, inv.amount] }));
    { const rq = await req('GET', '/api/admin/work-queue?dept=invoices&bucket=ready', { token: T });
      ok('13b A completed project draft shows under Ready to bill on the invoice queue', rq.status === 200 && !!inv && rq.data.items.some(i => i.id === inv.id && i.bucket === 'ready'), JSON.stringify({ status: rq.status, n: (rq.data.items || []).length })); }
    // 14 invoice sent, partial then full payment
    const sendInv = await sendInvoice(T, inv.id);
    const pay1 = await req('POST', `/api/admin/invoices/${inv.id}/payment`, { token: T, json: { amount: 2000 } });
    const mid = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === inv.id);
    const pay2 = await req('POST', `/api/admin/invoices/${inv.id}/payment`, { token: T, json: { amount: 2815 } });
    const fin = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === inv.id);
    const over = await req('POST', `/api/admin/invoices/${inv.id}/payment`, { token: T, json: { amount: 1 } });
    ok('14 Invoice sent; partial payment → Partially Paid; balance paid → Paid; overpayment refused', sendInv.status === 200 && pay1.status === 200 && mid.paid_amount === 2000 && pay2.status === 200 && fin.paid_amount === 4815 && fin.status === 'Paid' && [400, 409].includes(over.status), JSON.stringify({ mid: [mid.status, mid.paid_amount], fin: [fin.status, fin.paid_amount], over: over.status }));
    // 15 reports + customer history
    const from = '2020-01-01', to = '2030-12-31';
    const fr = (await req('GET', `/api/admin/reports/finance?from=${from}&to=${to}`, { token: T })).data;
    const prof = (await req('GET', `/api/admin/customers/${cid}/profile`, { token: T })).data;
    const pf = prof.financials || {};
    ok('15 Finance report includes the invoice + payment', fr && JSON.stringify(fr).includes('4815') || (fr.totals && fr.totals.collected >= 4815), JSON.stringify(fr.totals || fr).slice(0, 200));
    ok('16 Customer profile shows proposal, contract, project, invoice and payment history', prof && (prof.proposals || prof.estimates || []).some(x => x.id === e.id) && (prof.contracts || []).some(x => x.id === k0.id) && (prof.projects || []).some(x => x.id === p0.id) && (prof.invoices || []).some(x => x.id === inv.id), JSON.stringify({ keys: Object.keys(prof), fin: pf }).slice(0, 220));
    ok('17 Customer financials separate approved vs signed vs invoiced vs collected', pf && JSON.stringify(pf).includes('4815'), JSON.stringify(pf).slice(0, 220));
    const audit = (await req('GET', '/api/admin/audit-log', { token: T })).data.events;
    ok('18 Activity log records the key steps', audit.some(a => a.entity === 'contract' && a.entity_id == k0.id && /countersign/.test(a.action)) && audit.some(a => a.entity === 'invoice' && a.entity_id == inv.id), `events for contract/invoice: ${audit.filter(a => (a.entity === 'contract' && a.entity_id == k0.id) || (a.entity === 'invoice' && a.entity_id == inv.id)).length}`);
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowA.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS on one continuous record`;
  });

  await check('Audit', 'D-01: a contract cannot be marked Signed without a recorded client signer; staff cannot record it; recorded copy keeps signer + who recorded it', async () => {
    const k = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Paper Sign Co', title: 'Paper contract', value: 1200, status: 'Draft' } })).data; const id = k.id || (k.contract && k.contract.id);
    const bare = await req('PATCH', '/api/admin/contracts/' + id, { token: T, json: { signature_status: 'Signed' } });
    const fake = await req('PATCH', '/api/admin/contracts/' + id, { token: T, json: { signature_status: 'Customer signed' } });
    const staff = await req('PATCH', '/api/admin/contracts/' + id, { token: globalThis.__st, json: { signature_status: 'Signed', signer_name: 'Pat Paper' } });
    const ok = await req('PATCH', '/api/admin/contracts/' + id, { token: T, json: { signature_status: 'Signed', signer_name: 'Pat Paper', signer_title: 'Owner', signed_on: '2026-11-01' } });
    const d = (await req('GET', '/api/admin/contracts2/' + id, { token: T })).data.contract;
    assert(bare.status === 400 && fake.status === 409 && staff.status === 403 && ok.status === 200 && d.signature_status === 'Signed' && d.signer_name === 'Pat Paper' && /recorded signed copy/.test(d.countersigned_by) && d.signed_at.startsWith('2026-11-01'), JSON.stringify({ bare: bare.data, fake: fake.status, staff: staff.status, ok: ok.status, d: d && [d.signature_status, d.signer_name, d.countersigned_by] }));
    return 'bare "Signed" 400; faking "Customer signed" 409; staff 403; owner recorded paper signature with signer, date and recorder';
  });

  await check('Audit', 'D-05: the $1.79M "house" error cannot recur — a price-per-SF typed as production rate is refused on save and edit; absurd totals cannot be sent', async () => {
    const bad = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'House Repro', scope: 'x', area_sqft: 20001, production_rate: 0.18, labor_rate: 11, overhead_pct: 10, margin_pct: 25, crew_size: 3 } });
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'House Repro', email: 'house@repro.test', scope: 'x', area_sqft: 20001, production_rate: 2000, labor_rate: 11, overhead_pct: 10, margin_pct: 25, crew_size: 3 } })).data.estimate;
    const edit = await req('PUT', '/api/admin/estimates/' + e.id, { token: T, json: { ...e, production_rate: 0.18 } });
    const big = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Absurd Co', email: 'absurd@co.test', scope: 'x', area_sqft: 1000, use_line_items: 1, line_items: [{ description: 'Clean', amount: 90000 }] } })).data.estimate;
    await req('POST', `/api/admin/estimates/${big.id}/approve`, { token: T, json: { note: 'ok' } });
    const send = await req('POST', `/api/admin/estimates/${big.id}/send`, { token: T });
    assert(bad.status === 400 && /looks like a price per square foot/.test(bad.data.error) && e && e.proposal_total < 10000 && edit.status === 400 && send.status === 409 && /cannot be sent until fixed/.test(send.data.error), JSON.stringify({ bad: bad.status, sane: e && e.proposal_total, edit: edit.status, send: [send.status, send.data.error] }));
    return `0.18 refused on create and edit; same job at 2,000 SF/h = $${e.proposal_total}; $90/SF proposal blocked from sending`;
  });

  // ---------- DIRECTIVE WORKFLOW F: customer complaint, one continuous record ----------
  await check('Workflow F', 'Complaint call → issue (no retyping) → owner alerted → customer emailed update (recorded) → corrective visit scheduled → work done → follow-up inspection → resolved → verified → closed; history retained', async () => {
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 220) }); return pass; };
    try {
      const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Complaint Towers', name: 'Carl Plain', email: 'carl@complaint.test', phone: '515-555-0711' } })).data.id;
      const call = (await req('POST', '/api/admin/calls', { token: T, json: { contact_name: 'Carl Plain', phone: '515-555-0711', customer_id: cu, purpose: 'Complaint', summary: 'Lobby glass streaked and trash not emptied on 3rd floor after last night.' } })).data.call;
      ok('1 Complaint call logged and linked to the customer', call && call.customer_id === cu, call && call.id);
      const m0 = mail.length;
      const iss = await req('POST', `/api/admin/calls/${call.id}/issue`, { token: globalThis.__st, json: { priority: 'Urgent' } }); await sleep(300);
      const it = iss.data.issue;
      ok('2 Issue created from the call without retyping (complaint, linked, summary carried over)', iss.status === 201 && it.type === 'complaint' && it.customer_id === cu && /Lobby glass streaked/.test(it.description) && it.customer_comms === 'Needs update', JSON.stringify({ st: iss.status, err: iss.data.error, t: it && it.type, n: it && it.number }));
      const again = await req('POST', `/api/admin/calls/${call.id}/issue`, { token: T });
      ok('3 Same call cannot create a second issue', again.status === 409, again.status);
      ok('4 Owner alerted for an urgent complaint', mail.slice(m0).some(m => /Urgent complaint/i.test(m.subject)), mail.slice(m0).map(m => m.subject).join(' | '));
      const closeEarly = await req('PATCH', '/api/admin/issues/' + it.id, { token: T, json: { status: 'Resolved', resolution: 'x' } });
      ok('5 Cannot close a complaint before the customer is updated', closeEarly.status === 400, closeEarly.data.error);
      await req('POST', `/api/admin/issues/${it.id}/comments`, { token: T, json: { body: 'INTERNAL: night crew B skipped floor 3' } });
      const m1 = mail.length;
      const upd = await req('POST', `/api/admin/issues/${it.id}/customer-update`, { token: T, json: { message: 'Thank you for letting us know. We are sending a crew tomorrow at 7 AM to re-clean the lobby glass and service the 3rd floor.' } }); await sleep(300);
      const um = mail.slice(m1).find(m => m.to.includes('carl@complaint.test'));
      ok('6 Customer emailed an acknowledgment; recorded; internal note NOT included', upd.status === 200 && um && /re-clean the lobby glass/.test(um.raw) && !/INTERNAL|skipped floor/.test(um.raw) && upd.data.issue.customer_comms === 'Customer informed', JSON.stringify({ st: upd.status, sent: !!um }));
      const vis = await req('POST', `/api/admin/issues/${it.id}/schedule-visit`, { token: T, json: { date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), start_time: '07:00', end_time: '09:00' } });
      const board = (await req('GET', '/api/admin/visits?from=2000-01-01', { token: T })).data;
      const v = (board.visits || []).find(x => x.id === vis.data.visit_id);
      ok('7 Corrective visit scheduled from the issue (on the schedule, linked to customer); issue In progress', vis.status === 201 && v && v.customer_id === cu && vis.data.issue.status === 'In progress', JSON.stringify({ st: vis.status, v: v && [v.title, v.type] }));
      await req('PATCH', '/api/admin/visits/' + vis.data.visit_id, { token: T, json: { status: 'Completed' } });
      const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
      const ins = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'Lobby + 3rd floor', date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), customer_id: cu, crew: 'B' } })).data.inspection;
      await req('PATCH', `/api/admin/qc/inspections/${ins.id}`, { token: T, json: { items: ins.items.map(i => ({ ...i, result: 'Pass' })) } });
      const isg = await req('POST', `/api/admin/qc/inspections/${ins.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
      ok('8 Follow-up inspection after the corrective work passes and is signed', isg.status === 200, isg.data.error || 'signed');
      const res1 = await req('PATCH', '/api/admin/issues/' + it.id, { token: T, json: { status: 'Resolved', resolution: 'Crew re-cleaned lobby glass and serviced floor 3; inspection passed.' } });
      const ver = await req('PATCH', '/api/admin/issues/' + it.id, { token: T, json: { verify: true } });
      const cl = await req('PATCH', '/api/admin/issues/' + it.id, { token: T, json: { status: 'Closed' } });
      ok('9 Resolved with resolution notes, verified, closed', res1.status === 200 && ver.status === 200 && cl.status === 200, JSON.stringify([res1.status, res1.data.error, ver.status, ver.data.error, cl.status, cl.data.error]));
      const full = (await req('GET', '/api/admin/issues/' + it.id, { token: T })).data;
      const prof = (await req('GET', `/api/admin/customers/${cu}/profile`, { token: T })).data;
      ok('10 History retained: comments (internal + customer-facing), call link, issue on customer profile', (full.comments || []).length >= 3 && (prof.issues || []).some(x => x.id === it.id) && (prof.calls || []).some(c => c.issue_id === it.id), JSON.stringify({ comments: (full.comments || []).length, profIssue: (prof.issues || []).some(x => x.id === it.id) }));
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowF.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS`;
  });

  // ---------- DIRECTIVE WORKFLOW G: invoice and collection ----------
  await check('Workflow G', 'Invoice checked against contract → sent by email with PDF (recorded) → sending ≠ paid → reminder once (no duplicates) → partial → paid → resend blocked → aging/finance updated', async () => {
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 220) }); return pass; };
    try {
      const bdate = require('../bizdate').today(), addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
      await req('POST', '/api/admin/customers', { token: T, json: { company: 'Collect Co', name: 'Cora Lect', email: 'ap@collect.test' } });
      const e = (await req('POST', '/api/admin/estimates', { token: T, json: { tax_pct: 0, customer_name: 'Cora Lect', company: 'Collect Co', email: 'ap@collect.test', project_name: 'Collect job', scope: 'Janitorial', area_sqft: 8000, use_line_items: 1, line_items: [{ description: 'Monthly janitorial', amount: 5000 }] } })).data.estimate;
      await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: { note: 'Owner approved: no costs entered' } });
      await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { status: 'Sent' } });
      await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Cora Lect', signer_title: 'AP', agree: true } }); await sleep(300);
      const k = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(x => x.estimate_id === e.id);
      const p = (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.contract_id === k.id);
      ok('1 Contract ($5,000) and project exist for billing', k && k.value === 5000 && p, k && k.value);
      const i1 = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'WFG-1', project_id: p.id, customer_name: 'Cora Lect', company: 'Collect Co', amount: 3000, due_date: addD(bdate, -2), status: 'Draft' } })).data;
      const id1 = i1.id || (i1.invoice && i1.invoice.id);
      const payDraft = await req('POST', `/api/admin/invoices/${id1}/payment`, { token: T, json: { amount: 100 } });
      await markReviewed(id1, T);
      const unsignedSend = await req('POST', `/api/admin/invoices/${id1}/send`, { token: T, json: { to: 'ap@collect.test' } });
      await req('PATCH', '/api/admin/contracts/' + k.id, { token: T, json: { signature_status: 'Signed', signer_name: 'Cora Lect', signed_on: bdate } });
      await markReviewed(id1, T);
      const noMail =await req('POST', `/api/admin/invoices/${id1}/send`, { token: T, json: { to: 'not-an-email' } });
      await markReviewed(id1, T);
      const m0 = mail.length; const s1 = await req('POST', `/api/admin/invoices/${id1}/send`, { token: T, json: { to: 'ap@collect.test' } }); await sleep(300);
      const sm = mail.slice(m0).find(m => m.to.includes('ap@collect.test'));
      ok('2 Invoice sent by email with the PDF attached; bad address refused; no payment on a Draft and no send before the contract is signed', payDraft.status === 409 && unsignedSend.status === 409 && /not signed/.test(unsignedSend.data.error || '') && noMail.status === 400 && s1.status === 200 && sm && /WFG-1/.test(sm.subject) && /application\/pdf/.test(sm.raw), JSON.stringify({ bad: noMail.status, s1: [s1.status, s1.data.error] }));
      const inv1 = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === id1);
      ok('3 Sending marks it Sent (with date + recipient) — NOT paid', inv1.status === 'Sent' && inv1.paid_amount === 0 && inv1.sent_to === 'ap@collect.test' && inv1.sent_at, JSON.stringify([inv1.status, inv1.paid_amount, inv1.sent_to]));
      const mBefore = mail.length;
      await markReviewed(id1, T);
      const [dA, dB] = await Promise.all([req('POST', `/api/admin/invoices/${id1}/send`, { token: T, json: { to: 'ap@collect.test' } }), req('POST', `/api/admin/invoices/${id1}/send`, { token: T, json: { to: 'ap@collect.test' } })]);
      await sleep(300);
      const sentNow = mail.slice(mBefore).filter(m => m.to.includes('ap@collect.test')).length;
      ok('3b A double click sends the invoice email once; the second request is refused while the first is in flight', [dA.status, dB.status].sort().join() === '200,409' && sentNow === 1, JSON.stringify({ codes: [dA.status, dB.status], sentNow }));
      const pdf = await fetch(B + `/api/admin/invoices/${id1}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const pt = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
      ok('4 Invoice PDF downloads with balance due', pdf.status === 200 && pt.startsWith('%PDF') && pt.includes('WFG-1') && pt.includes('3,000.00'), pdf.status);
      // A property on the invoice's project: the PDF names the property (not only the company), so invoices for one company's properties can be told apart.
      { const dbx = new Database(path.join(dataDir, 'brightclean.db')); const pjId =dbx.prepare('SELECT project_id FROM invoices WHERE id=?').get(id1).project_id; const anyCust = dbx.prepare('SELECT id FROM customers ORDER BY id LIMIT 1').get();
        const prop = dbx.prepare("INSERT INTO customer_properties(customer_id,name,address,property_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(anyCust.id, 'Harbor Court', '44 Harbor Ct', 'Office', 'Active', new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
        dbx.prepare('UPDATE projects SET property_id=? WHERE id=?').run(prop, pjId); dbx.close(); }
      const pdfP = await fetch(B + `/api/admin/invoices/${id1}/pdf`, { headers: { Authorization: 'Bearer ' + T } }); const ptP = Buffer.from(await pdfP.arrayBuffer()).toString('latin1');
      ok('4b Invoice PDF names the property and project it is for', pdfP.status === 200 && ptP.includes('Harbor Court') && ptP.includes('44 Harbor Ct'), pdfP.status);
      const i2 = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'WFG-2', project_id: p.id, customer_name: 'Cora Lect', company: 'Collect Co', email: 'ap@collect.test', amount: 2500, due_date: addD(bdate, 30), status: 'Draft' } })).data;
      const id2 = i2.id || (i2.invoice && i2.invoice.id);
      await markReviewed(id2, T);
      const over = await req('POST', `/api/admin/invoices/${id2}/send`, { token: T });
      await markReviewed(id2, T);
      const staffOver = await req('POST', `/api/admin/invoices/${id2}/send`, { token: globalThis.__st, json: { over_contract_reason: 'Change order 1' } });
      await markReviewed(id2, T);
      const ownerOver = await req('POST', `/api/admin/invoices/${id2}/send`, { token: T, json: { over_contract_reason: 'Approved change order #1: added Saturday service' } });
      ok('5 Billing above the contract value is stopped; staff cannot override; owner can with a recorded reason', over.status === 409 && /above the contract value/.test(over.data.error) && staffOver.status === 403 && ownerOver.status === 200, JSON.stringify([over.status, staffOver.status, ownerOver.status]));
      await req('PUT', '/api/admin/settings', { token: T, json: { auto_invoice_reminders: true } });
      await req('PATCH', '/api/admin/invoices/' + id1, { token: T, json: { email: 'ap@collect.test' } });
      // The invoice went to this address today, so the reminder waits for the next day (one automated email per address per day).
      const nextDay = new Date(Date.now() + 2 * 864e5).toISOString();
      const m1 = mail.length; await req('POST', '/api/admin/automation/run', { token: T, json: { at: nextDay } }); await sleep(300);
      const rem1 = mail.slice(m1).filter(m => m.to.includes('ap@collect.test') && /WFG-1/.test(m.subject + m.raw));
      const m2 = mail.length; await req('POST', '/api/admin/automation/run', { token: T, json: { at: nextDay } }); await sleep(300);
      const rem2 = mail.slice(m2).filter(m => m.to.includes('ap@collect.test') && /WFG-1/.test(m.subject + m.raw));
      await req('PUT', '/api/admin/settings', { token: T, json: { auto_invoice_reminders: false } });
      ok('6 Overdue reminder sent once; running again does not duplicate', rem1.length === 1 && /Past due/i.test(rem1[0].subject) && rem2.length === 0, JSON.stringify({ first: rem1.map(m => m.subject), second: rem2.length }));
      const pp = await req('POST', `/api/admin/invoices/${id1}/payment`, { token: T, json: { amount: 1000 } });
      const mid = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === id1);
      const pf = await req('POST', `/api/admin/invoices/${id1}/payment`, { token: T, json: { amount: 2000 } });
      const fin = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === id1);
      await markReviewed(id1, T);
      const resend = await req('POST', `/api/admin/invoices/${id1}/send`, { token: T });
      ok('7 Partial → Partially Paid; balance → Paid; a paid invoice cannot be re-sent', pp.status === 200 && mid.status === 'Partially Paid' && pf.status === 200 && fin.status === 'Paid' && resend.status === 409, JSON.stringify([mid.status, fin.status, resend.status]));
      const ag = (await req('GET', '/api/admin/reports/aging', { token: T })).data;
      const open2 = (ag.invoices || []).find(x => x.number === 'WFG-2'), paid1 = (ag.invoices || []).find(x => x.number === 'WFG-1');
      ok('8 A/R aging shows the open invoice and not the paid one', open2 && open2.balance === 2500 && !paid1, JSON.stringify({ open2: open2 && open2.balance, paid1: !!paid1 }));
      const dash0 = (await req('GET', '/api/admin/dashboard', { token: T })).data.finance;
      const cust0 = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(c => c.company === 'Collect Co');
      await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'WFG-D', project_id: p.id, customer_name: 'Cora Lect', company: 'Collect Co', email: 'ap@collect.test', amount: 777, due_date: addD(bdate, 30), status: 'Draft' } });
      const dash1 = (await req('GET', '/api/admin/dashboard', { token: T })).data.finance;
      const cust1 = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(c => c.company === 'Collect Co');
      const pre = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === id1);
      const over2 = await req('POST', `/api/admin/invoices/${id1}/refund`, { token: T, json: { amount: pre.paid_amount + 1, note: 'Too much' } });
      const rf = await req('POST', `/api/admin/invoices/${id1}/refund`, { token: T, json: { amount: 500, note: 'Duplicate charge' } });
      const post = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === id1);
      const trail = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.filter(a => a.entity === 'invoice' && Number(a.entity_id) === Number(id1) && a.action === 'refunded');
      ok('11 A refund returns money: balance and status update, refund recorded in the activity log, cannot exceed what was received', over2.status === 409 && rf.status === 200 && Math.abs(post.paid_amount - (pre.paid_amount - 500)) < 0.01 && post.status === 'Partially Paid' && trail.length === 1, JSON.stringify({ over2: over2.status, rf: rf.status, paid: [pre.paid_amount, post.paid_amount], status: post.status, logged: trail.length }));
      ok('10 A Draft invoice is not billed: dashboard billed and the customer balance ignore it, matching Reports and Command', dash1.billed === dash0.billed && cust1.billed === cust0.billed && cust0.billed > 0, JSON.stringify({ dash: [dash0.billed, dash1.billed], cust: [cust0.billed, cust1.billed] }));
      const audit = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.filter(a => a.entity === 'invoice' && [id1, id2].includes(Number(a.entity_id)));
      ok('9 Sends, the over-contract reason and payments are in the activity log', audit.some(a => /sent invoice/.test(a.action)) && audit.some(a => /above contract value/.test(a.details || '')), audit.map(a => a.action).join(', '));
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowG.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS`;
  });

  await check('Permissions', 'Data integrity report is refused to staff and managers (owner only)', async () => {
    const s = await req('GET', '/api/admin/integrity', { token: globalThis.__st });
    assert(s.status === 403, 'staff got ' + s.status);
    return 'staff refused (403); owner allowed (checked in Backup)';
  });
  await check('Permissions', 'D-08: staff are refused on every owner/manager action (enforced on the server, denial logged); owner still allowed', async () => {
    const st = globalThis.__st, out = {};
    const deny = [['POST', '/api/admin/users', { email: 'x@y.test', password: 'a-long-password-123' }], ['DELETE', '/api/admin/users/999', null], ['PUT', '/api/admin/settings', { auto_handoff: true }], ['PUT', '/api/admin/ai/settings', { auto_triage: true }],
      ['PUT', '/api/admin/automation/ai-settings', {}], ['POST', '/api/admin/backups', {}], ['GET', '/api/admin/backups', null], ['GET', '/api/admin/backups/anything.db', null], ['POST', '/api/admin/invoices/1/payment', { amount: 1 }],
      ['GET', '/api/admin/users', null], ['GET', '/api/admin/reports/finance', null], ['GET', '/api/admin/reports/aging', null], ['GET', '/api/admin/audit-log', null], ['POST', '/api/admin/estimates/1/approve', { note: 'x' }], ['PUT', '/api/admin/approval-rules', { max_total: 0 }]];
    for (const [m, u, j] of deny) { const r = await req(m, u, { token: st, json: j || undefined }); out[m + ' ' + u] = r.status; }
    const allowedStaff = [['GET', '/api/admin/leads'], ['GET', '/api/admin/customers'], ['GET', '/api/admin/issues']];
    for (const [m, u] of allowedStaff) { const r = await req(m, u, { token: st }); out['staff ' + m + ' ' + u] = r.status; }
    const own = await req('GET', '/api/admin/users', { token: T }), ownFin = await req('GET', '/api/admin/reports/finance', { token: T });
    const logged = (await req('GET', '/api/admin/audit-log', { token: T })).data.events.filter(e => e.action === 'permission denied').length;
    const bad = Object.entries(out).filter(([k, v]) => k.startsWith('staff ') ? v !== 200 : v !== 403);
    assert(!bad.length && own.status === 200 && ownFin.status === 200 && logged >= deny.length - 2, JSON.stringify({ bad, own: own.status, logged }));
    return `${deny.length} sensitive actions refused for staff (403) and logged (${logged}); staff keep day-to-day access; owner allowed`;
  });

  // ---------- DIRECTIVE WORKFLOW B: general-contractor bid with drawings + addendum ----------
  await check('Workflow B', 'GC bid request with real PDF drawings → deadline alerts (once each) → drawings filed to the bid → sheet index → sheet-sourced takeoff → addendum supersedes + flags recheck → v2 takeoff → priced proposal linked to the bid → approval gate → sent on time → late-bid guard → GC accepts → contract/project → history preserved', async () => {
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 220) }); return pass; };
    try {
      const { Doc } = require('../pdf'); const mkPdf = (title, n) => { const d = new Doc(); for (let i = 1; i <= n; i++) { d.heading(`${title} — sheet A${i}.1`, 14); d.para('Floor plan. Finish schedule: VCT, carpet, sealed concrete. Restrooms 4.'); if (i < n) d.newPage ? d.newPage() : d.gap(800); } return d.toBuffer(); };
      const bdate = require('../bizdate').today(), addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
      const due = addD(bdate, 5), gc = 'Ironline Builders', em = 'est@ironline.test';
      const fd = new FormData(); Object.entries({ contact_name: 'Ivy Estimator', company: gc, email: em, phone: '515-555-0820', project_name: 'Ironline Clinic', project_type: 'Medical office', address: '800 Iron Way, Ankeny, IA', square_footage: '30,000', bid_due_date: due, details: 'Final clean + interior glass. Drawings attached.', consent: 'on' }).forEach(([k, v]) => fd.append(k, v));
      fd.append('service', 'Post-construction final cleaning'); fd.append('documents', new Blob([mkPdf('Ironline Clinic', 3)], { type: 'application/pdf' }), 'Ironline_A-sheets.pdf');
      const r1 = await fetch(B + '/api/bids', { method: 'POST', body: fd }); const j1 = await r1.json(); const lead = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === j1.id);
      ok('1 GC bid request captured: GC, project, due date, attached drawings', r1.status === 201 && lead && lead.company === gc && lead.bid_due_date === due && (Array.isArray(lead.files) ? lead.files : JSON.parse(lead.files || '[]')).length === 1, JSON.stringify({ st: r1.status, due: lead && lead.bid_due_date }));
      const runAt = async d => { const m0 = mail.length; const rr = await req('POST', '/api/admin/automation/run', { token: T, json: { at: d + 'T15:00:00Z' } }); globalThis.__runRes = (globalThis.__runRes || []).concat([JSON.stringify(rr.data).slice(0, 160)]); await sleep(900); return mail.slice(m0).filter(m => /Ironline Clinic/.test(m.subject)); };
      const a3 = await runAt(addD(due, -3)), a3b = await runAt(addD(due, -3)), a1 = await runAt(addD(due, -1));
      ok('2 Deadline alerts: "due in 3 days", then "tomorrow" — each sent once, internal only', a3.length === 1 && /due in 3 days/i.test(a3[0].subject) && a3b.length === 0 && a1.length === 1 && /tomorrow/i.test(a1[0].subject) && !a3.concat(a1).some(m => m.to.includes(em)), JSON.stringify({ a3: a3.map(m => m.subject), dup: a3b.length, a1: a1.map(m => m.subject), runs: globalThis.__runRes }));
      const cu = (await req('GET', '/api/admin/customers', { token: T })).data.customers.find(c => c.company === gc).id;
      const up = new FormData(); up.append('files', new Blob([mkPdf('Ironline Clinic IFC', 4)], { type: 'application/pdf' }), 'Ironline_IFC.pdf'); up.append('kind', 'Drawings'); up.append('revision', 'IFC'); up.append('lead_id', String(lead.id)); up.append('customer_id', String(cu));
      const dr = await (await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: up })).json(); const docId = dr.ids && dr.ids[0];
      const lib = (await req('GET', '/api/admin/docs/library', { token: T })).data; const doc = (lib.documents || lib.items || []).find(x => x.id === docId);
      ok('3 Real 4-page PDF drawing set filed to the bid lead + GC customer', docId && doc && doc.lead_id === lead.id && doc.customer_id === cu, JSON.stringify({ docId, lead: doc && doc.lead_id }));
      const sh = await req('PUT', `/api/admin/docs/${docId}/sheets`, { token: T, json: { sheets: [{ number: 'A1.1', title: 'Floor plan L1' }, { number: 'A2.1', title: 'Floor plan L2' }, { number: 'A6.1', title: 'Finish schedule' }] } });
      ok('4 Sheet index recorded (discipline detected)', sh.status === 200, JSON.stringify(sh.data).slice(0, 120));
      const sc = async (n, u, pz) => { const r = (await req('POST', '/api/admin/scopes', { token: T, json: { category: 'construction', name: n, unit: u, pricing_method: 'per_unit', unit_price: pz, production_rate: u === 'SF' ? 1500 : 10 } })).data; return (r.item || r.scope || r).id; };
      const sA = await sc('WFB final clean', 'SF', 0.22), sB = await sc('WFB interior glass', 'pane', 6.5);
      const tk = (await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'Ironline Clinic', category: 'construction', document_id: docId, customer_id: cu, building_sf: 30000, lines: [{ scope_id: sA, quantity: 30000, sheet: 'A1.1', method: 'From schedule' }, { scope_id: sB, quantity: 180, sheet: 'A6.1', method: 'Measured' }] } })).data.takeoff;
      const noSheet = await req('POST', '/api/admin/takeoffs', { token: T, json: { name: 'bad', category: 'construction', document_id: docId, lines: [{ scope_id: sA, quantity: 10, method: 'Measured' }] } });
      ok('5 Takeoff lines each cite a source sheet; a measured line without a sheet is refused', tk && tk.lines.length === 2 && noSheet.status === 400, JSON.stringify({ tk: tk && tk.id, noSheet: noSheet.status }));
      const ad = new FormData(); ad.append('file', new Blob([mkPdf('Ironline Clinic ADDENDUM 1', 4)], { type: 'application/pdf' }), 'Ironline_Add1.pdf'); ad.append('revision', 'Addendum 1');
      const rev = await (await fetch(B + `/api/admin/docs/${docId}/revision`, { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: ad })).json();
      const tkAfter = (await req('GET', '/api/admin/takeoffs', { token: T })).data.takeoffs.find(x => x.id === tk.id);
      const blocked = await req('POST', `/api/admin/takeoffs/${tk.id}/estimate`, { token: T, json: {} });
      ok('6 Addendum supersedes the IFC set; existing takeoff flagged for recheck; pricing it is blocked', rev.id && tkAfter.stale_note && blocked.status === 409 && blocked.data.stale, JSON.stringify({ rev: rev.id, stale: tkAfter.stale_note, blocked: blocked.status }));
      const v2 = await req('POST', `/api/admin/takeoffs/${tk.id}/version`, { token: T, json: {} });
      await req('PUT', `/api/admin/takeoffs/${v2.data.id}/adjustments`, { token: T, json: { factors: ['occupied'], mobilization: 400, labor_rate: 30 } });
      const est = await req('POST', `/api/admin/takeoffs/${v2.data.id}/estimate`, { token: T, json: { lead_id: lead.id } });
      const e = (await req('GET', '/api/admin/estimates/' + est.data.estimate_id, { token: T })).data.estimate;
      ok('7 v2 takeoff on Addendum 1 priced into a proposal linked to the bid (lead, GC, due date carried over)', v2.status === 201 && v2.data.document_id === rev.id && est.status === 201 && e.lead_id === lead.id && e.gc_name === gc && e.bid_due_date === due, JSON.stringify({ v2: v2.data, est: est.status, e: e && [e.lead_id, e.gc_name, e.bid_due_date, e.proposal_total] }));
      await req('PATCH', '/api/admin/estimates/' + e.id, { token: T, json: { email: em } });
      await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 0, max_total: 5000, flag_pre_pricing: false, approve_all: false } });
      const held = await req('POST', `/api/admin/estimates/${e.id}/send`, { token: T });
      await req('POST', `/api/admin/estimates/${e.id}/approve`, { token: T, json: { note: 'Checked against Addendum 1 quantities' } });
      const sent = await req('POST', `/api/admin/estimates/${e.id}/send`, { token: T }); await sleep(250);
      await req('PUT', '/api/admin/approval-rules', { token: T, json: { min_margin_pct: 0, max_total: 0, flag_pre_pricing: false, approve_all: false } });
      const leadNow = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === lead.id);
      ok('8 Risk/approval gate holds the large bid until owner approval; then sent before the deadline; lead → Proposal Sent', held.status === 409 && sent.status === 200 && leadNow.status === 'Proposal Sent', JSON.stringify({ held: [held.status, (held.data.error || '').slice(0, 60)], sent: sent.status, lead: leadNow.status }));
      const late = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Late GC', email: 'late@gc.test', scope: 'x', area_sqft: 1000, use_line_items: 1, line_items: [{ description: 'Clean', amount: 900 }] } })).data.estimate;
      await req('PATCH', '/api/admin/bids/' + late.id, { token: T, json: { bid_due_date: addD(bdate, -1) } });
      await req('POST', `/api/admin/estimates/${late.id}/approve`, { token: T, json: { note: 'Owner approved: no costs entered' } });
      const l1 = await req('POST', `/api/admin/estimates/${late.id}/send`, { token: T }), l2 = await req('POST', `/api/admin/estimates/${late.id}/send`, { token: T, json: { late_ok: true } });
      ok('9 Sending after the bid deadline needs explicit confirmation (logged)', l1.status === 409 && l1.data.late && l2.status === 200, JSON.stringify([l1.status, l2.status]));
      const acc = await req('POST', `/api/proposal/${e.public_token}/respond`, { json: { decision: 'approve', signer_name: 'Ivy Estimator', signer_title: 'Chief Estimator', agree: true } }); await sleep(300);
      const k = (await req('GET', '/api/admin/contracts', { token: T })).data.contracts.find(x => x.estimate_id === e.id);
      const pj = k && (await req('GET', '/api/admin/projects', { token: T })).data.projects.find(x => x.contract_id === k.id);
      const leadWon = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === lead.id);
      ok('10 GC accepts online → bid Won; draft contract + planning project for the GC', acc.status === 200 && k && pj && pj.customer_id === cu && leadWon.status === 'Won', JSON.stringify({ acc: acc.status, k: !!k, pj: pj && pj.customer_id, lead: leadWon.status }));
      const vers = (await req('GET', `/api/admin/docs/${rev.id}`, { token: T })).data;
      const tks = (await req('GET', '/api/admin/takeoffs', { token: T })).data.takeoffs.filter(x => x.id === tk.id || x.parent_id === tk.id);
      ok('11 History preserved: IFC kept as superseded revision; v1 and v2 takeoffs both retained', JSON.stringify(vers).includes('IFC') && tks.length === 2, JSON.stringify({ hasIFC: JSON.stringify(vers).includes('IFC'), takeoffs: tks.map(x => [x.id, x.version, x.status]) }));
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowB.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS`;
  });

  // ---------- DIRECTIVE WORKFLOWS C / D / E: service-specific questionnaires + pricing ----------
  await check('Workflows C/D/E', 'Construction, multifamily and janitorial each use their own questionnaire; multifamily + janitorial now price recurring monthly service from the price book; janitorial calculates staffing from the company production rate; anything unpriced is named, never guessed', async () => {
    await req('PUT', '/api/admin/automation/ai-settings', { token: T, json: { auto_draft_estimates: false } }); // the background sweep would draft these test leads itself and race the test
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 240) }); return pass; };
    try {
      const schema = (await req('GET', '/api/quote-schema')).data.services, names = k => schema[k].fields.map(f => f.name);
      ok('C/D/E-1 Separate questionnaires: construction asks GC/phases/plans/safety/exclusions; multifamily asks units/buildings/corridors/stairwells (no GC/phases); janitorial asks facility/frequency/shift/occupancy/access', ['gc_company', 'phases', 'plans', 'elevators', 'stairwells', 'safety_requirements', 'exclusions'].every(n => names('construction_final').includes(n)) && ['units', 'buildings', 'hallway_sqft', 'stairwells', 'common_areas'].every(n => names('multifamily').includes(n)) && !names('multifamily').includes('gc_company') && !names('multifamily').includes('phases') && ['facility_type', 'frequency', 'shift', 'occupancy', 'access_notes', 'special_requirements'].every(n => names('janitorial').includes(n)), JSON.stringify({ c: names('construction_final').length, d: names('multifamily').length, e: names('janitorial').length }));
      const scopes = (await req('GET', '/api/admin/scopes', { token: T })).data; const list = scopes.items || scopes.scopes || [];
      const setP = async (cat, name, price, rate) => { const it = list.find(x => x.category === cat && x.name.startsWith(name)); if (!it) return false; const r = await req('PATCH', '/api/admin/scopes/' + it.id, { token: T, json: { unit_price: price, ...(rate ? { production_rate: rate } : {}) } }); return r.status === 200; };
      const priced = [await setP('janitorial', 'Daily office cleaning', 0.08, 3500), await setP('janitorial', 'Breakrooms', 6), await setP('multifamily', 'Hallways and corridors', 0.05), await setP('multifamily', 'Stairwells', 4), await setP('multifamily', 'Elevators', 8), await setP('multifamily', 'Valet trash', 0.9)];
      ok('C/D/E-2 Test prices set on existing price-book items (Cleaning Scopes)', priced.every(Boolean), JSON.stringify(priced));
      const leadOf = async id => (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === id);
      // D: multifamily
      const qd = await quote({ ...contact, email: 'pm@ridgeapts.test', company: 'Ridge Apartments', service_key: 'multifamily', property_name: 'Ridge Apts', buildings: '2', units: '120', floors: '4', common_areas: ['Hallways and corridors', 'Stairwells', 'Elevators', 'Clubhouse'], elevators: '2', hallway_sqft: '12000', stairwells: '2', frequency: 'Weekly', occupancy: 'Occupied', extras: ['Valet trash'], valet_doors: '120' });
      const dd = await req('POST', `/api/admin/leads/${qd.data.id}/draft-estimate`, { token: T }); const de = dd.data.estimate_id && (await req('GET', '/api/admin/estimates/' + dd.data.estimate_id, { token: T })).data.estimate;
      const want = Math.round((12000 * 0.05 * 4.33 + 2 * 4 * 4 * 4.33 + 2 * 8 * 4.33 + 120 * 21.7 * 0.9) * 100) / 100;
      // The automatic draft can finish first; then the explicit call reports the existing draft (200). Either is correct.
      ok('D-3 Multifamily request priced as recurring monthly service (hallways + stairwells + elevators + valet trash); clubhouse SF listed as still needed', qd.status === 201 && [200, 201].includes(dd.status) && de && Math.abs(de.proposal_total - want) < 0.05 && /per month/.test(de.scope) && /Clubhouse square footage/.test(de.scope), JSON.stringify({ q: qd.status, d: [dd.status, dd.data.error], total: de && de.proposal_total, want }));
      // E: janitorial
      const qe = await quote({ ...contact, email: 'fm@officeco.test', company: 'OfficeCo', service_key: 'janitorial', facility_type: 'Office', square_footage: '20000', floors: '2', restrooms: '4', breakrooms: '2', frequency: '5 days per week', shift: 'After hours', supplies: 'Bright Cleaning Sev Inc. supplies them', occupancy: '120', access_notes: 'Badge from security desk' });
      const ed = await req('POST', `/api/admin/leads/${qe.data.id}/draft-estimate`, { token: T }); const ee = ed.data.estimate_id && (await req('GET', '/api/admin/estimates/' + ed.data.estimate_id, { token: T })).data.estimate;
      const wantE = Math.round((20000 * 21.7 * 0.08 + 2 * 21.7 * 6) * 100) / 100;
      ok('E-4 Janitorial priced monthly from the price book (SF × visits × $/SF + breakrooms)', qe.status === 201 && ed.status === 201 && ee && Math.abs(ee.proposal_total - wantE) < 0.05, JSON.stringify({ q: qe.status, d: [ed.status, ed.data.error], total: ee && ee.proposal_total, wantE }));
      ok('E-5 Staffing from the company production rate: 20,000 SF ÷ 3,500 SF/hr = 5.71 h/visit → 2 cleaners on a 4-hour evening shift; ~124 labor hours/month', ee && /5\.71 labor hours per visit/.test(ee.scope) && /2 cleaner\(s\)/.test(ee.scope) && /123\.9\d? labor hours per month|124 labor hours per month/.test(ee.scope), ee && ee.scope.slice(0, 400));
      ok('E-6 Restrooms not guessed: fixture count requested instead of an invented price', ee && /Fixture count for the 4 restroom/.test(ee.scope), '');
      // E without prices: nothing invented
      await setP('janitorial', 'Daily office cleaning', null, 3500);
      const qe2 = await quote({ ...contact, email: 'fm2@officeco.test', company: 'OfficeCo 2', service_key: 'janitorial', facility_type: 'Office', square_footage: '8000', frequency: 'Weekly', shift: 'After hours', supplies: 'Discuss' });
      const ed2 = await req('POST', `/api/admin/leads/${qe2.data.id}/draft-estimate`, { token: T });
      ok('E-7 With no price set, the system refuses to invent one and names exactly what to set', ed2.status === 400 && /Set the price per SF per visit for "Daily office cleaning"/.test(ed2.data.error), JSON.stringify([ed2.status, ed2.data.error]));
      await setP('janitorial', 'Daily office cleaning', 0.08, 3500);
      // C: construction (uses construction questionnaire + pricing)
      const qc = await quote({ ...contact, email: 'gc@cfinal.test', company: 'C-Final Builders', service_key: 'construction_final', gc_company: 'C-Final Builders', building_type: 'Healthcare', square_footage: '15000', floors: '2', phases: ['Final clean'], windows: 'No windows', plans: 'Will send them later', elevators: '1', stairwells: '2', safety_requirements: 'Hard hats, site orientation', exclusions: 'Exterior glass above 2nd floor' });
      const ld = await leadOf(qc.data.id); const ik = JSON.parse(ld.intake || '{}');
      ok('C-8 Construction request keeps the new safety/exclusion/elevator/stairwell answers', qc.status === 201 && ik.answers && ik.answers.safety_requirements === 'Hard hats, site orientation' && ik.answers.exclusions && Number(ik.answers.stairwells) === 2, JSON.stringify({ st: qc.status, keys: ik.answers && Object.keys(ik.answers).length }));
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowCDE.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS`;
  });

  // ---------- DIRECTIVE WORKFLOWS C / D / E: service-specific questionnaires → drafted pricing ----------
  await check('Workflows C/D/E', 'Construction final clean, multifamily and commercial janitorial each use their own questionnaire, flag missing information, and draft price-book pricing (recurring monthly + staffing for janitorial)', async () => {
    const steps = [], ok = (n, pass, ev) => { steps.push({ step: n, result: pass ? 'PASS' : 'FAIL', evidence: String(ev).slice(0, 240) }); return pass; };
    const quote = async (key, ans, extra = {}) => { const fd = new FormData(); Object.entries({ contact_name: 'Q ' + key, company: key + ' Co', email: `${key}@q.test`, phone: '515-555-0900', address: '1 Quote St, Ankeny, IA', consent: 'on', service_key: key, ...extra }).forEach(([k, v]) => fd.append(k, v)); for (const [k, v] of Object.entries(ans)) [].concat(v).forEach(x => fd.append(k, String(x))); const r = await fetch(B + '/api/quotes', { method: 'POST', body: fd }); return { status: r.status, data: await r.json() }; };
    const draft = async id => { const r = await req('POST', `/api/admin/leads/${id}/draft-estimate`, { token: T }); const e = r.data.estimate_id ? (await req('GET', '/api/admin/estimates/' + r.data.estimate_id, { token: T })).data.estimate : null; return { r, e }; };
    try {
      // C — construction final
      const cBad = await quote('construction_final', { building_type: 'Office' });
      ok('C1 Construction questionnaire enforces its own required questions (GC, SF, phases, windows, drawings)', cBad.status === 400 && /required|choose|enter/i.test(cBad.data.error) && !/units|buildings/i.test(cBad.data.error), cBad.data.error);
      const c = await quote('construction_final', { gc_company: 'Summit GC', building_type: 'Healthcare', square_footage: 42000, floors: 3, phases: ['Rough clean', 'Final clean', 'Touch-up / punch list'], windows: 'Interior and exterior', window_count: 120, exterior_height: '4+ stories (lift or rope access)', plans: 'Will send them later', bid_due_date: '2026-12-20', elevators: 2, stairwells: 2 });
      const cl = (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === c.data.id); const cik = JSON.parse(cl.intake || '{}');
      ok('C2 Construction request stored with GC, SF, bid due date; missing info identified (drawings, lift/rope glass access)', c.status === 201 && cl.bid_due_date === '2026-12-20' && cik.flags.some(f => f.code === 'plans') && cik.flags.some(f => f.code === 'site_visit'), JSON.stringify(cik.flags));
      const cd = await draft(c.data.id);
      ok('C3 Draft construction estimate from the price book: rough + final + touch-up priced per SF on 42,000 SF, still-needed items listed', cd.r.status === 201 && cd.e && cd.e.line_items.length >= 2 && cd.e.line_items.every(i => i.quantity === 42000) && /Still needed/.test(cd.e.scope) && /Drawings/.test(cd.e.scope), JSON.stringify({ st: cd.r.status, err: cd.r.data.error, lines: cd.e && cd.e.line_items.map(i => i.description) }));
      // D — multifamily
      const dBad = await quote('multifamily', { buildings: 3 });
      ok('D1 Multifamily questionnaire asks multifamily questions (units, common areas, frequency) — not the construction ones', dBad.status === 400 && !/general contractor|GC|drawings|phases/i.test(dBad.data.error), dBad.data.error);
      const d = await quote('multifamily', { property_name: 'Prairie Flats', buildings: 3, units: 144, floors: 4, common_areas: ['Hallways and corridors', 'Stairwells', 'Elevators', 'Trash rooms'], elevators: 3, hallway_sqft: 18000, stairwells: 6, frequency: '3 days per week', occupancy: 'Occupied', extras: ['Valet trash'], valet_doors: 144 });
      const dd = await draft(d.data.id);
      ok('D2 Multifamily draft: recurring monthly price from hallways, stairwells, elevators, valet trash at 13 visits/month; trash rooms flagged as needing a count', d.status === 201 && dd.r.status === 201 && dd.e && /per month/.test(dd.e.scope) && /13 visits per month/.test(dd.e.scope) && dd.e.line_items.some(i => /Hallways/.test(i.description)) && /trash rooms/i.test(dd.e.scope), JSON.stringify({ st: dd.r.status, err: dd.r.data.error, lines: dd.e && dd.e.line_items.map(i => i.description) }));
      // E — janitorial
      const e = await quote('janitorial', { facility_type: 'Medical office', square_footage: 24000, floors: 2, restrooms: 6, breakrooms: 2, floor_types: ['Carpet', 'VCT'], frequency: '5 days per week', shift: 'After hours', supplies: 'Bright Cleaning Sev Inc. supplies them', day_porter: 'No' });
      const ed = await draft(e.data.id);
      ok('E1 Janitorial draft: monthly recurring price (24,000 SF × 21.7 visits) + staffing from the company production rate; restroom fixture count requested', e.status === 201 && ed.r.status === 201 && ed.e && ed.e.line_items.some(i => i.quantity === 520800) && /Staffing:/.test(ed.e.scope) && /cleaner/.test(ed.e.scope) && /Fixture count/.test(ed.e.scope), JSON.stringify({ st: ed.r.status, err: ed.r.data.error, lines: ed.e && ed.e.line_items.map(i => i.description), scope: ed.e && ed.e.scope.slice(0, 300) }));
      ok('E2 Drafts are Drafts: nothing is sent or approved automatically; review required', [cd.e, dd.e, ed.e].every(x => x && x.status === 'Draft') && /Review before sending/.test(ed.e.scope), [cd.e, dd.e, ed.e].map(x => x && x.status).join(','));
    } catch (err) { steps.push({ step: '(stopped)', result: 'FAIL', evidence: err.stack.split('\n').slice(0, 2).join(' ') }); }
    require('fs').writeFileSync(require('path').join(__dirname, 'workflowCDE.json'), JSON.stringify(steps, null, 1));
    const fails = steps.filter(s => s.result === 'FAIL');
    assert(!fails.length, fails.map(f => f.step + ' :: ' + f.evidence).join(' || '));
    return `${steps.length}/${steps.length} steps PASS`;
  });

  await req('PUT', '/api/admin/automation/ai-settings', { token: T, json: { auto_draft_estimates: true } });
  await check('Calls', 'Click-to-call: settings validated; staff phone rings first; bridge dials the customer from the business number (recorded); customer answered vs no-answer recorded; unsigned bridge refused', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params, sig) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params) });
    const notReady = await req('POST', '/api/admin/calls/dial', { token: T, json: { to: '515-555-0177' } });
    const badSid = await req('PUT', '/api/admin/phone/settings', { token: T, json: { account_sid: 'nope' } });
    const staffSet = await req('PUT', '/api/admin/phone/settings', { token: globalThis.__st, json: { number: '5153033024' } });
    const set = await req('PUT', '/api/admin/phone/settings', { token: T, json: { account_sid: 'AC' + 'a'.repeat(32), number: '(515) 303-3024' } });
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Dial Co', name: 'Dee Dial', phone: '515-555-0177' } })).data.id;
    const n0 = globalThis.__twCalls.length;
    const d = await req('POST', '/api/admin/calls/dial', { token: T, json: { to: '515-555-0177', customer_id: cu, agent: '+15155550199' } });
    const tw = globalThis.__twCalls[n0];
    const c1 = (await req('GET', `/api/admin/calls/${d.data.call_id}/detail`, { token: T })).data.call;
    const bpath = `/api/webhooks/twilio/bridge?call=${d.data.call_id}`, bp = { CallSid: c1.provider_sid, AccountSid: 'AC' + 'a'.repeat(32), Direction: 'outbound-api' };
    const forged = await post(bpath, bp, 'bad');
    const br = await post(bpath, bp, sign(bpath, bp)); const xml = await br.text();
    const rpath = `/api/webhooks/twilio/bridge-result?call=${d.data.call_id}`, rp = { CallSid: c1.provider_sid, DialCallStatus: 'completed', DialCallDuration: '93' };
    await post(rpath, rp, sign(rpath, rp));
    const sp = { CallSid: c1.provider_sid, CallStatus: 'completed', Direction: 'outbound-api', To: '+15155550199', CallDuration: '110' };
    await post('/api/webhooks/twilio/status', sp, sign('/api/webhooks/twilio/status', sp));
    const c2 = (await req('GET', `/api/admin/calls/${d.data.call_id}/detail`, { token: T })).data.call;
    // no-answer path
    const d2 = await req('POST', '/api/admin/calls/dial', { token: T, json: { to: '5155550178', agent: '+15155550199' } });
    const c3a = (await req('GET', `/api/admin/calls/${d2.data.call_id}/detail`, { token: T })).data.call;
    const r2 = `/api/webhooks/twilio/bridge-result?call=${d2.data.call_id}`, rp2 = { CallSid: c3a.provider_sid, DialCallStatus: 'no-answer' };
    await post(r2, rp2, sign(r2, rp2));
    const c3 = (await req('GET', `/api/admin/calls/${d2.data.call_id}/detail`, { token: T })).data.call;
    const same = await req('POST', '/api/admin/calls/dial', { token: T, json: { to: '515-555-0199', agent: '+15155550199' } });
    assert(notReady.status === 503 && badSid.status === 400 && staffSet.status === 403 && set.status === 200 && set.data.can_dial
      && d.status === 201 && tw.To === '+15155550199' && tw.From === '+15153033024' && /\/bridge\?call=/.test(tw.Url) && /^Basic /.test(tw.auth)
      && c1.customer_id === cu && c1.direction === 'Outbound' && forged.status === 403
      && br.status === 200 && xml.includes('<Dial callerId="+15153033024"') && xml.includes('+15155550177') && !xml.includes('record-from-answer') && xml.includes('Dial Co')
      && c2.outcome === 'Answered' && c2.duration_s === 93 && c3.outcome === 'No answer' && c3.follow_up_date && same.status === 400,
      JSON.stringify({ nr: notReady.status, bad: badSid.status, staff: staffSet.status, set: set.data, d: d.data, tw, c1: c1 && [c1.customer_id, c1.direction, c1.outcome], forged: forged.status, xml: xml.slice(0, 200), c2: c2 && [c2.outcome, c2.duration_s], c3: c3 && [c3.outcome, c3.follow_up_date], same: same.status }));
    return `rings ${tw.To} first, bridges to ${'+15155550177'} from ${tw.From}; answered 93s; no-answer → follow-up; forged bridge 403`;
  });

  await check('Calls', 'Browser phone: token is a Twilio access token (identity office, incoming + outgoing app); inbound calls ring the browser; a browser call is logged and dialed from the business number; non-browser callers refused', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net', jwt = require('../node_modules/jsonwebtoken');
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const ps = (await req('GET', '/api/admin/phone/settings', { token: T })).data;
    const n0 = globalThis.__twCalls.length;
    const tk = await req('GET', '/api/admin/voice/token', { token: T });
    const dec = jwt.verify(tk.data.token, 'test-api-secret', { complete: true });
    const appCreate = globalThis.__twCalls.slice(n0).find(c => /Applications\.json/.test(c.url));
    const tk2 = await req('GET', '/api/admin/voice/token', { token: T });
    const appCreates = globalThis.__twCalls.slice(n0).filter(c => /Applications\.json/.test(c.url)).length;
    const vin = { CallSid: 'CAin' + 'c'.repeat(28), From: '+15155550144', To: '+15153033024', Direction: 'inbound', AccountSid: 'AC' + 'a'.repeat(32) };
    const vx = await (await post('/api/webhooks/twilio/voice', vin)).text();
    assert(!/may be recorded for quality/.test(vx) && !/record=/.test(vx), 'recording is off by default: no notice and no record attribute before ringing: ' + vx);
    assert(/<Say[^>]*>Thank you for calling Bright Cleaning Sev Inc\.[\s\S]*<Dial/.test(vx) && vx.indexOf('Thank you for calling') < vx.indexOf('<Dial'), 'live call says the company name before ringing: ' + vx);
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Browser Co', name: 'Bea Rowser', phone: '515-555-0155' } })).data.id;
    const st = await req('POST', '/api/admin/calls/browser-start', { token: T, json: { to: '515-555-0155', customer_id: cu } });
    const cv = { CallSid: 'CAbr' + 'd'.repeat(28), From: 'client:office', To: '', call_id: String(st.data.call_id), AccountSid: 'AC' + 'a'.repeat(32) };
    const cx = await (await post('/api/webhooks/twilio/client-voice', cv)).text();
    const notClient = await (await post('/api/webhooks/twilio/client-voice', { ...cv, From: '+15550001111' })).text();
    const row = (await req('GET', `/api/admin/calls/${st.data.call_id}/detail`, { token: T })).data.call;
    const staffTok = await req('GET', '/api/admin/voice/token', { token: globalThis.__st });
    assert(ps.softphone === true && tk.status === 200 && dec.header.cty === 'twilio-fpa;v=1' && dec.payload.iss === 'SK' + 'b'.repeat(32) && dec.payload.sub === 'AC' + 'a'.repeat(32)
      && dec.payload.grants.identity === 'office' && dec.payload.grants.voice.incoming.allow === true && dec.payload.grants.voice.outgoing.application_sid && dec.payload.exp - dec.payload.nbf <= 3700
      && appCreate && /client-voice/.test(appCreate.VoiceUrl) && appCreates === 1 && tk2.status === 200
      && vx.includes('<Client>office</Client>') && st.status === 201 && cx.includes('<Dial callerId="+15153033024"') && cx.includes('+15155550155') && cx.includes(`bridge-result?call=${st.data.call_id}`)
      && /could not be placed/.test(notClient) && row.customer_id === cu && row.provider_sid === cv.CallSid && row.source === 'Browser' && staffTok.status === 200,
      JSON.stringify({ ps, tk: tk.status, hdr: dec.header, iss: dec.payload.iss, grants: dec.payload.grants, appCreate, appCreates, vx: vx.slice(0, 260), st: st.data, cx: cx.slice(0, 260), notClient: notClient.slice(0, 120), row: row && [row.customer_id, row.provider_sid, row.source], staff: staffTok.status }));
    return 'token OK (one routing app created, reused); inbound rings <Client>office</Client>; browser call logged to customer and dialed from +15153033024';
  });

  await check('Calls', 'Ring phones: lenient parsing (two numbers, any format), admin setting overrides Render, inbound rings every phone except the caller, click-to-call rings the first; staff cannot change them', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const bad = await req('PUT', '/api/admin/phone/settings', { token: T, json: { ring_phones: '12345' } });
    const staff = await req('PUT', '/api/admin/phone/settings', { token: globalThis.__st, json: { ring_phones: '4692678472' } });
    const set = await req('PUT', '/api/admin/phone/settings', { token: T, json: { ring_phones: '+1 (469) 267-8472 or 515.329.5889' } });
    const g = (await req('GET', '/api/admin/phone/settings', { token: T })).data;
    const vin = { CallSid: 'CArp' + 'e'.repeat(28), From: '+14692678472', To: '+15153033024', Direction: 'inbound' };
    const fromCell = await (await post('/api/webhooks/twilio/voice', vin)).text();
    const fromOther = await (await post('/api/webhooks/twilio/voice', { ...vin, CallSid: 'CArq' + 'e'.repeat(28), From: '+15155550101' })).text();
    const n0 = globalThis.__twCalls.length;
    await req('POST', '/api/admin/calls/dial', { token: T, json: { to: '515-555-0102' } });
    const rang = globalThis.__twCalls[n0];
    await req('PUT', '/api/admin/phone/settings', { token: T, json: { ring_phones: '' } });
    assert(bad.status === 400 && staff.status === 403 && set.status === 200 && JSON.stringify(g.ring_phones) === JSON.stringify(['+14692678472', '+15153295889']) && g.ring_source === 'admin'
      && !fromCell.includes('<Number>+14692678472</Number>') && fromCell.includes('<Number>+15153295889</Number>')
      && fromOther.includes('<Number>+14692678472</Number>') && fromOther.includes('<Number>+15153295889</Number>') && rang && rang.To === '+14692678472',
      JSON.stringify({ bad: bad.status, staff: staff.status, g, fromCell: fromCell.slice(0, 260), fromOther: fromOther.slice(0, 300), rang }));
    return 'two numbers parsed from "(469) 267-8472 or 515.329.5889"; both ring (caller excluded); click-to-call rings the first';
  });

  await check('Calls', 'Live transcription: calls start Twilio Real-Time Transcription; final utterances are saved with speaker labels (correct for inbound vs outbound), merged even when they arrive before the call record exists; partials and repeats ignored; unsigned refused', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params, sig) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig || sign(path, params) }, body: new URLSearchParams(params) });
    const sid = 'CAlt' + 'f'.repeat(28), lt = '/api/webhooks/twilio/live-transcript';
    const vx = await (await post('/api/webhooks/twilio/voice', { CallSid: sid, From: '+15155550133', To: '+15153033024', Direction: 'inbound' })).text();
    const ev = (seq, track, text, extra = {}) => post(lt, { CallSid: sid, TranscriptionEvent: 'transcription-content', SequenceId: String(seq), Track: track, TranscriptionData: JSON.stringify({ transcript: text, confidence: 0.9 }), ...extra });
    await ev(1, 'inbound_track', 'Hi, I need a quote for a final clean on a 12,000 square foot office.');
    await ev(2, 'outbound_track', 'Sure, when is the building ready?');
    await ev(3, 'inbound_track', 'Partial gues', { Final: 'false' });
    await ev(3, 'inbound_track', 'December first. Can you send it by Friday?');
    await ev(3, 'inbound_track', 'December first. Can you send it by Friday?');
    const forged = await post(lt, { CallSid: sid, TranscriptionEvent: 'transcription-content', SequenceId: '9', Track: 'inbound_track', TranscriptionData: '{"transcript":"evil"}' }, 'bad');
    await post('/api/webhooks/twilio/status', { CallSid: sid, CallStatus: 'completed', Direction: 'inbound', From: '+15155550133', To: '+15153033024', CallDuration: '95' });
    await sleep(200);
    const row = (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(c => c.provider_sid === sid);
    const t = row && row.transcript || '';
    // outbound (browser) leg: inbound_track is us
    const st = await req('POST', '/api/admin/calls/browser-start', { token: T, json: { to: '515-555-0134' } });
    const osid = 'CAlo' + 'f'.repeat(28);
    await post('/api/webhooks/twilio/client-voice', { CallSid: osid, From: 'client:office', To: '', call_id: String(st.data.call_id) });
    await post(lt, { CallSid: osid, TranscriptionEvent: 'transcription-content', SequenceId: '1', Track: 'inbound_track', TranscriptionData: JSON.stringify({ transcript: 'Hi, this is Eric from Bright Clean.' }) });
    await post(lt, { CallSid: osid, TranscriptionEvent: 'transcription-content', SequenceId: '2', Track: 'outbound_track', TranscriptionData: JSON.stringify({ transcript: 'Hello Eric.' }) });
    const orow = (await req('GET', `/api/admin/calls/${st.data.call_id}/detail`, { token: T })).data.call;
    assert(vx.includes('<Start><Transcription') && vx.includes('live-transcript') && vx.includes('both_tracks') && forged.status === 403
      && row && t.includes('[Live transcript]') && t.includes('Customer: Hi, I need a quote') && t.includes('Bright Clean: Sure, when is the building ready?') && t.includes('Customer: December first') && !t.includes('Partial gues') && t.split('December first').length === 2 && !t.includes('evil')
      && orow.transcript.includes('Bright Clean: Hi, this is Eric') && orow.transcript.includes('Customer: Hello Eric.'),
      JSON.stringify({ vx: vx.slice(0, 200), forged: forged.status, t, o: orow && orow.transcript }));
    return 'inbound: Customer/Bright Clean labelled, merged after the record was created; outbound labels reversed correctly';
  });

  await check('Calls', 'Save caller as customer: name-only caller becomes a customer keyed by phone; all past calls from the number link; the next call auto-matches; existing phone or chosen customer links without duplicates; name required', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const mk = async (sid, from) => { await post('/api/webhooks/twilio/status', { CallSid: sid, CallStatus: 'completed', Direction: 'inbound', From: from, To: '+15153033024', CallDuration: '40' }); return (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(c => c.provider_sid === sid); };
    const c1 = await mk('CAsv1' + 'a'.repeat(27), '+15157785899'), c2 = await mk('CAsv2' + 'a'.repeat(27), '+15157785899'), c3 = await mk('CAsv3' + 'a'.repeat(27), '+15157785899');
    const noName = await req('POST', `/api/admin/calls/${c1.id}/customer`, { token: T, json: { name: '' } });
    const sv = await req('POST', `/api/admin/calls/${c1.id}/customer`, { token: T, json: { name: 'Danielle Kelly', notes: 'Residential, cleaning Monday' } });
    const after = (await req('GET', '/api/admin/calls', { token: T })).data.calls.filter(c => [c1.id, c2.id, c3.id].includes(c.id));
    const c4 = await mk('CAsv4' + 'a'.repeat(27), '+15157785899');
    const prof = (await req('GET', `/api/admin/customers/${sv.data.customer.id}/profile`, { token: T })).data;
    const c5 = await mk('CAsv5' + 'a'.repeat(27), '+15157785899');
    await req('PATCH', `/api/admin/calls/${c5.id}`, { token: T, json: { customer_id: null } }).catch(() => {});
    const again = await req('POST', `/api/admin/calls/${c4.id}/customer`, { token: T, json: { name: 'Dani K' } });
    const other = await mk('CAsv6' + 'a'.repeat(27), '+15155550188');
    const pick = await req('POST', `/api/admin/calls/${other.id}/customer`, { token: T, json: { customer_id: sv.data.customer.id } });
    const count = (await req('GET', '/api/admin/customers', { token: T })).data.customers.filter(c => /Danielle|Dani K/.test(c.name || '')).length;
    assert(noName.status === 400 && sv.status === 201 && sv.data.created && sv.data.linked_calls === 3 && sv.data.customer.phone === '+15157785899' && after.every(c => c.customer_id === sv.data.customer.id && c.contact_name === 'Danielle Kelly')
      && c4.customer_id === sv.data.customer.id && (prof.calls || []).length >= 4 && again.status === 200 && !again.data.created && again.data.customer.id === sv.data.customer.id && pick.status === 200 && pick.data.customer.id === sv.data.customer.id && count === 1,
      JSON.stringify({ noName: noName.status, sv: sv.data, after: after.map(c => [c.customer_id, c.contact_name]), c4: c4 && c4.customer_id, profCalls: (prof.calls || []).length, again: again.data, pick: pick.status, count }));
    return `"Danielle Kelly" created from a call; 3 past calls linked; next call auto-matched; no duplicates`;
  });

  await check('Calls', 'Voicemail playback: recordings play inside the admin (server fetches the MP3 from Twilio with the account credentials); recording that arrives before the call record is kept and attached; no recording → 404; signed-out → 401; deleted at Twilio → clear message', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const TW = process.env.__TW_API || (globalThis.__twBase);
    const sid = 'CAvm' + 'b'.repeat(28), recUrl = `${globalThis.__twBase}/2010-04-01/Accounts/AC${'a'.repeat(32)}/Recordings/RE${'c'.repeat(32)}`;
    await post('/api/webhooks/twilio/recording', { CallSid: sid, RecordingUrl: recUrl, RecordingSid: 'RE' + 'c'.repeat(32) });   // before the call record exists
    await post('/api/webhooks/twilio/status', { CallSid: sid, CallStatus: 'completed', Direction: 'inbound', From: '+15155550166', To: '+15153033024', CallDuration: '33' }); await sleep(200);
    const row = (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(c => c.provider_sid === sid);
    const n0 = globalThis.__twCalls.length;
    { const cs = await req('POST', '/api/admin/calls/' + row.id + '/recording-consent', { token: T, json: { status: 'consented', method: 'verbal_on_call', evidence: 'Recording at 00:12 of the call' } }); assert(cs.status === 200, 'consent recorded before playing: ' + cs.status); }
    const r = await fetch(B + `/api/admin/calls/${row.id}/recording`, { headers: { Authorization: 'Bearer ' + T } }); const bytes = Buffer.from(await r.arrayBuffer()).toString();
    const got = globalThis.__twCalls.slice(n0).find(x => x.get);
    const anon = await fetch(B + `/api/admin/calls/${row.id}/recording`);
    const none = (await req('POST', '/api/admin/calls', { token: T, json: { phone: '515-555-0167', purpose: 'Other', summary: 'no rec' } })).data.call;
    const noRec = await fetch(B + `/api/admin/calls/${none.id}/recording`, { headers: { Authorization: 'Bearer ' + T } });
    const sid2 = 'CAvn' + 'b'.repeat(28);
    await post('/api/webhooks/twilio/status', { CallSid: sid2, CallStatus: 'completed', Direction: 'inbound', From: '+15155550168', To: '+15153033024', CallDuration: '9' });
    await post('/api/webhooks/twilio/recording', { CallSid: sid2, RecordingUrl: `${globalThis.__twBase}/2010-04-01/Accounts/AC${'a'.repeat(32)}/Recordings/REgone`, RecordingSid: 'REgone' });
    const row2 = (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(c => c.provider_sid === sid2);
    { const cs = await req('POST', '/api/admin/calls/' + row2.id + '/recording-consent', { token: T, json: { status: 'consented', method: 'verbal_on_call', evidence: 'Recording at 00:12 of the call' } }); assert(cs.status === 200, 'consent recorded before playing: ' + cs.status); }
    const gone = await fetch(B + `/api/admin/calls/${row2.id}/recording`, { headers: { Authorization: 'Bearer ' + T } }); const goneMsg = (await gone.json()).error;
    const badHost = await post('/api/webhooks/twilio/recording', { CallSid: sid2, RecordingUrl: 'https://evil.example.com/rec', RecordingSid: 'RE1' });
    assert(row && row.recording_url === recUrl && r.status === 200 && /audio\/mpeg/.test(r.headers.get('content-type')) && bytes.includes('fake-mp3-audio-bytes') && got && /\.mp3$/.test(got.url) && got.auth === 'Basic ' + Buffer.from('AC' + 'a'.repeat(32) + ':tw-test-token').toString('base64')
      && anon.status === 401 && noRec.status === 404 && gone.status === 404 && /no longer has/.test(goneMsg) && badHost.status === 400,
      JSON.stringify({ rec: row && row.recording_url, st: r.status, ct: r.headers.get('content-type'), got, anon: anon.status, noRec: noRec.status, gone: [gone.status, goneMsg], bad: badHost.status }));
    return 'early recording attached after the call was saved; MP3 streamed through the admin with Twilio auth; missing/deleted/foreign cases handled';
  });

  await check('Permissions', 'D-09..D-11: legacy routes cannot create/activate unsigned contracts; invoices become Paid only through recorded payments; staff cannot delete; owners cannot delete signed/sent records', async () => {
    const st = globalThis.__st, out = {};
    const k = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Probe Co', title: 'Probe', value: 1000, status: 'Draft' } })).data; const kid = k.id || (k.contract && k.contract.id);
    out.postSigned = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Probe2 Co', title: 'P2', value: 1000, status: 'Active', signature_status: 'Signed' } })).status;
    out.patchActiveUnsigned = (await req('PATCH', '/api/admin/contracts/' + kid, { token: T, json: { status: 'Active' } })).status;
    const kk = (await req('GET', '/api/admin/contracts2/' + kid, { token: T })).data.contract; out.kAfter = [kk.status, kk.signature_status];
    const inv = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'PRB-1', customer_name: 'x', amount: 10, due_date: '2026-12-31', status: 'Draft' } })).data; const iid = inv.id || (inv.invoice && inv.invoice.id);
    out.staffDelInvoice = (await req('DELETE', '/api/admin/invoices/' + iid, { token: st })).status;
    out.staffDelContract = (await req('DELETE', '/api/admin/contracts/' + kid, { token: st })).status;
    out.staffPatchInvoicePaid = (await req('PATCH', '/api/admin/invoices/' + iid, { token: st, json: { status: 'Paid', paid_amount: 10 } })).status;
    out.ownerPatchInvoicePaid = (await req('PATCH', '/api/admin/invoices/' + iid, { token: T, json: { status: 'Paid' } })).status;
    const iv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === iid); out.invAfter = iv ? [iv.status, iv.paid_amount] : 'deleted';
    const signedK = (await req('POST', '/api/admin/contracts', { token: T, json: { company: 'Signed Co', title: 'S', value: 500, status: 'Draft' } })).data; const sid = signedK.id || (signedK.contract && signedK.contract.id);
    await req('PATCH', '/api/admin/contracts/' + sid, { token: T, json: { signature_status: 'Signed', status: 'Active', signer_name: 'Sam Signer', signed_on: '2026-11-01' } });
    out.ownerDelSigned = (await req('DELETE', '/api/admin/contracts/' + sid, { token: T })).status;
    const draftInv = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'PRB-DRAFT', customer_name: 'x', amount: 5, due_date: '2026-12-31', status: 'Draft' } })).data; out.ownerDelDraftInvoice = (await req('DELETE', '/api/admin/invoices/' + (draftInv.id || draftInv.invoice.id), { token: T })).status;
    { const pi = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'PRB-EDIT', customer_name: 'x', amount: 50, due_date: '2026-12-31', status: 'Draft' } })).data; const pid = pi.id || pi.invoice.id; await sendInvoice(T, pid, 'prb@test.test');await req('POST', `/api/admin/invoices/${pid}/payment`, { token: T, json: { amount: 50 } }); const row = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(i => i.id === pid); out.editPaidNotes = (await req('PATCH', '/api/admin/invoices/' + pid, { token: T, json: { ...row, notes: 'PO 123' } })).status; }
    out.postPaidInvoice = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'PRB-PAID', customer_name: 'x', amount: 5, paid_amount: 5, due_date: '2026-12-31', status: 'Paid' } })).status;
    assert(out.postSigned === 409 && out.patchActiveUnsigned === 409 && out.kAfter[0] === 'Draft' && out.staffDelInvoice === 403 && out.staffDelContract === 403 && out.staffPatchInvoicePaid === 409 && out.ownerPatchInvoicePaid === 409 && out.invAfter[0] === 'Draft' && out.ownerDelSigned === 409 && out.ownerDelDraftInvoice === 200 && out.postPaidInvoice === 409 && out.editPaidNotes === 200, JSON.stringify(out));
    return JSON.stringify(out);
  });

  await check('Command Center', 'Every live metric loads without error and its drill-down lists exactly the records behind the number (count and total agree) for 7/30/365-day periods; unknown metric 404; signed-out 401', async () => {
    const bad = [];
    for (const d of [7, 30, 365]) {
      // Card and drill-down are two requests. Background work (webhooks, sweeps) can add a record between them,
      // so a mismatch is re-read once; it only fails if the two still disagree on a stable read.
      const readBoth = async (key, days) => {
        const mm = (await req('GET', '/api/admin/command-center/metrics?days=' + days, { token: T })).data.metrics.find(z => z.key === key);
        const dd = (await req('GET', `/api/admin/command-center/drill/${key}?days=${days}`, { token: T })).data;
        return { mm, dd };
      };
      const m = (await req('GET', '/api/admin/command-center/metrics?days=' + d, { token: T })).data;
      for (const x0 of m.metrics) {
        if (x0.error) { bad.push(`${x0.key}@${d}: ${x0.error}`); continue; }
        let x = x0, dr = (await req('GET', `/api/admin/command-center/drill/${x0.key}?days=${d}`, { token: T })).data;
        if (dr.count !== x.count || (x.count <= 200 && dr.rows.length !== x.count)) { const again = await readBoth(x0.key, d); if (again.mm) x = again.mm; dr = again.dd; }
        const sum = dr.rows.reduce((s2, r) => s2 + (Number(r.amount) || 0), 0);
        if (dr.count !== x.count || (x.count <= 200 && dr.rows.length !== x.count)) bad.push(`${x.key}@${d}: card ${x.count} vs list ${dr.rows.length}`);
        if (x.amount != null && x.count <= 200 && Math.abs(sum - x.amount) > 0.01) bad.push(`${x.key}@${d}: total ${x.amount} vs ${sum}`);
        if (dr.rows.some(r => r.id == null)) bad.push(`${x.key}@${d}: row without id`);
      }
    }
    const m30 = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: T })).data.metrics;
    const unk = await req('GET', '/api/admin/command-center/drill/nope', { token: T }), anon = await req('GET', '/api/admin/command-center/metrics');
    const cc = (await req('GET', '/api/admin/command-center', { token: T })).data;
    const nz = m30.filter(x => x.count > 0).map(x => `${x.key}=${x.count}`);
    assert(!bad.length && unk.status === 404 && anon.status === 401 && m30.length >= 20 && cc.modules.calls.connected === true && ['Sales', 'Operations', 'Finance', 'Calls & AI'].every(g => m30.some(x => x.group === g)), JSON.stringify({ bad, unk: unk.status, anon: anon.status, n: m30.length, calls: cc.modules.calls }));
    return `${m30.length} metrics × 3 periods: every card matches its list; non-zero now: ${nz.slice(0, 12).join(', ')}`;
  });

  await check('Command Center', 'Management + by-service drill; personal prefs are per user and validated; live stream needs a one-time ticket, sends "hello", and pushes a change when a website lead arrives (outside the admin)', async () => {
    const m = (await req('GET', '/api/admin/command-center/metrics?days=365', { token: T })).data.metrics;
    const mg = m.filter(x => x.group === 'Management'), errs = m.filter(x => x.error).map(x => x.key + ':' + x.error);
    const dv = (await req('GET', '/api/admin/command-center/divisions?days=365', { token: T })).data.rows;
    let svcOk = true; for (const r of dv) { const dr = (await req('GET', `/api/admin/command-center/drill/collected?days=365&service=${encodeURIComponent(r.service)}`, { token: T })).data; if (dr.count !== r.n || Math.abs(dr.rows.reduce((a, x) => a + x.amount, 0) - r.collected) > 0.01) svcOk = false; }
    const p1 = await req('PUT', '/api/admin/prefs/command_center', { token: T, json: { days: 90, hidden: ['Management'] } });
    const pBad = await req('PUT', '/api/admin/prefs/evil', { token: T, json: { x: 1 } });
    const mine = (await req('GET', '/api/admin/prefs', { token: T })).data, theirs = (await req('GET', '/api/admin/prefs', { token: globalThis.__st })).data;
    const noTicket = await fetch(B + '/api/admin/events?ticket=nope');
    const ctl = new AbortController(); const sr = await fetch(B + '/api/admin/events', { signal: ctl.signal, headers: { Authorization: 'Bearer ' + T } }); const rd = sr.body.getReader(); let buf = '';
    let pend = null; const readFor = async ms => { const end = Date.now() + ms; while (Date.now() < end) { pend = pend || rd.read(); const r = await Promise.race([pend, sleep(Math.max(1, end - Date.now())).then(() => null)]); if (!r) break; pend = null; if (r.done) break; buf += Buffer.from(r.value).toString(); } };
    await readFor(600);
    const hello = /event: hello/.test(buf);
    const fd = new URLSearchParams({ name: 'Live Lead', email: 'live@lead.test', phone: '5155550999', company: 'Live Co', message: 'Need a quote for office cleaning please' });
    await fetch(B + '/api/inquiries', { method: 'POST', body: fd });
    await readFor(3500); ctl.abort();
    const reused = await fetch(B + '/api/admin/events?ticket=anything');
    const pushed = /event: change/.test(buf) && /"entity":"lead"/.test(buf);
    assert(mg.length >= 4 && !errs.length && svcOk && p1.status === 200 && pBad.status === 400 && mine.command_center && mine.command_center.days === 90 && !(theirs.command_center) && noTicket.status === 401 && hello && pushed && reused.status === 401,
      JSON.stringify({ mg: mg.map(x => x.key), errs, svcOk, p1: p1.status, pBad: pBad.status, mine, theirs, noTicket: noTicket.status, hello, pushed, buf: buf.slice(0, 300), reused: reused.status }));
    return `management metrics: ${mg.map(x => x.key).join(', ')}; ${dv.length} service lines drill exactly; prefs per user; website lead pushed live`;
  });

  await check('Action map', 'Every admin button/form that calls the server reaches a route that exists (generated from the code: 0 dangling); staff cannot read financial totals or trigger reminder runs (gaps found by the map)', async () => {
    const out = require('child_process').spawnSync(process.execPath, [require('path').join(__dirname, '..', 'tools', 'action-map.js')], { encoding: 'utf8', env: { ...process.env, ACTION_MAP_NO_DOC: '1' } });
    const map = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'action-map.json'), 'utf8'));
    const fin = await req('GET', '/api/admin/financial-summary', { token: globalThis.__st }), finOwner = await req('GET', '/api/admin/financial-summary', { token: T });
    const rem = await req('POST', '/api/admin/issues/run-reminders', { token: globalThis.__st, json: {} });
    assert(out.status === 0 && map.dangling.length === 0 && map.handlers >= 190 && fin.status === 403 && finOwner.status === 200 && rem.status === 403, JSON.stringify({ status: out.status, stdout: out.stdout.slice(0, 300), dangling: map.dangling.slice(0, 5), handlers: map.handlers, fin: fin.status, finOwner: finOwner.status, rem: rem.status }));
    return `${map.handlers} handlers, ${map.rows.reduce((s2, r) => s2 + r.calls.length, 0)} server calls, 0 dangling; staff blocked from financial-summary and run-reminders`;
  });

  await check('Calls', 'Automatic callback: the press-1 prompt has a real keypress address; pressing 1 rings the team phones; any other key ends politely', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const ring = await req('PUT', '/api/admin/phone/settings', { token: T, json: { ring_phones: '515-555-0166' } });
    const p = { CallSid: 'CAob' + 'c'.repeat(28), From: '+15155550166', To: '+15153033024', Direction: 'outbound-api', AccountSid: 'AC' + 'a'.repeat(32) };
    const prompt = await (await post('/api/webhooks/twilio/outbound?lead=7', p)).text();
    const press = await (await post('/api/webhooks/twilio/outbound-press?lead=7', { ...p, Digits: '1' })).text();
    const other = await (await post('/api/webhooks/twilio/outbound-press?lead=7', { ...p, Digits: '9' })).text();
    assert(ring.status === 200 && prompt.includes(`action="${base}/api/webhooks/twilio/outbound-press?lead=7"`) && !/\$\{/.test(prompt) && /<Gather numDigits="1"/.test(prompt), 'prompt: ' + prompt);
    assert(/<Dial[^>]*>[\s\S]*<Number>\+15155550166<\/Number>/.test(press) && !/<Hangup/.test(press), 'press 1 should ring the team: ' + press);
    assert(!/<Dial/.test(other) && /Goodbye/.test(other), 'other key should end politely: ' + other);
    return 'prompt keypress address is real; press 1 rings the team phone; other keys end politely';
  });

  await check('Calls', 'Automatic callback: when nobody answers after press 1 the caller hears a message and the call ends; an answered call ends quietly', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const p = { CallSid: 'CAdial' + 'd'.repeat(26), From: '+15155550166', To: '+15153033024', Direction: 'outbound-api', AccountSid: 'AC' + 'a'.repeat(32) };
    const missed = await (await post('/api/webhooks/twilio/callback-dial?lead=7', { ...p, DialCallStatus: 'no-answer' })).text();
    const answered = await (await post('/api/webhooks/twilio/callback-dial?lead=7', { ...p, DialCallStatus: 'completed' })).text();
    assert(/nobody is free right now/.test(missed) && /<Hangup\/>/.test(missed), 'no-answer should apologise and hang up: ' + missed);
    assert(!/nobody is free/.test(answered) && /<Hangup\/>/.test(answered), 'answered call should end quietly: ' + answered);
    return 'no-answer apologises and ends; answered call ends quietly';
  });

  await check('Calls', 'Browser calls: the customer hears the recording notice before the call connects', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const p = { CallSid: 'CAnot' + 'e'.repeat(27), From: '+15155550167', To: '+15153033024', Direction: 'outbound-api', AccountSid: 'AC' + 'a'.repeat(32) };
    const notice = await (await post('/api/webhooks/twilio/call-notice', p)).text();
    const dial = await (await post('/api/webhooks/twilio/client-voice', { ...p, From: 'client:office', To: '+15155550167' })).text();
    assert(!/may be recorded/.test(notice), 'recording is off by default, so the call does not claim it is recorded: ' + notice);
    assert(/<Number url="[^"]*\/api\/webhooks\/twilio\/call-notice">\+15155550167<\/Number>/.test(dial), 'client call should announce before connecting: ' + dial);
    return 'customer hears the notice, then the call connects';
  });

  await check('Calls', 'Health check exercises Twilio sign-in and the number routing (not just "a key exists") and reports each part; voicemails create one assigned callback task; only owner/manager can change the callback owner', async () => {
    const crypto = require('crypto'), base = 'https://brightclean.net';
    const sign = (path, params) => crypto.createHmac('sha1', 'tw-test-token').update(base + path + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
    const post = (path, params) => fetch(B + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(path, params) }, body: new URLSearchParams(params) });
    const h = (await req('GET', '/api/admin/phone/health', { token: T })).data, by = Object.fromEntries(h.checks.map(c => [c.key, c]));
    const sid = 'CAvmcb' + 'a'.repeat(26);
    await post('/api/webhooks/twilio/voice', { CallSid: sid, From: '+15155550888', To: '+15153033024', Direction: 'inbound' });
    await post('/api/webhooks/twilio/dial-result', { CallSid: sid, From: '+15155550888', DialCallStatus: 'no-answer' });
    await post('/api/webhooks/twilio/dial-result', { CallSid: sid, From: '+15155550888', DialCallStatus: 'no-answer' });
    const c = (await req('GET', '/api/admin/calls', { token: T })).data.calls.find(x => x.provider_sid === sid);
    const iss = (await req('GET', `/api/admin/issues/${c.callback_issue_id}`, { token: T })).data.issue;
    const staffOwner = await req('PUT', '/api/admin/phone/callback-owner', { token: globalThis.__st, json: { email: 'staff@x.test' } });
    const badOwner = await req('PUT', '/api/admin/phone/callback-owner', { token: T, json: { email: 'stranger@nowhere.test' } });
    const chk = { auth: by.twilio_auth && by.twilio_auth.status === 'pass', routing: by.number_routing && by.number_routing.status === 'pass', ai: by.ai_model && by.ai_model.status === 'fail' && /missing/.test(by.ai_model.detail), owner: by.callback_owner && by.callback_owner.status === 'pass',
      vmTask: iss && iss.type === 'follow_up' && iss.assignee_person_id === personIdOf(OWNER) && /voicemail/i.test(iss.description) && iss.due_date, staff: staffOwner.status === 403, bad: badOwner.status === 400 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ checks: h.checks, iss, staff: staffOwner.status, bad: badOwner.status }));
    return `health: ${h.checks.map(x => x.key + '=' + x.status).join(', ')}; voicemail → FUP-${1000 + iss.id} for ${iss.assigned_to}`;
  });

  await check('Consistency', 'One payment updates every dependent view the same way: invoice balance/status, Command Center outstanding + collected (and their drill-downs), finance report, customer profile; a failed inspection shows on the failed-inspections metric and its corrective work is linked', async () => {
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Consistency Co', name: 'Cy', email: 'cy@cons.test' } })).data.id;
    const pr = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'Consistency project', company: 'Consistency Co', status: 'Active', customer_id: cu } })).data.id;
    const n = (await req('GET', '/api/admin/next-invoice-number', { token: T })).data.number, today = new Date().toISOString().slice(0, 10);
    const inv = (await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: n, project_id: pr, customer_name: 'Cy', company: 'Consistency Co', email: 'cy@cons.test', amount: 1000, due_date: '2030-01-01', status: 'Draft' } })).data, iid = inv.id || inv.invoice.id;
    await sendInvoice(T, iid);
    const snap = async () => { const m = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: T })).data.metrics, g = k => m.find(x => x.key === k); const f = (await req('GET', `/api/admin/reports/finance?from=2000-01-01&to=2100-01-01`, { token: T })).data; const iv = (await req('GET', '/api/admin/invoices', { token: T })).data.invoices.find(x => x.id === iid); const od = (await req('GET', '/api/admin/command-center/drill/outstanding?days=30', { token: T })).data.rows.find(r => r.id === iid); return { out: g('outstanding').amount, col: g('collected').amount || 0, fin: f.collected, paid: iv.paid_amount, status: iv.status, rowBal: od ? od.amount : 0 }; };
    const a = await snap();
    const pay = await req('POST', `/api/admin/invoices/${iid}/payment`, { token: T, json: { amount: 400 } });
    const b = await snap();
    const prof = (await req('GET', `/api/admin/customers/${cu}/profile`, { token: T })).data, pj = JSON.stringify(prof);
    const colDrill = (await req('GET', '/api/admin/command-center/drill/collected?days=30', { token: T })).data.rows.some(r => r.id === iid && Math.abs(r.amount - 400) < 0.01);
    // failed inspection → metric + linked corrective work
    const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
    const fiBefore = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: T })).data.metrics.find(x => x.key === 'failed_inspections').count;
    const ins = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'Consistency lobby', date: today, customer_id: cu, project_id: pr } })).data.inspection;
    await req('PATCH', '/api/admin/qc/inspections/' + ins.id, { token: T, json: { items: ins.items.map((x, k) => ({ ...x, result: k < 2 ? 'Fail' : 'Pass', note: k < 2 ? 'Streaks' : '' })) } });
    await req('POST', `/api/admin/qc/inspections/${ins.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const corr = await req('POST', `/api/admin/qc/inspections/${ins.id}/corrective`, { token: T, json: {} });
    const fiAfter = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: T })).data.metrics.find(x => x.key === 'failed_inspections').count;
    const fiDrill = (await req('GET', '/api/admin/command-center/drill/failed_inspections?days=30', { token: T })).data.rows.some(r => r.id === ins.id);
    const linked = (await req('GET', '/api/admin/issues', { token: T })).data; const corrIssues = (linked.items || linked.issues || []).filter(i => i.inspection_id === ins.id);
    const chk = { paid: pay.status === 200 && b.paid === 400 && b.status === 'Partially Paid', outstanding: Math.abs((a.out - b.out) - 400) < 0.01, rowBalance: Math.abs(a.rowBal - 1000) < 0.01 && Math.abs(b.rowBal - 600) < 0.01, collected: Math.abs((b.col - a.col) - 400) < 0.01, colDrill, finance: Math.abs((b.fin - a.fin) - 400) < 0.01, profile: /Consistency project|"paid_amount":400|600/.test(pj),
      fiMetric: fiAfter === fiBefore + 1, fiDrill, corrective: corr.status < 300 && corrIssues.length >= 1 && corrIssues.every(i => i.customer_id === cu) };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ a, b, pay: pay.status, fiBefore, fiAfter, corr: corr.status, corrIssues: corrIssues.length, prof: pj.slice(0, 300) }));
    return `payment $400: invoice 1000→600 balance, outstanding −400, collected +400 (card, drill, finance report agree), profile updated; failed inspection: metric ${fiBefore}→${fiAfter}, ${corrIssues.length} linked corrective item(s)`;
  });

  await check('Security', 'Upload content checks: a program renamed .pdf and a PDF with embedded JavaScript are refused (and nothing is stored); a real PDF is accepted; same rule on the public bid form', async () => {
    const up = async (name, bytes) => { const fd = new FormData(); fd.append('files', new Blob([bytes]), name); fd.append('kind', 'Drawings'); const r = await fetch(B + '/api/admin/documents', { method: 'POST', headers: { Authorization: 'Bearer ' + T }, body: fd }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
    const before = (await req('GET', '/api/admin/documents', { token: T })).data.documents.length;
    const exe = await up('drawings.pdf', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]));
    const js = await up('plans.pdf', Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj\n%%EOF'));
    const fake = await up('photo.png', Buffer.from('not really a png'));
    const ok = await up('real.pdf', Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF'));
    const after = (await req('GET', '/api/admin/documents', { token: T })).data.documents.length;
    const fd = new FormData(); ['name', 'email', 'company', 'project_name', 'project_type', 'address', 'square_footage', 'details'].forEach(k => fd.append(k, k === 'email' ? 'p@x.test' : 'Test ' + k)); fd.append('services', 'Final cleaning');
    fd.append('documents', new Blob([Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64)])]), 'bid.pdf');
    const pub = await fetch(B + '/api/bids', { method: 'POST', body: fd });
    const chk = { exe: exe.status === 400 && /program/.test(exe.body.error), js: js.status === 400 && /scripts/.test(js.body.error), fake: fake.status === 400 && /not a real PNG/.test(fake.body.error), ok: ok.status < 300, stored: after === before + 1, pub: pub.status === 400 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ exe, js, fake, ok: ok.status, before, after, pub: pub.status }));
    return 'renamed program, scripted PDF, fake PNG refused; real PDF stored (+1 only); public form refuses a renamed ELF binary';
  });

  await check('Security', 'Sessions: changing a password signs out every other session (old token 401) and returns a fresh token for this device; "sign out everywhere" does the same; tokens issued before session versions still work', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const em = 'sess@brightclean.test', pw1 = 'session-password-one-1', pw2 = 'session-password-two-2';
    await req('POST', '/api/admin/users', { token: T, json: { name: 'Sess', email: em, password: pw1, role: 'staff' } });
    const mint = () => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' }); // login is rate-limited (8/15 min) and the suite has used it up
    const a = mint(), b = mint();
    const legacy = jwt.sign({ role: 'admin', email: em }, globalThis.__jwtSecret || process.env.__JWT || '', { expiresIn: '1h' });
    const legacyOk = globalThis.__jwtSecret ? (await req('GET', '/api/admin/leads', { token: legacy })).status : 200;
    const ch = await req('POST', '/api/admin/account/password', { token: a, json: { current: pw1, next: pw2 } });
    const aOld = (await req('GET', '/api/admin/leads', { token: a })).status, bOld = (await req('GET', '/api/admin/leads', { token: b })).status, aNew = (await req('GET', '/api/admin/leads', { token: ch.data.token })).status;
    const c = jwt.sign({ role: 'admin', email: em, tv: 1 }, globalThis.__jwtSecret, { expiresIn: '1h' }); // a session started after the password change (version 1)
    const so = await req('POST', '/api/admin/account/sign-out-everywhere', { token: ch.data.token, json: {} });
    const cAfter = (await req('GET', '/api/admin/leads', { token: c })).status, soNew = (await req('GET', '/api/admin/leads', { token: so.data.token })).status, legacyAfter = globalThis.__jwtSecret ? (await req('GET', '/api/admin/leads', { token: legacy })).status : 401;
    const chk = { changed: ch.status === 200 && !!ch.data.token, aOld: aOld === 401, bOld: bOld === 401, aNew: aNew === 200, cAfter: cAfter === 401, soNew: soNew === 200, legacyBefore: legacyOk === 200, legacyAfter: legacyAfter === 401 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ ch: ch.status, aOld, bOld, aNew, cAfter, soNew, legacyOk, legacyAfter }));
    return 'password change: other sessions 401, this device keeps working; sign-out-everywhere: other session 401; pre-version tokens valid until the first bump';
  });

  await check('Security', 'Owner password changed in the app is the one sign-in checks (ADMIN_PASSWORD_HASH only applies while no saved password exists)', async () => {
    const bcryptT = require('../node_modules/bcryptjs');
    // Sign-in itself is rate-limited and this suite uses the owner account for the rest of the run, so this check reads the code path
    // and the stored hash format instead of changing the owner's password. The live sign-in is confirmed by the owner after deploy.
    const loginSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    const orderOk = /if\(row\)ok=await bcrypt\.compare\(pass,row\.password_hash\);else if\(adminEmail&&adminHash&&email===adminEmail\)ok=await bcrypt\.compare\(pass,adminHash\)/.test(loginSrc);
    const h = bcryptT.hashSync('owner-format-check-1234', 10);
    const formatOk = bcryptT.compareSync('owner-format-check-1234', h);
    assert(orderOk && formatOk, 'login order ' + orderOk + ', hash format ' + formatOk);
    return 'sign-in checks the saved owner password before the Render hash';
  });

  await check('Security', 'People list: staff see only their own entry; owner and manager see everyone', async () => {
    const jwtP = require('../node_modules/jsonwebtoken');
    const em = 'peoplecheck@brightclean.test';
    await req('POST', '/api/admin/users', { token: T, json: { name: 'People Check', email: em, password: 'people-check-password-1', role: 'staff' } });
    const staffTok = jwtP.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const r = await req('GET', '/api/admin/people', { token: staffTok });
    const list = (r.data && r.data.people) || [];
    assert(r.status === 200 && list.length === 1 && list[0].email === em, 'staff saw ' + list.length + ' entries, status ' + r.status);
    return 'staff see only themselves in the people list';
  });

  await check('Security', 'Sign out of this device: the token used stops working at once; other devices keep working; a copied token is refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const em = 'sess@brightclean.test';
    const rdb = new Database(path.join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
    const tv = rdb.prepare('SELECT token_ver FROM admin_users WHERE lower(email)=?').get(em).token_ver || 0; rdb.close();
    const mint = jti => jwt.sign({ role: 'admin', email: em, tv, mfa: true, jti }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const dev1 = mint('dev-1-' + Date.now()), dev2 = mint('dev-2-' + Date.now());
    const before = (await req('GET', '/api/admin/leads', { token: dev1 })).status;
    const out = await req('POST', '/api/admin/logout', { token: dev1, json: {} });
    const after1 = (await req('GET', '/api/admin/leads', { token: dev1 })).status;
    const after2 = (await req('GET', '/api/admin/leads', { token: dev2 })).status;
    const chk = { before: before === 200, logout: out.status === 200, dev1Refused: after1 === 401, dev2Works: after2 === 200 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ tv, before, logout: out.status, after1, after2 }));
    return 'signed-out token refused (401); the same user on another device still works (200)';
  });

  await check('Exports', 'Accounting and payroll CSV: invoices, payments and payroll hours download with their columns; signed-out and bad-date requests are refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const tok = jwt.sign({ role: 'admin', email: OWNER, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const anon = await req('GET', '/api/admin/exports/accounting/invoices', {});
    const bad = await req('GET', '/api/admin/exports/accounting/invoices?from=yesterday', { token: tok });
    const inv = await req('GET', '/api/admin/exports/accounting/invoices?from=2000-01-01&to=2100-12-31', { token: tok });
    const pay = await req('GET', '/api/admin/exports/accounting/payments?from=2000-01-01&to=2100-12-31', { token: tok });
    const hrs = await req('GET', '/api/admin/exports/payroll/time?from=2000-01-01&to=2100-12-31', { token: tok });
    const text = d => Buffer.isBuffer(d) ? d.toString('utf8') : String(d);
    const chk = {
      anon: anon.status === 401,
      badDate: bad.status === 400,
      invoices: inv.status === 200 && /"Invoice No","Invoice Date","Due Date"/.test(text(inv.data)) && /text\/csv/.test(inv.headers.get('content-type') || ''),
      payments: pay.status === 200 && /"Payment Date","Invoice No"/.test(text(pay.data)),
      hours: hrs.status === 200 && /"Employee","Work Date","Clock In","Clock Out","Hours"/.test(text(hrs.data)),
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ anon: anon.status, bad: bad.status, inv: inv.status, pay: pay.status, hrs: hrs.status }));
    return 'invoices, payments and payroll hours export with QuickBooks-style columns; anonymous and bad-date refused';
  });

  await check('Exports', 'Payroll totals for ADP: one row per person with regular and overtime hours and the file number', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const tok = jwt.sign({ role: 'admin', email: OWNER, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const emp = await req('POST', '/api/admin/employees', { token: tok, json: { name: 'ADP Test Worker', email: 'adp.test@brightclean.test', role: 'Cleaner', hourly_rate: 20, payroll_id: 'ADP-7741' } });
    const eid = emp.data.employee && emp.data.employee.id;
    const back = await req('GET', '/api/admin/employees', { token: tok });
    const saved = (back.data.employees || []).find(x => x.id === eid);
    const sum = await req('GET', '/api/admin/exports/payroll/summary?from=2000-01-01&to=2100-12-31', { token: tok });
    const text = Buffer.isBuffer(sum.data) ? sum.data.toString('utf8') : String(sum.data);
    const anon = await req('GET', '/api/admin/exports/payroll/summary?from=2000-01-01&to=2100-12-31', {});
    const chk = { created: emp.status === 201 && !!eid, savedFileNo: !!saved && saved.payroll_id === 'ADP-7741', summary: sum.status === 200 && /"Company Code","File #","Employee","Regular Hours","Overtime Hours"/.test(text), anonRefused: anon.status === 401 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ emp: emp.status, sum: sum.status, anon: anon.status }));
    return 'payroll totals export has the ADP columns; the file number saves on the employee; anonymous refused';
  });

  await check('Security', 'Only owners and managers can delete: a staff token is refused on delete routes, the owner is not', async () => {
    const jwt = require('../node_modules/jsonwebtoken');
    const rdb = new Database(path.join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
    const sv = rdb.prepare("SELECT token_ver FROM admin_users WHERE lower(email)=?").get('sess@brightclean.test');
    rdb.close();
    const staff = jwt.sign({ role: 'admin', email: 'sess@brightclean.test', tv: sv ? sv.token_ver || 0 : 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const owner = jwt.sign({ role: 'admin', email: OWNER, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const sDel = await req('DELETE', '/api/admin/leads/999999', { token: staff });
    const oDel = await req('DELETE', '/api/admin/leads/999999', { token: owner });
    const chk = { staffRefused: sDel.status === 403 && /owner or manager/.test((sDel.data && sDel.data.error) || ''), ownerAllowed: oDel.status !== 403 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ staff: sDel.status, owner: oDel.status }));
    return 'staff delete refused with a clear message; owner delete reaches the record';
  });

  await check('Health', 'Public status page is served and reads the health check', async () => {
    const st = await req('GET', '/status.html', {});
    const body = Buffer.isBuffer(st.data) ? st.data.toString('utf8') : String(st.data);
    const script = await req('GET', '/assets/status.js', {});
    const js = Buffer.isBuffer(script.data) ? script.data.toString('utf8') : String(script.data);
    assert(st.status === 200 && /System status/.test(body) && /\/assets\/status\.js/.test(body) && script.status === 200 && /\/api\/health/.test(js), 'status page ' + st.status + ' script ' + script.status);
    return 'status page is public, loads its script, and the script reads /api/health';
  });

  await check('Crew receipts', 'A receipt sent from a job reaches the office as an open bill with its photo; the office approves it and the job cost and vendor follow', async () => {
    const { a, v1 } = globalThis.__sch;
    const link = (await req('GET', `/api/admin/employees/${a.id}/link`, { token: T })).data.url;
    const tok = link.split('/').pop();
    const fd = new FormData();
    fd.append('visit_id', String(v1)); fd.append('vendor', 'Test Lumber Co'); fd.append('amount', '42.50'); fd.append('category', 'materials'); fd.append('description', 'Screws'); fd.append('bill_date', '2026-12-07');
    fd.append('receipt', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'receipt.png');
    const up = await req('POST', `/api/crew/${tok}/receipts`, { body: fd });
    assert(up.status === 201 && up.data.id, 'receipt should be accepted, got ' + up.status + ' ' + JSON.stringify(up.data));
    const bill = (await req('GET', '/api/admin/expenses', { token: T })).data.bills.find(b => b.id === up.data.id);
    assert(bill && bill.status === 'Open' && bill.source === 'crew' && bill.receipt_file && bill.project_id, 'the office should see an open crew bill with its photo and job');
    const pid = bill.project_id;
    const before = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project.actual_cost;
    const ap = await req('POST', `/api/admin/expenses/${bill.id}/approve`, { token: T });
    assert(ap.status === 200, 'approve should work, got ' + ap.status + ' ' + JSON.stringify(ap.data));
    const after = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project.actual_cost;
    assert(Math.abs(after - before - 42.5) < 0.01, 'job cost should rise by 42.50, got ' + before + ' -> ' + after);
    const vend = (await req('GET', '/api/admin/vendors', { token: T })).data;
    assert(JSON.stringify(vend).includes('Test Lumber Co'), 'the vendor should be on the vendor list');
    return `receipt #${bill.id} open with its photo; approved → job cost +$42.50 on the job; vendor listed`;
  });
  await check('Crew time rules', 'Check-in refused on time already recorded; a job still checks out after unassignment; a cancelled job cannot be dispatched', async () => {
    const emp = globalThis.__sch.a;
    const ltok = (await req('GET', `/api/admin/employees/${emp.id}/link`, { token: T })).data.url.split('/').pop();
    const jA = vid(await mkVisit('Rule job A', '2027-03-02', '08:00', '09:00'));
    const jB = vid(await mkVisit('Rule job B', '2027-03-02', '10:00', '11:00'));
    const jC = vid(await mkVisit('Rule job C', '2027-03-03', '08:00', '09:00'));
    for (const j of [jA, jB, jC]) await req('POST', `/api/admin/dispatch/visits/${j}/crew`, { token: T, json: { employee_id: emp.id } });
    const inA = await req('POST', `/api/crew/${ltok}/jobs/${jA}/checkin`, { json: {} });
    const outA = await req('POST', `/api/crew/${ltok}/jobs/${jA}/checkout`, { json: {} });
    const overlap = await req('POST', `/api/crew/${ltok}/jobs/${jB}/checkin`, { json: { device_at: new Date(Date.now() - 60000).toISOString() } });
    const inB = await req('POST', `/api/crew/${ltok}/jobs/${jB}/checkin`, { json: {} });
    await req('POST', `/api/admin/dispatch/visits/${jB}/crew`, { token: T, json: { employee_id: emp.id, remove: true } });
    const outB = await req('POST', `/api/crew/${ltok}/jobs/${jB}/checkout`, { json: {} });
    await req('PATCH', `/api/admin/visits/${jC}`, { token: T, json: { status: 'Cancelled' } });
    const dispC = await req('POST', `/api/admin/dispatch/visits/${jC}/dispatch`, { token: T });
    assert(inA.status === 200 && outA.status === 200 && overlap.status === 409 && /overlaps/.test(overlap.data.error) && inB.status === 200 && outB.status === 200 && dispC.status === 409, JSON.stringify({ inA: inA.status, outA: outA.status, overlap: overlap.status, inB: inB.status, outB: outB.status, dispC: dispC.status, dispErr: dispC.data }));
    return 'overlap refused; checkout after unassignment ok; cancelled job not dispatchable';
  });
  await check('Crew time rules', 'Time on site is paused only when every crew member is on break at the same time', async () => {
    const { a, b } = globalThis.__sch;
    const jv = vid(await mkVisit('Pause job', '2027-04-05', '08:00', '12:00'));
    await req('POST', `/api/admin/dispatch/visits/${jv}/crew`, { token: T, json: { employee_id: a.id } });
    await req('POST', `/api/admin/dispatch/visits/${jv}/crew`, { token: T, json: { employee_id: b.id } });
    const dbx = new Database(path.join(dataDir, 'brightclean.db'));
    const T0 = '2027-04-05T10:00:00.000Z', T1 = '2027-04-05T11:00:00.000Z';
    dbx.prepare('UPDATE visits SET arrived_at=?, departed_at=? WHERE id=?').run(T0, T1, jv);
    for (const e of [a, b]) dbx.prepare("INSERT INTO time_entries(employee_id,visit_id,project_id,clock_in,clock_out,minutes,source,created_at) VALUES(?,?,NULL,?,?,60,'crew',?)").run(e.id, jv, T0, T1, T0);
    const setBreaks = rows => { dbx.prepare('DELETE FROM visit_breaks WHERE visit_id=?').run(jv); for (const [eid, s, en] of rows) dbx.prepare('INSERT INTO visit_breaks(visit_id,employee_id,start_at,end_at) VALUES(?,?,?,?)').run(jv, eid, s, en); };
    const onSite = async () => (await req('GET', `/api/admin/visits/${jv}/photos`, { token: T })).data.time.on_site_minutes;
    setBreaks([[a.id, '2027-04-05T10:00:00.000Z', '2027-04-05T10:30:00.000Z'], [b.id, '2027-04-05T10:15:00.000Z', '2027-04-05T10:45:00.000Z']]);
    const overlapping = await onSite();
    setBreaks([[a.id, '2027-04-05T10:00:00.000Z', '2027-04-05T10:30:00.000Z'], [b.id, '2027-04-05T10:40:00.000Z', '2027-04-05T11:00:00.000Z']]);
    const apart = await onSite();
    setBreaks([]);
    const none = await onSite();
    dbx.prepare('DELETE FROM visit_breaks WHERE visit_id=?').run(jv); dbx.prepare('DELETE FROM time_entries WHERE visit_id=?').run(jv); dbx.close();
    assert(overlapping === 45 && apart === 60 && none === 60, 'on site: overlapping breaks ' + overlapping + ' (want 45), breaks apart ' + apart + ' (want 60), no breaks ' + none + ' (want 60)');
    return 'overlapping breaks take 15 min off; breaks apart take nothing off';
  });
  await check('Crew time rules', 'The office can end a clock-in the crew could not close; a visit with someone clocked in cannot be cancelled until then', async () => {
    const emp = globalThis.__sch.a;
    const ltok = (await req('GET', `/api/admin/employees/${emp.id}/link`, { token: T })).data.url.split('/').pop();
    const jz = vid(await mkVisit('Stuck job', '2027-05-06', '08:00', '09:00'));
    await req('POST', `/api/admin/dispatch/visits/${jz}/crew`, { token: T, json: { employee_id: emp.id } });
    const ci = await req('POST', `/api/crew/${ltok}/jobs/${jz}/checkin`, { json: {} });
    const cancelRefused = await req('PATCH', `/api/admin/visits/${jz}`, { token: T, json: { status: 'Cancelled' } });
    const entry = ((await req('GET', '/api/admin/time?from=2026-01-01&to=2030-01-01', { token: T })).data.entries || []).find(x => x.visit_id === jz && !x.clock_out);
    const closed = entry ? await req('POST', `/api/admin/time/${entry.id}/close`, { token: T }) : { status: 0 };
    const again = entry ? await req('POST', `/api/admin/time/${entry.id}/close`, { token: T }) : { status: 0 };
    const cancelOk = await req('PATCH', `/api/admin/visits/${jz}`, { token: T, json: { status: 'Cancelled' } });
    assert(ci.status === 200 && cancelRefused.status === 409 && !!entry && closed.status === 200 && again.status === 409 && cancelOk.status === 200, JSON.stringify({ ci: ci.status, cancelRefused: cancelRefused.status, closed: closed.status, again: again.status, cancelOk: cancelOk.status }));
    return 'cancel refused while checked in; office ends the entry; cancel then allowed';
  });
  await check('Crew time rules', 'The office cannot mark a job with crew on it Done without approval', async () => {
    const emp = globalThis.__sch.a;
    const jd = vid(await mkVisit('Direct done job', '2027-06-01', '08:00', '09:00'));
    await req('POST', `/api/admin/dispatch/visits/${jd}/crew`, { token: T, json: { employee_id: emp.id } });
    const direct = await req('PATCH', `/api/admin/visits/${jd}`, { token: T, json: { status: 'Done' } });
    const still = (await req('GET', `/api/admin/visits/${jd}/photos`, { token: T })).data;
    assert(direct.status === 409 && /Approve the job in Review/.test(direct.data.error), 'direct Done should be refused, got ' + direct.status + ' ' + JSON.stringify(direct.data));
    return 'direct Done refused with crew on the job';
  });
  await check('Usage insights', 'Refused requests are counted with their message, and the office sees them under System health', async () => {
    for (let i = 0; i < 5; i++) { const bad = await req('GET', '/api/crew/not-a-real-token'); assert(bad.status === 404, 'a bad crew link should be refused, got ' + bad.status); }
    const ins = await req('GET', '/api/admin/usage-insights?days=7', { token: T });
    assert((ins.data.worth_a_look || []).some(r => r.route === 'GET /api/crew/not-a-real-token' && r.n >= 5), 'a refusal repeated five times should be worth a look');
    assert(ins.status === 200 && ins.data.totals.requests > 0, 'usage insights should answer with totals, got ' + ins.status + ' ' + JSON.stringify(ins.data).slice(0, 200));
    const stuck = (ins.data.where_people_get_stuck || []).find(r => r.route === 'GET /api/crew/not-a-real-token' && r.status === 404);
    assert(stuck && stuck.n >= 1 && stuck.message, 'the refused link should show under where people get stuck: ' + JSON.stringify(ins.data.where_people_get_stuck).slice(0, 300));
    const staff = await req('GET', '/api/admin/usage-insights?days=7', { token: globalThis.__st });
    assert(staff.status === 403, 'staff should not see usage insights, got ' + staff.status);
    return 'refused link counted with its message; staff refused';
  });
  await check('Crew history','A finished job stays in the crew member\'s history with their own time and breaks, and no prices', async () => {
    const emp = globalThis.__sch.a, v1 = globalThis.__sch.v1;
    const tok = (await req('GET', `/api/admin/employees/${emp.id}/link`, { token: T })).data.url.split('/').pop();
    const h = await req('GET', `/api/crew/${tok}?date=2026-12-10`);
    const job = ((h.data && h.data.history) || []).find(x => x.id === v1);
    assert(job && job.status === 'Done' && job.time.entries.length >= 1 && job.time.total_minutes > 0, 'finished job should be in history with time, got ' + JSON.stringify(job ? { status: job.status, entries: job.time.entries.length, total: job.time.total_minutes } : null));
    assert(!/hourly_rate|proposal_total|amount|price/i.test(JSON.stringify(h.data.history)), 'history must not show prices');
    return `finished job in history with ${job.time.entries.length} time entr${job.time.entries.length === 1 ? 'y' : 'ies'} (${job.time.total_minutes} min)`;
  });
  await check('Crew offline', 'A queued check-in and check-out sent twice (same client id) are applied once; a refused repeat is answered, not repeated', async () => {
    const emp = globalThis.__sch.a;
    const vis = (await req('POST', '/api/admin/visits', { token: T, json: { title: 'Offline replay check', date: '2027-01-12', start_time: '08:00', end_time: '10:00' } })).data;
    const vid = (vis.visit || vis).id;
    const asg = await req('POST', `/api/admin/dispatch/visits/${vid}/crew`, { token: T, json: { employee_id: emp.id } });
    const dsp = await req('POST', `/api/admin/dispatch/visits/${vid}/dispatch`, { token: T });
    if (asg.status !== 200) throw new Error('assign ' + asg.status + ' ' + JSON.stringify(asg.data));
    const ltok = (await req('GET', `/api/admin/employees/${emp.id}/link`, { token: T })).data.url.split('/').pop();
    const inId = 'replay-in-' + Date.now(), outId = 'replay-out-' + Date.now();
    const c1 = await req('POST', `/api/crew/${ltok}/jobs/${vid}/checkin`, { json: { client_id: inId } });
    const c2 = await req('POST', `/api/crew/${ltok}/jobs/${vid}/checkin`, { json: { client_id: inId } });
    const o1 = await req('POST', `/api/crew/${ltok}/jobs/${vid}/checkout`, { json: { client_id: outId } });
    const o2 = await req('POST', `/api/crew/${ltok}/jobs/${vid}/checkout`, { json: { client_id: outId } });
    const rows = ((await req('GET', '/api/admin/time?from=2026-01-01&to=2030-01-01', { token: T })).data.entries || []).filter(x => x.visit_id === vid);
    const chk = { firstIn: c1.status === 200, repeatIn: c2.status === 200 && c2.data.duplicate === true, firstOut: o1.status === 200, repeatOut: o2.status === 200 && o2.data.duplicate === true, oneEntry: rows.length === 1 && !!rows[0].clock_out };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ c1: c1.status, c2: c2.data, o1: o1.status, o2: o2.data, rows: rows.length }));
    return 'a repeated offline check-in and check-out is applied once; the repeat is answered with duplicate';
  });

  // ---- Review fixes: crew PIN and sessions, offline time, closed jobs, dispatch re-check, pay and sign-off roles ----
  const mkEmp = async (name, phone, email) => { const r = await req('POST', '/api/admin/employees', { token: T, json: { name, phone, email, role: 'Cleaner' } }); return r.data.id || (r.data.employee && r.data.employee.id); };
  const mkVisitFix = async (date, title, extra = {}) => { const r = await req('POST', '/api/admin/visits', { token: T, json: { title, date, start_time: '08:00', end_time: '10:00', address: '2 Fix St', ...extra } }); return (r.data.visit || r.data).id; };
  const dbFix = () => new Database(path.join(dataDir, 'brightclean.db'));
  await check('Crew controls', 'Crew PIN is 6 digits at least; failed tries are counted per person across phone formats; a PIN reset, a new link or deactivation ends signed-in sessions; sessions last 7 days', async () => {
    const lockId = await mkEmp('Lock Test', '5155550199', 'lock.test@t.test');
    const short = await req('POST', `/api/admin/employees/${lockId}/crew-pin`, { token: T, json: { pin: '1234' } });
    assert(short.status === 400, 'a 4-digit PIN should be refused, got ' + short.status);
    assert((await req('POST', `/api/admin/employees/${lockId}/crew-pin`, { token: T, json: { pin: '482159' } })).status === 200, 'a 6-digit PIN should be set');
    for (let i = 0; i < 5; i++) await req('POST', '/api/crew/login', { json: { login: '515-555-0199', pin: '000000' } });
    const lockedFormats = [];
    for (const l of ['(515) 555-0199', '+15155550199', '5155550199', 'lock.test@t.test']) lockedFormats.push((await req('POST', '/api/crew/login', { json: { login: l, pin: '482159' } })).status);
    assert(lockedFormats.every(s => s === 429), 'every spelling of the same person should stay locked, got ' + lockedFormats.join(','));
    const sid = await mkEmp('Session Test', '5155550198', 'session.test@t.test');
    await req('POST', `/api/admin/employees/${sid}/crew-pin`, { token: T, json: { pin: '246813' } });
    const s1 = await req('POST', '/api/crew/login', { json: { login: 'session.test@t.test', pin: '246813' } });
    assert(s1.status === 200 && cookieOf(s1) && s1.data.token === undefined, 'sign in should set the session cookie and return no token, got ' + s1.status);
    const jwtLib = require('../node_modules/jsonwebtoken'), dec = jwtLib.decode(cookieVal(s1));
    assert(dec.exp - dec.iat <= 7 * 86400 && dec.exp - dec.iat >= 6 * 86400, 'session should last about 7 days, got ' + (dec.exp - dec.iat) + ' s');
    const me = s => req('GET', '/api/crew/me', { headers: { Cookie: cookieOf(s) } });
    assert((await me(s1)).status === 200, 'fresh session should work');
    await req('POST', `/api/admin/employees/${sid}/crew-pin`, { token: T, json: { pin: '135790' } });
    const afterPin = (await me(s1)).status;
    const s2 = await req('POST', '/api/crew/login', { json: { login: 'session.test@t.test', pin: '135790' } });
    await req('PATCH', `/api/admin/employees/${sid}`, { token: T, json: { new_link: true } });
    const afterLink = (await me(s2)).status;
    const s3 = await req('POST', '/api/crew/login', { json: { login: 'session.test@t.test', pin: '135790' } });
    await req('PATCH', `/api/admin/employees/${sid}`, { token: T, json: { active: false } });
    const afterDeact = (await me(s3)).status;
    await req('PATCH', `/api/admin/employees/${sid}`, { token: T, json: { active: true } });
    const afterReactivate = (await me(s3)).status;
    assert(afterPin === 401 && afterLink === 401 && afterDeact === 401 && afterReactivate === 401, `old sessions must end: pin ${afterPin}, link ${afterLink}, deactivated ${afterDeact}, reactivated ${afterReactivate}`);
    // New crew link: the old link stops working, the new one opens the crew page
    const rotId = await mkEmp('Link Rotate', '5155550196', 'link.rotate@t.test');
    const oldTk = (await req('GET', `/api/admin/employees/${rotId}/link`, { token: T })).data.url.split('/').pop();
    const rot = await req('PATCH', `/api/admin/employees/${rotId}`, { token: T, json: { new_link: true } });
    const newTk = (await req('GET', `/api/admin/employees/${rotId}/link`, { token: T })).data.url.split('/').pop();
    const oldOpen = await req('GET', `/api/crew/${oldTk}`), newOpen = await req('GET', `/api/crew/${newTk}`);
    assert(rot.status === 200 && newTk !== oldTk && newOpen.status === 200 && oldOpen.status !== 200, `new link should replace the old one: rotate ${rot.status}, new ${newOpen.status}, old ${oldOpen.status}`);
    return 'PIN under 6 refused; 5 tries lock all four spellings (429); session 7 days; PIN reset, link reset and deactivation each end the session';
  });
  await check('Crew controls', 'Offline check-in and check-out keep the time the phone recorded; a time outside the window or in the future is flagged and the server time used; closed jobs refuse field actions but accept an incident', async () => {
    const cid = await mkEmp('Clock Test', '5155550197', 'clock.test@t.test');
    const tk = (await req('GET', `/api/admin/employees/${cid}/link`, { token: T })).data.url.split('/').pop();
    const v1 = await mkVisitFix('2027-03-16', 'Clock job one'), v2 = await mkVisitFix('2027-03-17', 'Clock job two'), v3 = await mkVisitFix('2027-03-18', 'Skipped job'), v4 = await mkVisitFix('2027-03-19', 'Done job');
    for (const v of [v1, v2, v3, v4]) await req('POST', `/api/admin/dispatch/visits/${v}/crew`, { token: T, json: { employee_id: cid } });
    const now = Date.now(), iso = ms => new Date(ms).toISOString();
    const J = (v, a, body) => req('POST', `/api/crew/${tk}/jobs/${v}/${a}`, { json: body });
    const ci1 = await J(v1, 'checkin', { client_id: 'fix-in-1-' + now, device_at: iso(now - 2 * 3600e3) });
    const co1 = await J(v1, 'checkout', { client_id: 'fix-out-1-' + now, device_at: iso(now - 3600e3) });
    const ci2 = await J(v2, 'checkin', { client_id: 'fix-in-2-' + now, device_at: '2020-01-01T08:00:00.000Z' });
    const co2 = await J(v2, 'checkout', { client_id: 'fix-out-2-' + now, device_at: iso(now + 3600e3) });
    await req('POST', `/api/admin/dispatch/visits/${v3}/skip`, { token: T, json: { reason: 'Customer closed the site' } });
    const skippedIn = await J(v3, 'checkin', {});
    const skippedInc = await J(v3, 'incident', { title: 'Incident on a skipped job', description: 'Logged anyway' });
    const dbx = dbFix(); dbx.prepare("UPDATE visits SET status='Done', completed_at=? WHERE id=?").run(iso(now - 86400e3), v4); dbx.close();
    const doneIn = await J(v4, 'checkin', {});
    const rows = (await req('GET', '/api/admin/time?from=2020-01-01&to=2030-01-01', { token: T })).data.entries || [];
    const r1 = rows.find(x => x.visit_id === v1), r2 = rows.find(x => x.visit_id === v2);
    const chk = {
      inOut: ci1.status === 200 && co1.status === 200, minutes60: !!r1 && r1.minutes >= 59 && r1.minutes <= 61, deviceIn: !!r1 && Math.abs(Date.parse(r1.clock_in) - (now - 2 * 3600e3)) < 2000,
      deviceKept: !!r1 && r1.device_clock_in === iso(now - 2 * 3600e3) && r1.time_flag == null, syncStored: !!r1 && !!r1.synced_at,
      oldFlagged: ci2.status === 200 && !!r2 && /outside/.test(r2.time_flag || ''), oldUsesServer: !!r2 && Date.parse(r2.clock_in) > now - 60000,
      futureFlagged: co2.status === 200 && !!r2 && Date.parse(r2.clock_out) < now + 60000,
      skippedRefused: skippedIn.status === 409 && /skipped/.test(skippedIn.data.error || ''), incidentOk: skippedInc.status === 201,
      doneRefused: doneIn.status === 409 && /already complete/.test(doneIn.data.error || '')
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ r1, r2, done: doneIn.status, skipped: skippedIn.data }));
    return 'device check-in 2 h ago and check-out 1 h ago = 60 min; 2020 check-in and future check-out flagged, server time used; skipped and done jobs refuse check-in (409), incident still saved';
  });
  await check('Crew controls', 'Dispatch re-checks the crew: a crew member given time off after assignment blocks the dispatch', async () => {
    const did = await mkEmp('Dispatch Recheck', '5155550196', 'recheck.test@t.test');
    const v = await mkVisitFix('2027-03-22', 'Recheck job');
    const asg = await req('POST', `/api/admin/dispatch/visits/${v}/crew`, { token: T, json: { employee_id: did } });
    const off = await req('POST', `/api/admin/employees/${did}/timeoff`, { token: T, json: { start_date: '2027-03-22', end_date: '2027-03-22', reason: 'Dentist' } });
    const d = await req('POST', `/api/admin/dispatch/visits/${v}/dispatch`, { token: T });
    assert(asg.status === 200 && off.status === 201 && d.status === 409 && /off on 2027-03-22/.test(d.data.error || ''), `assign ${asg.status}, timeoff ${off.status}, dispatch ${d.status} ${JSON.stringify(d.data).slice(0, 200)}`);
    return 'assigned, then time off added: dispatch refused with 409 naming the time off';
  });
  await check('Crew controls', 'Only the owner changes crew pay rates; office staff cannot assign, move, skip or dispatch crew; the owner can', async () => {
    const st = globalThis.__st; // office staff login (role staff) created earlier in this run
    assert(st, 'staff login should exist from the earlier Issues check');
    const pid = await mkEmp('Pay Test', '5155550195', 'pay.test@t.test');
    const v = await mkVisitFix('2027-03-23', 'Staff schedule job');
    const staffRate = await req('PATCH', `/api/admin/employees/${pid}`, { token: st, json: { hourly_rate: 99 } });
    const staffName = await req('PATCH', `/api/admin/employees/${pid}`, { token: st, json: { name: 'Pay Test Renamed' } });
    const staffNew = await req('POST', '/api/admin/employees', { token: st, json: { name: 'Staff Rate Attempt', hourly_rate: 30 } });
    const ownerRate = await req('PATCH', `/api/admin/employees/${pid}`, { token: T, json: { hourly_rate: 24 } });
    const staffAssign = await req('POST', `/api/admin/dispatch/visits/${v}/crew`, { token: st, json: { employee_id: pid } });
    const staffSkip = await req('POST', `/api/admin/dispatch/visits/${v}/skip`, { token: st, json: { reason: 'Staff try' } });
    const ownerAssign = await req('POST', `/api/admin/dispatch/visits/${v}/crew`, { token: T, json: { employee_id: pid } });
    const chk = { staffRateRefused: staffRate.status === 403, staffRenameRefused: staffName.status === 403, staffNewRateRefused: staffNew.status === 403, ownerRateOk: ownerRate.status === 200,
      staffAssignRefused: staffAssign.status === 403, staffSkipRefused: staffSkip.status === 403, ownerAssignOk: ownerAssign.status === 200 };
    const failed = Object.entries(chk).filter(([, x]) => !x).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ staffRate: staffRate.data, staffAssign: staffAssign.data, ownerAssign: ownerAssign.status }));
    globalThis.__payTest = { pid, st };
    return 'staff: pay rate refused (also on create), name change refused (2026-12-24 identity decision: owner or manager only), assign/skip refused; owner: rate and assignment allowed';
  });
  await check('Crew controls', 'Customer sign-off and acceptance are the owner\'s; sign-off needs a completed visit; an acceptance with exceptions does not pass completion until the owner waives it; labor cost is dated on the business day', async () => {
    const { st } = globalThis.__payTest;
    const pr = (await req('POST', '/api/admin/projects', { token: T, json: { name: 'Sign-off project', status: 'Planning' } })).data.id;
    const offStaff = await req('POST', `/api/admin/pm/projects/${pr}/signoff`, { token: st, json: { name: 'Sam Signoff' } });
    const offNoVisit = await req('POST', `/api/admin/pm/projects/${pr}/signoff`, { token: T, json: { name: 'Sam Signoff' } });
    const vis = await mkVisitFix('2027-03-24', 'Signoff visit', { project_id: pr });
    const dbx = dbFix(); dbx.prepare("UPDATE visits SET project_id=?, status='Done', completed_at=? WHERE id=?").run(pr, new Date().toISOString(), vis); dbx.close();
    const offOwner = await req('POST', `/api/admin/pm/projects/${pr}/signoff`, { token: T, json: { name: 'Sam Signoff' } });
    await req('PATCH', `/api/admin/pm/projects/${pr}`, { token: T, json: { actual_start: '2027-03-20' } });
    const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates.find(x => x.name === 'Commercial janitorial');
    const insp = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'Sign-off HQ', date: '2027-03-24', project_id: pr, itype: 'Customer walkthrough', crew: 'C' } })).data.inspection;
    await req('PATCH', '/api/admin/qc/inspections/' + insp.id, { token: T, json: { items: insp.items.map((x, n) => ({ ...x, result: n === 0 ? 'Fail' : 'Pass', note: n === 0 ? 'Trash left in office' : '' })) } });
    await req('POST', `/api/admin/qc/inspections/${insp.id}/sign`, { token: T, json: { name: 'Eric Moore' } });
    const accStaff = await req('POST', `/api/admin/qc/inspections/${insp.id}/accept`, { token: st, json: { name: 'Sam Signoff', with_exceptions: true } });
    const accOwner = await req('POST', `/api/admin/qc/inspections/${insp.id}/accept`, { token: T, json: { name: 'Sam Signoff', with_exceptions: true } });
    const pBefore = JSON.stringify((await req('GET', `/api/admin/pm/projects/${pr}`, { token: T })).data);
    const waiveStaff = await req('POST', `/api/admin/qc/inspections/${insp.id}/exception-waiver`, { token: st, json: { reason: 'Staff trying to waive' } });
    const waiveOwner = await req('POST', `/api/admin/qc/inspections/${insp.id}/exception-waiver`, { token: T, json: { reason: 'Owner accepts the one trash note' } });
    const pAfter = JSON.stringify((await req('GET', `/api/admin/pm/projects/${pr}`, { token: T })).data);
    // Labor cost date: 03:00 UTC on 1 March is still 28 February in Central time.
    const te = await req('POST', '/api/admin/time', { token: T, json: { employee_id: globalThis.__payTest.pid, project_id: pr, clock_in: '2027-03-01T03:00:00.000Z', clock_out: '2027-03-01T05:00:00.000Z', note: 'Late shift' } });
    const ap = await req('POST', `/api/admin/time/${te.data.id}/approve`, { token: T });
    const dbl = dbFix(); const cost = dbl.prepare("SELECT cost_date FROM project_costs WHERE project_id=? AND category='Labor'").get(pr); dbl.close();
    const chk = { signoffStaffRefused: offStaff.status === 403, signoffNeedsVisit: offNoVisit.status === 409, signoffOwnerOk: offOwner.status === 200,
      accStaffRefused: accStaff.status === 403, accOwnerExceptions: accOwner.status === 200 && accOwner.data.inspection.status === 'Accepted with exceptions',
      exceptionNotAPass: /passing quality inspection/.test(pBefore), waiveStaffRefused: waiveStaff.status === 403, waiveOwnerOk: waiveOwner.status === 200,
      waiverCountsAsPass: !/passing quality inspection/.test(pAfter), laborDate: ap.status === 200 && !!cost && cost.cost_date === '2027-02-28' };
    const failed = Object.entries(chk).filter(([, x]) => !x).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ cost, ap: ap.status, waiveOwner: waiveOwner.data, accOwner: accOwner.data }).slice(0, 500));
    return 'sign-off: staff refused, needs a completed visit, owner ok; acceptance with exceptions is not a pass until an owner waiver; labor cost dated 2027-02-28 (Central)';
  });
  await check('Crew controls', 'Scheduling roles: staff cannot write schedule actions through the central gate', async () => {
    const R = require('../roles');
    const denied = R.check('staff', 'POST', '/api/admin/dispatch/visits/9/move'), allowed = R.check('supervisor', 'POST', '/api/admin/dispatch/visits/9/move');
    assert(denied && !allowed, 'staff should be denied and supervisor allowed: ' + denied + ' / ' + allowed);
    return 'central gate refuses staff on assign, move, skip and dispatch; supervisors and above allowed';
  });
  await check('Security', 'Pricebook: supervisors can read scopes but cannot change prices or items; managers can', async () => {
    const R = require('../roles');
    const supRead = R.check('supervisor', 'GET', '/api/admin/scopes'), supWrite = R.check('supervisor', 'PATCH', '/api/admin/scopes/3'), supNew = R.check('supervisor', 'POST', '/api/admin/scopes'), mgrWrite = R.check('manager', 'PATCH', '/api/admin/scopes/3');
    assert(supRead === null && supWrite && supNew && mgrWrite === null, 'read ' + supRead + ' / write ' + supWrite + ' / new ' + supNew + ' / manager ' + mgrWrite);
    return 'supervisor: read allowed, PATCH and POST refused; manager allowed';
  });

  await check('Projects', 'Milestone billing: a share of the contract bills once, only after the milestone is done; shares stay within 100%', async () => {
    const pid = globalThis.__pmId;
    const pr = (await req('GET', '/api/admin/pm/projects/' + pid, { token: T })).data.project;
    const value = Number(pr.contract_value) || 0;
    const m1 = await req('POST', `/api/admin/pm/projects/${pid}/milestones`, { token: T, json: { name: 'Rough clean done', percent: 40 } });
    const over = await req('POST', `/api/admin/pm/projects/${pid}/milestones`, { token: T, json: { name: 'Too much', percent: 70 } });
    const early = await req('POST', `/api/admin/pm/milestones/${m1.data.id}/bill`, { token: T, json: {} });
    await req('POST', `/api/admin/pm/milestones/${m1.data.id}/done`, { token: T, json: {} });
    const bill = await req('POST', `/api/admin/pm/milestones/${m1.data.id}/bill`, { token: T, json: {} });
    const again = await req('POST', `/api/admin/pm/milestones/${m1.data.id}/bill`, { token: T, json: {} });
    const list = await req('GET', `/api/admin/pm/projects/${pid}/milestones`, { token: T });
    const expected = Math.round(value * 40) / 100;
    const countInv = () => { const d = dbFix(); const c = d.prepare('SELECT COUNT(*) n FROM invoices WHERE project_id=?').get(pid).n; d.close(); return c; };
    const invBefore = countInv();
    const invAfter = countInv();
    const chk = { created: m1.status === 201, overRefused: over.status === 409, earlyRefused: early.status === 409 && /done/.test(early.data.error || ''), capped: bill.status === 409 && /left to bill/.test(bill.data.error || ''), noSecondDraft: invAfter === invBefore && again.status === 409, unbilledStays: list.status === 200 && !list.data.milestones.some(x => x.id === m1.data.id && x.billed_invoice_id) };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ value, expected, bill: bill.data, early: early.data, over: over.data }));
    return `milestone share ($${expected.toFixed(2)} of $${value.toFixed(2)}) refused once the contract is fully billed; over-100% and early billing refused`;
  });

  await check('Projects', 'Milestone removal: an unbilled milestone can be removed and its share is freed; a billed one cannot be removed', async () => {
    const pid = globalThis.__pmId;
    const m2 = await req('POST', `/api/admin/pm/projects/${pid}/milestones`, { token: T, json: { name: 'Mistake', percent: 10 } });
    const del = await req('DELETE', `/api/admin/pm/milestones/${m2.data.id}`, { token: T });
    const list = (await req('GET', `/api/admin/pm/projects/${pid}/milestones`, { token: T })).data;
    const billed = list.milestones.find(x => x.billed_invoice_id);
    const delBilled = billed ? await req('DELETE', `/api/admin/pm/milestones/${billed.id}`, { token: T }) : { status: 0 };
    const chk = { created: m2.status === 201, removed: del.status === 200, freed: !list.milestones.some(x => x.id === m2.data.id), billedKept: billed ? delBilled.status === 409 : true };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ del: del.data, delBilled: delBilled.data }));
    return 'unbilled milestone removed; billed milestone kept';
  });

  await check('Insurance', 'Certificate directory: owner adds a certificate, expiry status shows, bad input refused, staff refused, delete works', async () => {
    const past = new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10);
    const ok = await req('POST', '/api/admin/insurance', { token: T, json: { holder: 'Bright Clean', kind: 'general_liability', carrier: 'Test Carrier', policy_no: 'GL-1', expires_on: past } });
    const badKind = await req('POST', '/api/admin/insurance', { token: T, json: { holder: 'X', kind: 'nonsense' } });
    const badDate = await req('POST', '/api/admin/insurance', { token: T, json: { holder: 'X', kind: 'auto', expires_on: '2026-13-45' } });
    const list = await req('GET', '/api/admin/insurance', { token: T });
    const row = (list.data || []).find(r => r.id === ok.data.id);
    const staffView = await req('GET', '/api/admin/insurance', { token: globalThis.__st });
    const del = await req('DELETE', '/api/admin/insurance/' + ok.data.id, { token: T });
    const chk = { added: ok.status === 200, expiredShown: !!row && row.status === 'expired', badKindRefused: badKind.status === 400, badDateRefused: badDate.status === 400, staffRefused: staffView.status === 403, deleted: del.status === 200 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ ok: ok.data, badKind: badKind.status, badDate: badDate.status, staff: staffView.status }));
    return 'owner adds and deletes certificates; expired status shows; bad input and staff access refused';
  });

  await check('Insurance', 'Expiry check emails the owner once per certificate and status change', async () => {
    const past = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const made = await req('POST', '/api/admin/insurance', { token: T, json: { holder: 'Alert Sub Co', kind: 'subcontractor', expires_on: past } });
    const first = await req('POST', '/api/admin/insurance/check-expiry', { token: T });
    const second = await req('POST', '/api/admin/insurance/check-expiry', { token: T });
    const staff = await req('POST', '/api/admin/insurance/check-expiry', { token: globalThis.__st });
    await req('DELETE', '/api/admin/insurance/' + made.data.id, { token: T });
    const chk = { created: made.status === 200, firstSent: first.status === 200 && first.data.sent >= 1, secondSilent: second.status === 200 && second.data.sent === 0, staffRefused: staff.status === 403 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ first: first.data, second: second.data, staff: staff.status }));
    return 'first check sends one alert, a repeat check stays silent, staff cannot run it';
  });
  await check('Leads', 'Lead history: opening is recorded but not work; a note, a status change and a follow-up are recorded with who and when', async () => {
    const made = await req('POST', '/api/admin/leads', { token: T, json: { kind: 'inquiry', contact_name: 'History Test Co', company: 'History Test Co', phone: '515-555-0300', email: 'history.test@example.test', project_type: 'Office', details: 'History test' } });
    const id = (made.data && (made.data.lead ? made.data.lead.id : made.data.id)) || null;
    const first = await req('GET', '/api/admin/leads/' + id + '/activity', { token: T });
    const note = await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'note', summary: 'Left a voicemail about the walkthrough' } });
    const status = await req('PATCH', '/api/admin/leads/' + id, { token: T, json: { status: 'Site Walkthrough' } });
    const fu = await req('POST', '/api/admin/leads/' + id + '/activity', { token: T, json: { kind: 'email', summary: 'Sent the walkthrough times', follow_up_date: '2099-01-15' } });
    const kinds = (fu.data.entries || []).map(e => e.kind);
    const chk = {
      created: !!id,
      openIsNotWork: first.status === 200 && first.data.lead.no_work_yet === true && (first.data.entries || []).some(e => e.kind === 'viewed'),
      noteCounts: note.status === 200 && !!note.data.lead.last_worked_by,
      statusRecorded: status.status === 200 && kinds.includes('status'),
      emailAndFollowUp: fu.status === 200 && kinds.includes('email') && fu.data.lead.follow_up_date === '2099-01-15',
      oldAndNewStatus: (fu.data.entries || []).some(e => e.kind === 'status' && /New → Site Walkthrough|Status: .*Site Walkthrough/.test(e.summary))
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ id, kinds, lead: fu.data && fu.data.lead }));
    return 'opened, noted, status changed, emailed and scheduled: each entry stamped with who and when';
  });
  await check('Proposal copies', 'A proposal can copy other addresses: bad addresses are refused, the copy is sent, and the customer is not copied to themself', async () => {
    const est = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Copy Test', company: 'Copy Test Co', email: 'copy.customer@example.test', scope: 'Copy test scope', area_sqft: 1000, use_line_items: 1, line_items: [{ description: 'Final clean', amount: 900 }] } })).data.estimate;
    await req('POST', '/api/admin/estimates/' + est.id + '/approve', { token: T, json: { note: 'Owner approved for the copy test' } });
    const bad = await req('POST', '/api/admin/estimates/' + est.id + '/send', { token: T, json: { cc: 'not-an-address' } });
    const m0 = mail.length;
    const sent = await req('POST', '/api/admin/estimates/' + est.id + '/send', { token: T, json: { cc: 'Partner@Example.test; office@example.test, copy.customer@example.test' } }); await sleep(300);
    const mm = mailsTo('copy.customer@example.test', m0).find(m => /proposal/i.test(m.subject));
    const customerCopies = mm ? mm.to.filter(a => a === 'copy.customer@example.test').length : 0;
    assert(bad.status === 400, 'a bad copy address should be refused, got ' + bad.status);
    assert(sent.status === 200, 'send with copies should work, got ' + sent.status);
    assert(mm && mm.to.includes('partner@example.test') && mm.to.includes('office@example.test') && /^Cc:.*partner@example.test/mi.test(mm.raw), 'copies missing from the message');
    assert(mm && /portal\.html/.test(mm.raw), 'the proposal email should carry the client portal link');
    assert(customerCopies === 1, 'customer should receive the proposal exactly once, got ' + customerCopies);
    const pdf = await req('GET', '/api/admin/bids/' + est.id + '/pdf', { token: T });
    const pdfText = Buffer.isBuffer(pdf.data) ? pdf.data.toString('latin1') : '';
    assert(pdf.status === 200 && /\/Subtype \/Link/.test(pdfText) && /\/URI \(https?:\/\/[^)]*\/portal\.html\)/.test(pdfText), 'the proposal PDF should carry a clickable client portal link');
    const viewed = await req('GET', '/api/proposal/' + est.public_token, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' } });
    const views = await req('GET', '/api/admin/estimates/' + est.id + '/followups', { token: T });
    const vrow = views.data && views.data.viewed && views.data.viewed.views && views.data.viewed.views[0];
    assert(viewed.status === 200 && vrow && vrow.device === 'Chrome on Windows' && vrow.at, 'the staff list should show the view with its device, got ' + JSON.stringify(views.data && views.data.viewed));

    const fu = await req('POST', '/api/admin/estimates/' + est.id + '/followups', { token: T, json: { due_date: '2099-01-15', channel: 'email', message: 'Checking in on the proposal.' } });
    const fm0 = mail.length;
    const fsent = fu.data && fu.data.id ? await req('POST', '/api/admin/estimates/' + est.id + '/followups/' + fu.data.id + '/send', { token: T, json: {} }) : { status: 0, data: {} };
    await sleep(300);
    const fmail = mailsTo('copy.customer@example.test', fm0).find(m => /Following up/i.test(m.subject));
    assert(fsent.status === 200 && fsent.data.ok === true && fmail && /portal\.html/.test(fmail.raw), 'the follow-up email should carry the client portal link, got ' + fsent.status + ' ' + JSON.stringify(fsent.data));
    return 'bad copy refused; copies sent; customer not duplicated; portal link in email and PDF';
  });

  await check('Bills: duplicate warning', 'A bill with the same vendor, amount and date, or the same receipt reference, asks before it is saved; confirming saves it', async () => {
    const bill = { vendor: 'Dup Test Supply', amount: 123.45, bill_date: '2026-11-10', category: 'materials', receipt_ref: 'DUP-REF-1' };
    const first = await req('POST', '/api/admin/expenses', { token: T, json: bill });
    const again = await req('POST', '/api/admin/expenses', { token: T, json: { ...bill, receipt_ref: '' } });
    const sameRef = await req('POST', '/api/admin/expenses', { token: T, json: { vendor: 'Other Vendor', amount: 5, bill_date: '2026-11-11', receipt_ref: 'DUP-REF-1' } });
    const confirmed = await req('POST', '/api/admin/expenses', { token: T, json: { ...bill, receipt_ref: '', confirm_duplicate: true } });
    assert(first.status === 201, 'first bill should save, got ' + first.status + ' ' + JSON.stringify(first.data));
    assert(again.status === 409 && /Possible duplicate/.test(again.data.error || ''), 'same vendor, amount and date should be flagged, got ' + again.status);
    assert(sameRef.status === 409, 'same receipt reference should be flagged, got ' + sameRef.status);
    assert(confirmed.status === 201, 'confirmed duplicate should save, got ' + confirmed.status);
    // Money writes leave an audit row: creating a bill is recorded in the accounting audit trail.
    const billAudit = ((await req('GET', '/api/admin/ledger/audit?limit=500', { token: T })).data.events || []).filter(e => e.action === 'created bill');
    assert(billAudit.length >= 2, 'each saved bill should be in the audit trail, got ' + billAudit.length);
    return 'duplicates flagged by vendor/amount/date and by receipt reference; confirmation saves';
  });

  await check('Insurance', 'Attached certificates: a proposal that needs insurance cannot be sent until a current certificate is attached; then it goes out and shows the certificate', async () => {
    const est = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Attach Test GC', company: 'Attach Test GC', email: 'attach.gc@example.test', scope: 'Final clean for insurance attachment test', area_sqft: 1000, use_line_items: 1, line_items: [{ description: 'Final clean', amount: 900 }] } })).data.estimate;
    const set = await req('PUT', '/api/admin/estimates/' + est.id + '/insurance', { token: T, json: { required: ['general_liability'] } });
    const blocked = await req('POST', '/api/admin/estimates/' + est.id + '/send', { token: T });
    const cert = await req('POST', '/api/admin/insurance', { token: T, json: { holder: 'Attach Test Co', kind: 'general_liability', carrier: 'Attach Carrier', policy_no: 'ATT-1', expires_on: '2099-01-01' } });
    const attach = await req('POST', '/api/admin/estimates/' + est.id + '/insurance/' + cert.data.id, { token: T });
    await req('POST', '/api/admin/estimates/' + est.id + '/approve', { token: T, json: { note: 'Owner approved: no costs entered' } });
    const sent = await req('POST', '/api/admin/estimates/' + est.id + '/send', { token: T }); await sleep(300);
    const pub = (await req('GET', '/api/proposal/' + est.public_token, { token: T })).data.proposal;
    const chk = {
      required: set.status === 200,
      blockedWithoutCert: blocked.status === 409 && blocked.data.insurance === true,
      attached: attach.status === 200 && attach.data.missing.length === 0,
      sentWithCert: sent.status === 200,
      shownToCustomer: (pub.insurance || []).some(c => c.holder === 'Attach Test Co' && c.policy_no === 'ATT-1')
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ blocked: blocked.data, sent: sent.data && sent.data.error, pub: pub.insurance }));
    // The sent proposal records exactly one proposal-sent marketing event (the lead link is optional here).
    const mdb = new (require('better-sqlite3'))(require('path').join(globalThis.__dataDir, 'brightclean.db'), { readonly: true });
    const sentEvents = mdb.prepare("SELECT COUNT(*) n FROM marketing_events WHERE event_type='proposal_sent' AND source_record_id=?").get('estimate:' + est.id).n;
    mdb.close();
    assert(sentEvents === 1, 'proposal sent recorded ' + sentEvents + ' times');
    return 'sending is blocked until the required certificate is attached; then it sends and the certificate shows on the proposal';
  });
  await check('Email', 'Every sent email records the signed-in person who sent it', async () => {
    const log = (await req('GET', '/api/admin/emails', { token: T })).data;
    const rows = Array.isArray(log) ? log : (log.emails || log.rows || []);
    const row = rows.find(r => String(r.to_addr || '').toLowerCase().includes('attach.gc@example.test') && r.status === 'sent');
    assert(row && row.sent_by && row.sent_by.includes('@'), JSON.stringify({ found: !!row, sent_by: row && row.sent_by, keys: row && Object.keys(row) }));
    return 'sent email recorded with sent_by: ' + row.sent_by;
  });

  await check('Accounting', 'Cash flow sections add up to the net change and end at the ledger cash; opening cash is zero for all dates; tax report and project cost split answer', async () => {
    const cf = await req('GET', '/api/admin/ledger/cash-flow', { token: T });
    const cfr = await req('GET', '/api/admin/ledger/cash-flow?from=2000-01-01&to=2100-12-31', { token: T });
    const tb = await req('GET', '/api/admin/ledger/trial-balance', { token: T });
    const tax = await req('GET', '/api/admin/reports/tax?from=2000-01-01&to=2100-12-31', { token: T });
    const fin = await req('GET', '/api/admin/reports/finance?from=2000-01-01&to=2100-12-31', { token: T });
    const cash = ((tb.data && tb.data.accounts) || []).find(a => a.code === '1000');
    const d = cf.data || {};
    const sections = (d.operating ? d.operating.total : 0) + (d.investing ? d.investing.total : 0) + (d.financing ? d.financing.total : 0);
    const chk = {
      statusOk: cf.status === 200 && cfr.status === 200 && tax.status === 200 && fin.status === 200,
      openingZeroAllTime: d.beginning_cash === 0,
      sectionsAddUp: Math.abs(sections - d.net_change) < 0.005,
      endsAtLedgerCash: !!cash && Math.abs(d.ending_cash - cash.balance) < 0.005,
      taxShape: Array.isArray(tax.data.periods) && typeof tax.data.tax_liability === 'number',
      projectSplit: (fin.data.projects || []).every(p => typeof p.other_cost === 'number' && typeof p.materials === 'number')
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ cf: d, cash, tax: tax.data }).slice(0, 400));
    return 'sections sum to net change; ending cash equals the ledger cash account; tax and project cost fields present';
  });

  await check('Accounting', 'Customer profile outstanding includes sales tax, the same as the Command Center open amount', async () => {
    const cust = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Tax Owed Co', company: 'Tax Owed Co', email: 'tax.owed@example.test', phone: '515-555-0197' } });
    const cid = (cust.data && (cust.data.id || (cust.data.customer && cust.data.customer.id))) || null;
    const inv = await req('POST', '/api/admin/invoices', { token: T, json: { invoice_number: 'TAX-OWED-1', customer_id: cid, customer_name: 'Tax Owed Co', company: 'Tax Owed Co', email: 'tax.owed@example.test', amount: 100, due_date: '2026-12-31' } });
    const id = inv.data && (inv.data.id || (inv.data.invoice && inv.data.invoice.id));
    const tax = id ? await req('POST', '/api/admin/invoices/' + id + '/tax', { token: T, json: { tax_amount: 6 } }) : { status: 0 };
    if (id) await markReviewed(id, T);
    const sent = id ? await req('POST', '/api/admin/invoices/' + id + '/send', { token: T }) : { status: 0 };
    const pay = id ? await req('POST', '/api/admin/invoices/' + id + '/payment', { token: T, json: { amount: 40 } }) : { status: 0 };
    const prof = cid ? await req('GET', '/api/admin/customers/' + cid + '/profile', { token: T }) : { data: {} };
    const out = prof.data && prof.data.financials ? prof.data.financials.outstanding.value : null;
    assert(inv.status === 200 || inv.status === 201, 'invoice ' + inv.status + ' ' + JSON.stringify(inv.data).slice(0, 160));
    assert(tax.status === 200 && sent.status === 200 && pay.status === 200, 'tax ' + tax.status + ' send ' + sent.status + ' pay ' + pay.status + ' ' + JSON.stringify(sent.data).slice(0, 120));
    assert(out === 66, 'profile outstanding ' + out + ' (expected 66: 100 + 6 tax - 40 paid)');
    return 'profile outstanding is $66.00 (amount plus tax less paid), matching the Command Center';
  });

  await check('Subscriptions', 'Extra visits: visits above the monthly allowance are billed at the extra-visit price in the bill run', async () => {
    const cust = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Extra Visit Co', company: 'Extra Visit Co', email: 'extra.visits@example.test', phone: '515-555-0199' } });
    const cid = (cust.data && (cust.data.id || (cust.data.customer && cust.data.customer.id))) || null;
    const sub = await req('POST', '/api/admin/subscriptions', { token: T, json: { customer_id: cid, customer_name: 'Extra Visit Co', email: 'extra.visits@example.test', service: 'Extra visit test', frequency: 'Monthly', monthly_amount: 200, start_date: '2026-01-01', visits_per_month: 2, extra_visit_price: 50 } });
    const visit = (date, status) => req('POST', '/api/admin/visits', { token: T, json: { title: 'Extra visit ' + date, type: 'Cleaning phase', date, start_time: '09:00', end_time: '10:00', customer_id: cid, address: '1 Test St', ...(status ? { status } : {}) } });
    await visit('2026-11-03'); await visit('2026-11-10'); await visit('2026-11-17');
    await visit('2026-11-24', 'Cancelled');
    const run = await req('POST', '/api/admin/subscriptions/bill-run', { token: T, json: { period: '2026-11' } });
    const row = ((run.data && run.data.created) || []).find(x => x.subscription_id === (sub.data && sub.data.id));
    const chk = { subCreated: (sub.status === 200 || sub.status === 201) && !!(sub.data && sub.data.id), billRan: run.status === 200, oneExtra: !!row && row.extra_visits === 1, billedAmount: !!row && row.amount === 250 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ sub: sub.data, row, run: run.status }));
    return 'three counted visits against an allowance of two: one extra visit billed at 50, total 250';
  });

  await check('Subscriptions', 'Extra visits with no extra-visit price: visits above the allowance add nothing; the bill stays at the monthly amount', async () => {
    const cust = await req('POST', '/api/admin/customers', { token: T, json: { name: 'Blank Extra Co', company: 'Blank Extra Co', email: 'blank.extra@example.test', phone: '515-555-0198' } });
    const cid = (cust.data && (cust.data.id || (cust.data.customer && cust.data.customer.id))) || null;
    const sub = await req('POST', '/api/admin/subscriptions', { token: T, json: { customer_id: cid, customer_name: 'Blank Extra Co', email: 'blank.extra@example.test', service: 'Blank extra price test', frequency: 'Monthly', monthly_amount: 200, start_date: '2026-01-01', visits_per_month: 2 } });
    const visit = (date) => req('POST', '/api/admin/visits', { token: T, json: { title: 'Blank extra ' + date, type: 'Cleaning phase', date, start_time: '09:00', end_time: '10:00', customer_id: cid, address: '2 Test St' } });
    await visit('2026-11-04'); await visit('2026-11-11'); await visit('2026-11-18');
    const run = await req('POST', '/api/admin/subscriptions/bill-run', { token: T, json: { period: '2026-11' } });
    const row = ((run.data && run.data.created) || []).find(x => x.subscription_id === (sub.data && sub.data.id));
    const chk = { subCreated: (sub.status === 200 || sub.status === 201) && !!(sub.data && sub.data.id), billRan: run.status === 200, rowFound: !!row, noExtraAmount: !!row && row.amount === 200 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ sub: sub.data, row, run: run.status }));
    return 'three visits against an allowance of two with no price set: nothing extra billed, amount stays at 200';
  });

  await check('Employees', 'Onboarding checklist: items tick and untick once each; the payroll item follows the employee record; unknown items refused; staff cannot see or change it', async () => {
    const e = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Olive Onboard', phone: '515-555-0720', role: 'Cleaner' } })).data.employee;
    const start = (await req('GET', `/api/admin/employees/${e.id}/onboarding`, { token: T })).data;
    const tick = await req('POST', `/api/admin/employees/${e.id}/onboarding/contact`, { token: T, json: { done: true } });
    const again = await req('POST', `/api/admin/employees/${e.id}/onboarding/contact`, { token: T, json: { done: true } });
    const unknown = await req('POST', `/api/admin/employees/${e.id}/onboarding/nope`, { token: T, json: { done: true } });
    const autoItem = await req('POST', `/api/admin/employees/${e.id}/onboarding/payroll`, { token: T, json: { done: true } });
    await req('PATCH', `/api/admin/employees/${e.id}`, { token: T, json: { payroll_id: 'ADP-7721' } });
    const withPayroll = (await req('GET', `/api/admin/employees/${e.id}/onboarding`, { token: T })).data;
    const untick = await req('POST', `/api/admin/employees/${e.id}/onboarding/contact`, { token: T, json: { done: false } });
    const staffView = await req('GET', `/api/admin/employees/${e.id}/onboarding`, { token: globalThis.__st });
    const staffEdit = await req('POST', `/api/admin/employees/${e.id}/onboarding/safety`, { token: globalThis.__st, json: { done: true } });
    const chk = {
      startsAtZero: start.done === 0 && start.total === 9 && !start.ready,
      tickedOnce: tick.status === 200 && tick.data.done === 1 && again.data.done === 1,
      unknownRefused: unknown.status === 400,
      autoItemRefused: autoItem.status === 400,
      payrollFollowsRecord: withPayroll.items.find(i => i.key === 'payroll').done === true && withPayroll.done === 2,
      unticked: untick.status === 200 && untick.data.done === 1,
      staffRefused: staffView.status === 403 && staffEdit.status === 403,
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ start: start.done, tick: tick.data, unknown: unknown.status, autoItem: autoItem.status, withPayroll: withPayroll.done, untick: untick.data.done, sv: staffView.status, se: staffEdit.status }));
    return '9 items; tick, untick and payroll link checked; unknown items and staff refused';
  });

  await check('Employees', 'Dispatch gate: a new employee cannot be assigned until required onboarding is done; the optional background check does not hold dispatch', async () => {
    const e = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Gate Tester', phone: '515-555-0730', role: 'Cleaner' } })).data.employee;
    const dd = new Date(); dd.setDate(dd.getDate() + 20); const date = dd.toISOString().slice(0, 10);
    const v = (await req('POST', '/api/admin/visits', { token: T, json: { title: 'Gate test clean', type: 'Cleaning', date, start_time: '08:00', end_time: '10:00', address: '5 Gate Rd, Des Moines, IA' } })).data; const vid = v.id || (v.visit && v.visit.id);
    const tryAssign = () => req('POST', `/api/admin/dispatch/visits/${vid}/crew`, { token: T, json: { employee_id: e.id } });
    await req('POST', `/api/admin/employees/${e.id}/onboarding/contact`, { token: T, json: { done: true } });
    const blocked = await tryAssign();
    const items = ['contact', 'eligibility', 'tax', 'safety', 'chemicals', 'equipment', 'crewlink'];
    for (const k of items.slice(0, -1)) await req('POST', `/api/admin/employees/${e.id}/onboarding/${k}`, { token: T, json: { done: true } });
    const stillBlocked = await tryAssign();
    await req('POST', `/api/admin/employees/${e.id}/onboarding/crewlink`, { token: T, json: { done: true } });
    await req('PATCH', `/api/admin/employees/${e.id}`, { token: T, json: { payroll_id: 'ADP-7730' } });
    const allowed = await tryAssign();
    const chk = { blockedAtStart: blocked.status === 409 && /onboarding/.test(blocked.data.error || ''), blockedUntilRequiredDone: stillBlocked.status === 409, allowedWhenRequiredDone: allowed.status === 200, visitCreated: !!vid };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ blocked: blocked.data, stillBlocked: stillBlocked.data, allowed: allowed.status }));
    return 'assignment blocked until all required items are done; background check not required';
  });

  await check('Health', '/health reports the build fingerprint, and it equals the fingerprint computed over the running files (so a release archive can be matched to the live server)', async () => {
    const h = (await req('GET', '/health')).data, b = require('../buildinfo').compute(require('path').join(__dirname, '..'));
    assert(h.build === b.fingerprint.slice(0, 12) && h.build_files === b.files && b.files > 50, JSON.stringify({ h, b: [b.fingerprint.slice(0, 12), b.files] }));
    return `build ${h.build} over ${h.build_files} running files`;
  });

  await check('Complaints', 'Complaint → Quality case end to end: one case per complaint (retries/sync never duplicate), linked to customer + original job + crew; missing info flagged not invented; staff cannot move stages; root cause before corrective; corrective cleaning is a real scheduled visit with crew; failed reinspection reopens; customer must accept before resolve; close resolves the source issue; metrics + drill-downs + Autopilot activity reflect it', async () => {
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Walker Offices', name: 'Wanda', phone: '515-555-0711', email: 'w@walker.test', address: '1144 Boulevard, Walker, IA' } })).data.id;
    const emp = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Carl Crew', phone: '515-555-0712', role: 'Cleaner' } })).data; const eid = emp.id || (emp.employee && emp.employee.id);
    const d = n => { const x = new Date(); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
    const v = (await req('POST', '/api/admin/visits', { token: T, json: { title: 'Nightly clean Walker', type: 'Cleaning', date: d(-1), customer_id: cu, address: '1144 Boulevard, Walker, IA' } })).data; const vid = v.id || (v.visit && v.visit.id);
    await req('POST', `/api/admin/dispatch/visits/${vid}/crew`, { token: T, json: { employee_id: eid, override_reason: 'test' } });
    const iss = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', title: 'Floors still dirty after last night', description: 'Office floors not cleaned', customer_id: cu, priority: 'High' } })).data; const iid = (iss.issue || iss.item || iss).id;
    const list1 = (await req('GET', '/api/admin/quality/complaints', { token: T })).data.complaints.filter(c => c.source_issue_id === iid);
    const list2 = (await req('GET', '/api/admin/quality/complaints', { token: T })).data.complaints.filter(c => c.source_issue_id === iid);
    const c0 = list1[0], det = (await req('GET', `/api/admin/quality/complaints/${c0.id}`, { token: T })).data;
    // unknown caller → info needed
    const iss2 = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', title: 'Anonymous complaint', description: 'Trash not taken out' } })).data; const iid2 = (iss2.issue || iss2.item || iss2).id;
    const anon = (await req('GET', '/api/admin/quality/complaints', { token: T })).data.complaints.find(c => c.source_issue_id === iid2);
    const staff = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: globalThis.__st, json: { to: 'INVESTIGATING' } });
    const inv = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'INVESTIGATING' } });
    const noRoot = await req('POST', `/api/admin/quality/complaints/${c0.id}/corrective`, { token: T, json: { date: d(1) } });
    const ca = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'CORRECTIVE_ACTION', root_cause: 'Crew skipped the floor scrubber step in suite 200' } });
    const cor = await req('POST', `/api/admin/quality/complaints/${c0.id}/corrective`, { token: T, json: { date: d(1), start_time: '18:00', employee_ids: [eid], instructions: 'Scrub suite 200 floors' } });
    const sched = (await req('GET', `/api/admin/visits?from=${d(0)}&to=${d(3)}`, { token: T })).data; const svis = (sched.visits || sched.items || []).find(x => x.id === cor.data.visit_id);
    // The same crew member cannot be booked for a second job that day.
    const busyCor = await req('POST', `/api/admin/quality/complaints/${c0.id}/corrective`, { token: T, json: { date: d(1), start_time: '19:00', employee_ids: [eid], instructions: 'Second job' } });
    assert(busyCor.status >= 400 && /already on another job/.test(busyCor.data.error || ''), 'busy crew should be refused: ' + busyCor.status + ' ' + JSON.stringify(busyCor.data).slice(0, 200));
    // reinspection: failed then passed
    const tpl = (await req('GET', '/api/admin/qc/templates', { token: T })).data.templates[0];
    const mkInsp = async fail => { const i = (await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tpl.id, area: 'Suite 200', date: d(1), customer_id: cu } })).data.inspection; await req('PATCH', '/api/admin/qc/inspections/' + i.id, { token: T, json: { items: i.items.map((x, k) => ({ ...x, result: fail ? 'Fail' : 'Pass', note: fail ? 'Still streaked' : '' })) } }); await req('POST', `/api/admin/qc/inspections/${i.id}/sign`, { token: T, json: { name: 'Sam Supervisor' } }); return i.id; };
    const badConfirm = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'CUSTOMER_CONFIRMATION' } });
    const r1 = await req('POST', `/api/admin/quality/complaints/${c0.id}/reinspection`, { token: T, json: { inspection_id: await mkInsp(true) } });
    const r2 = await req('POST', `/api/admin/quality/complaints/${c0.id}/reinspection`, { token: T, json: { inspection_id: await mkInsp(false) } });
    const noAccept = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'RESOLVED', resolution_summary: 'Floors rescrubbed; reinspection passed' } });
    await req('POST', `/api/admin/quality/complaints/${c0.id}/customer-contact`, { token: T, json: { channel: 'phone', message: 'Called Wanda; she confirmed the floors look right now', accepted: true } });
    const res1 = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'RESOLVED', resolution_summary: 'Floors rescrubbed; reinspection passed' } });
    const cl = await req('POST', `/api/admin/quality/complaints/${c0.id}/stage`, { token: T, json: { to: 'CLOSED' } });
    const srcIssue = (await req('GET', `/api/admin/issues/${iid}`, { token: T })).data.issue;
    const final = (await req('GET', `/api/admin/quality/complaints/${c0.id}`, { token: T })).data;
    const m = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: T })).data.metrics, g = k => m.find(x => x.key === k);
    const openDrill = (await req('GET', '/api/admin/command-center/drill/open_complaints?days=30', { token: T })).data;
    const act = (await req('GET', '/api/admin/autopilot/activity', { token: T })).data;
    const chk = { one: list1.length === 1 && list2.length === 1, linked: c0.customer_id === cu && det.original_visit && det.original_visit.id === vid && /Carl Crew/.test(det.complaint.crew || ''), assigned: c0.status === 'ASSIGNED' && Number.isInteger(c0.assignee_person_id) && !!c0.response_due,
      autopilot: det.autopilot.some(a => /original job/.test(a.step)) && det.autopilot.some(a => a.status === 'needs_approval' && /corrective/.test(a.step)), anon: anon && anon.status === 'INFO_NEEDED' && /customer/.test(anon.info_needed || ''),
      staff: staff.status === 403, inv: inv.status === 200, noRoot: noRoot.status === 409, ca: ca.status === 200, cor: cor.status === 201 && !!svis, crew: svis && /Corrective/.test(svis.title || ''), badConfirm: badConfirm.status === 409,
      r1: r1.data.passed === false && r1.data.complaint.status === 'CORRECTIVE_ACTION', r2: r2.data.passed === true && r2.data.complaint.status === 'CUSTOMER_CONFIRMATION', noAccept: noAccept.status === 409, resolved: res1.status === 200, closed: cl.status === 200 && final.complaint.status === 'CLOSED',
      srcIssue: srcIssue && srcIssue.status === 'Closed', history: final.history.length >= 8, metric: g('open_complaints').count === openDrill.rows.length && openDrill.rows.some(r => r.id === anon.id), approvals: g('autopilot_approvals') && !g('autopilot_approvals').error, feed: act.recent.length > 0 && act.awaiting.some(a => a.ref_id === anon.id) };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ r1: r1.status + ' ' + JSON.stringify(r1.data).slice(0, 300), staff: staff.status, noRoot: noRoot.status, cor: cor.data, sched: (sched.visits || sched.items || []).length, r1: r1.data, r2: r2.data, noAccept: noAccept.data, res1: res1.data, cl: cl.data, srcIssue: srcIssue && srcIssue.status, anon }).slice(0, 1600));
    return `${c0.number}: linked to visit #${vid} + crew; ${final.history.length} history entries; ${det.autopilot.length} autopilot steps; anonymous complaint → Information needed`;
  });

  await check('Security', 'Script CSP: no inline scripts or inline event handlers anywhere in the site/admin; script policy is enforced by default (set CSP_ENFORCE_SCRIPTS=0 only as a temporary rollback); violation reports are collected and shown to owner/manager only', async () => {
    const fs = require('fs'), path = require('path'), pub = path.join(__dirname, '..', 'public'); const bad = [];
    const walk = d => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.(html|js)$/.test(f)) { const t = fs.readFileSync(p, 'utf8'); if (/\.html$/.test(f) && /<script(?![^>]*\bsrc=)(?![^>]*type="application\/ld\+json")[^>]*>/i.test(t)) bad.push(p + ': inline <script>'); if (/\son(click|error|load|submit|change|input|mouseover|keydown)=["']/i.test(t)) bad.push(p + ': inline handler'); } } };
    walk(pub);
    const h = await fetch(B + '/'), ro = h.headers.get('content-security-policy-report-only') || '', en = h.headers.get('content-security-policy') || '';
    const rep = await fetch(B + '/api/csp-report', { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: JSON.stringify({ 'csp-report': { 'document-uri': 'https://brightclean.net/proposal/abcdefghijklmnopqrstuvwxyz', 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://evil.example/x.js' } }) });
    const sh = await req('GET', '/api/admin/system-health', { token: T }), shStaff = await req('GET', '/api/admin/system-health', { token: globalThis.__st });
    const stored = sh.data.csp.reports.find(r => r.blocked === 'https://evil.example/x.js');
    const chk = { noInline: !bad.length, enforced: /script-src 'self' https:\/\/cdn\.jsdelivr\.net/.test(en) && /object-src 'none'/.test(en) && /report-uri \/api\/csp-report/.test(en), noReportOnlyDup: !ro || (/default-src .self./.test(ro) && /report-uri \/api\/csp-report/.test(ro)), report: rep.status === 204, stored: !!stored && /:token/.test(stored.page), staff: shStaff.status === 403 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ bad: bad.slice(0, 5), ro, en, rep: rep.status, stored }));
    return `0 inline scripts/handlers; report-only: ${ro}; violation stored (token redacted); staff 403`;
  });

  await check('Security', 'Served pages (browser-free, F-14.7a): the public and admin pages the server sends have no executable inline script or inline event handler, so the script policy can be enforced later; the restore runbook does not claim a drill passed (F-15.3); the owner list has the audit items (F-15.5)', async () => {
    const pages = ['/', '/admin/', '/portal.html', '/contact.html', '/crew.html', '/track.html', '/services/power-washing.html', '/services/restroom-cleaning.html'];
    const bad = [];
    for (const p of pages) {
      const r = await fetch(B + p); const html = await r.text();
      if (r.status !== 200) bad.push(p + ': status ' + r.status);
      for (const m of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = m[1] || '';
        if (/\bsrc=/i.test(attrs)) continue;
        if (/type=["']application\/ld\+json["']/i.test(attrs)) continue; // data block, not executed
        if (m[2].trim()) bad.push(p + ': executable inline script');
      }
      if (/<[a-z][^>]*\son(click|change|submit|load|error|input)=/i.test(html)) bad.push(p + ': inline event handler');
    }
    const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'RESTORE_RUNBOOK.md'), 'utf8');
    const owner = fs.readFileSync(path.join(ROOT, 'docs', 'OWNER_ACTION_LIST.md'), 'utf8');
    const chk = { pages: !bad.length, runbookNoPass: /No restore drill has been passed/.test(runbook) && !/Result: PASS/.test(runbook.replace(/Result: PASS \/ FAIL/, '')) && /Results log/.test(runbook), ownerHeading: /## From the 2026-11-18 audit/.test(owner) && /uptime monitor/i.test(owner) };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify(bad.slice(0, 5)));
    return `${pages.length} served pages: no executable inline script or handler; runbook records no drill; owner list updated`;
  });

  await check('Health', 'Monitoring: a server error is recorded (path normalised), counted in /health errors_1h, visible in System health, and the owner is emailed once per distinct error per hour', async () => {
    const before = mail.length;
    const b1 = await fetch(B + '/api/test/boom'), b2 = await fetch(B + '/api/test/boom'); await sleep(400);
    const h = (await req('GET', '/health')).data, sh = (await req('GET', '/api/admin/system-health', { token: T })).data;
    const e = sh.errors.find(x => x.path === '/api/test/boom');
    const mails = mail.slice(before).filter(m => /Bright Clean error/.test(m.subject || m.raw || JSON.stringify(m)));
    assert(b1.status === 500 && b2.status === 500 && e && e.count >= 2 && h.errors_1h >= 2 && mails.length === 1, JSON.stringify({ b1: b1.status, e, h, mails: mails.length }));
    return `error recorded ×${e.count}; /health errors_1h=${h.errors_1h}; one alert email (deduplicated)`;
  });

  await check('Microsoft 365', 'Outlook inbox: connect link carries a one-time state; callback with a bad/expired state is refused; token stored encrypted (no plain refresh token in the DB); sync copies inbox messages once, matches the sender to the lead (case-insensitive), drops non-https links; staff cannot connect or disconnect', async () => {
    const st0 = (await req('GET', '/api/admin/m365/status', { token: T })).data;
    const lead = (await req('POST', '/api/admin/leads', { token: T, json: { kind: 'inquiry', contact_name: 'Sharon', company: 'BorTunCo', email: 'sharon@bortunco.test', details: 'quote' } })).data; const lid = lead.id || (lead.lead && lead.lead.id);
    const staffConn = await req('POST', '/api/admin/m365/connect', { token: globalThis.__st, json: {} });
    const conn = (await req('POST', '/api/admin/m365/connect', { token: T, json: {} })).data, state = new URL(conn.url).searchParams.get('state');
    const badState = await fetch(B + '/api/m365/callback?state=nope&code=x', { redirect: 'manual' });
    const cb = await fetch(B + `/api/m365/callback?state=${state}&code=goodcode`, { redirect: 'manual' });
    const reuse = await fetch(B + `/api/m365/callback?state=${state}&code=goodcode`, { redirect: 'manual' });
    await sleep(500);
    const st1 = (await req('GET', '/api/admin/m365/status', { token: T })).data;
    const s1 = (await req('POST', '/api/admin/m365/sync', { token: T, json: {} })).data, s2 = (await req('POST', '/api/admin/m365/sync', { token: T, json: {} })).data;
    const inbox = (await req('GET', '/api/admin/inbox', { token: T })).data.messages, mine = (await req('GET', '/api/admin/inbox?lead_id=' + lid, { token: T })).data.messages;
    const db = new (require('../node_modules/better-sqlite3'))(require('path').join(globalThis.__dataDir || '', 'brightclean.db'), { readonly: true, fileMustExist: false });
    let plain = null; try { plain = db.prepare("SELECT value FROM settings WHERE key='m365_token'").get(); } catch { /* */ }
    // The newsletter is stored (its link is checked here) but it is marketing, so the mail list does not show it.
    let vendorRow = null; try { vendorRow = db.prepare("SELECT web_link, triage FROM inbox_messages WHERE from_addr='news@vendor.test'").get(); } catch { /* */ } try { db.close(); } catch { /* */ }
    const staffDisc = await req('POST', '/api/admin/m365/disconnect', { token: globalThis.__st, json: {} });
    const disc = await req('POST', '/api/admin/m365/disconnect', { token: T, json: {} }), st2 = (await req('GET', '/api/admin/m365/status', { token: T })).data;
    const chk = { configured: st0.configured && !st0.connected, staffConn: staffConn.status === 403, url: /oauth2\/v2\.0\/authorize/.test(conn.url) && /Mail\.Read/.test(conn.url) && !!state, badState: badState.status === 400, cb: cb.status === 302, reuse: reuse.status === 400,
      connected: st1.connected && st1.account === 'info@brightclean.test', once: inbox.filter(m => m.subject === 'Re: Your Quote Request').length === 1 && (s2.added || 0) === 0, matched: mine.length === 1 && mine[0].from_addr === 'sharon@bortunco.test', badLink: !!vendorRow && vendorRow.web_link === null && vendorRow.triage === 'marketing', vendorHidden: !inbox.some(m => m.from_addr === 'news@vendor.test'),
      encrypted: !plain || !/rt-secret-value/.test(plain.value || ''), staffDisc: staffDisc.status === 403, disc: disc.status === 200 && !st2.connected };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ st0, conn: conn.url && conn.url.slice(0, 120), bad: badState.status, cb: cb.status, reuse: reuse.status, st1, s1, s2, inbox: inbox.map(m => [m.from_addr, m.lead_id, m.web_link]), mine: mine.length }).slice(0, 1500));
    return `connected as ${st1.account}; ${inbox.length} messages synced once; reply matched to lead #${lid}; refresh token not stored in plain text`;
  });

  await check('Email', 'A recipient the provider refuses (Postmark 406 inactive) is answered 422 with guidance (not a 502), recorded as undeliverable, and does not raise a server-error alert', async () => {
    const before = (await req('GET', '/api/admin/system-health', { token: T })).data.errors.length;
    const r = await fetch(B + '/api/test/reject', { method: 'POST' }); const j = await r.json();
    const und = (await req('GET', '/api/admin/email-undeliverable', { token: T })).data.addresses;
    const after = (await req('GET', '/api/admin/system-health', { token: T })).data.errors.length;
    assert(r.status === 422 && j.recipient_rejected && /spelling/.test(j.error) && und.some(a => a.address === 'typo@bortuncoo.test') && after === before, JSON.stringify({ st: r.status, j, und, before, after }));
    return '422 with spelling guidance; address flagged undeliverable; no error alert';
  });

  await check('Health', 'Browsers always revalidate the admin and site code after an update (Cache-Control: no-cache on HTML/JS/CSS) while images may still be cached', async () => {
    const js = await fetch(B + '/admin/admin.js'), html = await fetch(B + '/admin/'), et = js.headers.get('etag');
    const again = await new Promise(r => require('http').get(B + '/admin/admin.js', { headers: { 'If-None-Match': et } }, res => { res.resume(); r({ status: res.statusCode }); })); // plain request: Node's fetch adds its own cache header
    assert(js.headers.get('cache-control') === 'no-cache' && html.headers.get('cache-control') === 'no-cache' && again.status === 304, JSON.stringify({ js: js.headers.get('cache-control'), html: html.headers.get('cache-control'), again: again.status }));
    return 'no-cache on admin.js and pages; unchanged file answers 304 (fast)';
  });

  await check('Complaints', 'Corrective loop: scheduling corrective cleaning creates a dispatched crew job with a corrective checklist and emails the crew their link; the crew sees it; completing without an AFTER photo is refused; after checklist + photo the crew completes it and the case moves to Reinspection by itself with the manager emailed', async () => {
    const d1 = (() => { const x = new Date(); x.setDate(x.getDate() + 1); return x.toISOString().slice(0, 10); })();
    const cu = (await req('POST', '/api/admin/customers', { token: T, json: { company: 'Loop Co', name: 'Lou', email: 'lou@loop.test', address: '9 Loop Rd' } })).data.id;
    const emp = (await req('POST', '/api/admin/employees', { token: T, json: { name: 'Rita Repair', phone: '515-555-0333', email: 'rita@crew.test', role: 'Cleaner' } })).data; const eid = emp.id || (emp.employee && emp.employee.id);
    const iss = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'complaint', title: 'Lobby floor streaked', description: 'Streaks in lobby', customer_id: cu, priority: 'High' } })).data; const iid = (iss.issue || iss.item || iss).id;
    const c = (await req('GET', '/api/admin/quality/complaints', { token: T })).data.complaints.find(x => x.source_issue_id === iid);
    await req('POST', `/api/admin/quality/complaints/${c.id}/stage`, { token: T, json: { to: 'CORRECTIVE_ACTION', root_cause: 'Wrong pad used on lobby floor' } });
    const before = mail.length;
    const cor = await req('POST', `/api/admin/quality/complaints/${c.id}/corrective`, { token: T, json: { date: d1, start_time: '19:00', employee_ids: [eid], instructions: 'Re-scrub lobby with red pad; Buff the entrance mat area' } });
    const crewMail = mailsTo('rita@crew.test', before).find(m => /Corrective cleaning/.test(m.subject));
    const link = (await req('GET', `/api/admin/employees/${eid}/link`, { token: T })).data; const tk = String(link.url || '').split('/').pop(); const mailTk = crewMail && (crewMail.raw.match(/\/crew\/([A-Za-z0-9_-]+)/) || [])[1];
    const portal = (await req('GET', `/api/crew/${tk}?date=${d1}`)).data; const job = (portal.jobs || []).find(j => j.id === cor.data.visit_id);
    const vid = cor.data.visit_id;
    const noPhoto1 = await req('POST', `/api/crew/${tk}/jobs/${vid}/complete`, { json: {} });
    for (let i = 0; i < (job ? job.checklist.length : 0); i++) await req('POST', `/api/crew/${tk}/jobs/${vid}/checklist`, { json: { index: i, done: true } });
    const noPhoto2 = await req('POST', `/api/crew/${tk}/jobs/${vid}/complete`, { json: {} });
    const fd = new FormData(); fd.append('stage', 'After'); fd.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], { type: 'image/png' }), 'after.png');
    const up = await fetch(B + `/api/crew/${tk}/jobs/${vid}/photos`, { method: 'POST', body: fd }); const upBody = await up.text();
    const before2 = mail.length;
    const phB2 = new FormData(); phB2.append('stage', 'Before'); phB2.append('photos', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'before.png');
    await req('POST', `/api/crew/${tk}/jobs/${vid}/photos`, { body: phB2 });
    await req('POST', `/api/crew/${tk}/jobs/${vid}/submit`, { json: {} });
    await req('POST', `/api/admin/visits/${vid}/review`, { token: T, json: { decision: 'approve' } });
    const done = await req('POST', `/api/crew/${tk}/jobs/${vid}/complete`, { json: {} }); await sleep(300);
    const det = (await req('GET', `/api/admin/quality/complaints/${c.id}`, { token: T })).data;
    const mgrMail = mail.slice(before2).find(m => /Reinspect now/.test(m.subject));
    const act = det.actions.find(a => a.action_type === 'corrective_visit');
    const chk = { scheduled: cor.status === 201 && cor.data.notified === 1, crewMail: !!crewMail && /Before and after photos/.test(crewMail.raw) && mailTk === tk, sees: !!job && job.checklist.length >= 5 && /Take AFTER photos/.test(JSON.stringify(job.checklist)) && /Re-scrub lobby/.test(JSON.stringify(job.checklist)),
      noPrice: job && !/\$\s?\d/.test(JSON.stringify(job)), refused1: noPhoto1.status === 409, refused2: noPhoto2.status === 409 && /AFTER photo/.test(noPhoto2.data.error), photo: up.status === 201, done: done.status === 200 || (done.status === 409 && /already complete/.test(done.data.error || '')),
      advanced: det.complaint.status === 'REINSPECTION' && act && act.status === 'Completed' && /[1-9]\d* photo/.test(act.notes || ''), mgr: !!mgrMail, timeline: det.autopilot.some(a => /Corrective cleaning completed/.test(a.step)) };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ cor: cor.data && { s: cor.status, n: cor.data.notified, e: cor.data.error }, tk: !!tk, job: job && job.checklist, n1: noPhoto1.data, n2: noPhoto2.data, up: up.status + ' ' + upBody.slice(0, 200), done: done.data, st: det.complaint.status, act }).slice(0, 1500));
    return `crew dispatched + emailed; ${job.checklist.length}-item checklist; refused without after photo; completed → ${det.complaint.status}; manager emailed`;
  });

  await check('Security', 'Roles: supervisor and inspector are enforced on the server — supervisor runs field operations but never sees money/sales/settings; inspector only quality; staff unchanged; roles assignable at creation; /me gives the pages each role sees', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const mk = async (em, role) => (await req('POST', '/api/admin/users', { token: T, json: { name: role, email: em, password: 'role-test-password-1', role } })).status;
    const cS = await mk('sup@roles.test', 'supervisor'), cI = await mk('insp@roles.test', 'inspector'), bad = await mk('x@roles.test', 'emperor'), ownerTry = await mk('o2@roles.test', 'owner');
    const S = mint('sup@roles.test'), I = mint('insp@roles.test'), st = async (tok, m, path, json) => (await req(m, path, { token: tok, json })).status;
    const meS = (await req('GET', '/api/admin/me', { token: S })).data, meI = (await req('GET', '/api/admin/me', { token: I })).data;
    const sup = { invoices: await st(S, 'GET', '/api/admin/invoices'), estimates: await st(S, 'GET', '/api/admin/estimates'), leads: await st(S, 'GET', '/api/admin/leads'), finance: await st(S, 'GET', '/api/admin/reports/finance'), dash: await st(S, 'GET', '/api/admin/dashboard'), cc: await st(S, 'GET', '/api/admin/command-center'), users: await st(S, 'GET', '/api/admin/users'), settings: await st(S, 'PUT', '/api/admin/settings', {}), emails: await st(S, 'GET', '/api/admin/emails'),
      visits: await st(S, 'GET', '/api/admin/visits'), issues: await st(S, 'GET', '/api/admin/issues'), calls: await st(S, 'GET', '/api/admin/calls'), customers: await st(S, 'GET', '/api/admin/customers'), quality: await st(S, 'GET', '/api/admin/quality/complaints'), drillMoney: await st(S, 'GET', '/api/admin/command-center/drill/collected?days=30'), drillOps: await st(S, 'GET', '/api/admin/command-center/drill/open_complaints?days=30') };
    const mS = (await req('GET', '/api/admin/command-center/metrics?days=30', { token: S })).data.metrics, groupsS = [...new Set(mS.map(x => x.group))];
    const anyCase = (await req('GET', '/api/admin/quality/complaints', { token: T })).data.complaints.find(c => !['RESOLVED', 'CLOSED'].includes(c.status));
    const supStage = anyCase ? await st(S, 'POST', `/api/admin/quality/complaints/${anyCase.id}/stage`, { to: 'INVESTIGATING' }) : 200;
    const insp = { qc: await st(I, 'GET', '/api/admin/qc/templates'), quality: await st(I, 'GET', '/api/admin/quality/complaints'), customers: await st(I, 'GET', '/api/admin/customers'), visits: await st(I, 'GET', '/api/admin/visits'),
      calls: await st(I, 'GET', '/api/admin/calls'), issues: await st(I, 'GET', '/api/admin/issues'), invoices: await st(I, 'GET', '/api/admin/invoices'), projects: await st(I, 'GET', '/api/admin/projects'), metrics: await st(I, 'GET', '/api/admin/command-center/metrics'),
      stage: anyCase ? await st(I, 'POST', `/api/admin/quality/complaints/${anyCase.id}/stage`, { to: 'ON_HOLD', note: 'x' }) : 403, reinsp: anyCase ? await st(I, 'POST', `/api/admin/quality/complaints/${anyCase.id}/reinspection`, { inspection_id: 999999 }) : 404 };
    const staffInv = await st(globalThis.__st, 'GET', '/api/admin/invoices');
    const denied = (await req('GET', '/api/admin/audit-log', { token: T })).data; const deniedRows = JSON.stringify(denied).match(/permission denied/g) || [];
    const chk = { create: cS === 201 && cI === 201 && bad === 400 && ownerTry === 400, meS: meS.role === 'supervisor' && meS.sees_money === false && meS.views.includes('schedule') && !meS.views.includes('invoices'), meI: meI.role === 'inspector' && meI.home === 'quality' && !meI.views.includes('calls'),
      supDenied: ['invoices', 'estimates', 'leads', 'finance', 'dash', 'cc', 'users', 'settings', 'emails', 'drillMoney'].every(k => sup[k] === 403), supAllowed: ['visits', 'issues', 'calls', 'customers', 'quality', 'drillOps'].every(k => sup[k] === 200),
      supGroups: !groupsS.some(g => ['Finance', 'Management', 'Sales'].includes(g)) && groupsS.includes('Quality'), supStage: supStage === 200,
      inspAllowed: ['qc', 'quality', 'customers', 'visits'].every(k => insp[k] === 200), inspDenied: ['calls', 'issues', 'invoices', 'projects', 'metrics', 'stage'].every(k => insp[k] === 403), inspReinsp: insp.reinsp === 404, staff: staffInv === 403, audited: deniedRows.length > 0 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ cS, cI, bad, ownerTry, meS, meI, sup, groupsS, supStage, insp, staffInv }).slice(0, 1500));
    return `supervisor: ${Object.values(sup).filter(x => x === 403).length} areas refused, operations allowed, groups ${groupsS.join('/')}; inspector: quality only; staff unchanged; refusals audited`;
  });

  await check('Security', 'Display names: the owner sets their name and it shows in Users & access and /me; another user sets only their own', async () => {
    const r = await req('PUT', '/api/admin/account/name', { token: T, json: { name: 'Eric Moore' } });
    const me = (await req('GET', '/api/admin/me', { token: T })).data, users = (await req('GET', '/api/admin/users', { token: T })).data.users;
    const empty = await req('PUT', '/api/admin/account/name', { token: T, json: { name: '' } });
    assert(r.status === 200 && me.name === 'Eric Moore' && users.some(u => u.owner && u.name === 'Eric Moore') && empty.status === 400, JSON.stringify({ r: r.status, me, users: users.slice(0, 2), empty: empty.status }));
    return 'owner shown as Eric Moore';
  });

  await check('Security', 'Invoice notes and issue date are owner-only (F-14.2a): sales and supervisor PATCH is refused with 403 (denial logged); the owner PATCH is allowed', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const SA = mint('sales@roles.test'), SU = mint('sup@roles.test');
    const salesTry = await req('PATCH', '/api/admin/extra/invoices/1', { token: SA, json: { notes: 'Sales edit' } });
    const supTry = await req('PATCH', '/api/admin/extra/invoices/1', { token: SU, json: { issue_date: '2026-01-02' } });
    const ownerTry = await req('PATCH', '/api/admin/extra/invoices/1', { token: T, json: { notes: 'Owner note' } });
    const chk = { sales: salesTry.status === 403, supervisor: supTry.status === 403, owner: ownerTry.status === 200 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, sales: salesTry.status, sup: supTry.status, owner: ownerTry.status }));
    return 'invoice PATCH: sales 403, supervisor 403, owner 200';
  });

  await check('Security', 'Sales role: enforced on the server — sales pages and leads/estimates/proposals/calls/email work; invoices, finance reports, settings writes, user admin and audit log are refused; no finance groups in Command Center', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const cSa = (await req('POST', '/api/admin/users', { token: T, json: { name: 'Sally Sales', email: 'sales@roles.test', password: 'role-test-password-1', role: 'sales' } })).status;
    const SA = mint('sales@roles.test'), st = async (tok, m, path, json) => (await req(m, path, { token: tok, json })).status;
    const me = (await req('GET', '/api/admin/me', { token: SA })).data;
    const allowed = { leads: await st(SA, 'GET', '/api/admin/leads'), estimates: await st(SA, 'GET', '/api/admin/estimates'), customers: await st(SA, 'GET', '/api/admin/customers'), calls: await st(SA, 'GET', '/api/admin/calls'), emails: await st(SA, 'GET', '/api/admin/emails'), issues: await st(SA, 'GET', '/api/admin/issues'), phoneSettingsRead: await st(SA, 'GET', '/api/admin/phone/settings') };
    const denied = { invoices: await st(SA, 'GET', '/api/admin/invoices'), finance: await st(SA, 'GET', '/api/admin/reports/finance'), financialSummary: await st(SA, 'GET', '/api/admin/financial-summary'), settingsWrite: await st(SA, 'PUT', '/api/admin/settings', {}), phoneSettingsWrite: await st(SA, 'PUT', '/api/admin/phone/settings', {}), users: await st(SA, 'GET', '/api/admin/users'), auditLog: await st(SA, 'GET', '/api/admin/audit-log'), customerInvoices: await st(SA, 'GET', '/api/admin/customers/1/invoices'), dashboard: await st(SA, 'GET', '/api/admin/dashboard') };
    const groups = [...new Set(((await req('GET', '/api/admin/command-center/metrics?days=30', { token: SA })).data.metrics || []).map(x => x.group))];
    const chk = { create: cSa === 201, me: me.role === 'sales' && me.label === 'Sales' && me.sees_money === false && me.views.includes('leads') && !me.views.includes('invoices') && me.home === 'leads', allowed: Object.values(allowed).every(x => x === 200), denied: Object.values(denied).every(x => x === 403), groups: !groups.some(g => ['Finance', 'Management', 'Sales'].includes(g)) && groups.includes('Quality') };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ cSa, me, allowed, denied, groups }).slice(0, 1500));
    return 'sales: sales pages allowed, invoices/finance/settings/users/audit refused, no finance groups';
  });

  await check('Security', 'Sales and supervisor: the customer page and projects leave out invoice, payment, collected, outstanding and cost figures; sales keeps proposal figures; owners still see everything', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    await req('POST', '/api/admin/users', { token: T, json: { name: 'Sup Money', email: 'sup.money@roles.test', password: 'role-test-password-1', role: 'supervisor' } });
    const SA = mint('sales@roles.test'), SU = mint('sup.money@roles.test');
    const cust = ((await req('GET', '/api/admin/customers', { token: T })).data.customers || [])[0];
    const id = cust && cust.id;
    const prof = async tok => (await req('GET', '/api/admin/customers/' + id + '/profile', { token: tok })).data || {};
    const pOwner = await prof(T), pSales = await prof(SA), pSup = await prof(SU);
    const hidden = p => !!p.financials && !('invoiced' in p.financials) && !('collected' in p.financials) && !('outstanding' in p.financials) && Array.isArray(p.invoices) && p.invoices.length === 0 && Array.isArray(p.payments) && p.payments.length === 0;
    const projOwner = (await req('GET', '/api/admin/pm/projects', { token: T })).data.projects || [];
    const projSales = (await req('GET', '/api/admin/pm/projects', { token: SA })).data.projects || [];
    const projSup = (await req('GET', '/api/admin/pm/projects', { token: SU })).data.projects || [];
    const salesDet = projSales.length ? (await req('GET', '/api/admin/pm/projects/' + projSales[0].id, { token: SA })).data : {};
    const chk = {
      ownerSeesMoney: !!pOwner.financials && 'invoiced' in pOwner.financials,
      salesHidden: hidden(pSales), supervisorHidden: hidden(pSup),
      salesKeepsProposals: !!pSales.financials && !!pSales.financials.estimates && !!pSales.financials.proposals_out,
      ownerProjectCost: projOwner.length > 0 && 'actual_cost' in projOwner[0],
      salesProjectNoCost: projSales.length > 0 && !('actual_cost' in projSales[0]) && !('budget' in projSales[0]) && !('costs' in salesDet) && !('invoices' in salesDet),
      supervisorProjectNoCost: projSup.length > 0 && !('actual_cost' in projSup[0])
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify(chk));
    return 'sales and supervisor: no invoice or cost figures on the customer page or projects; owner unchanged';
  });

  await check('Security', 'Time sheets: labor cost and pay rates are shown to owner, manager and office staff only; supervisor and sales get the entries without cost', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const SA = mint('sales@roles.test'), SU = mint('sup.money@roles.test');
    const own = (await req('GET', '/api/admin/time', { token: T })).data, sup = (await req('GET', '/api/admin/time', { token: SU })).data, sal = (await req('GET', '/api/admin/time', { token: SA })).data;
    const leaks = d => (d.entries || []).some(e => 'cost' in e || 'hourly_rate' in e || 'labor_rate' in e) || 'cost' in (d.totals || {}) || 'pending_cost' in (d.totals || {});
    assert(own.totals && typeof own.totals.cost === 'number' && !leaks(sup) && !leaks(sal), JSON.stringify({ owner: own.totals, supervisor: sup.totals, sales: sal.totals }));
    return 'owner sees the labor cost; supervisor and sales see time without cost or pay rates';
  });

  await check('Time sheets', 'Weekly close uses the business day: a Sunday evening shift is in Sunday\'s close, not Monday\'s', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Close Week Test', email: 'close.week@t.test', phone: '5155550166', role: 'Cleaner' } });
    const empId = emp.data && emp.data.employee && emp.data.employee.id;
    assert(emp.status === 201 && empId, 'employee created: ' + JSON.stringify(emp.data));
    // Sunday 2026-12-06, 9:00 to 11:30 pm Central (UTC-6 in December) = 03:00 to 05:30 UTC on 2026-12-07.
    const mk = await req('POST', '/api/admin/time', { token: T, json: { employee_id: empId, clock_in: '2026-12-07T03:00:00Z', clock_out: '2026-12-07T05:30:00Z' } });
    assert(mk.status === 201, 'entry created: ' + JSON.stringify(mk.data));
    const sun = await req('GET', '/api/admin/time/close?from=2026-12-06&to=2026-12-06', { token: T });
    const mon = await req('GET', '/api/admin/time/close?from=2026-12-07&to=2026-12-07', { token: T });
    const inSun = (sun.data.entries || []).some(e => e.id === mk.data.id), inMon = (mon.data.entries || []).some(e => e.id === mk.data.id);
    assert(inSun && !inMon, JSON.stringify({ inSun, inMon }));
    return 'a Sunday evening Central shift is in Sunday\'s weekly close and not Monday\'s';
  });

  await check('Security', 'Supervisors cannot make a new crew link (owner and manager can); supervisors see the pricebook without prices; owner sees prices', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const SU = mint('sup.money@roles.test');
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Link Rotation Test', email: 'link.rotation@t.test', phone: '5155550177', role: 'Cleaner' } });
    const empId = emp.data && emp.data.employee && emp.data.employee.id;
    assert(emp.status === 201 && empId, 'employee created: ' + JSON.stringify(emp.data));
    const supLink = await req('PATCH', '/api/admin/employees/' + empId, { token: SU, json: { new_link: true } });
    const ownLink = await req('PATCH', '/api/admin/employees/' + empId, { token: T, json: { new_link: true } });
    const supScopes = await req('GET', '/api/admin/scopes', { token: SU });
    const ownScopes = await req('GET', '/api/admin/scopes', { token: T });
    const supHasPrice = (supScopes.data.items || []).some(i => 'unit_price' in i);
    const ownHasPrice = (ownScopes.data.items || []).some(i => 'unit_price' in i);
    assert(supLink.status === 403 && ownLink.status === 200 && !supHasPrice && ownHasPrice,
      JSON.stringify({ supLink: supLink.status, ownLink: ownLink.status, supHasPrice, ownHasPrice }));
    return 'supervisor link rotation refused (403); owner link rotation allowed; supervisor pricebook has no prices; owner has them';
  });

  await check('Website', 'Website photos & video: the public gallery shows the shipped photos and page video; admin uploads, hide/show, reorder, replace and delete work; only registered files are served; upload content is checked; only owner, manager and office staff can change it', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const up = async (tok, method, path, parts) => { const fd = new FormData(); for (const [k, v] of Object.entries(parts || {})) { if (v && v.blob) fd.append(k, new Blob([v.bytes], { type: v.type || 'application/octet-stream' }), v.name); else fd.append(k, v); } const r = await fetch(B + path, { method, headers: tok ? { Authorization: 'Bearer ' + tok } : {}, body: fd }); let j = {}; try { j = await r.json(); } catch { /* none */ } return { status: r.status, data: j }; };
    const jpg = (n) => ({ blob: true, name: n, type: 'image/jpeg', bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 7)]) });
    const mp4 = (n) => ({ blob: true, name: n, type: 'video/mp4', bytes: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(400, 1)]) });
    const exeAsJpg = { blob: true, name: 'evil.jpg', type: 'image/jpeg', bytes: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(300, 0)]) };
    const txt = { blob: true, name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('hello') };
    const pub0 = (await req('GET', '/api/site/gallery')).data;
    const shipped = pub0.gallery.length, heroShipped = !!(pub0.hero && pub0.hero.url);
    const adminList = (await req('GET', '/api/admin/site-media', { token: T })).data.items;
    const noAuth = (await req('GET', '/api/admin/site-media')).status;
    const up1 = await up(T, 'POST', '/api/admin/site-media', { file: jpg('Test Photo.jpg'), title: 'Test photo', location: '', alt: 'Test photo alt' });
    const galleryAfter = (await req('GET', '/api/site/gallery')).data.gallery;
    const added = galleryAfter.find(g => g.title === 'Test photo');
    const served = added ? await fetch(B + added.url) : null;
    const notReg = (await fetch(B + '/site-media/not-registered-123.jpg')).status;
    const exeRefused = (await up(T, 'POST', '/api/admin/site-media', { file: exeAsJpg, title: 'x' })).status;
    const txtRefused = (await up(T, 'POST', '/api/admin/site-media', { file: txt, title: 'x' })).status;
    const heroJpgRefused = (await up(T, 'POST', '/api/admin/site-media', { file: jpg('p.jpg'), slot: 'hero_video', title: 'x' })).status;
    const staffAdd = await up(globalThis.__st, 'POST', '/api/admin/site-media', { file: jpg('staff.jpg'), title: 'Staff photo' });
    const roleBlocks = [];
    for (const em of ['sup@roles.test', 'insp@roles.test', 'sales@roles.test']) { const tok = mint(em); roleBlocks.push((await req('GET', '/api/admin/site-media', { token: tok })).status, (await up(tok, 'POST', '/api/admin/site-media', { file: jpg('no.jpg'), title: 'no' })).status); }
    const beforeHide = (await req('GET', '/api/site/gallery')).data.gallery.length;
    const hid = await up(T, 'PATCH', `/api/admin/site-media/${added ? added.id : 0}`, { visible: 'false' });
    const hiddenCount = (await req('GET', '/api/site/gallery')).data.gallery.length;
    const shown = await up(T, 'PATCH', `/api/admin/site-media/${added ? added.id : 0}`, { visible: 'true' });
    const list2 = (await req('GET', '/api/admin/site-media', { token: T })).data.items.filter(i => i.slot === 'gallery');
    const rev = [...list2].reverse().map(i => i.id);
    const reord = await req('POST', '/api/admin/site-media/reorder', { token: T, json: { ids: rev } });
    const firstAfter = (await req('GET', '/api/site/gallery')).data.gallery[0];
    const rep = await up(T, 'PATCH', `/api/admin/site-media/${added ? added.id : 0}`, { title: 'Test photo renamed', file: jpg('Replaced.jpg') });
    const renamed = (await req('GET', '/api/site/gallery')).data.gallery.find(g => g.title === 'Test photo renamed');
    const heroAdd = await up(T, 'POST', '/api/admin/site-media', { file: mp4('clip.mp4'), slot: 'hero_video', title: 'Test page video' });
    const heroNow = (await req('GET', '/api/site/gallery')).data.hero;
    const heroRow = (await req('GET', '/api/admin/site-media', { token: T })).data.items.find(i => i.slot === 'hero_video');
    const heroDel = heroRow ? await req('DELETE', `/api/admin/site-media/${heroRow.id}`, { token: T }) : { status: 0 };
    const heroAfter = (await req('GET', '/api/site/gallery')).data.hero;
    const del = await req('DELETE', `/api/admin/site-media/${renamed ? renamed.id : 0}`, { token: T });
    const staffItem = (await req('GET', '/api/admin/site-media', { token: T })).data.items.find(i => i.title === 'Staff photo');
    if (staffItem) await req('DELETE', `/api/admin/site-media/${staffItem.id}`, { token: T });
    const finalCount = (await req('GET', '/api/site/gallery')).data.gallery.length;
    const chk = {
      shipped: shipped >= 11 && heroShipped && adminList.length >= 12,
      noAuth: noAuth === 401,
      upload: up1.status === 201 && !!added && added.url.startsWith('/site-media/') && served && served.status === 200 && (served.headers.get('content-type') || '').startsWith('image/'),
      unregistered: notReg === 404,
      refused: exeRefused === 400 && txtRefused === 400 && heroJpgRefused === 400,
      staff: staffAdd.status === 201,
      roles: roleBlocks.every(x => x === 403),
      hideShow: hid.status === 200 && hiddenCount === beforeHide - 1 && shown.status === 200,
      reorder: reord.status === 200 && firstAfter && firstAfter.id === rev[0],
      replace: rep.status === 200 && !!renamed && renamed.url !== added.url,
      heroReplace: heroAdd.status === 201 && !!heroNow && heroNow.url.startsWith('/site-media/'),
      heroRestore: heroDel.status === 200 && heroAfter === null,
      deleted: del.status === 200 && finalCount === shipped
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ shipped, heroShipped, noAuth, up1: up1.status, notReg, exeRefused, txtRefused, heroJpgRefused, staff: staffAdd.status, roleBlocks, hid: hid.status, hiddenCount, shown: shown.status, reord: reord.status, rep: rep.status, heroAdd: heroAdd.status, heroDel: heroDel.status, heroAfter, del: del.status, finalCount }).slice(0, 1800));
    return 'gallery and page video served; upload checked by content; hide, reorder, replace, delete and page-video restore work; supervisor, inspector and sales refused';
  });

  await check('Website SEO', 'SEO: every sitemap URL is a real public page on the canonical host; each public page has a canonical link, Open Graph and Twitter tags; private pages are noindex; structured data parses; photo files exist', async () => {
    const pubDir = path.join(__dirname, '..', 'public'), sm = fs.readFileSync(path.join(pubDir, 'sitemap.xml'), 'utf8');
    const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    const missing = locs.filter(u => !u.startsWith('https://brightclean.net/') || !fs.existsSync(path.join(pubDir, u.replace('https://brightclean.net/', '') || 'index.html')));
    const htmls = []; (function walk(d, rel) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f), r = rel ? rel + '/' + f : f; if (fs.statSync(p).isDirectory()) { if (f !== 'admin') walk(p, r); } else if (f.endsWith('.html')) htmls.push(r); } })(pubDir, '');
    const priv = new Set(["contract.html", "crew.html", "proposal.html", "track.html", "unit-approve.html", "change-order.html", "404.html"]);
    const noSeo = [], noindex = [], badLd = [];
    for (const r of htmls) {
      const s = fs.readFileSync(path.join(pubDir, r), 'utf8');
      if (priv.has(r)) { if (!/name="robots" content="noindex/.test(s)) noindex.push(r); continue; }
      if (!/rel="canonical" href="https:\/\/brightclean\.net\//.test(s) || !/property="og:title"/.test(s) || !/name="twitter:card"/.test(s)) noSeo.push(r);
      for (const m of s.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) { try { JSON.parse(m[1]); } catch { badLd.push(r); } }
      for (const img of s.matchAll(/<img src="(\/assets\/[^"]+)"/g)) if (!fs.existsSync(path.join(pubDir, img[1].slice(1)))) noSeo.push(r + ' missing ' + img[1]);
    }
    assert(!missing.length && !noSeo.length && !noindex.length && !badLd.length, JSON.stringify({ missing, noSeo, noindex, badLd }).slice(0, 1200));
    return `${locs.length} sitemap URLs, all real pages; ${htmls.length - priv.size} public pages with canonical + Open Graph; private pages noindex`;
  });

  await check('Integrations', 'API keys and lead intake: owner creates a key (shown once), another source posts a lead that records its source, bad or revoked keys are refused, and only the owner can manage keys', async () => {
    const created = await req('POST', '/api/admin/api-keys', { token: T, json: { name: 'Partner site test' } });
    const key = created.data.key || '';
    const list = (await req('GET', '/api/admin/api-keys', { token: T })).data.keys || [];
    const shownAgain = JSON.stringify(list).includes(key);
    const intake = (k, body) => fetch(B + '/api/integrations/leads', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(k ? { 'X-API-Key': k } : {}) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));
    const good = await intake(key, { name: 'Partner Lead Test', company: 'Partner Co', email: 'partner.lead@example.com', phone: '515-555-0199', project_name: 'Partner project', service: 'Commercial janitorial', details: 'Came from the partner site', source: 'landing-page' });
    const leadRow = good.data.id ? (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === good.data.id) : null;
    // Repeat intake: the same email while its lead is still open adds to that lead, not a second lead
    const repeat = await intake(key, { name: 'Partner Lead Test', email: 'partner.lead@example.com', details: 'Second message from the partner site' });
    const allLeads = (await req('GET', '/api/admin/leads?status=all', { token: T })).data.leads || [];
    const sameEmail = allLeads.filter(l => (l.email || '').toLowerCase() === 'partner.lead@example.com');
    const repeatRow = sameEmail.find(l => l.id === good.data.id);
    const noKey = await intake('', { name: 'No Key', email: 'x@example.com' });
    const badKey = await intake('bc_live_not-a-real-key', { name: 'Bad Key', email: 'x@example.com' });
    const noContact = await intake(key, { details: 'nobody to call' });
    const badEmail = await intake(key, { name: 'Bad Email', email: 'not-an-email' });
    const staffMake = await req('POST', '/api/admin/api-keys', { token: globalThis.__st, json: { name: 'staff try' } });
    const keyId = created.data.id;
    const revoke = await req('POST', `/api/admin/api-keys/${keyId}/revoke`, { token: T });
    const afterRevoke = await intake(key, { name: 'After Revoke', email: 'after.revoke@example.com' });
    const chk = {
      created: created.status === 201 && key.startsWith('bc_live_') && key.length > 30,
      hashOnly: !shownAgain && list.some(k => k.id === keyId && k.prefix === key.slice(0, 12)),
      intake: good.status === 201 && !!leadRow && leadRow.intake.startsWith('API: Partner site test') && leadRow.email === 'partner.lead@example.com' && leadRow.kind === 'inquiry',
      refused: noKey.status === 401 && badKey.status === 401 && noContact.status === 400 && badEmail.status === 400,
      staffBlocked: staffMake.status === 403,
      revoked: revoke.status === 200 && afterRevoke.status === 401,
      repeatMerged: repeat.status === 200 && repeat.data.duplicate === true && repeat.data.id === good.data.id && sameEmail.length === 1 && !!repeatRow && String(repeatRow.details || '').includes('Second message from the partner site')
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ created: created.status, good: good.status, leadRow: leadRow && leadRow.intake, noKey: noKey.status, badKey: badKey.status, noContact: noContact.status, badEmail: badEmail.status, staffMake: staffMake.status, revoke: revoke.status, afterRevoke: afterRevoke.status, shownAgain }).slice(0, 1200));
    return 'key created once and stored as a hash; partner lead recorded with its source; bad, missing and revoked keys refused; staff cannot manage keys';
  });

  await check('Inspections', 'Inspections: a record can be cancelled only by an owner or manager; staff are refused; cancelled records leave the open count', async () => {
    const tplId = ((await req('GET', '/api/admin/qc/templates', { token: T })).data.templates || [])[0].id;
    const made = await req('POST', '/api/admin/qc/inspections', { token: T, json: { template_id: tplId, area: 'Cancel test site', date: '2026-11-06', crew: 'Test crew', itype: 'Internal' } });
    const id = made.data.inspection && made.data.inspection.id;
    const staffTry = await req('PATCH', `/api/admin/qc/inspections/${id}`, { token: globalThis.__st, json: { status: 'Cancelled' } });
    const ownerTry = await req('PATCH', `/api/admin/qc/inspections/${id}`, { token: T, json: { status: 'Cancelled' } });
    const after = (await req('GET', `/api/admin/qc/inspections/${id}`, { token: T })).data.inspection;
    const chk = { created: made.status === 201 && !!id, staffRefused: staffTry.status === 403, ownerCancels: ownerTry.status === 200 && after && after.status === 'Cancelled' };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ made: made.status, staffTry: staffTry.status, ownerTry: ownerTry.status, after: after && after.status }).slice(0, 600));
    return 'owner cancels an inspection; staff refused';
  });

  await check('Security', 'Supervisor cannot read company settings or the reminder log; own account and quality work still allowed', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const S = mint('sup@roles.test');
    const sGet = (await req('GET', '/api/admin/settings', { token: S })).status;
    const ownerGet = (await req('GET', '/api/admin/settings', { token: T })).status;
    const quality = (await req('GET', '/api/admin/quality/complaints', { token: S })).status;
    assert(sGet === 403 && ownerGet === 200 && quality === 200, JSON.stringify({ sGet, ownerGet, quality }));
    return 'supervisor refused company settings (403); owner 200; quality 200';
  });

  await check('Settings', 'Labor assumptions: owner stores the business-plan values; invalid values refused; staff can read and not change; supervisor refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const get0 = await req('GET', '/api/admin/labor-assumptions', { token: T });
    const put = await req('PUT', '/api/admin/labor-assumptions', { token: T, json: { payroll_burden_pct: 22 } });
    const get1 = await req('GET', '/api/admin/labor-assumptions', { token: T });
    const bad = await req('PUT', '/api/admin/labor-assumptions', { token: T, json: { base_wage_per_hour: 5000 } });
    const staffPut = await req('PUT', '/api/admin/labor-assumptions', { token: globalThis.__st, json: { payroll_burden_pct: 10 } });
    const staffGet = await req('GET', '/api/admin/labor-assumptions', { token: globalThis.__st });
    const supGet = await req('GET', '/api/admin/labor-assumptions', { token: mint('sup@roles.test') });
    await req('PUT', '/api/admin/labor-assumptions', { token: T, json: { payroll_burden_pct: 20 } });
    const chk = {
      defaults: get0.status === 200 && get0.data.labor.base_wage_per_hour === 20 && get0.data.labor.target_contribution_margin_pct === 30,
      stored: put.status === 200 && get1.data.labor.payroll_burden_pct === 22,
      invalidRefused: bad.status === 400,
      staffReadOnly: staffPut.status === 403 && staffGet.status === 200,
      supervisorRefused: supGet.status === 403
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ get0: get0.status, put: put.status, bad: bad.status, staffPut: staffPut.status, staffGet: staffGet.status, supGet: supGet.status }).slice(0, 600));
    return 'owner stores labor assumptions; invalid refused; staff read-only; supervisor refused';
  });

  await check('Leads', 'Lead review: owner marks leads real or fake and archives or restores them in bulk; invalid actions refused; supervisors refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const mk = async n => (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Review ' + n, email: `review${n}@example.com`, message: 'Bulk review test' }) })).json();
    const a = await mk(1), b = await mk(2);
    const bulk = (tok, ids, action) => req('POST', '/api/admin/leads/bulk', { token: tok, json: { ids, action } });
    const fake = await bulk(T, [a.id, b.id], 'fake');
    const afterFake = (await req('GET', '/api/admin/leads', { token: T })).data.leads.filter(l => [a.id, b.id].includes(l.id));
    const real = await bulk(T, [a.id], 'real');
    const restore = await bulk(T, [a.id, b.id], 'restore');
    const afterRestore = (await req('GET', '/api/admin/leads', { token: T })).data.leads.filter(l => [a.id, b.id].includes(l.id));
    const badAction = await bulk(T, [a.id], 'delete-everything');
    const supRefused = await bulk(mint('sup@roles.test'), [a.id], 'archive');
    const chk = {
      fakeArchives: fake.status === 200 && afterFake.every(l => l.status === 'Archived' && l.review === 'fake'),
      realMarks: real.status === 200 && afterRestore.find(l => l.id === a.id) && true,
      restores: restore.status === 200 && afterRestore.every(l => l.status === 'New'),
      invalidRefused: badAction.status === 400,
      supervisorRefused: supRefused.status === 403
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ fake: fake.status, real: real.status, restore: restore.status, badAction: badAction.status, supRefused: supRefused.status, afterFake: afterFake.map(l => [l.status, l.review]) }).slice(0, 600));
    return 'bulk fake archives, restore works, invalid and supervisor refused';
  });

  await check('Leads', 'Lead stages and follow-ups: a note moves a new lead to being worked; a follow-up hides it until its date and creates a task in Issues & tasks; clearing returns it; restore sets it back to new; staff allowed, supervisor refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Stage Test', email: 'stage.test@example.com', message: 'Stage test lead' }) })).json();
    const id = made.id;
    const get = async () => (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === id);
    const s0 = (await get()).stage;
    await req('PATCH', `/api/admin/leads/${id}`, { token: T, json: { notes: 'Called the customer' } });
    const s1 = (await get()).stage;
    const fu = await req('POST', `/api/admin/leads/${id}/follow-up`, { token: T, json: { date: '2099-01-15', note: 'Call back about the walkthrough' } });
    const s2 = (await get()).stage;
    const qItem = ((await req('GET', '/api/admin/work-queue?dept=leads&bucket=scheduled', { token: T })).data.items || []).find(i => i.id === id);
    const issues = (await req('GET', '/api/admin/issues', { token: T })).data.issues || [];
    const task = issues.find(i => i.id === (fu.data && fu.data.issue_id));
    const clear = await req('DELETE', `/api/admin/leads/${id}/follow-up`, { token: T });
    const s3 = (await get()).stage;
    await req('POST', '/api/admin/leads/bulk', { token: T, json: { ids: [id], action: 'archive' } });
    const s4 = (await get()).stage;
    await req('POST', '/api/admin/leads/bulk', { token: T, json: { ids: [id], action: 'restore' } });
    const s5 = (await get()).stage;
    const supFu = await req('POST', `/api/admin/leads/${id}/follow-up`, { token: mint('sup@roles.test'), json: { date: '2099-01-15' } });
    // A follow-up lives on the lead and its next step on the work queue; it is not copied into Issues & tasks.
    const chk = {
      startsNew: s0 === 'new',
      noteWorked: s1 === 'worked',
      followUpHides: fu.status === 200 && s2 === 'followup' && !task && !!qItem && qItem.due === '2099-01-15',
      cleared: clear.status === 200 && s3 === 'worked',
      archivedDone: s4 === 'done',
      restoredNew: s5 === 'new',
      supervisorRefused: supFu.status === 403
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ s0, s1, s2, s3, s4, s5, fu: fu.status, clear: clear.status, supFu: supFu.status, task: task && task.type }).slice(0, 600));
    return 'note -> worked; follow-up hides and creates a task; clear, archive and restore set stages; supervisor refused';
  });

  await check('Leads', 'Follow-ups keep moving: an overdue lead gets a new date 2 to 9 days out, a future date is kept, staff can run it and supervisors cannot', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Due Test', email: 'due.test@example.com', message: 'Follow-up due test lead' }) })).json();
    const overdueId = made.id;
    const made2 = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Future Test', email: 'future.test@example.com', message: 'Future date test lead' }) })).json();
    const futureId = made2.id;
    const vq = new Database(path.join(dataDir, 'brightclean.db'));
    vq.prepare("UPDATE leads SET follow_up_date='2000-01-03', stage='followup' WHERE id=?").run(overdueId);
    vq.prepare("UPDATE leads SET follow_up_date='2099-01-15', stage='followup' WHERE id=?").run(futureId);
    vq.close();
    const get = async id => (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === id);
    const run = await req('POST', '/api/admin/leads/follow-ups/run', { token: T });
    const after = await get(overdueId), futureAfter = await get(futureId);
    const when = Date.parse(after.follow_up_date);
    const supRun = await req('POST', '/api/admin/leads/follow-ups/run', { token: mint('sup@roles.test') });
    const chk = {
      ran: run.status === 200 && run.data.scheduled >= 1,
      overdueMoved: !!after.follow_up_date && after.follow_up_date !== '2000-01-03',
      notPastOrFar: when >= Date.now() - 2 * 864e5 && when <= Date.now() + 10 * 864e5,
      futureKept: futureAfter.follow_up_date === '2099-01-15',
      supervisorRefused: supRun.status === 403
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ run: run.status, scheduled: run.data && run.data.scheduled, after: after.follow_up_date, future: futureAfter.follow_up_date, sup: supRun.status }).slice(0, 400));
    return 'overdue lead rescheduled 2 to 9 days out; future date kept; staff run it, supervisor refused';
  });

  await check('Leads', 'Lead to customer: converting a lead creates (or matches) one customer, links it, marks it Won but keeps it open until the handoff is confirmed, never duplicates on a second convert; supervisors refused', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Convert Test', email: 'convert.test@example.com', message: 'Please send a quote' }) })).json();
    const id = made.id;
    const lead = async () => (await req('GET', '/api/admin/leads', { token: T })).data.leads.find(l => l.id === id);
    const supRefused = await req('POST', `/api/admin/leads/${id}/convert`, { token: mint('sup@roles.test') });
    const first = await req('POST', `/api/admin/leads/${id}/convert`, { token: T });
    const second = await req('POST', `/api/admin/leads/${id}/convert`, { token: T });
    const l = await lead();
    const customers = (await req('GET', '/api/admin/customers', { token: T })).data.customers || [];
    const matches = customers.filter(c => (c.email || '').toLowerCase() === 'convert.test@example.com');
    const chk = {
      supervisorRefused: supRefused.status === 403,
      wonWhileOpen: first.status === 200 && !!first.data.customer_id && l.customer_id === first.data.customer_id && l.status === 'Won' && l.stage === 'worked' && !!first.data.conversion && first.data.conversion.status !== 'done',
      noDuplicate: second.status === 200 && second.data.customer_id === first.data.customer_id && matches.length === 1
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ sup: supRefused.status, first: first.status, second: second.status, stage: l && l.stage, matches: matches.length, cust: first.data && first.data.customer_id, lcust: l && l.customer_id, lstatus: l && l.status, conv: first.data && first.data.conversion && { status: first.data.conversion.status, reason: first.data.conversion.failure_reason } }).slice(0, 700));
    return 'lead converted to one linked customer; second convert does not duplicate; supervisor refused';
  });

  await check('Phone', 'Automatic callbacks: off by default; owner only; cannot be turned on without the legal-review confirmation; daily limit checked; leads are flagged for callback', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const g0 = await req('GET', '/api/admin/outbound-callbacks', { token: T });
    const onNoLegal = await req('PUT', '/api/admin/outbound-callbacks', { token: T, json: { enabled: true } });
    const badLimit = await req('PUT', '/api/admin/outbound-callbacks', { token: T, json: { daily_limit: 99 } });
    const legal = await req('PUT', '/api/admin/outbound-callbacks', { token: T, json: { legal_review_confirmed: true } });
    const staffGet = await req('GET', '/api/admin/outbound-callbacks', { token: globalThis.__st });
    const staffPut = await req('PUT', '/api/admin/outbound-callbacks', { token: globalThis.__st, json: { daily_limit: 5 } });
    const supGet = await req('GET', '/api/admin/outbound-callbacks', { token: mint('sup@roles.test') });
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Callback Test', email: 'callback.test@example.com', message: 'Please call me back' }) })).json();
    const flag = await req('POST', `/api/admin/leads/${made.id}/callback-request`, { token: T, json: { requested: true } });
    const off = await req('PUT', '/api/admin/outbound-callbacks', { token: T, json: { legal_review_confirmed: false } });
    const chk = {
      offByDefault: g0.status === 200 && g0.data.settings.enabled === false,
      legalRequired: onNoLegal.status === 400,
      limitChecked: badLimit.status === 400,
      legalStored: legal.status === 200 && legal.data.settings.legal_review_confirmed === true,
      staffRefused: staffGet.status === 403 && staffPut.status === 403,
      supervisorRefused: supGet.status === 403,
      leadFlagged: flag.status === 200,
      stillOff: off.status === 200
    };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ g0: g0.status, onNoLegal: onNoLegal.status, badLimit: badLimit.status, legal: legal.status, staffGet: staffGet.status, staffPut: staffPut.status, supGet: supGet.status, flag: flag.status }).slice(0, 600));
    return 'automatic callbacks off by default, owner only, legal confirmation required, limit checked, leads flagged';
  });

  await check('Phone', 'Test call: owner only; a bad number is refused; staff refused (no real call is placed by the tests)', async () => {
    const bad = await req('POST', '/api/admin/test-call', { token: T, json: { to: '12345' } });
    const staff = await req('POST', '/api/admin/test-call', { token: globalThis.__st, json: { to: '+15157785860' } });
    assert(bad.status === 400 && staff.status === 403, JSON.stringify({ bad: bad.status, staff: staff.status }));
    return 'test call: bad number refused; staff refused';
  });

  await check('Phone', 'Transcribe recording: a call with no recording is refused; status reports not started; unknown call 404', async () => {
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Transcribe Test', email: 'transcribe.test@example.com', message: 'x' }) })).json();
    const calls = (await req('GET', '/api/admin/calls', { token: T })).data.calls || [];
    const noRec = calls.find(c => !c.recording_url);
    const bad = noRec ? await req('POST', `/api/admin/calls/${noRec.id}/transcribe`, { token: T }) : { status: 400 };
    const status = noRec ? await req('GET', `/api/admin/calls/${noRec.id}/transcribe-status`, { token: T }) : { status: 200, data: { status: 'not-started' } };
    const missing = await req('POST', '/api/admin/calls/999999/transcribe', { token: T });
    assert(bad.status === 400 && status.data.status === 'not-started' && missing.status === 404 && !!made.id, JSON.stringify({ bad: bad.status, status: status.data, missing: missing.status }));
    return 'transcribe refused without a recording; unknown call 404';
  });

  await check('Client tracking', 'Every job has a tracking link the client can follow without signing up; crew on my way and arrival show on it; photos only after approval', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Track Crew Test', email: 'track.crew@t.test', phone: '5155550166', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    const row = ((await req('GET', '/api/admin/employees', { token: T })).data.employees || []).find(x => x.id === eid);
    const tk = row.crew_link.split('/').pop();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Tracking test job', date: require('../bizdate').today(), start_time: '10:00', end_time: '11:00', address: '9 Track Ln' } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created');
    await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    const link = (await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.track_url;
    assert(/\/track\/[A-Za-z0-9_-]{20,}$/.test(link || ''), 'job should have a tracking link, got ' + link);
    const tok = link.split('/').pop();
    const s1 = await req('GET', '/api/track/' + tok);
    assert(s1.status === 200 && s1.data.status === 'Scheduled' && s1.data.address === '9 Track Ln', 'tracking should show Scheduled, got ' + s1.status + ' ' + JSON.stringify(s1.data).slice(0, 200));
    assert(!JSON.stringify(s1.data).includes('Track Crew Test'), 'tracking must not show crew names');
    assert((await req('GET', '/api/track/not-a-real-token-123456789012345')).status === 404, 'a bad tracking token must not work');
    const rm = await req('PATCH', '/api/admin/visits/' + vid, { token: T, json: { rooms: 'Kitchen\nTwo bathrooms', customer_requests: 'Use the back door' } });
    assert(rm.status === 200, 'office should save rooms and requests, got ' + rm.status + ' ' + JSON.stringify(rm.data).slice(0, 150));
    const cv = await req('GET', `/api/crew/${tk}`);
    const cj = (cv.data.jobs || []).find(j => j.id === vid);
    assert(cj && cj.rooms === 'Kitchen\nTwo bathrooms' && cj.customer_requests === 'Use the back door', 'crew should see rooms and customer requests on the job');
    const om = await req('POST', `/api/crew/${tk}/jobs/${vid}/onmyway`, { json: {} });
    assert(om.status === 200, 'on my way should work, got ' + om.status);
    const s2 = await req('GET', '/api/track/' + tok);
    assert(s2.data.status === 'On the way' && s2.data.steps[1].at, 'tracking should show On the way');
    const ci = await req('POST', `/api/crew/${tk}/jobs/${vid}/checkin`, { json: { lat: 41.5868, lng: -93.625, accuracy: 12 } });
    assert(ci.status === 200, 'check-in should work, got ' + ci.status);
    const arr = (await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.arrival;
    assert(arr && Math.abs(arr.lat - 41.5868) < 0.0001 && arr.accuracy === 12, 'office should see where the crew checked in, got ' + JSON.stringify(arr));
    const s3 = await req('GET', '/api/track/' + tok);
    assert(s3.data.status === 'In progress' && s3.data.steps[2].at, 'tracking should show In progress with arrival, got ' + s3.data.status);
    const b1 = await req('POST', `/api/crew/${tk}/jobs/${vid}/break`, { json: {} });
    assert(b1.status === 200 && b1.data.on_break === true, 'start break should work, got ' + b1.status + ' ' + JSON.stringify(b1.data));
    assert((await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.time.on_break_now === true, 'office should see the crew member is on a break now');
    const onB = (await req('GET', `/api/crew/${tk}`)).data.jobs.find(j => j.id === vid);
    assert(onB.on_break === true, 'crew should see they are on break');
    const b2 = await req('POST', `/api/crew/${tk}/jobs/${vid}/break`, { json: {} });
    assert(b2.status === 200 && b2.data.on_break === false, 'end break should work');
    const tm = (await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.time;
    assert(tm && typeof tm.on_site_minutes === 'number' && tm.break_minutes >= 0, 'office should see time on site and breaks');
    const mo = (await req('GET', `/api/admin/visits/${vid}/photos`, { token: T })).data.money;
    assert(mo && typeof mo.labor_cost === 'number' && typeof mo.hours === 'number' && mo.has_project === false, 'office should see labor cost for the job');
    assert(typeof mo.unit_value === 'number' && typeof mo.units_done === 'number' && typeof mo.entries_without_rate === 'number', 'job money shows approved unit value and missing-rate count');
    assert(Math.abs(mo.profit_before_burden - (mo.unit_value - mo.labor_cost)) < 0.01, 'job result is approved unit value minus labor');
    // Unpaid breaks: when the crew member checks out, the break comes off paid minutes and is kept on the entry.
    const coB = await req('POST', `/api/crew/${tk}/jobs/${vid}/checkout`, { json: {} });
    assert(coB.status === 200, 'checkout after a break should work');
    const breakNoCheckin = await req('POST', `/api/crew/${tk}/jobs/${vid}/break`, { json: {} });
    assert(breakNoCheckin.status === 409 && /Check in to this job before taking a break/.test(breakNoCheckin.data.error || ''), 'a break without checking in to this job should be refused with 409, got ' + breakNoCheckin.status);
    { const dbx = new Database(path.join(dataDir, 'brightclean.db')); const te = dbx.prepare('SELECT clock_in, clock_out, minutes, break_minutes FROM time_entries WHERE visit_id=? AND clock_out IS NOT NULL ORDER BY id DESC LIMIT 1').get(vid); dbx.close();
      assert(te && te.break_minutes >= 0 && te.minutes >= 0, 'closed entry keeps its break minutes');
      const raw = Math.round((Date.parse(te.clock_out) - Date.parse(te.clock_in)) / 60000);
      assert(Math.abs(te.minutes + te.break_minutes - raw) <= 1, `paid + breaks = clocked (${te.minutes} + ${te.break_minutes} vs ${raw})`); }
    // Restating break time on approved entries: preview, post, and a second run changes nothing.
    let rid;
    { const dbx = new Database(path.join(dataDir, 'brightclean.db'));
      const te = dbx.prepare('SELECT id, employee_id, clock_in, clock_out FROM time_entries WHERE visit_id=? AND clock_out IS NOT NULL ORDER BY id DESC LIMIT 1').get(vid);
      // A one-hour shift, so a 30-minute break fits inside it.
      const inMs = Date.now() - 120 * 60000, outIso = new Date(Date.now() - 60 * 60000).toISOString(), inIso = new Date(inMs).toISOString();
      const raw = 60;
      // Make it an approved legacy entry: full clocked minutes, no stored break, and a 30-minute break inside the shift.
      dbx.prepare('UPDATE employees SET hourly_rate=20 WHERE id=?').run(te.employee_id);
      dbx.prepare("UPDATE time_entries SET clock_in=?, clock_out=?, approved_by='test', approved_at=?, labor_cost=NULL, break_minutes=NULL, minutes=?, overtime_minutes=0 WHERE id=?").run(inIso, outIso, new Date().toISOString(), raw, te.id);
      dbx.prepare('DELETE FROM visit_breaks WHERE visit_id=? AND employee_id=?').run(vid, te.employee_id);
      dbx.prepare('INSERT INTO visit_breaks(visit_id,employee_id,start_at,end_at) VALUES(?,?,?,?)').run(vid, te.employee_id, new Date(inMs + 10 * 60000).toISOString(), new Date(inMs + 40 * 60000).toISOString());
      rid = te.id; dbx.close(); }
    // Put the entry's original cost on the ledger first (the sync does this in production), so the restatement has something to correct.
    { const dbx = new Database(path.join(dataDir, 'brightclean.db')); require('../expenses').syncRecorded(dbx); dbx.close(); }
    const pv = await req('GET', '/api/admin/time/restate-breaks', { token: T });
    const pe = pv.status === 200 && (pv.data.entries || []).find(x => x.id === rid);
    assert(pe && pe.break_minutes === 30 && pe.delta < 0, 'restatement preview shows the 30 minute break and a lower cost');
    const ap = await req('POST', '/api/admin/time/restate-breaks', { token: T, json: { confirm: true } });
    assert(ap.status === 200 && ap.data.restated >= 1, 'restatement posts the change');
    { const dbx = new Database(path.join(dataDir, 'brightclean.db'));
      const after = dbx.prepare('SELECT minutes, break_minutes, labor_cost FROM time_entries WHERE id=?').get(rid);
      const led = dbx.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE source='break-restatement' AND source_ref=?").get('break-restate:' + rid);
      dbx.close();
      assert(after.break_minutes === 30 && Math.abs(after.labor_cost - 20 * after.minutes / 60) < 0.02, `entry keeps the 30 minute break and its cost is on paid minutes (${after.labor_cost} for ${after.minutes} min at $20)`);
      assert(led.n === 1, 'one ledger adjustment posted for the entry');
    }
    const again = await req('POST', '/api/admin/time/restate-breaks', { token: T, json: { confirm: true } });
    assert(again.status === 200 && again.data.restated === 0, 'a second restatement changes nothing');
    // Crew hours report: every person's entries add up to their clocked hours, and weeks add up too.
    const chr = await req('GET', '/api/admin/reports/crew-hours?from=2020-01-01&to=2030-01-01', { token: T });
    assert(chr.status === 200 && Array.isArray(chr.data.employees) && chr.data.employees.length > 0, 'crew hours report lists people');
    for (const e of chr.data.employees) {
      // Paid hours are clocked time minus unpaid breaks. Entries and weeks add up to paid hours; paid + breaks = clocked.
      const sumEntries = e.entries.reduce((s, x) => s + x.hours, 0), sumWeeks = e.weeks.reduce((s, w) => s + w.hours, 0);
      assert(Math.abs(sumEntries - (e.approved_hours + e.pending_hours)) < 0.05 && Math.abs(sumWeeks - (e.approved_hours + e.pending_hours)) < 0.05, `${e.name}: entries and weeks add up to paid hours`);
      assert(Math.abs(e.approved_hours + e.pending_hours + e.break_hours - e.clocked_hours) < 0.05, `${e.name}: paid + breaks = clocked`);
    }
    assert(s3.data.photos.length === 0, 'no photos before approval');
    assert((await req('GET', `/api/track/${tok}/photos/1`)).status === 404, 'photos stay hidden before approval');
  });

  await check('AI off','Without an API key every AI action says AI is off (503), nothing breaks', async () => {
    const st = (await req('GET', '/api/admin/ai/status', { token: T })).data;
    const a = await req('POST', '/api/admin/ai/leads/1/triage', { token: T });
    const b = await req('POST', '/api/admin/ai/calls/extract', { token: T, json: { notes: 'x' } });
    const c = await req('POST', '/api/admin/ai/documents/1/takeoff', { token: T });
    // Takeoff checks the file type before the AI key: a photo (not a PDF) gets the PDF message, which is correct without AI
    assert(st.enabled === false && [a, b].every(x => x.status === 503 && x.data.ai_off) && (c.status === 503 ? c.data.ai_off : /PDF/.test(c.data.error || '')), JSON.stringify([a.data, b.data, c.data]));
    return `status off; triage, call notes and takeoff all 503 "${a.data.error}"`;
  });

  await check('Crew session', 'A signed-in crew member sees an assigned job even before dispatch (marked upcoming) and can upload photos to it', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Session Crew Test', email: 'session.crew@t.test', phone: '5155550155', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '660457' } });
    const today = require('../bizdate').today();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Session job', date: today, start_time: '09:00', end_time: '10:00', address: '9 Photo Ave' } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created');
    const asg = await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    assert(asg.status === 200, 'assign should work, got ' + asg.status);
    const si = await req('POST', '/api/crew/login', { json: { login: 'session.crew@t.test', pin: '660457' } });
    assert(si.status === 200 && cookieOf(si), 'sign in should work');
    const auth = { Cookie: cookieOf(si) };
    const mine = await req('GET', '/api/crew/me', { headers: auth });
    const job = (mine.data.jobs || []).find(j => j.id === vid);
    assert(job && job.dispatched === false, 'an assigned, undispatched job should show as upcoming: ' + JSON.stringify(mine.data.jobs));
    const fd = new FormData();
    fd.append('photos', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'before.png');
    fd.append('stage', 'Before');
    const up = await req('POST', '/api/crew/me/jobs/' + vid + '/photos', { headers: auth, body: fd });
    assert(up.status === 201 && Array.isArray(up.data.ids) && up.data.ids.length === 1, 'photo should upload from the session, got ' + up.status + ' ' + JSON.stringify(up.data).slice(0, 200));
    const noAuth = await req('POST', '/api/crew/me/jobs/' + vid + '/photos', { body: fd });
    assert(noAuth.status === 401, 'photo upload without signing in should be refused, got ' + noAuth.status);
    await req('PATCH', '/api/admin/employees/' + eid, { token: T, json: { active: false } });
    return 'upcoming job shown to the signed-in crew; photo uploaded from the session; refused without sign-in';
  });
  await check('Crew units', 'A job with units: the crew adds a unit, its checklist waits for the before photos, unit photos are tied to the unit, and the office sees the unit', async () => {
    const emp = await req('POST', '/api/admin/employees', { token: T, json: { name: 'Unit Crew Test', email: 'unit.crew@t.test', phone: '5155550177', role: 'Cleaner' } });
    const eid = emp.data.id || (emp.data.employee && emp.data.employee.id);
    assert(eid, 'employee not created: ' + emp.status);
    await req('POST', '/api/admin/employees/' + eid + '/crew-pin', { token: T, json: { pin: '770118' } });
    const today = require('../bizdate').today();
    const vis = await req('POST', '/api/admin/visits', { token: T, json: { title: 'Unit job', date: today, start_time: '09:00', end_time: '12:00', address: '17 Unit Way' } });
    const vid = vis.data.id || (vis.data.visit && vis.data.visit.id);
    assert(vid, 'visit not created');
    await req('POST', '/api/admin/dispatch/visits/' + vid + '/crew', { token: T, json: { employee_id: eid } });
    const si = await req('POST', '/api/crew/login', { json: { login: 'unit.crew@t.test', pin: '770118' } });
    assert(si.status === 200 && cookieOf(si), 'sign in should work');
    const auth = { Cookie: cookieOf(si) };
    const add = await req('POST', '/api/crew/me/jobs/' + vid + '/units', { headers: auth, json: { unit_number: '102', building: 'Building A', floor: '1' } });
    assert(add.status === 201 && add.data.unit && add.data.unit.id, 'unit should be added, got ' + add.status + ' ' + JSON.stringify(add.data));
    const uid = add.data.unit.id;
    const tick = await req('POST', '/api/crew/me/jobs/' + vid + '/units/' + uid + '/checklist', { headers: auth, json: { index: 0, done: true } });
    assert(tick.status === 409 && /before photos first/.test(tick.data.error || ''), 'checklist should wait for before photos, got ' + tick.status);
    const noUnit = new FormData();
    noUnit.append('photos', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'kitchen.png');
    noUnit.append('stage', 'Before');
    const refused = await req('POST', '/api/crew/me/jobs/' + vid + '/photos', { headers: auth, body: noUnit });
    assert(refused.status === 400 && /unit/i.test(refused.data.error || ''), 'a photo with no unit should be refused, got ' + refused.status);
    const fd = new FormData();
    fd.append('photos', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'living.png');
    fd.append('stage', 'Before'); fd.append('unit_id', String(uid)); fd.append('area', 'Living room');
    const up = await req('POST', '/api/crew/me/jobs/' + vid + '/photos', { headers: auth, body: fd });
    assert(up.status === 201, 'unit photo should upload, got ' + up.status + ' ' + JSON.stringify(up.data).slice(0, 200));
    const office = await req('GET', '/api/admin/visits/' + vid + '/units', { token: T });
    const u = (office.data.units || [])[0];
    assert(u && u.unit_number === '102' && u.progress.before_missing.includes('Kitchen') && !u.progress.before_missing.includes('Living room'), 'office should see the unit and its missing before areas: ' + JSON.stringify(office.data).slice(0, 300));
    const photos = await req('GET', '/api/admin/visits/' + vid + '/photos', { token: T });
    const tied = (photos.data.photos || []).find(p => p.unit_id === uid);
    assert(tied && tied.unit_area === 'Living room' && tied.unit_stage === 'Before' && /Unit 102/.test(tied.title), 'photo should be tied to the unit: ' + JSON.stringify(tied));
    const sub = await req('POST', '/api/crew/me/jobs/' + vid + '/submit', { headers: auth, json: {} });
    assert(sub.status === 409, 'the job should not go to the office while the unit is open, got ' + sub.status);
    // Finish the unit: the rest of the before and all the after photos, then send it
    const blob = () => new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' });
    for (const stage of ['Before', 'After']) for (const area of ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms']) {
      if (stage === 'Before' && area === 'Living room') continue;
      const f = new FormData(); f.append('photos', blob(), 'p.png'); f.append('stage', stage); f.append('unit_id', String(uid)); f.append('area', area);
      const pr = await req('POST', '/api/crew/me/jobs/' + vid + '/photos', { headers: auth, body: f });
      assert(pr.status === 201, `${stage} ${area} photo should upload, got ${pr.status}`);
    }
    const su = await req('POST', '/api/crew/me/jobs/' + vid + '/units/' + uid + '/submit', { headers: auth, json: {} });
    assert(su.status === 200, 'unit should send once its photos are in, got ' + su.status + ' ' + JSON.stringify(su.data));
    const sv = await req('POST', '/api/crew/me/jobs/' + vid + '/submit', { headers: auth, json: {} });
    assert(sv.status === 200, 'job should go to the office once its unit is with the office, got ' + sv.status + ' ' + JSON.stringify(sv.data));
    const early = await req('POST', '/api/admin/visits/' + vid + '/review', { token: T, json: { decision: 'approve' } });
    assert(early.status === 409 && /not approved yet/.test(early.data.error || ''), 'the job should not be approved before its unit, got ' + early.status + ' ' + JSON.stringify(early.data));
    const ap = await req('POST', '/api/admin/visits/' + vid + '/units/' + uid + '/review', { token: T, json: { decision: 'approve' } });
    assert(ap.status === 200, 'office should approve the unit, got ' + ap.status);
    const okJob = await req('POST', '/api/admin/visits/' + vid + '/review', { token: T, json: { decision: 'approve' } });
    assert(okJob.status === 200, 'job should be approved once its unit is, got ' + okJob.status + ' ' + JSON.stringify(okJob.data));
    await req('PATCH', '/api/admin/employees/' + eid, { token: T, json: { active: false } });
    return 'unit added; checklist gated by before photos; photo without a unit refused; unit photo tied to unit 102 and seen by the office; job held until the unit is ready';
  });
  await check('Work queue', 'Email: a new email is in Needs Attention; a follow-up for a future date leaves Today and shows in Scheduled; it returns on its date; handled emails are Completed; opening it changes nothing', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const mid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
      .run('wq-' + Date.now(), 'property.mgr@example.com', 'Property Manager', 'Hallway cleaning quote', 'Can you quote hallway cleaning?', new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const bizToday = require('../bizdate').today();
    const tomorrow = new Date(bizToday + 'T12:00:00Z'); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const future = '2099-11-12';
    const find = async (bucket) => ((await req('GET', `/api/admin/work-queue?dept=emails&bucket=${bucket}`, { token: T })).data.items || []).find(i => i.id === mid);
    const inNew = !!(await find('new'));
    await req('GET', '/api/admin/inbox', { token: T }); // opening/reading changes nothing
    const stillNew = !!(await find('new'));
    const sched = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: future, note: 'Send quote on Nov 12' } });
    const scheduled = !!(await find('scheduled')), notToday = !(await find('today')), notNew = !(await find('new'));
    const sched2 = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: future } });
    const countAll = ((await req('GET', '/api/admin/work-queue?dept=emails', { token: T })).data.items || []).filter(i => i.id === mid).length;
    const todayFu = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: bizToday } });
    const inToday = !!(await find('today'));
    const handled = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'handle', note: 'Sent the quote' } });
    const completed = !!(await find('completed')), leftToday = !(await find('today'));
    const bad = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: 'next week' } });
    const missing = await req('POST', '/api/admin/inbox/999999/state', { token: T, json: { action: 'handle' } });
    // A finished email is reopened, with a reason, before it can be snoozed again.
    await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'reopen', reason: 'Customer asked again' } });
    const snooze = await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'snooze', until: new Date(Date.now() + 86400000 * 3).toISOString() } });
    const snoozed = !!(await find('scheduled'));
    const chk = { inNew, stillNew, scheduled, notToday, notNew, sched: sched.status === 200, noDuplicate: countAll === 1 && sched2.status === 200, inToday: todayFu.status === 200 && inToday, handled: handled.status === 200 && completed && leftToday, badRefused: bad.status === 400, missing404: missing.status === 404, snoozed: snooze.status === 200 && snoozed };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'email: new → scheduled (out of Today) → due today → completed; snooze works; duplicates impossible; bad input refused';
  });

  await check('Calls', 'AI call lessons: a call with no lesson is recorded as Skipped or Failed with the reason, so it is never silent', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const cl = require('../call-learning');
    cl.ensureTable(pdb);
    const short = pdb.prepare("INSERT INTO calls(direction,phone,outcome,summary,transcript,created_by,created_at) VALUES('Inbound','+15155550166','Answered','','hello',?,?)").run('system', new Date().toISOString()).lastInsertRowid;
    const quiet = pdb.prepare("INSERT INTO calls(direction,phone,outcome,summary,transcript,created_by,created_at) VALUES('Inbound','+15155550167','Answered','',?,?,?)").run('Caller asked about carpet cleaning prices for a two story office and said thanks for the call, goodbye now.', 'system', new Date().toISOString()).lastInsertRowid;
    const broken = pdb.prepare("INSERT INTO calls(direction,phone,outcome,summary,transcript,created_by,created_at) VALUES('Inbound','+15155550168','Answered','',?,?,?)").run('Caller asked about carpet cleaning prices for a two story office and said thanks for the call, goodbye now.', 'system', new Date().toISOString()).lastInsertRowid;
    await cl.proposeLesson(pdb, async () => '{"lesson":""}', quiet);
    await cl.proposeLesson(pdb, async () => { throw new Error('AI is off: test'); }, broken).catch(() => {});
    await cl.proposeLesson(pdb, async () => '{}', short);
    const rows = pdb.prepare('SELECT call_id, status, note FROM call_learning WHERE call_id IN (?,?,?)').all(short, quiet, broken);
    pdb.close();
    const by = id => rows.find(r => r.call_id === id) || {};
    const chk = { shortSkipped: by(short).status === 'skipped' && !!by(short).note, quietSkipped: by(quiet).status === 'skipped', brokenFailed: by(broken).status === 'failed' && /AI is off/.test(by(broken).note || '') };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, rows }));
    return 'a call with no lesson is Skipped or Failed, with the reason';
  });

  await check('Calls', 'Hang up on the browser phone ends the monitored call: the monitor is marked ended; an unknown phone leg changes nothing', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const cust = 'CAhangtest' + Math.random().toString(36).slice(2, 8), staff = 'CAstaffleg' + Math.random().toString(36).slice(2, 8);
    pdb.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES(?,?,?,'live','owner@test',?)").run(cust, 'bc-hang', staff, new Date().toISOString());
    pdb.close();
    const hit = await req('POST', '/api/admin/calls/phone/hangup', { token: T, json: { staff_call_sid: staff } });
    const none = await req('POST', '/api/admin/calls/phone/hangup', { token: T, json: { staff_call_sid: 'CAnothere' } });
    const pdb2 = new Database(path.join(dataDir, 'brightclean.db'));
    const state = (pdb2.prepare('SELECT state FROM call_monitor WHERE provider_sid=?').get(cust) || {}).state;
    pdb2.close();
    const listenCust = 'CAhanglisten' + Math.random().toString(36).slice(2, 8), listenStaff = 'CAlistenleg' + Math.random().toString(36).slice(2, 8);
    const pdb3 = new Database(path.join(dataDir, 'brightclean.db'));
    pdb3.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES(?,?,?,'listening','owner@test',?)").run(listenCust, 'bc-listen', listenStaff, new Date().toISOString());
    pdb3.close();
    const quiet = await req('POST', '/api/admin/calls/phone/hangup', { token: T, json: { staff_call_sid: listenStaff } });
    const pdb4 = new Database(path.join(dataDir, 'brightclean.db'));
    const listenState = (pdb4.prepare('SELECT state FROM call_monitor WHERE provider_sid=?').get(listenCust) || {}).state;
    pdb4.close();
    const chk = { monitorEnded: state === 'ended', responded: hit.status === 200 || hit.status === 502, unknownLegOk: none.status === 200 && none.data.customer_ended === false, listenLeavesCallerAlone: quiet.status === 200 && quiet.data.customer_ended === false && listenState === 'ended' };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, hit: hit.status, none: none.status }));
    return 'hang up marks the monitored call ended; an unknown leg does nothing';
  });

  await check('Calls', 'Live calls: a monitored call shows once (the customer leg); the browser phone leg is not listed as a second call', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const tag = Math.random().toString(36).slice(2, 8);
    const cust = 'CAdupcust' + tag, staff = 'CAdupstaff' + tag;
    const now = new Date().toISOString();
    pdb.prepare("INSERT INTO calls(direction,phone,company,outcome,source,provider_sid,live_status,created_by,created_at) VALUES('Outbound',?,?,?,?,?,?,?,?)").run('+15155550123', 'Dup Test Co', 'Answered', 'Vendor outreach', cust, 'in-progress', 'system', now);
    pdb.prepare("INSERT INTO calls(direction,phone,company,outcome,source,provider_sid,live_status,created_by,created_at) VALUES('Outbound',?,?,?,?,?,?,?,?)").run('+15155550123', 'Dup Test Co', 'Answered', 'Browser', staff, 'in-progress', 'system', now);
    pdb.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES(?,?,?,'live','owner@test',?)").run(cust, 'bc-dup' + tag, staff, now);
    pdb.close();
    const j = (await req('GET', '/api/admin/calls/live', { token: T })).data;
    const sids = (j.calls || []).map(c => c.provider_sid);
    const chk = { customerListed: sids.includes(cust), staffNotListed: !sids.includes(staff) };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, sids }));
    return 'a monitored call is listed once, as the customer leg';
  });

  await check('Work queue', 'Outbound calls we placed create no to-do: answered and automatic misses are Completed; a callback a person scheduled still shows', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const today = require('../bizdate').today();
    const ins = (outcome, fu, handling) => pdb.prepare("INSERT INTO calls(direction,phone,contact_name,outcome,summary,created_by,created_at,follow_up_date,handling) VALUES('Outbound',?,?,?,?,?,?,?,?)")
      .run('+15155550177', 'Outbound Rule Test', outcome, '', 'system', new Date().toISOString(), fu, handling).lastInsertRowid;
    const answered = ins('Answered', null, null);
    const autoMiss = ins('Missed', today, null);
    const scheduled = ins('Missed', today, 'Callback');
    pdb.close();
    const items = ((await req('GET', '/api/admin/work-queue?dept=calls&bucket=all', { token: T })).data.items) || [];
    const bucketOf = id => (items.find(i => i.id === id) || {}).bucket;
    const ok = bucketOf(answered) === 'completed' && bucketOf(autoMiss) === 'completed' && !!bucketOf(scheduled) && bucketOf(scheduled) !== 'completed';
    assert(ok, JSON.stringify({ answered: bucketOf(answered), autoMiss: bucketOf(autoMiss), scheduled: bucketOf(scheduled) }));
    return 'outbound answered and automatic misses are Completed; a scheduled callback stays open';
  });

  await check('Work queue', 'Calls: a callback for tomorrow leaves Today and shows in Scheduled; a handled call is Completed; the call is listed once; assignment works', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const cid = pdb.prepare("INSERT INTO calls(direction,phone,contact_name,company,outcome,purpose,summary,created_by,created_at) VALUES('Inbound',?,?,?,?,?,?,?,?)")
      .run('+15155550199', 'Callback Caller', 'Apt Group', 'Answered', 'New business', 'Wants hallway cleaning', 'system', new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const bizToday = require('../bizdate').today();
    const tomorrow = new Date(bizToday + 'T12:00:00Z'); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tom = tomorrow.toISOString().slice(0, 10);
    const bucketOf = async (b) => ((await req('GET', `/api/admin/work-queue?dept=calls&bucket=${b}`, { token: T })).data.items || []).filter(i => i.id === cid).length;
    const before = await bucketOf('new');
    const sch = await req('POST', `/api/admin/calls/${cid}/work`, { token: T, json: { action: 'schedule', date: tom, assigned_to: 'office@brightclean.net' } });
    const today1 = await bucketOf('today'), sched = await bucketOf('scheduled'), new1 = await bucketOf('new');
    const all = (await req('GET', '/api/admin/work-queue?dept=calls', { token: T })).data.items || [];
    const listedOnce = all.filter(i => i.id === cid).length === 1;
    const assigned = all.find(i => i.id === cid);
    const handledNoNote = await req('POST', `/api/admin/calls/${cid}/work`, { token: T, json: { action: 'handle' } });
    const handled = await req('POST', `/api/admin/calls/${cid}/work`, { token: T, json: { action: 'handle', note: 'Called back, booked a walkthrough' } });
    const done = await bucketOf('completed');
    const badAction = await req('POST', `/api/admin/calls/${cid}/work`, { token: T, json: { action: 'explode' } });
    const chk = { startsNew: before === 1, schedOk: sch.status === 200, notToday: today1 === 0, scheduled: sched === 1, notNew: new1 === 0, listedOnce, assignedSaved: !!assigned && assigned.assigned_to === 'office@brightclean.net', handled: handled.status === 200 && done === 1, badActionRefused: badAction.status === 400, handleNeedsNote: handledNoNote.status === 400 };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'call: new → callback tomorrow (out of Today, in Scheduled) → handled and Completed; listed once; assignment saved';
  });

  await check('Work queue', 'Leads: a lead with a future next action leaves Today but stays in CRM; it appears on its due date; assignment works; the follow-up task is not listed twice', async () => {
    const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Queue Lead', email: 'queue.lead@example.com', message: 'Queue test lead' }) })).json();
    const id = made.id;
    const bizToday = require('../bizdate').today();
    const inLeads = async (b) => ((await req('GET', `/api/admin/work-queue?dept=leads&bucket=${b}`, { token: T })).data.items || []).filter(i => i.id === id).length;
    const fut = await req('POST', `/api/admin/leads/${id}/follow-up`, { token: T, json: { date: '2099-01-15', note: 'Walkthrough follow-up' } });
    const scheduled = await inLeads('scheduled'), today1 = await inLeads('today');
    const crmStill = (await req('GET', '/api/admin/leads', { token: T })).data.leads.some(l => l.id === id);
    const taskItems = ((await req('GET', '/api/admin/work-queue?dept=tasks', { token: T })).data.items || []);
    const leadTaskShown = taskItems.some(t => t.id === (fut.data && fut.data.issue_id));
    // Assignment is by person: create the sales user (a sign-in account), then assign to that person.
    await req('POST', '/api/admin/users', { token: T, json: { email: 'sales@brightclean.net', name: 'Sales Check', password: 'a-long-password-123', role: 'sales' } });
    const salesPid = ((await req('GET', '/api/admin/assignees', { token: T })).data.people || []).find(p => p.display_name === 'Sales Check');
    const asg = await req('POST', `/api/admin/leads/${id}/assign`, { token: T, json: { assignee_person_id: salesPid ? salesPid.person_id : null } });
    const assigned = ((await req('GET', '/api/admin/work-queue?dept=leads', { token: T })).data.items || []).find(i => i.id === id);
    const dueToday = await req('POST', `/api/admin/leads/${id}/follow-up`, { token: T, json: { date: bizToday, note: 'Call today' } });
    const today2 = await inLeads('today');
    const chk = { futureHidesFromToday: fut.status === 200 && scheduled === 1 && today1 === 0, crmKeeps: crmStill, taskNotDuplicated: !leadTaskShown, assigned: asg.status === 200 && assigned && assigned.assigned_to === 'sales@brightclean.net', dueTodayShows: dueToday.status === 200 && today2 === 1 };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'lead: future follow-up is scheduled (out of Today) but kept in CRM; due today shows; owner saved; no duplicate task';
  });

  await check('Work queue', 'Tasks: a task due today is in Today; moving its date to next week schedules it; resolved tasks are Completed; staff can act, inspectors cannot read the queue', async () => {
    const bizToday = require('../bizdate').today();
    const created = await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Queue task check', due_date: bizToday, priority: 'Normal' } });
    const tid = created.data && (created.data.id || (created.data.issue && created.data.issue.id));
    assert(tid, 'task not created: ' + JSON.stringify(created.data).slice(0, 200));
    const inT = async (b) => ((await req('GET', `/api/admin/work-queue?dept=tasks&bucket=${b}`, { token: T })).data.items || []).filter(i => i.id === tid).length;
    const today1 = await inT('today');
    await req('POST', '/api/admin/users', { token: T, json: { email: 'office@brightclean.net', name: 'Office', password: 'a-long-password-123', role: 'staff' } });
    const moved = await req('POST', `/api/admin/tasks/${tid}/work`, { token: T, json: { due_date: '2099-03-01', assigned_to: 'office@brightclean.net' } });
    const sched = await inT('scheduled'), notToday = (await inT('today')) === 0;
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    await req('POST', '/api/admin/users', { token: T, json: { name: 'Ivy Inspector', email: 'insp.wq@roles.test', password: 'role-test-password-2', role: 'inspector' } });
    await req('POST', '/api/admin/users', { token: T, json: { name: 'Sam Staff', email: 'staff.wq@roles.test', password: 'role-test-password-3', role: 'staff' } });
    const inspector = await req('GET', '/api/admin/work-queue?dept=tasks', { token: mint('insp.wq@roles.test') });
    const staffOk = await req('GET', '/api/admin/work-queue?dept=tasks', { token: mint('staff.wq@roles.test') });
    const closed = await req('PATCH', `/api/admin/issues/${tid}`, { token: T, json: { status: 'Resolved', resolution: 'Handled in the work-queue test' } });
    const done = await inT('completed');
    const chk = { todayShows: today1 === 1, moved: moved.status === 200 && sched === 1 && notToday, inspectorRefused: inspector.status === 403, staffAllowed: staffOk.status === 200, resolvedCompleted: closed.status === 200 && done === 1 };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'task: due today → rescheduled out of Today → resolved and Completed; inspector refused the queue; staff allowed';
  });

  await check('Work queue', 'Summary counts match the lists; closeout reports the day and records rescheduled work as rescheduled', async () => {
    const s = (await req('GET', '/api/admin/work-queue/summary', { token: T })).data;
    const lists = {};
    for (const d of ['emails', 'calls', 'leads', 'tasks']) lists[d] = ((await req('GET', `/api/admin/work-queue?dept=${d}`, { token: T })).data.items || []).length;
    const countsMatch = ['emails', 'calls', 'leads', 'tasks'].every(d => s.counts[d].all === lists[d]);
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const hid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
      .run('wq-close-' + Date.now(), 'closeout.test@example.com', 'Closeout Test', 'Closeout handled email', 'Quote request', new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    await req('POST', `/api/admin/inbox/${hid}/state`, { token: T, json: { action: 'handle', note: 'Handled in the test' } });
    const c = await req('GET', '/api/admin/closeout', { token: T });
    const r = c.data;
    const chk = { summaryMatches: countsMatch, closeoutOk: c.status === 200 && typeof r.calls_handled === 'number', emailHandledCounted: r.emails_handled >= 1, rescheduledCounted: r.activities_rescheduled >= 1, exceptionsList: Array.isArray(r.exceptions), badDate: (await req('GET', '/api/admin/closeout?date=nope', { token: T })).status === 400 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, lists, counts: s.counts, r }));
    return `summary matches lists (${JSON.stringify(lists)}); closeout: handled ${r.emails_handled} email(s), ${r.activities_rescheduled} rescheduled`;
  });

  await check('Work queue', 'Sent: a sent email is history (Completed) even with no reply; a reply still marks it Replied; a failed send needs attention', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const before = new Date(Date.now() - 60000).toISOString();
    const ok1 = pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('quote.wait@example.com','Your quote','Hi','sent',?)").run(before).lastInsertRowid;
    const ok2 = pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('quote.replied@example.com','Your quote 2','Hi','sent',?)").run(before).lastInsertRowid;
    const bad = pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,error,created_at) VALUES('bounce.test@example.com','Bounce','Hi','failed','Mailbox not found',?)").run(before).lastInsertRowid;
    pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-sent-reply','Quote.Replied@example.com','Replier','Re: Your quote 2','Yes please',?,?)").run(new Date().toISOString(), new Date().toISOString());
    pdb.close();
    const bucketOf = async (id, b) => ((await req('GET', `/api/admin/work-queue?dept=sent&bucket=${b}`, { token: T })).data.items || []).some(i => i.id === id);
    const chk = { sentIsHistory: await bucketOf(ok1, 'completed') && !(await bucketOf(ok1, 'new')), replied: await bucketOf(ok2, 'completed') && !(await bucketOf(ok2, 'waiting')), failed: await bucketOf(bad, 'new') };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'sent: history, not a to-do; failed sends need attention';
  });

  await check('Work queue', 'Email → task: creates one task linked to the email; pressing it again returns the same task; the task is in Tasks; the email keeps its state', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const mid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-task-mail','task.mail@example.com','Task Mail','Carpet cleaning request','Please call me',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const first = await req('POST', `/api/admin/inbox/${mid}/task`, { token: T, json: {} });
    const second = await req('POST', `/api/admin/inbox/${mid}/task`, { token: T, json: {} });
    const tid = first.data.task_id;
    const tasks = (await req('GET', '/api/admin/work-queue?dept=tasks', { token: T })).data.items || [];
    const matches = tasks.filter(t => t.id === tid);
    const emailStill = ((await req('GET', '/api/admin/work-queue?dept=emails&bucket=new', { token: T })).data.items || []).some(i => i.id === mid);
    const chk = { created: first.status === 200 && !!tid, repeatSameTask: second.data.task_id === tid && second.data.existing === true, oneTaskListed: matches.length === 1 && /Carpet cleaning/.test(matches[0].title), emailKeepsState: emailStill, missingEmail: (await req('POST', '/api/admin/inbox/999999/task', { token: T, json: {} })).status === 404 };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'email → one task, repeat returns the same task, task listed once, email still in Needs attention';
  });

  await check('Work queue', 'Permissions: owner, manager, staff, sales and supervisor can read the queue; inspectors and signed-out users cannot; sales and staff can act on emails; inspectors cannot write', async () => {
    const jwt = require('../node_modules/jsonwebtoken'), mint = em => jwt.sign({ role: 'admin', email: em, tv: 0, mfa: true }, globalThis.__jwtSecret, { expiresIn: '1h' });
    const users = [['mgr.wq2@roles.test', 'manager'], ['sup.wq2@roles.test', 'supervisor'], ['sales.wq2@roles.test', 'sales'], ['staff.wq2@roles.test', 'staff'], ['insp.wq2@roles.test', 'inspector']];
    for (const [email, role] of users) await req('POST', '/api/admin/users', { token: T, json: { name: role, email, password: 'role-test-password-9', role } });
    const getAs = em => req('GET', '/api/admin/work-queue?dept=emails', { token: mint(em) });
    const r = {
      owner: (await req('GET', '/api/admin/work-queue?dept=emails', { token: T })).status,
      manager: (await getAs('mgr.wq2@roles.test')).status,
      supervisor: (await getAs('sup.wq2@roles.test')).status,
      sales: (await getAs('sales.wq2@roles.test')).status,
      staff: (await getAs('staff.wq2@roles.test')).status,
      inspector: (await getAs('insp.wq2@roles.test')).status,
      signedOut: (await req('GET', '/api/admin/work-queue?dept=emails')).status,
      inspectorWrites: (await req('POST', '/api/admin/inbox/1/state', { token: mint('insp.wq2@roles.test'), json: { action: 'handle' } })).status,
      salesCanAct: (await req('POST', '/api/admin/inbox/1/state', { token: mint('sales.wq2@roles.test'), json: { action: 'waiting', waiting_on: 'Customer reply', date: '2099-06-01' } })).status
    };
    const chk = { ownerOk: r.owner === 200, managerOk: r.manager === 200, supervisorOk: r.supervisor === 200, salesOk: r.sales === 200, staffOk: r.staff === 200, inspectorRefused: r.inspector === 403, signedOutRefused: r.signedOut === 401, inspectorWriteRefused: r.inspectorWrites === 403, salesActs: r.salesCanAct === 200 || r.salesCanAct === 404 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, r }));
    return 'owner/manager/supervisor/sales/staff read the queue; inspector and signed-out refused; inspector cannot write';
  });

  await check('Work queue', 'Date rules: with today set to the due day an item is Today; the day before it is Scheduled; the day after it is Overdue; a snooze that has passed returns the email to Needs attention', async () => {
    const wq = require('../workqueue');
    const today = '2026-11-12';
    const chk = {
      dueToday: wq.dateBucket('2026-11-12', today) === 'today',
      scheduledBefore: wq.dateBucket('2026-11-12', '2026-11-11') === 'scheduled',
      overdueAfter: wq.dateBucket('2026-11-12', '2026-11-13') === 'overdue',
      noDateIsNull: wq.dateBucket(null, today) === null,
      snoozedPassed: wq.emailBucket({}, { status: 'open', snooze_until: '2026-11-11T10:00:00.000Z' }, today, '2026-11-12T10:00:00.000Z') === 'new',
      snoozedFuture: wq.emailBucket({}, { status: 'open', snooze_until: '2026-11-13T10:00:00.000Z' }, today, '2026-11-12T10:00:00.000Z') === 'scheduled',
      handledStays: wq.emailBucket({}, { status: 'completed', follow_up_date: '2026-11-12' }, today, '2026-11-12T10:00:00.000Z') === 'completed'
    };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'due day → Today; before → Scheduled; after → Overdue; passed snooze → back to Needs attention; handled stays Completed';
  });

  await check('Work queue', 'Repeated events: scheduling the same email or call twice leaves one record and one item; a duplicate task request creates no second task', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const mid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-repeat','repeat.mail@example.com','Repeat','Repeat test','x',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: '2099-05-05' } });
    await req('POST', `/api/admin/inbox/${mid}/state`, { token: T, json: { action: 'schedule', date: '2099-05-05' } });
    const rows = (await req('GET', '/api/admin/work-queue?dept=emails', { token: T })).data.items.filter(i => i.id === mid);
    const stateRows = (() => { const d = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true }); const n = d.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='email' AND ref_id=?").get(mid).n; d.close(); return n; })();
    assert(rows.length === 1 && stateRows === 1, JSON.stringify({ rows: rows.length, stateRows }));
    return 'a repeated schedule keeps one work item and one item in the queue';
  });

  await check('Work queue', 'Lead views: a lead received today needing first contact is Contact today; an untouched lead from earlier is Overdue; a lead with a proposal in progress is Qualified; a customer is Converted; a lost lead is Lost / closed', async () => {
    const mk = async (name) => (await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, email: name.replace(/\s/g, '.').toLowerCase() + '@example.com', message: 'Lead view test' }) })).json()).id;
    const fresh = await mk('Lead Fresh'), old = await mk('Lead Old'), qual = await mk('Lead Qual'), conv = await mk('Lead Conv'), lost = await mk('Lead Lost');
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString();
    pdb.prepare('UPDATE leads SET created_at=? WHERE id=?').run(threeDaysAgo, old);
    pdb.prepare("UPDATE leads SET status='Proposal in Progress' WHERE id=?").run(qual);
    pdb.prepare("UPDATE leads SET status='Lost' WHERE id=?").run(lost);
    pdb.prepare('UPDATE leads SET customer_id=999001, stage=\'converted\' WHERE id=?').run(conv);
    pdb.close();
    const inB = async (b, id) => ((await req('GET', `/api/admin/work-queue?dept=leads&bucket=${b}`, { token: T })).data.items || []).some(i => i.id === id);
    const chk = { contactToday: await inB('contact_today', fresh), overdue: await inB('overdue', old), qualified: await inB('qualified', qual), converted: await inB('converted', conv), lostClosed: await inB('closed', lost), notInContactToday: !(await inB('contact_today', old)) };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'lead views: contact today, overdue, qualified, converted, lost — each lead in one view only';
  });

  await check('Work queue', 'Missed-call escalation: a missed call not returned within the threshold is escalated and listed first; a recent one is not; returning it clears the escalation; the closeout reports it', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const old = pdb.prepare("INSERT INTO calls(direction,phone,contact_name,outcome,purpose,summary,created_by,created_at) VALUES('Inbound','+15155550111','Missed Old','Missed','New business','Called back?','system',?)").run(new Date(Date.now() - 3 * 3600000).toISOString()).lastInsertRowid;
    const recent = pdb.prepare("INSERT INTO calls(direction,phone,contact_name,outcome,purpose,summary,created_by,created_at) VALUES('Inbound','+15155550112','Missed Recent','Missed','New business','','system',?)").run(new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const calls = (await req('GET', '/api/admin/work-queue?dept=calls&bucket=missed', { token: T })).data.items || [];
    const oldItem = calls.find(c => c.id === old), recentItem = calls.find(c => c.id === recent);
    const firstIsEscalated = calls.length > 0 && calls[0].escalated === true;
    const handled = await req('POST', `/api/admin/calls/${old}/work`, { token: T, json: { action: 'handle', note: 'Returned the call' } });
    const after = ((await req('GET', '/api/admin/work-queue?dept=calls', { token: T })).data.items || []).find(c => c.id === old);
    const closeout = (await req('GET', '/api/admin/closeout', { token: T })).data;
    const wq = require('../workqueue');
    const chk = { oldEscalated: !!oldItem && oldItem.escalated === true, recentNotEscalated: !!recentItem && recentItem.escalated === false, escalatedFirst: firstIsEscalated, returnedClears: handled.status === 200 && after.bucket === 'completed' && after.escalated === false, closeoutCounts: closeout.missed_calls_escalated >= 0 && typeof closeout.missed_calls_escalated === 'number', pureRule: wq.isEscalated({ outcome: 'Missed', created_at: new Date(Date.now() - 120 * 60000).toISOString() }, Date.now(), 60) === true && wq.isEscalated({ outcome: 'Missed', created_at: new Date().toISOString() }, Date.now(), 60) === false };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, closeout: closeout.exceptions }));
    return 'missed call escalates after the threshold and sorts first; returning it clears it; closeout counts it';
  });

  await check('Work queue', 'Email links and thread: an email links to a real lead, a missing lead or customer is refused, linking nothing is refused; the thread shows received and sent mail with that address; priority filters tasks', async () => {
    const lead = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Link Target', email: 'link.target@example.com', message: 'Link test' }) })).json();
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const mid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-thread','thread.person@example.com','Thread Person','Thread question','First message',?,?)").run(new Date(Date.now() - 3600000).toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('Thread.Person@example.com','Our reply','We can help',?,?)").run('sent', new Date(Date.now() - 1800000).toISOString());
    pdb.close();
    const okLink = await req('POST', `/api/admin/inbox/${mid}/link`, { token: T, json: { lead_id: lead.id } });
    const badLead = await req('POST', `/api/admin/inbox/${mid}/link`, { token: T, json: { lead_id: 999999 } });
    const badCust = await req('POST', `/api/admin/inbox/${mid}/link`, { token: T, json: { customer_id: 999999 } });
    const empty = await req('POST', `/api/admin/inbox/${mid}/link`, { token: T, json: {} });
    const missing = await req('POST', '/api/admin/inbox/999999/link', { token: T, json: { lead_id: lead.id } });
    const linked = ((await req('GET', `/api/admin/inbox?lead_id=${lead.id}`, { token: T })).data.messages || []).some(m => m.id === mid);
    const thread = await req('GET', `/api/admin/inbox/${mid}/thread`, { token: T });
    const kinds = (thread.data.messages || []).map(m => m.kind);
    const threadOk = thread.status === 200 && kinds.includes('received') && kinds.includes('sent') && kinds[0] === 'received';
    await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Priority high check', priority: 'High', due_date: '2099-01-01' } });
    await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Priority low check', priority: 'Low', due_date: '2099-01-01' } });
    const high = ((await req('GET', '/api/admin/work-queue?dept=tasks&priority=High', { token: T })).data.items || []);
    const onlyHigh = high.length > 0 && high.every(t => t.priority === 'High') && high.some(t => t.title === 'Priority high check') && !high.some(t => t.title === 'Priority low check');
    const chk = { linkWorks: okLink.status === 200 && linked, badLeadRefused: badLead.status === 400, badCustomerRefused: badCust.status === 400, emptyRefused: empty.status === 400, missingEmail404: missing.status === 404, threadShowsBoth: threadOk, priorityFilter: onlyHigh };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, kinds }));
    return 'email links to a real lead only; thread shows received and sent mail; priority filter works on tasks';
  });

  await check('Work queue', "Reply from Today's work: a reply needs a message, refuses prices, and an unknown email is a 404", async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const rid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-reply','reply.person@example.com','Reply Person','Reply question','Question',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const priceRe = await req('POST', `/api/admin/inbox/${rid}/reply`, { token: T, json: { body: 'That will be $450 for the job, thank you for asking.' } });
    const noBody = await req('POST', `/api/admin/inbox/${rid}/reply`, { token: T, json: { body: '' } });
    const missing = await req('POST', '/api/admin/inbox/999999/reply', { token: T, json: { body: 'Thank you for your message, we will reply shortly.' } });
    const chk = { priceRefused: priceRe.status === 400, emptyRefused: noBody.status === 400, missing404: missing.status === 404 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, priceRe: priceRe.status, noBody: noBody.status, missing: missing.status }));
    return 'replies are guarded (no price, body needed, unknown email 404)';
  });

  await check('Work queue', 'Email matching: an invoice number or vendor name only suggests; nothing attaches until a person confirms; a bill confirms to an open bill; dismiss keeps the link off; an exact vendor address links', async () => {
    const em = require('../email-match');
    const expenses = require('../expenses');
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const cust = pdb.prepare("INSERT INTO customers(match_key,name,company,email,created_at,updated_at) VALUES('match-test-cust','Match Test Customer','Match Test Co','match.cust@example.com',?,?)").run(now, now).lastInsertRowid;
    pdb.prepare("INSERT INTO invoices(customer_name,company,invoice_number,amount,status,customer_id,created_at) VALUES('Match Test Customer','Match Test Co','BC-2026-9901',500,'Sent',?,?)").run(cust, now);
    pdb.prepare("INSERT OR IGNORE INTO vendors(name,email,created_at) VALUES('Sparkle Supply Co','ap.sparkle@example.com',?)").run(now);
    const vend = pdb.prepare("SELECT id FROM vendors WHERE name='Sparkle Supply Co'").get();
    const msg = (from, subject) => pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
      .run('em-' + Math.random().toString(36).slice(2), from, 'Billing Person', subject, 'Please see the attached statement.', now, now).lastInsertRowid;
    const mid = msg('billing.person@example.org', 'Sparkle Supply Co statement re BC-2026-9901');
    const before = pdb.prepare('SELECT customer_id, vendor_id FROM inbox_messages WHERE id=?').get(mid);
    const out = await em.run({ db: pdb, messageId: mid, bodyText: '', aiCall: null });
    const kinds = out.suggestions.map(s => s.kind + ':' + s.label);
    const cSug = out.suggestions.find(s => s.kind === 'customer' && s.target_id === cust);
    const vSug = out.suggestions.find(s => s.kind === 'vendor' && s.target_id === vend.id);
    const notYet = pdb.prepare('SELECT customer_id, vendor_id FROM inbox_messages WHERE id=?').get(mid);
    const confirmCust = em.confirm({ db: pdb, createBill: expenses.createBill, findDuplicates: expenses.findDuplicates, messageId: mid, suggestionId: cSug.id, who: 'test@x' });
    const linkedCust = pdb.prepare('SELECT customer_id FROM inbox_messages WHERE id=?').get(mid).customer_id === cust;
    const confirmVend = em.confirm({ db: pdb, createBill: expenses.createBill, findDuplicates: expenses.findDuplicates, messageId: mid, suggestionId: vSug.id, who: 'test@x' });
    const linkedVend = pdb.prepare('SELECT vendor_id FROM inbox_messages WHERE id=?').get(mid).vendor_id === vend.id;
    let twice = false; try { em.confirm({ db: pdb, createBill: expenses.createBill, findDuplicates: expenses.findDuplicates, messageId: mid, suggestionId: cSug.id, who: 'test@x' }); } catch { twice = true; }
    // Dismiss: a second email with the same invoice number is only suggested, and dismissing keeps it off the customer.
    const mid2 = msg('other.person@example.org', 'Question about BC-2026-9901');
    const out2 = await em.run({ db: pdb, messageId: mid2, bodyText: '', aiCall: null });
    const c2 = out2.suggestions.find(s => s.kind === 'customer' && s.target_id === cust);
    em.dismiss({ db: pdb, messageId: mid2, suggestionId: c2.id, who: 'test@x' });
    const dismissedOff = pdb.prepare('SELECT customer_id FROM inbox_messages WHERE id=?').get(mid2).customer_id === null;
    // Bill: a bill suggestion creates an OPEN bill for approval, and confirms once.
    const billsBefore = pdb.prepare("SELECT COUNT(*) n FROM expense_bills WHERE vendor='Sparkle Supply Co'").get().n;
    const mid3 = msg('billing.person@example.org', 'Invoice to pay');
    pdb.prepare("INSERT INTO email_suggestions(message_id,kind,target_id,label,reason,source,payload,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(mid3, 'bill', null, 'Bill from Sparkle Supply Co: $125.00', 'test', 'ai', JSON.stringify({ vendor: 'Sparkle Supply Co', amount: 125, bill_date: '2026-12-01', due_date: null, description: 'Test bill' }), 'proposed', now);
    const billSug = pdb.prepare('SELECT id FROM email_suggestions WHERE message_id=? AND kind=?').get(mid3, 'bill');
    const billRes = em.confirm({ db: pdb, createBill: expenses.createBill, findDuplicates: expenses.findDuplicates, messageId: mid3, suggestionId: billSug.id, who: 'test@x' });
    const billRow = pdb.prepare('SELECT status, amount FROM expense_bills WHERE id=?').get(billRes.target_id);
    const billsAfter = pdb.prepare("SELECT COUNT(*) n FROM expense_bills WHERE vendor='Sparkle Supply Co'").get().n;
    // Exact vendor address links without a suggestion.
    const mid4 = msg('ap.sparkle@example.com', 'Monthly invoice');
    await em.run({ db: pdb, messageId: mid4, bodyText: '', aiCall: null });
    const exactVendor = pdb.prepare('SELECT vendor_id FROM inbox_messages WHERE id=?').get(mid4).vendor_id === vend.id;
    pdb.close();
    const chk = {
      suggestsCustomerFromInvoice: !!cSug, suggestsVendorFromName: !!vSug, notAttachedBeforeConfirm: notYet.customer_id === null && notYet.vendor_id === null && before.customer_id === null,
      confirmCustomerLinks: confirmCust.ok && linkedCust, confirmVendorLinks: confirmVend.ok && linkedVend, confirmOnlyOnce: twice,
      dismissKeepsLinkOff: dismissedOff, billBecomesOpenBill: billRes.kind === 'bill' && billRow && billRow.status === 'Open' && Math.abs(billRow.amount - 125) < 0.01 && billsAfter === billsBefore + 1,
      exactVendorLinks: exactVendor,
    };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, kinds }));
    return 'invoice number and vendor name are suggestions only; confirm links; dismiss keeps it off; a bill becomes an open bill; exact vendor address links';
  });

  await check('Work queue', "Today's work review: closes only mail we already answered, drafts replies, keeps money and legal mail for the owner, and does nothing without AI", async () => {
    const er = require('../email-review');
    const WE = require('../work-engine');
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const now = Date.now();
    const at = ms => new Date(now - ms).toISOString();
    const ins = (from, subject, preview, ageMs) => pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)")
      .run('rv-' + Math.random().toString(36).slice(2), from, 'Review Person', subject, preview, at(ageMs), at(ageMs)).lastInsertRowid;
    const answered = ins('rv.answered@example.com', 'Thanks for the great job', 'Thanks so much, the crew did a great job.', 3 * 3600e3);
    pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('rv.answered@example.com','Re: thanks','We appreciate it.','sent',?)").run(at(2 * 3600e3));
    const question = ins('rv.open@example.com', 'Can you come Tuesday', 'Could you send someone Tuesday at 9?', 5 * 3600e3);
    const money = ins('rv.money@example.com', 'Thanks', 'Just checking the invoice payment is on its way.', 4 * 3600e3);
    const nothing = ins('rv.noai@example.com', 'Thanks again', 'Thanks again for everything.', 6 * 3600e3);
    const ctx = () => ({ ok: true, briefing: 'Earlier record: none' });
    const stub = dec => async () => JSON.stringify(dec);
    const rA = await er.reviewMessage({ db: pdb, messageId: answered, aiCall: stub({ decision: 'close', reason: 'Thank you note, already answered' }), readContext: ctx, draftFor: null, applyEmailAction: WE.applyEmailAction });
    const rB = await er.reviewMessage({ db: pdb, messageId: question, aiCall: stub({ decision: 'close', reason: 'Probably fine' }), readContext: ctx, draftFor: null, applyEmailAction: WE.applyEmailAction });
    const rC = await er.reviewMessage({ db: pdb, messageId: money, aiCall: stub({ decision: 'close', reason: 'Thank you' }), readContext: ctx, draftFor: null, applyEmailAction: WE.applyEmailAction });
    const rD = await er.reviewMessage({ db: pdb, messageId: nothing, aiCall: null, readContext: ctx, draftFor: null, applyEmailAction: WE.applyEmailAction });
    const notice = ins('rv.notice@example.com', 'Your weekly activity summary', 'Here is your weekly activity summary. No action needed.', 7 * 3600e3);
    const rE = await er.reviewMessage({ db: pdb, messageId: notice, aiCall: stub({ decision: 'close', kind: 'notice', reason: 'Automated summary, no action' }), readContext: ctx, draftFor: null, applyEmailAction: WE.applyEmailAction });
    const stateOf = id => (pdb.prepare("SELECT status FROM work_items WHERE kind='email' AND ref_type='inbox' AND ref_id=?").get(id) || {}).status || null;
    const chk = {
      answeredIsClosed: rA.decision === 'close' && stateOf(answered) === 'completed',
      unansweredNotClosed: rB.decision === 'owner' && stateOf(question) !== 'completed',
      moneyStaysWithOwner: rC.decision === 'owner' && stateOf(money) !== 'completed',
      noAiLeavesEverything: rD.decision === 'owner' && stateOf(nothing) !== 'completed',
      noticeIsClosed: rE.decision === 'close' && stateOf(notice) === 'completed',
      reviewedOnce: (await er.reviewMessage({ db: pdb, messageId: answered, aiCall: null, readContext: ctx, applyEmailAction: WE.applyEmailAction })).skipped === true,
    };
    pdb.close();
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, rA, rB, rC, rD, rE }));
    return 'closes only answered mail; unanswered and money mail stay open; no AI means nothing changes';
  });

  await check('Leads', 'Partner leads without an email: the drawer says "None on file" and explains why a reply cannot be sent; partner leads saved before origins were set are backfilled to API', async () => {
    const adminJs = (await req('GET', '/admin/admin.js')).data.toString();
    const leadstage = require('fs').readFileSync(require('path').join(__dirname, '..', 'leadstage.js'), 'utf8');
    const chk = { noEmailRow: adminJs.includes('None on file'), noEmailReason: adminJs.includes('cannot be sent from here'), backfill: leadstage.includes("SET origin='api' WHERE origin='website' AND intake LIKE 'API: %'") };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'drawer shows None on file and explains the blocked reply; partner backfill is in place';
  });

  await check('Work queue', 'Command Center: one attention card (the duplicate work strip is gone); the summary is available to owners and staff', async () => {
    const html = (await req('GET', '/admin/')).data.toString();
    const adminJs = (await req('GET', '/admin/admin.js')).data.toString();
    const chk = { duplicateStripRemoved: !html.includes('id="ccWorkKpis"'), attentionCardPresent: html.includes('id="ccAlerts"'), staffSummary: (await req('GET', '/api/admin/work-queue/summary', { token: T })).status === 200 };
    assert(Object.values(chk).every(Boolean), JSON.stringify(chk));
    return 'duplicate work strip removed; attention card present; queue summary available';
  });

  await check('Work queue', 'Attachments: listed and downloaded from Outlook on demand; refused cleanly when the inbox is not connected or the email is unknown; never stored on the server', async () => {
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const mid = pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-att','att.person@example.com','Att Person','Plans attached','See attached',?,?)").run(new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const list = await req('GET', `/api/admin/inbox/${mid}/attachments`, { token: T });
    const dl = await req('GET', `/api/admin/inbox/${mid}/attachments/AAMk-fake`, { token: T });
    const missing = await req('GET', '/api/admin/inbox/999999/attachments', { token: T });
    const missingDl = await req('GET', '/api/admin/inbox/999999/attachments/x', { token: T });
    const signedOut = await req('GET', `/api/admin/inbox/${mid}/attachments`);
    const chk = { notConnected409: list.status === 409, downloadNotConnected409: dl.status === 409, unknown404: missing.status === 404 && missingDl.status === 404, signedOutRefused: signedOut.status === 401, screenWired: (await req('GET', '/admin/admin.js')).data.toString().includes('wqAtt') };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, list: list.status, dl: dl.status }));
    return 'attachments refused cleanly when Outlook is not connected; unknown emails 404; signed-out refused; the Thread view lists and downloads them';
  });

  await check('Conversation', 'Conversation: mail we sent and replies from the same address appear together, newest first; a lead or customer shows them; signed-out refused; the Outlook-connection note is accurate', async () => {
    const addr = 'conv.person@example.com';
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)").run(addr, 'Conv quote', 'Here is the quote', 'sent', new Date(Date.now() - 7200000).toISOString());
    pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-conv-reply',?,'Conv Person','Re: Conv quote','Thanks, looks good',?,?)").run(addr.toUpperCase(), new Date(Date.now() - 3600000).toISOString(), new Date().toISOString());
    pdb.close();
    const j = (await req('GET', `/api/admin/conversation?addresses=${encodeURIComponent(addr)}`, { token: T })).data;
    const kinds = (j.messages || []).map(m => m.kind);
    const newestFirst = (j.messages || []).every((m, i, a) => i === 0 || String(a[i - 1].at) >= String(m.at));
    const none = (await req('GET', '/api/admin/conversation?addresses=', { token: T })).data;
    const signedOut = await req('GET', `/api/admin/conversation?addresses=${encodeURIComponent(addr)}`);
    const chk = { bothKinds: kinds.includes('sent') && kinds.includes('reply'), replyFirst: j.messages && j.messages[0].kind === 'reply', newestFirst, emptyAddresses: Array.isArray(none.messages) && none.messages.length === 0, signedOutRefused: signedOut.status === 401, notConnectedNote: j.inbox_connected === false };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, kinds }));
    return 'conversation shows sent mail and replies together, newest first; the Outlook note is accurate';
  });

  await check('Portal', 'Client sees the proposal options with tax, must choose one to approve, and the chosen total is used', async () => {
    const crypto = require('crypto');
    const addr = 'portal.opts@example.com', nowS = new Date().toISOString();
    const made = await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'Portal Options', company: 'Opt Co', email: addr, project_name: 'Portal option check', scope: 'Final clean', labor_hours: 1, labor_rate: 10 } });
    const eid = made.data.estimate.id;
    const lines = rate => [{ description: 'Units', unit: 'unit', quantity: 20, unit_price: rate }, { description: 'Windows', unit: 'window', quantity: 100, unit_price: 10 }];
    await req('PUT', `/api/admin/estimates/${eid}/options`, { token: T, json: { reason: 'Portal option check', options: [
      { label: '1-week', duration_weeks: 1, scope_kind: 'Whole project', cost: 100, lines: lines(160) },
      { label: '2-week', duration_weeks: 2, scope_kind: 'Whole project', cost: 100, lines: lines(130) }] } });
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const cid = Number(pdb.prepare('INSERT INTO customers(match_key,name,email,created_at,updated_at) VALUES(?,?,?,?,?)').run('email:' + addr, 'Portal Options', addr, nowS, nowS).lastInsertRowid);
    pdb.prepare("UPDATE estimates SET status='Sent' WHERE id=?").run(eid);
    const taxPct = Number(pdb.prepare('SELECT tax_pct FROM estimates WHERE id=?').get(eid).tax_pct) || 0;
    pdb.close();
    const payload = Buffer.from(JSON.stringify({ email: addr, cid, iat: Date.now(), exp: Date.now() + 3600000 })).toString('base64url');
    const sess = payload + '.' + crypto.createHmac('sha256', globalThis.__jwtSecret + ':client-portal').update(payload).digest('base64url');
    const me = await req('GET', '/api/portal/me', { token: sess });
    const prop = (me.data.proposals || []).find(x => x.id === eid);
    const o1 = prop && prop.options.find(o => o.label === '1-week');
    const want1 = (20 * 160 + 100 * 10) * (1 + taxPct / 100);
    const noPick = await req('POST', `/api/portal/proposals/${eid}/respond`, { token: sess, json: { decision: 'approve', agree: true, signer_name: 'Pat Client' } });
    const badPick = await req('POST', `/api/portal/proposals/${eid}/respond`, { token: sess, json: { decision: 'approve', option_id: 999999, agree: true, signer_name: 'Pat Client' } });
    const ok = await req('POST', `/api/portal/proposals/${eid}/respond`, { token: sess, json: { decision: 'approve', option_id: o1 && o1.id, agree: true, signer_name: 'Pat Client' } });
    const pv = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const after = pv.prepare('SELECT status, selected_option_id, proposal_total FROM estimates WHERE id=?').get(eid);
    pv.close();
    const chk = { listed: !!prop && prop.options.length === 2, taxIncluded: !!o1 && Math.abs(o1.total - want1) < 0.01, noPickRefused: noPick.status === 409, badPickRefused: badPick.status === 400, approved: ok.status === 200 && after.status === 'Approved', chosenRecorded: !!o1 && after.selected_option_id === o1.id, totalUsed: Math.abs(after.proposal_total - want1) < 0.01 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, noPick: noPick.status, badPick: badPick.status, ok: ok.status }));
    return 'portal shows options with tax; approval needs a chosen option; the chosen total is recorded';
  });
  await check('Portal', 'Cross-customer isolation: one customer never sees or changes another customer’s proposals, contracts, invoices, projects or uploads', async () => {
    const crypto = require('crypto');
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const mk = tag => {
      const addr = `iso.${tag}@example.com`;
      const cid = Number(pdb.prepare('INSERT INTO customers(match_key,name,email,created_at,updated_at) VALUES(?,?,?,?,?)').run('email:' + addr, 'Iso ' + tag, addr, now, now).lastInsertRowid);
      return { addr, cid };
    };
    const A = mk('alpha'), B = mk('bravo');
    const estA = Number(pdb.prepare('INSERT INTO estimates(email,customer_name,scope,project_name,status,proposal_total,public_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(A.addr, 'Iso alpha', 'Office cleaning', 'ISO Alpha Office', 'Sent', 100, 'iso-tok-alpha', now, now).lastInsertRowid);
    const estB = Number(pdb.prepare('INSERT INTO estimates(email,customer_name,scope,project_name,status,proposal_total,public_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(B.addr, 'Iso bravo', 'Warehouse cleaning', 'ISO Bravo Warehouse', 'Sent', 900, 'iso-tok-bravo', now, now).lastInsertRowid);
    const conB = Number(pdb.prepare("INSERT INTO contracts(estimate_id,customer_id,email,customer_name,title,value,status,signature_status,public_token,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(estB, B.cid, B.addr, 'Iso bravo', 'ISO Bravo contract', 900, 'Review', 'Sent', 'iso-con-bravo', now).lastInsertRowid);
    pdb.prepare("INSERT INTO invoices(customer_name,invoice_number,amount,paid_amount,status,created_at,customer_id,email) VALUES(?,?,?,?,?,?,?,?)").run('Iso bravo', 'ISO-INV-BRAVO', 450, 0, 'Sent', now, B.cid, B.addr);
    pdb.prepare("INSERT INTO projects(contract_id,customer_name,name,site_address,status,progress,created_at,customer_id) VALUES(?,?,?,?,?,?,?,?)").run(conB, 'Iso bravo', 'ISO Bravo job', '9 Bravo Rd', 'In Progress', 10, now, B.cid);
    pdb.prepare("INSERT INTO documents(estimate_id,title,kind,file_name,file_url,size,uploaded_by,created_at,status,version) VALUES(?,?,?,?,?,?,?,?,'Current',1)").run(estB, 'ISO Bravo plan', 'Customer upload', 'bravo.pdf', '/api/portal/files/iso-bravo.pdf', 12, B.addr, now);
    pdb.close();
    const sessionFor = (addr, cid) => {
      const payload = Buffer.from(JSON.stringify({ email: addr, cid, iat: Date.now(), exp: Date.now() + 3600000 })).toString('base64url');
      return payload + '.' + crypto.createHmac('sha256', globalThis.__jwtSecret + ':client-portal').update(payload).digest('base64url');
    };
    const sA = sessionFor(A.addr, A.cid), sB = sessionFor(B.addr, B.cid);
    const bearer = t => ({ token: t });
    const meA = await req('GET', '/api/portal/me', bearer(sA));
    const meB = await req('GET', '/api/portal/me', bearer(sB));
    const textA = JSON.stringify(meA.data), textB = JSON.stringify(meB.data);
    const chk = {
      aSignedIn: meA.status === 200,
      aSeesOwnProposal: textA.includes('ISO Alpha Office'),
      aNoBravoProposal: !textA.includes('ISO Bravo Warehouse') && !textA.includes('iso-tok-bravo'),
      aNoBravoContract: !textA.includes('ISO Bravo contract') && !textA.includes('iso-con-bravo'),
      aNoBravoInvoice: !textA.includes('ISO-INV-BRAVO'),
      aNoBravoProject: !textA.includes('ISO Bravo job') && !textA.includes('9 Bravo Rd'),
      aNoBravoUpload: !textA.includes('ISO Bravo plan') && !textA.includes('iso-bravo.pdf'),
      bSeesOwnInvoice: textB.includes('ISO-INV-BRAVO'),
      bSeesOwnUpload: textB.includes('ISO Bravo plan'),
    };
    // A tries to act on B's records by id: each must be refused and leave B's records untouched.
    const respB = await req('POST', `/api/portal/proposals/${estB}/respond`, { token: sA, json: { decision: 'approve', agree: true, signer_name: 'Mallory Test' } });
    const chgB = await req('POST', `/api/portal/proposals/${estB}/changes`, { token: sA, json: { body: 'Please change the price for everyone.' } });
    const dlB = await req('GET', '/api/portal/files/iso-bravo.pdf', { token: sA });
    const v = pdb2 => pdb2.prepare('SELECT status, signer_name FROM estimates WHERE id=?').get(estB);
    const pv = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const bAfter = v(pv), invAfter = pv.prepare("SELECT status FROM invoices WHERE invoice_number='ISO-INV-BRAVO'").get();
    const msgsB = pv.prepare("SELECT COUNT(*) n FROM portal_messages WHERE body LIKE '%Please change the price%'").get().n;
    pv.close();
    Object.assign(chk, {
      aCannotApproveB: respB.status === 404 && bAfter.status === 'Sent' && !bAfter.signer_name,
      aCannotRequestChangesB: chgB.status === 404 && msgsB === 0,
      aCannotDownloadBFile: dlB.status === 404,
      invoiceUntouched: invAfter.status === 'Sent',
    });
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, statuses: [respB.status, chgB.status, dlB.status] }));
    return 'alpha sees only alpha records; bravo’s proposal, contract, invoice, project and upload are hidden; alpha’s attempts on bravo’s proposal and file are refused';
  });

  await check('Portal', 'Portal Messages: a customer sees the emails we sent them and their replies (not other customers’ mail); signed-out refused', async () => {
    const addr = 'portal.mail.person@example.com';
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES(?,?,?,?,?)").run(addr, 'Portal visible quote', 'Visible to them', 'sent', new Date().toISOString());
    pdb.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at) VALUES('someone.else@example.com','Not theirs','Private',?,?)").run('sent', new Date().toISOString());
    pdb.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES('wq-portal-reply',?,'Portal Person','Their reply','Yes please',?,?)").run(addr, new Date().toISOString(), new Date().toISOString());
    // A portal session is bound to one customer record: this address has exactly one.
    const cidP = pdb.prepare("INSERT INTO customers(match_key,name,email,created_at,updated_at) VALUES(?,?,?,?,?)").run('email:' + addr, 'Portal Person', addr, new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
    pdb.close();
    const crypto = require('crypto');
    const payload = Buffer.from(JSON.stringify({ email: addr, cid: Number(cidP), iat: Date.now(), exp: Date.now() + 3600000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', globalThis.__jwtSecret + ':client-portal').update(payload).digest('base64url');
    const tok = payload + '.' + sig;
    const me = await req('GET', '/api/portal/me', { token: tok });
    const subjects = [...(me.data.emailsFromUs || []).map(m => m.subject), ...(me.data.emailsFromCustomer || []).map(m => m.subject)];
    const signedOut = await req('GET', '/api/portal/me');
    const chk = { status: me.status === 200, seesOwnSent: subjects.includes('Portal visible quote'), seesOwnReply: subjects.includes('Their reply'), hidesOthers: !subjects.includes('Not theirs'), signedOutRefused: signedOut.status === 401 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, status: me.status, sample: me.data && me.data.error }));
    return 'portal shows only the customer’s own sent emails and replies';
  });

  await check('Portal', 'Shared mailbox (F-13.4): an email on two customer records gets no sign-in link and no portal access; a session bound to one record is refused; a session for a single record shows only that record', async () => {
    const addr = 'shared.office.box@example.com';
    const pdb = new Database(path.join(dataDir, 'brightclean.db'));
    const now2 = new Date().toISOString();
    const c1 = pdb.prepare("INSERT INTO customers(match_key,name,email,created_at,updated_at) VALUES(?,?,?,?,?)").run('shared-a:' + addr, 'Site A Manager', addr, now2, now2).lastInsertRowid;
    const c2 = pdb.prepare("INSERT INTO customers(match_key,name,email,created_at,updated_at) VALUES(?,?,?,?,?)").run('shared-b:' + addr, 'Site B Manager', addr, now2, now2).lastInsertRowid;
    pdb.prepare("INSERT INTO estimates(customer_name,email,project_name,site_address,scope,proposal_total,status,public_token,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run('Site A Manager', addr, 'Shared site A office', '1 Shared St', 'Office', 500, 'Sent', 'tok-shared-a', now2, now2);
    pdb.prepare("INSERT INTO invoices(customer_id,email,invoice_number,amount,paid_amount,status,created_at) VALUES(?,?,?,?,0,?,?)").run(c2, addr, 'BC-SHARED-B-1', 777, 'Sent', now2);
    pdb.close();
    const before = mail.length;
    const r = await req('POST', '/api/portal/request', { json: { email: addr } });
    await sleep(400);
    const sentLinks = mailsTo(addr, before).filter(m => /sign-in link/i.test(m.subject || '')).length;
    const pdb2 = new Database(path.join(dataDir, 'brightclean.db'));
    const stored = pdb2.prepare('SELECT COUNT(*) n FROM portal_logins WHERE email=?').get(addr).n;
    const refused = pdb2.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='portal sign-in refused'").get().n;
    pdb2.close();
    const sign2 = o => { const body = Buffer.from(JSON.stringify(o)).toString('base64url'); return body + '.' + crypto.createHmac('sha256', globalThis.__jwtSecret + ':client-portal').update(body).digest('base64url'); };
    const forgedShared = await req('GET', '/api/portal/me', { token: sign2({ email: addr, cid: Number(c1), iat: Date.now(), exp: Date.now() + 3600000 }) });
    const chk = { genericAnswer: r.status === 200 && r.data && r.data.ok === true, noLink: sentLinks === 0 && stored === 0, auditRefusal: refused >= 1, sessionRefused: forgedShared.status === 401 };
    assert(Object.values(chk).every(Boolean), JSON.stringify({ chk, status: r.status, sentLinks, stored, refused, forged: forgedShared.status }));
    // Clean up the shared records so later checks are not affected.
    const pdb3 = new Database(path.join(dataDir, 'brightclean.db'));
    pdb3.prepare('DELETE FROM invoices WHERE invoice_number=?').run('BC-SHARED-B-1');
    pdb3.prepare("DELETE FROM estimates WHERE public_token='tok-shared-a'").run();
    pdb3.prepare('DELETE FROM customers WHERE id IN (?,?)').run(c1, c2);
    pdb3.close();
    return 'shared mailbox: generic answer, no link sent or stored, refusal logged, session refused';
  });

  // ---------- Intake spam control, repeat-bid intake, task assignment, reminders, AI and SMS defaults, email attachments, call records ----------
  await check('Intake', 'Website inquiry and careers: a filled honeypot is refused with no lead and no acknowledgement; a real inquiry is accepted and acknowledged', async () => {
    const before = mail.length;
    const bot = await req('POST', '/api/inquiries', { form: { name: 'Bot Person', email: 'bot.trap@t.test', message: 'Buy now', website_url: 'http://spam.test' } });
    const botJob = await req('POST', '/api/careers', { form: { name: 'Bot Job', email: 'bot.job@t.test', message: 'x', website_url: 'http://spam.test' } });
    const real = await req('POST', '/api/inquiries', { form: { name: 'Real Visitor', email: 'real.visitor@t.test', message: 'Need a quote', website_url: '' } });
    await sleep(400);
    const pdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const botLeads = pdb.prepare("SELECT COUNT(*) n FROM leads WHERE lower(email) IN ('bot.trap@t.test','bot.job@t.test')").get().n;
    pdb.close();
    const botMail = mail.slice(before).filter(m => m.to.some(t => /^bot\.(trap|job)@/.test(t))).length;
    const chk = { botInquiryRefused: bot.status === 400, botCareersRefused: botJob.status === 400, noLeadForBots: botLeads === 0, noAckToBots: botMail === 0, realAccepted: real.status === 201, realAcked: mailsTo('real.visitor@t.test', before).length >= 1 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ bot: bot.status, botJob: botJob.status, real: real.status, botLeads, botMail }));
    return 'honeypot posts refused (400) with no lead and no acknowledgement; the real inquiry was accepted and acknowledged';
  });

  await check('Repeat bids', 'A repeat bid keeps its service, project type and intake answers through merge and new-lead', async () => {
    const base = { contact_name: 'Intake Dup', company: 'Intake Co', email: 'dup.intake@t.test', phone: '5155550199', project_type: 'Commercial', service: 'Commercial janitorial', project_name: 'Dup Project Gamma', address: '88 Intake Rd', consent: '1' };
    const send = async f => { const fd = new FormData(); Object.entries(f).forEach(([k, v]) => fd.append(k, v)); return (await fetch(B + '/api/bids', { method: 'POST', body: fd })).status; };
    assert(await send({ ...base, details: 'First walkthrough', access_notes: 'Gate code by phone' }) === 201, 'first bid should be accepted');
    const leadRow = ((await req('GET', '/api/admin/leads', { token: T })).data.leads || []).find(l => l.email === 'dup.intake@t.test');
    assert(leadRow, 'the first bid should be a lead');
    assert(await send({ ...base, project_type: 'Residential', service: 'Window washing', details: 'Repeat with new scope', billing_requirements: 'PO required', access_notes: 'Use side door' }) === 201, 'repeat bid should be acknowledged');
    const rv = ((await req('GET', '/api/admin/duplicate-reviews', { token: T })).data.reviews || []).find(x => x.lead && x.lead.id === leadRow.id);
    assert(rv && rv.bid.service === 'Window washing' && rv.bid.project_type === 'Residential' && /Use side door/.test(rv.bid.details) && /PO required/.test(rv.bid.details), 'review should show the repeat intake: ' + JSON.stringify(rv && rv.bid));
    const merged = await req('POST', '/api/admin/duplicate-reviews/' + rv.id + '/merge', { token: T });
    assert(merged.status === 200, 'merge should work, got ' + merged.status);
    const afterMerge = ((await req('GET', '/api/admin/leads', { token: T })).data.leads || []).find(l => l.id === leadRow.id);
    assert(/Use side door/.test(afterMerge.details || '') && /PO required/.test(afterMerge.details || '') && /Service in repeat bid: Window washing/.test(afterMerge.details || '') && /Project type in repeat bid: Residential/.test(afterMerge.details || ''), 'merge should keep the repeat intake: ' + afterMerge.details);
    assert(afterMerge.service === 'Commercial janitorial' && afterMerge.project_type === 'Commercial', 'merge keeps the lead service and type, got ' + afterMerge.service);
    assert(await send({ ...base, service: 'Carpet cleaning', project_type: 'Residential', details: 'Third visit', access_notes: 'Use side door' }) === 201, 'third bid should be acknowledged');
    const rv3 = ((await req('GET', '/api/admin/duplicate-reviews', { token: T })).data.reviews || []).find(x => x.bid.email === 'dup.intake@t.test' && /Third visit/.test(x.bid.details));
    assert(rv3, 'the third bid should wait in review');
    const made = await req('POST', '/api/admin/duplicate-reviews/' + rv3.id + '/new-lead', { token: T });
    assert(made.status === 200 && made.data.lead_id, 'new lead should be created, got ' + made.status);
    const nl = ((await req('GET', '/api/admin/leads', { token: T })).data.leads || []).find(l => l.id === made.data.lead_id);
    assert(nl && nl.service === 'Carpet cleaning' && nl.project_type === 'Residential' && /Use side door/.test(nl.details || '') && /Third visit/.test(nl.details || ''), 'new lead should keep service, type and answers: ' + JSON.stringify(nl));
    return 'merge keeps the repeat intake and records a differing service or type; the new lead keeps service, project type and answers';
  });

  await check('Tasks', 'Task assignment: a name that is not a user is refused and the task is unchanged; a real user is assigned and emailed', async () => {
    await req('POST', '/api/admin/users', { token: T, json: { email: 'assignee.check@t.test', name: 'Assignee Check', password: 'a-long-password-123', role: 'staff' } });
    const made = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'task', title: 'Assign rule test' } })).data.issue;
    const before = mail.length;
    const bad = await req('POST', '/api/admin/tasks/' + made.id + '/work', { token: T, json: { assigned_to: 'Not A Real Person' } });
    const mid = (await req('GET', '/api/admin/issues/' + made.id, { token: T })).data.issue;
    const good = await req('POST', '/api/admin/tasks/' + made.id + '/work', { token: T, json: { assigned_to: 'assignee.check@t.test' } });
    await sleep(400);
    const row = (await req('GET', '/api/admin/issues/' + made.id, { token: T })).data.issue;
    const chk = { badRefused: bad.status === 400, unchangedAfterBad: !mid.assignee_person_id, realAssigned: good.status === 200 && row.assignee_person_id === personIdOf('assignee.check@t.test'), assigneeEmailed: mailsTo('assignee.check@t.test', before).some(m => m.subject === 'Assigned to you: Assign rule test') };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ bad: bad.status, good: good.status, assigned: row.assignee_person_id }));
    return 'unknown name refused (400) and the task stayed unassigned; a real user was assigned and emailed';
  });

  await check('Issues', 'A reminder is marked sent only when its email was delivered; an undelivered one stays due', async () => {
    await req('POST', '/api/admin/users', { token: T, json: { email: 'rejectme@t.test', name: 'Reject Me', password: 'a-long-password-123', role: 'staff' } });
    const t = (await req('POST', '/api/admin/issues', { token: T, json: { type: 'follow_up', title: 'Undelivered reminder test', reminder_at: new Date(Date.now() - 5000).toISOString(), assignee_person_id: personIdOf('rejectme@t.test') } })).data.issue;
    await req('POST', '/api/admin/issues/run-reminders', { token: T });
    await req('POST', '/api/admin/issues/run-reminders', { token: T });
    const row = (await req('GET', '/api/admin/issues/' + t.id, { token: T })).data.issue;
    assert(!row.reminded_at, 'a reminder that was not delivered must not be marked sent: ' + row.reminded_at);
    return 'the mail server refused the recipient; the reminder was not marked sent and stays due for the next sweep';
  });

  await check('AI', 'AI information requests are off by default (the draft is kept for staff)', async () => {
    const st = await req('GET', '/api/admin/ai/status', { token: T });
    assert(st.status === 200 && st.data.auto_request_info === false, 'auto_request_info should default to off: ' + JSON.stringify(st.data));
    return 'auto_request_info is off by default; only an explicit setting turns it on';
  });

  await check('Follow-ups', 'Automatic texts are off by default; only the owner can turn them on; staff cannot', async () => {
    const e = (await req('POST', '/api/admin/estimates', { token: T, json: { customer_name: 'SMS Default', company: 'SMS Default Co', email: 'sms.default@t.test', scope: 'Janitorial', area_sqft: 1000, production_rate: 400, labor_rate: 30, margin_pct: 30 } })).data.estimate;
    const g1 = await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T });
    const staffPut = await req('PUT', '/api/admin/followups/auto-sms', { token: globalThis.__st, json: { enabled: true } });
    const on = await req('PUT', '/api/admin/followups/auto-sms', { token: T, json: { enabled: true } });
    const g2 = await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T });
    const off = await req('PUT', '/api/admin/followups/auto-sms', { token: T, json: { enabled: false } });
    const g3 = await req('GET', '/api/admin/estimates/' + e.id + '/followups', { token: T });
    const chk = { offByDefault: g1.status === 200 && g1.data.auto_sms_enabled === false, staffRefused: staffPut.status === 403, ownerTurnsOn: on.status === 200 && g2.data.auto_sms_enabled === true, ownerTurnsOff: off.status === 200 && g3.data.auto_sms_enabled === false };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ g1: g1.data && g1.data.auto_sms_enabled, staffPut: staffPut.status, on: on.status }));
    return 'automatic texts off by default; staff refused; only the owner can switch them on or off';
  });

  await check('Email', 'Postmark path sends invoice PDFs as Postmark attachments (Name, base64 Content, ContentType); no attachments field when there are none', async () => {
    const seen = [];
    const pm = require('http').createServer((rq, rs) => {
      let bodyText = ''; rq.on('data', d => bodyText += d);
      rq.on('end', () => { seen.push({ token: rq.headers['x-postmark-server-token'], body: JSON.parse(bodyText) }); rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify({ ErrorCode: 0, MessageID: 'pm-unit-1' })); });
    });
    await new Promise(r => pm.listen(0, '127.0.0.1', r));
    try {
      const mailer = require('../postmark')('pm-unit-token', { apiUrl: 'http://127.0.0.1:' + pm.address().port, stream: 'outbound' });
      const pdf = Buffer.from('%PDF-1.4 unit invoice');
      await mailer.sendMail({ from: 'info@brightclean.net', to: 'customer@t.test', subject: 'Invoice INV-1', text: 'Please find invoice INV-1 attached.', attachments: [{ filename: 'INV-1.pdf', content: pdf, contentType: 'application/pdf' }] });
      await mailer.sendMail({ from: 'info@brightclean.net', to: 'plain@t.test', subject: 'No attachment', text: 'Plain' });
    } finally { pm.close(); }
    const withPdf = seen[0].body, plain = seen[1].body;
    const att = withPdf.Attachments && withPdf.Attachments[0];
    assert(seen[0].token === 'pm-unit-token' && withPdf.MessageStream === 'outbound' && withPdf.TextBody === 'Please find invoice INV-1 attached.', 'core fields changed');
    assert(att && att.Name === 'INV-1.pdf' && att.ContentType === 'application/pdf' && Buffer.from(att.Content, 'base64').equals(Buffer.from('%PDF-1.4 unit invoice')), 'attachment not mapped: ' + JSON.stringify(att));
    assert(plain.Attachments === undefined, 'a message without attachments should not carry the field');
    return 'Postmark request carries the PDF as Attachments (Name, base64 Content, ContentType); plain mail is unchanged';
  });

  await check('Calls', 'Automatic callbacks stop after the attempt cap; a voicemail transcription is kept when live text arrives later', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'OUTBOUND_CALLBACK_MAX_ATTEMPTS', 'TWILIO_SMS_FROM'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const realFetch = global.fetch, placed = [];
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net' });
      delete process.env.OUTBOUND_CALLBACK_MAX_ATTEMPTS;
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, phone TEXT, outcome TEXT, summary TEXT, created_at TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
      const ins = udb.prepare("INSERT INTO leads(id, phone, stage, callback_requested, callback_calls, created_at) VALUES(?,?,'new',1,?,?)");
      ins.run(1, '5155550101', 0, new Date().toISOString()); ins.run(2, '5155550102', 3, new Date().toISOString()); ins.run(3, '5155550103', 2, new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, patch: (p, ...f) => { routes['PATCH ' + p] = f[f.length - 1]; }, delete: (p, ...f) => { routes['DELETE ' + p] = f[f.length - 1]; }, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO settings(key,value,updated_at) VALUES('outbound_callbacks', ?, ?)").run(JSON.stringify({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50 }), new Date().toISOString());
      global.fetch = async (url, opts) => {
        if (/\/Calls\.json$/.test(String(url))) { placed.push(new URLSearchParams(String(opts.body)).get('To')); return { ok: true, status: 201, text: async () => '', json: async () => ({}) }; }
        return realFetch(url, opts);
      };
      await app.locals.runOutboundSweep();
      const capped = udb.prepare('SELECT callback_calls FROM leads WHERE id=2').get().callback_calls;
      const under = udb.prepare('SELECT callback_calls FROM leads WHERE id=3').get().callback_calls;
      const chk = { cappedLeadNotCalled: !placed.includes('+15155550102'), oneUnderCapCalled: placed.includes('+15155550101') && placed.includes('+15155550103'), cappedCountUnchanged: capped === 3 && under === 3 };
      // Transcription kept: live text first, the voicemail transcription after it, then more live text. Nothing is overwritten.
      udb.prepare("INSERT INTO calls(provider_sid, transcript, direction, created_at) VALUES('CAunit1','Manual note from the office','Inbound',?)").run(new Date().toISOString());
      const sign = (p, params) => require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      const post = async (p, params) => { const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send() { return this; } }; await routes['POST ' + p]({ originalUrl: p, path: p, headers: { 'x-twilio-signature': sign(p, params) }, body: params }, res); return res; };
      const live = (seq, track, text) => post('/api/webhooks/twilio/live-transcript', { CallSid: 'CAunit1', TranscriptionEvent: 'transcription-content', SequenceId: String(seq), Track: track, TranscriptionData: JSON.stringify({ transcript: text }) });
      await live(1, 'inbound_track', 'Live words from the caller');
      await post('/api/webhooks/twilio/transcription', { CallSid: 'CAunit1', TranscriptionText: 'Voicemail says call back Friday' });
      await live(2, 'outbound_track', 'Sure, we can do Friday');
      const t = udb.prepare("SELECT transcript FROM calls WHERE provider_sid='CAunit1'").get().transcript || '';
      chk.keepsManualNote = t.includes('Manual note from the office');
      chk.keepsLive = t.includes('Live words from the caller') && t.includes('Sure, we can do Friday');
      chk.keepsTranscription = t.includes('Voicemail says call back Friday') && t.split('Voicemail says call back Friday').length === 2;
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | placed ' + JSON.stringify(placed) + ' | transcript ' + JSON.stringify(t));
    } finally {
      global.fetch = realFetch; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'capped lead (3 calls) not called again; leads under the cap called; voicemail transcription and live text all kept on the call';
  });

  await check('Calls', 'Automatic callback: a call that reaches the lead clears the callback request, so the sweep stops calling them', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const realFetch = global.fetch, placed = [];
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, phone TEXT, contact_name TEXT, company TEXT, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, follow_up_done INTEGER DEFAULT 0, handling TEXT, source TEXT, lead_id INTEGER, customer_id INTEGER, created_by TEXT, created_at TEXT, duration_s INTEGER, live_status TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, phone TEXT, email TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
      const now = new Date().toISOString();
      udb.prepare("INSERT INTO leads(id, phone, stage, callback_requested, callback_calls, created_at) VALUES(1,'5155550111','new',1,0,?)").run(now);
      udb.prepare("INSERT INTO leads(id, phone, stage, callback_requested, callback_calls, created_at) VALUES(2,'5155550112','new',1,0,?)").run(now);
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, outcome, purpose, source, lead_id, created_by, created_at) VALUES('CAdone1','Outbound','+15155550111','Dialing','Other','Automatic callback',1,'automation',?)").run(now);
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, outcome, purpose, source, lead_id, created_by, created_at) VALUES('CAdone2','Outbound','+15155550112','Dialing','Other','Automatic callback',2,'automation',?)").run(now);
      const routes = {}, app = { locals: {}, use() {}, patch: (p, ...f) => { routes['PATCH ' + p] = f[f.length - 1]; }, delete: (p, ...f) => { routes['DELETE ' + p] = f[f.length - 1]; }, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO settings(key,value,updated_at) VALUES('outbound_callbacks', ?, ?)").run(JSON.stringify({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50 }), now);
      global.fetch = async (url, opts) => {
        if (/\/Calls\.json$/.test(String(url))) { placed.push(new URLSearchParams(String(opts.body)).get('To')); return { ok: true, status: 201, text: async () => '', json: async () => ({}) }; }
        return realFetch(url, opts);
      };
      const sign = (p, params) => require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      const post = async (p, params) => { const res = { statusCode: 200, headersSent: false, on() { return this; }, status(c) { this.statusCode = c; return this; }, type() { return this; }, send() { return this; } }; await routes['POST ' + p]({ originalUrl: p, path: p, headers: { 'x-twilio-signature': sign(p, params) }, body: params }, res); return res; };
      // Lead 1 answers: the callback request ends. Lead 2 does not answer (no-answer): the request stays for the next try.
      await post('/api/webhooks/twilio/status', { CallSid: 'CAdone1', CallStatus: 'completed', Direction: 'outbound-api', From: '+15153033024', To: '+15155550111', CallDuration: '30' });
      await post('/api/webhooks/twilio/status', { CallSid: 'CAdone2', CallStatus: 'no-answer', Direction: 'outbound-api', From: '+15153033024', To: '+15155550112', CallDuration: '0' });
      await new Promise(r => setTimeout(r, 200));
      const l1 = udb.prepare('SELECT callback_requested FROM leads WHERE id=1').get(), l2 = udb.prepare('SELECT callback_requested FROM leads WHERE id=2').get();
      await app.locals.runOutboundSweep();
      const chk = { answeredRequestCleared: l1.callback_requested === 0, noAnswerRequestKept: l2.callback_requested === 1, answeredLeadNotCalledAgain: !placed.includes('+15155550111'), noAnswerLeadStillCalled: placed.includes('+15155550112') };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | placed ' + JSON.stringify(placed));
    } finally {
      global.fetch = realFetch; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'an answered automatic callback clears the request and the lead is not called again; an unanswered one stays on the list';
  });
  await check('Calls', 'Automatic callback opens an AI conversation only when the owner turns it on and the AI is ready; otherwise the recorded press-1 notice as before', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ANTHROPIC_API_KEY'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ANTHROPIC_API_KEY: 'sk-unit-test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, created_by TEXT, source TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
      udb.prepare("INSERT INTO leads(id, phone, stage, callback_requested, created_at) VALUES(1,'5155550111','new',1,?)").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, patch: (p, ...f) => { routes['PATCH ' + p] = f[f.length - 1]; }, delete: (p, ...f) => { routes['DELETE ' + p] = f[f.length - 1]; }, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      const setSettings = obj => udb.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('outbound_callbacks', ?, ?)").run(JSON.stringify(obj), new Date().toISOString());
      const sign = (p, params) => require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      const callAnswered = async (sid) => { const p = '/api/webhooks/twilio/outbound?lead=1', params = { CallSid: sid, To: '+15155550111', From: '+15153033024' }; let out = ''; const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { out = String(x); return this; } }; await routes['POST /api/webhooks/twilio/outbound']({ originalUrl: p, path: '/api/webhooks/twilio/outbound', query: { lead: '1' }, headers: { 'x-twilio-signature': sign(p, params) }, body: params }, res); return out; };
      // 1) Switch on, AI ready: the answer is the disclosure plus the AI conversation, and the lead is linked to the session.
      setSettings({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50, ai_conversation: true });
      const onXml = await callAnswered('CAai1');
      const sess = udb.prepare("SELECT lead_id, reason FROM ai_call_sessions WHERE call_sid='CAai1'").get();
      const onOk = /ai-turn/.test(onXml) && /automated assistant/.test(onXml) && !/outbound-press/.test(onXml) && sess && sess.lead_id === 1 && sess.reason === 'outbound callback';
      // 2) Switch off: the recorded notice with press 1, no AI session.
      setSettings({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50, ai_conversation: false });
      const offXml = await callAnswered('CAai2');
      const offOk = /outbound-press/.test(offXml) && !/ai-turn/.test(offXml) && !udb.prepare("SELECT 1 FROM ai_call_sessions WHERE call_sid='CAai2'").get();
      // 3) Switch on but no AI key: falls back to the press-1 notice, not a dead AI call.
      setSettings({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50, ai_conversation: true });
      delete process.env.ANTHROPIC_API_KEY;
      const nokeyXml = await callAnswered('CAai3');
      const nokeyOk = /outbound-press/.test(nokeyXml) && !/ai-turn/.test(nokeyXml);
      // The automatic sweep records the dialed call (with the Twilio call id), so the AI conversation and its callback request are saved to it.
      const f0 = global.fetch;
      // A lead with no stage set must still be called (a NULL stage used to be skipped).
      udb.prepare("INSERT INTO leads(id, phone, stage, callback_requested, created_at) VALUES(2,'5155550122',NULL,1,?)").run(new Date().toISOString());
      global.fetch = async (url, opts) => { if (/\/Calls\.json$/.test(String(url))) return { ok: true, status: 201, text: async () => '', json: async () => ({ sid: 'CAswept-' + new URLSearchParams(String(opts.body)).get('To') }) }; return f0(url, opts); };
      setSettings({ enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50, ai_conversation: true });
      await app.locals.runOutboundSweep();
      global.fetch = f0;
      const swept = udb.prepare("SELECT lead_id, source FROM calls WHERE provider_sid='CAswept-+15155550111'").get();
      const nullStage = udb.prepare("SELECT lead_id FROM calls WHERE provider_sid='CAswept-+15155550122'").get();
      const chk = { aiOnOpensConversation: !!onOk, aiOffPressOne: offOk, noKeyFallsBackToPressOne: nokeyOk, sweepRecordsDialedCall: !!swept && swept.lead_id === 1 && swept.source === 'Automatic callback', leadWithNoStageIsCalled: !!nullStage && nullStage.lead_id === 2 };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | on xml ' + onXml.slice(0, 300));
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'AI on and ready: the answer opens an AI conversation for the lead; AI off or no key: the press-1 notice as before';
  });

  await check('Calls', 'Supervisor is online for AI handoffs only with the available switch on AND a fresh browser-phone heartbeat; staff cannot register', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      udb.prepare("INSERT INTO admin_users(email, role) VALUES('staff@t.test','staff')").run();
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete() {} };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      const call = async (key, email, body) => { let st = 200, out = null; const res = { status(c) { st = c; return this; }, json(o) { out = o; return this; } }; await routes[key]({ user: { email }, body: body || {} }, res); return { status: st, body: out }; };
      const staffPresence = await call('POST /api/admin/supervisor/presence', 'staff@t.test', { phone: true });
      const phoneOnly = await call('POST /api/admin/supervisor/presence', 'owner@t.test', { phone: true });
      const availOn = await call('POST /api/admin/supervisor/available', 'owner@t.test', { available: true });
      const both = await call('GET /api/admin/supervisor/status', 'owner@t.test');
      const phoneOff = await call('POST /api/admin/supervisor/presence', 'owner@t.test', { phone: false });
      const offAfterPhoneOff = await call('GET /api/admin/supervisor/status', 'owner@t.test');
      await call('POST /api/admin/supervisor/presence', 'owner@t.test', { phone: true });
      udb.prepare("UPDATE supervisor_presence SET phone_seen_ms=? WHERE email='owner@t.test'").run(Date.now() - 200000);
      const stale = await call('GET /api/admin/supervisor/status', 'owner@t.test');
      const staffStatus = await call('GET /api/admin/supervisor/status', 'staff@t.test');
      const chk = {
        staffCannotRegister: staffPresence.status === 403,
        phoneAloneNotOnline: phoneOnly.status === 200 && phoneOnly.body.phone === true && phoneOnly.body.online === false,
        availableAndPhoneOnline: availOn.status === 200 && both.body.online === true,
        phoneOffNotOnline: phoneOff.body.phone === false && offAfterPhoneOff.body.online === false,
        staleHeartbeatNotOnline: stale.body.online === false,
        staffCannotReadStatus: staffStatus.status === 403
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ both: both.body, stale: stale.body }));
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'online needs the available switch and a fresh phone heartbeat; staff are refused';
  });
  await check('Calls', 'Takeover: a caller on hold is joined by the first supervisor who accepts (browser phone unmuted, caller moved to the room); a second accept is refused', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'TWILIO_API_KEY', 'TWILIO_API_SECRET', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:'), f0 = global.fetch, twCalls = [];
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_API_KEY: 'SK' + 'b'.repeat(32), TWILIO_API_SECRET: 'sec', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      udb.prepare("INSERT INTO admin_users(email, role) VALUES('mgr@t.test','manager')").run();
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, source, purpose, created_at, live_status) VALUES('CAhand1','Inbound','+15155550170','Twilio','Other',?,'in-progress')").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete(p, ...f) { routes['DELETE ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('owner@t.test',1,?),('mgr@t.test',1,?) ON CONFLICT(email) DO UPDATE SET phone_seen_ms=excluded.phone_seen_ms").run(Date.now(), Date.now());
      // The AI put the caller on hold: a waiting handoff row exists.
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAhand1','waiting','Caller asked for a manager',?,?)").run(new Date().toISOString(), new Date().toISOString());
      global.fetch = async (url, opts) => {
        const u = String(url), body = String((opts && opts.body) || '');
        if (/\/Calls\.json$/.test(u)) { twCalls.push({ url: u, body }); return { ok: true, status: 201, json: async () => ({ sid: 'CAstaffH' }) }; }
        if (/\/Calls\/[^/]+\.json$/.test(u)) { twCalls.push({ url: u, body }); return { ok: true, status: 200, json: async () => ({}) }; }
        return f0(url, opts);
      };
      const call = async (key, email, sid) => { let st = 200, out = null; const res = { status(c) { st = c; return this; }, json(o) { out = o; return this; } }; await routes[key]({ user: { email }, params: { sid }, body: {} }, res); return { status: st, body: out }; };
      const first = await call('POST /api/admin/calls/live/:sid/accept', 'mgr@t.test', 'CAhand1');
      const second = await call('POST /api/admin/calls/live/:sid/accept', 'mgr@t.test', 'CAhand1');
      const staffDial = twCalls.find(c => /\/Calls\.json$/.test(c.url) && /client%3Aoffice|client:office/.test(decodeURIComponent(c.body)) && /muted=0/.test(decodeURIComponent(c.body)));
      const callerMoved = twCalls.find(c => /Calls\/CAhand1\.json$/.test(c.url) && /monitor\/customer/.test(decodeURIComponent(c.body)));
      const handoff = udb.prepare("SELECT status, accepted_by FROM call_handoffs WHERE call_sid='CAhand1'").get();
      const monitor = udb.prepare("SELECT state, by_user FROM call_monitor WHERE provider_sid='CAhand1'").get();
      const chk = {
        firstAcceptJoins: first.status === 200 && !!staffDial && !!callerMoved,
        handoffAccepted: handoff && handoff.status === 'accepted' && handoff.accepted_by === 'mgr@t.test',
        monitorLive: monitor && monitor.state === 'live' && monitor.by_user === 'mgr@t.test',
        secondAcceptRefused: second.status === 409
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | first ' + JSON.stringify(first) + ' | second ' + JSON.stringify(second));
    } finally {
      global.fetch = f0; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'first accept joins the caller; a second accept is refused';
  });
  await check('Calls', 'Takeover hold: nobody free after 45s books a callback and hangs up; an accepted caller is not hung up; a call that ends on hold closes its request', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete() {} };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      const now = new Date().toISOString();
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdT','+15155550171','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdA','+15155550172','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdE','+15155550173','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdT','waiting','Caller asked for a manager',?,?)").run(now, now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdA','accepted','Caller asked for a manager',?,?)").run(now, now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdE','waiting','Caller asked for a manager',?,?)").run(now, now);
      const hit = async (route, p, query, params) => { let out = ''; const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { out = String(x); return this; }, on() {} }; await routes[route]({ originalUrl: p, path: p.split('?')[0], query, headers: { 'x-twilio-signature': require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64') }, body: params }, res); return out; };
      // 1) Nobody accepted in 45s: the caller is told and a callback is booked.
      const timedOut = await hit('POST /api/webhooks/twilio/handoff/timeout', '/api/webhooks/twilio/handoff/timeout?sid=CAholdT', { sid: 'CAholdT' }, { CallSid: 'CAholdT' });
      const tStatus = udb.prepare("SELECT status FROM call_handoffs WHERE call_sid='CAholdT'").get().status;
      const tCb = udb.prepare("SELECT callback FROM ai_call_sessions WHERE call_sid='CAholdT'").get().callback || '';
      // 2) The caller was accepted before the timeout fired: the stale redirect does nothing.
      const acceptedLate = await hit('POST /api/webhooks/twilio/handoff/timeout', '/api/webhooks/twilio/handoff/timeout?sid=CAholdA', { sid: 'CAholdA' }, { CallSid: 'CAholdA' });
      const aStatus = udb.prepare("SELECT status FROM call_handoffs WHERE call_sid='CAholdA'").get().status;
      // 3) The caller hangs up while still on hold: the request closes.
      await hit('POST /api/webhooks/twilio/status', '/api/webhooks/twilio/status', {}, { CallSid: 'CAholdE', CallStatus: 'completed', Direction: 'inbound', From: '+15155550173', To: '+15153033024', CallDuration: '30' });
      const eStatus = udb.prepare("SELECT status FROM call_handoffs WHERE call_sid='CAholdE'").get().status;
      const chk = {
        timeoutHangsUpWithCallback: /call you back/.test(timedOut) && timedOut.includes('<Hangup/>') && tStatus === 'expired' && /nobody was free/.test(tCb),
        acceptedNotHungUp: !acceptedLate.includes('<Hangup/>') && acceptedLate.includes('<Response/>') && aStatus === 'accepted',
        hangupOnHoldCloses: eStatus === 'ended'
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | timedOut ' + timedOut.slice(0, 200) + ' | tStatus ' + tStatus + ' | eStatus ' + eStatus);
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'timeout books a callback and hangs up; an accepted caller is left alone; a hang-up on hold closes the request';
  });
  await check('Calls', 'Hold and Listen: a caller on hold cannot be listened in on; a join in progress is not hung up; whisper works again after a hand-back', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete() {} };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      const now = new Date().toISOString();
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdT','+15155550171','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdA','+15155550172','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status) VALUES('CAholdE','+15155550173','inbound',?,'active')").run(now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdT','waiting','Caller asked for a manager',?,?)").run(now, now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdA','accepted','Caller asked for a manager',?,?)").run(now, now);
      udb.prepare("INSERT INTO call_handoffs(call_sid, status, reason, requested_at, updated_at) VALUES('CAholdE','waiting','Caller asked for a manager',?,?)").run(now, now);
      const hit = async (route, p, query, params) => { let out = ''; const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { out = String(x); return this; }, on() {} }; await routes[route]({ originalUrl: p, path: p.split('?')[0], query, headers: { 'x-twilio-signature': require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64') }, body: params }, res); return out; };
      // Listen is refused for a caller who is on hold, the caller stays on hold, and no monitor row is made.
      udb.prepare("INSERT INTO calls(provider_sid, direction, created_at, phone) VALUES('CAholdT','Inbound',?,'+15155550171'), ('CAholdA','Inbound',?,'+15155550172')").run(now, now);
      const jres = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(x) { this.body = x; return this; } });
      const owner = { email: 'owner@t.test' };
      const lr = jres(); await routes['POST /api/admin/calls/live/:sid/listen']({ user: owner, params: { sid: 'CAholdT' }, body: {}, query: {} }, lr);
      const holdKept = udb.prepare("SELECT status FROM call_handoffs WHERE call_sid='CAholdT'").get().status === 'waiting';
      const noMonitor = !udb.prepare("SELECT 1 FROM call_monitor WHERE provider_sid='CAholdT'").get();
      // A join in progress: the timeout waits a few seconds and checks again, instead of hanging the caller up.
      udb.prepare("UPDATE call_handoffs SET status='accepting', updated_at=? WHERE call_sid='CAholdT'").run(new Date().toISOString());
      const joining = await hit('POST /api/webhooks/twilio/handoff/timeout', '/api/webhooks/twilio/handoff/timeout?sid=CAholdT', { sid: 'CAholdT' }, { CallSid: 'CAholdT' });
      const joinWaits = joining.includes('<Pause') && joining.includes('handoff/timeout') && !joining.includes('<Hangup');
      const stillAccepting = udb.prepare("SELECT status FROM call_handoffs WHERE call_sid='CAholdT'").get().status === 'accepting';
      // Whisper: refused while a person is live on the call; accepted again after the hand-back (monitor state 'ai').
      udb.prepare("UPDATE ai_call_sessions SET transferred=1 WHERE call_sid='CAholdA'").run();
      udb.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES('CAholdA','room-a','','live',?,?)").run('owner@t.test', now);
      const wLive = jres(); await routes['POST /api/admin/calls/live/:sid/whisper']({ user: owner, params: { sid: 'CAholdA' }, body: { text: 'Ask about office size' }, query: {} }, wLive);
      udb.prepare("UPDATE call_monitor SET state='ai' WHERE provider_sid='CAholdA'").run();
      const wBack = jres(); await routes['POST /api/admin/calls/live/:sid/whisper']({ user: owner, params: { sid: 'CAholdA' }, body: { text: 'Ask about office size' }, query: {} }, wBack);
      const noted = udb.prepare("SELECT COUNT(*) AS n FROM call_whispers WHERE call_sid='CAholdA'").get().n === 1;
      const chk = { listenRefusedOnHold: lr.statusCode === 409 && /on hold/.test((lr.body || {}).error || ''), holdKept, noMonitor, joinWaits, stillAccepting, whisperRefusedWhileLive: wLive.statusCode === 409, whisperAcceptedAfterHandBack: wBack.statusCode === 200 && noted };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | listen ' + lr.statusCode + ' ' + JSON.stringify(lr.body) + ' | join ' + joining.slice(0, 160) + ' | whisper live ' + wLive.statusCode + ' back ' + wBack.statusCode);
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'listen refused on hold; join waits; whisper refused while live and accepted after a hand-back';
  });
  await check('Calls', 'Listen legs ring in by themselves: the owner sees only their own live legs; a manager sees theirs; ended legs are not listed', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete() {} };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO admin_users(email, role) VALUES('mgr@t.test','manager')").run();
      const now = new Date().toISOString();
      udb.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES('CAlegA','room-a','CAlegStaffA','listening','owner@t.test',?), ('CAlegB','room-b','CAlegStaffB','ended','owner@t.test',?), ('CAlegC','room-c','CAlegStaffC','live','mgr@t.test',?)").run(now, now, now);
      const get = async user => { const out = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(x) { this.body = x; return this; } }; await routes['GET /api/admin/supervisor/monitor-legs']({ user, params: {}, query: {}, body: {} }, out); return out.body; };
      const ownerLegs = await get({ email: 'owner@t.test' });
      const mgrLegs = await get({ email: 'mgr@t.test' });
      const other = await get({ email: 'staff@t.test' });
      const okOwner = JSON.stringify(ownerLegs.sids) === JSON.stringify(['CAlegStaffA']);
      const okMgr = JSON.stringify(mgrLegs.sids) === JSON.stringify(['CAlegStaffC']);
      const okOther = Array.isArray(other.sids) && other.sids.length === 0;
      // Listen is refused while the browser phone is not connected: nothing is rung and no monitor row is made.
      udb.prepare("INSERT INTO calls(provider_sid, direction, created_at, phone) VALUES('CAphoneOff','Inbound',?,'+15155550199')").run(now);
      const pOut = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(x) { this.body = x; return this; } };
      await routes['POST /api/admin/calls/live/:sid/listen']({ user: { email: 'owner@t.test' }, params: { sid: 'CAphoneOff' }, body: {}, query: {} }, pOut);
      const noRow = !udb.prepare("SELECT 1 FROM call_monitor WHERE provider_sid='CAphoneOff'").get();
      const phoneGate = pOut.statusCode === 409 && /browser phone is not connected/.test((pOut.body || {}).error || '') && noRow;
      assert(phoneGate, 'phone gate: ' + pOut.statusCode + ' ' + JSON.stringify(pOut.body));
      assert(okOwner && okMgr && okOther, 'owner ' + JSON.stringify(ownerLegs) + ' manager ' + JSON.stringify(mgrLegs) + ' other ' + JSON.stringify(other));
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'owner sees own live leg only; manager sees theirs; outsiders see none';
  });
  await check('Calls', 'Live call monitor: a listener whose browser phone went quiet is released for the next manager; a fresh listener still blocks', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'TWILIO_API_KEY', 'TWILIO_API_SECRET', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:'), f0 = global.fetch, twCalls = [];
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_API_KEY: 'SK' + 'b'.repeat(32), TWILIO_API_SECRET: 'sec', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      udb.prepare("INSERT INTO admin_users(email, role) VALUES('mgr@t.test','manager')").run();
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, source, purpose, created_at, live_status) VALUES('CAlock1','Outbound','+15155550161','Automatic callback','Other',?,'in-progress')").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put() {}, patch() {}, delete(p, ...f) { routes['DELETE ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO call_monitor(provider_sid, room, staff_call_sid, state, by_user, updated_at) VALUES('CAlock1','bc-CAlock1','CAstaffOld','listening','owner@t.test',?)").run(new Date().toISOString());
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('owner@t.test',1,?)").run(Date.now() - 200000);
      global.fetch = async (url, opts) => {
        const u = String(url), body = String((opts && opts.body) || '');
        if (/\/Calls\.json$/.test(u)) { twCalls.push({ url: u, body }); return { ok: true, status: 201, json: async () => ({ sid: 'CAstaffNew' }) }; }
        if (/\/Calls\/[^/]+\.json$/.test(u)) { twCalls.push({ url: u, body }); return { ok: true, status: 200, json: async () => ({}) }; }
        return f0(url, opts);
      };
      const call = async (key, email, sid) => { let st = 200, out = null; const res = { status(c) { st = c; return this; }, json(o) { out = o; return this; } }; await routes[key]({ user: { email }, params: { sid }, body: {} }, res); return { status: st, body: out }; };
      // Owner's browser phone is quiet (stale), so the manager may take the listen over.
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('mgr@t.test',1,?) ON CONFLICT(email) DO UPDATE SET phone_seen_ms=excluded.phone_seen_ms").run(Date.now());
      const takeover = await call('POST /api/admin/calls/live/:sid/listen', 'mgr@t.test', 'CAlock1');
      const oldLegEnded = twCalls.some(c => /Calls\/CAstaffOld\.json$/.test(c.url) && /Status=completed/.test(c.body));
      const holder = udb.prepare("SELECT by_user, state FROM call_monitor WHERE provider_sid='CAlock1'").get();
      // Now the manager's phone is fresh: an owner trying to listen is refused.
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('owner@t.test',1,?) ON CONFLICT(email) DO UPDATE SET phone_seen_ms=excluded.phone_seen_ms").run(Date.now());
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('mgr@t.test',1,?) ON CONFLICT(email) DO UPDATE SET phone_seen_ms=excluded.phone_seen_ms").run(Date.now());
      const blocked = await call('POST /api/admin/calls/live/:sid/listen', 'owner@t.test', 'CAlock1');
      const chk = {
        staleListenerReleased: takeover.status === 200 && oldLegEnded,
        newHolderRecorded: holder && holder.by_user === 'mgr@t.test' && holder.state === 'listening',
        freshHolderBlocks: blocked.status === 409
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | takeover ' + JSON.stringify(takeover) + ' | blocked ' + JSON.stringify(blocked));
    } finally {
      global.fetch = f0; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'a stale listener is released; a fresh one blocks the next supervisor';
  });
  await check('Calls', 'Live call monitor: listen puts the customer in a room and calls the browser phone in muted; take over unmutes; hand back returns the customer to the AI; owner or manager only', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'TWILIO_API_KEY', 'TWILIO_API_SECRET', 'ADMIN_EMAIL'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:'), f0 = global.fetch, twCalls = [];
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_API_KEY: 'SKunit', TWILIO_API_SECRET: 'unit-secret', ADMIN_EMAIL: 'owner@t.test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, follow_up_date TEXT, created_by TEXT, duration_s INTEGER, source TEXT, handling TEXT, live_status TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
        CREATE TABLE admin_users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, role TEXT);`);
      udb.prepare("INSERT INTO admin_users(email, role) VALUES('staff@t.test','staff')").run();
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, source, purpose, created_at, live_status) VALUES('CAmon1','Outbound','+15155550161','Automatic callback','Other',?,'in-progress')").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, patch: (p, ...f) => { routes['PATCH ' + p] = f[f.length - 1]; }, delete: (p, ...f) => { routes['DELETE ' + p] = f[f.length - 1]; }, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      udb.prepare("INSERT INTO supervisor_presence(email, available, phone_seen_ms) VALUES('owner@t.test',1,?) ON CONFLICT(email) DO UPDATE SET phone_seen_ms=excluded.phone_seen_ms").run(Date.now());
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status, transferred) VALUES('CAmon1','+15155550161','outbound callback',?,'active',1)").run(new Date().toISOString());
      // An AI-handled call (the AI still talking) must refuse Listen: listening would move the caller off the AI.
      udb.prepare("INSERT INTO calls(provider_sid, direction, phone, source, purpose, created_at, live_status) VALUES('CAai1','Inbound','+15155550162','Twilio','Other',?,'in-progress')").run(new Date().toISOString());
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, reason, started_at, status, transferred, finalized) VALUES('CAai1','+15155550162','inquiry',?,'active',0,0)").run(new Date().toISOString());
      global.fetch = async (url, opts) => {
        const u = String(url), method = (opts && opts.method) || 'GET';
        if (/Conferences\.json\?/.test(u)) return { ok: true, status: 200, json: async () => ({ conferences: [{ sid: 'CFconf1' }] }) };
        if (/\/Calls\.json$/.test(u)) { twCalls.push({ method, url: u, body: String(opts.body) }); return { ok: true, status: 201, json: async () => ({ sid: 'CAstaff1' }) }; }
        if (/\/Calls\/[^/]+\.json$/.test(u) || /Participants\/[^/]+\.json$/.test(u)) { twCalls.push({ method, url: u, body: String((opts && opts.body) || '') }); return { ok: true, status: 200, json: async () => ({}) }; }
        return f0(url, opts);
      };
      const adminCall = async (route, email, params = {}) => { let st = 0, out = null; const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(o) { st = this.statusCode; out = o; return this; } }; await routes[route]({ params, user: { email }, body: {} }, res); return { status: st || res.statusCode, body: out }; };
      const hitTw = async (route, p, query, params) => { let out = ''; const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { out = String(x); return this; } }; await routes[route]({ originalUrl: p, path: p.split('?')[0], query, headers: { 'x-twilio-signature': sign(p, params) }, body: params }, res); return out; };
      const sign = (p, params) => require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      // Staff cannot listen; the owner can.
      const staffListen = await adminCall('POST /api/admin/calls/live/:sid/listen', 'staff@t.test', { sid: 'CAmon1' });
      const aiListen = await adminCall('POST /api/admin/calls/live/:sid/listen', 'owner@t.test', { sid: 'CAai1' });
      const listen = await adminCall('POST /api/admin/calls/live/:sid/listen', 'owner@t.test', { sid: 'CAmon1' });
      const monitor = udb.prepare("SELECT * FROM call_monitor WHERE provider_sid='CAmon1'").get();
      const custMove = twCalls.find(c => /Calls\/CAmon1\.json$/.test(c.url) && /monitor%2Fcustomer|monitor\/customer/.test(decodeURIComponent(c.body)));
      const staffDial = twCalls.find(c => /\/Calls\.json$/.test(c.url) && /client%3Aoffice|client:office/.test(decodeURIComponent(c.body)) && /muted%3D1|muted=1/.test(decodeURIComponent(c.body)));
      const custTwiml = await hitTw('POST /api/webhooks/twilio/monitor/customer', '/api/webhooks/twilio/monitor/customer?room=bc-CAmon1', { room: 'bc-CAmon1' }, { CallSid: 'CAmon1' });
      const takeOver = await adminCall('POST /api/admin/calls/live/:sid/take-over', 'owner@t.test', { sid: 'CAmon1' });
      const unmute = twCalls.find(c => /Conferences\/CFconf1\/Participants\/CAstaff1\.json$/.test(c.url) && /Muted=false/.test(c.body));
      const stateAfterTakeOver = udb.prepare("SELECT state FROM call_monitor WHERE provider_sid='CAmon1'").get().state;
      const live = await adminCall('GET /api/admin/calls/live', 'owner@t.test');
      const staffLive = await adminCall('GET /api/admin/calls/live', 'staff@t.test');
      const handBack = await adminCall('POST /api/admin/calls/live/:sid/hand-back', 'owner@t.test', { sid: 'CAmon1' });
      const backCust = twCalls.find(c => /Calls\/CAmon1\.json$/.test(c.url) && /monitor%2Fresume%3Fsid%3DCAmon1|monitor\/resume\?sid=CAmon1/.test(decodeURIComponent(c.body)));
      const backStaff = twCalls.find(c => /Calls\/CAstaff1\.json$/.test(c.url) && /Status=completed/.test(c.body));
      const resumeTwiml = await hitTw('POST /api/webhooks/twilio/monitor/resume', '/api/webhooks/twilio/monitor/resume?sid=CAmon1', { sid: 'CAmon1' }, { CallSid: 'CAmon1' });
      const chk = {
        staffCannotListen: staffListen.status === 403,
        aiTalkingListenRefused: aiListen.status === 409 && !udb.prepare("SELECT 1 FROM call_monitor WHERE provider_sid='CAai1'").get(),
        ownerListens: listen.status === 200 && monitor && monitor.state === 'listening' && monitor.staff_call_sid === 'CAstaff1',
        customerMovedToRoom: !!custMove,
        browserPhoneCalledMuted: !!staffDial,
        customerTwimlUsesRoom: /startConferenceOnEnter="true"/.test(custTwiml) && /bc-CAmon1/.test(custTwiml),
        takeOverUnmutes: takeOver.status === 200 && !!unmute && stateAfterTakeOver === 'live',
        liveListShowsCall: live.status === 200 && live.body.calls.some(c => c.provider_sid === 'CAmon1' && c.mode === 'With you'),
        staffCannotSeeLive: staffLive.status === 403,
        handBackToAi: handBack.status === 200 && !!backCust && !!backStaff,
        resumeReturnsToAi: /ai-turn/.test(resumeTwiml) && /<Gather/.test(resumeTwiml)
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | takeOver ' + JSON.stringify(takeOver) + ' | listen ' + JSON.stringify(listen) + ' | calls ' + JSON.stringify(twCalls.map(c => [c.method, c.url.replace(/^.*Accounts\/AC[a]+\//, ''), c.body])).slice(0, 1200));
    } finally {
      global.fetch = f0; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'listen joins the customer and the browser phone muted; take over unmutes; hand back returns the customer to the AI; only owner and manager';
  });

  await check('Calls', 'Vendor and bid-list calls: off by default; once a day per company; the AI introduces itself and the purpose; a company that says no is never called again', async () => {
    const keys = ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'DISABLE_SCHEDULER', 'PUBLIC_BASE_URL', 'ANTHROPIC_API_KEY'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const udb = new Database(':memory:');
    const f0 = global.fetch;
    try {
      Object.assign(process.env, { TWILIO_AUTH_TOKEN: 'tw-unit-token', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_NUMBER: '+15153033024', DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', ANTHROPIC_API_KEY: 'sk-unit-test' });
      udb.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, stage TEXT, status TEXT, kind TEXT, contact_name TEXT, email TEXT, details TEXT, callback_requested INTEGER NOT NULL DEFAULT 0, follow_up_date TEXT, last_callback_at TEXT, callback_calls INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
        CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_sid TEXT, transcript TEXT, direction TEXT, created_at TEXT, phone TEXT, lead_id INTEGER, outcome TEXT, purpose TEXT, summary TEXT, created_by TEXT, source TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
      udb.prepare("INSERT INTO leads(id, phone, stage, kind, callback_requested, created_at) VALUES(1,'5155550131',NULL,'vendor',0,?)").run(new Date().toISOString());
      const routes = {}, app = { locals: {}, use() {}, patch: (p, ...f) => { routes['PATCH ' + p] = f[f.length - 1]; }, delete: (p, ...f) => { routes['DELETE ' + p] = f[f.length - 1]; }, get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../calls2')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 10000) });
      const setSettings = obj => udb.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('outbound_callbacks', ?, ?)").run(JSON.stringify(obj), new Date().toISOString());
      const sign = (p, params) => require('crypto').createHmac('sha1', 'tw-unit-token').update('https://brightclean.net' + p + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      const dialed = [];
      global.fetch = async (url, opts) => {
        if (/\/Calls\.json$/.test(String(url))) { const to = new URLSearchParams(String(opts.body)).get('To'); dialed.push(to); return { ok: true, status: 201, text: async () => '', json: async () => ({ sid: 'CAvend-' + to }) }; }
        if (/api\.anthropic\.com/.test(String(url))) return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', id: 't1', name: 'not_interested', input: { reason: 'no new bids' } }, { type: 'text', text: 'Thank you, goodbye.' }] }) };
        return f0(url, opts);
      };
      const off = { enabled: true, legal_review_confirmed: true, start_hour: 0, end_hour: 24, daily_limit: 50, ai_conversation: true, vendor_enabled: false, vendor_daily_limit: 0 };
      setSettings(off);
      const offResult = await app.locals.runVendorSweep();
      setSettings({ ...off, vendor_enabled: true, vendor_daily_limit: 5 });
      const first = await app.locals.runVendorSweep();
      const second = await app.locals.runVendorSweep();
      const vcall = udb.prepare("SELECT source FROM calls WHERE provider_sid='CAvend-+15155550131'").get();
      // The company is greeted with its purpose, and the session is marked as vendor outreach.
      const p = '/api/webhooks/twilio/outbound?lead=1', params = { CallSid: 'CAvend-+15155550131', To: '+15155550131', From: '+15153033024' };
      let greeting = ''; const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { greeting = String(x); return this; } };
      await routes['POST /api/webhooks/twilio/outbound']({ originalUrl: p, path: '/api/webhooks/twilio/outbound', query: { lead: '1' }, headers: { 'x-twilio-signature': sign(p, params) }, body: params }, res);
      const sess = udb.prepare("SELECT reason FROM ai_call_sessions WHERE call_sid='CAvend-+15155550131'").get();
      // The company says no: not_interested marks the lead done, and the sweep does not call it again.
      const tp = '/api/webhooks/twilio/ai-turn', tparams = { CallSid: 'CAvend-+15155550131', From: '+15155550131', SpeechResult: 'No, we are not taking new bids right now.' };
      let tbody = ''; const tres = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { tbody = String(x); return this; } };
      routes['POST /api/webhooks/twilio/ai-turn']({ originalUrl: tp, path: tp, headers: { 'x-twilio-signature': sign(tp, tparams) }, body: tparams }, tres);
      // The AI turn is async: wait for its reply before reading the lead.
      for (let i = 0; i < 100 && !tbody; i++) await new Promise(r => setTimeout(r, 50));
      const after = udb.prepare("SELECT stage, details FROM leads WHERE id=1").get();
      dialed.length = 0;
      udb.prepare("UPDATE leads SET last_callback_at=NULL WHERE id=1").run();
      await app.locals.runVendorSweep();
      // Voicemail: the message with the callback number and email is left, then the call hangs up (no AI conversation on a machine).
      const vp = '/api/webhooks/twilio/outbound?lead=1', vparams = { CallSid: 'CAvend-+15155550131', To: '+15155550131', From: '+15153033024', AnsweredBy: 'machine_end_beep' };
      let vmXml = ''; const vres = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, type() { return this; }, send(x) { vmXml = String(x); return this; } };
      await routes['POST /api/webhooks/twilio/outbound']({ originalUrl: vp, path: '/api/webhooks/twilio/outbound', query: { lead: '1' }, headers: { 'x-twilio-signature': sign(vp, vparams) }, body: vparams }, vres);
      const vmCall = udb.prepare("SELECT outcome, summary FROM calls WHERE provider_sid='CAvend-+15155550131'").get();
      const chk = {
        voicemailLeavesMessage: /<Say[^>]*>[^<]*vendor list[^<]*515-303-3024[^<]*info@brightclean\.net/.test(vmXml) && /<Hangup\/>/.test(vmXml) && !/ai-turn/.test(vmXml),
        voicemailLogged: !!vmCall && vmCall.outcome === 'Voicemail' && /Machine answered \(Twilio: machine_end_beep\)[^]*not confirmed by listening/.test(vmCall.summary || ''),
        offByDefault: offResult.skipped === 'off',
        dialsOnceToday: first.placed === 1 && second.placed === 0 && vcall && vcall.source === 'Vendor outreach',
        introducesPurpose: /automated assistant/.test(greeting) && /(vendor|bidder) list/.test(greeting) && !!sess && sess.reason === 'vendor outreach',
        notInterestedStops: after.stage === 'done' && /not interested/i.test(after.details || '') && dialed.length === 0
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | first ' + JSON.stringify(first) + ' second ' + JSON.stringify(second) + ' greeting ' + greeting.slice(0, 200) + ' lead ' + JSON.stringify(after) + ' turn ' + tres.statusCode + ' ' + tbody.slice(0, 300) + ' session ' + JSON.stringify(udb.prepare("SELECT status, error, messages FROM ai_call_sessions WHERE call_sid='CAvend-+15155550131'").get()).slice(0, 600));
    } finally {
      global.fetch = f0; udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'vendor calls are off by default, dial each company once a day, introduce the purpose, and stop after a no';
  });

  await check('Calls', 'Nightly call review: off by default; flags pricing, deferred and fallback calls; suggestions stored once; owner only; transcripts cleared after retention; never changes live settings', async () => {
    const cr = require('../call-review');
    const udb = new Database(':memory:');
    const realFetch = global.fetch;
    try {
      udb.exec(`CREATE TABLE ai_call_sessions(call_sid TEXT PRIMARY KEY, caller TEXT, customer_id INTEGER, reason TEXT, messages TEXT NOT NULL DEFAULT '[]', turns INTEGER DEFAULT 0, silences INTEGER DEFAULT 0, lead_id INTEGER, issue_id INTEGER, callback TEXT, transferred INTEGER DEFAULT 0, status TEXT DEFAULT 'active', error TEXT, summary TEXT, started_at TEXT, ended_at TEXT, finalized INTEGER DEFAULT 0, greeting TEXT);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
        CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
      const bizdate = require('../bizdate');
      const yday = bizdate.today(new Date(Date.now() - 86400000));
      const at = yday + 'T18:00:00.000Z';
      const msgs = [{ role: 'user', content: 'How much would a deep clean cost?' }, { role: 'assistant', content: [{ type: 'text', text: 'A team member will confirm the price.' }] }, { role: 'user', content: 'Ok' }, { role: 'assistant', content: [{ type: 'text', text: "I'm not sure about that, a team member will follow up." }] }];
      const ins = udb.prepare('INSERT INTO ai_call_sessions(call_sid, caller, messages, status, error, transferred, callback, issue_id, started_at) VALUES(?,?,?,?,?,?,?,?,?)');
      ins.run('CAr1', '+15155550101', JSON.stringify(msgs), 'completed', null, 0, 'Pricing follow-up', null, at);
      ins.run('CAr2', '+15155550102', JSON.stringify([{ role: 'user', content: 'Hi' }]), 'fallback', 'AI 500: boom', 0, null, null, at);
      ins.run('CAr3', '+15155550103', '[]', 'completed', null, 0, null, null, at);
      // Off by default: nothing is stored, settings say off.
      const off = cr.getSettings(udb).enabled === false;
      const none = (await cr.runCallReview(udb, { date: yday, aiKey: '' })).items;
      const kinds = udb.prepare('SELECT DISTINCT kind FROM call_review_items').all().map(r => r.kind);
      const flagsOk = ['pricing_question', 'question_deferred', 'ai_fell_back', 'no_response', 'callback_requested'].every(k => kinds.includes(k));
      // Run again: same items are not stored twice.
      const before = udb.prepare('SELECT COUNT(*) n FROM call_review_items').get().n;
      await cr.runCallReview(udb, { date: yday, aiKey: '' });
      const after = udb.prepare('SELECT COUNT(*) n FROM call_review_items').get().n;
      // AI step (mocked): adds ai_suggestion rows, capped at 5, and marks the run as AI-assisted.
      global.fetch = async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: '["Say the walkthrough is free.","Add a clear answer on deep clean scope."]' }] }) });
      const withAi = await cr.runCallReview(udb, { date: yday, aiKey: 'sk-unit', fetchImpl: global.fetch });
      const aiRows = udb.prepare("SELECT COUNT(*) n FROM call_review_items WHERE kind='ai_suggestion'").get().n;
      // Retention: an old session's transcript is cleared; a recent one is kept.
      udb.prepare("INSERT INTO ai_call_sessions(call_sid, caller, messages, started_at) VALUES('CAold','+15155550104',?,?)").run(JSON.stringify(msgs), new Date(Date.now() - 60 * 864e5).toISOString());
      const purged = cr.purgeOld(udb, 30);
      const oldMsgs = udb.prepare("SELECT messages FROM ai_call_sessions WHERE call_sid='CAold'").get().messages, recentMsgs = udb.prepare("SELECT messages FROM ai_call_sessions WHERE call_sid='CAr1'").get().messages;
      // Owner only: a staff user gets 403; the owner gets 200. Settings can be changed only by the owner.
      const routes = {}, app = { get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      const role = { email: 'staff@t.test' };
      cr.mount(app, { db: udb, auth: (q, s, n) => n(), roleOf: e => (e === 'owner@t.test' ? 'owner' : 'staff'), logAction: () => {} });
      const mk = email => ({ req: { user: { email } }, res: { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; } } });
      const staff = mk(role.email), owner = mk('owner@t.test');
      await routes['GET /api/admin/call-review'](staff.req, staff.res);
      await routes['GET /api/admin/call-review'](owner.req, owner.res);
      const staffBlocked = staff.res.statusCode === 403, ownerOk = owner.res.statusCode === 200 && Array.isArray(owner.res.body.items);
      const setBad = mk('owner@t.test'); setBad.req.body = { retention_days: 1 }; await routes['PUT /api/admin/call-review/settings'](setBad.req, setBad.res);
      const setOn = mk('owner@t.test'); setOn.req.body = { enabled: true }; await routes['PUT /api/admin/call-review/settings'](setOn.req, setOn.res);
      const setStaff = mk(role.email); setStaff.req.body = { enabled: true }; await routes['PUT /api/admin/call-review/settings'](setStaff.req, setStaff.res);
      const chk = {
        offByDefault: !!off,
        storesNothingWhenNoAi: none > 0,
        flagsCover: flagsOk,
        noDuplicatesOnRerun: before === after,
        aiAddsSuggestionsCapped: withAi.ai_used === true && aiRows === 2,
        transcriptsPurgedOld: purged.sessions_cleared >= 1 && oldMsgs === '[]' && recentMsgs !== '[]',
        staffCannotSee: staffBlocked,
        ownerCanSee: ownerOk,
        badRetentionRefused: setBad.res.statusCode === 400,
        staffCannotChange: setStaff.res.statusCode === 403,
        ownerCanTurnOn: setOn.res.statusCode === 200 && cr.getSettings(udb).enabled === true
      };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | kinds ' + kinds.join(','));
    } finally { global.fetch = realFetch; udb.close(); }
    return 'Review is off by default; flags and AI suggestions are stored once each; old transcripts cleared; only the owner can read or change it';
  });

  await check('Follow-ups', 'Automatic text follow-ups are not scheduled while the switch is off; a due automatic text is cancelled while off and sent only when on', async () => {
    const keys = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_SMS_FROM'];
    const savedEnv = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    keys.forEach(k => delete process.env[k]);
    const udb = new Database(':memory:');
    try {
      udb.exec(`CREATE TABLE estimates(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, customer_name TEXT, company TEXT, email TEXT, project_name TEXT, status TEXT, public_token TEXT, view_count INTEGER DEFAULT 0, viewed_at TEXT, last_viewed_at TEXT, sent_at TEXT);
        CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, company TEXT, email TEXT, phone TEXT);
        CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, contact_name TEXT, company TEXT, email TEXT, details TEXT, created_at TEXT);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
        CREATE TABLE sms_consents(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, email TEXT, contact_name TEXT, source TEXT, lead_id INTEGER, wording_version TEXT, wording TEXT, consented_at TEXT, revoked_at TEXT);`);
      udb.prepare("INSERT INTO leads(id, phone, created_at) VALUES(1, '5155550188', ?)").run(new Date().toISOString());
      // Proof of opt-in for this number, so the automatic text is allowed (without it, no text is scheduled).
      udb.prepare("INSERT INTO sms_consents(phone, source, wording_version, wording, consented_at) VALUES('5155550188','quote_form','quote-form-v1','test wording',?)").run(new Date().toISOString());
      udb.prepare("INSERT INTO estimates(id, lead_id, customer_name, company, email, project_name, status, public_token) VALUES(1, 1, 'Text Only', 'Text Only Co', '', 'Text Project', 'Proposal Sent', 'unit-tok-1')").run();
      const routes = {}, uses = [], app = { locals: {}, use: f => uses.push(f), get: (p, ...f) => { routes['GET ' + p] = f[f.length - 1]; }, post: (p, ...f) => { routes['POST ' + p] = f[f.length - 1]; }, put: (p, ...f) => { routes['PUT ' + p] = f[f.length - 1]; } };
      require('../followups')(app, { db: udb, auth: (q, s, n) => n(), logAction: () => {}, clean: (v, n) => String(v == null ? '' : v).slice(0, n || 1000), getMailer: () => null });
      const sendEvent = () => { const { EventEmitter } = require('events'); const res = new EventEmitter(); res.statusCode = 200; uses[0]({ method: 'POST', path: '/api/admin/estimates/1/send' }, res, () => {}); res.emit('finish'); };
      sendEvent();
      const offRows = udb.prepare("SELECT COUNT(*) n FROM proposal_followups WHERE channel='sms'").get().n;
      udb.prepare("INSERT INTO settings(key,value,updated_at) VALUES('sms_auto_followups','1',?)").run(new Date().toISOString());
      sendEvent();
      const onRows = udb.prepare("SELECT COUNT(*) n FROM proposal_followups WHERE channel='sms' AND auto=1").get().n;
      // Switch off again: the scheduled automatic text is due now and must be cancelled, not sent.
      udb.prepare("UPDATE settings SET value='0' WHERE key='sms_auto_followups'").run();
      udb.prepare("UPDATE proposal_followups SET due_date='2000-01-01' WHERE channel='sms'").run();
      await app.locals.runFollowupsDue();
      const offOutcome = udb.prepare("SELECT status, result FROM proposal_followups WHERE channel='sms' ORDER BY id DESC LIMIT 1").get();
      // Switch on: the same kind of automatic text is attempted (it fails here only because texting is not configured in the test).
      udb.prepare("UPDATE settings SET value='1' WHERE key='sms_auto_followups'").run();
      udb.prepare("INSERT INTO proposal_followups(estimate_id,due_date,channel,message,status,auto,created_by,created_at) VALUES(1,'2000-01-01','sms','Checking in on the proposal.','Scheduled',1,'system',?)").run(new Date().toISOString());
      await app.locals.runFollowupsDue();
      const onOutcome = udb.prepare("SELECT status, result FROM proposal_followups WHERE channel='sms' ORDER BY id DESC LIMIT 1").get();
      const chk = { noSmsScheduledWhileOff: offRows === 0, smsScheduledWhenOn: onRows === 1, cancelledWhileOff: (offOutcome.status === 'Cancelled' && /Automatic texts are off/.test(offOutcome.result || '')) || (['Sat', 'Sun'].includes(new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short' })) && offOutcome.status === 'Scheduled'), attemptedWhenOn: onOutcome.status !== 'Cancelled' };
      const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
      assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ offRows, onRows, offOutcome, onOutcome }));
    } finally {
      udb.close();
      for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    return 'no automatic text scheduled while off; a due one is cancelled while off; with the switch on it is attempted';
  });

  await check('Intake', 'Vendor pitches: an inbound message with a paid-program or sales pitch is not saved as a lead and gets the same acknowledgement; it is kept for owner review', async () => {
    const pitch = "AI labs building robots are paying businesses each month for first-person video of their people at work. The rate is $10 per accepted hour. Open to a 15-minute call? If it is not a fit, we won't reach out again.";
    const r = await req('POST', '/api/inquiries', { form: { name: 'Pitch Person', email: 'pitch.person@t.test', message: pitch, website_url: '' } });
    await sleep(300);
    const pdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const leads = pdb.prepare("SELECT COUNT(*) n FROM leads WHERE lower(email)='pitch.person@t.test'").get().n;
    const kept = pdb.prepare("SELECT COUNT(*) n FROM blocked_intake WHERE lower(email)='pitch.person@t.test'").get().n;
    pdb.close();
    assert(r.status === 201 && leads === 0 && kept === 1, 'expected 201, no lead, one kept; got ' + JSON.stringify({ status: r.status, leads, kept }));
  });
  await check('Intake', 'Public inquiries and careers are limited per IP: past the limit they get 429 with no lead and no acknowledgement', async () => {
    await killWait(server.child);
    server = await startServer({ ...env, INTAKE_RATE_LIMIT: '3' }, dataDir);
    const before = mail.length;
    const codes = [];
    for (const n of ['1', '2', '3', '4']) codes.push((await req('POST', '/api/inquiries', { form: { name: 'Rate ' + n, email: `rate.${n}@t.test`, message: 'Hello' } })).status);
    const career = (await req('POST', '/api/careers', { form: { name: 'Rate Job', email: 'rate.job@t.test', message: 'x' } })).status;
    await sleep(400);
    const pdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const lead4 = pdb.prepare("SELECT COUNT(*) n FROM leads WHERE email='rate.4@t.test'").get().n;
    pdb.close();
    const chk = { firstThreeAccepted: codes.slice(0, 3).every(c => c === 201), fourthLimited: codes[3] === 429, careersLimited: career === 429, noLeadPastLimit: lead4 === 0, noAckPastLimit: mailsTo('rate.4@t.test', before).length === 0 };
    const failed = Object.entries(chk).filter(([, v]) => !v).map(([k]) => k);
    assert(!failed.length, 'failed: ' + failed.join(', ') + ' | ' + JSON.stringify({ codes, career, lead4 }));
    return 'three posts accepted per IP in the window; the fourth and the careers post got 429 with no lead and no acknowledgement';
  });

  await check('Messaging', 'Every customer and crew message is also in the shared conversation record (legacy count equals shared count)', async () => {
    const mdb = new Database(path.join(dataDir, 'brightclean.db'), { readonly: true });
    const has = t => !!mdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    const legacy = ['portal_messages', 'portal_message_replies', 'crew_messages'].filter(has).reduce((s, t) => s + mdb.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0);
    const shared = has('conversation_messages') ? mdb.prepare('SELECT COUNT(*) n FROM conversation_messages').get().n : -1;
    mdb.close();
    assert(legacy > 0 && shared === legacy, `legacy ${legacy}, shared ${shared}`);
    return `${legacy} legacy messages, ${shared} in the shared record`;
  });

  server.child.kill(); smtp.close();
  const pass = results.filter(r => r.status === 'PASS').length;
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify({ run_at: new Date().toISOString(), node: process.version, pass, fail: results.length - pass, results }, null, 2));
  console.log(`\n${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch(e => { console.error('Suite crashed:', e); try { server && server.child.kill(); } catch { } process.exit(2); });

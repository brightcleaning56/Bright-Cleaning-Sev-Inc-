// Shared address (owner decision, option a): an address used by two or more customers is still linked to the lowest-id customer,
// and the email center now shows how many customers share it. A single-customer address shows no count.
// Isolated temp database, random local port, owner signs in through tests/mfa-helper.js. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');
const PORT = 4950 + Math.floor(Math.random() * 40), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-shared-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

(async () => {
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'), DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_BASE_URL: B };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY', 'MS365_CLIENT_ID']) delete env[k];
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(250); }
    const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t).then(res => ({ data: res.d })))(OWNER, PW);
    const office = 'office@shared.example.test';
    const c1 = await api('POST', '/api/admin/customers', { company: 'Shared Co One', name: 'Pat One', email: office }, T);
    // The app refuses a second customer with the same email (ops.js), so a shared address comes from legacy or imported data: seed it directly.
    const seedC = new Database(path.join(env.DATA_DIR, 'brightclean.db'));
    const c2id = Number(seedC.prepare("INSERT INTO customers(name,company,email,created_at,updated_at,match_key) VALUES('Sam Two','Shared Co Two',?,?,?,'legacy-shared-2')").run(office, new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
    seedC.close();
    const c2 = { s: 201, d: { id: c2id } };
    const c3 = await api('POST', '/api/admin/customers', { company: 'Solo Co', name: 'Solo Sam', email: 'solo@example.test' }, T);
    check('setup: two customers share an office address and one has its own', c1.s < 300 && c3.s < 300, [c1.s, c2.s, c3.s].join(','));
    const db = new Database(path.join(env.DATA_DIR, 'brightclean.db'));
    const ins = db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at) VALUES(?,?,?,?,?,?,?)");
    const t = new Date().toISOString();
    ins.run('g-shared-1', office, 'Office', 'Question about the cleaning schedule', 'Can we move Tuesday?', t, t);
    ins.run('g-solo-1', 'solo@example.test', 'Solo Sam', 'Hello from solo', 'Thanks for the quote', t, t);
    db.close();
    const ec = await api('GET', '/api/admin/email-center', null, T);
    const text = JSON.stringify(ec.d);
    check('the email center responds', ec.s === 200, 'status ' + ec.s);
    check('the shared address shows how many customers share it', /"shared_customers":2/.test(text));
    check('the shared address still links to the lowest-id customer (option a keeps the rule)', text.includes(`"id":${c1.d.customer ? c1.d.customer.id : c1.d.id}`) || text.includes('Shared Co One'), 'customer ' + (c1.d.customer ? c1.d.customer.id : c1.d.id));
    const soloRow = text.match(/\{[^{}]*solo@example\.test[^{}]*\}/);
    check('the single-customer address appears in the email center (so the next check is real)', text.includes('solo@example.test'));
    const sharedHits = (text.match(/"shared_customers"/g) || []).length;
    check('only the shared address carries a count (the single-customer address has none)', sharedHits === 1, 'count fields ' + sharedHits);
  } finally { child.kill(); }
  const fails = results.filter(x => !x).length;
  console.log(`\n${results.length - fails}/${results.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

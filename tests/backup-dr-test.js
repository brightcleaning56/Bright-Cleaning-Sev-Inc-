// Disaster-recovery drill, isolated: a source server with BACKUP_KEY takes a full bundle after a real upload through the
// API; the bundle is restored into a NEW empty folder with the CLI; a second server starts on the restored folders with
// a different JWT secret. Records, attachments and relationships are checked through the API and by bytes.
// Nothing touches production, real customers or the live data folder. Synthetic data only.
//   node tests/backup-dr-test.js
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const jwt = require(path.join(__dirname, '..', 'node_modules', 'jsonwebtoken'));
const ROOT = path.join(__dirname, '..');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const results = [];
const check = async (name, fn) => {
  try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); }
  catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + '  -> ' + e.message); }
};
const assert = require('assert');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dr-'));
const KEY = crypto.randomBytes(24).toString('hex');
const OWNER = 'owner.drill@test.test';
const port = () => 6400 + Math.floor(Math.random() * 300);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logs = [];

function startServer(label, env, p) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, ...env, PORT: String(p), NODE_ENV: 'staging', DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_UPLOADS: '', ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: '$2a$10$abcdefghijklmnopqrstuuO0m6e0m8Dk1G1Qy3Q7rQe0y5yA8o0Fi' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  logs.push({ label, get: () => out });
  return child;
}
async function waitHealthy(p, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`http://127.0.0.1:${p}/api/health`); if (r.ok) return await r.json(); } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('server did not start on port ' + p);
}
const tokenFor = secret => jwt.sign({ role: 'admin', email: OWNER, tv: 0, mfa: true }, secret, { expiresIn: '1h' });
const api = (p, secret) => async (method, url, body, extra = {}) => {
  const headers = { Authorization: 'Bearer ' + tokenFor(secret), 'X-BC-CSRF': '1', ...extra.headers };
  let payload = body;
  if (body && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(`http://127.0.0.1:${p}${url}`, { method, headers, body: payload });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, buf: null };
};
const kill = c => new Promise(res => { if (!c || c.exitCode !== null) return res(); c.once('exit', res); c.kill(); setTimeout(res, 3000); });

(async () => {
  const SECRET1 = crypto.randomBytes(40).toString('hex'), SECRET2 = crypto.randomBytes(40).toString('hex');
  const srcData = path.join(work, 'src', 'data'), srcUp = path.join(work, 'src', 'uploads');
  const P1 = port(), P2 = P1 + 1;
  const srcEnv = { DATA_DIR: srcData, UPLOAD_DIR: srcUp, JWT_SECRET: SECRET1, BACKUP_KEY: KEY };
  let src = null, restored = null;
  // A real-looking PDF so the upload content check accepts it (the check reads the file, not only its name).
  const fileBytes = Buffer.concat([Buffer.from("%PDF-1.4\n"), crypto.randomBytes(180 * 1024), Buffer.from("\n%%EOF\n")]);
  let docName = null, customerId = null, docId = null, bundleName = null, fileSha = sha(fileBytes);
  let srcCounts = {};

  try {
    src = startServer('source', srcEnv, P1);
    const h1 = await waitHealthy(P1);
    const A = api(P1, SECRET1);

    await check('source server starts and reports healthy', async () => `build ${h1.build}, db ${h1.db}`);

    await check('synthetic customer and an uploaded attachment are created through the API', async () => {
      const c = await A('POST', '/api/admin/customers', { name: 'DR Drill Customer', email: 'dr.customer@test.test', phone: '5155550199' });
      assert(c.status === 201 || c.status === 200, 'customer create ' + c.status + ' ' + JSON.stringify(c.data));
      customerId = c.data.id || (c.data.customer && c.data.customer.id);
      assert(customerId, 'no customer id: ' + JSON.stringify(c.data).slice(0, 200));
      const fd = new FormData();
      fd.append('files', new Blob([fileBytes], { type: 'application/pdf' }), 'drill-contract.pdf');
      fd.append('customer_id', String(customerId)); fd.append('title', 'Drill contract'); fd.append('kind', 'Drawings');
      const u = await A('POST', '/api/admin/documents', fd);
      assert(u.status === 201, 'upload ' + u.status + ' ' + JSON.stringify(u.data).slice(0, 200));
      docId = u.data.ids[0];
      const doc = (await A('GET', `/api/admin/documents?customer_id=${customerId}`)).data;
      const row = (doc.documents || doc || []).find(d => d.id === docId);
      assert(row && row.file_url, 'document row missing file_url');
      docName = path.basename(row.file_url);
      assert.strictEqual(sha(fs.readFileSync(path.join(srcUp, docName))), fileSha, 'stored file differs from upload');
      return `customer ${customerId}, document ${docId}, file ${docName} (${fileBytes.length} bytes)`;
    });

    await check('a full backup is taken through the app and is an encrypted bundle', async () => {
      const b = await A('POST', '/api/admin/backups', {});
      assert(b.status === 201, 'backup ' + b.status + ' ' + JSON.stringify(b.data));
      bundleName = b.data.name;
      assert(/\.bundle\.enc$/.test(bundleName), 'not a bundle: ' + bundleName);
      const raw = fs.readFileSync(path.join(srcData, 'backups', bundleName));
      assert(raw.subarray(0, 6).toString() === 'BCENC1', 'not encrypted');
      assert(!raw.includes(Buffer.from('DR Drill Customer')), 'customer name readable in the bundle');
      assert(!raw.includes(Buffer.from(KEY)), 'key found in the bundle');
      return `${bundleName}, ${raw.length} bytes, encrypted`;
    });

    srcCounts = { customers: (await A('GET', '/api/admin/customers')).data };
    const srcCustomerList = (srcCounts.customers.customers || srcCounts.customers || []).length;

    await kill(src);

    const restoreDir = path.join(work, 'restored');
    let restoreReport = null;
    await check('restore CLI restores the bundle into a new folder and every check passes', async () => {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'restore-bundle.js'), path.join(srcData, 'backups', bundleName), restoreDir], { env: { ...process.env, BACKUP_KEY: KEY, DATA_DIR: '', UPLOAD_DIR: '' }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, 'restore exit ' + r.status + ': ' + (r.stderr || r.stdout));
      restoreReport = JSON.parse(r.stdout);
      assert.strictEqual(restoreReport.passed, true, JSON.stringify(restoreReport).slice(0, 400));
      assert(!(r.stdout + r.stderr).includes(KEY), 'key printed by the restore');
      return `integrity ${restoreReport.integrity}, ${restoreReport.uploads_restored} upload(s), ${restoreReport.tables_checked} tables, references ${restoreReport.references_resolved}/${restoreReport.references_total}`;
    });

    await check('restored attachment is byte-identical to the uploaded file', async () => {
      const p = path.join(restoreDir, 'uploads', docName);
      assert(fs.existsSync(p), 'attachment missing after restore');
      assert.strictEqual(sha(fs.readFileSync(p)), fileSha, 'attachment bytes differ');
      return 'sha256 matches the upload';
    });

    restored = startServer('restored', { DATA_DIR: path.join(restoreDir, 'data'), UPLOAD_DIR: path.join(restoreDir, 'uploads'), JWT_SECRET: SECRET2, BACKUP_KEY: KEY }, P2);
    const h2 = await waitHealthy(P2);
    const B = api(P2, SECRET2);

    await check('restored server starts on the restored folders and reports healthy', async () => `build ${h2.build}, db ${h2.db}`);

    await check('customer record survives the restore (same count and same record)', async () => {
      const list = (await B('GET', '/api/admin/customers')).data;
      const arr = list.customers || list || [];
      assert.strictEqual(arr.length, srcCustomerList, `customers ${arr.length} vs source ${srcCustomerList}`);
      const c = arr.find(x => x.id === customerId);
      assert(c && c.name === 'DR Drill Customer' && c.email === 'dr.customer@test.test', 'record fields differ: ' + JSON.stringify(c));
      return `${arr.length} customer(s), record ${customerId} fields match`;
    });

    await check('document record and its attachment link survive; the file downloads with the same bytes', async () => {
      const doc = (await B('GET', `/api/admin/documents?customer_id=${customerId}`)).data;
      const row = (doc.documents || doc || []).find(d => d.id === docId);
      assert(row, 'document record missing after restore');
      assert.strictEqual(path.basename(row.file_url), docName, 'link points at a different file');
      const r = await fetch(`http://127.0.0.1:${P2}/api/files/${docName}`, { headers: { Authorization: 'Bearer ' + tokenFor(SECRET2) } });
      assert.strictEqual(r.status, 200, 'download ' + r.status);
      const got = Buffer.from(await r.arrayBuffer());
      assert.strictEqual(sha(got), fileSha, 'downloaded bytes differ');
      return `document ${docId} -> ${docName}, download 200, ${got.length} bytes identical`;
    });

    await check('the restored server refuses sessions signed with the old secret (new JWT secret is in effect)', async () => {
      const r = await fetch(`http://127.0.0.1:${P2}/api/admin/customers`, { headers: { Authorization: 'Bearer ' + tokenFor(SECRET1) } });
      assert.strictEqual(r.status, 401, 'old session accepted: ' + r.status);
      return '401';
    });

    await kill(restored);

    await check('a wrong key refuses the restore and creates nothing', async () => {
      const dest = path.join(work, 'restore-wrong');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'restore-bundle.js'), path.join(srcData, 'backups', bundleName), dest], { env: { ...process.env, BACKUP_KEY: 'not-the-right-key-' + KEY.slice(0, 8) }, encoding: 'utf8' });
      assert.strictEqual(r.status, 1, 'expected refusal, exit ' + r.status);
      assert(!fs.existsSync(dest), 'folder created by a refused restore');
      assert(!((r.stdout || '') + (r.stderr || '')).includes(KEY), 'key printed');
      return 'exit 1, nothing written';
    });

    await check('the source server logs and the restored server logs do not contain the key', async () => {
      for (const l of logs) assert(!l.get().includes(KEY), `${l.label} log contains the key`);
      return `${logs.length} server log(s) checked`;
    });
  } catch (e) {
    console.log('FAIL  drill aborted: ' + e.message);
    results.push({ name: 'drill aborted', status: 'FAIL', evidence: e.message });
  } finally {
    await kill(src); await kill(restored);
  }
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`\n${pass}/${results.length} disaster-recovery checks passed`);
  if (pass !== results.length) { for (const l of logs) console.log('--- ' + l.label + ' log tail ---\n' + l.get().slice(-1500)); }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* a locked file is left for the OS to clear */ }
  process.exit(pass === results.length ? 0 : 1);
})();

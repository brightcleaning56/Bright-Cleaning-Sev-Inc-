// Full backup bundle: encryption at rest, restore with file and record checks, refusals, key never printed, and an
// off-site round trip through a fake Backblaze B2 (in memory; no real account or network).
//   node tests/backup-bundle-test.js
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const assert = require('assert');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');
const B = require(path.join(ROOT, 'backupbundle'));
const bc = require(path.join(ROOT, 'backupcrypto'));
const b2 = require(path.join(ROOT, 'backupb2'));

const results = [];
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS', evidence: ev }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); }
  catch (e) { results.push({ name, status: 'FAIL', evidence: e.message }); console.log('FAIL  ' + name + '  -> ' + e.message); }
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-bundle-'));
const KEY = crypto.randomBytes(24).toString('hex');
const WRONG = crypto.randomBytes(24).toString('hex');
const MARK_DB = 'MARKER-DB-7731', MARK_FILE = 'MARKER-FILE-7731';

// Synthetic live instance: customers, documents, expense receipts, lead files and one dangling reference.
const live = path.join(work, 'live'), liveUploads = path.join(live, 'uploads');
fs.mkdirSync(liveUploads, { recursive: true }); fs.mkdirSync(path.join(live, 'data'), { recursive: true });
const db = new Database(path.join(live, 'data', 'brightclean.db'));
db.exec(`CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, website_url TEXT);
  CREATE TABLE documents(id INTEGER PRIMARY KEY, customer_id INTEGER, file_name TEXT, file_url TEXT);
  CREATE TABLE expense_bills(id INTEGER PRIMARY KEY, vendor TEXT, receipt_file TEXT);
  CREATE TABLE lead_files(id INTEGER PRIMARY KEY, lead_id INTEGER, file TEXT);`);
db.prepare("INSERT INTO customers(id,name,website_url) VALUES(1,?,'https://example.com')").run('Synthetic Customer ' + MARK_DB);
db.prepare("INSERT INTO customers(id,name) VALUES(2,'Second Synthetic')").run();
const big = crypto.randomBytes(300 * 1024);
fs.writeFileSync(path.join(liveUploads, 'a1b2c3.pdf'), big);
fs.writeFileSync(path.join(liveUploads, 'd4e5f6.png'), Buffer.from(MARK_FILE + crypto.randomBytes(2048).toString('hex')));
fs.mkdirSync(path.join(liveUploads, 'sub'));
fs.writeFileSync(path.join(liveUploads, 'sub', 'g7h8i9.jpg'), crypto.randomBytes(5000));
db.prepare("INSERT INTO documents(customer_id,file_name,file_url) VALUES(1,'contract.pdf','/api/files/a1b2c3.pdf')").run();
db.prepare("INSERT INTO documents(customer_id,file_name,file_url) VALUES(2,'photo.png','/api/files/d4e5f6.png')").run();
db.prepare("INSERT INTO expense_bills(vendor,receipt_file) VALUES('Supplier','g7h8i9.jpg')").run();
db.prepare("INSERT INTO lead_files(lead_id,file) VALUES(5,'gone-from-disk.pdf')").run(); // dangling on purpose
const liveHashes = Object.fromEntries(B.listUploads(liveUploads).map(f => [f.name, sha(fs.readFileSync(f.abs))]));
const rowCount = (d, t) => d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
const TABLES = ['customers', 'documents', 'expense_bills', 'lead_files'];

const outDir = path.join(work, 'backups');
let bundlePath = null, report1 = null;

(async () => {
  await check('bundle is created encrypted and writes no plain copy', async () => {
    report1 = await B.createBundle({ db, uploadDir: liveUploads, outDir, key: KEY, name: 'brightclean-20261224-120000.bundle.enc', build: 'test', now: new Date('2026-12-24T12:00:00Z') });
    bundlePath = path.join(outDir, report1.name);
    const raw = fs.readFileSync(bundlePath);
    assert(raw.subarray(0, 6).toString() === 'BCENC1', 'not encrypted');
    for (const needle of ['SQLite format 3', MARK_DB, MARK_FILE, 'contract.pdf']) assert(!raw.includes(Buffer.from(needle)), 'plaintext found: ' + needle);
    assert(fs.readdirSync(outDir).every(f => !f.endsWith('.db')), 'a plain .db copy was left behind');
    return `${report1.files} uploaded files, ${report1.references} references, ${report1.unresolved} unresolved, ${report1.bytes} bytes encrypted`;
  });

  await check('restore into a new folder: every file byte-identical and row counts match', async () => {
    const dest = path.join(work, 'restore-1');
    const r = B.restoreBundle({ bundlePath, key: KEY, targetDir: dest, liveDirs: [live] });
    assert(r.integrity === 'ok', 'integrity: ' + r.integrity);
    assert(r.row_count_mismatches.length === 0, 'row mismatch: ' + r.row_count_mismatches);
    const restored = Object.fromEntries(B.listUploads(path.join(dest, 'uploads')).map(f => [f.name, sha(fs.readFileSync(f.abs))]));
    assert.deepStrictEqual(restored, liveHashes, 'uploaded files differ after restore');
    const rd = new Database(path.join(dest, 'data', 'brightclean.db'), { readonly: true });
    for (const t of TABLES) assert.strictEqual(rowCount(rd, t), rowCount(db, t), 'row count differs in ' + t);
    assert.strictEqual(rd.prepare('SELECT name FROM customers WHERE id=1').get().name, 'Synthetic Customer ' + MARK_DB);
    rd.close();
    return `${r.uploads_restored} uploads, ${r.tables_checked} tables, integrity ${r.integrity}`;
  });

  await check('dangling reference is reported, not hidden (restore marked not passed)', async () => {
    const r = B.restoreBundle({ bundlePath, key: KEY, targetDir: path.join(work, 'restore-dangling'), liveDirs: [live] });
    assert.strictEqual(r.passed, false, 'a restore with a missing file must not pass');
    assert.strictEqual(r.unresolved_references.length, 1, 'expected one unresolved reference');
    assert.strictEqual(r.unresolved_references[0].file, 'gone-from-disk.pdf');
    assert.strictEqual(r.unresolved_references[0].table, 'lead_files');
    return `unresolved: ${r.unresolved_references[0].table}.${r.unresolved_references[0].column} id ${r.unresolved_references[0].row_id} -> ${r.unresolved_references[0].file}`;
  });

  await check('relationships resolve after restore: 3 of 4 references, the missing one named', async () => {
    const r = B.restoreBundle({ bundlePath, key: KEY, targetDir: path.join(work, 'restore-rel'), liveDirs: [live] });
    assert.strictEqual(r.references_total, 4);
    assert.strictEqual(r.references_resolved, 3);
    assert.strictEqual(r.references_match_manifest, true, 'references differ from the manifest');
    return `${r.references_resolved}/${r.references_total} resolved; manifest matches`;
  });

  // A clean bundle (no dangling reference) for the pass case and the off-site round trip
  db.prepare('DELETE FROM lead_files').run();
  const clean = await B.createBundle({ db, uploadDir: liveUploads, outDir, key: KEY, name: 'brightclean-20261224-130000.bundle.enc', build: 'test' });
  const cleanPath = path.join(outDir, clean.name);

  await check('a clean bundle restores with passed=true and the key fingerprint is recorded', async () => {
    const r = B.restoreBundle({ bundlePath: cleanPath, key: KEY, targetDir: path.join(work, 'restore-clean'), liveDirs: [live] });
    assert.strictEqual(r.passed, true, JSON.stringify(r));
    assert.strictEqual(r.key_id, bc.keyId(KEY));
    return `passed, key_id ${r.key_id}`;
  });

  await check('wrong key is refused and nothing is written', async () => {
    const dest = path.join(work, 'restore-wrongkey');
    assert.throws(() => B.restoreBundle({ bundlePath: cleanPath, key: WRONG, targetDir: dest, liveDirs: [live] }));
    assert.strictEqual(fs.existsSync(dest), false, 'folder was created despite the wrong key');
    return 'refused by the authentication tag';
  });

  await check('a changed byte in the bundle is refused (tamper check)', async () => {
    const tampered = path.join(work, 'tampered.bundle.enc');
    const buf = Buffer.from(fs.readFileSync(cleanPath));
    buf[Math.floor(buf.length / 2)] ^= 0x01;
    fs.writeFileSync(tampered, buf);
    assert.throws(() => B.restoreBundle({ bundlePath: tampered, key: KEY, targetDir: path.join(work, 'restore-tamper'), liveDirs: [live] }));
    return 'refused';
  });

  await check('restore into a non-empty folder is refused', async () => {
    const dest = path.join(work, 'restore-nonempty'); fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, 'keep.txt'), 'x');
    assert.throws(() => B.restoreBundle({ bundlePath: cleanPath, key: KEY, targetDir: dest, liveDirs: [live] }), /not empty/);
    assert.strictEqual(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'x');
    return 'refused, existing file untouched';
  });

  await check('restore into the live folder (or next to it) is refused', async () => {
    assert.throws(() => B.restoreBundle({ bundlePath: cleanPath, key: KEY, targetDir: path.join(live, 'data'), liveDirs: [live] }), /live data folder/);
    assert.throws(() => B.restoreBundle({ bundlePath: cleanPath, key: KEY, targetDir: live, liveDirs: [live] }), /live data folder/);
    return 'refused';
  });

  await check('a backup cannot be made without a key', async () => {
    await assert.rejects(B.createBundle({ db, uploadDir: liveUploads, outDir: path.join(work, 'nokey'), key: null, name: 'x.bundle.enc' }), /BACKUP_KEY is not set/);
    return 'refused';
  });

  await check('the key never appears in restore or key-check output', async () => {
    const env = { ...process.env, BACKUP_KEY: KEY };
    const dest = path.join(work, 'restore-cli');
    const r1 = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'restore-bundle.js'), cleanPath, dest], { env, encoding: 'utf8' });
    const r2 = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'backup-key-check.js'), cleanPath], { env, encoding: 'utf8' });
    const out = (r1.stdout || '') + (r1.stderr || '') + (r2.stdout || '') + (r2.stderr || '');
    assert(!out.includes(KEY), 'the key was printed');
    assert.strictEqual(r1.status, 0, 'restore CLI failed: ' + r1.stderr);
    assert.strictEqual(r2.status, 0, 'key check failed: ' + r2.stderr);
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'backup-key-check.js'), cleanPath], { env: { ...process.env, BACKUP_KEY: WRONG }, encoding: 'utf8' });
    assert.strictEqual(bad.status, 1, 'wrong key should fail the check');
    assert(!((bad.stdout || '') + (bad.stderr || '')).includes(WRONG), 'the wrong key was printed');
    return 'no key text in any output; wrong key exits 1';
  });

  await check('off-site: fake B2 stores the bundle byte-for-byte and it restores from the copy', async () => {
    const store = new Map();
    const realFetch = global.fetch;
    const saved = ['BACKUP_BUCKET', 'BACKUP_KEY_ID', 'BACKUP_KEY_SECRET', 'BACKUP_S3_ENDPOINT'].map(k => [k, process.env[k]]);
    Object.assign(process.env, { BACKUP_BUCKET: 'brightclean-backups-eric', BACKUP_KEY_ID: 'fake-id', BACKUP_KEY_SECRET: 'fake-secret', BACKUP_S3_ENDPOINT: 'https://s3.fake.example' });
    const json = o => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
    global.fetch = async (url, opts = {}) => {
      if (url.includes('b2_authorize_account')) return json({ accountId: 'acct', authorizationToken: 't', apiInfo: { storageApi: { apiUrl: 'https://api.fake-b2', bucketId: 'bkt', bucketName: 'brightclean-backups-eric' } } });
      if (url.includes('b2_get_upload_url')) return json({ uploadUrl: 'https://upload.fake-b2/x', authorizationToken: 'u' });
      if (url.startsWith('https://upload.fake-b2')) {
        const name = decodeURIComponent(opts.headers['X-Bz-File-Name']);
        const body = Buffer.from(opts.body);
        if (crypto.createHash('sha1').update(body).digest('hex') !== opts.headers['X-Bz-Content-Sha1']) return { ok: false, status: 400, text: async () => 'sha1 mismatch' };
        store.set(name, body);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return json({});
    };
    try {
      const up = await b2.uploadFile(cleanPath, clean.name);
      assert(up.ok, up.detail);
      const stored = store.get(clean.name);
      assert(stored && sha(stored) === sha(fs.readFileSync(cleanPath)), 'off-site copy differs from the local bundle');
      const copyPath = path.join(work, 'downloaded.bundle.enc');
      fs.writeFileSync(copyPath, stored);
      const r = B.restoreBundle({ bundlePath: copyPath, key: KEY, targetDir: path.join(work, 'restore-offsite'), liveDirs: [live] });
      assert.strictEqual(r.passed, true, 'restore from the off-site copy failed');
      return `uploaded ${stored.length} bytes; restored from the copy, passed`;
    } finally {
      global.fetch = realFetch;
      saved.forEach(([k, v]) => v === undefined ? delete process.env[k] : (process.env[k] = v));
    }
  });

  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`\n${pass}/${results.length} backup bundle checks passed`);
  db.close();
  fs.rmSync(work, { recursive: true, force: true });
  if (pass !== results.length) process.exit(1);
})();

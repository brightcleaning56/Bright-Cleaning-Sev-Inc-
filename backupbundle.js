// Full backup bundle: a consistent database snapshot, every uploaded file, and a manifest, encrypted with BACKUP_KEY.
//
// Why: the older backup copied the database only. Attachments (uploads/) and the records that point at them were not
// in any backup, so a restored database could show a document or receipt that no longer existed on disk.
//
// Layout before encryption:  "BCBNDL1\n" | uint32 big-endian header length | header JSON | file bodies in header order.
// The whole payload is then encrypted with backupcrypto (AES-256-GCM). A wrong key, or any changed byte, is refused.
// The header holds: created_at, build, key_id (a one-way fingerprint, not the key), integrity_check result,
// row counts per table, one entry per file with its size and SHA-256, and every file reference found in the database
// (table, column, row id, file name) with whether that file is in the bundle.
//
// Known limit: the bundle is built and restored in memory. Keep uploads under BUNDLE_MAX_BYTES (default 1 GiB);
// a larger set is refused with an error, which the daily backup reports to the owner rather than skipping silently.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const Database = require('better-sqlite3');
const bc = require('./backupcrypto');

const PLAIN_MAGIC = Buffer.from('BCBNDL1\n');
const BUNDLE_MAX_BYTES = Number(process.env.BUNDLE_MAX_BYTES) || 1024 * 1024 * 1024;
// Columns that hold the name of a stored file. A value with "://" is an external link, not a stored file.
const FILE_COL = /^(file|filename|file_url|receipt_file|photo_file|photo_url|image_url|logo_url|attachment|stored_file|file_path)$|_file$/;

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function listUploads(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue;
      const a = path.join(abs, d.name), r = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) walk(a, r);
      else if (d.isFile()) out.push({ name: r, abs: a });
    }
  };
  walk(dir, '');
  return out.sort((x, y) => (x.name < y.name ? -1 : 1));
}

function fileReferences(db) {
  const out = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name).filter(c => FILE_COL.test(c));
    for (const c of cols) {
      for (const r of db.prepare(`SELECT rowid AS rid, "${c}" AS v FROM "${t}" WHERE "${c}" IS NOT NULL AND "${c}" <> ''`).all()) {
        const v = String(r.v);
        if (v.includes('://')) continue;
        out.push({ table: t, column: c, row_id: r.rid, file: path.basename(v) });
      }
    }
  }
  return out;
}

function rowCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const counts = {};
  for (const t of tables) counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n;
  return counts;
}

// Builds the encrypted bundle at outDir/name. `db` is the live better-sqlite3 handle; it is copied with the online backup API.
async function createBundle({ db, uploadDir, outDir, key, name, build = null, now = new Date() }) {
  if (!key) throw new Error('BACKUP_KEY is not set, so no encrypted bundle can be made.');
  fs.mkdirSync(outDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(outDir, '.building-'));
  try {
    const snap = path.join(tmp, 'brightclean.db');
    await db.backup(snap);
    const snapDb = new Database(snap, { readonly: true });
    const integrity = snapDb.pragma('integrity_check', { simple: true });
    const refs = fileReferences(snapDb);
    const counts = rowCounts(snapDb);
    snapDb.close();

    const dbBytes = fs.readFileSync(snap);
    const uploads = listUploads(uploadDir).map(f => ({ name: f.name, body: fs.readFileSync(f.abs) }));
    const total = dbBytes.length + uploads.reduce((n, f) => n + f.body.length, 0);
    if (total > BUNDLE_MAX_BYTES) throw new Error(`Backup bundle would be ${total} bytes, over the ${BUNDLE_MAX_BYTES}-byte limit. Raise BUNDLE_MAX_BYTES or archive old uploads.`);

    const entries = [{ name: 'db/brightclean.db', size: dbBytes.length, sha256: sha256(dbBytes) }];
    const bodies = [dbBytes];
    for (const f of uploads) { entries.push({ name: 'uploads/' + f.name, size: f.body.length, sha256: sha256(f.body) }); bodies.push(f.body); }
    const present = new Set(uploads.map(f => path.basename(f.name)));
    const header = {
      format: 'bright-clean-bundle', version: 1, created_at: now.toISOString(), build, key_id: bc.keyId(key),
      integrity, counts, entries,
      references: refs.map(r => ({ ...r, in_bundle: present.has(r.file) })),
    };
    const hb = Buffer.from(JSON.stringify(header), 'utf8');
    const len = Buffer.alloc(4); len.writeUInt32BE(hb.length, 0);
    const enc = bc.encryptBuffer(Buffer.concat([PLAIN_MAGIC, len, hb, ...bodies]), bc.deriveKey(key));

    const dest = path.join(outDir, name), part = dest + '.part';
    fs.writeFileSync(part, enc);
    fs.renameSync(part, dest);
    return {
      name, bytes: enc.length, key_id: header.key_id, integrity,
      files: uploads.length, references: header.references.length,
      unresolved: header.references.filter(r => !r.in_bundle).length,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Decrypts and checks every entry hash. Returns the header and the file bodies. Throws on any problem.
function readBundle(bundlePath, key) {
  const plain = bc.decryptBuffer(fs.readFileSync(bundlePath), bc.deriveKey(key));
  if (plain.length < 12 || !plain.subarray(0, 8).equals(PLAIN_MAGIC)) throw new Error('Not a Bright Clean backup bundle.');
  const hlen = plain.readUInt32BE(8);
  const header = JSON.parse(plain.subarray(12, 12 + hlen).toString('utf8'));
  if (header.format !== 'bright-clean-bundle' || header.version !== 1) throw new Error('Unsupported bundle version.');
  let off = 12 + hlen;
  const files = [];
  for (const e of header.entries) {
    if (!(e.name === 'db/brightclean.db' || (e.name.startsWith('uploads/') && !e.name.includes('..') && !path.isAbsolute(e.name.slice(8))))) throw new Error('Unexpected entry name in bundle: ' + e.name);
    const body = plain.subarray(off, off + e.size);
    if (body.length !== e.size) throw new Error('Bundle is shorter than its manifest says (' + e.name + ').');
    if (sha256(body) !== e.sha256) throw new Error('Checksum mismatch for ' + e.name + '. The bundle is damaged.');
    off += e.size;
    files.push({ ...e, body });
  }
  if (off !== plain.length) throw new Error('Unexpected data after the last file in the bundle.');
  return { header, files };
}

// Restores a bundle into an empty folder: targetDir/data/brightclean.db and targetDir/uploads/...
// Then checks the restored database: integrity, row counts against the manifest, and every file reference
// against the restored uploads. Nothing is written over an existing folder.
function restoreBundle({ bundlePath, key, targetDir, liveDirs = [] }) {
  const resolved = path.resolve(targetDir);
  for (const live of liveDirs.filter(Boolean)) {
    const l = path.resolve(live);
    if (resolved === l || resolved.startsWith(l + path.sep) || l.startsWith(resolved + path.sep)) throw new Error('Refusing to restore into or next to a live data folder. Choose an empty folder elsewhere.');
  }
  if (fs.existsSync(resolved) && fs.readdirSync(resolved).length) throw new Error('The restore folder is not empty. Choose a new, empty folder.');
  const { header, files } = readBundle(bundlePath, key);
  fs.mkdirSync(path.join(resolved, 'data'), { recursive: true });
  fs.mkdirSync(path.join(resolved, 'uploads'), { recursive: true });
  for (const f of files) {
    const dest = f.name === 'db/brightclean.db' ? path.join(resolved, 'data', 'brightclean.db') : path.join(resolved, 'uploads', ...f.name.slice(8).split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.body);
  }
  const db = new Database(path.join(resolved, 'data', 'brightclean.db'), { readonly: true });
  let integrity, counts, refs;
  try {
    integrity = db.pragma('integrity_check', { simple: true });
    counts = rowCounts(db);
    refs = fileReferences(db);
  } finally { db.close(); }

  const restoredUploads = new Set(listUploads(path.join(resolved, 'uploads')).map(f => path.basename(f.name)));
  const countMismatch = Object.keys(header.counts).filter(t => header.counts[t] !== counts[t]);
  const expectedRefs = header.references.map(r => `${r.table}|${r.column}|${r.row_id}|${r.file}`).sort();
  const actualRefs = refs.map(r => `${r.table}|${r.column}|${r.row_id}|${r.file}`).sort();
  const unresolved = refs.filter(r => !restoredUploads.has(r.file)).map(r => ({ table: r.table, column: r.column, row_id: r.row_id, file: r.file }));
  return {
    restored_to: resolved,
    created_at: header.created_at,
    key_id: header.key_id,
    integrity,
    files_restored: files.length,
    uploads_restored: files.filter(f => f.name.startsWith('uploads/')).length,
    tables_checked: Object.keys(header.counts).length,
    row_count_mismatches: countMismatch,
    references_total: refs.length,
    references_resolved: refs.length - unresolved.length,
    unresolved_references: unresolved,
    references_match_manifest: JSON.stringify(expectedRefs) === JSON.stringify(actualRefs),
    passed: integrity === 'ok' && countMismatch.length === 0 && unresolved.length === 0 && JSON.stringify(expectedRefs) === JSON.stringify(actualRefs),
  };
}

// Reads the header only (after the key and every checksum are verified). Used by the key check; writes nothing.
function describeBundle(bundlePath, key) {
  const { header, files } = readBundle(bundlePath, key);
  return {
    created_at: header.created_at, key_id: header.key_id, integrity: header.integrity, build: header.build,
    files: files.length, uploads: files.filter(f => f.name.startsWith('uploads/')).length,
    bytes: files.reduce((n, f) => n + f.size, 0), references: header.references.length,
    unresolved: header.references.filter(r => !r.in_bundle).length,
  };
}

module.exports = { createBundle, restoreBundle, describeBundle, readBundle, listUploads, fileReferences };

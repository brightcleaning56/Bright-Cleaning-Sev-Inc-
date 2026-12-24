// Encrypts database backups at rest (AES-256-GCM). Turned on by setting BACKUP_KEY in Render.
// Without BACKUP_KEY backups stay plain copies, as before. Keep the key somewhere other than the backups themselves:
// a backup without its key cannot be opened.
const crypto = require('crypto'), fs = require('fs');
const MAGIC = Buffer.from('BCENC1');

// The 32-byte AES key derived from the raw BACKUP_KEY passphrase.
function deriveKey(raw) {
  return crypto.createHash('sha256').update(raw).digest();
}

function keyFromEnv() {
  const k = process.env.BACKUP_KEY || '';
  return k ? deriveKey(k) : null;
}

function encryptFile(src, dest, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(fs.readFileSync(src)), c.final()]);
  fs.writeFileSync(dest, Buffer.concat([MAGIC, iv, c.getAuthTag(), body]));
}

// Throws if the key is wrong or the file was changed (GCM authentication).
function decryptBuffer(buf, key) {
  if (buf.length < 34 || !buf.subarray(0, 6).equals(MAGIC)) throw new Error('Not an encrypted Bright Clean backup.');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(6, 18));
  d.setAuthTag(buf.subarray(18, 34));
  return Buffer.concat([d.update(buf.subarray(34)), d.final()]);
}

// Whole-buffer encryption, used for the full backup bundle (database + uploads).
function encryptBuffer(plain, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

// A short, non-secret fingerprint of BACKUP_KEY. It is written into every bundle and printed by the key check,
// so the owner can confirm that the key in the password manager is the key that made a given backup.
// It is one-way and does not reveal the key. The key itself is never written anywhere by this code.
function keyId(key) {
  return crypto.createHash('sha256').update('bright-clean-backup-key-id|' + key).digest('hex').slice(0, 16);
}

module.exports = { keyFromEnv, deriveKey, encryptFile, decryptBuffer, encryptBuffer, keyId };

// Checks BACKUP_KEY against a bundle WITHOUT restoring anything. Run it on the owner's machine after the key is copied
// into the password manager, and after any key change. It prints the key's fingerprint (key_id), which is not the key,
// so it can be written into docs/BACKUP_AND_RECOVERY.md and compared later.
// Usage (PowerShell):  $env:BACKUP_KEY = "<key>"; node scripts/backup-key-check.js [<bundle.bundle.enc>]
const path = require('path');
const bc = require(path.join(__dirname, '..', 'backupcrypto'));
const { describeBundle } = require(path.join(__dirname, '..', 'backupbundle'));

const key = process.env.BACKUP_KEY || '';
if (!key) { console.error('BACKUP_KEY is not set in this shell.'); process.exit(2); }
const keyId = bc.keyId(key);
const weak = key.length < 32;
console.log(JSON.stringify({ key_id: keyId, key_length_ok: !weak, note: weak ? 'Use a key of at least 32 random characters.' : 'Length ok.' }, null, 2));
const [bundle] = process.argv.slice(2);
if (!bundle) process.exit(0);
try {
  console.log(JSON.stringify({ bundle: path.basename(bundle), decrypts_with_this_key: true, ...describeBundle(path.resolve(bundle), key) }, null, 2));
} catch (e) {
  console.error('This key does not open the bundle: ' + e.message);
  process.exit(1);
}

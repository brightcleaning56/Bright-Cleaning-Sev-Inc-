// Restores an encrypted Bright Clean backup bundle into a NEW, EMPTY folder, then checks it.
// Usage (PowerShell):  $env:BACKUP_KEY = "<key>"; node scripts/restore-bundle.js <brightclean-...bundle.enc> <new-empty-folder>
// Never point this at the live data folder. The key is read from BACKUP_KEY and is never printed or written.
// Prints a JSON report. A restore is a pass only when report.passed is true.
const path = require('path');
const { restoreBundle } = require(path.join(__dirname, '..', 'backupbundle'));

const [bundle, target] = process.argv.slice(2);
if (!bundle || !target) { console.error('Usage: BACKUP_KEY=... node scripts/restore-bundle.js <bundle.bundle.enc> <new-empty-folder>'); process.exit(2); }
const key = process.env.BACKUP_KEY || '';
if (!key) { console.error('Set BACKUP_KEY to the key the backup was made with (see docs/BACKUP_AND_RECOVERY.md).'); process.exit(2); }
try {
  const report = restoreBundle({
    bundlePath: path.resolve(bundle), key, targetDir: path.resolve(target),
    liveDirs: [process.env.DATA_DIR, process.env.UPLOAD_DIR],
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
} catch (e) {
  console.error('Restore refused: ' + e.message);
  process.exit(1);
}

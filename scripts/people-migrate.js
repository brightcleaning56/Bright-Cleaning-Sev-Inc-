// Migrate legacy assignee emails to person_id on a database file.
//   node scripts/people-migrate.js <brightclean.db>                 dry run: report only, writes nothing
//   node scripts/people-migrate.js <brightclean.db> --apply         writes a backup copy first, then maps
//   node scripts/people-migrate.js <brightclean.db> --rollback      clears migration-written person ids
// Run on a COPY of production first. Production is not migrated by this script without separate approval.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const P = require('../people');

async function main() {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/people-migrate.js <brightclean.db> [--apply|--rollback]'); process.exit(2); }
  const abs = path.resolve(file);
  const mode = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--rollback') ? 'rollback' : 'dry-run';
  if (mode === 'dry-run') {
    const db = new Database(abs, { readonly: true, fileMustExist: true });
    const r = P.migrateAssignees(db, { apply: false });
    db.close();
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  const db = new Database(abs, { fileMustExist: true });
  if (mode === 'apply') {
    const backup = abs.replace(/\.db$/i, '') + '.before-people-' + Date.now() + '.db';
    await db.backup(backup);
    console.log('backup written: ' + backup);
    P.ensureSchema(db);
    P.backfillLinks(db, { adminEmail: process.env.ADMIN_EMAIL || '', ownerName: process.env.ADMIN_NAME || '' });
    const r = P.migrateAssignees(db, { apply: true });
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(JSON.stringify(P.rollbackAssignees(db)));
  }
  db.close();
}
main().catch(e => { console.error(e); process.exit(1); });

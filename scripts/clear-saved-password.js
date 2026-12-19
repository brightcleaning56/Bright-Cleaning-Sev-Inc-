// Removes the password saved from the app for one account, so sign-in goes back to ADMIN_PASSWORD_HASH from the hosting settings.
// Use it when the saved password is forgotten. Run on the server (for example in the Render shell), with the same DATA_DIR the app uses:
//   node scripts/clear-saved-password.js person@example.com
// Then sign in with the password whose hash is in ADMIN_PASSWORD_HASH, and set a new one from Settings → Security.
const path = require('path'), fs = require('fs');
const Database = require('better-sqlite3');
const email = String(process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: node scripts/clear-saved-password.js person@example.com'); process.exit(2); }
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const file = path.join(dataDir, 'brightclean.db');
if (!fs.existsSync(file)) { console.error('No database found at ' + file); process.exit(1); }
const db = new Database(file);
const row = db.prepare('SELECT id FROM admin_users WHERE email=?').get(email);
if (!row) { console.log('No saved password for ' + email + '. Sign-in already uses ADMIN_PASSWORD_HASH.'); process.exit(0); }
db.prepare('DELETE FROM admin_users WHERE id=?').run(row.id);
console.log('Saved password removed for ' + email + '. Sign in with the password in ADMIN_PASSWORD_HASH.');

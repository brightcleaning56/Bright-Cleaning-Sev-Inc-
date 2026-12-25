// Two-step sign-in (authenticator app codes) for admin accounts.
// Each person turns it on for their own account from Settings → Security. Once on, signing in needs the password
// and a current 6-digit code. Owners and managers must have it on: until they do, the server only lets them use
// the set-up routes (see MFA_OPEN in server.js), and they cannot turn it off. Staff may turn it on or off.
// Enrollment is per account, stored in mfa_factors. The shared secret is never returned after setup is confirmed.
const totp = require('./totp');

function mountMfa(app, ctx) {
  const { db, auth, jwt, rateLimit, signToken, logAction, clean } = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS mfa_factors(email TEXT PRIMARY KEY, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, created_at TEXT, enabled_at TEXT, last_step INTEGER)`);
  // F-14.3a: the last time step a code was accepted for, so the same code cannot be used twice.
  if (!db.prepare('PRAGMA table_info(mfa_factors)').all().some(c => c.name === 'last_step')) db.exec('ALTER TABLE mfa_factors ADD COLUMN last_step INTEGER');
  // F-14.3b: each second-step challenge is single-use. Its id is recorded here when it completes sign-in.
  db.exec(`CREATE TABLE IF NOT EXISTS mfa_challenges_used(jti TEXT PRIMARY KEY, used_at TEXT NOT NULL)`);
  // Recovery codes: ten single-use codes, shown once when two-step sign-in is turned on or replaced. Only hashes are stored.
  db.exec('CREATE TABLE IF NOT EXISTS mfa_recovery_codes(email TEXT NOT NULL, code_hash TEXT NOT NULL, used_at TEXT, PRIMARY KEY(email, code_hash))');
  const lower = e => String(e || '').toLowerCase();
  const factor = email => db.prepare('SELECT * FROM mfa_factors WHERE email=?').get(lower(email));
  const who = req => lower(req.user && req.user.email);
  const RECOVERY_ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
  const recHash = c => require('crypto').createHash('sha256').update(String(c).toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
  const newRecoveryCodes = email => {
    const codes = [];
    for (let i = 0; i < 10; i++) { let s = ''; for (const x of require('crypto').randomBytes(10)) s += RECOVERY_ALPHA[x % RECOVERY_ALPHA.length]; codes.push(s.slice(0, 5) + '-' + s.slice(5)); }
    db.prepare('DELETE FROM mfa_recovery_codes WHERE email=?').run(email);
    const ins = db.prepare('INSERT INTO mfa_recovery_codes(email,code_hash,used_at) VALUES(?,?,NULL)');
    for (const c of codes) ins.run(email, recHash(c));
    return codes;
  };
  const recoveryLeft = email => db.prepare('SELECT COUNT(*) n FROM mfa_recovery_codes WHERE email=? AND used_at IS NULL').get(email).n;
  const audit = (email, action, details) => {
    try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(email, action, 'account', 0, details || '', new Date().toISOString()); } catch { /* best effort */ }
  };

  // Signed-in user: see status, set up, confirm, turn off.
  app.get('/api/admin/mfa', auth, (req, res) => {
    const email = who(req), f = factor(email);
    res.json({ enabled: !!(f && f.enabled), setup_pending: !!(f && !f.enabled), enabled_at: f && f.enabled ? f.enabled_at : null, required: !!(ctx.required && ctx.required(email)), recovery_codes_left: f && f.enabled ? recoveryLeft(email) : 0 });
  });
  app.post('/api/admin/mfa/setup', auth, (req, res) => {
    const email = who(req), f = factor(email);
    if (f && f.enabled) return res.status(409).json({ error: 'Two-step sign-in is already on. Turn it off first to set up a new device.' });
    // A set-up already in progress keeps its key, so a key the person has already added to their app stays valid.
    if (f && f.secret) return res.json({ secret: f.secret, otpauth_uri: totp.otpauthUri(f.secret, email) });
    const secret = totp.newSecret(), now = new Date().toISOString();
    db.prepare('INSERT INTO mfa_factors(email,secret,enabled,created_at) VALUES(?,?,0,?) ON CONFLICT(email) DO UPDATE SET secret=excluded.secret, enabled=0, created_at=excluded.created_at, enabled_at=NULL').run(email, secret, now);
    res.json({ secret, otpauth_uri: totp.otpauthUri(secret, email) });
  });
  // Cancelling a set-up that is not yet on throws its key away, so the next Start gives a fresh key.
  app.post('/api/admin/mfa/cancel', auth, (req, res) => {
    const email = who(req), f = factor(email);
    if (f && !f.enabled) db.prepare('DELETE FROM mfa_factors WHERE email=?').run(email);
    res.json({ ok: true });
  });
  app.post('/api/admin/mfa/enable', auth, (req, res) => {
    const email = who(req), f = factor(email);
    if (!f) return res.status(409).json({ error: 'Start the set-up first.' });
    if (f.enabled) return res.status(409).json({ error: 'Two-step sign-in is already on.' });
    const step = totp.matchStep(f.secret, (req.body || {}).code);
    if (step === null) return res.status(400).json({ error: 'That code is not right. Check the time on your phone and try again.' });
    // The code that turns the factor on is spent, so it cannot also be used for the first sign-in.
    db.prepare('UPDATE mfa_factors SET enabled=1, enabled_at=?, last_step=? WHERE email=?').run(new Date().toISOString(), step, email);
    audit(email, 'two-step sign-in turned on', '');
    const codes = newRecoveryCodes(email);
    // A fresh token that has passed the code check, so the session can use the whole app now. The recovery codes are shown once.
    { const t = signToken(email, true); require('./admin-session').setCookie(req, res, t); res.json({ ok: true, token: t, recovery_codes: codes }); }
  });
  app.post('/api/admin/mfa/recovery-codes', auth, (req, res) => {
    const email = who(req), f = factor(email);
    if (!f || !f.enabled) return res.status(409).json({ error: 'Two-step sign-in is not on.' });
    const step = totp.matchStep(f.secret, (req.body || {}).code);
    if (step === null || (f.last_step != null && step <= f.last_step)) return res.status(400).json({ error: 'Enter a current code from your app to make new recovery codes.' });
    db.prepare('UPDATE mfa_factors SET last_step=? WHERE email=?').run(step, email);
    const codes = newRecoveryCodes(email);
    audit(email, 'recovery codes replaced', '');
    res.json({ ok: true, recovery_codes: codes });
  });
  app.post('/api/admin/mfa/disable', auth, (req, res) => {
    const email = who(req), f = factor(email);
    if (ctx.required && ctx.required(email)) return res.status(409).json({ error: 'Two-step sign-in is required for your role, so it cannot be turned off.' });
    if (!f || !f.enabled) return res.status(409).json({ error: 'Two-step sign-in is not on.' });
    if (!totp.verify(f.secret, (req.body || {}).code)) return res.status(400).json({ error: 'Enter a current code from your app to turn two-step sign-in off.' });
    db.prepare('DELETE FROM mfa_factors WHERE email=?').run(email);
    db.prepare('DELETE FROM mfa_recovery_codes WHERE email=?').run(email);
    audit(email, 'two-step sign-in turned off', '');
    res.json({ ok: true });
  });

  // Wrong codes are counted per account as well as per address, so spreading guesses over many addresses does not help.
  const acctFails = new Map();
  const ACCT_WINDOW = 15 * 60 * 1000, ACCT_MAX = 8;
  const acctState = k => { const s = acctFails.get(k); return s && Date.now() - s.first <= ACCT_WINDOW ? s : null; };
  const failAcct = k => { const s = acctState(k); if (s) s.n++; else acctFails.set(k, { n: 1, first: Date.now() }); };
  const acctLocked = k => { const s = acctState(k); return !!s && s.n >= ACCT_MAX; };

  // Second step of sign-in. Needs the short-lived challenge token from /api/admin/login.
  app.post('/api/admin/login/mfa', rateLimit({ windowMs: 15 * 60 * 1000, max: 12 }), (req, res) => {
    const bad = () => res.status(401).json({ error: 'Sign-in did not complete. Start again with your password.' });
    let p;
    try { p = jwt.verify(String((req.body || {}).mfa_token || ''), process.env.JWT_SECRET); } catch { return bad(); }
    if (!p || p.purpose !== 'mfa') return bad();
    const f = factor(p.email);
    if (!f || !f.enabled) return bad();
    if (!p.jti) return bad();
    if (acctLocked(lower(p.email))) return res.status(429).json({ error: 'Too many wrong codes for this account. Wait 15 minutes and start sign-in again.' });
    const step = totp.matchStep(f.secret, (req.body || {}).code);
    const typed = String((req.body || {}).code || '');
    const recHit = step === null && /^[a-z0-9]{5}-?[a-z0-9]{5}$/i.test(typed.trim()) && !!db.prepare('SELECT 1 FROM mfa_recovery_codes WHERE email=? AND code_hash=? AND used_at IS NULL').get(lower(p.email), recHash(typed));
    if (step === null && !recHit) { failAcct(lower(p.email)); audit(lower(p.email), 'two-step sign-in failed', 'wrong code'); return res.status(401).json({ error: 'That code is not right. Check the time on your phone and try again.' }); }
    const email = lower(p.email), row = db.prepare('SELECT * FROM admin_users WHERE email=?').get(email), now = new Date().toISOString();
    // Spend the code and the challenge together. A code whose time step is not newer than the last one accepted is a
    // replay (F-14.3a); a challenge id that is already recorded was used before (F-14.3b). Either way nothing is granted.
    const spend = db.transaction(() => {
      if (recHit) { const u = db.prepare('UPDATE mfa_recovery_codes SET used_at=? WHERE email=? AND code_hash=? AND used_at IS NULL').run(now, email, recHash(typed)); if (u.changes !== 1) return false; }
      else { const used = db.prepare('UPDATE mfa_factors SET last_step=? WHERE email=? AND (last_step IS NULL OR last_step < ?)').run(step, email, step); if (used.changes !== 1) return false; }
      db.prepare('INSERT INTO mfa_challenges_used(jti, used_at) VALUES(?, ?)').run(String(p.jti), now);
      return true;
    });
    let ok = false;
    try { ok = spend(); } catch { ok = false; }
    if (!ok) {
      audit(email, 'two-step sign-in refused', 'code or challenge already used');
      return res.status(401).json({ error: 'That code was already used. Wait for the next code in your app, then try again.' });
    }
    if (row) db.prepare('UPDATE admin_users SET last_login_at=? WHERE id=?').run(now, row.id);
    audit(email, 'signed in', recHit ? 'with a recovery code (that code is now used up)' : 'with two-step code');
    { const t = signToken(email, true); require('./admin-session').setCookie(req, res, t); res.json({ token: t, email }); }
  });
}

// Used by sign-in: is a factor on for this account?
mountMfa.enabledFor = (db, email) => { try { const f = db.prepare('SELECT enabled FROM mfa_factors WHERE email=?').get(String(email || '').toLowerCase()); return !!(f && f.enabled); } catch { return false; } };
mountMfa.challenge = email => require('jsonwebtoken').sign({ purpose: 'mfa', email: String(email).toLowerCase(), jti: require('crypto').randomUUID() }, process.env.JWT_SECRET, { expiresIn: '5m' });
module.exports = mountMfa;

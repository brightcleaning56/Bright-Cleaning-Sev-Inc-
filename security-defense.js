// Hacker defense: watches sign-in attempts and scanning, locks accounts that are being guessed,
// blocks addresses that keep failing or keep probing for pages that do not exist, records every event,
// and tells the owner by email when something is blocked (at most one alert every 30 minutes).
// Thresholds are below. The owner can see events and lift blocks at GET /api/admin/security and
// POST /api/admin/security/unblock (owner role only).
//
// Safety: addresses on a private network (for example a load balancer or the owner's own LAN) are never
// blocked, so one bad proxy setting cannot lock everyone out.

const ACCT_MAX = Number(process.env.LOCK_AFTER_FAILS) || 10;     // wrong passwords per account
const ACCT_WINDOW_MS = 15 * 60e3;
const ACCT_LOCK_MS = 15 * 60e3;
const IP_MAX = Number(process.env.IP_LOGIN_MAX) || 25;           // wrong passwords per address
const IP_WINDOW_MS = 60 * 60e3;
const IP_BLOCK_MS = 60 * 60e3;
const SCAN_MAX = 80;                                              // "not found" responses per address
const SCAN_WINDOW_MS = 10 * 60e3;
const SCAN_BLOCK_MS = 2 * 60 * 60e3;
const ALERT_GAP_MS = 30 * 60e3;
const EVENT_KEEP_DAYS = 90;

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS security_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, kind TEXT NOT NULL,
    ip TEXT, email TEXT, detail TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS security_counters(
    key TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, first_ms INTEGER NOT NULL DEFAULT 0, until_ms INTEGER NOT NULL DEFAULT 0)`);
  db.prepare('DELETE FROM security_events WHERE created_at < ?').run(new Date(Date.now() - EVENT_KEEP_DAYS * 864e5).toISOString());
  // Counters that are expired and not locking anything are dead weight; drop them.
  db.prepare('DELETE FROM security_counters WHERE until_ms < ? AND first_ms < ?').run(Date.now(), Date.now() - IP_WINDOW_MS);
}

// True for loopback and private-network addresses (IPv4 and IPv6, including IPv4-mapped forms).
function isPrivate(ip) {
  const s = String(ip || '').replace(/^::ffff:/i, '');
  if (!s) return true;
  if (s === '::1' || /^fe80:/i.test(s) || /^f[cd][0-9a-f]{2}:/i.test(s)) return true;
  if (/^127\./.test(s) || /^10\./.test(s) || /^192\.168\./.test(s) || /^169\.254\./.test(s) || s === 'unknown') return true;
  // Carrier-grade NAT (100.64.0.0/10): phone networks share one address among many people, so an address is never blocked for it.
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s)) return true;
  const m = s.match(/^172\.(\d+)\./);
  return !!m && Number(m[1]) >= 16 && Number(m[1]) <= 31;
}

function record(db, kind, ip, email, detail) {
  try {
    db.prepare('INSERT INTO security_events(created_at,kind,ip,email,detail) VALUES(?,?,?,?,?)')
      .run(new Date().toISOString(), kind, String(ip || ''), String(email || ''), String(detail || '').slice(0, 300));
  } catch { /* logging must never break sign-in */ }
}

function getCounter(db, key) {
  return db.prepare('SELECT n, first_ms, until_ms FROM security_counters WHERE key=?').get(key) || { n: 0, first_ms: 0, until_ms: 0 };
}

// Adds one failure to a counter. Starts a new window when the old one has expired. Returns the updated row.
function bump(db, key, windowMs, now) {
  const c = getCounter(db, key);
  const fresh = !c.first_ms || now - c.first_ms > windowMs;
  const n = fresh ? 1 : c.n + 1;
  const first = fresh ? now : c.first_ms;
  db.prepare('INSERT INTO security_counters(key,n,first_ms,until_ms) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET n=excluded.n, first_ms=excluded.first_ms')
    .run(key, n, first, c.until_ms || 0);
  return { n, first_ms: first, until_ms: c.until_ms || 0 };
}

function setUntil(db, key, untilMs) {
  db.prepare('INSERT INTO security_counters(key,n,first_ms,until_ms) VALUES(?,0,0,?) ON CONFLICT(key) DO UPDATE SET until_ms=excluded.until_ms').run(key, untilMs);
}

// Is this sign-in refused before the password is even checked? Returns a message, or null to continue.
// The owner's own account is never locked by email: an attacker could otherwise lock the owner out. Network limits still apply.
// Account lock is per email AND network address, so someone guessing from one network cannot lock the account for everyone.
const acctKey = (email, ip) => 'acct:' + email + '|' + (ip || '');
// Clears the lock for an email: one network when ip is given, every network when it is not.
function clearAcct(db, email, ip) {
  const prefix = 'acct:' + email + '|';
  if (ip) return db.prepare('DELETE FROM security_counters WHERE key=?').run(acctKey(email, ip));
  return db.prepare('DELETE FROM security_counters WHERE substr(key,1,?)=?').run(prefix.length, prefix);
}
const isOwnerEmail = e => !!e && !!process.env.ADMIN_EMAIL && String(e).toLowerCase() === String(process.env.ADMIN_EMAIL).trim().toLowerCase();
function loginBlock(db, { email, ip, now = Date.now() }) {
  if (!isPrivate(ip) && getCounter(db, 'ipblock:' + ip).until_ms > now) {
    return 'Too many failed sign-ins from this network. Try again later.';
  }
  if (email && !isOwnerEmail(email) && getCounter(db, acctKey(email, ip)).until_ms > now) {
    return 'Too many wrong passwords for this account. Wait 15 minutes and try again.';
  }
  return null;
}

// Records a wrong password. Returns a list of blocks that started now, so the caller can alert.
function loginFailed(db, { email, ip, now = Date.now() }) {
  const started = [];
  record(db, 'sign-in failed', ip, email, '');
  if (email && !isOwnerEmail(email)) {
    const a = bump(db, acctKey(email, ip), ACCT_WINDOW_MS, now);
    if (a.n >= ACCT_MAX && a.until_ms <= now) {
      setUntil(db, acctKey(email, ip), now + ACCT_LOCK_MS);
      record(db, 'account locked', ip, email, `${ACCT_MAX} wrong passwords in 15 minutes`);
      started.push({ kind: 'account locked', email, ip });
    }
  }
  if (!isPrivate(ip)) {
    const i = bump(db, 'ipfail:' + ip, IP_WINDOW_MS, now);
    if (i.n >= IP_MAX && getCounter(db, 'ipblock:' + ip).until_ms <= now) {
      setUntil(db, 'ipblock:' + ip, now + IP_BLOCK_MS);
      record(db, 'address blocked', ip, '', `${IP_MAX} failed sign-ins in an hour`);
      started.push({ kind: 'address blocked', email, ip });
    }
  }
  return started;
}

function loginSucceeded(db, { email, ip }) {
  if (email) clearAcct(db, email, ip);
  db.prepare('DELETE FROM security_counters WHERE key=?').run('ipfail:' + ip);
  record(db, 'signed in', ip, email, '');
}

// Scanner detection: counts "not found" answers per address in memory. Returns true the moment an address crosses the limit.
function scanHit(state, ip, now = Date.now()) {
  const s = state.get(ip);
  if (!s || now - s.first > SCAN_WINDOW_MS) { state.set(ip, { n: 1, first: now, flagged: false }); return false; }
  s.n++;
  if (s.n >= SCAN_MAX && !s.flagged) { s.flagged = true; return true; }
  return false;
}

const scanState = new Map();
let lastAlert = 0;
let alertFn = null;
// Emails the owner, at most one alert per 30 minutes.
function notifyOwner(subject, body) {
  const now = Date.now();
  if (now - lastAlert < ALERT_GAP_MS || typeof alertFn !== 'function') return;
  lastAlert = now;
  try { alertFn(subject, body); } catch { /* alerts are best effort */ }
}

// Mount early, before any route: blocks addresses and watches for scanning. Health checks stay open.
function guard(app, { db, alert }) {
  ensure(db);
  alertFn = alert;
  app.use((req, res, next) => {
    const ip = req.ip;
    // The owner's unblock request is let through (it still needs a signed-in owner), so a blocked network can always be cleared.
    if (req.path !== '/api/health' && req.path !== '/api/admin/security/unblock' && !isPrivate(ip) && getCounter(db, 'ipblock:' + ip).until_ms > Date.now()) {
      return res.status(403).json({ error: 'Access from this network is temporarily blocked.' });
    }
    res.on('finish', () => {
      if (res.statusCode !== 404 || isPrivate(ip)) return;
      if (scanHit(scanState, ip)) {
        setUntil(db, 'ipblock:' + ip, Date.now() + SCAN_BLOCK_MS);
        record(db, 'scanner blocked', ip, '', `${SCAN_MAX} "not found" requests in 10 minutes`);
        notifyOwner('Bright Clean: blocked a scanning address', `Address ${ip} made ${SCAN_MAX}+ requests for pages that do not exist in 10 minutes and was blocked for 2 hours.`);
      }
    });
    next();
  });
}

// Owner-only endpoints. Mount after auth is defined.
function adminRoutes(app, { db, auth, requireOwner }) {
  app.get('/api/admin/security', auth, requireOwner, (req, res) => {
    const now = Date.now();
    const since = new Date(now - 864e5).toISOString();
    const failed24 = db.prepare("SELECT COUNT(*) n FROM security_events WHERE kind='sign-in failed' AND created_at>=?").get(since).n;
    const locks = db.prepare("SELECT key, until_ms FROM security_counters WHERE key LIKE 'acct:%' AND until_ms>?").all(now)
      .map(r => ({ email: r.key.slice(5), locked_until: new Date(r.until_ms).toISOString() }));
    const blocked = db.prepare("SELECT key, until_ms FROM security_counters WHERE key LIKE 'ipblock:%' AND until_ms>?").all(now)
      .map(r => ({ ip: r.key.slice(8), blocked_until: new Date(r.until_ms).toISOString() }));
    const events = db.prepare('SELECT created_at, kind, ip, email, detail FROM security_events ORDER BY id DESC LIMIT 100').all();
    res.json({ failed_sign_ins_24h: failed24, locked_accounts: locks, blocked_addresses: blocked, events,
      limits: { lock_after_wrong_passwords: ACCT_MAX, lock_minutes: ACCT_LOCK_MS / 60e3, block_address_after_failed_sign_ins: IP_MAX, scanner_limit_404_in_10_min: SCAN_MAX } });
  });

  app.post('/api/admin/security/unblock', auth, requireOwner, (req, res) => {
    const ip = String((req.body || {}).ip || '').trim().slice(0, 64);
    const email = String((req.body || {}).email || '').trim().toLowerCase().slice(0, 254);
    if (!ip && !email) return res.status(400).json({ error: 'Give an address or an email to unblock.' });
    const who = (req.user && req.user.email) || 'owner';
    if (ip) {
      db.prepare('DELETE FROM security_counters WHERE key IN (?,?)').run('ipblock:' + ip, 'ipfail:' + ip);
      scanState.delete(ip);
    }
    if (email) clearAcct(db, email, null);
    record(db, 'unblocked by owner', ip, email, `by ${who}`);
    res.json({ ok: true });
  });
}

module.exports = { guard, adminRoutes, notifyOwner, loginBlock, loginFailed, loginSucceeded, isPrivate, scanHit, ensure,
  ACCT_MAX, IP_MAX, SCAN_MAX };

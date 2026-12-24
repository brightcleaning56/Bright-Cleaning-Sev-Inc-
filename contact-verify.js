// Verification of employee email addresses and phone numbers (2026-12-24 decision).
//
// Rules:
// - A new or changed email or phone is not trusted until a one-time code sent to that exact value is entered.
// - Trusted means: employees.<channel>_verified_for equals the current value. Changing the value clears the trust.
// - Crew sign-in by email or phone, and crew emails and texts, use only trusted values.
// - Codes: 6 digits, stored as a salted hash, valid 15 minutes, 5 tries per code, at most one new code per minute
//   and 5 per hour per person and channel. Asking for a new code closes the old one.
// - Employees can request a change to their own email or phone, but only through a code sent to the new value.
//   They cannot change their role, name or anything else here.
// - Owners and managers can send a code to the value on file, or verify it by hand with a written reason (recovery).
// - Every request, success, failure and manual verification is written to the audit log with who, when and the values.
const crypto = require('crypto');

const TTL_MS = 15 * 60000, MAX_TRIES = 5, COOLDOWN_MS = 60000, HOUR_MAX = 5;
const CH = {
  email: { col: 'email', forCol: 'email_verified_for', atCol: 'email_verified_at' },
  phone: { col: 'phone', forCol: 'phone_verified_for', atCol: 'phone_verified_at' },
};

function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }

function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS employee_contact_challenges(
    id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL, channel TEXT NOT NULL, target TEXT NOT NULL,
    code_salt TEXT NOT NULL, code_hash TEXT NOT NULL, purpose TEXT NOT NULL, requested_by TEXT,
    tries INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', expires_at TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_contact_ch ON employee_contact_challenges(employee_id, channel, id);`);
  const cols = db.prepare('PRAGMA table_info(employees)').all().map(c => c.name);
  for (const c of ['email_verified_for', 'email_verified_at', 'phone_verified_for', 'phone_verified_at']) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE employees ADD COLUMN ${c} TEXT`);
  }
  // One-time: values that were on file before this change are trusted as they are, and the audit log says so.
  // Without this, every crew member would be locked out of sign-in on the day this ships. Owner to review (see report).
  if (!db.prepare("SELECT 1 FROM settings WHERE key='contact_verify_migrated'").get()) {
    const t = new Date().toISOString();
    db.transaction(() => {
      const e = db.prepare("UPDATE employees SET email_verified_for=email, email_verified_at=? WHERE email IS NOT NULL AND email<>'' AND email_verified_for IS NULL").run(t).changes;
      const p = db.prepare("UPDATE employees SET phone_verified_for=phone, phone_verified_at=? WHERE phone IS NOT NULL AND phone<>'' AND phone_verified_for IS NULL").run(t).changes;
      db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES('system','grandfathered contact values','employee',NULL,?,?)")
        .run(`Existing email values trusted: ${e}; existing phone values trusted: ${p}. Changes after this date need a code.`, t);
      db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('contact_verify_migrated','1',?)").run(t);
    })();
  }
}

// Trusted only when the value on file is the value that was verified.
function trusted(e, channel) { const c = CH[channel]; return !!(e && e[c.col] && e[c.forCol] === e[c.col]); }

function pendingFor(db, empId, channel) {
  return !!db.prepare("SELECT 1 FROM employee_contact_challenges WHERE employee_id=? AND channel=? AND status='open' AND expires_at>?").get(empId, channel, new Date().toISOString());
}
function stateOf(db, e, channel) {
  const c = CH[channel];
  if (!e[c.col]) return 'none';
  if (trusted(e, channel)) return 'verified';
  return pendingFor(db, e.id, channel) ? 'pending' : 'unverified';
}
function view(db, e) {
  const out = {};
  for (const ch of Object.keys(CH)) { const c = CH[ch]; out[ch] = { value: e[c.col] || null, state: stateOf(db, e, ch), verified_at: e[c.atCol] || null }; }
  return out;
}

const hashOf = (salt, code, empId, channel, target) => crypto.createHash('sha256').update([salt, code, empId, channel, target].join(':')).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const maskTarget = (channel, v) => channel === 'email'
  ? String(v).replace(/^(.).*(@.*)$/, '$1***$2')
  : String(v).replace(/\D/g, '').replace(/^(\d*)(\d{2})$/, '***-$2');

// Opens a challenge for `target` and returns the code. Throws with .status on limits.
function issue(db, { emp, channel, target, purpose, by }) {
  const last = db.prepare('SELECT created_at FROM employee_contact_challenges WHERE employee_id=? AND channel=? ORDER BY id DESC LIMIT 1').get(emp.id, channel);
  if (last && Date.now() - Date.parse(last.created_at) < COOLDOWN_MS) throw httpErr(429, 'A code was just sent. Wait a minute before asking for another.');
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const n = db.prepare('SELECT COUNT(*) n FROM employee_contact_challenges WHERE employee_id=? AND channel=? AND created_at>?').get(emp.id, channel, hourAgo).n;
  if (n >= HOUR_MAX) throw httpErr(429, 'Too many codes were asked for this hour. Try again later, or ask a manager to verify this by hand.');
  const t = new Date().toISOString();
  db.prepare("UPDATE employee_contact_challenges SET status='superseded', closed_at=? WHERE employee_id=? AND channel=? AND status='open'").run(t, emp.id, channel);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = crypto.randomBytes(12).toString('hex');
  const expires = new Date(Date.now() + TTL_MS).toISOString();
  const id = db.prepare('INSERT INTO employee_contact_challenges(employee_id,channel,target,code_salt,code_hash,purpose,requested_by,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(emp.id, channel, target, salt, hashOf(salt, code, emp.id, channel, target), purpose, by || null, expires, t).lastInsertRowid;
  return { id, code, expires_at: expires };
}

// Checks a code. On success the value is trusted (and written, when it is a new value from the employee).
function check(db, { emp, channel, code }) {
  const ch = db.prepare("SELECT * FROM employee_contact_challenges WHERE employee_id=? AND channel=? AND status='open' ORDER BY id DESC LIMIT 1").get(emp.id, channel);
  const t = new Date().toISOString();
  if (!ch) return { ok: false, status: 400, reason: 'No code is waiting. Ask for a new code.' };
  if (Date.parse(ch.expires_at) < Date.now()) {
    db.prepare("UPDATE employee_contact_challenges SET status='expired', closed_at=? WHERE id=?").run(t, ch.id);
    return { ok: false, status: 400, reason: 'That code has expired. Ask for a new code.' };
  }
  const entered = String(code || '').replace(/\D/g, '');
  const tries = ch.tries + 1;
  if (!safeEq(hashOf(ch.code_salt, entered, emp.id, channel, ch.target), ch.code_hash)) {
    const locked = tries >= MAX_TRIES;
    db.prepare("UPDATE employee_contact_challenges SET tries=?, status=?, closed_at=? WHERE id=?").run(tries, locked ? 'locked' : 'open', locked ? t : null, ch.id);
    return locked
      ? { ok: false, status: 423, reason: 'Too many wrong codes. Ask for a new code.' }
      : { ok: false, status: 400, reason: `That code is not right. ${MAX_TRIES - tries} ${MAX_TRIES - tries === 1 ? 'try' : 'tries'} left.` };
  }
  const c = CH[channel];
  db.transaction(() => {
    db.prepare("UPDATE employee_contact_challenges SET tries=?, status='used', closed_at=? WHERE id=?").run(tries, t, ch.id);
    db.prepare(`UPDATE employees SET ${c.col}=?, ${c.forCol}=?, ${c.atCol}=? WHERE id=?`).run(ch.target, ch.target, t, emp.id);
  })();
  return { ok: true, target: ch.target, purpose: ch.purpose };
}

module.exports = function mountContactVerify(app, ctx) {
  const { db, auth, roleOf, who, crewAuth, getEmp, notify, clean } = ctx;
  ensureSchema(db);
  const audit = (actor, action, empId, details) => db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)')
    .run(actor, action, 'employee', empId, details, new Date().toISOString());
  const canManage = req => ['owner', 'manager'].includes(roleOf(req));

  // Sends the code by the channel. Email goes through the mail server; text goes through the same text sender the office uses.
  async function sendCode(channel, target, code) {
    const text = `Bright Clean: your verification code is ${code}. It expires in 15 minutes. Do not share it.`;
    if (channel === 'email') {
      const ok = await notify(target, 'Your Bright Clean verification code', text);
      if (!ok) throw httpErr(502, 'The code could not be emailed. Check the address and try again.');
      return;
    }
    if (!app.locals.smsReady || !app.locals.smsReady() || !app.locals.sendSms) throw httpErr(503, 'Texting is not set up, so a code cannot be sent by text.');
    try { await app.locals.sendSms(target, text); }
    catch (e) { throw httpErr(502, 'The code could not be texted: ' + e.message); }
  }
  const chanOk = c => Object.prototype.hasOwnProperty.call(CH, c);
  const errOut = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' });

  // ---- Office: owner or manager ----
  app.get('/api/admin/employees/:id/contact', auth, (req, res) => {
    if (!canManage(req)) return res.status(403).json({ error: 'Only an owner or manager can see verification status.' });
    const e = getEmp(req.params.id); if (!e) return res.status(404).json({ error: 'Employee not found.' });
    res.json({ contact: view(db, e) });
  });
  // Sends a code to the value on file for this employee (for example after a correction).
  app.post('/api/admin/employees/:id/contact/send', auth, async (req, res) => {
    if (!canManage(req)) return res.status(403).json({ error: 'Only an owner or manager can send a verification code.' });
    const e = getEmp(req.params.id); if (!e) return res.status(404).json({ error: 'Employee not found.' });
    const channel = clean((req.body || {}).channel, 10);
    if (!chanOk(channel)) return res.status(400).json({ error: 'Choose email or phone.' });
    const target = e[CH[channel].col];
    if (!target) return res.status(400).json({ error: 'There is no ' + channel + ' on file for this employee.' });
    if (trusted(e, channel)) return res.json({ ok: true, state: 'verified', note: 'Already verified.' });
    try {
      const c = issue(db, { emp: e, channel, target, purpose: 'office-request', by: who(req) });
      await sendCode(channel, target, c.code);
      audit(who(req) || 'admin', 'sent verification code', e.id, `${channel} ${maskTarget(channel, target)} (office request)`);
      res.json({ ok: true, state: 'pending', expires_at: c.expires_at });
    } catch (err) { errOut(res, err); }
  });
  // Recovery: an owner or manager verifies the value by hand after checking it in person. A written reason is required.
  app.post('/api/admin/employees/:id/contact/manual-verify', auth, (req, res) => {
    if (!canManage(req)) return res.status(403).json({ error: 'Only an owner or manager can verify a contact by hand.' });
    const e = getEmp(req.params.id); if (!e) return res.status(404).json({ error: 'Employee not found.' });
    const channel = clean((req.body || {}).channel, 10), reason = clean((req.body || {}).reason, 300).trim();
    if (!chanOk(channel)) return res.status(400).json({ error: 'Choose email or phone.' });
    if (!e[CH[channel].col]) return res.status(400).json({ error: 'There is no ' + channel + ' on file to verify.' });
    if (reason.length < 10) return res.status(400).json({ error: 'Write why you are verifying this by hand (at least 10 characters).' });
    const c = CH[channel], t = new Date().toISOString();
    db.transaction(() => {
      db.prepare("UPDATE employee_contact_challenges SET status='superseded', closed_at=? WHERE employee_id=? AND channel=? AND status='open'").run(t, e.id, channel);
      db.prepare(`UPDATE employees SET ${c.forCol}=?, ${c.atCol}=? WHERE id=?`).run(e[c.col], t, e.id);
    })();
    audit(who(req) || 'admin', 'verified contact by hand', e.id, `${channel} ${maskTarget(channel, e[c.col])}; reason: ${reason}`);
    res.json({ ok: true, state: 'verified' });
  });

  // Office confirmation: the employee reads the code from their phone or inbox to an owner or manager, who types it here.
  // Same checks as the employee's own confirm (expiry, tries, one-time). Audited as entered by the office.
  app.post('/api/admin/employees/:id/contact/confirm', auth, (req, res) => {
    if (!canManage(req)) return res.status(403).json({ error: 'Only an owner or manager can confirm a code for an employee.' });
    const e = getEmp(req.params.id); if (!e) return res.status(404).json({ error: 'Employee not found.' });
    const channel = clean((req.body || {}).channel, 10);
    if (!chanOk(channel)) return res.status(400).json({ error: 'Choose email or phone.' });
    const r = check(db, { emp: e, channel, code: (req.body || {}).code });
    if (!r.ok) {
      audit(who(req) || 'admin', 'contact code refused', e.id, `${channel}: entered by office: ${r.reason}`);
      return res.status(r.status).json({ error: r.reason });
    }
    audit(who(req) || 'admin', 'verified contact with code from employee', e.id, `${channel} ${maskTarget(channel, r.target)} (code entered by office)`);
    res.json({ ok: true, state: 'verified', contact: view(db, getEmp(e.id)) });
  });

  // ---- Employee (own record only): change through a code sent to the new value ----
  const crewRoutes = ['/api/crew/:token/contact', '/api/crew/me/contact'];
  app.get(crewRoutes, (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    res.json({ contact: view(db, e) });
  });
  app.post(crewRoutes.map(r => r + '/request'), async (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const channel = clean((req.body || {}).channel, 10);
    if (!chanOk(channel)) return res.status(400).json({ error: 'You can change only your email or phone here.' });
    let value = clean((req.body || {}).value, 254).trim();
    if (channel === 'email') { value = value.toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return res.status(400).json({ error: 'Enter a valid email address.' }); }
    else { value = value.replace(/\D/g, '').slice(-10); if (value.length !== 10) return res.status(400).json({ error: 'Enter a 10-digit phone number.' }); }
    try {
      const c = issue(db, { emp: e, channel, target: value, purpose: 'self-change', by: 'crew:' + e.id });
      await sendCode(channel, value, c.code);
      audit('crew:' + e.name, 'requested contact change', e.id, `${channel} to ${maskTarget(channel, value)}; the value on file stays until a code is entered`);
      res.json({ ok: true, state: 'pending', expires_at: c.expires_at, sent_to: maskTarget(channel, value) });
    } catch (err) { errOut(res, err); }
  });
  app.post(crewRoutes.map(r => r + '/confirm'), (req, res) => {
    const e = crewAuth(req, res); if (!e) return;
    const channel = clean((req.body || {}).channel, 10);
    if (!chanOk(channel)) return res.status(400).json({ error: 'Choose email or phone.' });
    const before = e[CH[channel].col];
    const r = check(db, { emp: e, channel, code: (req.body || {}).code });
    if (!r.ok) {
      audit('crew:' + e.name, 'contact code refused', e.id, `${channel}: ${r.reason}`);
      return res.status(r.status).json({ error: r.reason });
    }
    audit('crew:' + e.name, 'verified contact', e.id, `${channel}: ${before || '–'} → ${r.target}`);
    res.json({ ok: true, state: 'verified', contact: view(db, getEmp(e.id)) });
  });
};

module.exports.ensureSchema = ensureSchema;
module.exports.trusted = trusted;
module.exports.check = check;
module.exports.issue = issue;
module.exports.CH = CH;

// Round 7 owner decisions, checked against the real server on a temporary database:
//  R7-01 Customers: a manager archives a customer with a reason (blocked by unpaid invoices, active projects, open
//        contracts or open issues); the owner alone restores it or permanently deletes it. A status edit cannot undo an archive.
//  R7-02 Pay rates: owners and managers see hourly pay rates and weekly hour limits; only the owner changes the rate;
//        the payroll file number is owner-only; supervisors, office staff, inspectors and sales see none of them;
//        every view of pay rates is logged.
// Run: node tests/round7-decisions-test.js
const { spawn } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) {
  try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? '  [' + ev + ']' : '')); }
  catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const PW = 'round7-temp-password-1234';
const USERS = { manager: 'manager.r7d@brightclean.test', supervisor: 'supervisor.r7d@brightclean.test', inspector: 'inspector.r7d@brightclean.test', staff: 'staff.r7d@brightclean.test', sales: 'sales.r7d@brightclean.test' };
const OWNER = 'owner@brightclean.test', OPW = 'owner-password-1234';

(async () => {
  const PORT = 5150 + Math.floor(Math.random() * 40), B = 'http://127.0.0.1:' + PORT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-round7d-'));
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(OPW, 8),
    DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'up'), PUBLIC_BASE_URL: 'https://brightclean.net', TWILIO_FORWARD_TO: '+15155550199', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'b'.repeat(32) };
  delete env.SMTP_HOST; delete env.POSTMARK_TOKEN;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => { }); child.stderr.on('data', () => { });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
  const api = async (m, u, j, t) => {
    const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-BC-CSRF': '1', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j !== undefined ? JSON.stringify(j) : undefined });
    let data = {}; try { data = await r.json(); } catch { }
    return { status: r.status, data, text: JSON.stringify(data) };
  };
  const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(work, 'data', 'brightclean.db');
  const dbq = (sql, ...a) => { const d = new Database(dbFile, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
  const dbw = (sql, ...a) => { const d = new Database(dbFile); try { return d.prepare(sql).run(...a); } finally { d.close(); } };
  const jwt = require(path.join(ROOT, 'node_modules', 'jsonwebtoken'));
  const mint = (email, mfa = true) => { const jti = crypto.randomUUID(); dbw('INSERT INTO admin_sessions(jti,email,created_at,exp) VALUES(?,?,?,?)', jti, email.toLowerCase(), new Date().toISOString(), Math.floor(Date.now() / 1000) + 8 * 3600); return jwt.sign({ role: 'admin', email, tv: 0, mfa, jti }, env.JWT_SECRET, { expiresIn: '8h' }); };
  const today = new Date().toISOString().slice(0, 10);
  try {
    const signIn = require('./mfa-helper')((p, b, t) => api('POST', p, b, t));
    const T = await signIn(OWNER, OPW);
    for (const [role, email] of Object.entries(USERS)) {
      const m = await api('POST', '/api/admin/users', { email, name: role + ' R7D', password: PW, role }, T);
      assert(m.status === 200 || m.status === 201, 'create ' + role + ': ' + m.status + ' ' + m.text.slice(0, 120));
    }
    const TK = { owner: T, manager: mint(USERS.manager), supervisor: mint(USERS.supervisor, false), inspector: mint(USERS.inspector, false), staff: mint(USERS.staff, false), sales: mint(USERS.sales, false) };
    const newCust = async (tag) => { const r = await api('POST', '/api/admin/customers', { name: 'R7D ' + tag, company: 'R7D ' + tag + ' Co', email: 'r7d.' + tag + '@localhost.test', phone: '5155550170' }, T); assert(r.status < 300, 'customer ' + tag + ' ' + r.status + ' ' + r.text.slice(0, 120)); return r.data.id || r.data.customer.id; };
    const custA = await newCust('a');
    const custEmailA = 'r7d.a@localhost.test';
    const invA = await api('POST', '/api/admin/invoices', { customer_name: 'R7D A', company: 'R7D a Co', email: custEmailA, amount: 100, status: 'Draft' }, TK.manager);
    const invAId = invA.data.id || invA.data.invoice.id;
    dbw("UPDATE invoices SET status='Sent', amount=100, paid_amount=0 WHERE id=?", invAId);

    // ---- R7-01: customers ----
    await check('R7-01 Manager archive needs a reason (at least 5 characters)', async () => {
      const r = await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'no' }, TK.manager);
      assert(r.status === 400, 'status ' + r.status);
      assert(!dbq('SELECT archived_at FROM customers WHERE id=?', custA)[0].archived_at, 'archived without reason');
      return '400, not archived';
    });
    await check('R7-01 Manager archive is blocked by an unpaid invoice (nothing changes)', async () => {
      const r = await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'Moved out of area' }, TK.manager);
      assert(r.status === 409 && /unpaid invoice/.test(r.text), 'status ' + r.status + ' ' + r.text.slice(0, 160));
      assert(!dbq('SELECT archived_at FROM customers WHERE id=?', custA)[0].archived_at, 'archived despite unpaid invoice');
      return '409 unpaid invoice';
    });
    await check('R7-01 Staff and sales cannot archive a customer', async () => {
      const s = await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'Moved out of area' }, TK.staff);
      const l = await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'Moved out of area' }, TK.sales);
      assert(s.status === 403 && l.status === 403, 'staff ' + s.status + ', sales ' + l.status);
      return '403 both';
    });
    dbw("UPDATE invoices SET paid_amount=amount, status='Paid' WHERE id=?", invAId);
    await check('R7-01 Manager archives once the invoice is paid; reason and actor are recorded', async () => {
      const r = await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'Moved out of area' }, TK.manager);
      assert(r.status === 200, 'archive ' + r.status + ' ' + r.text.slice(0, 160));
      const row = dbq('SELECT status, archived_at, archived_by, archive_reason FROM customers WHERE id=?', custA)[0];
      assert(row.status === 'Inactive' && row.archived_at && row.archived_by === USERS.manager && row.archive_reason === 'Moved out of area', JSON.stringify(row));
      const aud = dbq("SELECT actor, details FROM audit_log WHERE action='archived' AND entity='customer' AND entity_id=? ORDER BY id DESC LIMIT 1", custA)[0];
      assert(aud && aud.actor === USERS.manager && /Moved out of area/.test(aud.details), JSON.stringify(aud));
      return 'status Inactive, archived_by manager, reason in audit';
    });
    await check('R7-01 A status edit cannot undo an archive', async () => {
      const r = await api('PATCH', '/api/admin/customers/' + custA + '/account', { status: 'Active' }, TK.manager);
      assert(r.status === 400 && /Restore it before/.test(r.text), 'status ' + r.status + ' ' + r.text.slice(0, 160));
      assert(dbq('SELECT status FROM customers WHERE id=?', custA)[0].status === 'Inactive', 'status changed');
      return '400, still Inactive';
    });
    await check('R7-01 Manager cannot restore; owner restores and the restore is logged with the old reason', async () => {
      const m = await api('POST', '/api/admin/customers/' + custA + '/restore', {}, TK.manager);
      assert(m.status === 403, 'manager restore ' + m.status);
      const o = await api('POST', '/api/admin/customers/' + custA + '/restore', {}, TK.owner);
      assert(o.status === 200, 'owner restore ' + o.status);
      const row = dbq('SELECT status, archived_at FROM customers WHERE id=?', custA)[0];
      assert(row.status === 'Active' && !row.archived_at, JSON.stringify(row));
      const aud = dbq("SELECT details FROM audit_log WHERE action='restored' AND entity_id=? ORDER BY id DESC LIMIT 1", custA)[0];
      assert(aud && /Moved out of area/.test(aud.details), 'restore not logged with reason');
      return '403 manager, 200 owner, logged';
    });
    await check('R7-01 Manager cannot permanently delete a customer (403; record kept)', async () => {
      const r = await api('DELETE', '/api/admin/customers/' + custA, { confirm: 'R7D a Co' }, TK.manager);
      assert(r.status === 403, 'manager delete ' + r.status);
      assert(dbq('SELECT id FROM customers WHERE id=?', custA).length === 1, 'deleted');
      return '403';
    });
    await check('R7-01 Owner delete is refused while the customer has linked history', async () => {
      await api('POST', '/api/admin/customers/' + custA + '/archive', { reason: 'Second archive for delete test' }, TK.owner);
      const r = await api('DELETE', '/api/admin/customers/' + custA, { confirm: 'R7D a Co' }, TK.owner);
      assert(r.status === 409, 'owner delete with history ' + r.status + ' ' + r.text.slice(0, 120));
      return '409 linked history kept';
    });
    await check('R7-01 Owner permanently deletes a customer with no linked work (confirmation required)', async () => {
      const c = await newCust('b');
      const bad = await api('DELETE', '/api/admin/customers/' + c, { confirm: 'wrong' }, TK.owner);
      assert(bad.status === 400, 'no confirm ' + bad.status);
      const ok = await api('DELETE', '/api/admin/customers/' + c, { confirm: 'R7D b Co' }, TK.owner);
      assert(ok.status === 200, 'delete ' + ok.status + ' ' + ok.text.slice(0, 120));
      assert(dbq('SELECT id FROM customers WHERE id=?', c).length === 0, 'still present');
      return '400 without confirm, 200 with';
    });
    await check('R7-01 Manager archive is blocked by an open customer issue', async () => {
      const c = await newCust('c');
      dbw("INSERT INTO customer_issues(customer_id,type,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?)", c, 'Complaint', 'R7D open issue', 'Open', new Date().toISOString(), new Date().toISOString());
      const r = await api('POST', '/api/admin/customers/' + c + '/archive', { reason: 'Client left the area' }, TK.manager);
      assert(r.status === 409 && /unresolved issue/.test(r.text), 'status ' + r.status + ' ' + r.text.slice(0, 140));
      return '409 unresolved issue';
    });

    // ---- R7-02: pay rates ----
    const emp = await api('POST', '/api/admin/employees', { name: 'Crew R7D', role: 'Cleaner', phone: '5155550146', email: 'r7d.crew@localhost.test', hourly_rate: 21, work_days: '1,2,3,4,5', day_start: '07:00', day_end: '17:00', max_week_hours: 40 }, TK.owner);
    const empId = emp.data.id || emp.data.employee.id;
    dbw("UPDATE employees SET payroll_id='PAY-R7D-1' WHERE id=?", empId);
    const rowFor = (list) => (Array.isArray(list) ? list : (list.employees || [])).find(e => e.id === empId);
    await check('R7-02 Owner sees pay rate, hours limit and payroll number', async () => {
      const r = rowFor((await api('GET', '/api/admin/employees', undefined, TK.owner)).data);
      assert(r && r.hourly_rate === 21 && r.max_week_hours === 40 && r.payroll_id === 'PAY-R7D-1', JSON.stringify(r && { h: r.hourly_rate, m: r.max_week_hours, p: r.payroll_id }));
      return '21 / 40 / PAY-R7D-1';
    });
    await check('R7-02 Manager sees pay rate and hours limit, not the payroll number', async () => {
      const r = rowFor((await api('GET', '/api/admin/employees', undefined, TK.manager)).data);
      assert(r && r.hourly_rate === 21 && r.max_week_hours === 40, 'manager pay fields missing');
      assert(!('payroll_id' in r), 'payroll number exposed to manager');
      return '21 / 40, no payroll number';
    });
    await check('R7-02 Supervisor, office staff, inspector and sales see no pay fields', async () => {
      const seen = {};
      for (const role of ['supervisor', 'staff', 'inspector', 'sales']) {
        const r = await api('GET', '/api/admin/employees', undefined, TK[role]);
        if (r.status === 403) { seen[role] = 'refused'; continue; }
        const row = rowFor(r.data);
        assert(row, role + ' got no crew list (' + r.status + ')');
        assert(!('hourly_rate' in row) && !('max_week_hours' in row) && !('payroll_id' in row), role + ' sees pay fields');
        seen[role] = 'no pay fields';
      }
      return JSON.stringify(seen);
    });
    await check('R7-02 Only the owner changes the pay rate; the manager is refused and nothing changes', async () => {
      const m = await api('PATCH', '/api/admin/employees/' + empId, { hourly_rate: 55 }, TK.manager);
      assert(m.status === 403, 'manager rate change ' + m.status);
      assert(dbq('SELECT hourly_rate FROM employees WHERE id=?', empId)[0].hourly_rate === 21, 'rate changed by manager');
      const s = await api('PATCH', '/api/admin/employees/' + empId, { hourly_rate: 55 }, TK.supervisor);
      assert(s.status === 403, 'supervisor rate change ' + s.status);
      return '403 manager and supervisor';
    });
    await check('R7-02 Manager cannot change the payroll number; manager may still change the weekly hour limit', async () => {
      const p = await api('PATCH', '/api/admin/employees/' + empId, { payroll_id: 'PAY-X' }, TK.manager);
      assert(p.status === 403, 'manager payroll number ' + p.status);
      assert(dbq('SELECT payroll_id FROM employees WHERE id=?', empId)[0].payroll_id === 'PAY-R7D-1', 'payroll number changed');
      const h = await api('PATCH', '/api/admin/employees/' + empId, { max_week_hours: 42 }, TK.manager);
      assert(h.status === 200, 'manager hours limit ' + h.status + ' ' + h.text.slice(0, 120));
      return '403 payroll number, 200 hours limit';
    });
    await check('R7-02 Owner change to the pay rate is applied', async () => {
      const o = await api('PATCH', '/api/admin/employees/' + empId, { hourly_rate: 25 }, TK.owner);
      assert(o.status === 200, 'owner rate ' + o.status);
      assert(dbq('SELECT hourly_rate FROM employees WHERE id=?', empId)[0].hourly_rate === 25, 'rate not saved');
      return '25';
    });
    await check('R7-02 Each view of pay rates is logged with who looked and how many records', async () => {
      const before = dbq("SELECT COUNT(*) n FROM audit_log WHERE action='viewed pay rates' AND actor=?", USERS.manager)[0].n;
      await api('GET', '/api/admin/employees', undefined, TK.manager);
      const after = dbq("SELECT COUNT(*) n FROM audit_log WHERE action='viewed pay rates' AND actor=?", USERS.manager)[0].n;
      assert(after === before + 1, 'manager view not logged');
      const row = dbq("SELECT details FROM audit_log WHERE action='viewed pay rates' ORDER BY id DESC LIMIT 1")[0];
      assert(/crew records/.test(row.details), 'no record count');
      const staffBefore = dbq("SELECT COUNT(*) n FROM audit_log WHERE action='viewed pay rates' AND actor=?", USERS.staff)[0].n;
      await api('GET', '/api/admin/employees', undefined, TK.staff);
      const staffAfter = dbq("SELECT COUNT(*) n FROM audit_log WHERE action='viewed pay rates' AND actor=?", USERS.staff)[0].n;
      assert(staffAfter === staffBefore, 'a view with no pay fields was logged');
      return 'manager view logged; staff view with no pay fields not logged';
    });
  } catch (e) {
    console.log('ERROR ' + e.message);
    results.push({ name: 'setup', status: 'FAIL' });
  } finally {
    child.kill(); await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
  }
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`\nround-7 owner decision checks: ${pass}/${results.length} passed`);
  process.exit(pass === results.length ? 0 : 1);
})();

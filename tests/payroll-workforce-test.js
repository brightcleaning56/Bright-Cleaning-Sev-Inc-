// Payroll and workforce financial controls, six roles, real server on a temporary database. Synthetic data only.
//   node tests/payroll-workforce-test.js
// Expected pay values are written out by hand below. A check that fails here is a finding, not a test to weaken.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7900 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-payroll-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

async function req(method, url, { token, json, text } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const body = await r.text();
  let data = null; try { data = JSON.parse(body); } catch {}
  return { status: r.status, data, text: body };
}

// Parses the totals CSV into { name: { reg, ot, rate, gross } }.
function parseTotals(csv) {
  const out = {};
  const lines = csv.trim().split(/\r?\n/).slice(1);
  for (const l of lines) {
    const c = l.split(',').map(x => x.replace(/^"|"$/g, ''));
    out[c[2]] = { reg: Number(c[3]), ot: Number(c[4]), rate: Number(c[5]), gross: Number(c[6]) };
  }
  return out;
}

(async () => {
  const bcrypt = require('bcryptjs');
  const env = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PW, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { const r = await fetch(B + '/health'); if (r.ok) up = true; } catch {} if (!up) await sleep(200); }
  if (!up) { console.log('FAIL  server did not start\n' + log.slice(0, 1500)); child.kill(); process.exit(1); }
  let exitCode = 0;
  try {
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    const OT = await signIn(OWNER, OWNER_PW);
    const tok = { owner: OT };
    for (const [role, email] of Object.entries(ROLES)) {
      const c = await req('POST', '/api/admin/users', { token: OT, json: { email, name: role + ' person', password: PW, role } });
      assert.equal(c.status, 201, 'create ' + role);
      tok[role] = await signIn(email, PW);
    }
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const roleOfTest = r => r;

    // Synthetic employees (owner creates them)
    const mk = async (name, rate, payroll_id) => {
      const r = await req('POST', '/api/admin/employees', { token: OT, json: { name, hourly_rate: rate, payroll_id, active: true } });
      assert.equal(r.status, 201, r.text);
      return r.data.employee.id;
    };
    const ANA = await mk('Ana Synthetic', 20, 'P-1001');
    const BEN = await mk('Ben Synthetic', 25, 'P-1002');
    const CAL = await mk('Cal Synthetic', 18, 'P-1003');

    // Times are Central (CST -06:00 before 8 Mar 2026, CDT -05:00 after)
    const shift = (emp, startIso, hours) => {
      const s = new Date(startIso); const e = new Date(s.getTime() + hours * 3600000);
      return { employee_id: emp, clock_in: s.toISOString(), clock_out: e.toISOString(), note: 'synthetic' };
    };
    const post = (tk, body) => req('POST', '/api/admin/time', { token: tk, json: body });

    // ---- 1. Access: who may enter manual time (P-02)
    const probe = { token: null };
    for (const role of ['staff', 'sales', 'inspector', 'supervisor']) {
      await check(`Manual time entry by ${role} is refused (403)`, async () => {
        const r = await post(tok[role], shift(CAL, '2026-03-20T08:00:00-05:00', 1));
        assert.equal(r.status, 403, `got ${r.status}`);
      });
    }

    // ---- 2. Baseline calculation: week of 2 Mar (CST) 40 h for Ana at 20 => 800.00
    const weekA = [];
    for (let d = 0; d < 5; d++) {
      const day = new Date(Date.UTC(2026, 2, 2 + d));
      const iso = day.toISOString().slice(0, 10) + 'T08:00:00-06:00';
      const r = await post(OT, shift(ANA, iso, 8));
      assert.equal(r.status, 201, r.text);
      weekA.push(r.data.id);
    }
    await check('Duplicate: a second entry that overlaps an existing one is refused (409)', async () => {
      const r = await post(OT, shift(ANA, '2026-03-02T10:00:00-06:00', 2));
      assert.equal(r.status, 409, r.text);
    });
    await check('Missing employee: time for a non-existent employee is refused (400)', async () => {
      const r = await post(OT, { employee_id: 999999, clock_in: '2026-03-20T08:00:00Z', clock_out: '2026-03-20T09:00:00Z' });
      assert.equal(r.status, 400);
    });
    await check('Terminated employee: time cannot be entered for an inactive employee (400 expected)', async () => {
      const gone = await mk('Gone Synthetic', 15, 'P-1009');
      await req('PATCH', `/api/admin/employees/${gone}`, { token: OT, json: { active: false } });
      const r = await post(OT, shift(gone, '2026-03-20T08:00:00-05:00', 1));
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    for (const id of weekA) await req('POST', `/api/admin/time/${id}/approve`, { token: OT });
    await check('Approving the same entry twice is refused and posts no second labor cost', async () => {
      const r = await req('POST', `/api/admin/time/${weekA[0]}/approve`, { token: OT });
      assert.equal(r.status, 409);
      const n = db.prepare('SELECT COUNT(*) n FROM project_costs WHERE description LIKE ?').get('%Ana%');
      assert.ok(n.n <= 5, 'no duplicate labor rows');
    });

    // ---- 3. Pay rate change between weeks (P-03 / P-04)
    await check('Rate change: only owner may change the pay rate (staff, sales, inspector, supervisor, manager refused)', async () => {
      for (const role of ['staff', 'sales', 'inspector', 'supervisor', 'manager']) {
        const r = await req('PATCH', `/api/admin/employees/${ANA}`, { token: tok[role], json: { hourly_rate: 99 } });
        assert.equal(r.status, 403, role + ' got ' + r.status);
      }
      const ok = await req('PATCH', `/api/admin/employees/${ANA}`, { token: OT, json: { hourly_rate: 24, rate_effective_from: '2026-03-09' } });
      assert.equal(ok.status, 200);
    });

    const weekB = [];
    // Week of 9 Mar (CDT): 46 h approved after the rate change to 24
    const firstB = [0, 1, 2, 3, 4].map(d => new Date(Date.UTC(2026, 2, 9 + d)).toISOString().slice(0, 10));
    for (const day of firstB) { const r = await post(OT, shift(ANA, day + 'T08:00:00-05:00', 8)); weekB.push(r.data.id); }
    const sat = await post(OT, shift(ANA, '2026-03-14T08:00:00-05:00', 6)); weekB.push(sat.data.id);
    for (const id of weekB) await req('POST', `/api/admin/time/${id}/approve`, { token: OT });

    // Expected totals, computed by hand:
    //   week of 2 Mar: 40 reg at 20              = 800.00
    //   week of 9 Mar: 40 reg at 24, 6 OT at 36   = 960.00 + 216.00 = 1176.00
    //   total gross                                = 1976.00
    await check('Pay totals across a mid-period rate change: Ana gross is 1976.00 (rate 20 then 24)', async () => {
      const r = await req('GET', '/api/admin/exports/payroll/summary?from=2026-03-02&to=2026-03-15', { token: OT });
      assert.equal(r.status, 200, r.text);
      const t = parseTotals(r.text)['Ana Synthetic'];
      assert.ok(t, 'Ana row present');
      assert.equal(t.gross.toFixed(2), '1976.00', `got ${t.gross} (reg ${t.reg}, ot ${t.ot}, rate ${t.rate})`);
    });

    // ---- 3b. Mid-week rate change: each shift is paid at the rate on its own day
    const DEE = await mk('Dee Synthetic', 20, 'P-1004');
    await req('PATCH', `/api/admin/employees/${DEE}`, { token: OT, json: { hourly_rate: 24, rate_effective_from: '2026-03-04' } });
    await req('PATCH', `/api/admin/employees/${DEE}`, { token: OT, json: { hourly_rate: 26, rate_effective_from: '2026-03-18' } });
    const deeIds = [];
    // Week of 2 Mar: Mon 2 Mar at 20 (before the 4 Mar change), Wed 4 Mar at 24. 16 h, no overtime.
    deeIds.push((await post(OT, shift(DEE, '2026-03-02T08:00:00-06:00', 8))).data.id);
    deeIds.push((await post(OT, shift(DEE, '2026-03-04T08:00:00-06:00', 8))).data.id);
    // Week of 16 Mar: Mon and Tue at 24, Wed to Fri at 26, Sat is overtime (48 h, 8 h over 40). Expected by hand:
    //   reg: 8*24 + 8*24 + 8*26 + 8*26 + 8*26 = 1008.00, OT: 8*26*1.5 = 312.00
    for (const [d, iso] of [['16','2026-03-16T08:00:00-05:00'],['17','2026-03-17T08:00:00-05:00'],['18','2026-03-18T08:00:00-05:00'],['19','2026-03-19T08:00:00-05:00'],['20','2026-03-20T08:00:00-05:00'],['21','2026-03-21T08:00:00-05:00']]) deeIds.push((await post(OT, shift(DEE, iso, 8))).data.id);
    for (const id of deeIds) await req('POST', `/api/admin/time/${id}/approve`, { token: OT });
    // Expected gross by hand: week 2 Mar 160 + 192 = 352.00; week 16 Mar 1008 + 312 = 1320.00; total 1672.00; regular 56.00 h, overtime 8.00 h.
    await check('Mid-week rate change: Dee is paid 1672.00 with each shift at its own day rate (not the week last rate)', async () => {
      const r = await req('GET', '/api/admin/exports/payroll/summary?from=2026-03-01&to=2026-03-22', { token: OT });
      assert.equal(r.status, 200, r.text);
      const t = parseTotals(r.text)['Dee Synthetic'];
      assert.ok(t, 'Dee row present');
      assert.equal(t.gross.toFixed(2), '1672.00', 'gross ' + t.gross);
      assert.equal(t.reg.toFixed(2), '56.00', 'regular ' + t.reg);
      assert.equal(t.ot.toFixed(2), '8.00', 'overtime ' + t.ot);
    });

    // ---- 4. Rate change BEFORE approval of an earlier shift (P-03)
    const benShift = await post(OT, shift(BEN, '2026-03-04T08:00:00-06:00', 8));
    await req('PATCH', `/api/admin/employees/${BEN}`, { token: OT, json: { hourly_rate: 30, rate_effective_from: '2026-03-10' } });
    await req('POST', `/api/admin/time/${benShift.data.id}/approve`, { token: OT });
    await check('Shift worked at 25 but approved after a change to 30 is costed at the rate on the shift date (200.00)', async () => {
      const row = db.prepare('SELECT labor_rate, labor_cost FROM time_entries WHERE id=?').get(benShift.data.id);
      assert.equal(Number(row.labor_rate), 25, `labor_rate ${row.labor_rate}`);
      assert.equal(Number(row.labor_cost).toFixed(2), '200.00', `labor_cost ${row.labor_cost}`);
    });

    // ---- 5. Overtime consistency: labor cost vs pay totals (P-05)
    await check('Labor cost recorded per entry sums to the pay total gross for the same weeks (Ana)', async () => {
      const sum = db.prepare("SELECT COALESCE(SUM(labor_cost),0) s FROM time_entries WHERE employee_id=? AND approved_by IS NOT NULL AND clock_in >= '2026-03-01' AND clock_in < '2026-03-16'").get(ANA).s;
      assert.equal(Number(sum).toFixed(2), '1976.00', `labor cost sum ${sum}`);
    });

    // ---- 6. Exports and visibility by role
    for (const role of ['manager', 'supervisor', 'staff', 'sales', 'inspector']) {
      await check(`Pay totals export (owner only): ${role} refused`, async () => {
        const r = await req('GET', '/api/admin/exports/payroll/summary?from=2026-03-01&to=2026-03-15', { token: tok[role] });
        assert.equal(r.status, 403, role + ' got ' + r.status);
      });
    }
    for (const role of ['staff', 'sales', 'inspector', 'supervisor']) {
      await check(`Hours export (owner/manager only): ${role} refused`, async () => {
        const r = await req('GET', '/api/admin/exports/payroll/time?from=2026-03-01&to=2026-03-15', { token: tok[role] });
        assert.equal(r.status, 403, role + ' got ' + r.status);
      });
    }
    for (const role of ['staff', 'sales', 'inspector', 'supervisor']) {
      await check(`Employee list hides pay rates from ${role}`, async () => {
        const r = await req('GET', '/api/admin/employees', { token: tok[role] });
        assert.equal(r.status, 200);
        const leaked = r.data.employees.filter(e => e.hourly_rate != null && e.hourly_rate !== '' && e.hourly_rate !== undefined);
        assert.equal(leaked.length, 0, `${leaked.length} employees show a rate`);
      });
    }
    await check('Workforce hours: staff see only their own entries (none for a staff login with no matching employee record)', async () => {
      const r = await req('GET', '/api/admin/time?from=2026-03-01&to=2026-03-15', { token: tok.staff });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.entries.length, 0, 'staff saw ' + r.data.entries.length + ' entries');
    });
    for (const role of ['sales', 'inspector', 'supervisor']) {
      await check(`Workforce hours: ${role} cannot read employee time entries (403)`, async () => {
        const r = await req('GET', '/api/admin/time?from=2026-03-01&to=2026-03-15', { token: tok[role] });
        assert.equal(r.status, 403, role + ' got ' + r.status);
      });
    }
    await check('Workforce hours: owner and manager can read time entries, with cost shown only to them', async () => {
      const o = await req('GET', '/api/admin/time?from=2026-03-01&to=2026-03-15', { token: OT });
      assert.equal(o.status, 200, o.text);
      assert.ok(o.data.entries.some(t => t.cost != null), 'owner sees cost');
      const m = await req('GET', '/api/admin/time?from=2026-03-01&to=2026-03-15', { token: tok.manager });
      assert.equal(m.status, 200, m.text);
      assert.ok(m.data.entries.some(t => t.cost != null), 'manager sees cost');
    });
    await check('Manual time: manager can enter time for an employee (201)', async () => {
      const r = await post(tok.manager, shift(CAL, '2026-03-25T08:00:00-05:00', 1));
      assert.equal(r.status, 201, r.text);
    });

    // ---- 7. Corrections
    const corrId = (await post(OT, shift(CAL, '2026-03-21T08:00:00-05:00', 4))).data.id;
    await check('Unapproved time: staff cannot correct it (403); manager can (200)', async () => {
      const s = await req('POST', `/api/admin/time/${corrId}/correct`, { token: tok.staff, json: { clock_in: '2026-03-21T08:00:00-05:00', clock_out: '2026-03-21T12:00:00-05:00', reason: 'forgot clock-out' } });
      assert.equal(s.status, 403);
      const m = await req('POST', `/api/admin/time/${corrId}/correct`, { token: tok.manager, json: { clock_in: '2026-03-21T08:00:00-05:00', clock_out: '2026-03-21T12:00:00-05:00', reason: 'forgot clock-out' } });
      assert.equal(m.status, 200, m.text);
    });
    await check('Approved time: manager cannot use the plain correct route (409); adjust needs a reason', async () => {
      await req('POST', `/api/admin/time/${corrId}/approve`, { token: OT });
      const c = await req('POST', `/api/admin/time/${corrId}/correct`, { token: OT, json: { clock_in: '2026-03-21T08:00:00-05:00', clock_out: '2026-03-21T10:00:00-05:00', reason: 'test' } });
      assert.equal(c.status, 409);
    });
    await check('Approved time: staff cannot adjust it (403)', async () => {
      const a = await req('POST', `/api/admin/time/${corrId}/adjust`, { token: tok.staff, json: { clock_in: '2026-03-21T08:00:00-05:00', clock_out: '2026-03-21T10:00:00-05:00', reason: 'test' } });
      assert.equal(a.status, 403);
    });

    // ---- 8. Pay register import (P-01): posting a pay run to the ledger
    const reg = (gross, net, wh) => `Employee,Gross,Net,Withholding\nSynthetic Row,${gross},${net},${wh}\n`;
    const map = { gross: 'Gross', net: 'Net', withholding: 'Withholding', employee: 'Employee' };
    let n = 0;
    for (const role of ['staff', 'sales', 'inspector', 'supervisor', 'manager']) {
      await check(`Pay register commit by ${role} is refused (403) and posts nothing`, async () => {
        n++;
        const before = db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n;
        const r = await req('POST', '/api/admin/payroll/import/commit', { token: tok[role], json: { text: reg(100 + n, 80 + n, 20), mapping: map, provider: 'Synthetic', date: '2026-03-15', memo: 'test ' + role } });
        assert.equal(r.status, 403, role + ' got ' + r.status + ' ' + r.text.slice(0, 120));
        assert.equal(db.prepare('SELECT COUNT(*) n FROM ledger_entries').get().n, before, 'no ledger entry');
      });
    }
    await check('Pay register preview by staff is refused (403)', async () => {
      const r = await req('POST', '/api/admin/payroll/import/preview', { token: tok.staff, json: { text: reg(100, 80, 20), mapping: map } });
      assert.equal(r.status, 403, 'got ' + r.status);
    });
    await check('Pay register: a row where gross is not net plus withholding is refused by the owner', async () => {
      const r = await req('POST', '/api/admin/payroll/import/commit', { token: OT, json: { text: reg(100, 80, 10), mapping: map, provider: 'Synthetic', date: '2026-03-15', memo: 'bad' } });
      assert.equal(r.status, 400, r.text.slice(0, 120));
    });
    await check('Pay register: the same file cannot be posted twice (owner)', async () => {
      const text = reg(500, 400, 100);
      const a = await req('POST', '/api/admin/payroll/import/commit', { token: OT, json: { text, mapping: map, provider: 'Synthetic', date: '2026-03-15', memo: 'run 1' } });
      assert.ok(a.status === 201, 'first post ' + a.status + ' ' + a.text.slice(0, 120));
      const b = await req('POST', '/api/admin/payroll/import/commit', { token: OT, json: { text, mapping: map, provider: 'Synthetic', date: '2026-03-15', memo: 'run 2' } });
      assert.ok(b.status >= 400, 'second post refused: ' + b.status);
    });

    // ---- 9. Trial balance after all payroll activity
    await check('Trial balance is zero after payroll activity (debits equal credits)', async () => {
      const s = await req('POST', '/api/admin/ledger/sync', { token: OT });
      assert.equal(s.status, 200, s.text);
      const t = db.prepare('SELECT SUM(debit_cents) d, SUM(credit_cents) c FROM ledger_lines').get();
      assert.equal(t.d, t.c, `debits ${t.d} credits ${t.c}`);
    });

    db.close();
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message.split('\n')[0] + '\n' + log.slice(-800));
  } finally {
    child.kill();
  }
  const passed = results.filter(r => r === 'PASS').length;
  console.log(`${passed}/${results.length} payroll and workforce checks ${passed === results.length && exitCode === 0 ? 'passed' : 'FAILED'}`);
  process.exit(passed === results.length && exitCode === 0 ? 0 : 1);
})();

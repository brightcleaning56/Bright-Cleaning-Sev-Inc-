// Gap 8 (time entry) and gap 5 (crew onboarding gate) from the Phase 2 audit, on an isolated temporary database.
// G8: an owner enters a time entry; an overlapping entry is refused (409); an end before the start is refused (400).
// G5: a new employee with onboarding items still open cannot be assigned to a visit (409, "needs onboarding first").
// Signs in through tests/mfa-helper.js. Starts its own server on a random local port with no mail. Not part of the npm test chain.
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const PORT = 4750 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-g58-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

(async () => {
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'), DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_BASE_URL: B };
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE', 'FROM_EMAIL', 'POSTMARK_TOKEN', 'POSTMARK_API_URL', 'POSTMARK_STREAM', 'STRIPE_SECRET_KEY', 'ANTHROPIC_API_KEY']) delete env[k];
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(250); }
    const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t).then(res => ({ data: res.d })))(OWNER, PW);

    // G8: manual time entry
    const e1 = await api('POST', '/api/admin/employees', { name: 'Clock Test Crew', role: 'Crew', hourly_rate: 30 }, T);
    const emp = e1.d.employee || e1.d;
    check('setup: a crew member is created', !!emp.id, 'employee ' + emp.id);
    const ok = await api('POST', '/api/admin/time', { employee_id: emp.id, clock_in: '2027-01-05T13:00:00Z', clock_out: '2027-01-05T15:00:00Z', note: 'test shift' }, T);
    check('G8: a valid time entry is saved (201)', ok.s === 201, 'status ' + ok.s + ' ' + JSON.stringify(ok.d).slice(0, 120));
    const clash = await api('POST', '/api/admin/time', { employee_id: emp.id, clock_in: '2027-01-05T14:00:00Z', clock_out: '2027-01-05T16:00:00Z' }, T);
    check('G8: an overlapping time entry is refused (409)', clash.s === 409 && /already has time/.test(clash.d.error || ''), 'status ' + clash.s);
    const backwards = await api('POST', '/api/admin/time', { employee_id: emp.id, clock_in: '2027-01-06T15:00:00Z', clock_out: '2027-01-06T13:00:00Z' }, T);
    check('G8: an end before the start is refused (400)', backwards.s === 400, 'status ' + backwards.s);

    // G5: onboarding gate on crew assignment
    const e2 = await api('POST', '/api/admin/employees', { name: 'Gate Test Crew', role: 'Crew', hourly_rate: 25 }, T);
    const newEmp = e2.d.employee || e2.d;
    const v = await api('POST', '/api/admin/visits', { title: 'Gate test visit', type: 'Clean', date: '2027-01-11', start_time: '09:00', end_time: '11:00', address: '1 Test St, Testville', notes: 'gate test' }, T);
    const visitId = (v.d.visit && v.d.visit.id) || v.d.id;
    check('setup: a visit is created', v.s < 300 && !!visitId, 'status ' + v.s + ' visit ' + visitId);
    const assign = await api('POST', `/api/admin/dispatch/visits/${visitId}/crew`, { employee_id: newEmp.id }, T);
    check('G5: a new employee with open onboarding cannot be assigned (409)', assign.s === 409, 'status ' + assign.s + ' ' + JSON.stringify(assign.d).slice(0, 160));
    check('G5: the refusal names the onboarding gate', /needs onboarding first/.test((assign.d.error || '') + ' ' + JSON.stringify(assign.d.block || [])));
  } finally { child.kill(); }
  const fails = results.filter(x => !x).length;
  console.log(`\n${results.length - fails}/${results.length} checks passed`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERROR ' + e.message); process.exit(1); });

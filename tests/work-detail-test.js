// Checks the Today's work popup API on a real server: detail, notes, reschedule and access.
// Run: node tests/work-detail-test.js
process.env.TZ = process.env.BUSINESS_TZ || 'America/Chicago';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const bcrypt = require('bcryptjs');
const ROOT = path.join(__dirname, '..');
const PORT = 4800 + Math.floor(Math.random() * 50), B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-work-api-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER = 'owner@brightclean.test', PW = 'owner-password-1234';
let passed = 0, failed = 0;
const check = (what, ok, detail = '') => { ok ? passed++ : failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ' — ' + detail : ''}`); };

(async () => {
  const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER, ADMIN_PASSWORD_HASH: await bcrypt.hash(PW, 10), DATA_DIR: path.join(work, 'data'), UPLOAD_DIR: path.join(work, 'uploads'), DISABLE_SCHEDULER: '1', DOTENV_CONFIG_PATH: '/nonexistent', PUBLIC_BASE_URL: 'https://brightclean.net' };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { } await sleep(150); }
    const api = async (m, u, j, t) => { const r = await fetch(B + u, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: j ? JSON.stringify(j) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
    const T = await require('./mfa-helper')((p, b, t) => api('POST', p, b, t).then(res => ({ data: res.d })))(OWNER, PW);

    const iss = await api('POST', '/api/admin/issues', { type: 'task', title: 'Call Story Construction about bid', due_date: new Date().toISOString().slice(0, 10), priority: 'High' }, T);
    const tid = iss.d && (iss.d.id || (iss.d.issue && iss.d.issue.id));
    check('Create a task for the popup', iss.s < 300 && !!tid, iss.s + ' ' + JSON.stringify(iss.d).slice(0, 120));
    const det = await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=' + tid, null, T);
    check('Detail loads the real task', det.s === 200 && det.d.item.title === 'Call Story Construction about bid' && Array.isArray(det.d.notes), det.s + ' ' + JSON.stringify(det.d).slice(0, 160));
    check('Detail shows the task due date and priority', det.d.item.due && det.d.item.priority === 'High', JSON.stringify({ due: det.d.item.due, p: det.d.item.priority }));
    const badDept = await api('GET', '/api/admin/work-queue/detail?dept=nope&id=1', null, T);
    check('Unknown department is refused', badDept.s === 400, badDept.s);
    const missing = await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=999999', null, T);
    check('Unknown item returns 404', missing.s === 404, missing.s);
    const emptyNote = await api('POST', '/api/admin/work-queue/tasks/' + tid + '/note', { body: '   ' }, T);
    check('Empty note is refused', emptyNote.s === 400, emptyNote.s);
    const note = await api('POST', '/api/admin/work-queue/tasks/' + tid + '/note', { body: 'Customer asked for Friday walkthrough' }, T);
    check('Note saves', note.s === 200 && note.d.ok, note.s + ' ' + JSON.stringify(note.d));
    const det2 = await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=' + tid, null, T);
    check('Saved note comes back on the detail', (det2.d.notes || []).some(n => n.body === 'Customer asked for Friday walkthrough' && n.by_user === OWNER), JSON.stringify(det2.d.notes).slice(0, 120));
    const sched = await api('POST', '/api/admin/tasks/' + tid + '/work', { due_date: '2031-03-05' }, T);
    const det3 = await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=' + tid, null, T);
    check('Reschedule from the popup path changes the due date on the record', sched.s === 200 && det3.d.item.due === '2031-03-05', sched.s + ' ' + det3.d.item.due);
    check('Related to is not the item type', (await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=' + tid, null, T)).d.item.who !== 'task', '');
    const all = await api('GET', '/api/admin/work-queue?dept=tasks&bucket=all', null, T);
    const day = await api('GET', '/api/admin/work-queue?dept=tasks&bucket=all&due_on=2031-03-05', null, T);
    const other = await api('GET', '/api/admin/work-queue?dept=tasks&bucket=all&due_on=2031-04-10', null, T);
    const bad = await api('GET', '/api/admin/work-queue?dept=tasks&bucket=all&due_on=banana', null, T);
    check('View by due date shows the items due that day', day.s === 200 && day.d.items.some(x => x.id === tid) && day.d.items.every(x => x.due === '2031-03-05'), day.s + ' ' + JSON.stringify(day.d.items.map(x => x.due)));
    check('View by another day leaves this item out', other.s === 200 && !other.d.items.some(x => x.id === tid), other.s);
    check('A bad date is ignored, not an error', bad.s === 200 && bad.d.items.length === all.d.items.length, bad.s);
    const sumBefore = JSON.stringify((await api('GET', '/api/admin/work-queue/summary', null, T)).d.counts);
    await api('GET', '/api/admin/work-queue?dept=tasks&bucket=all&due_on=2031-03-05', null, T);
    const sumAfter = JSON.stringify((await api('GET', '/api/admin/work-queue/summary', null, T)).d.counts);
    check('Counts are the same before and after a date view', sumBefore === sumAfter, '');
    const noAuth = await api('GET', '/api/admin/work-queue/detail?dept=tasks&id=' + tid, null, null);
    check('Detail needs a signed-in user', noAuth.s === 401, noAuth.s);
  } finally {
    child.kill();
    console.log(`\n${passed}/${passed + failed} work-detail checks passed`);
    if (failed) process.exitCode = 1;
  }
})().catch(e => { console.error('work detail test error', e); process.exit(1); });

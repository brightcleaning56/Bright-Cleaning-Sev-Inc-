// Checks the crew page when the crew member is checked in to a cancelled job: that job is shown at the top with
// Check out, and the other job's Check in is off with the reason. Run: node tests/crew-checkin-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'crew.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'assets', 'crew-page.js'), 'utf8');
const cancelled = { id: 12, title: 'Cancelled clean', date: '2026-11-29', start_time: '08:00', end_time: '09:00', address: 'Old site', status: 'Cancelled', dispatched: true, review_status: null, on_site_minutes: 0, on_break: false, notes: [], instructions: '', equipment: '', rooms: '', customer_requests: '', checklist: [], crew: ['Sam'], access: '', site_contact: '', safety: '', completed_at: null, project_id: null, units: [], unit_counts: { total: 0, percent: 0 }, project_units: [] };
const today = { id: 14, title: 'Today clean', date: '2026-11-29', start_time: '09:00', end_time: '12:00', address: 'New site', status: 'Scheduled', dispatched: true, review_status: null, on_site_minutes: 0, on_break: false, notes: [], instructions: '', equipment: '', rooms: '', customer_requests: '', checklist: [], crew: ['Sam'], access: '', site_contact: '', safety: '', completed_at: null, project_id: null, units: [], unit_counts: { total: 0, percent: 0 }, project_units: [] };
const done = { ...today, id: 9, title: 'Finished last week clean', date: '2026-11-20', status: 'Done', completed_at: '2026-11-20T18:00:00Z' };
const payload = { employee: { name: 'Sam Crew', role: 'Cleaner', crew: 'A' }, date: '2026-11-29', clocked_in: { visit_id: 12, since: '2026-11-27T02:37:00Z' }, jobs: [cancelled, today, done] };

(async () => {
  const vc = new VirtualConsole(); const errors = []; vc.on('jsdomError', e => errors.push(String(e && e.message || e)));
  const dom = new JSDOM(html.replace('<script src="/assets/crew-page.js"></script>', ''), { url: 'https://brightclean.net/crew/tok-test', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.fetch = async url => { const body = /\/api\/crew\//.test(String(url)) ? payload : {}; return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } }; };
  w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
  Object.defineProperty(w.navigator, 'onLine', { value: true, configurable: true });
  w.eval(script);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await wait(300);
  const doc = w.document;
  const top = doc.querySelector('#v-jobs .jobscreen');
  let failures = 0; const lines = [];
  const check = (name, fn) => { try { const note = fn(); lines.push(`PASS  ${name}${note ? ' — ' + note : ''}`); } catch (e) { failures++; lines.push(`FAIL  ${name} — ${e.message}`); } };
  check('The job you are checked in to is at the top, with Check out', () => {
    assert.ok(top && /Cancelled clean/.test(top.textContent), 'checked-in job missing from the top');
    assert.ok(top.querySelector('[data-a="checkout"]'), 'Check out button missing on the checked-in job');
    return 'Check out is on the cancelled job';
  });
  check('Another job\'s Check in is off, with the reason', () => {
    const btn = [...doc.querySelectorAll('#v-jobs [data-a="checkin"], #v-jobs button[disabled]')].find(b => /Check out of your other job first/.test(b.textContent));
    assert.ok(btn && btn.disabled, 'disabled Check in with reason missing');
    assert.ok(!doc.querySelector('#v-jobs [data-a="checkin"]'), 'an enabled Check in should not show while checked in elsewhere');
    return 'Check in is disabled with the reason';
  });
  check('Every job assigned to you is listed, including a finished one', () => {
    const all = doc.querySelector('#v-jobs').textContent;
    assert.ok(/All your jobs/.test(all) && /Finished last week clean/.test(all), 'finished job should be listed');
    assert.ok(/Done/.test(all), 'finished job should show Done');
    return 'finished job listed with status';
  });
  check('No script errors on the page', () => { assert.strictEqual(errors.length, 0, errors.join('; ')); });
  for (const l of lines) console.log(l);
  console.log(`\n${lines.length - failures}/${lines.length} crew check-in checks passed`);
  w.close();
  process.exit(failures ? 1 : 0);
})();

// Checks the crew unit photo flow in jsdom: a photo for the next area is sent to the server, then the next button moves on.
// Run: node tests/crew-photo-flow-test.js
const fs = require('fs'), path = require('path');
const assert = require('assert');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = path.join(__dirname, '..') + path.sep;
const html = fs.readFileSync(root + 'public/crew.html', 'utf8');
const script = fs.readFileSync(root + 'public/assets/crew-page.js', 'utf8');
const unit = { id: 5, project_unit_id: 8, unit_number: '102', building: 'A', floor: '1', phase: 'P1', unit_type: 'Apartment', unit_detail: '', notes: '', status: 'In progress', display_status: 'In progress', review_note: null, submitted_at: null,
  checklist: [{ text: 'x', done: false }], progress: { before_missing: ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'], after_missing: ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'], checklist_total: 1, checklist_open: 1, photos: [] } };
const payload = { employee: { name: 'Sam', role: 'Cleaner', crew: 'A' }, date: '2026-11-29', clocked_in: null,
  jobs: [{ id: 1, title: 'Job', date: '2026-11-29', start_time: '09:00', end_time: '12:00', address: 'x', status: 'In progress', dispatched: true, review_status: null, on_site_minutes: 0, on_break: false, notes: [], instructions: '', equipment: '', rooms: '', customer_requests: '', checklist: [], crew: ['Sam'], access: '', site_contact: '', safety: '', completed_at: null, project_id: 9, units: [unit], unit_counts: { total: 1, not_started: 0, in_progress: 1, with_office: 0, sent_back: 0, approved: 0, percent: 0 }, project_units: [] }] };
(async () => {
  const vc = new VirtualConsole(); const errors = []; vc.on('jsdomError', e => errors.push(String(e.message || e)));
  const dom = new JSDOM(html.replace('<script src="/assets/crew-page.js"></script>', ''), { url: 'https://brightclean.net/crew/tok', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window; const posts = [];
  let photosSaved = false;
  w.fetch = async (url, opts) => {
    if (/\/photos$/.test(String(url)) && opts && opts.method === 'POST') { const fd = opts.body; posts.push({ stage: fd.get('stage'), area: fd.get('area'), unit: fd.get('unit_id') }); photosSaved = true; const u0 = payload.jobs[0].units[0]; u0.progress.photos.push({ stage: fd.get('stage'), area: fd.get('area'), count: 1 }); u0.progress.before_missing = u0.progress.before_missing.filter(a => a !== fd.get('area')); return { ok: true, status: 200, json: async () => ({ ids: [1] }), text: async () => '{}', headers: { get: () => null } }; }
    const body = /\/api\/crew\//.test(String(url)) ? payload : {};
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
  };
  w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
  Object.defineProperty(w.navigator, 'onLine', { value: true, configurable: true });
  w.eval(script);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await wait(300);
  w.document.querySelector('[data-unit-open="5"]').click(); await wait(100);
  const before = w.document.querySelector('.nextphoto').textContent.trim();
  const inp = w.document.querySelector('.nextphoto input');
  Object.defineProperty(inp, 'files', { value: [new w.File(['x'], 'living.png', { type: 'image/png' })], configurable: true });
  inp.dispatchEvent(new w.Event('change')); await wait(300);
  const after = (w.document.querySelector('.nextphoto') || {}).textContent;
  assert.strictEqual(before, 'Take before photo: Living room');
  assert.deepStrictEqual(posts, [{ stage: 'Before', area: 'Living room', unit: '5' }], 'upload sent for the living room');
  assert.strictEqual(after, 'Take before photo: Kitchen', 'next button should move to Kitchen');
  assert.strictEqual(errors.length, 0, errors.join('; '));
  console.log('PASS  next photo button walks the areas in order (living room saved, now Kitchen)');
  console.log('1/1 photo flow checks passed');
  w.close();
  process.exit(0);
})();

// Checks the crew page's unit workstation in a browser-like page (jsdom): the units section shows the job's units,
// opening a unit shows its five steps, and the checklist and submit stay locked until the before photos are on file.
// Run: node tests/crew-units-ui-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'crew.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'assets', 'crew-page.js'), 'utf8');

const area = (stage, a, n) => ({ stage, area: a, count: n });
// Unit 102: before photos are missing for Kitchen, Bathrooms and Bedrooms; the checklist has two items.
const unit = {
  id: 5, project_unit_id: 8, unit_number: '102', building: 'Building A', floor: '1', phase: 'Phase 1', unit_type: 'Apartment', unit_detail: '2 Bed / 2 Bath', notes: '',
  status: 'In progress', display_status: 'In progress', review_note: null, submitted_at: null,
  checklist: [{ text: 'Kitchen counters and sink', done: false }, { text: 'Floors vacuumed and mopped', done: false }],
  progress: { before_missing: ['Kitchen', 'Bathrooms', 'Bedrooms'], after_missing: ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'],
    checklist_total: 2, checklist_open: 2, photos: [area('Before', 'Living room', 1)] },
};
const payload = {
  employee: { name: 'Sam Crew', role: 'Cleaner', crew: 'A' }, date: '2026-11-28', clocked_in: null,
  jobs: [{ id: 1, title: 'Goldfinch Lofts final clean', date: '2026-11-28', start_time: '09:00', end_time: '12:00', address: '3404 Ingersoll Ave',
    status: 'In progress', dispatched: true, review_status: null, review_note: null, on_my_way_at: null, on_site_minutes: 0, on_break: false,
    notes: [], instructions: '', equipment: '', rooms: '', customer_requests: '', checklist: [{ text: 'Visit-level item', done: false }],
    crew: ['Sam Crew'], access: '', site_contact: '', safety: '', arrived_at: '2026-11-28T09:00:00Z', completed_at: null, units: [unit],
    unit_counts: { total: 1, not_started: 0, in_progress: 1, with_office: 0, sent_back: 0, approved: 0, percent: 0 },
    project_units: [
      { id: 7, unit_type: 'Apartment', unit_number: '101', building: 'Building A', floor: '1', area: '', room: '', active: true },
      { id: 8, unit_type: 'Apartment', unit_number: '102', building: 'Building A', floor: '1', area: '', room: '', active: true },
      { id: 9, unit_type: 'Office', unit_number: 'Suite 300', building: 'Tower', floor: '3', area: 'Lobby', room: '', active: true },
    ] }],
};

(async () => {
  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', e => errors.push(String(e && e.message || e)));
  const dom = new JSDOM(html.replace('<script src="/assets/crew-page.js"></script>', ''), {
    url: 'https://brightclean.net/crew/tok-test-123', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
  const w = dom.window;
  w.fetch = async (url) => {
    const body = /\/api\/crew\//.test(String(url)) ? payload : {};
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
  };
  w.scrollTo = () => {};
  w.prompt = () => null; w.confirm = () => true; w.alert = () => {};
  Object.defineProperty(w.navigator, 'onLine', { value: true, configurable: true });
  w.eval(script);

  const wait = ms => new Promise(r => setTimeout(r, ms));
  let failures = 0; const lines = [];
  const check = (name, fn) => { try { const note = fn(); lines.push(`PASS  ${name}${note ? ' — ' + note : ''}`); } catch (e) { failures++; lines.push(`FAIL  ${name} — ${e.message}`); } };

  await wait(300);
  const doc = w.document;
  check('Units section lists the job\'s units', () => {
    const summary = [...doc.querySelectorAll('details.uwrap > summary')].map(s => s.textContent.trim());
    assert.ok(summary.some(s => /Units \(1\)/.test(s)), 'summary: ' + summary.join(' | '));
    const row = doc.querySelector('.urow');
    assert.ok(row && /Unit 102/.test(row.textContent), 'unit row missing');
    assert.ok(/Before 1\/4/.test(row.textContent), 'before progress: ' + row.textContent.replace(/\s+/g, ' '));
    return 'Unit 102 shown with progress Before 1/4';
  });
  check('Visit-level checklist and photo buttons are hidden for a job with units', () => {
    const visitPhotos = doc.querySelector('#v-jobs .photos[hidden]');
    assert.ok(visitPhotos, 'visit-level photos should be hidden');
    const visitChecklist = [...doc.querySelectorAll('ul.check')].filter(ul => /Visit-level item/.test(ul.textContent));
    assert.strictEqual(visitChecklist.length, 0, 'visit-level checklist should not show for unit jobs');
  });

  // Open the unit
  const openBtn = doc.querySelector('[data-unit-open="5"]');
  check('Open the unit shows its five steps', () => {
    assert.ok(openBtn, 'open button missing');
    openBtn.click();
    return null;
  });
  await wait(50);
  check('Unit workstation shows the five steps in order', () => {
    const work = doc.querySelector('[data-unit-work="5"]');
    assert.ok(work, 'workstation not shown after opening the unit');
    const steps = [...work.querySelectorAll('.sec')].map(s => s.textContent.trim());
    assert.deepStrictEqual(steps.map(s => s.replace(/\s*\(.*\)$/, '')), ['1. Before photos', '2. Checklist', '3. During photos', '4. After photos', 'Notes and issues', '5. Send to office']);
    return steps.length + ' steps';
  });
  check('Required before areas are marked, the done one shows its count', () => {
    const tiles = [...doc.querySelectorAll('[data-unit-work="5"] .utiles')][0].querySelectorAll('.utile');
    const kitchen = [...tiles].find(t => /Kitchen/.test(t.textContent));
    const living = [...tiles].find(t => /Living room/.test(t.textContent));
    assert.ok(kitchen.classList.contains('req'), 'Kitchen should show Required');
    assert.ok(living.classList.contains('done') && /1 photo/.test(living.textContent), 'Living room should show done');
    return null;
  });
  check('Checklist is locked until the required before photos are done', () => {
    const boxes = [...doc.querySelectorAll('[data-unit-work="5"] [data-unit-ck]')];
    assert.strictEqual(boxes.length, 2);
    assert.ok(boxes.every(b => b.disabled), 'checkboxes should be disabled');
    return 'both items disabled';
  });
  check('Send to office is disabled and says what is still needed', () => {
    const btn = doc.querySelector('[data-unit-submit="5"]');
    assert.ok(btn && btn.disabled, 'submit should be disabled');
    const need = [...doc.querySelectorAll('[data-unit-work="5"] p.muted')].find(p => /Still needed/.test(p.textContent)).textContent;
    assert.ok(/required before photos/.test(need) && /checklist item/.test(need) && /after photos/.test(need), need);
    return need.trim();
  });
  check('Job shows unit counts and a Contact office button', () => {
    const counts = [...doc.querySelectorAll('.meta')].map(m => m.textContent).find(t => /Units 1 · Not started 0/.test(t));
    assert.ok(counts, 'counts line missing');
    assert.ok(doc.querySelector('[data-contact-office]'), 'contact office button missing');
    assert.ok(doc.querySelector('[data-unit-note="5"] textarea[name="body"]'), 'unit note form missing');
    assert.ok(doc.querySelector('[data-unit-issue="5"] input[name="title"][required]'), 'unit issue form missing');
    return 'counts line, contact office, note and issue forms present';
  });
  check('Adding a unit form has area, room and notes for commercial jobs', () => {
    for (const n of ['area', 'room', 'notes']) assert.ok(doc.querySelector(`[data-unit-add] input[name="${n}"]`), n + ' input missing');
  });
  check('Unit type is a choice and the details are kept', () => {
    assert.ok(doc.querySelector('[data-unit-add] select[name="unit_type"]'), 'unit type should be a select');
    assert.ok(doc.querySelector('[data-unit-add] input[name="unit_detail"]'), 'details field missing');
    return null;
  });
  check('Adding a unit form is offered on an open job', () => {
    assert.ok(doc.querySelector('[data-unit-add]'), 'add-unit form missing');
    assert.ok(doc.querySelector('[data-unit-add] input[name="unit_number"][required]'), 'unit number should be required');
  });

  // Units tab: every unit on the project list, grouped by building and floor, with where each one stands
  doc.querySelector('[data-view="units"]').click();
  await wait(50);
  check('Units tab lists the project units grouped by building and floor', () => {
    const v = doc.querySelector('#v-units');
    assert.ok(!v.hidden, 'units tab should be visible');
    const groups = [...v.querySelectorAll('h3.day')].map(h => h.textContent);
    assert.deepStrictEqual(groups, ['Building A · Floor 1', 'Tower · Floor 3'], groups.join(' | '));
    const rows = [...v.querySelectorAll('.urow')].map(r => r.textContent.replace(/\s+/g, ' ').trim());
    assert.ok(rows.some(r => /Apartment 101.*Not started/.test(r)), rows.join(' | '));
    assert.ok(rows.some(r => /Apartment 102.*In progress/.test(r)), rows.join(' | '));
    assert.ok(rows.some(r => /Office Suite 300.*Lobby.*Not started/.test(r)), rows.join(' | '));
    return rows.length + ' units';
  });
  check('Units tab: a unit with no work shows Start; one with work shows Open', () => {
    const start = doc.querySelector('#v-units [data-pu="7"]'), open = doc.querySelector('#v-units [data-vu="5"]');
    assert.ok(start && /Start/.test(start.textContent), 'Start button for 101');
    assert.ok(open && /Open/.test(open.textContent), 'Open button for 102');
  });

  // Today's job opens on the home screen: no Open job button, with unit stats, search and status filter
  check('Today\'s job opens full screen with unit stats, search and filter', () => {
    assert.ok(!doc.querySelector('[data-open-job="1"]'), 'today job should not need Open job');
    assert.ok(/Total units/.test(doc.querySelector('.ustats').textContent), 'stats missing');
    assert.ok(doc.querySelector('[data-unit-search]') && doc.querySelector('[data-unit-filter]'), 'search or filter missing');
    return 'stats, search and filter';
  });

  // Photos tab: a unit with work to do opens its workstation, where its photos are added
  doc.querySelector('[data-view="photos"]').click();
  await wait(50);
  check('Photos tab opens a unit to add its photos', () => {
    const b = doc.querySelector('#v-photos [data-photo-unit="1:5"]');
    assert.ok(b, 'unit photo button missing on the Photos tab');
    b.click();
    return null;
  });
  await wait(50);
  check('Unit photo tiles are on the workstation after opening from Photos', () => {
    assert.ok(doc.querySelector('[data-unit-work="5"]'), 'workstation not shown');
    assert.ok(doc.querySelector('[data-unit-work="5"] [data-unit-photo="5"][data-stage="Before"]'), 'before photo inputs missing');
    return 'before photo inputs present';
  });

  check('The next photo button is the next area that needs a photo', () => {
    const b = doc.querySelector('.nextphoto');
    assert.ok(b, 'next photo button missing');
    assert.ok(/Kitchen/.test(b.textContent), 'should point at Kitchen (Living room is done): ' + b.textContent);
    assert.ok(b.querySelector('input[data-unit-photo="5"][data-stage="Before"][data-area="Kitchen"][capture]'), 'camera input for Kitchen missing');
    return b.textContent.trim();
  });
  check('An open unit shows a Working on bar and folds the unit list away', () => {
    const bar = doc.querySelector('.workingon');
    assert.ok(bar && /Unit 102/.test(bar.textContent), 'working on bar missing');
    assert.ok(!doc.querySelector('details.ulist').hasAttribute('open'), 'unit list should be folded while a unit is open');
    return 'bar shows Unit 102; list folded';
  });

  // Unit search and status filter hide the rows that do not match
  const search = doc.querySelector('[data-unit-search]'), statusSel = doc.querySelector('[data-unit-filter]');
  const fire = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('input')); el.dispatchEvent(new w.Event('change')); };
  check('Unit search hides units that do not match', () => {
    fire(search, '999');
    const rows = [...doc.querySelectorAll('#v-jobs .urow')];
    assert.ok(rows.length >= 1 && rows.every(r => r.hidden || r.dataset.uid === '5'), 'rows other than the open unit should be hidden for 999');
    fire(search, '102');
    assert.ok(rows.every(r => !r.hidden), 'rows should show for 102');
    fire(search, '');
    return null;
  });
  check('Unit status filter hides units with another status', () => {
    fire(statusSel, 'Approved');
    assert.ok([...doc.querySelectorAll('#v-jobs .urow')].every(r => r.hidden || r.dataset.uid === '5'), 'approved filter should hide other units; the open unit stays');
    fire(statusSel, 'In progress');
    assert.ok([...doc.querySelectorAll('#v-jobs .urow')].every(r => !r.hidden), 'in-progress filter should show it');
    fire(statusSel, '');
    return null;
  });

  check('Unit phase filter hides units in another phase', () => {
    const phaseSel = doc.querySelector('[data-unit-phase]');
    assert.ok(phaseSel, 'phase filter missing');
    assert.ok([...phaseSel.options].some(o => o.value === 'Phase 1'), 'Phase 1 should be an option');
    fire(phaseSel, 'Phase 1');
    assert.ok([...doc.querySelectorAll('#v-jobs .urow')].every(r => !r.hidden), 'Phase 1 should keep unit 102');
    fire(phaseSel, '');
    return null;
  });

  // Checklist, Notes and Team tabs show the next unfinished job
  for (const [view, text] of [['checklist', 'Checklist'], ['notes', 'Notes'], ['team', 'Crew on this job']]) {
    doc.querySelector(`[data-view="${view}"]`).click();
    await wait(50);
    check(`${view} tab shows the next job`, () => {
      const el = doc.querySelector(`#v-${view}`);
      assert.ok(!el.hidden, view + ' tab hidden');
      assert.ok(el.textContent.includes(text), el.textContent.replace(/\s+/g, ' ').slice(0, 160));
      return null;
    });
  }
  doc.querySelector('[data-view="jobs"]').click();
  await wait(50);

  // Contact office opens the Messages screen, which is now on the bottom bar
  check('Contact office opens Messages', () => {
    doc.querySelector('[data-contact-office]').click();
    return null;
  });
  await wait(50);
  check('Messages screen is visible after Contact office', () => {
    assert.ok(!doc.querySelector('#v-messages').hidden, 'messages screen should be visible');
    return null;
  });
  doc.querySelector('[data-view="jobs"]').click();
  await wait(50);

  check('No script errors on the page', () => {
    assert.strictEqual(errors.length, 0, errors.join('; '));
  });

  for (const l of lines) console.log(l);
  console.log(`\n${lines.length - failures}/${lines.length} crew unit page checks passed`);
  w.close();
  process.exit(failures ? 1 : 0);
})();

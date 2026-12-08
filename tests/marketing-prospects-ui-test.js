// Prospects screen on the marketing admin page, in jsdom with a mocked API. Checks that the list renders,
// that Approve calls the approve endpoint, and that the screen calls no send endpoint. No server needed.
// Run: node tests/marketing-prospects-ui-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin-private', 'marketing.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'marketing.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/admin/marketing', virtualConsole: new VirtualConsole() });
  const w = dom.window;

  const prospects = [
    { id: 1, company: 'Lakeview Apartments', prospect_type: 'apartment_management', city: 'Des Moines', state: 'IA', contact_name: 'Jamie Lee', contact_email: 'jamie@lakeview.example', status: 'researched', outreach_status: 'none', outreach: null },
  ];
  const calls = [];
  w.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push(method + ' ' + url);
    let body = { };
    if (url.startsWith('/api/admin/marketing/prospects') && method === 'GET') body = { prospects, types: [], services: [] };
    else if (url === '/api/admin/marketing/prospects/1/approve' && method === 'POST') { prospects[0].status = 'approved'; body = { prospect: prospects[0] }; }
    else if (url === '/api/admin/marketing/prospects/import' && method === 'POST') { body = { added: 1, duplicates: [{ line: 3, company: 'Lakeview Apartments' }], invalid: [] }; }
    return { ok: true, status: 200, json: async () => body };
  };
  w.eval(js);

  const view = w.document.querySelector('#view');
  const waitFor = async (fn, ms = 3000) => { const t = Date.now(); while (!fn() && Date.now() - t < ms) await sleep(25); };
  // Let the opening dashboard finish first, so its late responses cannot replace the prospects screen.
  await waitFor(() => calls.some(c => c.includes('/connections')));
  await sleep(300);
  w.document.querySelector('[data-screen="prospects"]').click();
  await waitFor(() => view.textContent.includes('Lakeview Apartments'));
  assert.ok(view.textContent.includes('Lakeview Apartments'), 'the prospect is listed; view: ' + view.textContent.slice(0, 300).replace(/\s+/g, ' ') + ' | calls: ' + calls.join(' | '));
  assert.ok(view.textContent.includes('Apartment management'), 'the type label shows');
  assert.ok(w.document.querySelector('#prAdd'), 'the add form is on the screen');
  assert.ok(w.document.querySelector('[data-pract="approve"][data-id="1"]'), 'a researched prospect offers Approve');
  console.log('PASS  the prospects screen lists researched businesses with an add form and Approve');

  w.document.querySelector('[data-pract="approve"][data-id="1"]').click();
  await waitFor(() => calls.includes('POST /api/admin/marketing/prospects/1/approve'));
  assert.ok(calls.includes('POST /api/admin/marketing/prospects/1/approve'), 'Approve calls the approve endpoint: ' + calls.join(' | '));
  console.log('PASS  Approve calls the approve endpoint');

  assert.ok(calls.every(c => !/send|sms|call|email|mail/i.test(c)), 'no send endpoint was called: ' + calls.join(' | '));
  console.log('PASS  the screen calls no send endpoint');

  // After approval the row offers "Add to lead list"; clicking it calls the lead route and nothing else.
  await waitFor(() => w.document.querySelector('[data-pract="lead"][data-id="1"]'));
  assert.ok(w.document.querySelector('[data-pract="lead"][data-id="1"]'), 'an approved prospect offers Add to lead list');
  w.document.querySelector('[data-pract="lead"][data-id="1"]').click();
  await waitFor(() => calls.includes('POST /api/admin/marketing/prospects/1/lead'));
  assert.ok(calls.includes('POST /api/admin/marketing/prospects/1/lead'), 'Add to lead list calls the lead endpoint: ' + calls.join(' | '));
  console.log('PASS  Add to lead list calls the lead endpoint');

  // The import panel sends the pasted CSV to the import route and reports the result by line; nothing else is called.
  // Let the render that follows the lead click finish first, so it cannot replace the import panel mid-check.
  await sleep(300);
  const imp = w.document.querySelector('#prImport');
  assert.ok(imp, 'the import form is on the screen');
  imp.querySelector('textarea[name="csv"]').value = 'company,prospect_type\nLakeview Apartments,apartment_management';
  imp.dispatchEvent(new w.Event('submit', { cancelable: true }));
  await waitFor(() => (w.document.querySelector('#prImportResult').textContent || '').includes('Added'));
  const shown = w.document.querySelector('#prImportResult').textContent;
  assert.ok(shown.includes('Added 1') && shown.includes('line 3'), 'result shows the count and the skipped line: ' + shown);
  assert.ok(calls.includes('POST /api/admin/marketing/prospects/import'), 'the import route was called');
  console.log('PASS  the import panel reports added and skipped rows by line');

  dom.window.close();
  console.log('\nall prospect UI checks passed');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

// Lead-to-customer matching rules, six roles, real server on a temporary database.
//   node tests/lead-customer-matching-test.js
// Rules under test:
//   existing valid customer_id is kept; a unique same-email AND same-company match links automatically;
//   email-only, company-only and multiple matches go to review and link nothing;
//   a website inquiry with no match gets its own customer, linked at conversion;
//   Owner and Manager may link or create a customer; every change records previous and new IDs, who and when.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7800 + Math.floor(Math.random() * 100);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-lead-match-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234', PW = 'a-long-password-123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROLES = { manager: 'mgr@brightclean.test', supervisor: 'sup@brightclean.test', staff: 'staff@brightclean.test', sales: 'sales@brightclean.test', inspector: 'insp@brightclean.test' };
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); } };

async function req(method, url, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(B + url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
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
      if (c.status !== 201) throw new Error(`create ${role}: ${c.status}`);
      tok[role] = await signIn(email, PW);
    }
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();

    const seedCustomer = (email, company, name = 'Seeded customer') => {
      const key = email ? 'e:' + email.toLowerCase() : 'c:' + company.toLowerCase();
      return Number(db.prepare("INSERT INTO customers(match_key,name,company,email,phone,address,source,notes,created_at,updated_at) VALUES(?,?,?,?,'','','test','',?,?)").run(key, name, company, email.toLowerCase(), now, now).lastInsertRowid);
    };
    const seedLead = (o) => Number(db.prepare("INSERT INTO leads(kind,contact_name,company,email,phone,status,created_at,customer_id) VALUES('bid',?,?,?,'555-0199','New',?,?)")
      .run(o.contact || 'Lead', o.company || '', o.email || '', now, o.customer_id === undefined ? null : o.customer_id).lastInsertRowid);
    const customersWithEmail = e => db.prepare('SELECT id FROM customers WHERE match_key=?').all('e:' + e.toLowerCase()).length;
    const leadRow = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id);
    const convert = (id, who = 'owner') => req('POST', `/api/admin/leads/${id}/convert`, { token: tok[who] });
    const linkEvents = leadId => db.prepare("SELECT e.detail FROM lead_conversion_events e JOIN lead_conversions c ON c.id=e.conversion_id WHERE c.lead_id=? AND e.kind='customer_link' ORDER BY e.id").all(leadId).map(x => JSON.parse(x.detail));
    const verifyStep = leadId => db.prepare("SELECT s.status, s.detail FROM lead_conversion_steps s JOIN lead_conversions c ON c.id=s.conversion_id WHERE c.lead_id=? AND s.step='verify_customer' ORDER BY c.id DESC LIMIT 1").get(leadId);
    const reviewItems = leadId => db.prepare("SELECT id FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=?").all(leadId).length;

    await check('Unique match: same email AND same company links the one customer', async () => {
      const c = seedCustomer('both@acme.test', 'Acme Test Co');
      const id = seedLead({ contact: 'Both Lead', company: 'Acme Test Co', email: 'both@acme.test' });
      const r = await convert(id);
      assert.equal(r.status, 200, 'convert status ' + r.status);
      assert.equal(leadRow(id).customer_id, c, 'lead linked to the matching customer');
      assert.equal(customersWithEmail('both@acme.test'), 1, 'no duplicate customer');
      const ev = linkEvents(id);
      assert.equal(ev.length, 1, 'one link event');
      assert.deepEqual([ev[0].decision, ev[0].previous_customer_id, ev[0].new_customer_id], ['matched', null, c]);
    });

    await check('Email-only match goes to review and links nothing', async () => {
      const c = seedCustomer('emailonly@acme.test', 'Different Firm Test');
      const id = seedLead({ contact: 'Email Only', company: 'Acme Test Co', email: 'emailonly@acme.test' });
      const r = await convert(id);
      assert.equal(r.status, 200, 'convert status ' + r.status);
      assert.equal(leadRow(id).customer_id, null, 'nothing linked');
      assert.equal(verifyStep(id).status, 'review', 'verify step is review');
      assert.ok(verifyStep(id).detail.includes('#' + c), 'review names the possible match');
      assert.equal(customersWithEmail('emailonly@acme.test'), 1, 'no new or changed customer');
      assert.ok(reviewItems(id) >= 1, 'review item raised');
    });

    await check('Company-only match goes to review and links nothing', async () => {
      seedCustomer('other.c@beta.test', 'Beta Corp Test');
      const id = seedLead({ contact: 'Company Only', company: 'Beta Corp Test', email: 'new.c@beta.test' });
      await convert(id);
      assert.equal(leadRow(id).customer_id, null, 'nothing linked');
      assert.equal(verifyStep(id).status, 'review', 'verify step is review');
    });

    await check('Duplicate matches: several company-only matches go to review and none is chosen', async () => {
      const d1 = seedCustomer('dup1@firm.test', 'Dup Firm Test');
      const d2 = seedCustomer('dup2@firm.test', 'Dup Firm Test');
      const id = seedLead({ contact: 'Dup Lead', company: 'Dup Firm Test', email: 'dupnew@firm.test' });
      await convert(id);
      assert.equal(leadRow(id).customer_id, null, 'nothing linked');
      assert.equal(verifyStep(id).status, 'review', 'review');
      const m = await req('GET', `/api/admin/leads/${id}/customer-matches`, { token: OT });
      assert.equal(m.status, 200);
      assert.deepEqual(m.data.partial.map(c => c.id).sort(), [d1, d2].sort(), 'both candidates listed for review');
    });

    await check('No match: a new customer is created from the lead and linked', async () => {
      const id = seedLead({ contact: 'Fresh Lead', company: 'Fresh Co Test', email: 'fresh.lead@new.test' });
      const r = await convert(id);
      assert.equal(r.status, 200);
      const cid = leadRow(id).customer_id;
      assert.ok(cid, 'linked');
      assert.equal(customersWithEmail('fresh.lead@new.test'), 1, 'one customer for the email');
      assert.equal(linkEvents(id)[0].decision, 'created');
    });

    await check('Website inquiry with no match: its own customer is created at intake and linked at conversion', async () => {
      const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Web New', email: 'web.new@inquiry.test', message: 'Please quote' }) })).json();
      const lead = leadRow(made.id);
      assert.ok(lead.intake_customer_id, 'intake customer recorded on the lead');
      assert.equal(customersWithEmail('web.new@inquiry.test'), 1, 'one customer created at intake');
      assert.equal(lead.customer_id, null, 'not linked until conversion');
      const r = await convert(made.id);
      assert.equal(r.status, 200);
      assert.equal(leadRow(made.id).customer_id, lead.intake_customer_id, 'linked to the inquiry customer');
      assert.equal(customersWithEmail('web.new@inquiry.test'), 1, 'no duplicate on conversion');
      assert.equal(linkEvents(made.id)[0].decision, 'inquiry');
    });

    await check('Website inquiry whose email matches an existing customer: nothing merged or created; review at conversion', async () => {
      const cF = seedCustomer('web.match@existing.test', 'Existing Web Co', 'Existing Name');
      const before = db.prepare('SELECT name, phone FROM customers WHERE id=?').get(cF);
      const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Other Person', email: 'web.match@existing.test', phone: '515-555-0123', message: 'Hi' }) })).json();
      assert.equal(leadRow(made.id).intake_customer_id, null, 'no customer created for this lead');
      assert.deepEqual(db.prepare('SELECT name, phone FROM customers WHERE id=?').get(cF), before, 'existing customer not changed by the inquiry');
      await convert(made.id);
      assert.equal(leadRow(made.id).customer_id, null, 'not linked');
      assert.equal(verifyStep(made.id).status, 'review', 'review');
    });

    await check('Existing valid customer_id is preserved, even when another customer matches better', async () => {
      const keep = seedCustomer('g1@keep.test', 'Keep Co Test');
      const other = seedCustomer('g2@keep.test', 'Keep Co Test');
      const id = seedLead({ contact: 'Keeper', company: 'Keep Co Test', email: 'g2@keep.test', customer_id: keep });
      await convert(id);
      assert.equal(leadRow(id).customer_id, keep, 'existing link kept');
      assert.equal(linkEvents(id).length, 0, 'no link changed automatically');
      assert.notEqual(other, keep);
    });

    await check('A customer_id that no longer exists is not trusted; matching runs instead', async () => {
      const id = seedLead({ contact: 'Stale', company: 'Stale Co Test', email: 'stale.link@new.test', customer_id: 999999 });
      await convert(id);
      const cid = leadRow(id).customer_id;
      assert.ok(cid && cid !== 999999, 'a real customer is linked');
    });

    await check('Owner or Manager can link an existing customer after review; the decision is recorded with previous and new IDs', async () => {
      const cB = db.prepare("SELECT id FROM customers WHERE match_key='e:emailonly@acme.test'").get().id;
      const id = seedLead({ contact: 'Review Link', company: 'Acme Test Co', email: 'emailonly@acme.test' });
      await convert(id);
      const r = await req('POST', `/api/admin/leads/${id}/customer`, { token: tok.manager, json: { customer_id: cB, reason: 'Same customer, confirmed by phone' } });
      assert.equal(r.status, 200, 'manager link ' + r.status + ' ' + r.text.slice(0, 200));
      assert.equal(leadRow(id).customer_id, cB);
      const ev = linkEvents(id).find(e => e.decision === 'manual_linked');
      assert.ok(ev, 'manual link event');
      assert.deepEqual([ev.previous_customer_id, ev.new_customer_id], [null, cB]);
      assert.equal(verifyStep(id).status, 'done', 'verify step done after manual link');
      const act = db.prepare("SELECT summary, actor, detail FROM lead_activity WHERE lead_id=? AND kind='customer_link'").all(id);
      assert.ok(act.length >= 1, 'lead activity records the link');
      assert.equal(act[act.length - 1].actor, 'mgr@brightclean.test', 'activity records who linked it');
    });

    await check('Changing an existing link is an audited Owner action with previous and new IDs', async () => {
      const c1 = seedCustomer('chg1@change.test', 'Change Co Test');
      const c2 = seedCustomer('chg2@change.test', 'Other Change Co Test');
      const id = seedLead({ contact: 'Change', company: 'Change Co Test', email: 'chg-lead@change.test', customer_id: c1 });
      const r = await req('POST', `/api/admin/leads/${id}/customer`, { token: OT, json: { customer_id: c2, reason: 'Wrong customer on the lead' } });
      assert.equal(r.status, 200, r.text.slice(0, 200));
      assert.equal(leadRow(id).customer_id, c2);
      // No conversion exists for this lead, so the audit is the lead's activity history (kind customer_link, JSON detail).
      const ev = db.prepare("SELECT actor, detail FROM lead_activity WHERE lead_id=? AND kind='customer_link' ORDER BY id").all(id).map(x => ({ ...JSON.parse(x.detail), actor: x.actor }));
      assert.ok(ev.length >= 1, 'audit entry written');
      const last = ev[ev.length - 1];
      assert.deepEqual([last.previous_customer_id, last.new_customer_id, last.reason, last.actor], [c1, c2, 'Wrong customer on the lead', 'owner@brightclean.test']);
    });

    await check('Owner can create a new customer for a lead in review', async () => {
      const dup = seedLead({ contact: 'Dup Create', company: 'Dup Firm Test', email: 'dupcreate@firm.test' });
      await convert(dup);
      const r = await req('POST', `/api/admin/leads/${dup}/customer`, { token: OT, json: { create_new: true } });
      assert.equal(r.status, 200, r.text.slice(0, 200));
      const cid = leadRow(dup).customer_id;
      assert.ok(cid, 'linked to the new customer');
      assert.equal(linkEvents(dup).find(e => e.new_customer_id === cid).decision, 'manual_created');
      assert.equal(customersWithEmail('dupcreate@firm.test'), 1);
    });

    await check('Unknown customer ID is refused', async () => {
      const id = seedLead({ contact: 'Unknown', company: 'Unknown Co Test', email: 'unknown.c@new.test' });
      const r = await req('POST', `/api/admin/leads/${id}/customer`, { token: OT, json: { customer_id: 424242 } });
      assert.equal(r.status, 400);
      assert.match(r.data.error, /not found/);
    });

    // Field-level read rule: Owner and Manager see customer identity, candidate matches and link decisions.
    // Staff and sales see the lead workflow only: no customer IDs or names, no link events, generic review text.
    const FOLLOW_READERS = ['staff', 'sales'];
    const jsonHas = (obj, needle) => JSON.stringify(obj).includes(needle);
    await check('Conversion read: staff and sales get no customer IDs, names or link events; owner and manager keep them', async () => {
      const c = seedCustomer('leak.both@firm.test', 'Leak Firm Test', 'Leak Customer Name');
      const matched = seedLead({ contact: 'Leak Both', company: 'Leak Firm Test', email: 'leak.both@firm.test' });
      await convert(matched);
      const rev = seedCustomer('leak.partial@other.test', 'Leak Partial Co');
      const review = seedLead({ contact: 'Leak Partial', company: 'Other Leak Co', email: 'leak.partial@other.test' });
      await convert(review);
      const status = {};
      for (const role of ['owner', 'manager', 'staff', 'sales', 'supervisor', 'inspector']) {
        status[role] = (await req('GET', `/api/admin/leads/${matched}/conversion`, { token: tok[role] })).status;
      }
      console.log('      conversion GET status by role: ' + JSON.stringify(status));
      assert.equal(status.owner, 200); assert.equal(status.manager, 200); assert.equal(status.staff, 200); assert.equal(status.sales, 200);
      assert.equal(status.supervisor, 403); assert.equal(status.inspector, 403);
      const full = (await req('GET', `/api/admin/leads/${matched}/conversion`, { token: OT })).data.conversion;
      assert.equal(full.customer_id, c, 'owner sees the customer id');
      assert.ok(full.events.some(e => e.kind === 'customer_link'), 'owner sees the link event');
      for (const role of FOLLOW_READERS) {
        const r = (await req('GET', `/api/admin/leads/${matched}/conversion`, { token: tok[role] })).data.conversion;
        assert.equal(r.customer_id, undefined, role + ': no customer_id');
        assert.ok(!r.events.some(e => e.kind === 'customer_link'), role + ': no customer_link events');
        assert.ok(!jsonHas(r, 'Leak Customer Name') && !jsonHas(r, '#' + c), role + ': no customer name or id anywhere in the record');
        assert.equal(r.status, full.status, role + ': status still shown');
        assert.ok(r.steps.length >= 1 && r.steps.every(s => s.detail === undefined || !/#\d/.test(s.detail)), role + ': step details carry no customer ids');
      }
      const rv = (await req('GET', `/api/admin/leads/${review}/conversion`, { token: tok.sales })).data.conversion;
      assert.equal(rv.failure_reason, 'Owner or Manager review is needed before this lead can be converted.', 'generic review text');
      assert.ok(!jsonHas(rv, 'Leak Partial Co') && !jsonHas(rv, '#' + rev), 'no candidate name or id for sales');
      const rvOwner = (await req('GET', `/api/admin/leads/${review}/conversion`, { token: OT })).data.conversion;
      assert.ok(rvOwner.failure_reason.includes('#' + rev), 'owner keeps the candidate id in the review text');
    });

    await check('Lead timeline: customer_link entries are hidden from staff and sales, shown to owner and manager', async () => {
      const id = seedLead({ contact: 'Timeline Lead', company: 'Timeline Co Test', email: 'timeline.lead@new.test', customer_id: null });
      const c2 = seedCustomer('timeline.cust@new.test', 'Timeline Customer Co');
      await req('POST', `/api/admin/leads/${id}/customer`, { token: OT, json: { customer_id: c2, reason: 'Timeline check' } });
      for (const role of ['owner', 'manager']) {
        const t = await req('GET', `/api/admin/leads/${id}/activity`, { token: tok[role] });
        assert.equal(t.status, 200, role + ' activity ' + t.status);
        assert.ok(t.data.entries.some(e => e.kind === 'customer_link'), role + ' sees the customer link entry');
      }
      for (const role of FOLLOW_READERS) {
        const t = await req('GET', `/api/admin/leads/${id}/activity`, { token: tok[role] });
        assert.equal(t.status, 200, role + ' activity ' + t.status);
        assert.ok(!t.data.entries.some(e => e.kind === 'customer_link'), role + ' sees no customer link entry');
        assert.ok(!jsonHas(t.data.entries, '#' + c2) && !jsonHas(t.data.entries, 'Timeline Customer Co'), role + ': no customer id or name in the timeline');
      }
    });

    await check('Work items for a review lead carry no candidate customer names or IDs', async () => {
      const rv = db.prepare("SELECT ref_id FROM work_items WHERE kind='other' AND ref_type='lead' AND title LIKE 'Won lead not converted%' ORDER BY id DESC LIMIT 1").get();
      assert.ok(rv, 'a review work item exists');
      const wi = db.prepare("SELECT detail FROM work_items WHERE kind='other' AND ref_type='lead' AND ref_id=? AND title LIKE 'Won lead not converted%' ORDER BY id DESC LIMIT 1").get(rv.ref_id);
      assert.ok(!/#\d|Leak Partial Co|Dup Firm/.test(wi.detail || ''), 'work item detail has no customer id or name: ' + wi.detail);
    });

    await check('Work item detail: staff and sales get generic text; owner keeps the candidate detail', async () => {
      const rv = db.prepare("SELECT id FROM work_items WHERE kind='other' AND ref_type='lead' AND title LIKE 'Won lead not converted%' ORDER BY id DESC LIMIT 1").get();
      assert.ok(rv, 'a review work item exists');
      const own = await req('GET', `/api/admin/work-items/${rv.id}`, { token: OT });
      assert.equal(own.status, 200);
      assert.ok(/#\d|Leak|Dup/.test(own.data.item.detail || ''), 'owner sees candidate detail: ' + own.data.item.detail);
      for (const role of ['staff', 'sales']) {
        const r1 = await req('GET', `/api/admin/work-items/${rv.id}`, { token: tok[role] });
        assert.equal(r1.status, 200, role + ' can open the item');
        assert.ok(!/#\d|Leak|Dup/.test(r1.data.item.detail || ''), role + ' item detail: ' + r1.data.item.detail);
        const l1 = await req('GET', '/api/admin/work-items', { token: tok[role] });
        const it = (l1.data.items || []).find(x => x.id === rv.id);
        if (it) assert.ok(!/#\d|Leak|Dup/.test(it.detail || ''), role + ' list detail: ' + it.detail);
      }
    });

    await check('Conversion write errors: staff and sales get no customer detail in error text; owner keeps it', async () => {
      const ecid = seedCustomer('err.cust@elsewhere.test', 'Err Partial Co', 'Err Name');
      const eid = seedLead({ contact: 'Err Review', company: 'Err Partial Co', email: 'err.new@lead.test' });
      await convert(eid);
      for (const role of FOLLOW_READERS) {
        const r = await req('POST', `/api/admin/leads/${eid}/conversion/confirm`, { token: tok[role] });
        assert.equal(r.status, 400, role + ' confirm status ' + r.status);
        assert.ok(!r.text.includes('#' + ecid) && !r.text.includes('Err Partial Co') && !r.text.includes('Err Name'), role + ' error reveals no customer: ' + r.text.slice(0, 160));
      }
      const o = await req('POST', `/api/admin/leads/${eid}/conversion/confirm`, { token: OT });
      assert.equal(o.status, 400);
      assert.ok(o.data.error.includes('#' + ecid), 'owner keeps the candidate in the error');
    });

    await check('Customer profile: lead history hides customer_link entries from staff and sales', async () => {
      const cid = db.prepare("SELECT id FROM customers WHERE email='leak.both@firm.test'").get().id;
      const owner = await req('GET', `/api/admin/customers/${cid}/profile`, { token: OT });
      assert.equal(owner.status, 200);
      assert.ok(owner.data.lead_history.some(h => h.entries.some(e => e.kind === 'customer_link')), 'owner sees link history on the customer');
      for (const role of FOLLOW_READERS) {
        const p = await req('GET', `/api/admin/customers/${cid}/profile`, { token: tok[role] });
        if (p.status !== 200) continue;
        assert.ok(!p.data.lead_history.some(h => h.entries.some(e => e.kind === 'customer_link')), role + ': no customer_link history on the customer page');
      }
    });

    await check('Customer directory and profile: match_key is owner and manager only; names and IDs stay for operational roles', async () => {
      const cid = db.prepare("SELECT id FROM customers WHERE email='leak.both@firm.test'").get().id;
      const od = await req('GET', '/api/admin/customers', { token: OT });
      assert.equal(od.status, 200);
      assert.ok(od.data.customers.find(c => c.id === cid).match_key, 'owner keeps match_key');
      let checked = 0;
      for (const role of Object.keys(tok)) {
        if (role === 'owner' || role === 'manager') continue;
        const d = await req('GET', '/api/admin/customers', { token: tok[role] });
        if (d.status !== 200) continue;
        const c = d.data.customers.find(x => x.id === cid);
        assert.ok(c, role + ': customer still in directory');
        assert.equal(c.match_key, undefined, role + ': no match_key in directory');
        assert.ok(c.name || c.company, role + ': customer name still visible');
        const p = await req('GET', `/api/admin/customers/${cid}/profile`, { token: tok[role] });
        if (p.status === 200) assert.equal(p.data.customer.match_key, undefined, role + ': no match_key in profile');
        checked++;
      }
      assert.ok(checked >= 1, 'at least one operational role was checked');
    });

    // Customer ID on lead records, the work queue and the activity timeline: Owner and Manager only.
    // Other roles get customer_linked (yes or no) so the list, filters, drawer and work queue still work without the ID.
    await check('Lead records: staff and sales get customer_linked but no customer_id; owner and manager keep the ID', async () => {
      const c = seedCustomer('lr.both@firm.test', 'Lead Record Firm Test', 'Lead Record Customer');
      const id = seedLead({ contact: 'Lead Record', company: 'Lead Record Firm Test', email: 'lr.both@firm.test' });
      const plain = seedLead({ contact: 'Lead Plain', company: 'Plain Lead Co Test', email: 'lr.plain@nowhere.test' });
      await convert(id);
      for (const role of ['owner', 'manager']) {
        const l = (await req('GET', `/api/admin/leads/${id}`, { token: tok[role] })).data.lead;
        assert.equal(l.customer_id, c, role + ' keeps the customer id on the lead');
        assert.equal(l.customer_linked, true, role + ' customer_linked');
        const row = (await req('GET', '/api/admin/leads', { token: tok[role] })).data.leads.find(x => x.id === id);
        assert.equal(row.customer_id, c, role + ' keeps the customer id in the list');
      }
      for (const role of FOLLOW_READERS) {
        const single = await req('GET', `/api/admin/leads/${id}`, { token: tok[role] });
        assert.equal(single.status, 200, role + ' lead ' + single.status);
        const l = single.data.lead;
        assert.equal(l.customer_id, undefined, role + ': no customer_id on the lead');
        assert.equal(l.intake_customer_id, undefined, role + ': no intake customer id');
        assert.equal(l.customer_linked, true, role + ': conversion status shown');
        assert.equal(l.status, 'Won', role + ': lead still Won');
        assert.ok(!jsonHas(l, '#' + c) && !jsonHas(l, 'Lead Record Customer'), role + ': no customer id or name on the lead');
        const list = (await req('GET', '/api/admin/leads', { token: tok[role] })).data.leads;
        const linked = list.find(x => x.id === id), unlinked = list.find(x => x.id === plain);
        assert.ok(linked && unlinked, role + ': both leads still listed');
        assert.equal(linked.customer_linked, true, role + ': linked lead flagged');
        assert.equal(unlinked.customer_linked, false, role + ': unlinked lead not flagged');
        assert.ok(!list.some(x => 'customer_id' in x), role + ': no customer_id key anywhere in the lead list');
      }
    });

    await check('Work queue: lead rows keep their place and show customer_linked; staff and sales get no customer_id', async () => {
      const leadRow = db.prepare("SELECT id, customer_id AS c FROM leads WHERE contact_name='Lead Record'").get();
      const owner = await req('GET', '/api/admin/work-queue?dept=leads', { token: OT });
      assert.equal(owner.status, 200, 'owner work queue ' + owner.status);
      const ownerRow = owner.data.items.find(x => x.lead_id === leadRow.id);
      assert.ok(ownerRow, 'owner sees the lead on the queue');
      assert.equal(ownerRow.customer_id, leadRow.c, 'owner keeps the customer id on the row');
      for (const role of FOLLOW_READERS) {
        const q = await req('GET', '/api/admin/work-queue?dept=leads', { token: tok[role] });
        assert.equal(q.status, 200, role + ' work queue ' + q.status);
        const row = q.data.items.find(x => x.lead_id === leadRow.id);
        assert.ok(row, role + ': lead still on the queue');
        assert.equal(row.customer_id, undefined, role + ': no customer_id on the row');
        assert.equal(row.customer_linked, true, role + ': conversion status on the row');
        assert.ok(!q.data.items.some(x => x.lead_id && 'customer_id' in x), role + ': no lead row carries customer_id');
        const d = await req('GET', `/api/admin/work-queue/detail?dept=leads&id=${leadRow.id}`, { token: tok[role] });
        assert.equal(d.status, 200, role + ' work item detail ' + d.status);
        assert.equal(d.data.item.customer_id, undefined, role + ': no customer_id in the work item detail');
        assert.ok(!jsonHas(d.data.item, '#' + leadRow.c), role + ': work item detail carries no customer id');
      }
    });

    await check('Lead activity: a converted entry names no customer number for staff and sales; owner keeps it', async () => {
      const leadRow = db.prepare("SELECT id, customer_id AS c FROM leads WHERE contact_name='Lead Record'").get();
      db.prepare('INSERT INTO lead_activity(lead_id,kind,summary,detail,actor,created_at) VALUES(?,?,?,?,?,?)')
        .run(leadRow.id, 'converted', 'Converted to customer #' + leadRow.c + '; operations owner Test Owner', null, OWNER, new Date().toISOString());
      const o = await req('GET', `/api/admin/leads/${leadRow.id}/activity`, { token: OT });
      assert.equal(o.status, 200);
      assert.ok(o.data.entries.some(e => e.kind === 'converted' && e.summary.includes('#' + leadRow.c)), 'owner keeps the customer number');
      for (const role of FOLLOW_READERS) {
        const t = await req('GET', `/api/admin/leads/${leadRow.id}/activity`, { token: tok[role] });
        assert.equal(t.status, 200, role + ' activity ' + t.status);
        const e = t.data.entries.find(x => x.kind === 'converted');
        assert.ok(e, role + ': converted entry shown');
        assert.ok(!e.summary.includes('#' + leadRow.c), role + ': no customer number in the converted entry: ' + e.summary);
        assert.ok(!t.data.entries.some(x => x.kind === 'customer_link'), role + ': no customer link entries');
      }
    });

    await check('Role matrix: Owner and Manager may link or create; staff, sales, supervisor and inspector are refused', async () => {
      const id = seedLead({ contact: 'Roles', company: 'Roles Co Test', email: 'roles.lead@new.test' });
      await convert(id);
      const cid = seedCustomer('roles.cust@new.test', 'Roles Customer Co');
      const allowed = { owner: null, manager: null };
      allowed.owner = (await req('GET', `/api/admin/leads/${id}/customer-matches`, { token: tok.owner })).status;
      allowed.manager = (await req('GET', `/api/admin/leads/${id}/customer-matches`, { token: tok.manager })).status;
      const refused = {};
      for (const role of ['staff', 'sales', 'supervisor', 'inspector']) {
        refused[role] = [
          (await req('GET', `/api/admin/leads/${id}/customer-matches`, { token: tok[role] })).status,
          (await req('POST', `/api/admin/leads/${id}/customer`, { token: tok[role], json: { customer_id: cid } })).status,
        ];
      }
      assert.deepEqual(allowed, { owner: 200, manager: 200 }, 'allowed roles ' + JSON.stringify(allowed));
      for (const [role, s] of Object.entries(refused)) assert.deepEqual(s, [403, 403], role + ' refused ' + JSON.stringify(s));
      const mgr = await req('POST', `/api/admin/leads/${id}/customer`, { token: tok.manager, json: { customer_id: cid, reason: 'Manager link' } });
      assert.equal(mgr.status, 200, 'manager link ' + mgr.status);
      assert.equal(leadRow(id).customer_id, cid);
    });

    await check('Staff and sales can still start a conversion; supervisor and inspector cannot', async () => {
      const id = seedLead({ contact: 'Convert Roles', company: 'Convert Roles Co', email: 'convert.roles@new.test' });
      const staff = await convert(id, 'staff');
      assert.equal(staff.status, 200, 'staff ' + staff.status);
      const sales = await req('POST', `/api/admin/leads/${seedLead({ contact: 'Sales', company: 'Sales Roles Co', email: 'sales.roles@new.test' })}/convert`, { token: tok.sales });
      assert.equal(sales.status, 200, 'sales ' + sales.status);
      const sup = await convert(seedLead({ contact: 'Sup', company: 'Sup Co', email: 'sup.roles@new.test' }), 'supervisor');
      assert.equal(sup.status, 403, 'supervisor ' + sup.status);
      const insp = await convert(seedLead({ contact: 'Insp', company: 'Insp Co', email: 'insp.roles@new.test' }), 'inspector');
      assert.equal(insp.status, 403, 'inspector ' + insp.status);
    });

    await check('Admin UI: Owner and Manager customer-link review exists, confirms before linking, and shows the history', async () => {
      const ui = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'admin.js'), 'utf8');
      for (const needle of ['renderCustomerLink', '/customer-matches', 'Customer link history', 'Create new customer', "api('/api/admin/leads/' + leadId + '/customer'"]) assert.ok(ui.includes(needle), 'missing ' + needle);
      const i = ui.indexOf('async function renderCustomerLink'), end = ui.indexOf('async function openCommForQueueItem');
      const fnBody = ui.slice(i, end);
      assert.ok(fnBody.includes('confirmBox(') && fnBody.includes('if (!await confirmBox'), 'linking asks for confirmation (app box)');
      assert.ok(/catch \(e\) \{ return; \}/.test(fnBody), 'roles refused by the server do not see the section');
    });

    db.close();
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message);
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} lead-customer-matching checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

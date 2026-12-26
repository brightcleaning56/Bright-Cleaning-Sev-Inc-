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
      assert.ok(fnBody.includes('confirm(') && fnBody.includes('if (!confirm'), 'linking asks for confirmation');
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

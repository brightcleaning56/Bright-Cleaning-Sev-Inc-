// Customer-creation policy (owner decision 2026-12-27), real server on a temporary database.
//   node tests/customer-creation-policy-test.js
// Rules under test:
//   a manually entered lead creates NO customer at intake;
//   a website inquiry still creates its own intake customer at intake;
//   conversion: exact email+company links; email-only, company-only and multiple matches go to review and link nothing;
//   no match: a customer is created at conversion;
//   an explicit create-new never refuses when the contact already has a record: that record is reused and recorded.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 7900 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-cust-policy-'));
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
      return Number(db.prepare("INSERT INTO customers(match_key,name,company,email,phone,address,source,notes,created_at,updated_at) VALUES(?,?,?,?,'','','test','',?,?)").run(key, name, company, (email || '').toLowerCase(), now, now).lastInsertRowid);
    };
    const customersWithKey = key => db.prepare('SELECT id FROM customers WHERE match_key=?').all(key).length;
    const customerCount = () => db.prepare('SELECT COUNT(*) n FROM customers').get().n;
    const leadRow = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id);
    const convert = (id, who = 'owner') => req('POST', `/api/admin/leads/${id}/convert`, { token: tok[who] });
    const linkEvents = leadId => db.prepare("SELECT e.detail FROM lead_conversion_events e JOIN lead_conversions c ON c.id=e.conversion_id WHERE c.lead_id=? AND e.kind='customer_link' ORDER BY e.id").all(leadId).map(x => JSON.parse(x.detail));
    const manualLead = (who, body) => req('POST', '/api/admin/leads', { token: tok[who], json: body });

    await check('Manual lead with email and company: no customer is created at intake', async () => {
      const before = customerCount();
      const r = await manualLead('owner', { contact_name: 'Walk In', company: 'Intake Free Co', email: 'walkin.intake@manual.test', phone: '515-555-0100' });
      assert.equal(r.status, 201, 'create status ' + r.status);
      assert.equal(customersWithKey('e:walkin.intake@manual.test'), 0, 'no customer for the email');
      assert.equal(customersWithKey('c:intake free co'), 0, 'no customer for the company');
      assert.equal(customerCount(), before, 'customer count unchanged by manual intake');
      assert.equal(leadRow(r.data.id).intake_customer_id, null, 'no intake customer recorded');
      assert.equal(leadRow(r.data.id).customer_id, null, 'not linked');
    });

    await check('Manual lead with no match: a customer is created only at conversion (decision created)', async () => {
      const r = await manualLead('sales', { contact_name: 'Later Convert', company: 'Later Convert Co', email: 'later.convert@manual.test' });
      assert.equal(r.status, 201);
      assert.equal(customersWithKey('e:later.convert@manual.test'), 0, 'still none before conversion');
      const c = await convert(r.data.id);
      assert.equal(c.status, 200, 'convert status ' + c.status);
      assert.equal(customersWithKey('e:later.convert@manual.test'), 1, 'one customer after conversion');
      assert.equal(leadRow(r.data.id).customer_id !== null, true, 'linked after conversion');
      assert.equal(linkEvents(r.data.id)[0].decision, 'created');
    });

    await check('Manual lead with a same-email-and-company customer: linked automatically at conversion', async () => {
      const c1 = seedCustomer('both.policy@acme.test', 'Policy Both Co');
      const r = await manualLead('owner', { contact_name: 'Both Policy', company: 'Policy Both Co', email: 'both.policy@acme.test' });
      await convert(r.data.id);
      assert.equal(leadRow(r.data.id).customer_id, c1, 'linked to the unique match');
      assert.equal(linkEvents(r.data.id)[0].decision, 'matched');
    });

    await check('Email-only match: Owner/Manager review, nothing linked, no duplicate created', async () => {
      const cE = seedCustomer('email.only@policy.test', 'Different Company Ltd');
      const r = await manualLead('owner', { contact_name: 'Email Only', company: 'Totally Other Co', email: 'email.only@policy.test' });
      const c = await convert(r.data.id);
      assert.equal(c.status, 200);
      assert.equal(leadRow(r.data.id).customer_id, null, 'nothing linked');
      assert.equal(customersWithKey('e:email.only@policy.test'), 1, 'no duplicate customer for the email');
      assert.ok(cE > 0);
    });

    await check('Company-only match: Owner/Manager review, nothing linked', async () => {
      seedCustomer('someone.else@policy.test', 'Shared Company Policy');
      const r = await manualLead('owner', { contact_name: 'Company Only', company: 'Shared Company Policy', email: 'fresh.company.only@policy.test' });
      await convert(r.data.id);
      assert.equal(leadRow(r.data.id).customer_id, null, 'nothing linked');
    });

    await check('Multiple matches: Owner/Manager review, nothing linked', async () => {
      // Two customers share the company but neither has this email: several company matches, so review and nothing linked.
      seedCustomer('multi.a@policy.test', 'Multi Policy Co');
      seedCustomer('multi.b@policy.test', 'Multi Policy Co');
      const r = await manualLead('owner', { contact_name: 'Multi', company: 'Multi Policy Co', email: 'multi.new@policy.test' });
      await convert(r.data.id);
      assert.equal(leadRow(r.data.id).customer_id, null, 'nothing linked');
      assert.equal(customersWithKey('e:multi.new@policy.test'), 0, 'no customer created while review is open');
    });

    await check('Explicit create-new with an existing contact record is refused: no silent link, no duplicate', async () => {
      // C3: create-new never selects a record that holds the contact's email or company. The owner must choose it explicitly.
      seedCustomer('reuse.policy@contact.test', 'Reuse Existing Co');
      const r = await manualLead('owner', { contact_name: 'Reuse Lead', company: 'Reuse Lead Co', email: 'reuse.policy@contact.test' });
      await convert(r.data.id);
      const made = await req('POST', `/api/admin/leads/${r.data.id}/customer`, { token: tok.owner, json: { create_new: true, reason: 'Confirmed by phone' } });
      assert.equal(made.status, 400, 'create-new status ' + made.status + ' ' + made.text.slice(0, 200));
      assert.ok(/already holds/i.test(made.text), 'refusal text: ' + made.text.slice(0, 200));
      assert.equal(leadRow(r.data.id).customer_id, null, 'lead linked to the existing record without an explicit choice');
      assert.equal(customersWithKey('e:reuse.policy@contact.test'), 1, 'duplicate created');
    });

    await check('Explicit create-new with no existing record creates a customer (manual_created)', async () => {
      // Not converted first: the explicit create-new is the only path that creates the customer here.
      const r = await manualLead('owner', { contact_name: 'Fresh Create', company: 'Fresh Create Co', email: 'fresh.create.policy@new.test' });
      const made = await req('POST', `/api/admin/leads/${r.data.id}/customer`, { token: tok.owner, json: { create_new: true, reason: 'New client' } });
      assert.equal(made.status, 200);
      assert.equal(customersWithKey('e:fresh.create.policy@new.test'), 1, 'one customer');
      assert.equal(leadRow(r.data.id).customer_id, db.prepare('SELECT id FROM customers WHERE match_key=?').get('e:fresh.create.policy@new.test').id, 'lead linked to the new customer');
      const act = db.prepare("SELECT detail FROM lead_activity WHERE lead_id=? AND kind='customer_link' ORDER BY id DESC LIMIT 1").get(r.data.id);
      assert.ok(act && JSON.parse(act.detail).decision === 'manual_created', 'decision recorded on the lead timeline');
    });

    await check('Website inquiry still creates its own intake customer at intake', async () => {
      const made = await (await fetch(B + '/api/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Web Policy', email: 'web.policy@inquiry.test', message: 'Please quote' }) })).json();
      assert.ok(leadRow(made.id).intake_customer_id, 'intake customer recorded');
      assert.equal(customersWithKey('e:web.policy@inquiry.test'), 1, 'one intake customer');
    });

    await check('Roles: staff and sales may not create-new or link a customer on a lead', async () => {
      const r = await manualLead('owner', { contact_name: 'Roles Lead', company: 'Roles Lead Co', email: 'roles.policy@new.test' });
      for (const who of ['staff', 'sales']) {
        const x = await req('POST', `/api/admin/leads/${r.data.id}/customer`, { token: tok[who], json: { create_new: true, reason: 'x' } });
        assert.ok(x.status === 403 || x.status === 401, who + ' status ' + x.status);
      }
      assert.equal(leadRow(r.data.id).customer_id, null);
    });
  } catch (e) {
    exitCode = 1;
    console.log('FAIL  setup: ' + e.message);
  } finally {
    child.kill();
    await sleep(300);
    const failed = results.filter(r => r === 'FAIL').length;
    console.log(`\n${results.length - failed}/${results.length} customer-creation policy checks passed`);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
    process.exit(exitCode || failed ? 1 : 0);
  }
})();

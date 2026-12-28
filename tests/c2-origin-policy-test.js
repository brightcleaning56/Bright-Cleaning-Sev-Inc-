// C2 acceptance tests (origin intake and conversion policy), with the C3 dependency (no key-holder link on create-new).
// Isolated temp database; synthetic accounts; no production data. Exit code 1 on any FAIL.
//   node tests/c2-origin-policy-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 8200 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-c2-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test';
const OWNER_PASS = crypto.randomBytes(12).toString('hex') + 'Aa1!';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (id, name, fn) => fn().then(() => { results.push([id, 'PASS']); console.log(`PASS  ${id} ${name}`); },
  e => { results.push([id, 'FAIL']); console.log(`FAIL  ${id} ${name} -> ${e.message}`); });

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
  const Database = require('better-sqlite3');
  const baseEnv = {
    ...process.env, NODE_ENV: 'staging', JWT_SECRET: crypto.randomBytes(40).toString('hex'), ADMIN_EMAIL: OWNER,
    ADMIN_PASSWORD_HASH: await bcrypt.hash(OWNER_PASS, 10), RATE_LIMIT_PUBLIC: '5000', INTAKE_RATE_LIMIT: '5000',
    DISABLE_SCHEDULER: '1', PUBLIC_BASE_URL: 'https://brightclean.net', PUBLIC_UPLOADS: '1', PORT: String(PORT), DATA_DIR: dataDir,
    UPLOAD_DIR: path.join(work, 'uploads'), SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', FROM_EMAIL: 'info@brightclean.net', NOTIFY_EMAIL: 'info@brightclean.net',
  };
  delete baseEnv.TWILIO_AUTH_TOKEN; delete baseEnv.ANTHROPIC_API_KEY; delete baseEnv.ANTHROPIC_API_URL;
  const start = async () => {
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
    let up = false;
    for (let i = 0; i < 80 && !up; i++) { try { if ((await fetch(B + '/health')).ok) up = true; } catch {} if (!up) await sleep(200); }
    if (!up) { child.kill(); throw new Error('server did not start: ' + log.slice(0, 400)); }
    return child;
  };
  const stop = child => new Promise(r => { if (!child) return r(); child.once('exit', r); child.kill(); });

  let child = null, db = null, tok = null;
  try {
    child = await start();
    const signIn = require('./mfa-helper')((p, b, t) => req('POST', p, { json: b, token: t || undefined }));
    tok = await signIn(OWNER, OWNER_PASS);
    db = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const seedCustomer = (email, company, phone = '', name = 'Seeded') => Number(db.prepare(
      "INSERT INTO customers(match_key,name,company,email,phone,address,source,notes,created_at,updated_at) VALUES(?,?,?,?,?,'','test','',?,?)")
      .run(email ? 'e:' + email.toLowerCase() : 'p:' + phone, name, company, email.toLowerCase(), phone, now, now).lastInsertRowid);
    const customerCount = (email) => db.prepare('SELECT id FROM customers WHERE match_key=?').all('e:' + email).length;
    const totalCustomers = () => db.prepare('SELECT COUNT(*) n FROM customers').get().n;
    const leadRow = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id);
    const decisionOf = id => { const r = db.prepare("SELECT detail FROM lead_activity WHERE lead_id=? AND kind='customer_link' ORDER BY id DESC LIMIT 1").get(id); return r ? JSON.parse(r.detail).decision : null; };
    const intake = async (origin, f) => {
      const r = await req('POST', '/api/admin/leads', { token: tok, json: { origin, contact_name: f.name || origin + ' lead', company: f.company || '', email: f.email || '', phone: f.phone || '' } });
      assert.equal(r.status, 201, origin + ' intake status ' + r.status + ' ' + r.text.slice(0, 160));
      return r.data.id;
    };
    const convert = async id => { const r = await req('POST', `/api/admin/leads/${id}/won`, { token: tok, json: {} }); assert.ok(r.status < 300, 'won status ' + r.status + ' ' + r.text.slice(0, 160)); };

    // ---- website and portal: intake customer kept and reused at conversion ----
    let webId, webIntake;
    await check('C2-W1', 'website: intake creates one customer (email only, no match), origin kept', async () => {
      webId = await intake('website', { email: 'w1.c2@intake.test' });
      const l = leadRow(webId);
      assert.equal(l.origin, 'website', 'origin not preserved');
      assert.ok(l.intake_customer_id, 'no intake customer');
      webIntake = l.intake_customer_id;
      assert.equal(customerCount('w1.c2@intake.test'), 1, 'expected one intake customer');
    });
    await check('C2-W2', 'website: conversion reuses the same intake customer, no duplicate', async () => {
      await convert(webId);
      const l = leadRow(webId);
      assert.equal(l.customer_id, webIntake, 'conversion did not link the intake customer');
      assert.equal(customerCount('w1.c2@intake.test'), 1, 'duplicate created at conversion');
      assert.equal(decisionOf(webId), 'inquiry', 'decision is not inquiry');
    });
    await check('C2-W3', 'website: intake customer ID is stable after restart', async () => {
      await stop(child); child = await start();
      assert.equal(leadRow(webId).customer_id, webIntake, 'link changed on restart');
      assert.equal(customerCount('w1.c2@intake.test'), 1, 'restart created a duplicate');
    });
    await check('C2-P1', 'portal: intake customer kept (email and company), reused at conversion', async () => {
      const id = await intake('portal', { email: 'p1.c2@intake.test', company: 'Portal One Co', name: 'Portal One' });
      const iid = leadRow(id).intake_customer_id;
      assert.ok(iid, 'portal intake customer missing');
      assert.equal(leadRow(id).origin, 'portal', 'origin not preserved');
      await convert(id);
      assert.equal(leadRow(id).customer_id, iid, 'portal conversion did not reuse intake customer');
      assert.equal(customerCount('p1.c2@intake.test'), 1, 'portal duplicate');
    });

    // ---- api and import: no intake customer; conversion reuses only a verified match ----
    await check('C2-I1', 'api: no customer at intake; conversion creates one when there is no match', async () => {
      const id = await intake('api', { email: 'i1.c2@intake.test', company: 'Api One Co', name: 'Api One' });
      assert.equal(customerCount('i1.c2@intake.test'), 0, 'api created a customer at intake');
      assert.equal(leadRow(id).origin, 'api', 'origin not preserved');
      assert.equal(leadRow(id).intake_customer_id, null, 'api set an intake customer');
      await convert(id);
      assert.equal(customerCount('i1.c2@intake.test'), 1, 'conversion did not create one customer');
      assert.equal(decisionOf(id), 'created', 'decision is not created');
    });
    await check('C2-I2', 'import: exact unique email+company match is reused at conversion, no duplicate', async () => {
      const existing = seedCustomer('i2.c2@intake.test', 'Import Two Co', '', 'Existing Two');
      const id = await intake('import', { email: 'i2.c2@intake.test', company: 'Import Two Co', name: 'Import Two' });
      assert.equal(customerCount('i2.c2@intake.test'), 1, 'import created at intake');
      assert.equal(leadRow(id).origin, 'import', 'origin not preserved');
      await convert(id);
      assert.equal(leadRow(id).customer_id, existing, 'exact match not linked');
      assert.equal(decisionOf(id), 'matched', 'decision is not matched');
      assert.equal(customerCount('i2.c2@intake.test'), 1, 'duplicate created');
    });
    await check('C2-I3', 'api: email-only match goes to review, nothing linked, nothing created', async () => {
      const existing = seedCustomer('i3.c2@intake.test', 'Established Three Co', '', 'Established Three');
      const before = totalCustomers();
      const id = await intake('api', { email: 'i3.c2@intake.test', company: 'Different Three Co', name: 'Api Three' });
      await convert(id);
      assert.equal(leadRow(id).customer_id, null, 'email-only match linked: #' + existing);
      assert.equal(totalCustomers(), before, 'customer created despite review');
    });
    await check('C2-I4', 'import: phone-only match cannot authorize reuse', async () => {
      seedCustomer('', 'Phone Four Co', '555-0144', 'Phone Four');
      const before = totalCustomers();
      const id = await intake('import', { phone: '555-0144', name: 'Import Four' });
      await convert(id);
      assert.equal(leadRow(id).customer_id, null, 'phone-only match linked');
      assert.equal(totalCustomers(), before, 'customer created despite phone-only match');
    });
    await check('C2-I5', 'api: ambiguous match (email matches one record, company matches another) goes to review, no silent merge', async () => {
      // The schema allows one customer per email key, so the ambiguity is split: email on one record, company on another.
      seedCustomer('i5.c2@intake.test', 'Email Five Co', '', 'Five A');
      seedCustomer('i5.other@intake.test', 'Ambiguous Five Co', '', 'Five B');
      const before = totalCustomers();
      const id = await intake('api', { email: 'i5.c2@intake.test', company: 'Ambiguous Five Co', name: 'Api Five' });
      await convert(id);
      assert.equal(leadRow(id).customer_id, null, 'ambiguous match linked');
      assert.equal(totalCustomers(), before, 'customer merged or created');
    });

    // ---- C3 dependency: create-new never selects a key holder ----
    await check('C2-C3', 'create-new refuses an existing contact holder; no link, no duplicate', async () => {
      seedCustomer('c3.c2@intake.test', 'Holder Co', '', 'Holder');
      const id = await intake('api', { email: 'c3.c2@intake.test', name: 'Api Holder' });
      const before = totalCustomers();
      const r = await req('POST', `/api/admin/leads/${id}/customer`, { token: tok, json: { create_new: true } });
      assert.equal(r.status, 400, 'create-new status ' + r.status);
      assert.ok(/already holds/i.test(r.text), 'refusal text: ' + r.text.slice(0, 160));
      assert.equal(leadRow(id).customer_id, null, 'lead linked to holder');
      assert.equal(totalCustomers(), before, 'duplicate created');
    });

    // ---- origin preserved on every intake record ----
    await check('C2-O1', 'origin preserved on all intake records', async () => {
      const got = db.prepare("SELECT origin FROM leads WHERE origin IN ('website','portal','api','import') ORDER BY id").all().map(r => r.origin);
      assert.deepEqual([...new Set(got)].sort(), ['api', 'import', 'portal', 'website']);
    });
  } catch (e) {
    console.log('FAIL  setup -> ' + e.message); results.push(['setup', 'FAIL']);
  } finally {
    if (db) db.close();
    await stop(child);
  }
  const failed = results.filter(r => r[1] === 'FAIL').length;
  console.log(`\nC2 origin policy: ${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

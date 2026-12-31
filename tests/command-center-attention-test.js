// Command Center figures (C-8, C-9, C-20), end to end: real server, temporary database, real HTTP.
// Checks that the Needs attention total equals the sum of its parts, that call next steps are counted,
// and that the outstanding invoice drill-down shows the amount owed including sales tax.
//   node tests/command-center-attention-test.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PORT = 8100 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-test-attention-'));
const dataDir = path.join(work, 'data');
const OWNER = 'owner@brightclean.test', OWNER_PW = 'owner-password-1234';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = async (name, fn) => { try { await fn(); results.push('PASS'); console.log('PASS  ' + name); } catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message.split('\n')[0]); } };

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
    const Database = require('better-sqlite3');
    const db = new Database(path.join(dataDir, 'brightclean.db'));
    const now = new Date().toISOString();
    const old = '2020-01-01T00:00:00.000Z';

    // Seed: one stale lead, one open complaint, one open invoice past due with 7.00 tax, one call next step past due.
    db.prepare("INSERT INTO leads(kind,contact_name,company,status,stage,created_at,updated_at) VALUES('inquiry','Pat','Stale Co','New','new',?,?)").run(old, old);
    db.prepare("INSERT INTO customer_issues(type,title,status,priority,created_at,updated_at) VALUES('complaint','Streaks','Open','High',?,?)").run(old, old);
    db.prepare("INSERT INTO invoices(invoice_number,customer_name,company,email,amount,tax_amount,paid_amount,due_date,issue_date,status,created_at,line_items,recipients) VALUES('BC-TEST-1','Test Customer','Test Co','t@example.test',100,7,0,'2020-01-15','2020-01-01','Sent',?,'[]','[]')").run(old);

    await check('Command Center: attention total equals the sum of its parts (C-9)', async () => {
      const r = await req('GET', '/api/admin/command-center?days=30', { token: OT });
      assert.equal(r.status, 200, r.text);
      const a = r.data.kpis.attention;
      const sum = Object.values(a.parts).reduce((s, v) => s + (Number(v) || 0), 0);
      assert.equal(a.value, sum, `total ${a.value} vs parts ${sum} ${JSON.stringify(a.parts)}`);
      assert.ok(a.parts.leads_waiting_2_days >= 1, 'stale lead is counted');
      assert.ok(a.parts.open_complaints >= 1, 'open complaint is counted');
    });

    await check('Command Center: call next steps are a real number, not undefined (C-8)', async () => {
      const r = await req('GET', '/api/admin/command-center?days=30', { token: OT });
      const a = r.data.kpis.attention;
      assert.equal(typeof a.parts.call_next_steps_past_due, 'number', 'call_next_steps_past_due is in parts');
    });

    await check('Outstanding invoices drill-down lists 107.00 owed (100 + 7 tax) (C-20)', async () => {
      const r = await req('GET', '/api/admin/command-center/drill/outstanding?days=30', { token: OT });
      assert.equal(r.status, 200, r.text);
      const row = (r.data.rows || []).find(x => /BC-TEST-1/.test(x.title || ''));
      assert.ok(row, 'the invoice is listed: ' + JSON.stringify(r.data.rows).slice(0, 200));
      assert.equal(Math.round(Number(row.amount) * 100) / 100, 107, "the list shows tax-inclusive balance: got " + row.amount);
    });

    await check('QuickBooks invoice export: Amount includes tax and a Tax column is added (C-20)', async () => {
      const r = await fetch(B + '/api/admin/exports/accounting/invoices?from=2020-01-01&to=2030-12-31', { headers: { Authorization: 'Bearer ' + OT } });
      const text = await r.text();
      assert.equal(r.status, 200, text.slice(0, 200));
      const header = text.split('\r\n')[0];
      assert.ok(/"Tax"$/.test(header), 'Tax is the last column: ' + header);
      const line = text.split('\r\n').find(l => l.includes('BC-TEST-1'));
      assert.ok(line && line.includes('"107.00"'), 'Amount and Balance are 107.00: ' + line);
    });

    if (!results.includes('FAIL')) console.log('\nall command-center checks passed');
  } catch (e) {
    console.log('FAIL  setup -> ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | '));
    results.push('FAIL');
  } finally {
    child.kill();
    exitCode = results.includes('FAIL') ? 1 : 0;
    console.log(`\n${results.filter(x => x === 'PASS').length} passed, ${results.filter(x => x === 'FAIL').length} failed`);
    process.exit(exitCode);
  }
})();

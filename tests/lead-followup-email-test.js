// Checks that an email sent to a lead (intro, reply, or information request) moves a New lead to In Review,
// logs the email in its history, and sets a follow-up date so the lead comes back on its own.
// No server needed. Run: node tests/lead-followup-email-test.js
const assert = require('assert');
const Database = require('better-sqlite3');
const lc = require('../leadclass');
const leadlog = require('../leadlog');

assert.strictEqual(leadlog.addBusinessDays('2026-12-04', 3), '2026-12-09', 'Friday + 3 business days skips the weekend');
assert.strictEqual(leadlog.addBusinessDays('2026-12-07', 3), '2026-12-10', 'Monday + 3 business days');
console.log('PASS  business-day follow-up date skips weekends');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, origin TEXT, intake TEXT, status TEXT DEFAULT 'New', follow_up_date TEXT, created_at TEXT DEFAULT (datetime('now')), ai TEXT, customer_id INTEGER, updated_at TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, provider TEXT, created_at TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
`);
db.prepare("INSERT INTO leads(id,kind,contact_name,company,email,phone,address,details,origin) VALUES(1,'bid','Dana Ruiz','Ruiz Builders','dana@ruizbuilders.com','515-555-0100','1200 Grand Ave, Des Moines, IA','Final clean on a 12-unit building','website')").run();
db.prepare("INSERT INTO leads(id,kind,contact_name,company,email,phone,address,details,origin,follow_up_date) VALUES(2,'bid','Lee Park','Park Co','lee@parkco.com','515-555-0102','2 Main St','Final clean','website','2027-01-15')").run();

const routes = {};
const app = { locals: {}, get: (p, mw, h) => { routes['GET ' + p] = h; }, post: (p, mw, h) => { routes['POST ' + p] = h; } };
const touched = [];
app.locals.touchLead = (id, date, note, who) => { touched.push({ id, date, note, who }); };
const mailer = { sendMail: async () => ({ messageId: 'x' }) };
lc.mount(app, { db, auth: (q, s, n) => n(), getMailer: () => mailer, logAction: () => {} });

async function run(key, id, body) {
  let out;
  const req = { params: { id: String(id) }, body, user: { email: 'owner@example.com' } };
  const res = { status(c) { this.code = c; return this; }, json(b) { out = { code: this.code || 200, body: b }; return this; } };
  await routes[key](req, res);
  return out;
}

(async () => {
  // Manual introduction from the lead drawer.
  const r = await run('POST /api/admin/leads/:id/intro-email', 1, { confirm: true });
  assert.strictEqual(r.code, 200, JSON.stringify(r.body));
  console.log('PASS  introduction sent');

  const lead = db.prepare('SELECT status FROM leads WHERE id=1').get();
  assert.strictEqual(lead.status, 'In Review', 'a New lead moves to In Review after the introduction');
  console.log('PASS  New lead moves to In Review');

  const logged = db.prepare("SELECT kind, summary, actor FROM lead_activity WHERE lead_id=1 AND kind='email_out'").all();
  assert.strictEqual(logged.length, 1, 'the introduction is in the lead history');
  assert.ok(/Intro email sent/.test(logged[0].summary), logged[0].summary);
  console.log('PASS  introduction is logged in lead history');

  assert.strictEqual(touched.length, 1, 'a follow-up is scheduled after the introduction');
  assert.strictEqual(touched[0].id, 1);
  assert.match(touched[0].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(touched[0].date > require('../bizdate').today(), 'the follow-up date is in the future');
  console.log('PASS  follow-up date set after the introduction (' + touched[0].date + ')');

  // A lead that already has a follow-up date keeps it.
  const r2 = await run('POST /api/admin/leads/:id/intro-email', 2, { confirm: true });
  assert.strictEqual(r2.code, 200, JSON.stringify(r2.body));
  assert.strictEqual(touched.length, 1, 'touchLead is not called again for a lead that already has a follow-up date');
  const lead2 = db.prepare('SELECT follow_up_date FROM leads WHERE id=2').get();
  assert.strictEqual(lead2.follow_up_date, '2027-01-15', 'an existing follow-up date is kept');
  console.log('PASS  existing follow-up date is kept');
})().catch(e => { console.error('FAIL  ' + e.message); process.exit(1); });

// Marketing prospects: researched businesses, owner approval, outreach drafts that must be approved before use.
// Nothing sends. In-process with a fake app; no server needed. Run: node tests/marketing-prospects-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const Database = require('better-sqlite3');
const ROOT = path.join(__dirname, '..');

const db = new Database(':memory:');
db.exec(fs.readFileSync(path.join(ROOT, 'marketing-schema.sql'), 'utf8'));
db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, status TEXT, contact_name TEXT, company TEXT, email TEXT, phone TEXT, address TEXT, details TEXT, created_at TEXT, updated_at TEXT, origin TEXT);`);

const routes = {};
const app = {
  get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; },
  post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; },
  patch: () => {},
};
const auth = (q, s, n) => n();
const handle = (res, fn) => { try { fn(); } catch (e) { res.status(500).json({ error: e.message }); } };
const clean = (v, n = 500) => String(v == null ? '' : v).slice(0, n);
require('../marketing-prospects')(app, { db, auth, logAction() {}, handle, clean });

const owner = { user: { email: 'owner@brightcleaning.test' } };
function call(method, p, { params = {}, body = {}, query = {} } = {}, who = owner) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  routes[`${method} ${p}`]({ ...who, params, body, query }, res);
  return res;
}
const PATH = '/api/admin/marketing/prospects';
const create = (body) => call('POST', PATH, { body });
let n = 0;
const ok = (name) => console.log('PASS  ' + name);

// 1. Required fields and validation.
assert.strictEqual(create({ prospect_type: 'hotel' }).code, 400, 'company required');
assert.strictEqual(create({ company: 'Nope Inc' }).code, 400, 'type required');
assert.strictEqual(create({ company: 'Bad Mail', prospect_type: 'hotel', contact_email: 'not-an-email' }).code, 400, 'bad email refused');
assert.strictEqual(create({ company: 'Bad Site', prospect_type: 'hotel', website: 'javascript:alert(1)' }).code, 400, 'non-web address refused');
ok('a prospect needs a company, a valid type, and a valid email and website if given');

// 2. A researched prospect starts unapproved; services outside the list are dropped; website keeps host and path only.
const a = create({ company: 'Lakeview Apartments', prospect_type: 'apartment_management', city: 'Des Moines', state: 'IA', contact_name: 'Jamie Lee', contact_email: 'Jamie@Lakeview.example', website: 'https://lakeview.example/properties/?utm_source=x', services: ['unit_turnover', 'made_up_service'] });
assert.strictEqual(a.code, 201);
const pa = a.body.prospect;
assert.strictEqual(pa.status, 'researched');
assert.strictEqual(pa.outreach_status, 'none');
assert.deepStrictEqual(pa.services, ['unit_turnover'], 'unknown service dropped');
assert.strictEqual(pa.contact_email, 'jamie@lakeview.example', 'email lowercased');
assert.strictEqual(pa.website, 'https://lakeview.example/properties', 'query string dropped from website');
ok('new prospects start as researched with clean fields');

// 3. Same business in the same city is refused; a rejected one can be re-added.
const dup = create({ company: 'lakeview apartments', prospect_type: 'apartment_management', city: 'des moines' });
assert.strictEqual(dup.code, 409);
assert.strictEqual(dup.body.prospect_id, pa.id);
ok('the same business in the same city is not added twice');

// 4. Outreach cannot be written before the owner approves the prospect.
assert.strictEqual(call('POST', PATH + '/:id/outreach-draft', { params: { id: pa.id } }).code, 409, 'needs approval first');
ok('outreach is refused until the prospect is approved');

// 5. Owner approves; the approval is recorded.
const appr = call('POST', PATH + '/:id/approve', { params: { id: pa.id } });
assert.strictEqual(appr.code, 200);
assert.strictEqual(appr.body.prospect.status, 'approved');
assert.strictEqual(appr.body.prospect.approved_by, 'owner@brightcleaning.test');
assert.strictEqual(call('POST', PATH + '/:id/approve', { params: { id: pa.id } }).code, 409, 'cannot approve twice');
ok('owner approval is recorded once');

// 6. Template draft: names the business, asks for a walkthrough, no price, and passes the price guard.
const t = call('POST', PATH + '/:id/outreach-draft', { params: { id: pa.id } });
assert.strictEqual(t.code, 200);
const d = t.body.prospect;
assert.strictEqual(d.outreach_status, 'draft');
assert.ok(d.outreach.subject.includes('Lakeview Apartments'), 'subject names the business');
assert.ok(/walk the property/.test(d.outreach.body), 'asks for a walkthrough');
assert.ok(!/\$|\d+\s*(per|\/)\s*(sq|hour|visit)/i.test(d.outreach.body), 'no price in the template');
assert.ok(d.outreach.body.includes('+1 (515) 303-3024'));
ok('the template draft asks for a walkthrough with no price');

// 7. A custom draft with a price is refused.
const priced = call('POST', PATH + '/:id/outreach-draft', { params: { id: pa.id }, body: { subject: 'Offer', body: 'Our rate is $0.25 per square foot.' } });
assert.strictEqual(priced.code, 400, 'price refused');
assert.strictEqual(call('GET', PATH, { query: {} }).body.prospects.find(x => x.id === pa.id).outreach.body, d.outreach.body, 'refused draft did not replace the saved one');
ok('a draft that mentions a price is refused and the saved draft stays');

// 8. Owner approves the draft. Editing it again sends it back to draft.
const oa = call('POST', PATH + '/:id/outreach/approve', { params: { id: pa.id } });
assert.strictEqual(oa.body.prospect.outreach_status, 'approved');
assert.strictEqual(oa.body.prospect.outreach_approved_by, 'owner@brightcleaning.test');
const edit = call('POST', PATH + '/:id/outreach-draft', { params: { id: pa.id }, body: { subject: 'Hello', body: 'We would like to walk the building with you.' } });
assert.strictEqual(edit.body.prospect.outreach_status, 'draft', 'an edit needs a fresh approval');
assert.strictEqual(edit.body.prospect.outreach_approved_by, null);
assert.strictEqual(call('POST', PATH + '/:id/outreach/approve', { params: { id: pa.id } }).code, 200);
ok('outreach approval is recorded, and any edit needs a fresh approval');

// 9. Rejecting a prospect; state conflicts are refused.
const b = create({ company: 'Sunset Office Park', prospect_type: 'office_facility', city: 'Omaha' }).body.prospect;
assert.strictEqual(call('POST', PATH + '/:id/reject', { params: { id: b.id } }).body.prospect.status, 'rejected');
assert.strictEqual(call('POST', PATH + '/:id/reject', { params: { id: b.id } }).code, 409);
assert.strictEqual(call('POST', PATH + '/:id/approve', { params: { id: b.id } }).code, 409, 'a rejected prospect cannot be approved');
assert.strictEqual(create({ company: 'Sunset Office Park', prospect_type: 'office_facility', city: 'Omaha' }).code, 201, 'rejected business can be re-added');
ok('reject is recorded once and a rejected business can be added again');

// 10. Listing filters by status and type; an unknown filter is ignored.
const approvedOnly = call('GET', PATH, { query: { status: 'approved' } }).body.prospects;
assert.ok(approvedOnly.length === 1 && approvedOnly[0].id === pa.id, 'status filter');
assert.ok(call('GET', PATH, { query: { type: 'hotel' } }).body.prospects.length === 0, 'type filter');
assert.ok(call('GET', PATH, { query: { status: 'bogus' } }).body.prospects.length >= 3, 'unknown status ignored');
ok('the list filters by status and type');

// 12. An approved prospect goes onto the CRM lead list: a new lead saved as origin 'manual', reused when one is open, never duplicated.
const LEAD = PATH + '/:id/lead';
assert.strictEqual(call('POST', LEAD, { params: { id: b.id } }).code, 409, 'a rejected prospect cannot go on the lead list');
const onList = call('POST', LEAD, { params: { id: pa.id } });
assert.strictEqual(onList.code, 201);
assert.strictEqual(onList.body.created, true);
const newLead = db.prepare('SELECT * FROM leads WHERE id=?').get(onList.body.lead_id);
assert.strictEqual(newLead.status, 'New');
assert.strictEqual(newLead.origin, 'manual', 'manual origin keeps the automatic first email and follow-ups off');
assert.strictEqual(newLead.email, 'jamie@lakeview.example');
assert.strictEqual(newLead.company, 'Lakeview Apartments');
assert.strictEqual(newLead.address, 'Des Moines, IA');
assert.strictEqual(call('POST', LEAD, { params: { id: pa.id } }).body.created, false, 'adding it again reuses the same lead');
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM leads').get().n, 1, 'no second lead');
db.prepare("INSERT INTO leads(kind,status,contact_name,company,email,origin,created_at,updated_at) VALUES('bid','In Review','Pat','Other Co','pat@other.example','website','2026-12-01','2026-12-01')").run();
const existing = db.prepare("SELECT id FROM leads WHERE email='pat@other.example'").get();
const pc = create({ company: 'Other Co', prospect_type: 'general_contractor', contact_email: 'Pat@Other.example' }).body.prospect;
call('POST', PATH + '/:id/approve', { params: { id: pc.id } });
const reused = call('POST', LEAD, { params: { id: pc.id } });
assert.strictEqual(reused.body.lead_id, existing.id, 'an open lead with the same email is reused');
assert.strictEqual(reused.body.created, false);
db.prepare("INSERT INTO leads(kind,status,contact_name,company,email,origin,created_at,updated_at) VALUES('bid','Lost','Lee','Gone Co','lee@gone.example','website','2026-12-01','2026-12-01')").run();
const pd = create({ company: 'Gone Co', prospect_type: 'retail', contact_email: 'lee@gone.example' }).body.prospect;
call('POST', PATH + '/:id/approve', { params: { id: pd.id } });
const fresh = call('POST', LEAD, { params: { id: pd.id } });
assert.strictEqual(fresh.body.created, true, 'a lost lead is not reused; a new one is made');
ok('an approved prospect goes on the lead list once, reusing an open lead with the same email');

// 13. CSV import: same checks as the form; duplicates and bad rows are reported by line and skipped; nothing is sent.
const IMPORT = PATH + '/import';
const csv = [
  'company,prospect_type,city,state,contact_name,contact_email,services',
  'Harbor Point Lofts,apartment_management,Omaha,NE,,,unit_turnover;made_up',
  '"Smith, Jones & Co",general_contractor,Ames,IA,"Pat ""PJ"" Jones",pj@smithjones.example,construction_final_clean',
  'Lakeview Apartments,apartment_management,Des Moines,IA,,,',
  'Bad Row,not_a_type,Omaha,NE,,,',
].join('\n');
const imp = call('POST', IMPORT, { body: { csv } });
assert.strictEqual(imp.code, 200);
assert.strictEqual(imp.body.added, 2, 'two new rows added');
assert.deepStrictEqual(imp.body.duplicates, [{ line: 4, company: 'Lakeview Apartments' }], 'duplicate reported by line');
assert.strictEqual(imp.body.invalid.length, 1);
assert.strictEqual(imp.body.invalid[0].line, 5);
assert.ok(/prospect type/i.test(imp.body.invalid[0].error), 'bad type reported');
const smith = db.prepare("SELECT * FROM marketing_prospects WHERE company='Smith, Jones & Co'").get();
assert.ok(smith, 'a company with a comma is read as one field');
assert.strictEqual(smith.contact_name, 'Pat "PJ" Jones', 'doubled quotes unescaped');
assert.strictEqual(JSON.parse(db.prepare("SELECT services_json FROM marketing_prospects WHERE company='Harbor Point Lofts'").get().services_json).join(','), 'unit_turnover', 'unknown service dropped on import');
const bom = call('POST', IMPORT, { body: { csv: '﻿company,prospect_type\nBOM Test Co,hotel' } });
assert.strictEqual(bom.body.added, 1, 'a file saved from Excel (byte-order mark) still imports its first row');
assert.strictEqual(call('POST', IMPORT, { body: { csv: '' } }).code, 400, 'empty paste refused');
const big = ['company,prospect_type', ...Array.from({ length: 501 }, (_, i) => `Bulk ${i},other`)].join('\n');
assert.strictEqual(call('POST', IMPORT, { body: { csv: big } }).code, 400, 'more than 500 rows refused');
ok('CSV import checks each row, reports duplicates and bad rows by line, and refuses empty or over-long pastes');

// 11. Nothing in the module sends email, text or calls.
const src = fs.readFileSync(path.join(ROOT, 'marketing-prospects.js'), 'utf8');
assert.ok(!/sendMail|mailer|sendSms|twilio|dial/i.test(src), 'prospects module must not send anything');
ok('the prospects module contains no sending code');

console.log('\nall prospect checks passed');

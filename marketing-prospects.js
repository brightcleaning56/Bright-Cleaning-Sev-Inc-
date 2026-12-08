'use strict';
// Marketing prospects: businesses researched for outreach (apartment managers, contractors, property owners and so on).
// Nothing in this file sends email, text or calls. A prospect must be approved by the owner before an outreach draft
// can be approved, and an approved draft is only text kept on the record until someone sends it by hand.
const TYPES = ['apartment_management', 'property_manager', 'general_contractor', 'commercial_owner', 'office_facility', 'hotel', 'school', 'healthcare', 'retail', 'other'];
const TYPE_LABEL = {
  apartment_management: 'apartment communities', property_manager: 'managed properties', general_contractor: 'construction projects',
  commercial_owner: 'commercial buildings', office_facility: 'office buildings', hotel: 'hotels', school: 'schools',
  healthcare: 'healthcare facilities', retail: 'retail properties', other: 'buildings',
};
const SERVICES = ['construction_final_clean', 'window_cleaning', 'commercial_janitorial', 'multifamily_common_areas', 'unit_turnover', 'power_washing', 'parking_lot', 'valet_trash'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(v, max = 200) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null;
}

// Website must be a plain http(s) address. Query strings and fragments are dropped so no tracking data is stored.
function website(v) {
  const s = text(v, 300);
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.')) return null;
    return (u.origin + u.pathname).replace(/\/$/, '').slice(0, 300);
  } catch { return null; }
}

// Outreach template. States what Bright Clean does and asks for a walkthrough. Never mentions a price, a discount or a deadline.
function templateDraft(p) {
  const first = text(p.contact_name, 80);
  const label = TYPE_LABEL[p.prospect_type] || TYPE_LABEL.other;
  const where = p.city ? ` in ${p.city}` : '';
  const subject = `Bright Cleaning Sev Inc.: cleaning for ${p.company}`;
  const body = `Hello ${first || 'there'},\n\n` +
    `We clean ${label}${where}, including construction final cleaning, commercial janitorial and common areas. ` +
    `If ${p.company} has a building that needs regular or turnover cleaning, we would be glad to walk the property with you and give you a clear scope.\n\n` +
    `Reply to this email or call +1 (515) 303-3024.\n\nBright Cleaning Sev Inc.`;
  return { subject, body };
}

// Reads a CSV with a header row. Handles quoted fields, commas inside quotes and doubled quotes. Header names are
// lower-cased with spaces turned into underscores, so "Contact Email" becomes contact_email.
function parseCsv(src) {
  // Excel saves CSV files with an invisible byte-order mark at the start; drop it so the first header still reads "company".
  const lines = String(src).replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];
  const split = line => {
    const out = []; let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false; } else cur += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out.map(s => s.trim());
  };
  const head = split(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, '_'));
  return lines.slice(1).map(l => {
    const cells = split(l), o = {};
    head.forEach((h, j) => { o[h] = cells[j] || ''; });
    return o;
  });
}

function mount(app, ctx) {
  const { db, auth, logAction, handle, clean = (v, n = 500) => String(v == null ? '' : v).slice(0, n) } = ctx;
  try { db.exec('ALTER TABLE marketing_prospects ADD COLUMN lead_id INTEGER'); } catch (e) { /* column already exists */ }
  const now = () => new Date().toISOString();
  const who = req => text((req.user || {}).email, 254) || 'admin';
  const audit = (req, action, id, details = {}) => {
    try { db.prepare('INSERT INTO marketing_audit(actor,action,entity_type,entity_id,details_json,created_at) VALUES(?,?,?,?,?,?)')
      .run(who(req), action, 'prospect', id, JSON.stringify(details), now()); } catch (e) { console.error('prospect audit skipped:', e.message); }
    if (typeof logAction === 'function') { try { logAction(req, action, 'marketing prospect', id, JSON.stringify(details).slice(0, 300)); } catch { /* side channel */ } }
  };
  const load = id => db.prepare('SELECT * FROM marketing_prospects WHERE id=?').get(id);
  const idOf = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const view = p => p && { ...p, services: JSON.parse(p.services_json || '[]'), outreach: p.outreach_body ? { subject: p.outreach_subject, body: p.outreach_body } : null };

  app.get('/api/admin/marketing/prospects', auth, (req, res) => handle(res, () => {
    const where = [], args = [];
    if (req.query.status && ['researched', 'approved', 'rejected'].includes(req.query.status)) { where.push('status=?'); args.push(req.query.status); }
    if (req.query.type && TYPES.includes(req.query.type)) { where.push('prospect_type=?'); args.push(req.query.type); }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200), offset = Math.max(Number(req.query.offset) || 0, 0);
    const rows = db.prepare(`SELECT * FROM marketing_prospects ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    res.json({ prospects: rows.map(view), types: TYPES, services: SERVICES });
  }));

  // One prospect, checked the same way for the form and for an import. Returns { code, body }; never sends anything.
  const addOne = (req, b) => {
    const company = text(b.company, 160);
    if (!company) return { code: 400, body: { error: 'Company name is required' } };
    if (!TYPES.includes(b.prospect_type)) return { code: 400, body: { error: 'Choose a prospect type' } };
    const email = b.contact_email ? text(b.contact_email, 254).toLowerCase() : null;
    if (email && !EMAIL.test(email)) return { code: 400, body: { error: 'Contact email is not valid' } };
    const web = b.website ? website(b.website) : null;
    if (b.website && !web) return { code: 400, body: { error: 'Website is not a valid address' } };
    const city = text(b.city, 100), state = text(b.state, 2);
    const dup = db.prepare("SELECT id FROM marketing_prospects WHERE lower(company)=lower(?) AND lower(COALESCE(city,''))=lower(?) AND status<>'rejected'").get(company, city || '');
    if (dup) return { code: 409, body: { error: 'This business is already on the list', prospect_id: dup.id } };
    const services = (Array.isArray(b.services) ? b.services : []).filter(s => SERVICES.includes(s));
    const t = now();
    const r = db.prepare(`INSERT INTO marketing_prospects(company,prospect_type,city,state,website,contact_name,contact_email,contact_phone,services_json,notes,source,status,outreach_status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'researched','none',?,?,?)`)
      .run(company, b.prospect_type, city, state, web, text(b.contact_name, 120), email, text(b.contact_phone, 40),
        JSON.stringify([...new Set(services)]), clean(b.notes, 2000).trim() || null, text(b.source, 120), who(req), t, t);
    audit(req, 'researched', r.lastInsertRowid, { type: b.prospect_type });
    return { code: 201, body: { prospect: view(load(r.lastInsertRowid)) } };
  };
  app.post('/api/admin/marketing/prospects', auth, (req, res) => handle(res, () => {
    const out = addOne(req, req.body || {});
    res.status(out.code).json(out.body);
  }));

  // Imports a CSV of researched businesses (header row required). Each row gets the same checks as the form. Duplicates
  // and invalid rows are skipped and reported by line number. Nothing is sent. Up to 500 rows at a time.
  app.post('/api/admin/marketing/prospects/import', auth, (req, res) => handle(res, () => {
    const rows = parseCsv(String((req.body || {}).csv || ''));
    if (!rows.length) return res.status(400).json({ error: 'Paste a CSV with a header row and at least one business' });
    if (rows.length > 500) return res.status(400).json({ error: 'Import up to 500 rows at a time' });
    const result = { added: 0, duplicates: [], invalid: [] };
    rows.forEach((r, i) => {
      const line = i + 2; // the header is line 1
      const out = addOne(req, { ...r, services: String(r.services || '').split(';').map(s => s.trim()).filter(Boolean) });
      if (out.code === 201) result.added++;
      else if (out.code === 409) result.duplicates.push({ line, company: r.company || '' });
      else result.invalid.push({ line, company: r.company || '', error: out.body.error });
    });
    res.json(result);
  }));

  // Owner approves a prospect as a real target. Only then can an outreach draft be approved.
  app.post('/api/admin/marketing/prospects/:id/approve', auth, (req, res) => handle(res, () => {
    const p = load(idOf(req.params.id));
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    if (p.status !== 'researched') return res.status(409).json({ error: 'This prospect is already ' + p.status });
    db.prepare("UPDATE marketing_prospects SET status='approved', approved_by=?, approved_at=?, updated_at=? WHERE id=?").run(who(req), now(), now(), p.id);
    audit(req, 'approved', p.id, {});
    res.json({ prospect: view(load(p.id)) });
  }));

  app.post('/api/admin/marketing/prospects/:id/reject', auth, (req, res) => handle(res, () => {
    const p = load(idOf(req.params.id));
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    if (p.status === 'rejected') return res.status(409).json({ error: 'This prospect is already rejected' });
    db.prepare("UPDATE marketing_prospects SET status='rejected', updated_at=? WHERE id=?").run(now(), p.id);
    audit(req, 'rejected', p.id, {});
    res.json({ prospect: view(load(p.id)) });
  }));

  // Puts an approved prospect on the CRM lead list. Reuses an open lead with the same email (or the same company when
  // there is no email), so no business is listed twice. A new lead is saved as origin 'manual': the automatic first email
  // and follow-up emails only go to leads from the website, portal or phone, so nothing is sent to it.
  app.post('/api/admin/marketing/prospects/:id/lead', auth, (req, res) => handle(res, () => {
    const p = load(idOf(req.params.id));
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    if (p.status !== 'approved') return res.status(409).json({ error: 'Approve this prospect before adding it to the lead list' });
    const linked = p.lead_id && db.prepare('SELECT id FROM leads WHERE id=?').get(p.lead_id);
    if (linked) return res.json({ prospect: view(p), lead_id: p.lead_id, created: false });
    const open = "status NOT IN ('Archived','Lost')";
    const existing = p.contact_email
      ? db.prepare(`SELECT id FROM leads WHERE lower(email)=? AND ${open} ORDER BY id DESC LIMIT 1`).get(p.contact_email)
      : db.prepare(`SELECT id FROM leads WHERE lower(COALESCE(company,''))=lower(?) AND ${open} ORDER BY id DESC LIMIT 1`).get(p.company);
    let leadId = existing && existing.id, created = false;
    if (!leadId) {
      const t = now();
      const info = db.prepare("INSERT INTO leads(kind,status,contact_name,company,email,phone,address,details,created_at,updated_at,origin) VALUES('bid','New',?,?,?,?,?,?,?,?,'manual')")
        .run(p.contact_name || p.company, p.company, p.contact_email, p.contact_phone, [p.city, p.state].filter(Boolean).join(', ') || null,
          `Marketing prospect (${p.prospect_type.replace(/_/g, ' ')}). Approved by ${p.approved_by || 'owner'}. Nothing sent yet.`, t, t);
      leadId = info.lastInsertRowid;
      created = true;
    }
    db.prepare('UPDATE marketing_prospects SET lead_id=?, updated_at=? WHERE id=?').run(leadId, now(), p.id);
    audit(req, created ? 'lead created' : 'lead linked', p.id, { lead_id: leadId });
    res.status(created ? 201 : 200).json({ prospect: view(load(p.id)), lead_id: leadId, created });
  }));

  // Writes an outreach draft for an approved prospect. Blank body uses the template. Any draft is checked for prices first.
  app.post('/api/admin/marketing/prospects/:id/outreach-draft', auth, (req, res) => handle(res, () => {
    const p = load(idOf(req.params.id));
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    if (p.status !== 'approved') return res.status(409).json({ error: 'Approve this prospect before writing outreach' });
    if (!p.contact_email) return res.status(409).json({ error: 'Add a contact email before writing outreach' });
    const b = req.body || {};
    const draft = b.body ? { subject: text(b.subject, 180) || `Bright Cleaning Sev Inc.: cleaning for ${p.company}`, body: clean(b.body, 4000).trim() } : templateDraft(p);
    if (!draft.body) return res.status(400).json({ error: 'The draft is empty' });
    const { introIsSafe } = require('./leadclass');
    if (!introIsSafe({ subject: draft.subject, body: draft.body })) return res.status(400).json({ error: 'The draft mentions a price, which is not allowed in outreach. Remove it and try again.' });
    db.prepare("UPDATE marketing_prospects SET outreach_subject=?, outreach_body=?, outreach_status='draft', outreach_approved_by=NULL, outreach_approved_at=NULL, updated_at=? WHERE id=?")
      .run(draft.subject, draft.body, now(), p.id);
    audit(req, 'outreach drafted', p.id, { template: !b.body });
    res.json({ prospect: view(load(p.id)) });
  }));

  // Owner approves the drafted text. This records approval only. Nothing is sent from here.
  app.post('/api/admin/marketing/prospects/:id/outreach/approve', auth, (req, res) => handle(res, () => {
    const p = load(idOf(req.params.id));
    if (!p) return res.status(404).json({ error: 'Prospect not found' });
    if (p.outreach_status !== 'draft') return res.status(409).json({ error: 'Write an outreach draft first' });
    db.prepare("UPDATE marketing_prospects SET outreach_status='approved', outreach_approved_by=?, outreach_approved_at=?, updated_at=? WHERE id=?").run(who(req), now(), now(), p.id);
    audit(req, 'outreach approved', p.id, {});
    res.json({ prospect: view(load(p.id)) });
  }));
}

module.exports = mount;
module.exports.TYPES = TYPES;
module.exports.SERVICES = SERVICES;
module.exports.templateDraft = templateDraft;
module.exports.website = website;

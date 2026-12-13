// Location page drafts for Local SEO. A draft is built only from a recorded service area's own facts
// (name, state, cities, ZIP codes, services). Nothing here writes to the public site: approving a page marks it
// ready, and publishing it to the website remains a separate, owner-approved step.
// Routes: list, create draft, edit draft, quality checks, preview, owner approve.

const BANNED = /\b(guarantee[sd]?|best|#1|licensed|insured|certified|award[- ]winning|cheapest|lowest price)\b|\$/i;

function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}
function list(v) {
  try { const a = typeof v === 'string' ? JSON.parse(v || '[]') : v; return Array.isArray(a) ? a : []; } catch { return []; }
}
function csv(v) {
  return String(v || '').split(/[,;\n]/).map(x => x.trim()).filter(Boolean);
}

function buildDraft(area) {
  const place = area.state ? `${area.name}, ${area.state}` : area.name;
  const services = csv(area.services);
  const cities = csv(area.cities);
  const zips = csv(area.zip_codes);
  const title = `${area.name} Commercial Cleaning | Bright Cleaning Sev Inc.`;
  const meta = `${place} commercial cleaning from Bright Cleaning Sev Inc. Request a quote and confirm scope and schedule before award.`;
  const parts = [`Bright Cleaning Sev Inc. provides commercial cleaning in ${place}.`];
  if (services.length) parts.push(`Services for this area: ${services.join(', ')}.`);
  if (cities.length) parts.push(`Cities we serve here: ${cities.join(', ')}.`);
  if (zips.length) parts.push(`ZIP codes: ${zips.join(', ')}.`);
  parts.push('Every project is scoped to its address, schedule and crew availability before award. Request a quote to start.');
  return { title, meta_description: meta, body: parts.join('\n\n'), slug: slugify(place) };
}

function runChecks(page, area) {
  const out = [];
  const add = (check, ok, note) => out.push({ check, ok: !!ok, note });
  add('Area is active', area && area.status === 'active', area && area.status === 'active' ? 'Active territory' : 'The territory must be active before its page can be approved');
  add('Title length', page.title.length > 0 && page.title.length <= 70, `${page.title.length} of 70 characters`);
  add('Description length', page.meta_description.length >= 50 && page.meta_description.length <= 160, `${page.meta_description.length} characters (50 to 160)`);
  add('Body has content', page.body.trim().length >= 120, 'At least 120 characters');
  add('No price, guarantee or unverified claim', !BANNED.test(page.title + ' ' + page.meta_description + ' ' + page.body), 'Remove prices and claims such as guaranteed, licensed or insured unless verified');
  add('Names a place or ZIP', csv(area && area.cities).length + csv(area && area.zip_codes).length > 0, 'Needs at least one city or ZIP code');
  return out;
}

module.exports = function (app, ctx) {
  const { db, auth, handle, clean = (v, n = 500) => String(v == null ? '' : v).slice(0, n), isOwner, audit } = ctx;
  const nowIso = () => new Date().toISOString();

  db.exec(`CREATE TABLE IF NOT EXISTS marketing_location_pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_area_id INTEGER NOT NULL REFERENCES marketing_service_areas(id),
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL, meta_description TEXT NOT NULL, body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved')),
    created_by TEXT, approved_by TEXT, approved_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_marketing_location_pages_area ON marketing_location_pages(service_area_id,status)');

  const areaById = id => db.prepare('SELECT * FROM marketing_service_areas WHERE id=?').get(id);
  const shape = (row) => {
    const area = areaById(row.service_area_id);
    return { ...row, checks: runChecks(row, area), ready: runChecks(row, area).every(c => c.ok) };
  };
  const note = (req, action, id, details) => { if (typeof audit === 'function') audit(req, action, 'location_page', id, details); };

  app.get('/api/admin/marketing/location-pages', auth, (req, res) => handle(res, () => {
    const id = Number(req.query.area_id);
    const rows = Number.isInteger(id) && id > 0
      ? db.prepare('SELECT * FROM marketing_location_pages WHERE service_area_id=? ORDER BY slug').all(id)
      : db.prepare('SELECT * FROM marketing_location_pages ORDER BY status, slug').all();
    res.json({ location_pages: rows.map(shape) });
  }));

  // Creates a draft from the territory's own facts. One page per territory.
  app.post('/api/admin/marketing/location-pages', auth, (req, res) => handle(res, () => {
    const areaId = Number((req.body || {}).service_area_id);
    const area = Number.isInteger(areaId) && areaId > 0 ? areaById(areaId) : null;
    if (!area) return res.status(400).json({ error: 'Choose a recorded service area' });
    if (db.prepare('SELECT id FROM marketing_location_pages WHERE service_area_id=?').get(areaId)) {
      return res.status(409).json({ error: 'This service area already has a location page draft' });
    }
    const d = buildDraft(area);
    if (db.prepare('SELECT id FROM marketing_location_pages WHERE slug=?').get(d.slug)) {
      return res.status(409).json({ error: 'A location page with this address already exists' });
    }
    const t = nowIso();
    const r = db.prepare(`INSERT INTO marketing_location_pages(service_area_id,slug,title,meta_description,body,status,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,'draft',?,?,?)`).run(areaId, d.slug, d.title, d.meta_description, d.body, clean((req.user || {}).email, 254), t, t);
    note(req, 'created', r.lastInsertRowid, { status: 'draft', slug: d.slug });
    res.status(201).json({ location_page: shape(db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(r.lastInsertRowid)) });
  }));

  // Only drafts can be edited. Approved pages are fixed until they are changed by a new draft.
  app.patch('/api/admin/marketing/location-pages/:id', auth, (req, res) => handle(res, () => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: 'Location page not found' });
    if (row.status !== 'draft') return res.status(409).json({ error: 'Approved pages cannot be edited' });
    const b = req.body || {};
    const next = {
      title: b.title !== undefined ? clean(b.title, 200).trim() : row.title,
      meta_description: b.meta_description !== undefined ? clean(b.meta_description, 400).trim() : row.meta_description,
      body: b.body !== undefined ? clean(b.body, 8000).trim() : row.body,
    };
    db.prepare('UPDATE marketing_location_pages SET title=?, meta_description=?, body=?, updated_at=? WHERE id=?')
      .run(next.title, next.meta_description, next.body, nowIso(), id);
    note(req, 'updated', id, { fields: Object.keys(b).filter(k => ['title', 'meta_description', 'body'].includes(k)) });
    res.json({ location_page: shape(db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(id)) });
  }));

  // Plain-text preview. Returned as JSON so the admin never renders page markup directly.
  app.get('/api/admin/marketing/location-pages/:id/preview', auth, (req, res) => handle(res, () => {
    const row = db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Location page not found' });
    res.json({ slug: row.slug, title: row.title, meta_description: row.meta_description, paragraphs: row.body.split(/\n\s*\n/) });
  }));

  // Owner-only. Blocked until every quality check passes. Approval does not write any file to the website.
  app.post('/api/admin/marketing/location-pages/:id/approve', auth, (req, res) => handle(res, () => {
    if (!isOwner(req)) return res.status(403).json({ error: 'Only the owner can approve a location page' });
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: 'Location page not found' });
    if (row.status !== 'draft') return res.status(409).json({ error: 'Already approved' });
    const shaped = shape(row);
    if (!shaped.ready) return res.status(400).json({ error: 'Fix the failed checks before approval', checks: shaped.checks });
    const t = nowIso();
    db.prepare("UPDATE marketing_location_pages SET status='approved', approved_by=?, approved_at=?, updated_at=? WHERE id=?")
      .run(clean((req.user || {}).email, 254), t, t, id);
    note(req, 'approved', id, { slug: row.slug });
    res.json({ location_page: shape(db.prepare('SELECT * FROM marketing_location_pages WHERE id=?').get(id)),
      publish_note: 'Approved. The page is not on the website yet; publishing it is a separate owner-approved step.' });
  }));
};

module.exports.buildDraft = buildDraft;
module.exports.runChecks = runChecks;
module.exports.slugify = slugify;

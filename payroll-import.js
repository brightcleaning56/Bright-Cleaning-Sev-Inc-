// Imports a pay register from any payroll provider (a CSV the provider exports, one row per employee).
// Works for any provider: the owner maps the columns once (gross, net, withholding), previews the totals, then posts
// one pay run. Nothing is posted by a preview. A file that was already imported is refused, by a hash of its contents.
//  - Preview: parses the file, checks each row (gross = net + withholding), returns totals and any row errors.
//  - Commit: runs the same checks on the server (never trusts the client's totals) and posts the pay run.
//  - The column mapping is saved per provider, so the next pay register from the same provider needs no mapping.

const crypto = require('crypto');
const E = require('./expenses');
const L = require('./ledger');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

// Splits CSV text into rows of cells. Handles quoted cells, doubled quotes, a byte-order mark, and CRLF line endings.
function parseCsvText(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const rows = []; let row = [], cur = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cur += '"'; i++; } else quoted = false; } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cur.trim()); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cur.trim()); cur = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur.trim());
  if (row.some(x => x !== '')) rows.push(row);
  return rows;
}

// Reads a money cell: "$1,234.50" or "1234.5". Parentheses or a leading minus are refused (a pay register has no negatives).
function money(cell) {
  const t = String(cell == null ? '' : cell).replace(/[$,\s]/g, '');
  if (t === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return NaN;
  return r2(Number(t));
}

const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

// mapping: { gross, net, withholding } are the header names in the file. `employee` is optional and only used to skip total rows.
function analyze(text, mapping) {
  const table = parseCsvText(text);
  if (table.length < 2) throw new Error('The file needs a header row and at least one employee row.');
  const headers = table[0].map(norm);
  const col = name => {
    const i = headers.indexOf(norm(name));
    if (i < 0) throw new Error(`The file has no column named "${name}". Columns found: ${table[0].filter(Boolean).join(', ')}.`);
    return i;
  };
  const cg = col(mapping.gross), cn = col(mapping.net), cw = mapping.withholding ? col(mapping.withholding) : -1;
  const ce = mapping.employee ? col(mapping.employee) : 0;
  const errors = [];
  let gross = 0, net = 0, withholding = 0, rows = 0; const rowKeys = [];
  table.slice(1).forEach((r, idx) => {
    const line = idx + 2;
    const first = String(r[ce] || '');
    if (/^\s*total/i.test(first) || /^\s*totals?\s*$/i.test(r.join(''))) return; // the provider's own total row is not added twice
    const g = money(r[cg]), n = money(r[cn]), w = cw >= 0 ? money(r[cw]) : 0;
    if (g === null && n === null && w === null) return; // blank line
    if ([g, n, w].some(v => v !== null && !Number.isFinite(v))) { errors.push(`Row ${line}: an amount is not a number.`); return; }
    if (g === null || n === null) { errors.push(`Row ${line}: gross and net pay are both needed.`); return; }
    const wh = w === null ? 0 : w;
    if (Math.abs(g - n - wh) >= 0.005) { errors.push(`Row ${line}: gross ${g.toFixed(2)} is not net ${n.toFixed(2)} plus withholding ${wh.toFixed(2)}.`); return; }
    gross = r2(gross + g); net = r2(net + n); withholding = r2(withholding + wh); rows++; rowKeys.push([g, n, wh].map(v => v.toFixed(2)).join("|"));
  });
  if (!rows && !errors.length) errors.push('No employee rows with amounts were found.');
  return { rows, gross, net, withholding, errors, balanced: Math.abs(gross - net - withholding) < 0.005, rowsKey: crypto.createHash('sha256').update(rowKeys.join("\n")).digest('hex') };
}

function saveMapping(db, provider, mapping) {
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
    .run('payroll_map:' + norm(provider), JSON.stringify(mapping), new Date().toISOString());
}
function loadMapping(db, provider) {
  try { const r = db.prepare('SELECT value FROM settings WHERE key=?').get('payroll_map:' + norm(provider)); return r ? JSON.parse(r.value) : null; }
  catch { return null; }
}

// Posts one pay run from a pay register. Refuses a file that was already imported.
function commit(db, { text, mapping, provider, date, memo, by }) {
  L.seedChart(db);
  if (!isDate(date)) throw new Error('Enter the pay date (YYYY-MM-DD).');
  if (!String(provider || '').trim()) throw new Error('Name the payroll provider (for example ADP, Gusto, Paychex).');
  const a = analyze(text, mapping);
  if (a.errors.length) throw new Error('Fix the file before posting: ' + a.errors.slice(0, 5).join(' '));
  // Same amounts, same pay date and same provider = the same pay run. Re-saving the file (new line endings, extra blank rows) does not change the key.
  const ref = 'payroll-register:' + crypto.createHash('sha256').update(a.rowsKey + '|' + date + '|' + provider.trim().toLowerCase()).digest('hex').slice(0, 32);
  const prior = db.prepare("SELECT id FROM ledger_entries WHERE source_ref=? AND reverses_id IS NULL").get(ref);
  if (prior) throw new Error(`This pay register was already imported (entry ${prior.id}). Reverse that entry first if it needs to be posted again.`);
  return db.transaction(() => {
    const id = E.recordPayRun(db, { gross: a.gross, net: a.net, withholding: a.withholding, date, memo: `${provider.trim()} pay register: ${String(memo || '').trim() || 'pay period'}`, by, sourceRef: ref });
    saveMapping(db, provider, mapping);
    require('./audit').record(db, { actor: by, action: 'imported pay register', entity: 'ledger_entry', entityId: id, detail: `${provider}: ${a.rows} employees, gross ${a.gross.toFixed(2)}, withholding ${a.withholding.toFixed(2)}` });
    return { entry: id, ...a };
  })();
}

function mount(app, ctx) {
  const { db, auth } = ctx;
  const run = (res, fn) => { try { res.json(fn()); } catch (e) { res.status(400).json({ error: e.message }); } };
  const body = req => req.body || {};
  const mappingOf = b => ({ gross: String(b.mapping && b.mapping.gross || '').trim(), net: String(b.mapping && b.mapping.net || '').trim(), withholding: String(b.mapping && b.mapping.withholding || '').trim(), employee: String(b.mapping && b.mapping.employee || '').trim() || null });
  app.get('/api/admin/payroll/import/mapping', auth, (req, res) => run(res, () => ({ mapping: loadMapping(db, String(req.query.provider || '')) })));
  app.post('/api/admin/payroll/import/preview', auth, (req, res) => run(res, () => {
    const b = body(req);
    return { ...analyze(String(b.text || ''), mappingOf(b)), posted: false };
  }));
  app.post('/api/admin/payroll/import/commit', auth, (req, res) => {
    try {
      const b = body(req);
      const r = commit(db, { text: String(b.text || ''), mapping: mappingOf(b), provider: b.provider, date: b.date, memo: b.memo, by: req.user && req.user.email });
      res.status(201).json({ ok: true, ...r });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
}

module.exports = { parseCsvText, analyze, commit, mount };

// Email open tracking. Each outgoing email gets an HTML copy of its text with a 1x1 image that is unique to that send.
// When the recipient's email app loads the image, the open is recorded on the email's log row. Many apps block images,
// so an open is only counted when the image loads; a missing open does not mean the email was not read.
const crypto = require('crypto');

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Plain text to simple HTML: escaped, blank lines become paragraphs, single newlines become line breaks.
function textToHtml(text) {
  const paras = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/);
  return paras.map(p => '<p style="margin:0 0 12px">' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
}

const newToken = () => crypto.randomBytes(16).toString('hex');

// The image tag for one send. The base URL is the public site, so the image loads from the internet.
function pixelTag(token, base) {
  const origin = String(base || process.env.PUBLIC_URL || process.env.PUBLIC_BASE_URL || 'https://brightclean.net').replace(/\/$/, '');
  return `<img src="${origin}/t/o/${token}.gif" width="1" height="1" alt="" style="display:block;border:0">`;
}

// A full HTML body for a text email, with the open-tracking image at the end.
function htmlWithOpenTracking(text, token, base) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14213A">${textToHtml(text)}</div>${pixelTag(token, base)}`;
}

// The 1x1 transparent GIF returned for an open.
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// Adds the open_token and opened_at columns to email_log if they are missing.
function ensureColumns(db) {
  for (const col of ['open_token TEXT', 'opened_at TEXT', 'open_count INTEGER DEFAULT 0']) {
    try { db.exec('ALTER TABLE email_log ADD COLUMN ' + col); } catch { /* already there */ }
  }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_email_log_open_token ON email_log(open_token)'); } catch { /* best effort */ }
}

// Records an open for a token. Returns true when a row matched. Unknown tokens are ignored, so the endpoint reveals nothing.
function recordOpen(db, token, at = new Date().toISOString()) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return false;
  const r = db.prepare('UPDATE email_log SET opened_at=COALESCE(opened_at, ?), open_count=COALESCE(open_count,0)+1 WHERE open_token=?').run(at, token);
  return r.changes > 0;
}

// GET /t/o/:token.gif — the image every tracked email loads. It always answers with the GIF, even for unknown tokens.
function mount(app, { db }) {
  ensureColumns(db);
  app.get('/t/o/:file', (req, res) => {
    const token = String(req.params.file || '').replace(/\.gif$/i, '');
    try { recordOpen(db, token); } catch (e) { console.error('open not recorded:', e.message); }
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache' });
    res.end(GIF);
  });
}

module.exports = { textToHtml, newToken, pixelTag, htmlWithOpenTracking, recordOpen, ensureColumns, mount, GIF };

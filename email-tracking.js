// Email open tracking. Each outgoing email gets an HTML copy of its text with a 1x1 image that is unique to that send.
// When the image loads, the open is recorded on the email's log row. Mail security scanners and image proxies also load
// images as soon as a message arrives, so each open is labelled: an open by a known scanner or proxy is kept as a count
// but does not count as the recipient reading the email. A missing open does not mean the email was not read.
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

// Known mail scanners and image proxies. Their loads are not the recipient reading the email.
const SCANNER = /GoogleImageProxy|Microsoft Office|Outlook-iOS|ms-office|Safe ?Links|Barracuda|Proofpoint|Mimecast|Mail\.ru|YahooMailProxy|bot|crawler|spider|preview/i;
const isScanner = ua => !ua || SCANNER.test(String(ua));

// Adds the tracking columns to email_log if they are missing.
function ensureColumns(db) {
  for (const col of ['open_token TEXT', 'opened_at TEXT', 'open_count INTEGER DEFAULT 0', 'human_opened_at TEXT', 'human_open_count INTEGER DEFAULT 0']) {
    try { db.exec('ALTER TABLE email_log ADD COLUMN ' + col); } catch { /* already there */ }
  }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_email_log_open_token ON email_log(open_token)'); } catch { /* best effort */ }
}

// Records an open for a token. Every load counts in open_count; a load that is not a known scanner also counts as a
// human open (human_opened_at is the first such load). Unknown or malformed tokens change nothing.
function recordOpen(db, token, userAgent, at = new Date().toISOString()) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return false;
  const human = !isScanner(userAgent);
  const r = db.prepare(`UPDATE email_log SET
      opened_at=COALESCE(opened_at, ?), open_count=COALESCE(open_count,0)+1,
      human_opened_at=CASE WHEN ? THEN COALESCE(human_opened_at, ?) ELSE human_opened_at END,
      human_open_count=COALESCE(human_open_count,0)+CASE WHEN ? THEN 1 ELSE 0 END
    WHERE open_token=?`).run(at, human ? 1 : 0, at, human ? 1 : 0, token);
  return r.changes > 0;
}

// Wording for the email center and CRM: what is known, without claiming more than the image loads show.
function openLabel(m) {
  if (!m || !m.opened_at) return null;
  const n = m.open_count || 1;
  if (m.human_opened_at) return `Opened by recipient (${m.human_open_count || 1} time${(m.human_open_count || 1) > 1 ? 's' : ''})`;
  return `Only automatic loads so far (${n}; likely a mail scanner)`;
}

// GET /t/o/:token.gif — the image every tracked email loads. It always answers with the GIF, even for unknown tokens.
function mount(app, { db }) {
  ensureColumns(db);
  app.get('/t/o/:file', (req, res) => {
    const token = String(req.params.file || '').replace(/\.gif$/i, '');
    try { recordOpen(db, token, req.headers['user-agent']); } catch (e) { console.error('open not recorded:', e.message); }
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache' });
    res.end(GIF);
  });
}

module.exports = { textToHtml, newToken, pixelTag, htmlWithOpenTracking, recordOpen, ensureColumns, openLabel, isScanner, mount, GIF };

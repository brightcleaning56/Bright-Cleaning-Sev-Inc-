// Email open tracking: HTML copy is escaped, every send carries its own pixel, an open is recorded once per
// first time with a count, unknown or malformed tokens change nothing, and the image route always returns a GIF.
// Run: node tests/email-tracking-test.js
const Database = require('better-sqlite3');
const ET = require('../email-tracking');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { results.push('PASS'); console.log('PASS  ' + name); },
    (e) => { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); });
}

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, provider TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT)`);
  ET.ensureColumns(db);
  ET.ensureColumns(db); // running twice must be harmless
  return db;
}

(async () => {
  await check('text becomes escaped HTML with paragraphs and line breaks', () => {
    const h = ET.textToHtml('Hi <b>Ann</b> & team\n\nSecond "para"');
    assert(!h.includes('<b>Ann</b>'), 'raw HTML leaked into the email');
    assert(h.includes('&lt;b&gt;Ann&lt;/b&gt; &amp; team'), 'special characters not escaped: ' + h);
    assert((h.match(/<p /g) || []).length === 2, 'expected two paragraphs');
  });

  await check('each send gets its own pixel with a unique token', () => {
    const a = ET.newToken(), b = ET.newToken();
    assert(a !== b && /^[a-f0-9]{32}$/.test(a), 'token not unique or malformed');
    const html = ET.htmlWithOpenTracking('Hello', a, 'https://brightclean.net/');
    assert(html.includes('https://brightclean.net/t/o/' + a + '.gif'), 'pixel URL wrong: ' + html);
    assert(html.includes('width="1" height="1"'), 'pixel is not 1x1');
  });

  await check('an open is recorded with the first time and a count', () => {
    const db = fixture();
    const tok = ET.newToken();
    db.prepare("INSERT INTO email_log(to_addr,subject,status,created_at,open_token) VALUES('a@x.test','Quote','sent','2026-12-01',?)").run(tok);
    assert(ET.recordOpen(db, tok, '2026-12-02T10:00:00Z') === true, 'open not matched');
    ET.recordOpen(db, tok, '2026-12-03T09:00:00Z');
    const r = db.prepare('SELECT opened_at, open_count FROM email_log WHERE open_token=?').get(tok);
    assert(r.opened_at === '2026-12-02T10:00:00Z', 'first open time was overwritten: ' + r.opened_at);
    assert(r.open_count === 2, 'expected 2 opens, got ' + r.open_count);
  });

  await check('unknown and malformed tokens change nothing', () => {
    const db = fixture();
    const tok = ET.newToken();
    db.prepare("INSERT INTO email_log(to_addr,subject,status,created_at,open_token) VALUES('a@x.test','Quote','sent','2026-12-01',?)").run(tok);
    assert(ET.recordOpen(db, ET.newToken()) === false, 'unknown token matched');
    assert(ET.recordOpen(db, "x' OR '1'='1") === false, 'malformed token accepted');
    assert(db.prepare('SELECT COUNT(*) n FROM email_log WHERE opened_at IS NOT NULL').get().n === 0, 'an open was recorded for a bad token');
  });

  await check('the image route always answers with a GIF, and records a real open', () => {
    const db = fixture();
    const tok = ET.newToken();
    db.prepare("INSERT INTO email_log(to_addr,subject,status,created_at,open_token) VALUES('a@x.test','Quote','sent','2026-12-01',?)").run(tok);
    let handler = null;
    ET.mount({ get: (path, fn) => { handler = fn; } }, { db });
    let headers = {}, sent = null;
    const res = { set: h => { headers = h; }, end: b => { sent = b; } };
    handler({ params: { file: tok + '.gif' } }, res);
    assert(headers['Content-Type'] === 'image/gif', 'not served as a GIF');
    assert(headers['Cache-Control'].includes('no-store'), 'image may be cached, so opens would be missed');
    assert(Buffer.isBuffer(sent) && sent.equals(ET.GIF), 'response is not the GIF');
    assert(db.prepare('SELECT open_count c FROM email_log WHERE open_token=?').get(tok).c === 1, 'open not recorded from the route');
    handler({ params: { file: ET.newToken() + '.gif' } }, res);
    assert(sent.equals(ET.GIF), 'unknown token did not get the GIF');
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

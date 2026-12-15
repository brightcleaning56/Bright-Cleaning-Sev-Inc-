// Email open tracking: HTML copy is escaped, every send carries its own pixel, every load is counted, scanner or
// proxy loads never count as the recipient reading the email, unknown or malformed tokens change nothing, and the
// image route always returns a GIF.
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

const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const SCAN = 'GoogleImageProxy (+https://developers.google.com/open-source/gmail-image-proxy)';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, provider TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT)`);
  ET.ensureColumns(db);
  ET.ensureColumns(db); // running twice must be harmless
  return db;
}
const addSend = (db, tok) => db.prepare("INSERT INTO email_log(to_addr,subject,status,created_at,open_token) VALUES('a@x.test','Quote','sent','2026-12-01',?)").run(tok);
const row = (db, tok) => db.prepare('SELECT opened_at, open_count, human_opened_at, human_open_count FROM email_log WHERE open_token=?').get(tok);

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
    assert(html.includes('https://brightclean.net/t/o/' + a + '.gif'), 'pixel URL wrong');
    assert(html.includes('width="1" height="1"'), 'pixel is not 1x1');
  });

  await check('a scanner load is counted but is not a human open', () => {
    const db = fixture(); const tok = ET.newToken(); addSend(db, tok);
    ET.recordOpen(db, tok, SCAN, '2026-12-15T05:09:24Z');
    const r = row(db, tok);
    assert(r.open_count === 1, 'load not counted');
    assert(r.human_opened_at === null && r.human_open_count === 0, 'scanner load counted as a human open');
    assert(ET.openLabel(r).startsWith('Only automatic loads'), 'label does not say it is a scanner: ' + ET.openLabel(r));
  });

  await check('a real browser load is the human open, and the first one is kept', () => {
    const db = fixture(); const tok = ET.newToken(); addSend(db, tok);
    ET.recordOpen(db, tok, SCAN, '2026-12-15T05:09:24Z');
    ET.recordOpen(db, tok, HUMAN, '2026-12-15T09:00:00Z');
    ET.recordOpen(db, tok, HUMAN, '2026-12-16T09:00:00Z');
    const r = row(db, tok);
    assert(r.open_count === 3, 'expected 3 loads, got ' + r.open_count);
    assert(r.human_opened_at === '2026-12-15T09:00:00Z', 'human open time wrong: ' + r.human_opened_at);
    assert(r.human_open_count === 2, 'expected 2 human loads, got ' + r.human_open_count);
    assert(ET.openLabel(r) === 'Opened by recipient (2 times)', 'label: ' + ET.openLabel(r));
  });

  await check('unknown and malformed tokens change nothing', () => {
    const db = fixture(); const tok = ET.newToken(); addSend(db, tok);
    assert(ET.recordOpen(db, ET.newToken(), HUMAN) === false, 'unknown token matched');
    assert(ET.recordOpen(db, "x' OR '1'='1", HUMAN) === false, 'malformed token accepted');
    assert(db.prepare('SELECT COUNT(*) n FROM email_log WHERE opened_at IS NOT NULL').get().n === 0, 'an open was recorded for a bad token');
  });

  await check('an email not yet loaded has no label', () => {
    assert(ET.openLabel({ opened_at: null }) === null, 'unopened email got a label');
  });

  await check('the image route always answers with a GIF and records the load', () => {
    const db = fixture(); const tok = ET.newToken(); addSend(db, tok);
    let handler = null;
    ET.mount({ get: (path, fn) => { handler = fn; } }, { db });
    let headers = {}, sent = null;
    const res = { set: h => { headers = h; }, end: b => { sent = b; } };
    handler({ params: { file: tok + '.gif' }, headers: { 'user-agent': HUMAN } }, res);
    assert(headers['Content-Type'] === 'image/gif', 'not served as a GIF');
    assert(headers['Cache-Control'].includes('no-store'), 'image may be cached, so opens would be missed');
    assert(Buffer.isBuffer(sent) && sent.equals(ET.GIF), 'response is not the GIF');
    assert(row(db, tok).human_open_count === 1, 'human load not recorded from the route');
    handler({ params: { file: ET.newToken() + '.gif' }, headers: {} }, res);
    assert(sent.equals(ET.GIF), 'unknown token did not get the GIF');
  });

  const failed = results.filter(r => r === 'FAIL').length;
  console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

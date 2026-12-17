/* Lead follow-up: after an introduction email with no reply for 5 days, ONE follow-up draft waits for the owner. Replied, won, lost, archived, too-new and already-drafted leads are skipped. Uses an in-memory database. */
const Database = require('better-sqlite3');
const mountReplyDrafts = require('../reply-drafts');
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' — ' + e.message); } }
const DAY = 864e5, NOW = Date.parse('2026-12-20T15:00:00Z');
function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT);
    CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, subject TEXT, preview TEXT, received_at TEXT);`);
  const mod = mountReplyDrafts({ get() {}, post() {} }, { db, auth: (q, s, n) => n(), logAction() {}, getMailer: () => null });
  return { db, mod };
}
const sentAt = days => new Date(NOW - days * DAY).toISOString();
function addLead(db, id, over = {}) { db.prepare('INSERT INTO leads(id,contact_name,company,email,status) VALUES(?,?,?,?,?)').run(id, over.name || 'Pat Lee', over.company || 'Oak Dental', over.email || `pat${id}@oak.test`, over.status || 'Contacted'); }
function intro(db, leadId, days) { db.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES('admin','sent introduction email','lead',?,'Intro',?)").run(leadId, sentAt(days)); }

(async () => {
  await check('no reply after 5 days: one follow-up draft waits, nothing is sent', async () => {
    const { db, mod } = setup(); addLead(db, 1); intro(db, 1, 6);
    const n = mod.scanLeadFollowups(NOW);
    const d = db.prepare("SELECT to_addr, body, status, reason FROM reply_drafts WHERE lead_id=1").get();
    assert(n === 1 && d && d.status === 'Waiting' && d.to_addr === 'pat1@oak.test' && /Hi Pat/.test(d.body) && d.reason === 'lead follow-up', JSON.stringify({ n, d }));
    return 'one draft waiting';
  });
  await check('a follow-up is not made before 5 days have passed', async () => {
    const { db, mod } = setup(); addLead(db, 2); intro(db, 2, 3);
    assert(mod.scanLeadFollowups(NOW) === 0 && db.prepare('SELECT COUNT(*) n FROM reply_drafts').get().n === 0, 'too early');
  });
  await check('a lead who replied gets no follow-up', async () => {
    const { db, mod } = setup(); addLead(db, 3); intro(db, 3, 7);
    db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,received_at) VALUES('x','PAT3@oak.test',?)").run(sentAt(2));
    assert(mod.scanLeadFollowups(NOW) === 0, 'replied lead was followed up');
  });
  await check('won, lost and archived leads get no follow-up', async () => {
    const { db, mod } = setup();
    for (const [i, s] of [[4, 'Won'], [5, 'Lost'], [6, 'Archived']]) { addLead(db, i, { status: s }); intro(db, i, 9); }
    assert(mod.scanLeadFollowups(NOW) === 0, 'closed lead was followed up');
  });
  await check('a lead gets only one follow-up draft, however often the scan runs', async () => {
    const { db, mod } = setup(); addLead(db, 7); intro(db, 7, 8);
    mod.scanLeadFollowups(NOW); mod.scanLeadFollowups(NOW + DAY);
    assert(db.prepare("SELECT COUNT(*) n FROM reply_drafts WHERE lead_id=7").get().n === 1, 'duplicate follow-up');
  });
  await check('the follow-up never mentions a price', async () => {
    const { db, mod } = setup(); addLead(db, 8); intro(db, 8, 6); mod.scanLeadFollowups(NOW);
    const b = db.prepare("SELECT body FROM reply_drafts WHERE lead_id=8").get().body;
    assert(!/\$|\bper\b|\bcost\b|\bprice\b/i.test(b), b);
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();

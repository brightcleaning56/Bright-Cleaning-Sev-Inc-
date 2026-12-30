// Email Center: deleted emails stay deleted, and automated or notification mail has its own category.
// Run: node tests/email-delete-automated-test.js
const assert = require('assert');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, error TEXT, created_at TEXT, sent_by TEXT, provider_id TEXT, delivered_at TEXT, bounced_at TEXT, bounce_reason TEXT, opened_at TEXT, open_count INTEGER DEFAULT 0, human_opened_at TEXT, human_open_count INTEGER DEFAULT 0);
  CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT, from_addr TEXT, from_name TEXT, subject TEXT, preview TEXT, received_at TEXT, lead_id INTEGER, customer_id INTEGER, conversation_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT);
  CREATE TABLE sent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE NOT NULL, to_addr TEXT, to_name TEXT, subject TEXT, preview TEXT, sent_at TEXT, conversation_id TEXT, lead_id INTEGER, customer_id INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT, lead_id INTEGER);
`);
require(path.join(root, 'mail-triage.js')).ensureColumns(db);

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes[p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
require(path.join(root, 'emailcenter.js'))(app, { db, auth: (req, res, next) => next && next(), getMailer: () => null });

const center = () => { let out = null; routes['/api/admin/email-center']({}, { json: d => { out = d; } }); return out; };
const detail = key => { let res = null; routes['/api/admin/email-center/:key']({ params: { key }, user: { email: 'owner@brightclean.net' } }, { json: d => { res = { status: 200, ...d }; }, status: s => ({ json: d => { res = { status: s, ...d }; } }) }); return res; };
const del = async key => { let res = null; await routes['POST /api/admin/email-center/:key/delete']({ params: { key }, user: { email: 'owner@brightclean.net' }, body: {} }, { json: d => { res = { status: 200, ...d }; }, status: s => ({ json: d => { res = { status: s, ...d }; } }) }); return res; };
const keys = () => center().messages.map(m => m.key);

let pass = 0;
const check = async (name, fn) => { await fn(); pass++; console.log("PASS", name); };
const INBOX_OK = "2026-12-30T12:00:00Z";
const ins = (from, subject, triage, at = INBOX_OK) => db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at,triage) VALUES(?,?,?,?,?,?,?,?)")
  .run("g" + Math.random(), from, "Sender", subject, "preview", at, at, triage).lastInsertRowid;

(async () => {
  // 1. Automated inbound mail is in its own category, never in the Inbox or as needing a reply.
  const vendorNotice = ins("no-reply@vendor.test", "Your account notice", "automated");
  const person = ins("jane@customer.test", "Question about a clean", "person");
  await check("automated inbound mail is Automated & notifications, not Inbox or Needs reply", () => {
    const c = center();
    const row = c.messages.find(m => m.key === "in-" + vendorNotice);
    assert.ok(row, "automated mail is visible in the list");
    assert.strictEqual(row.category, "Automated & notifications");
    assert.strictEqual(row.reply, "Automated");
    assert.strictEqual(c.counts["Automated & notifications"], 1);
    assert.strictEqual(c.counts["Inbox"], 1, "Inbox counts only the person");
    assert.strictEqual(c.counts["Needs reply"], 1, "only the person needs a reply");
    assert.strictEqual(c.messages.find(m => m.key === "in-" + person).category, "Other");
  });

  // 2. Notices the system sends to our own address stay Internal (existing rule). Only machine mail from outside is Automated.
  const notice = db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES(?,?,?,?,?,?)")
    .run("info@brightclean.net", "Inbox Summary – Draft Reply to Tim Fung", "summary", "sent", "2026-12-30T12:15:00Z", "pn1").lastInsertRowid;
  await check("system notices to our own address stay Internal", () => {
    const c = center();
    assert.strictEqual(c.messages.find(m => m.key === "out-" + notice).category, "Internal");
    assert.strictEqual(c.counts["Automated & notifications"], 1, "only the vendor notice is automated");
  });

  // 3. A deleted email does not come back: not in the list, and not opened by its link.
  const mail = db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES(?,?,?,?,?,?)")
    .run("jane@customer.test", "Your estimate", "full text", "sent", "2026-12-29T09:00:00Z", "pn2").lastInsertRowid;
  await check("a deleted system send is hidden from the list and cannot be opened", async () => {
    const d = await del("out-" + mail);
    assert.strictEqual(d.status, 200, "delete succeeds");
    assert.ok(!keys().includes("out-" + mail), "deleted email is not in the list");
    assert.strictEqual(detail("out-" + mail).status, 404, "deleted email cannot be opened by its link");
  });

  // 4. One send held twice (system record and Outlook Sent Items copy): deleting one hides both.
  const sysCopy = db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES(?,?,?,?,?,?)")
    .run("bob@customer.test", "Schedule confirmed", "text", "sent", "2026-12-29T10:00:00Z", "pn3").lastInsertRowid;
  const outlookCopy = db.prepare("INSERT INTO sent_messages(graph_id,to_addr,subject,preview,sent_at,created_at) VALUES(?,?,?,?,?,?)")
    .run("gs-twin", "bob@customer.test", "Schedule confirmed", "text", "2026-12-29T10:01:00Z", "2026-12-29T10:01:00Z").lastInsertRowid;
  await check("deleting one copy of a send hides its twin too", async () => {
    const before = keys();
    assert.ok(before.includes("out-" + sysCopy), "system copy is listed before the delete");
    assert.ok(!before.includes("osent-" + outlookCopy), "the duplicate Outlook copy is not listed separately");
    const r = await del("out-" + sysCopy);
    assert.strictEqual(r.status, 200);
    assert.ok(!keys().includes("out-" + sysCopy), "system copy is gone");
    assert.strictEqual(detail("osent-" + outlookCopy).status, 404, "Outlook copy of the same send is hidden too");
  });

  // 5. A send logged twice by the system (retry or double click): deleting one copy hides every copy of that send.
  const dupA = db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES(?,?,?,?,?,?)")
    .run("carol@customer.test", "Quote ready", "text", "sent", "2026-12-29T11:00:00Z", "pn4").lastInsertRowid;
  const dupB = db.prepare("INSERT INTO email_log(to_addr,subject,body,status,created_at,provider_id) VALUES(?,?,?,?,?,?)")
    .run("carol@customer.test", "Quote ready", "text", "sent", "2026-12-29T11:00:30Z", "pn5").lastInsertRowid;
  await check("deleting one copy of a send logged twice hides the other copy too", async () => {
    assert.ok(keys().includes("out-" + dupB), "second copy is listed before the delete");
    const r = await del("out-" + dupA);
    assert.strictEqual(r.status, 200);
    assert.ok(!keys().includes("out-" + dupA), "deleted copy is gone");
    assert.ok(!keys().includes("out-" + dupB), "the duplicate copy is hidden too");
  });

  console.log("\n" + pass + " passed");
})().catch(err => { console.error("FAIL", err.stack || err.message); process.exit(1); });

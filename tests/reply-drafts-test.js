/* Reply drafts: a draft is written for a known customer or lead, never for prices or complaints, nothing is sent until approved, and dismissed drafts are never sent. Uses fake AI, mailer and app. */
const Database = require('better-sqlite3');
const mountReplyDrafts = require('../reply-drafts');
const results = []; const assert = (c, m) => { if (!c) throw new Error(m); };
async function check(name, fn) { try { const ev = await fn(); results.push({ name, status: 'PASS' }); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); } catch (e) { results.push({ name, status: 'FAIL' }); console.log('FAIL  ' + name + ' — ' + e.message); } }

const GOOD = 'Thanks for your message, Dana. A team member will follow up with you soon. You can also reply here or call us at +1 (515) 303-3024.';
function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);`);
  const routes = {}; const app = { get: (p, ...h) => { routes['GET ' + p] = h.pop(); }, post: (p, ...h) => { routes['POST ' + p] = h.pop(); } };
  const sent = [];
  const mailer = { sendMail: async m => { sent.push(m); return { ok: true }; } };
  const mod = mountReplyDrafts(app, { db, auth: (req, res, next) => next(), logAction: () => {}, getMailer: () => mailer });
  return { db, routes, sent, mod, aiText: { v: GOOD } };
}
const msg = (over = {}) => ({ from_addr: 'dana@ridge.test', from_name: 'Dana Ruiz', subject: 'Question about Tuesday cleaning', preview: 'Hi, can you confirm the access code for the lobby door? Thanks.', customer_id: 7, lead_id: null, ...over });
const fakeRes = () => { const r = { code: 200, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };

(async () => {
  await check('a known customer gets a draft waiting for approval, and nothing is sent', async () => {
    const { db, sent, mod, aiText } = setup();
    const r = await mod.draftFor({ graphId: 'g1', aiCall: async () => aiText.v, msg: msg() });
    const row = db.prepare("SELECT status, to_addr, subject FROM reply_drafts WHERE graph_id='g1'").get();
    assert(r.drafted && row && row.status === 'Waiting' && row.to_addr === 'dana@ridge.test' && row.subject === 'Re: Question about Tuesday cleaning', JSON.stringify(row));
    assert(sent.length === 0, 'something was sent before approval');
    return 'waiting, nothing sent';
  });
  await check('a lead (not yet a customer) also gets a draft', async () => {
    const { db, mod } = setup();
    const r = await mod.draftFor({ graphId: 'g2', aiCall: async () => GOOD, msg: msg({ customer_id: null, lead_id: 42 }) });
    assert(r.drafted && db.prepare("SELECT lead_id FROM reply_drafts WHERE graph_id='g2'").get().lead_id === 42, JSON.stringify(r));
  });
  await check('an unlinked sender gets no draft', async () => {
    const { mod } = setup();
    const r = await mod.draftFor({ graphId: 'g3', aiCall: async () => GOOD, msg: msg({ customer_id: null, lead_id: null }) });
    assert(!r.drafted && /not linked/.test(r.reason), JSON.stringify(r));
  });
  await check('price, scheduling, complaint and money messages never get a draft', async () => {
    const { mod } = setup();
    const cases = ['How much would a final clean cost?', 'Can we reschedule Tuesday?', 'I want a refund, the floors were damaged', 'Please send the contract'];
    let i = 0;
    for (const preview of cases) { const r = await mod.draftFor({ graphId: 'p' + i++, aiCall: async () => GOOD, msg: msg({ subject: 'Hello', preview }) }); assert(!r.drafted, preview + ' -> ' + JSON.stringify(r)); }
  });
  await check('a draft that names a price is not stored', async () => {
    const { db, mod } = setup();
    const r = await mod.draftFor({ graphId: 'g5', aiCall: async () => 'That will be $250 for the visit, and we can book it soon, thanks.', msg: msg() });
    assert(!r.drafted && db.prepare("SELECT COUNT(*) n FROM reply_drafts").get().n === 0, JSON.stringify(r));
  });
  await check('the same email is not drafted twice', async () => {
    const { mod, aiText } = setup();
    await mod.draftFor({ graphId: 'g6', aiCall: async () => aiText.v, msg: msg() });
    const again = await mod.draftFor({ graphId: 'g6', aiCall: async () => aiText.v, msg: msg() });
    assert(!again.drafted && /already/.test(again.reason), JSON.stringify(again));
  });
  await check('approve sends the edited text once, marks it Sent, and cannot send twice', async () => {
    const { db, routes, sent, mod, aiText } = setup();
    await mod.draftFor({ graphId: 'g7', aiCall: async () => aiText.v, msg: msg() });
    const id = db.prepare("SELECT id FROM reply_drafts WHERE graph_id='g7'").get().id;
    const edited = 'Thanks for writing, Dana. We will have someone call you back today to help with the access code.';
    const res = fakeRes(); await routes['POST /api/admin/reply-drafts/:id/send']({ params: { id: String(id) }, body: { body: edited }, user: { email: 'owner@x' } }, res);
    assert(res.code === 200 && sent.length === 1 && sent[0].text.startsWith(edited) && sent[0].to === 'dana@ridge.test', JSON.stringify({ code: res.code, sent: sent.length }));
    const again = fakeRes(); await routes['POST /api/admin/reply-drafts/:id/send']({ params: { id: String(id) }, body: {}, user: {} }, again);
    assert(again.code === 409 && sent.length === 1, 'sent twice');
    return 'one send, edited text used';
  });
  await check('approve refuses a reply that mentions a price', async () => {
    const { db, routes, sent, mod, aiText } = setup();
    await mod.draftFor({ graphId: 'g8', aiCall: async () => aiText.v, msg: msg() });
    const id = db.prepare("SELECT id FROM reply_drafts WHERE graph_id='g8'").get().id;
    const res = fakeRes(); await routes['POST /api/admin/reply-drafts/:id/send']({ params: { id: String(id) }, body: { body: 'We can do it for $300, thank you for writing to us.' }, user: {} }, res);
    assert(res.code === 400 && sent.length === 0, JSON.stringify(res.code));
  });
  await check('a dismissed draft cannot be sent', async () => {
    const { db, routes, sent, mod, aiText } = setup();
    await mod.draftFor({ graphId: 'g9', aiCall: async () => aiText.v, msg: msg() });
    const id = db.prepare("SELECT id FROM reply_drafts WHERE graph_id='g9'").get().id;
    await routes['POST /api/admin/reply-drafts/:id/dismiss']({ params: { id: String(id) }, user: {} }, fakeRes());
    const res = fakeRes(); await routes['POST /api/admin/reply-drafts/:id/send']({ params: { id: String(id) }, body: {}, user: {} }, res);
    assert(res.code === 409 && sent.length === 0, JSON.stringify(res.code));
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();

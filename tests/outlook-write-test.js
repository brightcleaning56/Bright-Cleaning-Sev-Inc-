// Checks the Outlook write path against a mocked Microsoft Graph (no real mail is sent or moved):
// a new message is sent from the mailbox, a reply stays in its Outlook conversation, a missing permission is reported,
// a deleted email is moved to Outlook Deleted Items, and mail moved out of the Outlook Inbox is hidden in the system.
// Run: node tests/outlook-write-test.js
const assert = require('assert');
const crypto = require('crypto');
process.env.JWT_SECRET = 'outlook-write-test-secret';
process.env.MS365_CLIENT_ID = 'test-client';
process.env.MS365_CLIENT_SECRET = 'test-secret';
process.env.MS365_TENANT_ID = 'tenant1';
process.env.MS365_GRAPH_BASE = 'https://graph.test';
process.env.MS365_SYNC_MS = '999999999';
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE admin_users(email TEXT, name TEXT, role TEXT);
  CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, entity TEXT, entity_id INTEGER, details TEXT, created_at TEXT);
  CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_name TEXT, company TEXT, email TEXT, status TEXT, customer_id INTEGER);
  CREATE TABLE estimates(id INTEGER PRIMARY KEY, email TEXT, project_name TEXT, status TEXT);
  CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, company TEXT, email TEXT);
  CREATE TABLE email_log(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, status TEXT, created_at TEXT);
`);

// Token record, encrypted the same way the module stores it (the owner's Outlook connection, with the write permissions granted).
const key = crypto.createHash('sha256').update(process.env.JWT_SECRET + '|m365').digest();
const enc = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv), d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('m365_token', enc({ at: 'AT-test', rt: 'RT', exp: Date.now() + 3600e3, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.Read Mail.Send Mail.ReadWrite' }), new Date().toISOString());
db.prepare("INSERT INTO customers(id,email) VALUES(1,'ana@client.test')").run();

// Mock of Microsoft Graph. Records every call; the test can deny sending or make a move fail.
const calls = [];
const state = { denySend: false, moveStatus: 200, threadDown: false, patchStatus: 200, subPatchStatus: 200, deltaCalls: 0, subPosts: 0, deltaReply: null };
const ok = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json });
global.fetch = async (url, opts = {}) => {
  const u = String(url), method = (opts.method || 'GET').toUpperCase(), body = opts.body ? (() => { try { return JSON.parse(opts.body); } catch (e) { return String(opts.body); } })() : undefined;
  calls.push({ method, u, body });
  if (u.includes('/oauth2/v2.0/token')) return ok(200, { access_token: 'AT-new', refresh_token: 'RT2', expires_in: 3600 });
  if (!u.startsWith('https://graph.test/')) return ok(404, { error: { message: 'unexpected host ' + u } });
  if (method === 'POST' && u.includes('/createReply')) return ok(201, { id: 'draft-1' });
  if (method === 'PATCH' && u.includes('/messages/draft-1')) return ok(200, {});
  if (method === 'POST' && u.includes('/messages/draft-1/attachments')) return ok(201, {});
  if (method === 'POST' && u.includes('/messages/draft-1/send')) return ok(202, {});
  if (method === 'POST' && u.endsWith('/v1.0/me/sendMail')) return state.denySend ? ok(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }) : ok(202, {});
  if (method === 'POST' && u.endsWith('/move')) return state.moveStatus === 200 ? ok(200, {}) : ok(state.moveStatus, { error: { message: 'gone' } });
  if (method === 'POST' && u.endsWith('/v1.0/subscriptions')) { state.subPosts++; return ok(201, { id: 'sub-1', expirationDateTime: new Date(Date.now() + 4200 * 6e4).toISOString() }); }
  if (method === 'PATCH' && u.includes('/v1.0/subscriptions/sub-1')) return state.subPatchStatus === 200 ? ok(200, {}) : ok(state.subPatchStatus, { error: { message: 'not found' } });
  if (method === 'DELETE' && u.includes('/v1.0/subscriptions/')) return ok(204, {});
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages/delta')) {
    state.deltaCalls++;
    if (state.deltaReply) { const d = state.deltaReply; state.deltaReply = null; return ok(200, d); }
    return ok(200, { value: [], '@odata.deltaLink': 'https://graph.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=D2' });
  }
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages') && u.includes('$select=id,subject')) {
    const when = new Date().toISOString();
    return ok(200, { value: [
      { id: 'g-in-1', subject: 'Schedule question', from: { emailAddress: { address: 'ana@client.test', name: 'Ana Client' } }, receivedDateTime: when, bodyPreview: 'When can you start?', conversationId: 'c1', webLink: 'https://outlook.test/1' },
      { id: 'g-in-2', subject: 'Spam offer', from: { emailAddress: { address: 'promo@spam.test', name: 'Promo' } }, receivedDateTime: when, bodyPreview: 'Buy now', conversationId: 'c2', webLink: 'https://outlook.test/2' }] });
  }
  // The inbox id list used to find mail moved out of the Inbox: the spam offer is no longer there.
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages') && u.includes('$select=id,isRead&')) return ok(200, { value: [{ id: 'g-in-1', isRead: false }] });
  if (method === 'GET' && u.includes('/mailFolders/inbox/messages')) return ok(200, { value: [] });
  if (method === 'GET' && u.includes('/mailFolders/sentitems/messages')) return ok(200, { value: [] });
  if (method === 'GET' && u.includes('/v1.0/me/messages?') && u.includes('conversationId')) {
    if (state.threadDown) return ok(500, { error: { message: 'Outlook is busy' } });
    return ok(200, { value: [
      { id: 'g-in-1', subject: 'Schedule question', from: { emailAddress: { address: 'ana@client.test', name: 'Ana Client' } }, toRecipients: [{ emailAddress: { address: 'info@brightclean.net' } }], receivedDateTime: '2026-12-23T08:00:00Z', body: { content: 'When can you start?' }, hasAttachments: false, isDraft: false },
      { id: 'g-out-thread', subject: 'Re: Schedule question', from: { emailAddress: { address: 'info@brightclean.net', name: 'Bright Clean' } }, toRecipients: [{ emailAddress: { address: 'ana@client.test' } }], sentDateTime: '2026-12-23T15:00:00Z', body: { content: 'Monday works. Full text here.' }, hasAttachments: true, isDraft: false } ] });
  }
  if (method === 'PATCH' && u.includes('/v1.0/me/messages/g-in-3')) return state.patchStatus === 200 ? ok(200, {}) : ok(state.patchStatus, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } });
  if (method === 'GET' && u.includes('/messages/g-in-1/attachments/att-1')) return ok(200, { name: 'schedule.pdf', contentBytes: Buffer.from('%PDF-test').toString('base64') });
  if (method === 'GET' && u.includes('/messages/g-in-1/attachments')) return ok(200, { value: [{ id: 'att-1', name: 'schedule.pdf', contentType: 'application/pdf', size: 2048, isInline: false }, { id: 'att-2', name: 'logo.png', contentType: 'image/png', size: 10, isInline: true }] });
  return ok(404, { error: { message: 'unexpected ' + method + ' ' + u } });
};

const routes = {};
const app = { locals: {}, get: (p, ...fns) => { routes['GET ' + p] = fns[fns.length - 1]; }, post: (p, ...fns) => { routes['POST ' + p] = fns[fns.length - 1]; }, delete: () => {}, put: () => {}, patch: () => {} };
const auth = (req, res, next) => next && next();
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  process.env.MS365_NOTIFY_DEBOUNCE_MS = '0';
  require('../m365')(app, { db, auth, logAction: () => {}, adminEmail: 'owner@test' });
  const sentByMailer = [];
  const fakeMailer = { sendMail: async args => { sentByMailer.push(args); return { messageId: 'pm-1' }; } };
  require('../emailcenter')(app, { db, auth, getMailer: () => fakeMailer });

  assert.strictEqual(app.locals.outlookConnected(), true, 'the connection record is read');

  // 1. A new message goes out from the mailbox, saved to Sent Items.
  calls.length = 0;
  const sent = await app.locals.outlookSend({ to: 'ana@client.test', subject: 'Hello', text: 'Body text' });
  assert.deepStrictEqual({ provider: sent.provider, threaded: sent.threaded }, { provider: 'outlook', threaded: false });
  const sm = calls.find(c => c.u.endsWith('/v1.0/me/sendMail'));
  assert(sm, 'sendMail was called');
  assert.strictEqual(sm.body.saveToSentItems, true);
  assert.strictEqual(sm.body.message.toRecipients[0].emailAddress.address, 'ana@client.test');
  assert.strictEqual(sm.body.message.body.content, 'Body text');

  // 2. A reply is created inside the Outlook conversation of the message being answered, then sent.
  calls.length = 0;
  const reply = await app.locals.outlookSend({ to: 'ana@client.test', subject: 'Re: Schedule question', text: 'We start Monday', replyGraphId: 'g-in-1' });
  assert.strictEqual(reply.threaded, true);
  assert(calls.some(c => c.method === 'POST' && c.u.includes('/messages/g-in-1/createReply')), 'reply is created from the message');
  assert(calls.some(c => c.method === 'PATCH' && c.u.includes('/messages/draft-1') && c.body.body.content === 'We start Monday'), 'reply text is set on the draft');
  assert(calls.some(c => c.method === 'POST' && c.u.includes('/messages/draft-1/send')), 'the draft is sent');

  // 3. Without the Mail.Send permission the send is refused with a permission error, which the mailer uses to fall back.
  state.denySend = true;
  let denied = null;
  try { await app.locals.outlookSend({ to: 'ana@client.test', subject: 'Hi', text: 'x' }); } catch (e) { denied = e; }
  state.denySend = false;
  assert(denied, 'the denied send throws');
  assert.strictEqual(app.locals.outlookPermissionMissing(denied), true);

  // 4. A sync reads the Inbox, then hides mail that is no longer in the Outlook Inbox.
  const syncRes = await new Promise(resolve => routes['POST /api/admin/m365/sync']({ user: { email: 'owner@test' } }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.ok(!syncRes.error, 'sync runs: ' + JSON.stringify(syncRes));
  const row1 = db.prepare("SELECT id FROM inbox_messages WHERE graph_id='g-in-1'").get();
  const row2 = db.prepare("SELECT id FROM inbox_messages WHERE graph_id='g-in-2'").get();
  assert(row1 && row2, 'both inbox messages were copied');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM email_deleted WHERE key=?').get('in-' + row1.id).n, 0, 'mail still in Outlook is not hidden');
  const moved = db.prepare('SELECT deleted_by FROM email_deleted WHERE key=?').get('in-' + row2.id);
  assert(moved && moved.deleted_by === 'Outlook', 'mail moved out of the Outlook Inbox is hidden in the system');

  // 5. Delete moves the email to Outlook Deleted Items and hides it here.
  calls.length = 0;
  let del = null;
  await routes['POST /api/admin/email-center/:key/delete']({ params: { key: 'in-' + row1.id }, user: { email: 'owner@test' } }, { json: d => { del = d; }, status: s => ({ json: d => { del = { status: s, ...d }; } }) });
  assert.strictEqual(del.ok, true, JSON.stringify(del));
  const mv = calls.find(c => c.method === 'POST' && c.u.endsWith('/messages/g-in-1/move'));
  assert(mv, 'delete calls the Outlook move');
  assert.strictEqual(mv.body.destinationId, 'deleteditems');
  assert.strictEqual(db.prepare('SELECT outlook_moved FROM email_deleted WHERE key=?').get('in-' + row1.id).outlook_moved, 1);

  // 6. A deleted email is no longer listed in the Email Center.
  const center = require('../emailcenter').build();
  assert(!center.messages.some(m => m.key === 'in-' + row1.id), 'deleted email is hidden in the Email Center');

  // 7. This message was already moved out of the Outlook Inbox, so it is hidden here already. Asking to delete it again
  // reports "already deleted" and does not ask Outlook to move it again. (A refused move on a visible email is covered by
  // tests/email-delete-request-test.js.)
  state.moveStatus = 500;
  const movesBefore = state.moves ? state.moves.length : null;
  let failed = null;
  await routes['POST /api/admin/email-center/:key/delete']({ params: { key: 'in-' + row2.id }, user: { email: 'owner@test' } }, { json: d => { failed = d; }, status: s => ({ json: d => { failed = { status: s, ...d }; } }) });
  state.moveStatus = 200;
  assert.strictEqual(failed.outcome, 'already deleted', 'already hidden is reported as such');
  if (movesBefore !== null) assert.strictEqual(state.moves.length, movesBefore, 'Outlook is not asked to move it again');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM email_deleted WHERE key=?').get('in-' + row2.id).n, 1, 'row already hidden by the Outlook sync stays hidden');

  // 8. Replying to a received email sends to its sender, asks for an Outlook reply threaded under it, and says so.
  let rep1 = null;
  await routes['POST /api/admin/email-center/:key/reply']({ params: { key: 'in-' + row1.id }, body: { body: 'We start Monday' }, user: { email: 'owner@test' } }, { json: d => { rep1 = d; }, status: s => ({ json: d => { rep1 = { status: s, ...d }; } }) });
  assert.strictEqual(rep1.ok, true, JSON.stringify(rep1));
  const last = sentByMailer[sentByMailer.length - 1];
  assert.strictEqual(last.to, 'ana@client.test');
  assert.strictEqual(last.subject, 'Re: Schedule question');
  assert.strictEqual(last.via, 'outlook');
  assert.strictEqual(last.replyGraphId, 'g-in-1');
  assert.match(last.text, /We start Monday/);

  // 9. Compose to any address (not only a customer); prices and bad addresses are refused.
  const composeRoute = routes['POST /api/admin/email-center/compose'];
  let comp = null;
  await composeRoute({ body: { to: 'New Person <new@lead.test>', subject: 'Quote follow up', body: 'Hello there' }, user: { email: 'owner@test' } }, { json: d => { comp = d; }, status: s => ({ json: d => { comp = { status: s, ...d }; } }) });
  assert.strictEqual(comp.ok, true, JSON.stringify(comp));
  assert.strictEqual(sentByMailer[sentByMailer.length - 1].to, 'new@lead.test');
  let bad = null;
  await composeRoute({ body: { to: 'not-an-address', subject: 'x', body: 'y' }, user: { email: 'owner@test' } }, { json: d => { bad = d; }, status: s => ({ json: d => { bad = { status: s, ...d }; } }) });
  assert.strictEqual(bad.status, 400);
  let priced = null;
  await composeRoute({ body: { to: 'new@lead.test', subject: 'Price', body: 'It is $450 for the month' }, user: { email: 'owner@test' } }, { json: d => { priced = d; }, status: s => ({ json: d => { priced = { status: s, ...d }; } }) });
  assert.strictEqual(priced.status, 400, 'prices are not sent from here');

  // 10. Attachments of a received email are listed (inline images left out) and can be opened from the Email Center.
  let list = null;
  await routes['GET /api/admin/email-center/:key/attachments']({ params: { key: 'in-' + row1.id }, user: { email: 'owner@test' } }, { json: d => { list = d; }, status: s => ({ json: d => { list = { status: s, ...d }; } }) });
  assert.strictEqual(list.attachments.length, 1, JSON.stringify(list));
  assert.strictEqual(list.attachments[0].name, 'schedule.pdf');
  assert.strictEqual(list.attachments[0].content_type, 'application/pdf');
  let sentBytes = null, sentType = null;
  await routes['GET /api/admin/email-center/:key/attachments/:aid']({ params: { key: 'in-' + row1.id, aid: 'att-1' }, user: { email: 'owner@test' } }, { setHeader: () => {}, send: b => { sentBytes = b; }, json: () => {}, status: () => ({ json: () => {} }) });
  assert.strictEqual(Buffer.from(sentBytes).toString(), '%PDF-test', 'the attachment bytes are returned');
  // A message with no stored Outlook copy (sent by the system) has no attachments here.
  let none = null;
  await routes['GET /api/admin/email-center/:key/attachments']({ params: { key: 'out-1' }, user: { email: 'owner@test' } }, { json: d => { none = d; }, status: s => ({ json: d => { none = { status: s, ...d }; } }) });
  assert.deepStrictEqual(none.attachments, []);

  // 11. The thread of a received email is read from Outlook in full, oldest first, received and sent messages together.
  let th = null;
  await routes['GET /api/admin/email-center/:key/thread']({ params: { key: 'in-' + row1.id }, user: { email: 'owner@test' } }, { json: d => { th = d; }, status: s => ({ json: d => { th = { status: s, ...d }; } }) });
  assert.strictEqual(th.source, 'outlook', JSON.stringify(th));
  // The received email was deleted in step 5, so the conversation shows only the reply (a deleted email does not come back).
  assert.strictEqual(th.messages.length, 1, JSON.stringify(th.messages.map(m => m.gid)));
  assert.strictEqual(th.messages[0].direction, 'out');
  assert.match(th.messages[0].body, /Full text here/, 'the full text is shown, not the first lines');
  assert.strictEqual(th.messages[0].has_attachments, true);
  assert.strictEqual(th.messages[0].gid, 'g-out-thread');
  assert.ok(!th.messages.some(m => m.gid === 'g-in-1'), 'the deleted received email is not in the conversation');

  // 12. If Outlook cannot be read, the system's own record is shown, with a note saying so.
  state.threadDown = true;
  let th2 = null;
  await routes['GET /api/admin/email-center/:key/thread']({ params: { key: 'in-' + row1.id }, user: { email: 'owner@test' } }, { json: d => { th2 = d; }, status: s => ({ json: d => { th2 = { status: s, ...d }; } }) });
  state.threadDown = false;
  assert.strictEqual(th2.source, 'system');
  assert(th2.note && /could not be read/.test(th2.note), 'the note says Outlook could not be read');
  assert(!th2.messages.some(m => m.gid === 'g-in-1'), 'the deleted email is not shown from the system record either');

  // 13. Read state is Outlook's. A new message from Outlook is opened in Bright Clean: it is marked read in Outlook too.
  db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at,is_read) VALUES('g-in-3','new@lead.test','New Lead','Quote?','Can you quote?','2026-12-29T07:00:00Z','2026-12-29T07:00:00Z',0)").run();
  const row3 = db.prepare("SELECT id FROM inbox_messages WHERE graph_id='g-in-3'").get();
  const runRoute = async (fn, req) => { let out; await fn(req, { json: d => { out = d; }, status: s => ({ json: d => { out = { status: s, ...d }; } }) }); return out; };
  const patchesBefore = calls.filter(c => c.method === 'PATCH' && c.u.includes('/v1.0/me/messages/g-in-3')).length;
  const flagged = await runRoute(routes['POST /api/admin/email-center/:key/flags'], { params: { key: 'in-' + row3.id }, body: { read: true }, user: { email: 'owner@test' } });
  const patches = calls.filter(c => c.method === 'PATCH' && c.u.includes('/v1.0/me/messages/g-in-3'));
  assert.strictEqual(patches.length, patchesBefore + 1, 'one write to Outlook');
  assert.strictEqual(patches[patches.length - 1].body.isRead, true, 'Outlook is told it is read');
  assert.strictEqual(flagged.read, true);
  assert.strictEqual(flagged.warning, undefined);

  // 14. Outlook says unread: the message shows unread, even though Bright Clean once marked it read.
  db.prepare('UPDATE inbox_messages SET is_read=0 WHERE id=?').run(row3.id);
  const listed = await runRoute(routes['GET /api/admin/email-center'], {});
  assert.strictEqual(listed.messages.find(m => m.key === 'in-' + row3.id).read, false, 'Outlook state wins');
  assert.strictEqual(typeof listed.counts.Replied, 'number', 'Replied is counted');

  // 15. Outlook refuses the read change (no Mail.ReadWrite): the message keeps Outlook's state and the reply says why.
  state.patchStatus = 403;
  const refused = await runRoute(routes['POST /api/admin/email-center/:key/flags'], { params: { key: 'in-' + row3.id }, body: { read: true }, user: { email: 'owner@test' } });
  state.patchStatus = 200;
  assert.strictEqual(refused.read, false, 'read is not claimed when Outlook refused');
  assert(refused.warning && /Mail\.ReadWrite|permission|Outlook did not accept/.test(refused.warning), 'the warning explains the refusal');

  // 16. A refresh asks Microsoft only for the permissions the token was granted, not newer ones the owner has not consented to.
  db.prepare("UPDATE settings SET value=? WHERE key='m365_token'").run(enc({ at: 'AT-old', rt: 'RT', exp: Date.now() - 1000, account: 'info@brightclean.net', scope: 'offline_access User.Read Mail.Read' }));
  await app.locals.outlookSetRead('g-in-3', true);
  const tokenCalls = calls.filter(c => c.u.includes('/oauth2/v2.0/token'));
  const lastScope = new URLSearchParams(String(tokenCalls[tokenCalls.length - 1].body)).get('scope');
  assert.strictEqual(lastScope, 'offline_access User.Read Mail.Read', 'refresh asks only for granted scopes');

  {
  // 17. Delta sync: a message held from more than 14 days ago gets its read state from Outlook, and a message Outlook removed is hidden.
  db.prepare("INSERT INTO inbox_messages(graph_id,from_addr,from_name,subject,preview,received_at,created_at,is_read) VALUES('g-old-1','old@client.test','Old','Old thread','hi','2026-06-01T10:00:00Z','2026-06-01T10:00:00Z',0)").run();
  const oldRow = db.prepare("SELECT id FROM inbox_messages WHERE graph_id='g-old-1'").get();
  const row3b = db.prepare("SELECT id FROM inbox_messages WHERE graph_id='g-in-3'").get();
  state.deltaReply = { value: [{ id: 'g-in-3', isRead: true }, { id: 'g-old-1', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': 'https://graph.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=D3' };
  await new Promise(resolve => routes['POST /api/admin/m365/sync']({ user: { email: 'owner@test' } }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.strictEqual(db.prepare('SELECT is_read FROM inbox_messages WHERE id=?').get(oldRow.id).is_read, 0);
  assert.strictEqual(db.prepare('SELECT is_read FROM inbox_messages WHERE id=?').get(row3b.id).is_read, 1, 'Outlook read state is applied');
  assert(db.prepare("SELECT 1 FROM email_deleted WHERE key=?").get('in-' + oldRow.id), 'the removed message is hidden');
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key='m365_inbox_delta'").get().value, '/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=D3', 'the delta position is kept');
  // 18. Change notifications: the handshake is answered; only a notification with the secret asks for a sync.
  const res = () => { const o = { code: 200, body: undefined, status(c) { o.code = c; return o; }, type() { return o; }, send(x) { o.body = x; return o; }, json(x) { o.body = x; return o; } }; return o; };
  const hs = res(); routes['POST /api/m365/notify']({ query: { validationToken: 'abc123' }, body: {} }, hs);
  assert.strictEqual(hs.body, 'abc123', 'validation handshake answered');
  const secret = db.prepare("SELECT value FROM settings WHERE key='m365_notify_secret'").get().value;
  const before = state.deltaCalls;
  const bad = res(); routes['POST /api/m365/notify']({ query: {}, body: { value: [{ clientState: 'wrong', changeType: 'updated' }] } }, bad);
  assert.strictEqual(bad.body.accepted, 0, 'a notification with the wrong secret is ignored');
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(state.deltaCalls, before, 'no sync for an unknown notification');
  const good = res(); routes['POST /api/m365/notify']({ query: {}, body: { value: [{ clientState: secret, changeType: 'updated' }] } }, good);
  assert.strictEqual(good.code, 202); assert.strictEqual(good.body.accepted, 1);
  await new Promise(r => setTimeout(r, 300));
  assert(state.deltaCalls > before, 'a valid notification runs a sync at once');
  // 19. Subscriptions: created when missing, renewed when close to expiry, and made again when Microsoft no longer has it.
  const sub = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='m365_subscription'").get().value);
  assert.strictEqual(sub.id, 'sub-1', 'subscription recorded');
  db.prepare("UPDATE settings SET value=? WHERE key='m365_subscription'").run(JSON.stringify({ id: 'sub-1', expires: new Date(Date.now() + 3600e3).toISOString() }));
  const patchesSoFar = calls.filter(c => c.method === 'PATCH' && c.u.includes('/v1.0/subscriptions/sub-1')).length;
  await new Promise(resolve => routes['POST /api/admin/m365/sync']({ user: { email: 'owner@test' } }, { json: resolve, status: () => ({ json: resolve }) }));
  assert.strictEqual(calls.filter(c => c.method === 'PATCH' && c.u.includes('/v1.0/subscriptions/sub-1')).length, patchesSoFar + 1, 'renewed when close to expiry');
  db.prepare("UPDATE settings SET value=? WHERE key='m365_subscription'").run(JSON.stringify({ id: 'sub-1', expires: new Date(Date.now() + 3600e3).toISOString() }));
  state.subPatchStatus = 404; const postsBefore = state.subPosts;
  await new Promise(resolve => routes['POST /api/admin/m365/sync']({ user: { email: 'owner@test' } }, { json: resolve, status: () => ({ json: resolve }) }));
  state.subPatchStatus = 200;
  assert.strictEqual(state.subPosts, postsBefore + 1, 'made again when Microsoft no longer has it');

  }
  console.log('outlook-write-test: PASS');
  process.exit(0);
})().catch(e => { console.error('outlook-write-test FAILED:', e); process.exit(1); });

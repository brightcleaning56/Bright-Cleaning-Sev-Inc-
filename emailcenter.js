// Email Center: one list of the emails the system sent and the mail received from the connected Outlook inbox, grouped
// into mailboxes, linked to the customer, lead, proposal or contract they belong to, with delivery and reply status.
// Read-only over email_log and inbox_messages. Drafts and scheduled emails are listed from their own records.
const { openLabel: openLabelOf } = require('./email-tracking');
module.exports = function (app, { db, auth, getMailer }) {
  const low = s => String(s || '').trim().toLowerCase();
  const isAddr = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));
  try { db.exec('ALTER TABLE inbox_messages ADD COLUMN is_read INTEGER'); } catch (e) { /* already there */ }
  // Outlook is the source of truth for read state when it is connected. Otherwise the system's own flag is used.
  const outlookOn = () => !!(app.locals && app.locals.outlookConnected && app.locals.outlookConnected());
  const MAILBOXES = ['All', 'Customer', 'Lead inquiries', 'Other', 'Estimates & proposals', 'Contracts', 'Invoices', 'Sent', 'Failed', 'Awaiting customer', 'Needs reply', 'Completed', 'Internal', 'Automated & notifications', 'Scheduled', 'Drafts', 'Owner mailbox', 'Archived'];
  // Our own company mail (system alerts, notices sent to info@ and staff addresses). It is never a customer reply and never gets a drafted reply.
  const INTERNAL_DOMAINS = ['brightclean.net'];
  const isInternal = s => { const a = low(s); const at = a.lastIndexOf('@'); return at > 0 && INTERNAL_DOMAINS.includes(a.slice(at + 1)); };

  db.exec(`CREATE TABLE IF NOT EXISTS email_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT, to_addr TEXT, subject TEXT, body TEXT, customer_id INTEGER, lead_id INTEGER, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS email_archive(key TEXT PRIMARY KEY, archived_at TEXT NOT NULL, archived_by TEXT);
    CREATE TABLE IF NOT EXISTS email_flags(key TEXT PRIMARY KEY, read_at TEXT, starred INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS email_deleted(key TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, deleted_by TEXT, outlook_moved INTEGER NOT NULL DEFAULT 0);`);
  const who = req => String((req.user && req.user.email) || '');
  for (const col of ['provider_id TEXT', 'delivered_at TEXT', 'bounced_at TEXT', 'bounce_reason TEXT', 'open_token TEXT', 'opened_at TEXT', 'open_count INTEGER DEFAULT 0', 'human_opened_at TEXT', 'human_open_count INTEGER DEFAULT 0']) { try { db.exec('ALTER TABLE email_log ADD COLUMN ' + col); } catch { /* already there */ } }
  const ES = require('./emailsuppress');

  function safe(sql, args = []) { try { return db.prepare(sql).all(...args); } catch { return []; } }

  // Who an address belongs to: a customer, a lead, a proposal, in that order.
  function linkFor(addr, cache) {
    const a = low(addr);
    if (!a) return null;
    if (cache.has(a)) return cache.get(a);
    let link = null;
    const cu = db.prepare('SELECT id, name, company FROM customers WHERE lower(email)=? ORDER BY id LIMIT 1').get(a);
    const ld = db.prepare("SELECT id, contact_name, company, status FROM leads WHERE lower(email)=? ORDER BY id DESC LIMIT 1").get(a);
    const es = db.prepare('SELECT id, project_name, status FROM estimates WHERE lower(email)=? ORDER BY id DESC LIMIT 1').get(a);
    if (cu) {
      link = { type: 'customer', id: cu.id, name: cu.name || cu.company, company: cu.company || '' };
      // Shared address (owner decision, option a): the mail still goes to the lowest-id customer, but the count is shown so staff can see it is shared.
      const shared = db.prepare('SELECT COUNT(*) n FROM customers WHERE lower(email)=?').get(a).n;
      if (shared > 1) link.shared_customers = shared;
    }
    else if (ld) link = { type: 'lead', id: ld.id, name: ld.contact_name || ld.company, company: ld.company || '', status: ld.status };
    if (es) link = { ...(link || {}), proposal_id: es.id, proposal_status: es.status, proposal_name: es.project_name || ('Proposal #' + es.id) };
    cache.set(a, link);
    return link;
  }

  // Category: decided from the subject and the linked records, so each email lands in one mailbox.
  // Automated and notification mail (system notices, no-reply senders, marketing) has its own category. It is visible, and never counted
  // as needing a reply.
  const AUTO = 'Automated & notifications';
  function categoryOf(m) {
    const s = String(m.subject || '');
    if (m.own) return 'Owner mailbox';
    if (m.auto) return AUTO;
    if (m.internal) return 'Internal';
    if (m.link && m.link.proposal_id || /proposal|estimate|\bbid\b/i.test(s)) return 'Estimates & proposals';
    if (/contract|agreement|signature|amendment/i.test(s)) return 'Contracts';
    if (/invoice|payment|receipt|balance/i.test(s)) return 'Invoices';
    // A lead is someone with a lead record (matched by address when the email came in). Anyone else is "Other", never a lead.
    if (m.link && m.link.type === 'lead') return 'Lead inquiries';
    if (m.link && m.link.type === 'customer') return 'Customer';
    return 'Other';
  }

  function build(ownerView) {
    const cache = new Map();
    const sent = safe("SELECT id, to_addr, subject, body, status, error, created_at, sent_by, provider_id, delivered_at, bounced_at, bounce_reason, opened_at, open_count, human_opened_at, human_open_count FROM email_log ORDER BY id DESC LIMIT 5000");
    const inbound = safe("SELECT id, from_addr, from_name, subject, preview, received_at, lead_id, customer_id, conversation_id, is_read, triage_kind FROM " + require('./mail-triage').visibleMail(db) + " ORDER BY id DESC LIMIT 5000");
    // Mail the team sent from Outlook itself (the Outlook Sent Items copy, synced every few minutes). Mail the system sent through
    // the same mailbox is already in email_log, so it is skipped here; the Outlook copy never shows twice.
    const logged = new Set(safe('SELECT provider_id FROM email_log WHERE provider_id IS NOT NULL').map(r => r.provider_id));
    // A send made through Outlook is also logged by the system (same address, same subject, within two hours). That copy is kept.
    const sysSends = safe('SELECT to_addr, subject, created_at FROM email_log WHERE created_at IS NOT NULL').map(r => ({ to: low(r.to_addr), subject: low(r.subject), at: Date.parse(r.created_at) }));
    const alsoLogged = s => sysSends.some(r => r.to === low(s.to_addr) && r.subject === low(s.subject) && Math.abs(r.at - Date.parse(s.sent_at)) < 2 * 36e5);
    const osent = safe('SELECT id, graph_id, to_addr, subject, preview, sent_at FROM sent_messages ORDER BY id DESC LIMIT 5000').filter(s => !logged.has(s.graph_id) && !alsoLogged(s));
    const hiddenKeys = new Set(safe('SELECT key FROM email_deleted').map(r => r.key));
    const suppressed = new Map(safe('SELECT address, reason FROM email_suppression').map(r => [low(r.address), r.reason]));
    const out = sent.map(m => {
      const addr = m.to_addr;
      const bounced = !!m.bounced_at || suppressed.get(low(addr)) === 'bounced';
      const internal = isInternal(addr);
      const replied = !internal && inbound.some(i => low(i.from_addr) === low(addr) && String(i.received_at || '') > String(m.created_at || ''));
      const row = { key: 'out-' + m.id, id: m.id, direction: 'out', source: 'system', at: m.created_at, from: 'Bright Clean', to: addr, internal, subject: m.subject || '(no subject)', status: m.status, delivery: m.status === 'failed' ? 'Failed' : bounced ? 'Bounced' : m.delivered_at ? 'Delivered' : m.provider_id ? 'Accepted by provider' : 'Sent', opened: openLabelOf(m), opened_at: m.human_opened_at || null, scanner_opens: m.opened_at && !m.human_opened_at ? (m.open_count || 1) : 0, reply: internal ? 'Internal' : bounced ? 'Bounced' : replied ? 'Customer replied' : 'No reply yet', sent_by: m.sent_by || 'System' };
      row.link = linkFor(addr, cache);
      row.category = categoryOf(row);
      return row;
    });
    // Every Outlook or Bright Clean send with its conversation, so a reply is matched to the thread it answers.
    const sentAll = safe('SELECT to_addr, conversation_id, sent_at FROM sent_messages ORDER BY id DESC LIMIT 5000');
    const ins = inbound.map(m => {
      const addr = m.from_addr;
      const internal = isInternal(addr);
      // Answered when the team wrote back, from the system or straight from Outlook.
      // A message in a known conversation is answered only by a send in that same conversation (or a system send to the address,
      // which carries no conversation id). Without a conversation id, any send to the address answers it, as before.
      const after = String(m.received_at || '');
      const answered = m.conversation_id
        ? sentAll.some(s => s.conversation_id === m.conversation_id && String(s.sent_at || '') > after)
          || sent.some(s => low(s.to_addr) === low(addr) && String(s.created_at || '') > after)
        : sent.some(s => low(s.to_addr) === low(addr) && String(s.created_at || '') > after)
          || osent.some(s => low(s.to_addr) === low(addr) && String(s.sent_at || '') > after);
      // Automated and marketing mail (triage) is not a request from a person: it is never counted as needing a reply.
      const auto = !!m.triage_kind && m.triage_kind !== 'person';
      const row = { key: 'in-' + m.id, id: m.id, conv: m.conversation_id || ('addr:' + low(addr)), direction: 'in', source: 'mailbox', at: m.received_at, is_read: m.is_read, from: m.from_name || addr, to: 'Bright Clean', internal, auto, subject: m.subject || '(no subject)', preview: m.preview || '', status: 'received', delivery: 'Received', reply: auto ? 'Automated' : internal ? 'Internal' : answered ? 'Answered' : 'Needs reply', sent_by: '' };
      row.link = m.customer_id ? (linkFor(addr, cache) || { type: 'customer', id: m.customer_id }) : m.lead_id ? (linkFor(addr, cache) || { type: 'lead', id: m.lead_id }) : linkFor(addr, cache);
      row.category = categoryOf(row);
      return row;
    });
    const outlookRows = osent.map(s => {
      const addr = s.to_addr;
      const internal = isInternal(addr);
      const replied = !internal && inbound.some(i => low(i.from_addr) === low(addr) && String(i.received_at || '') > String(s.sent_at || ''));
      const row = { key: 'osent-' + s.id, id: s.id, direction: 'out', source: 'outlook', at: s.sent_at, from: 'Bright Clean', to: addr, internal, subject: s.subject || '(no subject)', preview: s.preview || '', status: 'sent', delivery: 'Sent from Outlook', reply: internal ? 'Internal' : replied ? 'Customer replied' : 'No reply yet', sent_by: 'Outlook' };
      row.link = linkFor(addr, cache);
      row.category = categoryOf(row);
      return row;
    });
    // Deleted emails are hidden here (moved to Outlook Deleted Items when Outlook is connected). Nothing is erased.
    // The owner's own mailbox: a read-only copy kept by the Outlook sync. Shown to the owner only, and never counted as company mail.
    const ownRows = ownerView ? safe('SELECT rowid AS rid, from_addr, from_name, subject, preview, received_at, is_read, web_link FROM owner_mail ORDER BY received_at DESC LIMIT 300').map(m => ({ key: 'own-' + m.rid, id: m.rid, direction: 'in', source: 'owner', own: true, at: m.received_at, is_read: !!m.is_read, from: m.from_name || m.from_addr, to: 'Your mailbox', internal: false, subject: m.subject || '(no subject)', preview: m.preview || '', status: 'received', delivery: 'Received', reply: 'Owner mailbox', sent_by: '', link: null, category: 'Owner mailbox', web_link: m.web_link || null })) : [];
    const all = [...out, ...ins, ...outlookRows, ...ownRows].filter(m => !hiddenKeys.has(m.key)).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const arch = new Set(safe('SELECT key FROM email_archive').map(r => r.key));
    const flags = new Map(safe('SELECT key, read_at, starred FROM email_flags').map(r => [r.key, r]));
    for (const m of all) { m.archived = arch.has(m.key); const f = flags.get(m.key); m.read = !!(f && f.read_at); m.starred = !!(f && f.starred); if (m.direction === 'in' && outlookOn() && m.is_read != null) m.read = !!m.is_read; if (m.own) m.read = !!m.is_read; }
    const live = all.filter(m => !m.archived);
    const scheduled = safe("SELECT f.id, f.due_date, f.channel, f.message, f.estimate_id, e.email, e.project_name FROM proposal_followups f LEFT JOIN estimates e ON e.id=f.estimate_id WHERE f.status='Scheduled' AND f.channel='email' ORDER BY f.due_date");
    const drafts = safe('SELECT * FROM email_drafts ORDER BY updated_at DESC LIMIT 200').map(d => ({ key: 'draft-' + d.id, id: d.id, direction: 'out', source: 'draft', at: d.updated_at, from: 'Bright Clean', to: d.to_addr || '', subject: d.subject || '(no subject)', preview: String(d.body || '').slice(0, 160), body: d.body || '', status: 'draft', delivery: 'Draft', reply: '', sent_by: d.created_by || '', link: d.to_addr ? linkFor(d.to_addr, cache) : null, category: 'Drafts', archived: false }));
    const scheduledRows = scheduled.map(f => ({ key: 'sched-' + f.id, id: f.id, direction: 'out', source: 'scheduled', at: f.due_date + 'T00:00:00Z', from: 'Bright Clean', to: f.email || '', subject: 'Follow-up (' + (f.project_name || 'proposal') + ')', preview: f.message, status: 'scheduled', delivery: 'Scheduled for ' + f.due_date, reply: '', sent_by: 'Automatic', link: f.email ? linkFor(f.email, cache) : null, category: 'Scheduled', archived: false }));
    const FAILED_DELIVERY = new Set(['Failed', 'Bounced']);
    const counts = {
      'All': live.filter(m => !m.own).length,
      'Owner mailbox': live.filter(m => m.own).length,
      'Customer': live.filter(m => m.category === 'Customer').length,
      'Lead inquiries': live.filter(m => m.category === 'Lead inquiries').length,
      'Other': live.filter(m => m.category === 'Other').length,
      'Estimates & proposals': live.filter(m => m.category === 'Estimates & proposals').length,
      'Contracts': live.filter(m => m.category === 'Contracts').length,
      'Invoices': live.filter(m => m.category === 'Invoices').length,
      // Sent means sent successfully. A failed or bounced send is Failed, never Sent.
      'Automated & notifications': live.filter(m => m.category === AUTO).length,
      'Sent': live.filter(m => m.direction === 'out' && !m.auto && (m.source === 'system' || m.source === 'outlook') && !FAILED_DELIVERY.has(m.delivery)).length,
      'Failed': live.filter(m => m.direction === 'out' && FAILED_DELIVERY.has(m.delivery)).length,
      // Our outbound mail (not internal) with no reply from the customer yet.
      'Awaiting customer': live.filter(m => m.direction === 'out' && !m.internal && (m.source === 'system' || m.source === 'outlook') && m.reply === 'No reply yet').length,
      // Inbound customer mail that we answered: nothing left to do.
      'Completed': live.filter(m => m.direction === 'in' && !m.internal && !m.own && m.reply === 'Answered').length,
      // One conversation that is waiting for a reply counts once, however many messages it has (Phase 3, item 5).
      'Needs reply': new Set(live.filter(m => m.reply === 'Needs reply').map(m => m.conv || m.key)).size,
      'Internal': live.filter(m => m.internal && !m.auto).length,
      // Inbox is every customer or lead message received, archived or not (archiving hides nothing from the total).
      'Inbox': all.filter(m => m.direction === 'in' && !m.internal && !m.auto && !m.own).length,
      'Scheduled': scheduled.length,
      'Drafts': drafts.length,
      'Replied': live.filter(m => m.direction === 'in' && m.reply === 'Answered').length,
      'Archived': all.filter(m => m.archived).length
    };
    // New = received and not yet opened. Each mailbox shows how many of its received emails are still new, so the count goes down as they are opened.
    const newIn = live.filter(m => m.direction === 'in' && !m.read && !m.own);
    const inBox = {
      'All': () => true, 'Customer': m => m.category === 'Customer', 'Lead inquiries': m => m.category === 'Lead inquiries',
      'Other': m => m.category === 'Other', 'Estimates & proposals': m => m.category === 'Estimates & proposals',
      'Contracts': m => m.category === 'Contracts', 'Invoices': m => m.category === 'Invoices', 'Internal': m => m.internal && !m.auto,
      'Automated & notifications': m => m.category === AUTO,
      'Needs reply': m => m.reply === 'Needs reply', 'Inbox': m => !m.internal && !m.auto && !m.own, 'Owner mailbox': m => !!m.own
    };
    const unread = {};
    // "New" in All means customer, lead and other mail the team has not opened. Our own internal notices are not counted, as in the Inbox tile.
    for (const name of MAILBOXES) unread[name] = inBox[name] ? newIn.filter(m => !m.internal && inBox[name](m)).length : 0;
    unread['Internal'] = newIn.filter(m => m.internal).length;
    return { messages: [...live, ...scheduledRows, ...drafts, ...all.filter(m => m.archived)], counts, unread, mailboxes: MAILBOXES };
  }

  // Only the owner sees the owner's own mailbox (decided by the Outlook module, which knows the owner).
  const isOwnerReq = req => !!(app.locals && app.locals.isOwnerRequest && app.locals.isOwnerRequest(req));
  app.get('/api/admin/email-center', auth, (req, res) => res.json(build(isOwnerReq(req))));
  // Work counts for the email workspace. Read-only: computed from the same rows as the Email Center, never from sample numbers.
  app.get('/api/admin/email-workspace', auth, (req, res) => {
    const c = build(false);
    res.json({ ...require('./email-intent').workspaceCounts(c.messages), awaiting_customer: c.counts['Awaiting customer'], appointment_proposals_open: require('./appointment-proposals').openCount(db) });
  });
  // Appointment proposals from email. Confirming records the team's decision and opens one internal task: no calendar event is written and nothing is sent.
  app.get('/api/admin/appointment-proposals', auth, (req, res) => res.json({ proposals: require('./appointment-proposals').list(db) }));
  app.post('/api/admin/appointment-proposals/:id/decide', auth, (req, res) => {
    try {
      const AP = require('./appointment-proposals');
      const p = AP.decide(db, req.params.id, String((req.body && req.body.action) || ''), who(req));
      // A confirmed proposal gets one internal work item to book the visit. Nothing is written to the calendar or sent.
      // The decision is already saved, so a failure here must not turn into an error that a retry cannot fix.
      if (p.status === 'confirmed') { try { p.work_item_id = AP.createVisitTask(db, p, who(req)); } catch (e) { p.work_item_error = e.message; console.error('visit task failed', e.message); } }
      res.json(p);
    }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Complaints from email: each complaint email becomes one customer issue, on request. Internal only; nothing is sent.
  app.get('/api/admin/email-complaints', auth, (req, res) => res.json({ complaints: require('./email-issue').candidates(db) }));
  app.post('/api/admin/email-complaints/:id/issue', auth, (req, res) => {
    try { const out = require('./email-issue').createFromMessage(db, req.params.id, who(req)); res.status(out.created ? 201 : 200).json(out); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Postmark sends delivery and bounce events here. Set POSTMARK_WEBHOOK_TOKEN in Render and give it to Postmark as the HTTP Basic auth password (never in the URL).
  app.post('/api/webhooks/postmark', (req, res) => {
    const want = process.env.POSTMARK_WEBHOOK_TOKEN || '';
    if (!want) return res.status(503).type('text/plain').send('Postmark events are not set up (POSTMARK_WEBHOOK_TOKEN missing).');
    // Preferred: HTTP Basic auth (the secret travels in the Authorization header, not the URL, so it is not written to access logs).
    const same = (a, b) => a.length === b.length && require('crypto').timingSafeEqual(Buffer.from(a), Buffer.from(b));
    const auth = String(req.headers.authorization || '');
    const basic = /^Basic /i.test(auth) ? Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8') : '';
    const basicPass = basic.includes(':') ? basic.slice(basic.indexOf(':') + 1) : '';
    const okBasic = !!basicPass && same(basicPass, want);
    if (!okBasic) return res.status(403).type('text/plain').send('Forbidden.');
    const b = req.body || {}, id = String(b.MessageID || '');
    const t = new Date().toISOString();
    if (b.RecordType === 'SpamComplaint') { const sa = String(b.Email || b.Recipient || '').toLowerCase(); if (sa) { try { ES.suppress(db, sa, 'spam complaint', 'postmark', 'Marked as spam', 'system'); } catch { /* best effort */ } } }
    if (b.RecordType === 'Delivery' && id) {
      db.prepare('UPDATE email_log SET delivered_at=COALESCE(delivered_at, ?) WHERE provider_id=?').run(String(b.DeliveredAt || t), id);
    } else if (b.RecordType === 'Bounce' && id) {
      const addr = String(b.Email || b.Recipient || '').toLowerCase();
      db.prepare('UPDATE email_log SET bounced_at=COALESCE(bounced_at, ?), bounce_reason=? WHERE provider_id=?').run(String(b.BouncedAt || t), String(b.Description || b.Type || 'bounced').slice(0, 300), id);
      if (addr) { try { ES.suppress(db, addr, 'bounced', 'postmark', String(b.Description || b.Type || 'bounced').slice(0, 300), 'system'); } catch { /* suppression is best effort */ } }
    }
    res.status(200).json({ ok: true });
  });

  // Drafts: saved, edited and discarded here. A draft is sent only when someone presses Send.
  const draftFields = b => {
    const to = String(b.to || '').trim().slice(0, 254), subject = String(b.subject || '').trim().slice(0, 200), body = String(b.body || '').trim().slice(0, 10000);
    return { to, subject, body };
  };
  app.post('/api/admin/email-center/drafts', auth, (req, res) => {
    const f = draftFields(req.body || {});
    if (!f.body) return res.status(400).json({ error: 'Write the email first.' });
    if (f.to && !isAddr(f.to)) return res.status(400).json({ error: 'Enter a valid email address, or leave it blank.' });
    const t = new Date().toISOString();
    const id = db.prepare('INSERT INTO email_drafts(to_addr,subject,body,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(f.to, f.subject, f.body, who(req), t, t).lastInsertRowid;
    res.status(201).json({ ok: true, id });
  });
  app.post('/api/admin/email-center/drafts/:id', auth, (req, res) => {
    const cur = db.prepare('SELECT * FROM email_drafts WHERE id=?').get(Number(req.params.id));
    if (!cur) return res.status(404).json({ error: 'Draft not found.' });
    const f = draftFields(req.body || {});
    if (!f.body) return res.status(400).json({ error: 'Write the email first.' });
    if (f.to && !isAddr(f.to)) return res.status(400).json({ error: 'Enter a valid email address, or leave it blank.' });
    db.prepare('UPDATE email_drafts SET to_addr=?, subject=?, body=?, updated_at=? WHERE id=?').run(f.to, f.subject, f.body, new Date().toISOString(), cur.id);
    res.json({ ok: true });
  });
  app.delete('/api/admin/email-center/drafts/:id', auth, (req, res) => {
    const r = db.prepare('DELETE FROM email_drafts WHERE id=?').run(Number(req.params.id));
    if (!r.changes) return res.status(404).json({ error: 'Draft not found.' });
    res.json({ ok: true });
  });

  // Archive: a separate record. The email itself is never changed or removed.
  // Read and star are kept for the team, per email. Opening an email does not mark it read; someone presses Mark read.
  app.post('/api/admin/email-center/:key/flags', auth, async (req, res) => {
    const key = String(req.params.key);
    if (!/^(out|in|osent)-\d+$/.test(key)) return res.status(400).json({ error: 'Only received and sent emails can be marked.' });
    const b = req.body || {};
    const cur = db.prepare('SELECT * FROM email_flags WHERE key=?').get(key) || { read_at: null, starred: 0 };
    const read_at = 'read' in b ? (b.read ? new Date().toISOString() : null) : cur.read_at;
    const starred = 'starred' in b ? (b.starred ? 1 : 0) : cur.starred;
    db.prepare('INSERT INTO email_flags(key,read_at,starred) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET read_at=excluded.read_at, starred=excluded.starred').run(key, read_at, starred);
    // A received email's read state is written to Outlook too, so Outlook and Bright Clean agree. If Outlook refuses, the
    // email keeps its Outlook state and the reply says why.
    let warning = '';
    const inRow = key.startsWith('in-') ? db.prepare('SELECT graph_id FROM inbox_messages WHERE id=?').get(Number(key.slice(3))) : null;
    if (inRow && 'read' in b && outlookOn() && app.locals.outlookSetRead) {
      try { await app.locals.outlookSetRead(inRow.graph_id, !!b.read); }
      catch (e) { warning = app.locals.outlookPermissionMissing && app.locals.outlookPermissionMissing(e) ? 'Outlook did not accept the read change: the Mail.ReadWrite permission is not granted. Reconnect Outlook after it is granted.' : 'Outlook did not accept the read change: ' + e.message; }
    }
    let readNow = !!read_at;
    if (inRow && outlookOn()) { const ir = db.prepare('SELECT is_read FROM inbox_messages WHERE id=?').get(Number(key.slice(3))); if (ir && ir.is_read != null) readNow = !!ir.is_read; }
    res.json({ ok: true, read: readNow, starred: !!starred, ...(warning ? { warning } : {}) });
  });
  app.post('/api/admin/email-center/:key/archive', auth, (req, res) => {
    const key = String(req.params.key);
    if (!/^(out|in|osent)-\d+$/.test(key)) return res.status(400).json({ error: 'Only received and sent emails can be archived.' });
    if (req.body && req.body.archived === false) db.prepare('DELETE FROM email_archive WHERE key=?').run(key);
    else db.prepare('INSERT OR REPLACE INTO email_archive(key,archived_at,archived_by) VALUES(?,?,?)').run(key, new Date().toISOString(), who(req));
    res.json({ ok: true, archived: !(req.body && req.body.archived === false) });
  });

  // Every other copy of the same send: system records (email_log) and Outlook Sent Items copies with the same address and subject
  // within two hours. A send can be logged twice (a retry or a double click), so all copies are found, not just one.
  function sameSendCopies(kind, id) {
    let base = null;
    if (kind === 'osent') base = db.prepare('SELECT to_addr, subject, sent_at AS at FROM sent_messages WHERE id=?').get(id);
    else if (kind === 'out') base = db.prepare('SELECT to_addr, subject, created_at AS at FROM email_log WHERE id=?').get(id);
    if (!base || !base.at) return [];
    const near = "LOWER(to_addr)=? AND LOWER(subject)=? AND ABS(julianday(%)-julianday(?))*24 < 2";
    const logs = db.prepare('SELECT id FROM email_log WHERE ' + near.replace('%', 'created_at')).all(low(base.to_addr), low(base.subject), base.at)
      .filter(r => !(kind === 'out' && r.id === id)).map(r => ({ key: 'out-' + r.id }));
    const outl = db.prepare('SELECT id, graph_id FROM sent_messages WHERE ' + near.replace('%', 'sent_at')).all(low(base.to_addr), low(base.subject), base.at)
      .filter(r => !(kind === 'osent' && r.id === id)).map(r => ({ key: 'osent-' + r.id, graph_id: r.graph_id }));
    return [...logs, ...outl];
  }

  // Delete: an email received or sent from Outlook is moved to Outlook Deleted Items, so it is removed from Outlook too, and it is hidden here.
  // Nothing is erased: Outlook keeps it in Deleted Items until someone empties that folder. Mail the system sent itself exists only here, so it is hidden here only.
  app.post('/api/admin/email-center/:key/delete', auth, async (req, res) => {
    const key = String(req.params.key).slice(0, 40);
    const actor = who(req) || 'admin';
    // Every request is recorded, refusals and failures included, so a delete that did not happen still leaves a trace:
    // the key asked for, the outcome, the Outlook (Graph) status and message when there was one.
    // The audit entry holds no subject and no body. It records the mailbox the delete was for: the connected Outlook account,
    // or a stated reason when there is none. Error text is trimmed and email addresses are removed from it.
    const mailbox = key.startsWith('out-') ? 'not applicable: system-only send'
      : !(app.locals.outlookConnected && app.locals.outlookConnected()) ? 'not connected'
      : ((app.locals.outlookAccount && app.locals.outlookAccount()) || 'not determined');
    const safeErr = m => String(m || '').replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[address]').slice(0, 160);
    const log = (outcome, extra = {}) => {
      if (extra.error) extra.error = safeErr(extra.error);
      if (extra.twin_warning) extra.twin_warning = safeErr(extra.twin_warning);
      try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(actor, 'email delete request', 'email', key, JSON.stringify({ outcome, mailbox, ...extra }), new Date().toISOString()); }
      catch { /* logging is best effort; the response still says what happened */ }
    };
    if (!/^(in|osent|out)-\d+$/.test(key)) { log('refused: not a deletable email'); return res.status(400).json({ error: 'Only received and sent emails can be deleted.', key }); }
    const [kind, idRaw] = key.split('-'); const id = Number(idRaw);
    // Asking again for an email that is already hidden changes nothing and is not an error.
    if (db.prepare('SELECT 1 FROM email_deleted WHERE key=?').get(key)) { log('already deleted'); return res.json({ ok: true, key, outcome: 'already deleted', outlook: 'already deleted' }); }
    const row = kind === 'in' ? db.prepare('SELECT graph_id, subject FROM inbox_messages WHERE id=?').get(id)
      : kind === 'osent' ? db.prepare('SELECT graph_id, subject FROM sent_messages WHERE id=?').get(id)
      : db.prepare('SELECT subject FROM email_log WHERE id=?').get(id);
    if (!row) { log('not found'); return res.status(404).json({ error: 'That email was not found.', key }); }
    const subject = row.subject || '(no subject)';
    const graphId = row.graph_id || null;
    let moved = false; let outlookNote = null;
    if (graphId) {
      if (!(app.locals.outlookConnected && app.locals.outlookConnected())) { log('refused: outlook not connected'); return res.status(409).json({ error: 'Not deleted: Outlook is not connected, so the email would stay in Outlook. Connect Outlook in Settings first.', key }); }
      try { await app.locals.outlookMove(graphId); moved = true; }
      catch (e) {
        if (e.status === 404) { moved = true; outlookNote = 'Outlook no longer had this message'; } // already gone from Outlook
        else if (app.locals.outlookPermissionMissing && app.locals.outlookPermissionMissing(e)) { log('failed: outlook permission missing', { graph_status: e.status || null, error: e.message }); return res.status(409).json({ error: 'Not deleted: the system is not allowed to move mail in Outlook yet. The owner grants that in Azure and reconnects Outlook in Settings.', permission: true, key }); }
        else { log('failed: outlook rejected the move', { graph_status: e.status || null, error: e.message }); return res.status(502).json({ error: 'Not deleted: Outlook said: ' + safeErr(e.message), key }); }
      }
    }
    const deletedAt = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO email_deleted(key,deleted_at,deleted_by,outlook_moved) VALUES(?,?,?,?)').run(key, deletedAt, who(req), moved ? 1 : 0);
    // The other copy of the same send (system record and Outlook Sent Items copy) is hidden too, so it does not come back in the list.
    let twinNote = ''; const twins = [];
    for (const twin of sameSendCopies(kind, id)) {
      twins.push(twin.key);
      db.prepare('INSERT OR REPLACE INTO email_deleted(key,deleted_at,deleted_by,outlook_moved) VALUES(?,?,?,?)').run(twin.key, new Date().toISOString(), who(req), 0);
      if (twin.graph_id && app.locals.outlookConnected && app.locals.outlookConnected()) {
        try { await app.locals.outlookMove(twin.graph_id); db.prepare('UPDATE email_deleted SET outlook_moved=1 WHERE key=?').run(twin.key); }
        catch (e) { if (e.status === 404) db.prepare('UPDATE email_deleted SET outlook_moved=1 WHERE key=?').run(twin.key); else twinNote += ' The Outlook Sent Items copy was hidden here but could not be moved in Outlook: ' + e.message; }
      }
    }
    const outlook = moved ? 'moved to Outlook Deleted Items' : 'hidden in the system only';
    log('deleted', { outlook, outlook_note: outlookNote, twins, ...(twinNote ? { twin_warning: twinNote.trim() } : {}) });
    res.json({ ok: true, key, subject, deleted_at: deletedAt, outcome: 'deleted', outlook, ...(twinNote ? { warning: twinNote.trim() } : {}) });
  });

  // Reply and new email from the Email Center. Any sender can be answered, linked to a customer or lead or not. The mail goes out from the
  // Outlook mailbox when the owner has allowed it (so it shows in Outlook Sent Items, threaded under the email it answers); otherwise it goes
  // through the system's sender. Same rules as the reply from Today's work: a real address, a subject and a message, and no prices.
  // Addresses typed separated by commas, spaces or semicolons, or as "Name <name@example.com>".
  const splitAddrs = v => [...new Set((String(v == null ? '' : v).match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || []).map(low))];
  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  async function sendOwnerEmail(req, res, f) {
    if (!f.to.length || f.to.some(a => !isAddr(a))) return res.status(400).json({ error: 'Enter a full email address, like name@example.com.' });
    if (f.cc.some(a => !isAddr(a))) return res.status(400).json({ error: 'Check the CC address: it needs to look like name@example.com.' });
    if (!f.subject || !f.body) return res.status(400).json({ error: 'Write a subject and a message.' });
    if (/\$\s?\d/.test(f.body)) return res.status(400).json({ error: 'Replies from here cannot include prices. Send pricing through a proposal so approval rules apply.' });
    const mailer = getMailer && getMailer();
    if (!mailer) return res.status(503).json({ error: 'Email is not set up yet.' });
    const em = low(req.user && req.user.email);
    const who = db.prepare('SELECT name, role FROM admin_users WHERE lower(email)=?').get(em) || {};
    const sender = who.name ? who.name + (who.role ? ', ' + who.role : '') : (em || 'the Bright Clean team');
    let r;
    try { r = await mailer.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || 'info@brightclean.net', to: f.to.join(', '), cc: f.cc.length ? f.cc.join(', ') : undefined, subject: f.subject, text: `${f.body}\n\nSent by ${sender}, Bright Cleaning Sev Inc.`, via: 'outlook', replyGraphId: f.replyGraphId }); }
    catch (e) { return res.status(502).json({ error: 'Not sent: ' + e.message }); }
    if (r && r.suppressed) return res.status(409).json({ error: 'Not sent: ' + (r.reason || 'this address is blocked') });
    try { db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?,?)').run(who_(req), 'emailed', 'email', 0, (f.to.join(', ') + ': ' + f.subject).slice(0, 300), new Date().toISOString()); } catch { /* audit is best effort */ }
    // Same record as a reply sent from a lead: the lead's history and its next follow-up.
    if (f.lead_id) { try { require('./leadlog').record(db, f.lead_id, 'email_out', 'Email sent to ' + f.to.join(', ') + ': ' + f.subject, who_(req), f.body, new Date().toISOString(), undefined); require('./leadlog').scheduleAfterOutreach(db, app, f.lead_id, 'Email sent: ' + f.subject, who_(req)); } catch (e) { console.error('lead history on reply failed', e.message); } }
    res.json({ ok: true, provider: r && r.provider === 'outlook' ? 'outlook' : 'system' });
  }
  const who_ = req => String((req.user && req.user.email) || 'admin');
  app.post('/api/admin/email-center/:key/reply', auth, async (req, res) => {
    const key = String(req.params.key), [kind, idRaw] = key.split('-'), id = Number(idRaw), b = req.body || {};
    if (kind !== 'in') return res.status(400).json({ error: 'Only a received email can be answered here.' });
    const m = db.prepare('SELECT from_addr, subject, graph_id FROM inbox_messages WHERE id=?').get(id);
    if (!m) return res.status(404).json({ error: 'That email was not found.' });
    const cc = splitAddrs(b.cc);
    const lead = db.prepare("SELECT id FROM leads WHERE lower(email)=? ORDER BY id DESC LIMIT 1").get(low(m.from_addr));
    return sendOwnerEmail(req, res, { to: [low(m.from_addr)], cc, subject: clip(b.subject, 200) || ('Re: ' + (m.subject || 'your email')), body: clip(b.body, 8000), replyGraphId: m.graph_id || undefined, lead_id: lead ? lead.id : null });
  });
  app.post('/api/admin/email-center/compose', auth, async (req, res) => {
    const b = req.body || {};
    return sendOwnerEmail(req, res, { to: splitAddrs(b.to), cc: splitAddrs(b.cc), subject: clip(b.subject, 200), body: clip(b.body, 10000) });
  });

  // One message in full, with the record it belongs to and the team's history with that person.
  app.get('/api/admin/email-center/:key', auth, (req, res) => {
    const [kind, idRaw] = String(req.params.key).split('-'); const id = Number(idRaw);
    // A deleted email is not opened from anywhere (the list, a conversation or a direct link).
    if (db.prepare('SELECT 1 FROM email_deleted WHERE key=?').get(String(req.params.key))) return res.status(404).json({ error: 'That email was deleted.' });
    const cache = new Map();
    let m = null;
    if (kind === 'out') {
      const r = db.prepare('SELECT * FROM email_log WHERE id=?').get(id);
      if (r) m = { key: req.params.key, direction: 'out', at: r.created_at, from: 'Bright Clean', to: r.to_addr, subject: r.subject || '(no subject)', body: r.body || '', status: r.status, error: r.error || '', sent_by: r.sent_by || 'System' };
    } else if (kind === 'in') {
      const r = db.prepare('SELECT * FROM inbox_messages WHERE id=?').get(id);
      if (r) m = { key: req.params.key, direction: 'in', at: r.received_at, from: r.from_name || r.from_addr, from_addr: r.from_addr, to: 'Bright Clean', subject: r.subject || '(no subject)', body: r.preview || '', status: 'received', sent_by: '' , lead_id: r.lead_id, customer_id: r.customer_id };
    } else if (kind === 'osent') {
      // Outlook sent items keep only the start of the text here; the full message is in Outlook.
      const r = db.prepare('SELECT * FROM sent_messages WHERE id=?').get(id);
      if (r) m = { key: req.params.key, direction: 'out', at: r.sent_at, from: 'Bright Clean', to: r.to_addr, subject: r.subject || '(no subject)', body: r.preview || '', status: 'sent', sent_by: 'Outlook', source: 'outlook', note: 'Sent from Outlook. Only the start of the message is copied here; the full message is in Outlook Sent Items.' };
    } else if (kind === 'own') {
      // The owner's own mailbox: read-only, only the start of the message is copied here.
      const r = isOwnerReq(req) ? db.prepare('SELECT rowid AS rid, * FROM owner_mail WHERE rowid=?').get(id) : null;
      if (r) m = { key: req.params.key, own: true, direction: 'in', at: r.received_at, from: r.from_name || r.from_addr, from_addr: r.from_addr, to: 'Your mailbox', subject: r.subject || '(no subject)', body: r.preview || '', status: 'received', sent_by: '', is_read: !!r.is_read, web_link: r.web_link || null, note: 'Your own mailbox: a read-only copy. Only the start of the message is copied here. Open it in Outlook for the full text.' };
    } else if (kind === 'draft') {
      const r = db.prepare('SELECT * FROM email_drafts WHERE id=?').get(id);
      if (r) m = { key: req.params.key, direction: 'out', at: r.updated_at, from: 'Bright Clean', to: r.to_addr || '', subject: r.subject || '(no subject)', body: r.body || '', status: 'draft', sent_by: r.created_by || '', draft_id: r.id, customer_id: r.customer_id || null };
    } else if (kind === 'sched') {
      const r = db.prepare("SELECT f.*, e.email FROM proposal_followups f LEFT JOIN estimates e ON e.id=f.estimate_id WHERE f.id=?").get(id);
      if (r) m = { key: req.params.key, direction: 'out', at: r.due_date, from: 'Bright Clean', to: r.email || '', subject: 'Scheduled follow-up', body: r.message, status: 'scheduled', sent_by: 'Automatic' };
    }
    if (!m) return res.status(404).json({ error: 'That email was not found.' });
    const addr = m.direction === 'in' ? m.from_addr : m.to;
    m.link = linkFor(addr, cache);
    if (m.direction === 'in' && (m.lead_id || m.customer_id)) m.link = m.link || (m.customer_id ? { type: 'customer', id: m.customer_id } : { type: 'lead', id: m.lead_id });
    m.internal = isInternal(addr);
    if (m.internal) m.reply = 'Internal';
    m.category = categoryOf(m);
    const fl = db.prepare('SELECT read_at, starred FROM email_flags WHERE key=?').get(req.params.key);
    m.read = !!(fl && fl.read_at); m.starred = !!(fl && fl.starred);
    if (m.own) m.read = !!m.is_read; else if (m.direction === 'in' && outlookOn()) { const ir = db.prepare('SELECT is_read FROM inbox_messages WHERE id=?').get(id); if (ir && ir.is_read != null) m.read = !!ir.is_read; }
    // Requests and unanswered questions come from the message text itself. Nothing is inferred beyond it.
    const text = String(m.body || '') + ' ' + String(m.subject || '');
    const questions = (text.match(/[^.?!\n]*\?/g) || []).map(s => s.trim()).filter(Boolean).slice(0, 6);
    const asks = [];
    const rules = [[/start date|when can you start|availability|schedule/i, 'Scheduling or start date'], [/quote|price|pricing|estimate|bid/i, 'Pricing or a quote'], [/invoice|payment|balance|paid/i, 'Invoice or payment'], [/contract|sign|agreement/i, 'Contract or signature'], [/insurance|certificate|coi/i, 'Insurance certificate'], [/complain|problem|missed|damage|unhappy/i, 'A complaint or problem']];
    for (const [re, label] of rules) if (re.test(text)) asks.push(label);
    const history = m.link && m.link.type === 'customer'
      ? { customer_id: m.link.id } : m.link && m.link.type === 'lead' ? { lead_id: m.link.id } : null;
    res.json({ message: m, questions, requests: asks, history, note: 'Summary and requests are read from the message text only. Replies are drafted for a person to review and send.' });
  });
  // Assistant for one email: the same summary and draft rules as conversations; the draft is never sent by this.
  app.post('/api/admin/email-center/:key/assist', auth, async (req, res) => {
    const [kind, idRaw] = String(req.params.key).split('-'); const id = Number(idRaw);
    let m = null;
    if (kind === 'out') { const r = db.prepare('SELECT * FROM email_log WHERE id=?').get(id); if (r) m = { dir: 'out', at: r.created_at, body: (r.subject || '') + '\n' + (r.body || '') }; }
    else if (kind === 'in') { const r = db.prepare('SELECT * FROM inbox_messages WHERE id=?').get(id); if (r) m = { dir: 'in', at: r.received_at, body: (r.subject || '') + '\n' + (r.preview || '') }; }
    if (!m) return res.status(404).json({ error: 'That email was not found.' });
    // Our own system alerts never get a drafted reply: they are not from a customer.
    const addrOf = kind === 'in' ? (await Promise.resolve(db.prepare('SELECT from_addr FROM inbox_messages WHERE id=?').get(id))) : (await Promise.resolve(db.prepare('SELECT to_addr FROM email_log WHERE id=?').get(id)));
    const addr = addrOf && (addrOf.from_addr || addrOf.to_addr);
    if (isInternal(addr)) return res.json({ skipped: true, reason: 'Internal system message. No reply is drafted for it.' });
    const result = await require('./assist').assist(app, [{ ...m, channel: 'email' }], 'email');
    res.json(result);
  });
  module.exports.build = build;
};

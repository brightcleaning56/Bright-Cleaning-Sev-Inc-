const { schedInterval } = require('./sched-guard');
// Reply drafts for the owner to approve. When a known customer or lead writes in, the AI writes a short reply and it waits here.
// Nothing is sent until the owner clicks Send in the Email Center. Dismissed drafts are never sent.
// Uses the same safety rules as customer-autoreply.js: no prices, no scheduling, no complaints or money questions.
const { decide, PRICE_RE, SYSTEM } = require('./customer-autoreply');

// Short examples of how the owner writes follow-ups and replies, taken from sent mail (preview text only).
// Used for tone and wording only: the model is told not to copy names, dates, prices or facts from them.
function styleExamples(db) {
  try {
    const rows = db.prepare("SELECT preview FROM sent_messages WHERE (subject LIKE 'Re:%' OR subject LIKE 'Following%' OR subject LIKE '%Follow%') AND length(preview) >= 120 ORDER BY sent_at DESC LIMIT 6").all();
    if (!rows.length) return '';
    return 'How the owner writes to customers (match this tone and length; copy no names, dates, prices or facts from these):\n' +
      rows.map((r, i) => `Example ${i + 1}: """${String(r.preview).replace(/\s+/g, ' ').slice(0, 300)}"""`).join('\n');
  } catch { return ''; }
}

module.exports = function mountReplyDrafts(app, ctx) {
  const { db, auth, logAction, getMailer } = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS reply_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT, graph_id TEXT UNIQUE, to_addr TEXT NOT NULL, to_name TEXT,
    subject TEXT NOT NULL, body TEXT NOT NULL, customer_id INTEGER, lead_id INTEGER, status TEXT NOT NULL DEFAULT 'Waiting', reason TEXT,
    created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT);
    CREATE INDEX IF NOT EXISTS reply_drafts_status ON reply_drafts(status);`);

  // Writes a draft for one new inbox message. Returns the draft id, or null with the reason it was not drafted.
  async function draftFor({ graphId, aiCall, msg }) {
    if (!msg.customer_id && !msg.lead_id) return { drafted: false, reason: 'not linked to a customer or lead' };
    if (db.prepare('SELECT 1 FROM reply_drafts WHERE graph_id=?').get(graphId)) return { drafted: false, reason: 'already drafted' };
    const skip = decide({ enabled: true, aiReady: typeof aiCall === 'function', customer: true, from: msg.from_addr, subject: msg.subject, preview: msg.preview, repliedRecently: false, sentToday: 0 });
    if (skip) return { drafted: false, reason: skip };
    // Read the notes and earlier emails first. An unreadable record, or a request to stop, holds the draft.
    const ctx = require('./contact-context').readContext(db, { email: msg.from_addr, customerId: msg.customer_id, leadId: msg.lead_id });
    if (!ctx.ok || ctx.stop) return { drafted: false, reason: 'held: ' + (ctx.reason || ctx.stop) };
    const style = styleExamples(db);
    const sys = style ? `${SYSTEM}\n\n${style}` : SYSTEM;
    const text = await aiCall([{ role: 'user', content: `Customer email.\nFrom: ${msg.from_name || 'customer'}\nSubject: ${msg.subject || ''}\nMessage:\n"""${String(msg.preview || '').slice(0, 1000)}"""\n\n${ctx.briefing}\n\nWrite the reply.` }], sys, 300);
    const body = String(text || '').trim();
    if (body.length < 20 || PRICE_RE.test(body)) return { drafted: false, reason: 'draft was not safe to show' };
    const subject = /^re:/i.test(msg.subject || '') ? msg.subject : 'Re: ' + (msg.subject || 'your message');
    const r = db.prepare("INSERT INTO reply_drafts(graph_id,to_addr,to_name,subject,body,customer_id,lead_id,status,created_at) VALUES(?,?,?,?,?,?,?,'Waiting',?)")
      .run(String(graphId).slice(0, 300), String(msg.from_addr || '').toLowerCase(), String(msg.from_name || '').slice(0, 150), subject.slice(0, 200), body, msg.customer_id || null, msg.lead_id || null, new Date().toISOString());
    return { drafted: true, id: r.lastInsertRowid };
  }

  // Today's work review asks for a draft through this same path (the guards and the earlier-record check still apply).
  (app.locals || (app.locals = {})).draftFor = draftFor;
  // Lead follow-up: an introduction email with no reply after 5 days gets ONE follow-up draft, for the owner to approve.
  // Leads that replied, were won, lost or archived, or already have a follow-up draft are skipped.
  const FOLLOW_DAYS = 5;
  function scanLeadFollowups(now = Date.now()) {
    const cutoff = new Date(now - FOLLOW_DAYS * 864e5).toISOString();
    const sends = db.prepare("SELECT a.entity_id AS lead_id, MAX(a.created_at) AS sent_at FROM audit_log a WHERE a.action='sent introduction email' AND a.entity='lead' AND a.created_at<=? GROUP BY a.entity_id").all(cutoff);
    let added = 0;
    for (const s of sends) {
      const l = db.prepare('SELECT id, email, contact_name, company, status FROM leads WHERE id=?').get(s.lead_id);
      if (!l || !l.email || ['Won', 'Lost', 'Archived'].includes(l.status)) continue;
      const replied = db.prepare('SELECT 1 FROM ' + require('./mail-triage').personMail(db) + ' WHERE lower(from_addr)=lower(?) AND received_at>=?').get(l.email, s.sent_at);
      if (replied) continue;
      // Read first: the notes and earlier emails. A stop request, or a record that cannot be read, means no draft is written.
      const cx = require('./contact-context').readContext(db, { email: l.email, leadId: l.id });
      if (!cx.ok || cx.stop) continue;
      const gid = 'lead-followup:' + l.id + ':' + s.sent_at;
      if (db.prepare('SELECT 1 FROM reply_drafts WHERE graph_id=?').get(gid)) continue;
      const first = String(l.contact_name || '').trim().split(/\s+/)[0] || 'there';
      const when = new Date(s.sent_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Chicago' });
      const body = `Hi ${first},\n\nI wanted to check whether you saw my note from ${when}${l.company ? ' about cleaning for ' + l.company : ''}. If the timing is not right, just let me know. We are glad to help whenever you are ready.`;
      db.prepare("INSERT INTO reply_drafts(graph_id,to_addr,to_name,subject,body,customer_id,lead_id,status,reason,created_at) VALUES(?,?,?,?,?,NULL,?,'Waiting','lead follow-up',?)")
        .run(gid, String(l.email).toLowerCase(), String(l.contact_name || '').slice(0, 150), 'Following up' + (l.company ? ' – ' + l.company : ''), body, l.id, new Date(now).toISOString());
      added++;
    }
    return added;
  }
  // A draft left Sending by a restart goes back to Waiting: it needs a person to send it again, so nothing is sent twice.
  try { db.prepare("UPDATE reply_drafts SET status='Waiting' WHERE status='Sending'").run(); } catch { /* table may not exist yet */ }
  const scanTimer = schedInterval(() => { try { scanLeadFollowups(); } catch (e) { console.error('lead follow-up scan failed', e.message); } }, 6 * 3600e3);
  scanTimer.unref && scanTimer.unref();
  // Also run once ten minutes after start, so a restart does not wait six hours before the owner sees the drafts.
  const firstScan = setTimeout(() => { try { scanLeadFollowups(); } catch (e) { console.error('lead follow-up scan failed', e.message); } }, 10 * 60e3);
  firstScan.unref && firstScan.unref();

  app.get('/api/admin/reply-drafts', auth, (req, res) => {
    const rows = db.prepare("SELECT id, to_addr, to_name, subject, body, customer_id, lead_id, status, created_at FROM reply_drafts WHERE status='Waiting' ORDER BY id DESC LIMIT 50").all();
    res.json({ drafts: rows });
  });

  app.post('/api/admin/reply-drafts/:id/send', auth, async (req, res) => {
    const d = db.prepare("SELECT * FROM reply_drafts WHERE id=?").get(Number(req.params.id));
    if (!d) return res.status(404).json({ error: 'Draft not found' });
    if (d.status !== 'Waiting') return res.status(409).json({ error: 'This draft is ' + d.status.toLowerCase() + '.' });
    // The owner may have edited the text on screen; that edited text is what goes out.
    const body = String((req.body && req.body.body) || d.body).trim();
    if (body.length < 20) return res.status(400).json({ error: 'The reply is too short to send.' });
    if (PRICE_RE.test(body)) return res.status(400).json({ error: 'The reply mentions a price. Take it out before sending.' });
    const mailer = getMailer && getMailer();
    if (!mailer) return res.status(503).json({ error: 'Email is not set up, so nothing was sent.' });
    const from = process.env.FROM_EMAIL || 'info@brightclean.net';
    // Claim the draft before sending, so a double click cannot send it twice. A failed send puts it back to Waiting.
    if (!db.prepare("UPDATE reply_drafts SET status='Sending' WHERE id=? AND status='Waiting'").run(d.id).changes) return res.status(409).json({ error: 'This draft is already being sent.' });
    let r;
    try { r = await mailer.sendMail({ from, to: d.to_addr, subject: d.subject, text: body + '\n\nBright Cleaning Sev Inc.', automated: true }); }
    catch (e) { db.prepare("UPDATE reply_drafts SET status='Waiting' WHERE id=?").run(d.id); return res.status(502).json({ error: 'Not sent: ' + e.message }); }
    if (r && r.suppressed) { db.prepare("UPDATE reply_drafts SET status='Waiting' WHERE id=?").run(d.id); return res.status(409).json({ error: 'Not sent: ' + (r.reason || 'this address is blocked') }); }
    const at = new Date().toISOString(), who = (req.user && req.user.email) || 'owner';
    db.prepare("UPDATE reply_drafts SET status='Sent', body=?, decided_at=?, decided_by=? WHERE id=?").run(body, at, who, d.id);
    try { logAction(req, 'sent approved reply', d.customer_id ? 'customer' : 'lead', d.customer_id || d.lead_id, d.subject.slice(0, 200)); } catch { /* log is best effort */ }
    res.json({ ok: true });
  });

  app.post('/api/admin/reply-drafts/:id/dismiss', auth, (req, res) => {
    const d = db.prepare("SELECT * FROM reply_drafts WHERE id=?").get(Number(req.params.id));
    if (!d) return res.status(404).json({ error: 'Draft not found' });
    db.prepare("UPDATE reply_drafts SET status='Dismissed', decided_at=?, decided_by=? WHERE id=?").run(new Date().toISOString(), (req.user && req.user.email) || 'owner', d.id);
    res.json({ ok: true });
  });

  return { draftFor, scanLeadFollowups, styleExamples: () => styleExamples(db) };
};

module.exports.styleExamples = styleExamples;

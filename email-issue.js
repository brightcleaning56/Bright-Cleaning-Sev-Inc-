// Complaints from email: a customer's email that complains about work becomes one customer issue (type complaint), the same
// record a phone complaint makes. One issue per email (the link table is the duplicate guard). The issue is internal:
// nothing is sent to the customer, and the customer update still goes through the issue's own approved step.
const { classifyIntent } = require('./email-intent');

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_issue_links(
    inbox_message_id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL)`);
}

const nowIso = () => new Date().toISOString();

// Emails that complain and are not yet turned into an issue. Only inbound mail from a customer or lead address.
function candidates(db) {
  ensureTables(db);
  const rows = db.prepare(`SELECT m.id, m.from_addr, m.from_name, m.subject, m.preview, m.received_at, m.customer_id, m.lead_id,
      c.name AS customer_name, c.company AS customer_company, l.company AS lead_company, lk.issue_id
    FROM inbox_messages m
    LEFT JOIN customers c ON c.id = m.customer_id
    LEFT JOIN leads l ON l.id = m.lead_id
    LEFT JOIN email_issue_links lk ON lk.inbox_message_id = m.id
    LEFT JOIN email_archive ea ON ea.key = 'in-' || m.id
    WHERE m.triage = 'person' AND ea.key IS NULL
    ORDER BY m.received_at DESC, m.id DESC LIMIT 200`).all();
  return rows
    .map(r => ({ ...r, intent: classifyIntent({ subject: r.subject, preview: r.preview, link: r.customer_id ? { type: 'customer' } : r.lead_id ? { type: 'lead' } : null }) }))
    .filter(r => r.intent.intent === 'complaint')
    .map(r => ({ id: r.id, from: r.from_name || r.from_addr, subject: r.subject || '(no subject)', received_at: r.received_at, urgent: r.intent.urgent,
      customer_id: r.customer_id || null, customer_name: r.customer_name || r.customer_company || null, lead_linked: !!r.lead_id, issue_id: r.issue_id || null }));
}

// Creates the complaint issue for one email. Returns { issue_id, created }. A second call for the same email returns the
// existing issue. Throws a plain message when the email is not a complaint or has no customer to file it under.
function createFromMessage(db, messageId, by = null, at = nowIso()) {
  ensureTables(db);
  const row = db.prepare('SELECT id, from_addr, from_name, subject, preview, received_at, customer_id, lead_id FROM inbox_messages WHERE id=?').get(Number(messageId));
  if (!row) throw new Error('That email was not found.');
  const linked = db.prepare('SELECT issue_id FROM email_issue_links WHERE inbox_message_id=?').get(row.id);
  if (linked) return { issue_id: linked.issue_id, created: false };
  const c = classifyIntent({ subject: row.subject, preview: row.preview, link: row.customer_id ? { type: 'customer' } : row.lead_id ? { type: 'lead' } : null });
  if (c.intent !== 'complaint') throw new Error('This email is not a complaint.');
  if (!row.customer_id) throw new Error('Link this email to a customer first (complaints are tracked per customer).');
  const title = ('Email complaint: ' + (row.subject || row.from_name || row.from_addr || 'customer')).replace(/\s+/g, ' ').slice(0, 200);
  const description = String(row.preview || '').replace(/\s+/g, ' ').trim().slice(0, 1500) +
    `\n\nFrom email received ${String(row.received_at || '').slice(0, 16).replace('T', ' ')} UTC from ${row.from_name || row.from_addr || 'the customer'}.`;
  const priority = c.urgent ? 'High' : 'Normal';
  const issue = db.transaction(() => {
    const info = db.prepare(`INSERT INTO customer_issues(customer_id, type, title, description, priority, status, customer_comms, source, reported_by, created_by, created_at, updated_at)
      VALUES(?,?,?,?,?,'Open','Needs update','Email',?,?,?,?)`)
      .run(row.customer_id, 'complaint', title, description, priority, row.from_name || row.from_addr || null, by, at, at);
    db.prepare('INSERT INTO email_issue_links(inbox_message_id, issue_id, created_by, created_at) VALUES(?,?,?,?)').run(row.id, info.lastInsertRowid, by, at);
    return Number(info.lastInsertRowid);
  })();
  return { issue_id: issue, created: true };
}

module.exports = { ensureTables, candidates, createFromMessage };

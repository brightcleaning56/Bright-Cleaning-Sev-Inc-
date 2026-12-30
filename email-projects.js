// Email to projects: the open projects of the customer an email is linked to. Read-only. Nothing is created, changed or sent.
// The link is the customer on the email (exact sender match, or a person's confirmed link). No name matching.
const CLOSED = ['Complete', 'Completed', 'Closed', 'Cancelled', 'Canceled', 'Archived'];

// Open projects for one customer, newest first. Empty when there is no customer.
function openProjectsFor(db, customerId) {
  if (customerId == null) return [];
  const marks = CLOSED.map(() => '?').join(',');
  return db.prepare(`SELECT id, name, site_address, status, due_date, progress FROM projects
    WHERE customer_id=? AND (status IS NULL OR status NOT IN (${marks}))
    ORDER BY id DESC LIMIT 20`).all(Number(customerId), ...CLOSED);
}

// The projects for one email, from the customer on its inbox row.
function forMessage(db, messageId) {
  const row = db.prepare('SELECT customer_id FROM inbox_messages WHERE id=?').get(Number(messageId));
  if (!row) return { customer_id: null, projects: [] };
  return { customer_id: row.customer_id || null, projects: openProjectsFor(db, row.customer_id) };
}

module.exports = { openProjectsFor, forMessage, CLOSED };

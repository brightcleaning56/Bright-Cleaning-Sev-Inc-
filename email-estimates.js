// Email to estimates: the open estimates for the sender of an email, or for the lead the email is linked to. Read-only.
// Estimates carry no customer id, so the match is exact: the estimate's email is the sender's address, or the estimate
// belongs to the same lead. No name matching. Nothing is created, changed or sent.
const OPEN = ['Draft', 'Ready', 'Sent'];

// Open estimates for an email, newest first. Empty when neither the address nor the lead is known.
function openEstimatesFor(db, { email = null, leadId = null } = {}) {
  const addr = String(email || '').trim().toLowerCase();
  if (!addr && leadId == null) return [];
  const marks = OPEN.map(() => '?').join(',');
  return db.prepare(`SELECT id, project_name, site_address, status, lead_id, created_at FROM estimates
    WHERE status IN (${marks}) AND ((? <> '' AND lower(trim(email)) = ?) OR (? IS NOT NULL AND lead_id = ?))
    ORDER BY id DESC LIMIT 20`).all(...OPEN, addr, addr, leadId == null ? null : Number(leadId), leadId == null ? null : Number(leadId));
}

// The open estimates for one email, from its sender and linked lead.
function forMessage(db, messageId) {
  const row = db.prepare('SELECT from_addr, lead_id FROM inbox_messages WHERE id=?').get(Number(messageId));
  if (!row) return [];
  return openEstimatesFor(db, { email: row.from_addr, leadId: row.lead_id });
}

module.exports = { openEstimatesFor, forMessage, OPEN };

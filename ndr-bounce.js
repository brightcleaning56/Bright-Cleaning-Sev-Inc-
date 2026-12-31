// Outlook non-delivery notices (NDR) link to the outgoing email they bounce from.
'use strict';
// An Outlook non-delivery report (NDR) names the address that bounced. Mark the matching outgoing email as Bounced, as a Postmark bounce event does,
// and suppress that address. Counts only a notice from mailer-daemon or postmaster, or one with an Undeliverable-style subject. It changes only an
// outgoing email to that exact address, from the last 14 days, that is not already marked. Returns the row it marked, or null.
function markBouncedFromNdr(db, fromAddr, subject, preview) {
  const from = String(fromAddr || '').toLowerCase();
  const subj = String(subject || '');
  // A notice that names the failure: the words a delivery failure uses. A subject alone is not enough, so a customer's own "Undelivered?" question does not count.
  const failText = /delivery (has )?fail|could ?n.?t be delivered|not be delivered|was not delivered|undeliverable|not found|rejected|permanent/i.test(String(preview || ''));
  const isNdr = /^(mailer-daemon|postmaster)@/.test(from) || (/^(undeliverable|undelivered|delivery (status )?(notification|failure)|failure notice|returned mail)\b/i.test(subj) && failText);
  if (!isNdr) return null;
  const found = String(preview || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  for (const raw of [...new Set(found.map(a => a.toLowerCase()))]) {
    if (/^(mailer-daemon|postmaster)@/.test(raw)) continue;
    const row = db.prepare('SELECT id FROM email_log WHERE LOWER(to_addr)=? AND bounced_at IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 1').get(raw, since);
    if (!row) continue;
    const reason = ('Outlook non-delivery notice: ' + subj).slice(0, 300);
    db.prepare('UPDATE email_log SET bounced_at=?, bounce_reason=? WHERE id=?').run(new Date().toISOString(), reason, row.id);
    try { require('./emailsuppress').suppress(db, raw, 'bounced', 'outlook-ndr', reason, 'system'); } catch (e) { /* suppression is best effort */ }
    return { id: row.id, address: raw };
  }
  return null;
}
module.exports = { markBouncedFromNdr };

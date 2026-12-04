// Links a new project to its property. Only an exact match is used: the same customer, and an address that is the same
// after ignoring case, spacing and punctuation. If zero or more than one property matches, the project stays unlinked
// rather than guessing, and the office links it by hand.
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function propertyForSite(db, customerId, siteAddress) {
  const want = norm(siteAddress);
  if (!customerId || !want) return null;
  const hits = db.prepare("SELECT id, address FROM customer_properties WHERE customer_id=? AND status='Active'").all(customerId)
    .filter(p => norm(p.address) === want);
  return hits.length === 1 ? hits[0].id : null;
}

module.exports = { propertyForSite, norm };

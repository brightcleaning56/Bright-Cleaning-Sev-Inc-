// Standard clauses printed on every customer-facing estimate and proposal: the PDF, the public proposal page and the
// client portal all read them from here, so one edit changes every document. The company name in the lift
// equipment clause is the company the proposal is for (company, else the contact's name, else "Client").
const { COMPANY_NAME } = require('./company');

const HOURLY_RATE = 25;

function clientName(e) {
  return String((e && (e.company || e.customer_name)) || '').trim() || 'Client';
}

// Returns [{ title, text }] for the proposal's client.
function standardClauses(e) {
  const client = clientName(e);
  return [
    {
      title: 'Additional Work',
      text: `Any additional work requested or authorized by the client outside the original scope of work will be billed at a rate of $${HOURLY_RATE.toFixed(2)} per labor hour.`
    },
    {
      title: 'Safety Compliance',
      text: 'All work will be performed in accordance with applicable safety regulations, OSHA requirements, and site-specific safety procedures.'
    },
    {
      title: 'Lift Equipment',
      text: `${client} is responsible for providing the necessary lift equipment for the completion of the work. If lift equipment is not provided, ${COMPANY_NAME} will arrange for the necessary equipment, and all associated rental and delivery costs will be billed separately to the client.`
    }
  ];
}

// The clauses as plain text, for places that show one terms block (public page, portal).
function standardClausesText(e) {
  return standardClauses(e).map(c => `${c.title}: ${c.text}`).join('\n\n');
}

// The customer's own terms followed by the standard clauses, never duplicated.
function termsWithClauses(e) {
  const own = String((e && e.terms) || '').trim();
  const std = standardClausesText(e);
  return own ? `${own}\n\n${std}` : std;
}

module.exports = { HOURLY_RATE, standardClauses, standardClausesText, termsWithClauses };

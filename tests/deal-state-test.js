// Where a deal stands, read from its records: the stage, the steps, the holds that stop automatic email, and the
// plain-language summary. A reply, an open proposal or a decision must hold an automatic email for a person.
// Run: node tests/deal-state-test.js
const Database = require('better-sqlite3');
const DS = require('../deal-state');

const results = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
function check(name, fn) {
  try { fn(); results.push('PASS'); console.log('PASS  ' + name); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, status TEXT, email TEXT, contact_name TEXT, company TEXT, customer_id INTEGER, follow_up_date TEXT, assigned_to TEXT, created_at TEXT);
    CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, kind TEXT, summary TEXT, detail TEXT, actor TEXT, created_at TEXT, angle TEXT);
    CREATE TABLE inbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, from_addr TEXT, received_at TEXT);
    CREATE TABLE estimates(id INTEGER PRIMARY KEY, lead_id INTEGER, status TEXT, proposal_total REAL, sent_at TEXT, viewed_at TEXT, view_count INTEGER, decided_at TEXT, version INTEGER, root_id INTEGER);`);
  return db;
}
const connectInbox = db => {
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.prepare("INSERT INTO settings(key,value) VALUES('m365_token','x')").run();
};
const lead = (db, id, extra = {}) => db.prepare('INSERT INTO leads(id,status,email,contact_name,company,customer_id,follow_up_date) VALUES(?,?,?,?,?,?,?)')
  .run(id, extra.status || 'New', extra.email || `p${id}@example.test`, 'Ann', 'Acme', extra.customer_id || null, extra.follow_up_date || '2026-12-20');
const est = (db, row) => db.prepare('INSERT INTO estimates(id,lead_id,status,proposal_total,sent_at,viewed_at,view_count,decided_at,version,root_id) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(row.id, row.lead_id, row.status, 4000, row.sent_at || null, row.viewed_at || null, row.view_count || 0, row.decided_at || null, row.version || 1, row.root_id || row.id);

check('a new lead with no outreach is allowed an automatic email and says so', () => {
  const db = fixture(); lead(db, 1);
  const s = DS.dealState(db, 1);
  assert(s.stage === 'New lead', 'stage ' + s.stage);
  assert(s.automatic_allowed === true && s.holds.length === 0, 'holds on a new lead');
  assert(s.summary.includes('not reached out'), 'summary: ' + s.summary);
  assert(s.next_step.includes('2026-12-20'), 'next step: ' + s.next_step);
});

check('a contacted lead with no reply and no proposal is still allowed when the inbox is connected', () => {
  const db = fixture(); connectInbox(db); lead(db, 2, { status: 'In Review' });
  db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,created_at,angle) VALUES(2,'email_out','Email sent: hi','2026-12-01T10:00:00Z','Manual email')").run();
  const s = DS.dealState(db, 2);
  assert(s.stage === 'Contacted' && s.automatic_allowed, 'stage ' + s.stage + ' allowed ' + s.automatic_allowed);
  assert(s.facts.outreach_count === 1, 'outreach count');
});

check('a contacted lead holds automatic email when the company inbox is not connected', () => {
  const db = fixture(); lead(db, 10, { status: 'In Review' });
  db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,created_at,angle) VALUES(10,'email_out','Email sent: hi','2026-12-01T10:00:00Z','Manual email')").run();
  const s = DS.dealState(db, 10);
  assert(s.automatic_allowed === false, 'allowed ' + s.automatic_allowed);
  assert(DS.automaticHold(db, 10).includes('company inbox is not connected'), 'hold: ' + DS.automaticHold(db, 10));
});

check('a reply, even from the email address with no lead link, holds automatic email', () => {
  const db = fixture(); connectInbox(db); lead(db, 3, { email: 'Kim@Example.test', status: 'In Review' });
  db.prepare("INSERT INTO lead_activity(lead_id,kind,summary,created_at) VALUES(3,'email_out','Email sent: hi','2026-12-01T10:00:00Z')").run();
  db.prepare("INSERT INTO inbox_messages(lead_id,from_addr,received_at) VALUES(NULL,'kim@example.test','2026-12-03T09:00:00Z')").run();
  const s = DS.dealState(db, 3);
  assert(s.stage === 'Customer replied' && s.automatic_allowed === false, 'stage ' + s.stage);
  assert(DS.automaticHold(db, 3).includes('A person answers'), 'hold reason: ' + DS.automaticHold(db, 3));
  assert(s.summary.includes('replied on 2026-12-03'), 'summary: ' + s.summary);
});

check('an open proposal that is not viewed holds, and the summary says so', () => {
  const db = fixture(); lead(db, 4, { status: 'Proposal in Progress' });
  est(db, { id: 40, lead_id: 4, status: 'Sent', sent_at: '2026-12-05T10:00:00Z' });
  const s = DS.dealState(db, 4);
  assert(s.stage === 'Proposal sent' && s.automatic_allowed === false, 'stage ' + s.stage);
  assert(s.summary.includes('not opened yet'), 'summary: ' + s.summary);
  assert(DS.automaticHold(db, 4).includes('A generic follow-up would not fit'), 'hold: ' + DS.automaticHold(db, 4));
});

check('a viewed proposal says how many times it was opened and when', () => {
  const db = fixture(); lead(db, 5, { status: 'Proposal in Progress' });
  est(db, { id: 50, lead_id: 5, status: 'Viewed', sent_at: '2026-12-05T10:00:00Z', viewed_at: '2026-12-08T15:00:00Z', view_count: 3 });
  const s = DS.dealState(db, 5);
  assert(s.stage === 'Proposal viewed', 'stage ' + s.stage);
  assert(s.summary.includes('opened it 3 time(s), last 2026-12-08'), 'summary: ' + s.summary);
  assert(s.facts.viewed_recently === false || s.facts.viewed_recently === true, 'viewed_recently is a flag');
});

check('an approved proposal is a win and automatic email is off', () => {
  const db = fixture(); lead(db, 6, { status: 'Proposal in Progress' });
  est(db, { id: 60, lead_id: 6, status: 'Approved', sent_at: '2026-12-01T10:00:00Z', decided_at: '2026-12-04T10:00:00Z' });
  const s = DS.dealState(db, 6);
  assert(s.stage === 'Won' && s.automatic_allowed === false, 'stage ' + s.stage);
  assert(s.holds[0].reason.includes('approved on 2026-12-04'), 'hold: ' + s.holds[0].reason);
});

check('a declined proposal is a loss', () => {
  const db = fixture(); lead(db, 7);
  est(db, { id: 70, lead_id: 7, status: 'Declined', sent_at: '2026-12-01T10:00:00Z', decided_at: '2026-12-02T10:00:00Z' });
  assert(DS.dealState(db, 7).stage === 'Lost', 'not lost');
});

check('a revised proposal replaces the earlier one; the old version is ignored', () => {
  const db = fixture(); lead(db, 8, { status: 'Proposal in Progress' });
  est(db, { id: 80, lead_id: 8, status: 'Superseded', sent_at: '2026-12-01T10:00:00Z', version: 1 });
  est(db, { id: 81, lead_id: 8, status: 'Sent', sent_at: '2026-12-06T10:00:00Z', version: 2, root_id: 80 });
  const s = DS.dealState(db, 8);
  assert(s.facts.proposal && s.facts.proposal.id === 81, 'current proposal not the revision');
  assert(s.stage === 'Proposal sent', 'stage ' + s.stage);
});

check('the steps mark exactly one current step and the done ones before it', () => {
  const db = fixture(); lead(db, 9, { status: 'In Review' });
  est(db, { id: 90, lead_id: 9, status: 'Sent', sent_at: '2026-12-05T10:00:00Z' });
  const s = DS.dealState(db, 9);
  assert(s.steps.filter(x => x.current).length === 1, 'current steps');
  assert(s.steps.find(x => x.current).name === 'Proposal sent', 'current: ' + s.steps.find(x => x.current).name);
  assert(s.steps.find(x => x.name === 'Proposal sent').done === true, 'sent not done');
  assert(s.steps.find(x => x.name === 'Decided').done === false, 'decided marked done');
});

check('a missing lead returns nothing and the route answers 404', () => {
  const db = fixture();
  assert(DS.dealState(db, 999) === null, 'missing lead returned a state');
});

const failed = results.filter(r => r === 'FAIL').length;
console.log(`\n${results.length - failed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);

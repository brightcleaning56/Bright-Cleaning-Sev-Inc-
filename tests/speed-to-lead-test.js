// Speed to lead, checked in-process. Covers: the first person contact is the one that counts (not a system
// email, the customer's own message, or opening the lead); minutes are measured from lead creation; the median
// and the share within target are right; a lead with no contact is counted as not contacted; and nothing is written.
// Run: node tests/speed-to-lead-test.js
const Database = require('better-sqlite3');
const { speedToLead, isPersonContact, minutesBetween, median, summarize } = require('../speed-to-lead');

const results = [];
function check(name, fn) {
  try { const ev = fn(); results.push('PASS'); console.log('PASS  ' + name + (ev ? ' — ' + ev : '')); }
  catch (e) { results.push('FAIL'); console.log('FAIL  ' + name + ' -> ' + e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

check('a system email is not a person contact', () => {
  assert(!isPersonContact({ kind: 'email_out', actor: 'System' }), 'System email counted');
  assert(!isPersonContact({ kind: 'email_out', actor: 'system (daily review)' }), 'system review counted');
});
check('opening the lead or a customer message is not a person contact', () => {
  assert(!isPersonContact({ kind: 'viewed', actor: 'owner@example.test' }), 'view counted');
  assert(!isPersonContact({ kind: 'text_in', actor: 'Customer' }), 'customer text counted');
});
check('a logged call by a team member is a person contact', () => {
  assert(isPersonContact({ kind: 'call_attempt', actor: 'info@brightclean.net' }), 'call attempt not counted');
});
check('minutes are measured between creation and contact, and never negative', () => {
  assert(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T10:45:00Z') === 45, 'expected 45');
  assert(minutesBetween('2026-12-01T10:00:00Z', '2026-12-01T09:00:00Z') === null, 'negative must be null');
});
check('median of an odd and an even list', () => {
  assert(median([5, 1, 9]) === 5, 'odd');
  assert(median([10, 20, 30, 40]) === 25, 'even');
  assert(median([]) === null, 'empty');
});
check('summary: share within target counts only answered leads', () => {
  const s = summarize([{ minutes: 10 }, { minutes: 90 }, { minutes: null }], 60);
  assert(s.answered === 2 && s.not_contacted === 1, 'counts');
  assert(s.within_target === 1 && s.within_target_pct === 50, 'share ' + s.within_target_pct);
});

check('database: first person contact per lead, system ignored', () => {
  const db = new Database(':memory:');
  const now = Date.now();
  const iso = (mins) => new Date(now - mins * 60000).toISOString();
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, created_at TEXT, email TEXT);
    CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, kind TEXT, summary TEXT, detail TEXT, actor TEXT, created_at TEXT);`);
  const addLead = (id, createdMinsAgo) => db.prepare('INSERT INTO leads VALUES(?,?,?,?)').run(id, 'bid', iso(createdMinsAgo), null);
  const act = (lead, kind, actor, minsAgo) => db.prepare('INSERT INTO lead_activity(lead_id,kind,summary,actor,created_at) VALUES(?,?,?,?,?)').run(lead, kind, 'x', actor, iso(minsAgo));
  addLead(1, 120); act(1, 'email_out', 'System', 119); act(1, 'call_attempt', 'owner@example.test', 100); // 20 min
  addLead(2, 120); act(2, 'viewed', 'owner@example.test', 119);                                        // never contacted
  addLead(3, 120); act(3, 'conversation', 'owner@example.test', 60);                                  // 60 min, on target
  const before = db.prepare('SELECT COUNT(*) n FROM lead_activity').get().n;
  const s = speedToLead(db, { days: 30, targetMinutes: 60 });
  assert(s.leads === 3, 'leads ' + s.leads);
  assert(s.answered === 2 && s.not_contacted === 1, 'answered ' + s.answered);
  assert(s.median_minutes === 40, 'median ' + s.median_minutes);
  assert(s.within_target === 2, 'within ' + s.within_target);
  assert(db.prepare('SELECT COUNT(*) n FROM lead_activity').get().n === before, 'speed-to-lead wrote rows');
  return 'median ' + s.median_minutes + ' min, ' + s.within_target_pct + '% within ' + s.target_minutes + ' min';
});

check('database: calls and sent email count; automated and missed ones do not', () => {
  const db = new Database(':memory:');
  const now = Date.now();
  const iso = (mins) => new Date(now - mins * 60000).toISOString();
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, kind TEXT, created_at TEXT, email TEXT);
    CREATE TABLE lead_activity(id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, kind TEXT, summary TEXT, detail TEXT, actor TEXT, created_at TEXT);
    CREATE TABLE calls(id INTEGER PRIMARY KEY, lead_id INTEGER, direction TEXT, outcome TEXT, created_at TEXT);
    CREATE TABLE email_log(id INTEGER PRIMARY KEY, to_addr TEXT, status TEXT, sent_by TEXT, created_at TEXT);`);
  const addLead = (id, createdMinsAgo, email) => db.prepare('INSERT INTO leads VALUES(?,?,?,?)').run(id, 'bid', iso(createdMinsAgo), email || null);
  // Lead 1: missed inbound call, then a team member's outbound call 30 min after creation.
  addLead(1, 120, 'pat@example.test');
  db.prepare('INSERT INTO calls(lead_id,direction,outcome,created_at) VALUES(?,?,?,?)').run(1, 'Inbound', 'Missed', iso(115));
  db.prepare('INSERT INTO calls(lead_id,direction,outcome,created_at) VALUES(?,?,?,?)').run(1, 'Outbound', 'Answered', iso(90));
  // Lead 2: an email a person sent 10 min after creation. A system send to the same address must not count.
  addLead(2, 120, 'kim@example.test');
  db.prepare('INSERT INTO email_log(to_addr,status,sent_by,created_at) VALUES(?,?,?,?)').run('ops@other.test, kim@example.test', 'sent', 'owner@example.test', iso(110));
  db.prepare('INSERT INTO email_log(to_addr,status,sent_by,created_at) VALUES(?,?,?,?)').run('kim@example.test', 'sent', 'System', iso(100));
  // Lead 3: partial address match only (samantha@ is not sam@). Not contacted.
  addLead(3, 120, 'sam@example.test');
  db.prepare('INSERT INTO email_log(to_addr,status,sent_by,created_at) VALUES(?,?,?,?)').run('samantha@example.test', 'sent', 'owner@example.test', iso(100));
  const s = speedToLead(db, { days: 30, targetMinutes: 60 });
  assert(s.answered === 2 && s.not_contacted === 1, 'answered ' + s.answered + ' not ' + s.not_contacted);
  // Lead 1 first contact is the outbound call at 30 min; lead 2 is the person's email at 10 min. Median 20.
  assert(s.median_minutes === 20, 'median ' + s.median_minutes);
  assert(s.within_target === 2, 'within ' + s.within_target);
  return 'calls and person email counted; median ' + s.median_minutes + ' min';
});

const failed = results.filter((x) => x === 'FAIL').length;
console.log('\n' + (results.length - failed) + ' PASS, ' + failed + ' FAIL');
if (failed) process.exit(1);

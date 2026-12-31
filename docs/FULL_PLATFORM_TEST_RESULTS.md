# Full platform test results (draft)

Only read-only evidence is recorded here so far. No test records were created, no messages sent, and no calls placed. A test is not PASS unless its complete behaviour was verified end to end.

## Completed read-only checks

| Check | Evidence | Result |
|---|---|---|
| Admin signed in and loads | Browser session as owner (earlier), health endpoint | Loads |
| Email Center list loads | GET /api/admin/email-center | HTTP 200, 1,849 rows at last count |
| Calls list loads | GET /api/admin/calls | HTTP 200, 227 call records, sample call 227 |
| Phone control status | GET /api/admin/calls/227/control | enabled: true |
| Mailbox identity | GET /api/admin/m365/status | Connected, Mail.ReadWrite granted, account on brightclean.net |
| Audit log readable | GET /api/admin/audit-log | Readable; entries as recorded |

## Not yet tested

Every control on the Communication Dashboard and Communication Center, page by page, with the required categories (loading, buttons, forms, dropdowns, search, tables, notifications, refresh, mobile, permissions). To be recorded as each page is read.

## Communication Dashboard and Communication Center: read-only walkthrough (2026-12-31)

Method: signed-in Chrome tab on brightclean.net/admin, page text and control lists read with JavaScript; GET requests only. No button was clicked, no record created, no message sent, no call placed.

| Page (view id) | Loads | Visible controls | Traced to code | Live data checked | Result |
|---|---|---|---|---|---|
| Command Center (overview) | Yes, no console errors | 132 | Partly: KPIs, alerts, communications card, Quick Add menu | GET command-center?days=30 (200) | Loads. Defects C-8, C-9; C-10, C-11 need checks |
| Calls (calls) | Yes | 81 | Partly: Log call, dial pad, tabs (queue/all/voicemail/history), filters, search | GET /api/admin/calls (200, 227 rows) | Loads. Approve/Reject controls on the page not yet traced |
| Client messages (clientmsgs) | Yes | 40+ | Not yet | Counts on page: 6 customer, 0 lead, 2 unread, 3 needs reply | Loads; controls not yet traced |
| Email Center (emails) | Yes | 40+ | Earlier passes (see defect register) | Counts on page: 1845 all, 1583 sent, 22 failed, 4 scheduled | Loads; earlier delete work covered |

Not yet walked: Issues (issues), Compose/New message forms, Templates, Automations, Email Settings, block-address form, Voicemail playback, AI call approvals, the Command Center "New" menu and Quick Add destinations. No submit or send was performed for any of these.

## Issues, Calls actions, Email Center forms: read-only pass (2026-12-31)

| Control | Traced to code | Live data checked | Result |
|---|---|---|---|
| Issues: Create new item | admin.js:8492 opens the issue form; POST /api/admin/issues (issues.js:167) | Not submitted | Code traced; not verified end to end |
| Issues: Export CSV | admin.js:8493 | Not run | Code traced; not verified |
| Issues: tabs and filters | admin.js:8517; GET /api/admin/issues (200, 8 open, 43 total) | Counts compared | Loads. Counter labels unclear (C-13) |
| Issues: delete | issues.js:294: only notes can be deleted, only by author or owner; others are closed | Not run | Guard reads correctly in code; not tested live |
| Calls: Approve / Reject (on AI call lessons) | admin.js:5437 to POST /api/admin/call-learning/:id/approve or reject (ai.js:395), owner or manager only, logged | Not run | Code traced; not verified |
| Email Center: Compose | admin.js:7799 opens the compose form; POST /api/admin/email-center/compose (emailcenter.js:383) sends a real email | Not opened or submitted (would send email) | Code traced only |
| Email Center: Templates | admin.js:7797 reads GET /api/admin/conversations?box=All | Live: 4 templates returned | Loads |
| Email Center: Block address | admin.js:7855 POST /api/admin/email-suppression; GET returns 200 | Not submitted | Code traced; GET loads |
| Email Center: Email Settings | admin.js:7798 sets #settings | Not followed | Needs check (C-12) |

- C-12 (Email Settings button): live check. Clicking the button opened System Settings at General; no email tab exists. Result: FAIL (wrong destination). Chrome tab closed after.

## Communication pass: remaining controls (2026-12-31)

| Control | Route (server) | Result |
|---|---|---|
| Client messages: New message | admin.js:1396; POST /api/admin/messages/sms (followups.js:280) | Traced. Sends a real text on submit, so not submitted. Duplicate rule fixed (C-7). |
| Client messages: Templates | admin.js:1388; list from GET /api/admin/conversations | Traced; live list returns 4 templates. |
| Client messages: Automations | admin.js:1392 static text drawer | Traced. Text is descriptive only. Settings link C-14. |
| Client messages: Conversation state (Open/Waiting/Closed, owner, follow-up) | POST /api/admin/conversations/:key/state (clientmsgs.js:176); syncs the work queue | Traced; not changed live. |
| Client messages: internal note | POST /api/admin/conversations/:key/note (clientmsgs.js:194) | Traced; not written live. |
| Calls: detail panel | GET /api/admin/calls/:id/detail, /customer, /issue, /transcribe, /transcribe-status (all routes exist) | Traced; not run live. |
| Calls: recording playback | GET /api/admin/calls/:id/recording (calls2.js:844), owner or manager only, consent checked, every attempt logged | Traced; not played live. |
| Calls: work actions (handle, wait, cancel, schedule) | POST /api/admin/calls/:id/work (workqueue.js:721) | Traced; not run live. Schedule partial-save risk (C-4). |
| Command Center Quick Add | admin.js:1033: New lead, Log call, Estimator, Add customer, Create task (opens work queue tasks), Upload drawings | Traced. Not executed. |
| Command Center Quick Actions | admin.js:1064-1067: Send SMS opens Client messages; Create Estimate and New Proposal both open the estimator | Traced. C-15. |

## CRM pass: Leads and Customers (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Leads page loads | Visible controls read; 470 "All Leads" tab | Loads |
| Leads count vs API | /api/admin/leads: 567 total, 89 archived | Plausible (470 active, not confirmed by code) |
| Follow-up count | Tab "Follow-Ups 468" = API stage followup 468 | Match |
| Pipeline tiles | Won 0 on page vs 7 Won in API | Needs check (C-16) |
| Customers page loads | 341 rows; footer "341 of 341" | Loads; count matches API (341 Active 340, Inactive 1) |
| Lead delete | admin-ext.js:35; roles.js:84: DELETE on any route is owner or manager only | Code: correct role gate. Not run live. |
| Lead bulk review | admin-ext.js:321: owner, manager, staff, sales | Code traced; not run |
| Customer create | ops.js:165: validates name or company, email format, requires contact method, duplicate match returns 409 | Code traced; not run live |
| Customer contacts, properties, notes, next action, email | crm.js:144-325 routes | Code traced; not run live |
| Lead conversion (won, convert, confirm, retry) | lead-conversion.js:324-332, leadstage.js:190 | Code traced; not run live |

## CRM pass: customer detail and lead conversion (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Customer detail opens | Opened customer 69 (Nelson Construction & Development) from the list; tabs read | Loads |
| Customer detail counts vs API | Page tabs vs GET /api/admin/customers/69/profile: contacts 1, properties 1, notes 1, calls 2, emails 0, issues 0, estimates 0, proposals 1, contracts 0, projects 0, invoices 0, documents 0 | All match |
| Lead history on customer | Profile lead_history 1; leads 3 | Consistent with the page; not compared row by row |
| Conversion routes | lead-conversion.js:324-332: won, owner, notes, retry, confirm (all role-gated via canWork); customer link is owner or manager only (canLink) and recorded | Code traced; not run live |
| Customer-match redaction | lead-conversion.js:318: error text that names candidate customers is shown only to owner and manager | Code traced |
| Customer contacts, properties, notes, next action, email | crm.js:144-325 | Code traced; not run live |

Not yet walked live: an individual lead detail page and the conversion steps on it. Both need a lead to be opened, and conversion actions would change records, so they stay untested.

## Sales pass: estimates, proposals, contracts, takeoffs, scopes (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Proposals page loads | Visible controls read; 10 detail rows visible | Loads |
| Proposals pending count | Page "Proposals pending 6 $574,779.84"; Command Center shows 6 and $574,779.84; API Sent 3 + Viewed 3 | Match |
| Estimate status counts | GET /api/admin/estimates: 27 rows (Approved 9, Superseded 6, Sent 3, Viewed 3, Withdrawn 3, Ready 1, Draft 2) | Read; status tabs not counted live |
| Contract list counts | Page tabs "All (4) Active (4)" from non-archived rows. API: 10 contracts, 6 archived, 4 live (all Active, $203,247.22) | Match. Tab counts exclude archived (admin.js:4604, documented in code) |
| Contract totals | contracts2 KPI executed 4 / $203,247.22 | Match |
| Takeoffs page | Loads; priced rows #33 and #34 | Loads |
| Scopes page | Loads; import price book, add, search, category and show filters visible | Loads; import not run |
| Send estimate | server.js:139 PATCH blocks Approved/Declined unless the client approved online; send checks insurance and flags | Code traced; not run live |
| Record approval | server.js:212: owner or manager only | Code traced |
| Approve | approvals.js:89: owner or manager only | Code traced |
| Follow-ups | followups.js:229-256: create, cancel, send | Code traced; not run live |
| Estimate delete | admin-ext.js:155: DELETE owner or manager only (roles.js:84) | Code traced |
| Create contract | server.js:235 POST create-contract | Code traced |

## Operations pass: projects, scheduling, quality, documents (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Projects page loads | 4 non-archived projects; tab counts Contracted 2, Active 1, Completed 1, Archived 6 | Match the API statuses (In Progress shown as Active) |
| Projects contract value | Page $203,247.22 | Matches contract KPI from the Sales pass |
| Projects delete | No delete route exists for projects; archive only | Code: safe by design |
| Scheduling page loads | Calendar, Dispatch board, Employees, Time sheets; today's jobs 0 | Loads. Counts not compared to the API |
| Quality page loads | Complaint stages and tabs; Pending 1 | Loads. Complaint API 2 (closed 1, escalated 1); Command Center shows 1 open and 1 escalated, consistent |
| Quality "All inspections (4)" | Not traced | Needs check (C-19) |
| Documents page loads | 430 files; Drawings 19; Photos 405 | Loads; category totals miss 6 files (C-18) |
| Inspection and complaint writes | Routes exist: inspections POST/PATCH/DELETE, quality complaints stage, reinspection, corrective, notes | Code traced; not run live |
| Employee and crew writes | Routes exist for employees, PIN, onboarding, time off, crew messages | Code traced; not run live |

## Finance pass: invoices, subscriptions, accounting overview (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Invoices page loads | 5 invoices; tabs All 5, Sent 1, Paid 1, Void 3 | Loads; counts match the API |
| Billed, collected, outstanding | Billed $10,779.18 = non-void amount + tax (546 + 38.22 + 9528 + 666.96); collected $10,194.96 = paid; outstanding $584.22 = 546 + 38.22 | Match the invoice data, tax-inclusive |
| Accounting overview totals | Revenue $10,074.00 = 546 + 9528 (before tax) | Match; basis differs from outstanding (C-21) |
| Command Center outstanding | Shows $546.00 | Mismatch with $584.22 (C-20) |
| Subscriptions page | 1 subscription, Cancelled ("ZZ TEST Subscription"); "Create draft invoices" control present | Loads. Create draft invoices not run |
| Invoice write routes | invoices/:id/payment, send, void-reason, refund, credit-note, tax, override, review, earn, move-project | Route paths exist (see roles.js money rules); not run live |
| Payment delete | app.delete('/api/admin/payments/:id') | Route exists; the role rule allows only owner or manager (roles.js:84) |
| Expenses, job costing, reconciliation, ledger, accounting settings, reports | Not walked in this pass | Not yet tested |

## Finance pass 2: accounting tabs (2026-12-31, read-only)

| Tab | Live check | Code check | Result |
|---|---|---|---|
| Expenses | Tabs: Workspace 9, Paid 4, Open 2, Void 3, Company bills 5, Job expenses 1. GET /api/admin/expenses (route returns "bills"): 9 bills, Paid 4, Open 2, Void 3 | Bill actions exist (approve, pay, receipt, void) | Counts match. Overview "Total expenses $3,646.44" not reconciled to bills ($2,712.67 incl. voids) and job costs. Needs check |
| Job costing | Loads; task budget lookup by project number | Route under owner or manager gate (roles.js:139) | Loads; lookup not run |
| Reconciliation | Loads: unreconciled 0; import, match, adjust, complete steps | Bank routes owner or manager (bank-connections.js) | Loads; import and match not run |
| Ledger & Audit | Journal loads, latest entry #54 Paid bill $322.00; export CSV controls; adjust, reverse, close-period controls | roles.js:143 adjustments and reversals owner or manager; roles.js:153 close period owner only; roles.js:139 ledger reads owner or manager | Loads; write actions not run |
| Accounting settings | Burden, sales tax and overtime rate with Save buttons; text says only the owner can change them | roles.js:154 rates owner only | Loads; not changed |
| Reports | Run report for 9 report types, period presets | Not traced | Loads; reports not run |

## Workforce pass: employees, crew facts, users (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Employees list (Schedule, Employees tab) | Page shows 3 named crew rows with Edit, Message, Time off, Onboarding, Crew link, Crew PIN. GET /api/admin/employees: 4 total, 3 active, 1 inactive | Loads. Shows 3 rows; the inactive one is not visible on the page (needs check: how to view inactive staff) |
| Crew facts | Loads. GET /api/admin/crew-metrics?days=30 (the page's endpoint): 3 crew rows | Loads; count matches active crew |
| Crew facts gate | roles.js:126: owner only | Code: correct |
| Users list | GET /api/admin/users: 200, 2 users | Loads; visible only to owner and manager (roles.js:132) |
| Add or remove user | roles.js:127: owner only | Code: correct; not run |
| Change role | admin-ext.js:490: owner only, valid roles checked | Code: correct; not run |
| Reset password | POST /api/admin/users/:id/reset-password | Route exists; not run (would change credentials) |
| Employee add or edit | POST /api/admin/employees; PATCH /api/admin/employees/:id | Routes exist; not run |
| Crew PIN, onboarding, time off | POST routes exist | Routes exist; not run |

## Reports pass (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Reports page loads | Overview, P&L, A/R aging, Labor, Project profitability, Scheduled reports; period presets; AI question box | Loads |
| P&L arithmetic | Invoiced $10,074.00 - recorded costs $1,195.66 = job margin $8,878.34; minus operating expenses $2,450.78 = net profit $6,427.56 | Arithmetic correct |
| P&L vs accounting overview | Costs $1,195.66 + $2,450.78 = $3,646.44 (the accounting overview's total expenses) | Match |
| P&L collected vs invoiced | Collected $10,194.96 vs invoiced $10,074.00 | Basis mismatch (C-21) |
| Exports (accounting, payroll) | admin-ext.js:405-449: money exports for managers and office staff; pay exports for owner and manager; payroll file-number summary owner only | Gates correct in code. Not downloaded (needs your permission) |
| QuickBooks invoice export | admin-ext.js:411-420: Balance = amount - paid (no tax) | Defect (extends C-20) |
| AI "What the results suggest" | Reports "1 decided proposal" | Needs check (C-23) |

## Marketing pass (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| Marketing page loads | /admin/marketing: 15 sections (Overview, AI Autopilot, Campaigns, AI Studio, Keyword intelligence, Sales learning, Prospects, Content calendar, Social publishing, Google Ads, Meta Ads, Local SEO, Lead attribution, Performance and ROI, Settings and connections) | Loads, no console errors checked |
| Campaigns | GET /api/admin/marketing/campaigns: 2 (1 active, 1 paused) | Matches summary (total 2, active 1) |
| Spend | Summary spend $51.87 (all time) | Not compared to the Google Ads account |
| Contracts and payments from marketing | Summary: contracts 2; payments 1 for $10,194.96 | Matches the Sales and Finance figures |
| Connections | Google Ads connected, synced today; Search Console connected, never synced | C-25 |
| Campaign create | POST /api/admin/marketing/campaigns: created as a draft with no approval | Code traced |
| Budget, status, approve, provider connect | roles.js:146 owner only | Code traced; not run |
| Prospects approve, lead, outreach | roles.js:149 owner only | Code traced; not run |

## Settings and Administration pass (2026-12-31, read-only)

| Check | Evidence | Result |
|---|---|---|
| System Settings: all 10 tabs | General 92 controls, Phone 24, AI Receptionist 34, Users 19, Automation 16, Approval Rules 16, Integrations (API) 13, Backups 26, System health 14, Security 24 | All tabs open; text not fully read |
| System health | /api/admin/system-health: 24-hour window, 0 errors | Loads |
| Backups | /api/admin/backups: 14 kept, encrypted; latest 2026-12-30 08:06 UTC | Loads; freshness C-29 |
| MFA | /api/admin/mfa: enabled and required for the owner | Matches the security requirement |
| API keys | /api/admin/api-keys: 3 keys | Loads; create and revoke owner-only (roles.js) |
| Approval rules | /api/admin/approval-rules: loads with can_change | Loads |
| Settings read | /api/admin/settings: business, settings, email configured, schedule, log | Loads |
| Activity log | Page: 250 loaded, 8 events today, sign-ins today 0 | Loads; C-27, C-28 |
| Automation endpoint | /api/admin/automation returns 404 | Not a defect if the page uses another path; not traced |
| Settings writes | roles.js: system settings owner or manager; backups, API keys, users, role changes owner only | Code correct; not run |

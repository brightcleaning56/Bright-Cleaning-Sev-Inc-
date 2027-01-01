# Platform audit, Phase 1: inventory (started 2027-01-01)

Status: **partial**. This is the first pass. Route and menu counts are from static search of the code. Per-button and per-function inventory is not done yet. Nothing here is marked PASS. A feature is PASS only after Phase 2 shows its saved result.

Method: search of the repo at `e0f71d8` (deploy branch). Route counts come from `app.get/post/put/patch/delete` calls found by grep. Routes registered another way (for example through a router object) may be missed, so treat the totals as a lower bound.

## 1. Admin navigation (public/admin/index.html)

25 top-level views are registered with `data-view`:

accounting, activity, calls, clientmsgs, contracts, crewfacts, customers, documents, emails, insurance, invoices, issues, leads, overview, projects, proposals, quality, reports, schedule, scopes, settings, subscriptions, takeoffs, website, workqueue

Not yet inventoried: the submenus, buttons, and controls inside each view.

## 2. API routes by module (static count)

Total registrations found: 754.

| Module file | Routes | Area (by name) |
|---|---|---|
| calls2.js | 65 | calls |
| sched.js | 42 | schedule, time |
| marketing.js | 39 | marketing |
| admin-ext.js | 32 | admin |
| pm.js | 28 | projects |
| workqueue.js | 26 | work queue |
| suite.js | 23 | takeoffs, misc |
| server.js | 23 | core |
| crm.js | 20 | CRM |
| marketing-providers.js | 19 | marketing |
| m365.js | 19 | Outlook |
| crew-units.js | 18 | crews |
| ai.js | 18 | AI assistant |
| emailcenter.js | 17 | email center |
| qc.js | 16 | quality |
| portal.js | 16 | client portal |
| expenses.js | 16 | expenses |
| ops.js | 14 | operations |
| contracts2.js | 14 | contracts |
| issues.js | 11 | issues |
| invoices2.js | 11 | invoices |
| complaints.js | 11 | complaints |
| unit-requests.js | 10 | unit requests |
| reports2.js | 10 | reports |
| followups.js | 9 | follow-ups |
| marketing-prospects.js | 8 | marketing |
| lead-conversion.js | 8 | lead to customer |
| insurance.js | 8 | insurance |
| command.js | 8 | command center |
| clientmsgs.js | 8 | client messages |
| change-orders.js | 8 | change orders |
| bids.js | 8 | bids |
| sitemedia.js | 7 | site media |
| invoice-ledger.js | 7 | invoice ledger |
| docs2.js | 7 | documents |
| mfa.js | 6 | sign-in security |
| approvals.js | 6 | approvals |
| scopes.js | 5 | scopes |
| monitoring.js | 5 | monitoring |
| marketing-location-pages.js | 5 | marketing |

Remaining files with fewer routes are not listed here.

## 3. Business workflows named in the process (status)

| Workflow | Modules involved (found in code) | Phase 2/3 status |
|---|---|---|
| Lead to customer | leads, lead-conversion.js, crm.js | NOT VERIFIED |
| Customer to estimate | estimates, crm.js | NOT VERIFIED |
| Estimate to project | pm.js, estimates | NOT VERIFIED |
| Project to operations | sched.js, crew-units.js | NOT VERIFIED |
| Project to invoice | invoices2.js, invoice-ledger.js | NOT VERIFIED |
| Invoice to payment | invoice-ledger.js, invoices2.js | NOT VERIFIED |
| Customer communication | emailcenter.js, m365.js, clientmsgs.js, calls2.js | Email: partly tested in phase 3 (see EMAIL_PHASE3_PLAN). Calls and SMS: NOT VERIFIED |
| Marketing to CRM | marketing*.js, crm.js | NOT VERIFIED |
| Employee management | sched.js, people, mfa.js | NOT VERIFIED |

## 4. What is still needed for Phase 1 to be complete

- For each of the 25 views: list every submenu, button, form, and its API call, from the rendered code in public/admin/admin.js.
- For each of the 754 routes: confirm the file, method, path, and permission check. Routes with no permission check must be listed.
- Check for routes registered outside `app.*` calls.
- Record the external services each route touches (Outlook, SMS, email provider, Stripe or payment if any).

## 5. Limits

- No live writes, sends, or deletions were done for this inventory.
- Counts may include duplicates or test-only routes; verify before using them as a final number.

## 6. Route protection (static scan, 2027-01-01)

- Admin API: every `/api/admin/*` request passes the guard in server.js:83 (`app.use('/api/admin', ...)`) before any admin route runs. Routes under it are protected by that guard. Not yet verified per role.
- Crew routes (`/api/crew/...`, crew-units.js): each handler calls `crewAuth` first (crew-units.js:148 onward). Protected by token.
- Webhooks (Twilio, Plaid, Outlook notify): no session auth by design. calls2.js uses `hook(...)` for Twilio; m365.js:362 checks the notify secret. Signature checks not yet verified one by one.
- Public token pages and APIs, no session auth by design: `/api/contract/:token` (view, PDF, sign, decline), `/api/proposal/:token/pdf`, `/change-order/:token`, `/api/quotes`, `/api/quote-schema`, `/api/integrations/leads`, `/t/o/:file` (email open tracking), `/api/csp-report`, `/health`, `/api/health`.
- Login: `/api/admin/login/mfa` has its own rate limit (mfa.js:72).

Still to verify in Phase 2: each token route rejects a wrong or expired token, and the sign and decline routes cannot be replayed.

## 7. Live view walk (read-only, surface pass, 2027-01-01)

Method: the owner signed in on Chrome tab 1635758299. Each of the 25 views was opened by its hash (`/admin/#<view>`) and its page text was read. No buttons were clicked, nothing was submitted, and no downloads were triggered. Control-level detail (every button, form and API call) is NOT yet captured for any view, so each view below is PARTIAL.

| View | Loaded | Notes from page text (read-only) |
|---|---|---|
| overview (Command Center) | yes | KPI tiles; "Needs attention" 169; "Leads not contacted" 266; Autopilot awaiting decision 1; Revenue (collected) $6,261.46. Tile totals differ from CRM view (New 121 vs New 2), so period/definition must be checked. |
| workqueue (Today's Work) | yes | Table header only; no items in the text read. Partial. |
| leads (CRM) | yes | Header says "Showing 1–25 of 98" while the tab says "All Leads 480" and the KPI says "Total Leads 200". Three different counts; needs a defect check. |
| customers | yes | List shows "Choose a customer" with no rows in the text read. Partial. |
| issues | yes | 44 items; Open 8; Overdue 6. Customer filter lists a record named "TEST - delete after crew receipt test" and "Owner test call (TEST)". Test records are present on live. |
| calls | yes | 231 calls; 11 live queue. Test row "Owner test call (TEST)" present (Dec 24, 2026). |
| emails | yes | Email Center header loaded; list body empty in text read. Partial. |
| clientmsgs | yes | Empty state ("Select a conversation"). Partial. |
| proposals | yes | 21 proposals; per-row Details/Edit. Status counts consistent with header. |
| contracts | yes | 4 active; contract "TEST crew receipt job - delete after test" ($60, Draft, Not sent) and "ZZ TEST live flow job" ($2,000, Active) are on live. |
| projects | yes | 4 projects; PJT-2026-1011 contracted, $52,002. |
| invoices | yes | 5 invoices incl. TEST-SEND-0001 ($25, Void, "TEST - not a real customer"). Payments are recorded only, not processed. |
| subscriptions | yes | 1 subscription "ZZ TEST Subscription" (Cancelled) on live. |
| schedule | yes | "Nothing scheduled in this range" for the default range. |
| quality | yes | 1 complaint case (QC-1001) escalated, overdue since Nov 7, 2026. |
| reports | yes | Partial; "1 of 5 decided proposals needed" message; paid revenue by lead source shows "api" $9,528. |
| crewfacts | yes | Owner-only view. Three crew rows with completion and on-time rates. Not used for decisions per its own note. |
| accounting | yes | Revenue (before tax) $10,074; expenses $3,646.44; margin 88.13%. Sub-tabs (Expenses, Job Costing, Reconciliation, Ledger & Audit, Settings) not yet opened. |
| documents | yes | 430 files, 851 MB; 12 awaiting AI reading. |
| takeoffs | yes | 2 AI takeoffs, both "Estimated". One shows 0 building SF and 0 lines. Needs check. |
| scopes | yes | 96 scope items; "Need a price" 0. Partial. |
| website | yes | Gallery 31; 11 shown on site. Partial. |
| activity | yes | 29 events today; 2:22 PM sign-in with two-step code (owner sign-in). |
| insurance | yes | Empty state ("No certificates yet"). |
| settings | yes | System status "All systems operational"; W-9 on file; Save profile form present. Sub-tabs not yet opened. |

### Findings from the walk (to verify, not yet defects)

1. Test records are on the live system: issues (TEST customer), calls (Owner test call), contracts (TEST crew receipt job; ZZ TEST live flow job), invoices (TEST-SEND-0001), subscriptions (ZZ TEST Subscription). The earlier owner-action list covers some of these. Each needs an owner decision before deletion. No deletion was done.
2. Lead count mismatch: overview 121 new, CRM "Total Leads 200", CRM "All Leads 480", CRM list "Showing 1–25 of 98". Likely different definitions; must be confirmed in Phase 2 before a defect is logged.
3. Quality case QC-1001 is overdue (respond-by Nov 7, 2026). Owner decision needed on the case.
4. Takeoff with 0 building SF and 0 lines (takeoffs view). Needs check.

### Still to do in Phase 1

- Open each view's primary controls (read_page interactive) and record buttons, forms and API calls.
- Check role gating by comparing owner and manager views (no staff or manager accounts created on live).
- Open accounting sub-tabs and settings sub-tabs.

## 8. Control inventory pass (read-only, interactive elements, 2027-01-01)

Method: each view was opened by hash and its interactive elements read (read_page, filter "interactive"). The left navigation (17 buttons plus header/search/Quick Add) repeats on every view and is not listed again. Output was capped per view, so the lists below are the first controls shown, not a complete inventory. Nothing was clicked.

- **overview:** period selector (7/30/90/365 days); KPI tiles are buttons (New Leads, Proposals Sent, Approved, Revenue, Active Projects, Needs attention); Sales Pipeline toggle; Quick Actions toggle; "AI handoffs" toggle (live setting, NOT touched).
- **workqueue:** Add Work Item; End-of-day report; filter chips (Needs attention, Due today, Overdue, Waiting, Scheduled, Completed); My work / All work; Type filter (Emails 91 and others).
- **leads:** period selector (30 / 7 / all); Export CSV; stage buttons (New, Contacting, Site Walkthrough, Proposal in Progress, Proposal Sent, Won, Lost); My Leads / Overdue / Not contacted / Follow-Ups; search; status filter (Open, Needs review, Being worked, Waiting on customer, ...).
- **customers:** New customer; search; status filter; sort (Recent, Name, Balance); row buttons; Call; Actions menu (Log call, New note).
- **issues:** Create new item; Export CSV; tabs (All, Issues, Tasks, Notes, Requests, Incidents); search; status, category, priority, assignee, source, customer filters.
- **calls:** Log call; Call a number; queue tabs (Call Queue, All Calls, Voicemails, Communication History); AI / Human / Escalations filters; search; AI handoffs toggle (NOT touched).
- **emails:** Compose; Email Settings; folders (Inbox, Sent, Drafts, Scheduled, Archived, Templates); scope tabs (All, Customer, Lead inquiries); search; delivery-status filter.
- **clientmsgs:** Templates; Automations; New Message; queue filters (Unread, Needs Reply, Follow-ups, Closed); Open / Closed checkboxes.
- **proposals:** New estimate; AI estimate; Export CSV; tabs (Overview, Estimates, Proposals, Bids GC, Contracts); search; status and service filters.
- **contracts:** New contract; status tabs (All, Draft, Review, Active, Renewal Due, Closed); search; status filter; sort.
- **projects:** New project; Export CSV; status tabs (All, Planning, Contracted, Awaiting approval, Ready to mobilize, Active, On hold, Completed, Archived); service and manager filters.
- **invoices:** New invoice; status tabs (All, Draft, Sent, Partially Paid, Overdue, Paid, Void); search; status filter; row actions (History, Record payment).
- **subscriptions:** Billing-month field; Create draft invoices; New subscription; row open.
- **schedule:** Crew messages; Schedule job; Add employee; Calendar / Dispatch board / Employees / Time sheets; List/Week view; range selector.
- **quality:** New inspection; Inspection templates; Export CSV; case stage filters (Open, Information needed, Investigating, Corrective action, Reinspection, Customer confirmation, Escalated, Resolved, Closed).
- **reports:** Export CSV; period selector (6 / 12 / 24 months); report tabs (Invoices for QuickBooks, Payments for QuickBooks, Payroll hours, Pay preview and ADP totals).
- **crewfacts:** period selector (30 / 90 / 180 business days). Owner-only label present.
- **accounting:** sub-tabs (Overview, Reports, Expenses, Job Costing, Reconciliation, Ledger & Audit, Settings); Run ledger sync; quick actions (Create invoice, Record payment, Add expense, Attach receipt, Run profitability report).
- **documents:** Upload files; category tabs (All, Drawings, Specifications, Addenda, Finish schedules, Photos, Other, Superseded, Archived).
- **takeoffs:** New takeoff; status summary; list rows with Price action.
- **scopes:** Import price book; Add scope item; category and status filters.
- **website:** Add photo or video; per-item Edit / Hide / Delete / reorder controls. Delete is a destructive control on a public site and must not be used in testing without owner approval.
- **activity:** Refresh; Export CSV; event list.
- **insurance:** Add certificate.
- **settings:** tabs (General, Phone & Communication, AI Receptionist, Users & Access, Automation, Approval Rules, Integrations (API), Backups & Data, System health, Security); Company W-9 upload; business profile form with Save profile.

### Notes from this pass

- Counts shifted during the walk (for example New Leads 121 → 133; Revenue collected $6,261.46 → $6,857.94; Needs attention 169 → 185), so live figures move. Any audit number must be recorded with its timestamp.
- Destructive or public-facing controls identified for Phase 2 with owner approval only: website Delete, invoice Record payment, subscription Create draft invoices, bulk deletes in issues, and any Send/Submit control.

### Still open for Phase 1

- Full control lists (the interactive read was capped per view).
- Role gating: compare owner against a manager account (only on the synthetic database, not live).
- Accounting and settings sub-tabs (not opened).

## 9. Accounting sub-tabs (read-only, 2027-01-01)

- Expenses, Job Costing, Reconciliation and Ledger & Audit were each opened by clicking the tab (no form fields touched, no save, no sync).
- The first three showed "Loading the books…" for at least one read. The Ledger & Audit view loaded a journal after about 5 seconds (latest entries Dec 29, 2026, e.g. #54 "Paid bill 3 to AmTrust Financial Services Inc." $322.00). Initial load is slow and the loading state needs a timeout check in Phase 2.
- Content of Expenses, Job Costing and Reconciliation was NOT captured. Re-read with a longer wait before recording them as PASS or defects.
- "Run ledger sync" is a write-type control. Not clicked.

## 10. Settings sub-tabs

- Not opened in this pass. Tab list confirmed: General, Phone & Communication, AI Receptionist, Users & Access, Automation, Approval Rules, Integrations (API), Backups & Data, System health, Security.

## 11. Sub-tab results (read-only, 2027-01-01, second pass)

Accounting (each tab clicked and read after a 6-second wait):
- **Expenses & receipts:** 6 bills; 1 waiting approval ($19.53); 1 approved not paid ($21.36); 4 paid ($2,450.42); weekly close shows 0 duplicates, 1 bill with no category. Controls present: Upload receipt, Scan, New bill, Review & approve batch, New monthly bill.
- **Job Costing:** task budget lookup (Show tasks) and a "Recorded costs changed after posting" list with two entries (project-cost:1 and project-cost:862, both deleted after posting to the ledger). Needs a ledger-integrity check in Phase 2.
- **Reconciliation:** 0 unreconciled; receivables tie-out $0.00; books open; bank reconciliation has no runs yet.
- **Ledger & Audit:** journal loads (see section 9).

Settings (each tab clicked and read):
- **General:** W-9 on file (634 KB, Nov 22, 2026); business profile form with Save profile.
- **Phone & Communication:** calls to the business line ring the phones listed and the browser phone; Save ring phones; Save; Run health check.
- **AI Receptionist:** panel loads (text cut off in read).
- **Users & Access:** people list. Eric Moore (Owner) and **Test Account** (ericd567@icloud.com, role Inspector, last signed in Nov 22, 2026). A test staff account exists on LIVE. Owner decision needed (keep or remove). Controls: Set temporary password, Remove, role selector. Not clicked.
- **Automation:** email set up; approved-proposal handoff section (text cut off in read).
- **Approval Rules:** proposal approval rules panel (rules list cut off in read).
- **Integrations (API):** New API key (keys are shown once; not created).
- **Backups & Data:** Database backups section (contents collapsed; not opened).
- **System health:** server errors "Nothing recorded." Repeated refusal: GET /api/admin/comms returns 400 "Give a customer or a lead" 41 times in the last 7 days. Phase 2 should determine whether this is a real bug or expected validation from a client.
- **Security:** change password, sign out other devices, two-step sign-in (On, required for the owner role), login activity "Not available yet".

### Phase 1 status after this pass

- All 25 views surface-checked and control-inventoried (section 8); accounting and settings sub-tabs now read.
- Still open: full per-view control lists (capped), role gating (needs a synthetic manager account, not live), Backups and Approval Rules contents.

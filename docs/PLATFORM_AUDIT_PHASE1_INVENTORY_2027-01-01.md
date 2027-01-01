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

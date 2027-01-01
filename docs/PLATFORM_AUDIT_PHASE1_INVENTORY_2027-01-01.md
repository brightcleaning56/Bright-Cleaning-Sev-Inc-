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

# Full platform audit: master inventory (draft)

Status: draft, started 2026-12-31. Read-only review. Nothing here is marked PASS. Evidence levels: CODE (read in source), LIVE-READ (page read in the signed-in browser, no actions), LIVE-TEST (an action was run on a test record; none yet).

Scope mapping (assumed; confirm with owner): Communication Dashboard = Command Center (view "overview"). Communication Center = Calls (view "calls"), Email Center (view "emails"), Client messages (view "clientmsgs"), Issues (view "issues") as the conversation and follow-up queue.

## Top-level navigation (from public/admin/index.html)

| Nav item | View id | Group | Evidence so far |
|---|---|---|---|
| Command Center | overview | Main | CODE: index.html:1012 |
| Work queue | workqueue | Main | CODE: index.html:1013 |
| Pipeline / leads | leads | Sales | CODE: index.html:1018-1020 |
| Customers & Properties | customers | CRM | CODE: index.html:1023 |
| Issues | issues | Service | CODE: index.html:1024 |
| Calls | calls | Communication | CODE: index.html:1025 |
| Email Center | emails | Communication | CODE: index.html:1026 |
| Client messages | clientmsgs | Communication | CODE: index.html:1027 |
| Estimates & proposals | proposals | Sales | CODE: index.html:1029 |
| Contracts | contracts | Sales | CODE: index.html:1030 |
| Projects | projects | Operations | CODE: index.html:1031 |
| Invoices | invoices | Finance | CODE: index.html:1032 |
| Subscriptions | subscriptions | Finance | CODE: index.html:1033 |
| Scheduling & Dispatch | schedule | Operations | CODE: index.html:1034-1035 |
| Quality & Inspections | quality | Operations | CODE: index.html:1036 |
| Reports & Analytics | reports | Reports | CODE: index.html:1038 |
| Crew facts (owner) | crewfacts | Workforce | CODE: index.html:1039 |
| Accounting (Overview, Reports, Expenses, Job Costing, Reconciliation, Ledger & Audit, Settings) | accounting | Finance | CODE: index.html:1043-1049 |
| Drawings & documents | documents | Operations | CODE: index.html:1055 |
| Takeoffs | takeoffs | Sales | CODE: index.html:1056 |
| Scopes | scopes | Sales | CODE: index.html:1057 |
| Website photos & video | website | Marketing | CODE: index.html:1058 |
| Activity log | activity | Admin | CODE: index.html:1059 |
| Insurance | insurance | Admin | CODE: index.html:1060 |
| System Settings | settings | Admin | CODE: index.html:1064 |

Marketing views and submenus: not yet listed in this draft.

## Pages not yet read

All views above except where noted in the defect register. Live page reads: to be recorded per page in FULL_PLATFORM_TEST_RESULTS.md.

## Communication Dashboard and Communication Center: page-by-page status (2026-12-31)

| Page | Status | Notes |
|---|---|---|
| Command Center | Partly tested | Loads. Alerts and KPI defects C-8, C-9. Quick Add destinations not yet opened. |
| Calls | Partly tested | Loads with 227 calls. Filters traced. Approve/Reject and row actions not yet traced. |
| Client messages | Loads | Controls not yet traced. |
| Email Center | Loads | Delete path covered by earlier tests. Compose, templates, automations and block-address not yet traced. |
| Issues | Not yet walked | |

Every control listed above is recorded as "visible". None is marked PASS: the requirement is that each control's full behaviour is verified, and that has not happened yet.

## Update 2026-12-31: Issues and Email Center forms

- Issues: loads (8 open, 43 total). Create, export and delete traced to code; none run live. See defect C-13.
- Email Center Templates: loads with 4 templates. Compose is traced to code only, because submitting it sends a real email and is not permitted in this pass.
- Email Center block-address form: traced; GET loads; not submitted.
- Email Settings button: may not reach email settings (C-12, needs check).
- Calls Approve/Reject: traced to the AI call-lesson review (owner or manager only). Not run live.

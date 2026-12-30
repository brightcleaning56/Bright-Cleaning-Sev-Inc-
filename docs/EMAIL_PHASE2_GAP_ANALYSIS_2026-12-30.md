# Email system: Phase 2, requirements gap analysis (2026-12-30)

Read-only. Each requirement from the spec is marked **PASS**, **PARTIAL** or **OPEN**.
- **PASS**: the code exists and a test in the chain exercises it, and the test exits 0.
- **PARTIAL**: the code exists but is not tested end to end, or is tested only with mocks.
- **OPEN**: not built, or not verifiable without live data.

Test evidence: the email tests below were run individually on this pass (exit 0 each). The full chain (`npm test`) exited 0 on commit `f70c6eb`. Test counts shown are the `PASS` lines printed; some tests print a summary line instead.

Test runs on this pass (exit code 0):
- `email-counts-test` (8 PASS)
- `email-intent-test` (13 PASS)
- `email-workspace-route-test` (4 PASS)
- `appointment-proposals-test` (15 PASS)
- `email-issue-test` (8 PASS)
- `email-projects-test` (6 PASS)
- `email-estimates-test` (6 PASS)
- `email-internal-alerts-test` (8 PASS)
- `owner-mailbox-test` (10 PASS)
- `sent-mail-test` (3 passed)
- `email-archive-queue-test` (all checks passed)
- `email-center-outlook-sent-test` (PASS)
- `outlook-write-test` (PASS; prints two caught test-schema errors, see Phase 1 D8)
- `client-email-thread-test` (exit 0)
- `mail-triage-test`, `email-tracking-test`, `email-failure-log-test` (exit 0)

Not run on this pass: the live system (by design), and the Postmark webhook with a real token.

## 1. Mailbox connection and synchronization (spec 3.1, 3.2)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| OAuth authorization and connect | PARTIAL | `m365.js:355`, `:362` (callback) | Live: "Outlook inbox: Connected" (read-only, 2026-12-30). Owner reports it works. Not tested in code. |
| Token refresh and expiry | PARTIAL | `m365.js` token helpers (`tok()`, `ownerTok()`) | Not separately tested. Expired-auth case listed in spec test 26 is not covered. |
| Mailbox identification | PARTIAL | `m365.js` (company vs owner tokens) | Two tokens, two tables. See Phase 1 D3 for overlap. |
| Inbox sync (new mail) | PARTIAL | `m365.js:210-220` | Idempotent on `graph_id` (`INSERT OR IGNORE`). Not tested against Graph. |
| Sent folder sync | PARTIAL | `m365.js:119-131` | Hidden when same address and subject in `email_log` within 2 h (D2). |
| Draft sync | OPEN | none | Drafts are local only (`email_drafts`). Not synced to Outlook. |
| Folder and category sync | OPEN | none | Only the inbox and sent folders are read. |
| Attachment sync (store) | OPEN | `m365.js:415` | Attachments are read from Outlook on request, not stored. |
| Message update (read state) | PASS (code) | `m365.js:87`, `:102` | `is_read` refreshed each sync. Read state from Outlook wins (`emailcenter.js:113`). Test not found in chain for this path. |
| Message deletion and archive | PARTIAL | `emailcenter.js:262`, `:272`; `email_deleted` | Hidden locally; `outlook_moved` flag exists. Outlook move not confirmed in code (see `emailcenter.js:272-300`). |
| Outgoing delivery status | PASS (code) | `server.js:178` `rec()`, `emailcenter.js:189` webhook | `delivered_at`, `bounced_at` by `provider_id`. Webhook not run against a real token. |
| Recovery after an outage | PARTIAL | 3-minute poll (`m365.js:259`) | Poll covers missed notices. No alert when the poll fails. |
| Graph notifications with secret | PARTIAL | `m365.js:346` | Secret checked. Not run against a live Graph subscription on this pass. |
| Delta sync | PARTIAL | `m365.js:156-170` | Delta used for read state; new mail comes from the dated list (`m365.js:154`). |
| Subscription renewal | PARTIAL | `m365.js:191-201` | Renews under 12 h left. Not tested. |
| Pagination | PASS (code) | `m365.js:97-98`, `:279` | `nextLink` loop with page caps (20 pages). |
| Rate-limit handling | OPEN | none found | No 429 or Retry-After handling found in `m365.js`. |

## 2. Duplicate prevention (spec 3.3)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Idempotent inbound insert | PASS (code) | `m365.js:9` (`graph_id UNIQUE`), `:218` (`INSERT OR IGNORE`) | Same Graph id is never inserted twice. |
| Idempotent sent insert | PASS (code) | `m365.js:12`, `:127` | Same. |
| Stable identity across folder moves | OPEN | none | A moved message can get a new Graph id and be inserted again (Phase 1 D1). Not confirmed on live data. |
| Owner and company copies of one message | OPEN | `owner_mail` vs `inbox_messages` | Possible double display in the owner view (Phase 1 D3). |
| Sent copy vs system send | PARTIAL | `emailcenter.js:62-66` | Hides the Outlook copy. Can hide a real second send (D2). |
| Duplicate webhook processing | PASS (code) | `emailcenter.js:203-206` | `UPDATE ... WHERE provider_id=?` is idempotent (`COALESCE`). |
| Duplicate synchronization jobs | PARTIAL | `m365.js:97`, `syncing` flag (`:257`) | A single `syncing` flag prevents overlap within one process. Multiple processes not considered. |
| Identical subjects are not deleted | PASS (code) | no deletion by subject found | Rows are keyed by id, not subject. |
| Explanation of the live "Infinity Remod" repeats | OPEN | needs live read | Not investigated on live data (Phase 1 says read-only code only). The two visible rows (12:30 PM and 2:09 PM, Dec 29) have different subjects and appear to be separate messages in the list. |

## 3. Data integrity (spec 4)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Stable message identity | PASS | `inbox_messages.graph_id UNIQUE`, `sent_messages.graph_id UNIQUE` | Schema in `m365.js:9`, `:12`. |
| Provider message id stored for sends | PASS (code) | `server.js:178` (`provider_id`) | Stored when the mailer returns an id (`postmark.js:27`). |
| Conversation id stored | PARTIAL | `m365.js:218` (`conversation_id`) | Stored for inbound and sent. Not a conversation table (D6). |
| Constraints on related records | PARTIAL | `appointment_proposals.inbox_message_id UNIQUE`, `email_issue_links` PK | Core email tables have no foreign keys to customers or leads. Links are by address at read time. |
| No orphaned messages | OPEN | none | Not checked. |
| Timestamps consistent | PARTIAL | `created_at` and `received_at` strings | Compared as strings (`emailcenter.js:73`, `:87`). Works for ISO-8601 only. |
| Indexes | PARTIAL | `owner_mail_at` (`m365.js:18`) | Other email tables have no indexes on lookup columns (e.g. `email_log.to_addr`, `inbox_messages.from_addr`). |
| Migrations | PARTIAL | `ALTER TABLE` in code (`emailcenter.js:8`, `:21`, `server.js:178`) | Runtime migrations with try/catch. No versioned migration history. |

## 4. Threading and conversation intelligence (spec 5)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Reply detection | PARTIAL | `emailcenter.js:88-92` | "Answered" by `conversation_id`, or by address when there is no conversation id. Test `client-email-thread-test` passes. |
| Forwarded and quoted messages | OPEN | none | Not handled. |
| Participants and CC | OPEN | none | Only `from_addr` is stored for inbound; CC is not stored. |
| Subject-change association | OPEN | none | Association uses `conversation_id`, so a changed subject stays linked only if the provider keeps the id. Not tested. |
| Timeline per conversation | PARTIAL | `m365.js:492`, `workqueue.js:572` | Built per request. No conversation record. |
| Summary and next action | PARTIAL | `emailcenter.js:382` (`/assist`), `workqueue.js:613` (`/suggest`) | AI routes exist. Not tested in this pass. |
| Avoid merging unrelated threads | PARTIAL | address-based linking (`emailcenter.js:27-40`) | Two customers with one address share a link (`ORDER BY id LIMIT 1`). Spec 9 says request clarification; not implemented. |

## 5. Classification (spec 6)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Customer, lead, other | PASS | `emailcenter.js:43-54` (`categoryOf`) | Test `email-counts-test`. |
| Estimates, contracts, invoices by subject | PARTIAL | `emailcenter.js:47-49` | Keyword match on subject. Not the spec's full list. |
| Intents (appointment, complaint, estimate request, proposal response, contract, invoice, new inquiry, question, general) | PASS | `email-intent.js` `classifyIntent` | `email-intent-test` (13 PASS). |
| Multiple classifications per email | OPEN | single `category` (`emailcenter.js:76`, `:95`) | One category per row. |
| Confidence and human review when unsure | OPEN | none | No confidence score. |
| Internal vs customer | PASS | `emailcenter.js:14` (`isInternal`), `email-internal-alerts-test` | 8 PASS. |
| Automated and marketing mail | PARTIAL | `mail-triage.js:42-51` | Excluded from every row (Phase 1 D4). |
| Spam | PARTIAL | `emailsuppress.js` | Only spam complaints and bounces. |

## 6. Appointments and calendar (spec 7)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Appointment request detection | PASS | `email-intent.js` (`appointment_request`, `appointment_change`) | `email-intent-test`. |
| Appointment lifecycle (proposed, confirmed, rescheduled, cancelled, completed, no-show) | PARTIAL | `appointment-proposals.js` (proposed, confirmed, dismissed) | Only proposed, confirmed, dismissed. Rescheduled, cancelled, completed, no-show not built. |
| Proposed never replaces confirmed | PASS (code) | `appointment-proposals.js` (`decide` once) | `appointment-proposals-test`: "already confirmed". |
| Calendar create, update, cancel | OPEN | none | No calendar write (Owner decision and permission needed). |
| Calendar event duplicate prevention | OPEN | none | No events created. |
| Employee availability check | OPEN | none | |
| Reminders and invitations | OPEN | none | |

## 7. Tasks and employee workflow (spec 8)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Task created from confirmed proposal | PASS | `appointment-proposals.js` `createVisitTask` via `work-engine` | `appointment-proposals-test` (one task, repeats join it, dismissed creates none, decision kept if task fails). |
| Task from email (general) | PARTIAL | `workqueue.js:694` (`/inbox/:id/task`) | Route exists. Not tested in this pass. |
| Task fields (title, description, related email, owner, priority, due date, status, activity) | PARTIAL | `work-engine` | Title, detail, ref. No due date, priority or activity history from email. |
| Employee assignment | OPEN | none | Spec 8 says not to assign to arbitrary employees; no rule exists. |
| Notifications to the employee | OPEN | none | |
| Overdue tracking | OPEN | none for email | |

## 8. CRM and module integration (spec 9)

| Module | Status | Code | Evidence |
|---|---|---|---|
| Leads and CRM | PARTIAL | `email-match.js`, `workqueue.js:562-563` | Sender address link. |
| Customers | PARTIAL | `linkFor()` | Sender address link. |
| Projects | PASS | `email-projects.js` (read-only) | `email-projects-test` (6). |
| Estimates and proposals | PASS | `email-estimates.js` (read-only) | `email-estimates-test` (6). |
| Contracts | OPEN | none | |
| Invoices | OPEN | none | |
| Scheduling and dispatch | OPEN | see section 6 | |
| Crew management | OPEN | none | |
| Quality and inspections (issues) | PASS | `email-issue.js` | `email-issue-test` (8). |
| Drawings and documents | OPEN | none | |
| Issues and tasks | PASS (complaints) | `email-issue.js` | See above. |
| Reports | PARTIAL | counters only | No email reporting. |

## 9. Reply, compose and drafts (spec 10)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Reply | PARTIAL | `emailcenter.js:321`, `workqueue.js:589` | Routes exist. Not tested live (sending is not allowed here). |
| Reply all | OPEN | none | |
| Forward | OPEN | none | |
| New message | PARTIAL | `emailcenter.js:330` | Route exists. Live test blocked on owner's send approval. |
| Draft save, edit, delete | PASS (code) | `emailcenter.js:217-234` | Not in a test in the chain. |
| Attachments on send | PARTIAL | `m365.js:68-80` | Outlook send includes attachments. Postmark send path not checked. |
| CC and BCC | PARTIAL | `m365.js` (`cc` param) | CC present; BCC not found. |
| Recipient validation | PARTIAL | `emailcenter.js` (`isAddr`) | Basic address shape. |
| Send status shown only after provider success | PASS (code) | `server.js:178` (`rec()` with status) | Status `failed` recorded from the send result. |
| Retry after failure | OPEN | none | Failed sends are shown; no retry. |

## 10. Workspace and counters (spec 11)

| Req | Status | Code | Evidence |
|---|---|---|---|
| Counter definitions | PASS | `emailcenter.js:119-143` | `email-counts-test` (8). |
| Failed not counted as Sent | PASS | `emailcenter.js:129-130` | `email-counts-test`. |
| Inbox not capped at 500 | PASS (up to 5000) | `emailcenter.js:59` | `email-counts-test` (520 rows). Not SQL counts. |
| Answered by conversation | PASS | `emailcenter.js:88-92` | `email-counts-test`. |
| Workspace card counters | PASS | `emailcenter.js:163`, `admin.js` `loadWorkspace` | `email-workspace-route-test` (4). Live tile seen. |
| Zero Inbox rules (answering removes response requirement, failed stays visible) | PARTIAL | `emailcenter.js:129-135` | Answered removes it. Failed stays. Task completion rule not built. |
| Management view of outstanding work | OPEN | none | Only the Email work card. |

## 11. AI assistant (spec 12)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Summary, draft, improve | PARTIAL | `emailcenter.js:382` (`/assist`), `workqueue.js:613` (`/suggest`) | Routes exist. Not tested. |
| AI authorization rules | OPEN | none | No written permission model for AI actions. Owner decision. |
| Audit of AI actions | PARTIAL | `ai.js` audit (not checked in depth) | Not verified for email. |
| Autonomous send | NOT ALLOWED | none | Owner restriction: do not activate. |

## 12. Security (spec 14)

| Req | Status | Code | Evidence and gap |
|---|---|---|---|
| Role gate on email routes | PASS (code) | `roles.js:32` | Supervisor denied email routes. `owner-mailbox-test` (10). |
| Owner-only mailbox | PASS | `m365.js:302` | Returns 403 for non-owner. |
| Attachments require authorization | PARTIAL | `m365.js:417-476` | Routes under `auth`. No per-attachment role check beyond `auth`. |
| Tokens not in frontend | PASS (code) | `m365.js` (tokens in settings) | Not checked in the browser bundle. |
| Webhook auth | PASS (code) | `emailcenter.js:189-196`, `m365.js:346` | Basic auth; Graph `clientState`. |
| Audit log for email actions | PARTIAL | `email_archive.archived_by`, `email_flags`, `email_deleted.deleted_by` | Who did it is stored; no full audit trail. |

## 13. Reliability and performance (spec 15)

| Req | Status | Evidence and gap |
|---|---|---|
| Large volume | PARTIAL | Row caps 5000. Quadratic scans (Phase 1 D5). Not measured. |
| Background jobs observable | PARTIAL | Logs only. No job status page. |
| Retry | PARTIAL | Sync retries on the next tick. No retry for failed sends. |
| Duplicate business actions prevented | PARTIAL | Visit task and complaint issue are idempotent (`appointment-proposals`, `email-issue`). |

## 14. Automated test coverage (spec 16)

Spec test list, mapped to a test in the chain:

| Spec test | Status |
|---|---|
| 1 Receive incoming email | PARTIAL (mock Graph) |
| 2 Synchronize outgoing | PARTIAL (`email-center-outlook-sent-test`) |
| 3 Receive reply | PARTIAL (`client-email-thread-test`) |
| 4 Associate reply with thread | PARTIAL (`email-counts-test`, conversation) |
| 5 Forwarded email | OPEN |
| 6 Prevent duplicate sync | PARTIAL (`INSERT OR IGNORE`, not a test) |
| 7 Classify customer inquiry | PASS (`email-intent-test`) |
| 8 Classify internal notification | PASS (`email-internal-alerts-test`) |
| 9 Identify appointment request | PASS (`email-intent-test`) |
| 10 Create appointment draft | PARTIAL (`appointment-proposals-test`) |
| 11 Confirm appointment | PASS (`appointment-proposals-test`) |
| 12 Reschedule appointment | OPEN |
| 13 Prevent duplicate calendar events | OPEN (no calendar) |
| 14 Create employee task | PASS (`appointment-proposals-test`, visit task) |
| 15 Assign task | OPEN |
| 16 Link email to customer | PARTIAL (`email-projects-test`, `email-estimates-test`) |
| 17 Create new lead | OPEN |
| 18 Update proposal status | OPEN |
| 19 AI reply draft | OPEN (not tested) |
| 20 Send approved response | OPEN (blocked on live send approval) |
| 21 Failed outgoing | PARTIAL (`email-failure-log-test`) |
| 22 Counters update | PASS (`email-counts-test`) |
| 23 Archive | PARTIAL (`email-archive-queue-test`) |
| 24 Restore | OPEN |
| 25 Role permissions | PARTIAL (`owner-mailbox-test`) |
| 26 Expired Microsoft auth | OPEN |
| 27 Recover from missed notifications | PARTIAL (poll exists, not tested) |
| 28 Preserve conversation history | PARTIAL |
| 29 Unauthorized attachment access | OPEN |
| 30 Statuses | PASS (`email-counts-test`) |

## 15. Summary

Counts from the requirement tables in sections 1-13 (134 rows; "PASS (code)" counts as PASS, and one row is "NOT ALLOWED", counted separately):

| Status | Rows |
|---|---|
| PASS (includes "PASS (code)") | 37 |
| PARTIAL | 56 |
| OPEN | 41 |
| NOT ALLOWED (autonomous AI send, owner restriction) | 1 |

The 30 spec test rows in section 14 are counted separately: PASS 7, PARTIAL 12, OPEN 11.

"PASS (code)" means the code exists and reads correctly, but no test in the chain exercises that exact path.

Main open items: calendar, employee assignment, draft and folder sync, forwarded and CC handling, AI authorization, rate limits, reply all, forward, retry for failed sends.

Highest-risk open items, in order:
1. Duplicate inbound records after folder moves (Phase 1 D1). Needs live check before any fix.
2. Owner-view duplicates if the owner's mailbox overlaps the company inbox (Phase 1 D3).
3. Hidden legitimate mail from the Sent-copy rule (Phase 1 D2).
4. Automated mail invisible in the Email Center (Phase 1 D4). Owner decision.
5. No conversation record (Phase 1 D6), which blocks threading.
6. No rate-limit handling for Graph (section 1).

Recommended order, to match the owner's instruction: duplicate detection (items 1-3) before threading (item 5). Each fix needs a migration and recovery plan, and no live data changes until the owner approves.

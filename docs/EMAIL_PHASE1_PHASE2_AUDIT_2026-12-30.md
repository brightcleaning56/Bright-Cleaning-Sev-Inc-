# Email Center: Phase 1 and Phase 2 audit (read-only), 2026-12-30

Scope: read-only review of the Email Center code at commit 0706c14 (local, pushed to claude/bright-cleaning-rebuild-nt1y6e). No production data was changed, no Azure settings were changed, no email was sent or deleted. Evidence for PASS is a named automated test that passes in the full test chain (exit 0 on 0706c14). Live verification is NOT done unless stated.

Status key: PASS = working and covered by a passing automated test. PARTIAL = code exists but incomplete, or only partly tested. OPEN = missing, broken, or unverified.

## Phase 1: architecture map

| Area | Where | Notes |
|---|---|---|
| Email Center list and detail | emailcenter.js: `build()`, `GET /api/admin/email-center`, `GET /:key` | Combines email_log (out-), inbox_messages via mail-triage `visibleMail()` (in-), sent_messages not already logged (osent-), drafts, scheduled follow-ups, owner mailbox (own-). Hidden keys come from `email_deleted`. |
| Delete | emailcenter.js `POST /:key/delete` | in-/osent- move the Outlook message to Deleted Items first, then hide. out- hides only. Hides every copy of the same send (see `sameSendCopies`). |
| Archive, flags | emailcenter.js `/:key/archive`, `/:key/flags` | email_archive and email_flags tables. |
| Reply, compose | emailcenter.js `/:key/reply`, `/compose`; workqueue.js `/inbox/:id/reply` | Sends through Outlook when allowed, else the system sender. |
| Drafts | emailcenter.js `/drafts` | email_drafts table. |
| AI assist | emailcenter.js `/:key/assist` | Summary and suggested next step. Not a send. |
| Outlook sync | m365.js `sync()`, `deltaInbox()`, `syncSent()`, `reconcileInbox()` | Dated inbox list, delta query, Sent Items copy, subscription renewal (`PATCH /subscriptions`). |
| Outlook write | m365.js `graphWrite()`, `outlookMove()`, `outlookSetRead()`, `outlookSend()` | Needs Mail.ReadWrite (granted per m365/status: `outlook_write: true`). |
| Thread view | m365.js `GET /:key/thread` | Outlook conversation plus stored records; hides deleted keys. |
| System send log | server.js mailer wrapper (`rec()`) | Writes email_log on every send: sent, failed, suppressed. |
| Suppression and bounces | emailsuppress.js, monitoring.js `email-undeliverable` | email_suppression table. |
| Triage | mail-triage.js `classify()`, `visibleMail()` | person / automated / marketing. |
| Counts | emailcenter.js `counts` in `build()` | Inbox, Sent, Internal, Automated & notifications, Needs reply, Failed, etc. |

Identifiers in use: Graph message IDs (not immutable IDs). Immutable IDs are not requested anywhere in m365.js (grep: none).

## Phase 2: feature status

| # | Feature | Status | Evidence / gap |
|---|---|---|---|
| 1 | Inbound mail shown in the Email Center | PARTIAL | Shown via sync. No live test of new-mail arrival without a manual refresh in this audit. |
| 2 | Automatic delivery of new mail (Graph notifications) | PARTIAL | Subscription and notify route exist; renewal exists (m365.js:198). Webhook delivery not tested live. |
| 3 | Delta sync for missed changes | PARTIAL | `deltaInbox()` exists; `@removed` handled and writes email_deleted. Recovery after outage not tested. |
| 4 | Read state two-way | PARTIAL | `outlookSetRead()` writes to Outlook; Outlook-side read changes flow back via delta. Not verified live. |
| 5 | Delete moves the Outlook message and hides it | PARTIAL | Route moves first, then hides. Tests use mocks. The live case osent-7060 was NOT hidden (see defect D-1). |
| 6 | Deleted mail does not come back on refresh | PASS | email-delete-automated-test #3 (deleted send is absent and returns 404). outlook-write-test (deleted received mail is not in the thread). |
| 7 | One send with two copies (system log and Outlook Sent) shows once | PASS | email-center-outlook-sent-test and email-delete-automated-test #4. |
| 8 | Deleting one copy hides every copy of a double-logged send | PASS (code, 0706c14) | email-delete-automated-test #5. Not yet live-verified. |
| 9 | Failed delete is shown as a failure, not success | PARTIAL | Routes return 409/502 with a message. The UI shows "Deleted." only after a 200. The live "Deleted." on osent-7060 did not hide that record (D-1). Logging of failed deletes is not implemented. |
| 10 | Internal notices are Internal, not customer replies | PASS | email-internal-alerts-test. |
| 11 | Automated mail has its own category and is not counted as needing a reply | PASS | email-delete-automated-test #1, #2. |
| 12 | Bounces recorded as delivery failures, not "No reply yet" | OPEN | email_suppression and undeliverable list exist. No bounce event drives the row's reply status. |
| 13 | Failed sends visible with reason | PASS (test) | email-failure-log-test. Live visibility not verified. |
| 14 | Send states: draft, requested, accepted, delivered, failed | PARTIAL | Delivery label shows Sent, Delivered, Bounced, Failed. "Accepted by provider" is not separate from "delivered". |
| 15 | Reply from Bright Clean appears in Outlook Sent Items and the same thread | PARTIAL | `outlookSend` with replyGraphId threads in Outlook. Covered by outlook-write-test (mocked). Not live-verified. |
| 16 | Compose, forward, attachments, drafts | PARTIAL | Compose and drafts routes exist. Forward not found in routes. Attachment download exists (m365.js:445). |
| 17 | Scheduled sending | PARTIAL | Scheduled follow-ups are listed; sending on schedule is not verified. |
| 18 | Link to customer, lead, estimate, project | PARTIAL | linkFor() and email-projects / email-estimates tests. Coverage of all linked types not audited. |
| 19 | Counts from real work (not raw rows) | PARTIAL | email-counts-test. "One conversation, one action state" is NOT implemented: each inbound message is counted separately. |
| 20 | Rate limiting and throttling (Graph 429 / Retry-After) | OPEN | No Retry-After handling found in m365.js. |
| 21 | Immutable IDs for move and archive | OPEN | Not requested. Graph IDs can change on move; the code reads the returned item only partly. |
| 22 | Sync recovery and error visibility | PARTIAL | `realtime.subscription_error`, `delta_error`, `last_error` are stored and shown in status. Recovery after a long outage is not tested. |
| 23 | AI drafts never sent automatically | PARTIAL | Assist returns text only. No automated-send path was found; not fully traced. |
| 24 | Appointment suggestions vs confirmed | OPEN | Not audited in this phase. |

## Known defects (from this audit)

- **D-1 (open, high):** The Tim Fung row `osent-7060` (Outlook Sent copy to info@brightclean.net, 2026-12-30 18:15Z) is still listed. Its detail loads (not in the deleted set). The delete the owner ran returned success ("Deleted.") but hid a different record, or none. Cause not confirmed. Step 1 check: Outlook status shows connected and `outlook_write: true`, so a missing permission is not the cause. Needed: the server log for the delete request (the key it received, the response, the Graph result).
- **D-2 (open):** Delete success toast can show for a record other than the one shown in the list. Needs the request key logged and the response checked against the key shown.
- **D-3 (open):** No Retry-After / 429 handling for Graph calls.
- **D-4 (open):** No immutable ID use for moves.
- **D-5 (open):** No conversation-level action state; counts are per message.
- **D-6 (open):** Bounce events do not change the reply status.

## What is NOT claimed

- No live Graph call was made in this audit beyond the read-only status and detail checks listed in the session log.
- Live verification of deletion, sync, refresh persistence, and error display is still required (the test plan in the owner's directive).
- Phase 3 (corrections) needs approval before any change.

## Test plan for next phase (not run)

1. Delete a designated test message in Outlook and in Bright Clean; confirm Deleted Items, the list, refresh, and the detail (404).
2. Force a Graph move failure in a test environment; confirm the UI shows the error and the row stays.
3. Double-send through the system and Outlook; confirm one visible row and one delete hides both.
4. Restart the server during sync; confirm no duplicates after restart.
5. Bounce a test address; confirm a failure event and no "No reply yet".

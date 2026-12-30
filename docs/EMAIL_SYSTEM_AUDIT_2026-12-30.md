# Email system audit, 2026-12-30

Scope: every email request in this thread (Email Center audit, email-to-department integration, complaints, appointment proposals, counters, Outlook connection).

Status rules (from the owner's standing instruction): **PASS** only with test evidence. **PARTIAL** means some parts are tested. **OPEN** means not built or not verifiable from here. **OWNER** means it needs the owner.

Evidence: the full test chain (`npm test`) exited 0 on the working tree that became commit `f70c6eb`, pushed to `claude/bright-cleaning-rebuild-nt1y6e`. Live build after that push: `8c793ab371e9`, health ok, 0 errors in the last hour.

## A. Email Center audit (owner request, 2026-12-29)

| # | Area | Status | Evidence / gap |
|---|------|--------|----------------|
| A1 | Outlook connection | PASS (live) | Live Email Center shows "Outlook inbox: Connected" (read-only check). Owner confirmed. |
| A2 | Outlook two-way sync, delta and subscription renewal | PARTIAL | Code in `m365.js` (`deltaInbox`, subscription create and renew). Not verified against live Graph. Needs a live read-only check. |
| A3 | Sending through Outlook (incl. attachments) | PARTIAL | `m365.js` `outlookSend` handles attachments and reply threading. `tests/outlook-write-test.js` covers the write path with a mock Graph. Not sent live (no real customer messages without owner approval). |
| A4 | Duplicate records (e.g. Infinity Remod repeats) | OPEN | No dedupe test for one thread split into several rows. Needs live data to see the cause. |
| A5 | One conversation record per thread | OPEN | Threads still split by subject and category. Not built. |
| A6 | Threading and reply recipients | PARTIAL | `tests/client-email-thread-test.js` (conversation includes customer and lead mail, excludes unrelated mail, closed conversations reopen). Reply recipient check on live: not done. |
| A7 | Mailbox classification (internal vs customer) | PARTIAL | `tests/email-internal-alerts-test.js`, `tests/mail-triage-test.js`. Internal mail is excluded from Needs reply. |
| A8 | Statuses (Received, Delivered, Sent, Answered, No reply yet, Failed) | PASS | `tests/email-counts-test.js` (8 checks): failed and bounced are not Sent; Answered by conversation, with address fallback. |
| A9 | Counters: Inbox, Needs reply, Sent, Failed, Awaiting customer, Completed, Internal | PASS (for loaded rows) | `tests/email-counts-test.js`. Inbox counts 520 rows, not capped at 500. Counts are still computed in code from the loaded rows (cap 5000), not with SQL. |
| A10 | Workspace card counters (Needs response, Urgent, Awaiting confirmation, Awaiting customer, Appointment proposals) | PASS | `tests/email-workspace-route-test.js` (4 checks, including Awaiting customer matching the Email Center). Live tile seen after reload. |
| A11 | AI intent classification | PARTIAL | `tests/email-intent-test.js` passes. Known false positive: "come by the office to pick up an invoice" matches appointment wording. Left as is. |
| A12 | CRM link (sender address to customer or lead) | PARTIAL | Existing rule (`email-match.js`, `workqueue.js`). Not re-tested in this pass. |
| A13 | Calendar writes (book a visit in Outlook calendar) | OPEN / OWNER | Not built. Confirming a proposal creates an internal task only. Needs owner decision and Outlook calendar write permission. |
| A14 | Tasks: visit task from a confirmed proposal | PASS | `tests/appointment-proposals-test.js` (15 checks): confirm creates one task, repeats join it, dismissed creates none, decision kept if task creation fails. |
| A15 | Tasks: assignment to an employee and reminders | OPEN | Not built. |
| A16 | Notifications | PARTIAL | Internal alerts covered by `tests/email-internal-alerts-test.js`. Owner notification on new complaint or proposal not separately tested. |
| A17 | Attachments: upload and download | PARTIAL | Sent attachments in `outlookSend`. Inbound attachments are read from Outlook on request and not stored (`m365.js` line 415). No test for the Email Center download button. |
| A18 | Security and permissions | PARTIAL | `roles.js` SUPERVISOR_DENY lists the email routes (including `email-complaints` and `appointment-proposals`). Supervisor is refused email routes. Not a full permissions test. |
| A19 | Retry and failure handling | PARTIAL | `tests/email-failure-log-test.js`, `tests/email-archive-queue-test.js`. Failed sends are shown as Failed. |
| A20 | Counter and filter cap | PARTIAL | Row cap raised 500 to 5000. Not SQL counts. Very large mailboxes can still be undercounted. |

## B. Email to department integration (spec, 2026-12-29)

| Department | Status | Evidence / gap |
|------------|--------|----------------|
| Leads and CRM | PARTIAL | Sender address link. Existing behaviour, not changed in this pass. |
| Customers | PARTIAL | Same sender-address link; customer shown on proposals. |
| Estimates and proposals | PASS | `tests/email-estimates-test.js` (6): open estimates (Draft, Ready, Sent) for the sender or lead. Read-only. |
| Projects | PASS | `tests/email-projects-test.js` (6): open projects for the linked customer. Read-only. |
| Issues and complaints | PASS | `tests/email-issue-test.js` (8): complaint email to one customer issue, duplicate guard, nothing sent. |
| Appointment proposals to tasks | PASS | See A14. |
| Contracts | OPEN | Not built. |
| Invoices | OPEN | Not built for email. |
| Scheduling and calendar | OPEN / OWNER | See A13. |
| Crew management | OPEN | Not built. |
| Drawings and documents | OPEN | Not built. |
| Four-area layout (thread view, AI panel) | OPEN | Not built. |

## C. Items that are owner work

1. Mailbox send and write-back permissions (Mail.Send, Mail.ReadWrite).
2. Calendar write decision and permission (A13).
3. Decision on employee task assignment (A15).
4. Live check of the Email work card (done once; tile confirmed after reload).

## D. What this audit does not cover

- Live sending and live Graph sync were not tested, because they touch real customers and need owner approval.
- No live data was read beyond the read-only checks above.
- Duplicate records (A4) and the conversation record (A5) need live data before they can be fixed.

## Summary

- PASS with test evidence: A1 (live), A8, A9, A10, A14, estimates, projects, complaints (8 items in total).
- PARTIAL: A2, A3, A6, A7, A11, A12, A16, A17, A18, A19, A20.
- OPEN or OWNER: A4, A5, A13, A15, contracts, invoices, scheduling, crew, drawings, four-area layout.

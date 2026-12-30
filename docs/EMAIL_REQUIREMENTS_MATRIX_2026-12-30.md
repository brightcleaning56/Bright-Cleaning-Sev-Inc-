# Email system: requirements matrix (controlling standard), 2026-12-30

This matrix replaces the earlier Phase 2 classification as the comparison standard. It follows the owner's directive of 2026-12-30: a requirement is PASS only when the required behavior is demonstrated with evidence. A passing test, or code that exists, is not enough.

Statuses: **PASS** (demonstrated, with evidence), **PARTIAL**, **FAIL**, **NOT IMPLEMENTED**, **NOT VERIFIED** (insufficient evidence), **NOT APPLICABLE** (with reason).

Baseline: the Phase 1 map (`docs/EMAIL_PHASE1_ARCHITECTURE_2026-12-30.md`) and Phase 2 gap analysis (`docs/EMAIL_PHASE2_GAP_ANALYSIS_2026-12-30.md`), commit `84545b2`.

## Correction to the Phase 2 report

Phase 2 marked 17 rows "PASS (code)". Under this standard none of them is PASS. They are downgraded to **NOT VERIFIED** below, with their Phase 2 row noted. Three other Phase 2 "PASS" rows rest on tests that only check part of the behavior (noted as PARTIAL below).

## A. Inbox

| ID | Requirement | Expected | Status | Evidence / gap |
|---|---|---|---|---|
| INB-01 | All relevant incoming mail visible | Every received customer, lead, vendor, employee message is in the Email Center | PARTIAL | Only `triage='person'` mail is listed (`emailcenter.js:59`). Automated and marketing mail is dropped (Phase 1 D4). Owner decision: show it in its own category. |
| INB-02 | No message hidden by classification | Classification never hides a message | FAIL | Automated and marketing mail are excluded from every row (`emailcenter.js:59`, `mail-triage.js:42-51`). Violates the rule. |
| INB-03 | Each message appears once | One row per logical message | NOT VERIFIED | Database duplicate audit not run yet (queries sent). Folder-move duplicate (Phase 1 D1) unconfirmed. |
| INB-04 | Row shows sender, subject, preview, received time, category, status, assignee, attachment flag, conversation link, business link | All fields present | PARTIAL | Sender, subject, preview, time, category, status present (`emailcenter.js:81-97`). No assignee, no attachment flag, conversation link only in thread route. |
| INB-05 | Times shown in the correct local zone | Central time for Bright Clean, configured per user | NOT VERIFIED | Display zone not checked. Infinity Remod 18:30 UTC = 12:30 PM CST (corrected). |

## B. Classification

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| CLS-01 | Business categories (customer, lead, vendor, contractor, employee, financial, contract, scheduling, automated, marketing, other) | PARTIAL | Categories exist for customer, lead, other, estimates, contracts, invoices, internal (`emailcenter.js:43-54`). No vendor, contractor, employee, marketing or automated category. |
| CLS-02 | Intent, not keywords | PARTIAL | `email-intent-test` (13 PASS) checks intents on sample text. Keyword-based. Known false positive ("come by the office"). |
| CLS-03 | Confidence level and review queue | NOT IMPLEMENTED | No confidence score (Phase 2). |
| CLS-04 | No automatic irreversible business decisions | NOT VERIFIED | Triage writes `triage`, `role`, `lead_id`, `customer_id` on inbound rows (`mail-triage.js`). Whether this creates records without approval is not verified. |
| CLS-05 | Multiple classifications per email | NOT IMPLEMENTED | One `category` per row. |

## C. Automated & Notifications

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| AUT-01 | Automated mail visible in its own category | FAIL | Hidden entirely (INB-02). Owner approved the design; not built. |
| AUT-02 | Automated mail does not inflate response counts unless action is needed | NOT APPLICABLE today | Not visible, so not counted. Must hold when the category is built. |
| AUT-03 | Actionable automated mail creates an employee task | NOT IMPLEMENTED | No rule exists. |

## D. Threading and conversations

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| THR-01 | Conversation persists in the database | NOT IMPLEMENTED | No conversation table. Rebuilt per request (Phase 1 D6). |
| THR-02 | Uses provider conversation id | PARTIAL | `conversation_id` stored for inbound and sent (`m365.js:218`, `:127`). Used for Answered (`emailcenter.js:88-92`). |
| THR-03 | Uses Internet Message ID and In-Reply-To / References | NOT IMPLEMENTED | Not requested from Graph or stored (`m365.js:214`, `:278`). |
| THR-04 | Subject alone never links messages | PARTIAL | Subject is not used to link threads. Two-customer case not tested. |
| THR-05 | Customer reply appears in the same conversation | NOT VERIFIED | `client-email-thread-test` (exit 0) covers a mock thread, not a real reply. |
| THR-06 | Replies after a subject change stay linked | NOT VERIFIED | Depends on provider conversation id. Not tested live. |
| THR-07 | Timeline shows every incoming, outgoing, participant, attachment, note, task | PARTIAL | Thread route (`m365.js:492`, `workqueue.js:572`) shows messages. Participants (CC), notes and tasks not in the timeline. |
| THR-08 | Participants including CC stored | NOT IMPLEMENTED | Only `from_addr` stored for inbound. |

## E. Duplicate prevention

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| DUP-01 | Same message synced twice gives one record | PARTIAL | `graph_id UNIQUE` and `INSERT OR IGNORE` (`m365.js:9`, `:218`). Not tested. |
| DUP-02 | Folder move gives no new record | NOT VERIFIED | Graph id may change on move (Phase 1 D1). Not tested live. |
| DUP-03 | Same subject, different messages both kept | NOT VERIFIED | Rows keyed by id, not subject (code read). No test covers it yet. |
| DUP-04 | Sent message returned by sync matches the sent record | PARTIAL | Hidden if same address and subject in `email_log` within 2 h (`emailcenter.js:62-66`). False hides possible (Phase 1 D2). |
| DUP-05 | Two mailboxes keep mailbox-specific records | NOT VERIFIED | Company inbox and owner mailbox are separate tables (Phase 1 D3). Overlap not checked. |
| DUP-06 | Internet Message ID used with mailbox identity, never merged on match alone | NOT IMPLEMENTED | Not stored. |
| DUP-07 | Database duplicate count | NOT VERIFIED | Read-only SQL sent (`email-readonly-audit.sql`). Not yet run on a copy. |

## F. Sent, drafts and reply

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| SND-01 | Send status only after provider acceptance | NOT VERIFIED | `rec()` records status from the send result (`server.js:178`). No test covers it. |
| SND-02 | Separate statuses: draft, sending, accepted, delivered, failed, bounced, unknown | PARTIAL | Statuses exist as Draft, Sent, Delivered, Failed, Bounced. "Accepted" and "unknown" not separate. |
| SND-03 | Delivered only with a delivery event | PARTIAL | `delivered_at` set only by the Postmark webhook (`emailcenter.js:203`). Outlook sends are shown as "Sent from Outlook" without a delivery event. |
| SND-04 | Retry after timeout never sends twice | NOT IMPLEMENTED | No send-attempt table. Retry is manual. |
| SND-05 | Reply stays in the original conversation | NOT VERIFIED | Reply sends by thread; not tested live. |
| SND-06 | Reply all, forward | NOT IMPLEMENTED | Not present. |
| SND-07 | Drafts saved and recoverable | PARTIAL | `email_drafts` and routes (`emailcenter.js:217-234`). No test in chain. |
| SND-08 | CC and BCC | PARTIAL | CC present in Outlook send (`m365.js`). BCC not found. |
| SND-09 | Attachments on send | PARTIAL | Outlook send supports attachments (`m365.js:68-80`). Not tested live. |
| SND-10 | Signature | NOT VERIFIED | Not checked. |

## G. Attachments

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| ATT-01 | Attachments visible with an indicator | NOT IMPLEMENTED | No indicator in rows. |
| ATT-02 | Authorized download only | PARTIAL | Routes behind `auth` (`m365.js:417-476`). No per-message permission check. |
| ATT-03 | Attachments preserved | PARTIAL | Read from Outlook on request, not stored (`m365.js:415`). Depends on Outlook retention. |

## H. Calendar and meetings

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| CAL-01 | Extract date, time, location, participants from a request | PARTIAL | `appointment_request` intent (`email-intent.js`). Date and time extraction not verified. |
| CAL-02 | Create, update, cancel calendar events | NOT IMPLEMENTED | No calendar write. Needs owner approval and permission. |
| CAL-03 | No duplicate events | NOT APPLICABLE today | No events created. |
| CAL-04 | Confirmed appointment never replaced by a proposal | PASS | `appointment-proposals-test` checks "already confirmed" (15 PASS). |
| CAL-05 | Time zones and DST | NOT VERIFIED | Not tested. |

## I. Tasks and employee workflow

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| TSK-01 | Task created from a confirmed visit | PASS | `appointment-proposals-test` (one task, repeats join it, dismissed creates none). |
| TSK-02 | Task fields (title, description, related email, owner, priority, due date, status, activity) | PARTIAL | `work-engine` title, detail, ref. No due date, priority or activity from email. |
| TSK-03 | Assign to an employee by rule | NOT IMPLEMENTED | No assignment rule. |
| TSK-04 | Notify the assignee | NOT IMPLEMENTED | |
| TSK-05 | Message, conversation and task statuses kept separately | NOT IMPLEMENTED | Single status per row. |

## J. CRM and module integration

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| CRM-01 | Link sender to the right customer or lead | PARTIAL | Address match (`emailcenter.js:27-40`). Two records with one address: first wins (`ORDER BY id LIMIT 1`). Clarification not requested. |
| CRM-02 | No duplicate customer or project created | NOT VERIFIED | Creation paths not tested. |
| CRM-03 | Projects, estimates linked | PASS | `email-projects-test` (6), `email-estimates-test` (6). Read-only links. |
| CRM-04 | Complaints to issues, once | PASS | `email-issue-test` (8). |
| CRM-05 | Contracts, invoices, drawings, crew, scheduling integration | NOT IMPLEMENTED | |

## K. Search and history

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| SRC-01 | Search by sender, subject, date, category, status, assignee, mailbox, project, conversation | PARTIAL | Search by sender, recipient, subject exists (`emailcenter.js` filters). Others not present. |
| SRC-02 | Archived and automated mail included | FAIL | Automated mail is not stored in the Email Center at all (INB-02). Archived mail is included in Inbox counts (`emailcenter.js:138`). |
| SRC-03 | Customer record shows its email conversations | NOT VERIFIED | Not checked. |

## L. Counters

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| CNT-01 | Each counter has a documented rule | PASS | Rules documented in Phase 1 section 5 and `emailcenter.js:119-143`. |
| CNT-02 | Counters match records | PASS (for loaded rows) | `email-counts-test` (8). Limited to 5000 rows per source. SQL counts not used. |
| CNT-03 | Counters reconcile to the database | NOT VERIFIED | Database audit not run. |

## M. Synchronization and reliability

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| SYN-01 | Inbox sync detects new mail | PARTIAL | Timer every 3 min and Graph notice (`m365.js:259`, `:184`, `:352`). Not tested against Graph. |
| SYN-02 | Sent sync | PARTIAL | `syncSent()` (`m365.js:119`). Not tested against Graph. |
| SYN-03 | Recovery after missed notices | PARTIAL | Timer is the safety net. Not tested. |
| SYN-04 | Failure visible to the admin | PARTIAL | Logs only. No health page per the spec (section 12). |
| SYN-05 | Graph throttling handled | NOT IMPLEMENTED | No 429 handling found. |
| SYN-06 | Token expiry handled | NOT VERIFIED | Not tested. |
| SYN-07 | Last successful sync shown | NOT IMPLEMENTED | Not in the UI. |
| SYN-08 | Performance at volume | NOT VERIFIED | Quadratic scans (Phase 1 D5). Not measured. |

## N. Security and permissions

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| SEC-01 | Role-based access to email routes | PASS | `roles.js:32` denies supervisor; `owner-mailbox-test` (10). |
| SEC-02 | Owner-only mailbox | PASS | `m365.js:302` returns 403 for non-owner. |
| SEC-03 | Tokens not exposed in frontend | NOT VERIFIED | Not checked in the browser. |
| SEC-04 | Restricted mailbox access denied and logged | NOT IMPLEMENTED | Denial is not logged. |
| SEC-05 | Audit trail for changes | PARTIAL | `archived_by`, `deleted_by`, `starred` only. |

## O. Time zones

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| TZ-01 | Stored in UTC | PARTIAL | Written as ISO UTC strings (`created_at` via toISOString; `received_at` from Graph). Not checked across all rows. |
| TZ-02 | Shown in the user's or business zone | NOT VERIFIED | Not checked. |
| TZ-03 | Central Standard and Daylight time handled | NOT VERIFIED | Not tested. |

## P. Performance

| ID | Requirement | Status | Evidence / gap |
|---|---|---|---|
| PRF-01 | Measured response times and load | NOT VERIFIED | Not measured. |
| PRF-02 | Worker reliability observable | PARTIAL | Logs only. |

## Q. Owner acceptance scenarios (spec section 17)

All 18 scenarios are **NOT VERIFIED**. Each needs a controlled test mailbox, which needs owner approval (sending and real mailboxes). Test 06 (automated notification) is **FAIL** today by INB-02.

| Test | Scenario | Status |
|---|---|---|
| 01 | New customer sends email | NOT VERIFIED |
| 02 | Customer replies to thread | NOT VERIFIED |
| 03 | Employee reply in thread | NOT VERIFIED |
| 04 | Folder move, no duplicate | NOT VERIFIED |
| 05 | Same subject, two customers, two threads | NOT VERIFIED |
| 06 | Automated notice visible | FAIL |
| 07 | Read state synced | NOT VERIFIED |
| 08 | Archive keeps it searchable | NOT VERIFIED |
| 09 | Sync offline, recover | NOT VERIFIED |
| 10 | Two mailboxes, same mail | NOT VERIFIED |
| 11 | Subject change, thread kept | NOT VERIFIED |
| 12 | Follow-up task linked to conversation | NOT VERIFIED |
| 13 | Attachment access | NOT VERIFIED |
| 14 | Meeting request extracted | NOT VERIFIED |
| 15 | Failed send shown as failed | NOT VERIFIED |
| 16 | Timed-out send retry, no duplicate | NOT VERIFIED |
| 17 | Archived search | NOT VERIFIED |
| 18 | Restricted mailbox denied and logged | NOT VERIFIED |

## Summary

- **FAIL:** INB-02, AUT-01, SRC-02, Acceptance test 06.
- **NOT IMPLEMENTED:** CLS-03, CLS-05, AUT-03, THR-01, THR-03, THR-08, DUP-06, SND-04, SND-06, ATT-01, CAL-02, TSK-03, TSK-04, TSK-05, CRM-05, SYN-05, SYN-07, SEC-04.
- **PASS:** CNT-01, CNT-02 (loaded rows), CAL-04, TSK-01, CRM-03, CRM-04, SEC-01, SEC-02.
- **NOT VERIFIED:** everything that needs the database audit, a Microsoft 365 test, a live send or a real mailbox.

The next evidence needed is the database audit (queries sent), then the controlled Microsoft 365 test plan, which needs your approval before any test email is sent.

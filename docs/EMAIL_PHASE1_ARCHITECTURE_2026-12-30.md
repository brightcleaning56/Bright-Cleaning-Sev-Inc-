# Email system: Phase 1, architecture discovery (2026-12-30)

Read-only. No code changed, no live data read, no mail sent. Code read at commit `f70c6eb`.

## 1. Stores (tables) and what writes them

| Table | Written by | Holds | Notes |
|---|---|---|---|
| `email_log` | `server.js:178` `rec()` (every system send through the mailer) | Sent mail from the system: to, subject, body, status, `provider_id` (Postmark MessageID), `delivered_at`, `bounced_at`, open tracking, `sent_by` | Source of "Sent", "Failed", "Awaiting customer" |
| `inbox_messages` | `m365.js:218` `INSERT OR IGNORE` in `sync()` | Company Outlook inbox. `graph_id UNIQUE` (`m365.js:9`) | Source of received mail (customer, lead, other). `is_read` updated in `m365.js:87`, `:102` |
| `sent_messages` | `m365.js:127` `INSERT OR IGNORE` in `syncSent()` | Outlook Sent Items copy. `graph_id UNIQUE` (`m365.js:12`) | Only shown when not already in `email_log` (see D2) |
| `owner_mail` | `m365.js:285` `INSERT OR IGNORE` in `ownerSync()` | Owner's own mailbox (separate token). `graph_id PK` (`m365.js:17`) | Owner view only |
| `mail_index` | `m365.js:145` in `syncIndex()` | Graph id, sender, date | Not read by the Email Center; purpose not confirmed |
| `email_drafts` | `emailcenter.js:16` / routes `:217-234` | Unsent drafts | |
| `proposal_followups` | follow-up scheduling (estimates) | Scheduled email follow-ups (`channel='email'`) | Read as "Scheduled" in `emailcenter.js:115` |
| `email_archive` | `emailcenter.js:17`, route `:262` | Key `in-<id>` / `out-<id>` | Archive state |
| `email_flags` | `emailcenter.js:18`, route `:242` | Read and starred state for system rows | Outlook read state wins for inbound when Outlook is connected (`emailcenter.js:113`) |
| `email_deleted` | `emailcenter.js:19`, route `:272` | Hidden keys; `outlook_moved` flag | Nothing is erased |
| `email_suppression` | `emailsuppress.js` | Addresses blocked from automated mail (bounce, spam complaint) | Used when building `out` rows (`emailcenter.js:68`) |
| `appointment_proposals` | `appointment-proposals.js` `ensureTables` | Proposed visits from email; `inbox_message_id UNIQUE` | Work item created on confirm |
| `email_issue_links` | `email-issue.js` | Complaint email to issue link (`inbox_message_id` PK) | |
| `email_match`-related columns | `mail-triage.js` `ensureColumns` (`triage`, `role`, `lead_id`, `customer_id` on `inbox_messages`) | Triage decision per inbound message | `personMail()` filters `triage='person'` |

Columns added at runtime with `ALTER TABLE` (not in CREATE): `email_log` provider and tracking columns (`emailcenter.js:21`, `server.js:178`), `inbox_messages.is_read` (`emailcenter.js:8`). Migrations are in code, not in a migration history.

## 2. How an email moves through the system

**Inbound (company inbox)**
1. Microsoft Graph sends a change notification to `/api/m365/notify` (`m365.js:155`). It is accepted only when `clientState` matches the stored secret (`m365.js:346`). An accepted notice calls `syncSoon()` (`m365.js:352`), which runs `sync()` after a debounce (`m365.js:184-187`).
2. Polling safety net: `sync()` runs every `MS365_SYNC_MS` (default 180000 ms, 3 minutes) via `schedInterval` (`m365.js:259`).
3. `sync()` lists the inbox by date (`m365.js:210-220`) and inserts with `INSERT OR IGNORE` keyed on `graph_id`. Existing rows only get `is_read` refreshed.
4. Triage (`mail-triage.js` `triageNew()`) sets `triage`, `role`, and links to a lead or customer (by sender address, `email-match.js` rule 1).
5. `emailcenter.js build()` reads `inbound` via `personMail()` (`emailcenter.js:59`), builds rows with `categoryOf()` (`:43`) and reply status (`:81-97`), and returns counts (`:119-143`).

**Outbound (system send)**
1. Route or job calls the mailer. `server.js:178` wraps `sendMail` and calls `rec()`, which writes `email_log` with `provider_id` = Postmark `MessageID` (`postmark.js:27`).
2. Postmark webhook `/api/webhooks/postmark` (`emailcenter.js:189`) updates `delivered_at` or `bounced_at` by `provider_id`, and suppresses bounced or spam addresses. Requires Basic auth with `POSTMARK_WEBHOOK_TOKEN`.

**Outbound (Outlook send)**
1. `m365.js:68` `outlookSend()` creates a draft, adds attachments, and calls `sendMail` (`m365.js:76-80`). Saved to Sent Items.
2. Copied into `sent_messages` by `syncSent()` (`m365.js:119-131`). Hidden if the same address and subject are in `email_log` within 2 hours (`emailcenter.js:62-66`).

**Owner mailbox**
- Separate token. `ownerSync()` (`m365.js:266-294`) writes `owner_mail`; read only in the owner view (`emailcenter.js:109`). Polled on the same 3-minute interval (`m365.js:300`).

**Business links**
- Lead and customer by address: `linkFor()` (`emailcenter.js:27-40`).
- Proposals (estimates), projects, estimates: `email-projects.js`, `email-estimates.js` (read-only).
- Appointment proposals: `appointment-proposals.js`, confirm creates a work item through `work-engine`.
- Complaints: `email-issue.js` creates a `customer_issues` row, once per email.
- Inbox to lead or customer, to work queue: `workqueue.js:531-694` (state, link, thread, reply, suggest, task).

## 3. Routes (email-related)

Source: grep of `app.(get|post|put|patch|delete)` for email, mail, inbox, outlook, m365, sent, appointment-proposal, complaint, workspace, postmark, triage.

- `emailcenter.js`: `/api/admin/email-center` (161), `/email-workspace` (163), `/appointment-proposals` (168) and `/:id/decide` (169), `/email-complaints` (182) and `/:id/issue` (183), `/api/webhooks/postmark` (189), `/email-center/drafts` (217, 225, 234), `/email-center/:key/flags` (242), `/archive` (262), `/delete` (272), `/reply` (321), `/compose` (330), `/:key` (336), `/:key/assist` (382).
- `m365.js`: `/api/admin/m365/*` (status, connect, callback, sync, disconnect, owner status, owner connect, owner sync, owner disconnect) at 301-385; `/api/admin/owner-mail` (307); `/api/admin/sent-mail/summary` (391); `/api/admin/inbox` (411); attachments (417-476); `/api/admin/email-center/:key/thread` (492).
- `workqueue.js`: `/api/admin/inbox/*` state, link, thread, reply, suggest, reviews, match-recent, suggestions, task (531-694); `/api/admin/work-queue/sent/:id/work` (345).
- `crm.js`: customer and lead email routes (273, 292-325).
- `emailsuppress.js`: `/api/admin/email-suppression` (87-100).
- `followups.js:269`: `/api/admin/email/test` (test send, owner).
- `suite.js:477`: `/api/admin/emails`.
- `leadclass.js:337`, `ai.js:358`: intro email and lead triage (AI).

Role gate: `roles.js:32` lists `emails`, `email-center`, `email-workspace`, `email-complaints`, `appointment-proposals`, `inbox`, `m365` as denied to the supervisor role.

## 4. Background jobs, webhooks and external integrations

| Name | Type | Where | Frequency or trigger |
|---|---|---|---|
| Inbox sync | timer | `m365.js:259` | 180 s (env `MS365_SYNC_MS`) |
| Owner sync | timer | `m365.js:300` | 180 s |
| Early sync | debounce | `m365.js:184-187` | on Graph notification, 2 s debounce |
| Graph subscription create and renew | on demand or on sync | `m365.js:191-201` | renews when under 12 h left |
| Delta read | on sync | `m365.js:156-170` | stores delta link |
| Graph change notification endpoint | webhook | `m365.js:155`, `:346` | Graph, with `clientState` secret |
| Postmark delivery and bounce webhook | webhook | `emailcenter.js:189` | Postmark, with Basic auth |
| Microsoft Graph | external | `m365.js` | Mail read and send |
| Postmark | external | `postmark.js` | Transactional send |
| Anthropic AI | external | `ai.js`, `workqueue.js` `/suggest`, `emailcenter.js` `/assist` | On request |

Retries: sync failures are logged and retried on the next timer tick. No dead-letter queue. Delivery failure is recorded on the row (`delivery: Failed`). No general retry queue was found for failed sends.

## 5. Where each email counter comes from

All from `emailcenter.js build()` (`:56-157`), in memory, from the rows it loaded. Limits: `LIMIT 5000` on each source query.

| Counter | Source | Rule (code) |
|---|---|---|
| Inbox | `inbound` (inbox_messages, triage person) | in, not internal, not own; includes archived (`:138`) |
| Needs reply | `live` rows | `reply === 'Needs reply'` (`:135`) |
| Answered (reply status of inbound) | `sentAll` (sent_messages by conversation), `sent` (email_log by address), `osent` | `:88-92` |
| Sent | `out` rows | system or outlook, not Failed/Bounced (`:129`) |
| Failed | `out` rows | Failed or Bounced (`:130`) |
| Awaiting customer | `out` rows | not internal, system or outlook, `reply === 'No reply yet'` (`:132`) |
| Completed | `ins` rows | in, not internal, not own, `reply === 'Answered'` (`:134`) |
| Internal | all rows | `internal` (`:136`) |
| Unread | `newIn` | in, not read, not own (`:145-155`) |
| Scheduled, Drafts | `scheduled`, `drafts` | proposal_followups, email_drafts |
| Archived | `all` | archive set (`:142`) |
| Workspace card (Needs response, Urgent, Awaiting confirmation, Awaiting customer) | `emailcenter.js:163` `build(false).messages` and `counts['Awaiting customer']` | workspaceCounts from `email-intent.js:45` |

## 6. Duplicate, disconnected, placeholder and incomplete items

Found in code. Each needs live confirmation before a fix. See Phase 2 for evidence and status.

- **D1 (possible duplicate, inbound):** a Graph message's id can change when it is moved between folders. `inbox_messages` is keyed on `graph_id` (`m365.js:9`), so a moved message would be inserted again. Not confirmed on live data.
- **D2 (hidden legitimate mail):** the Sent-copy suppression (`emailcenter.js:62-66`) hides an Outlook Sent item when the same address and subject exist in `email_log` within 2 hours. A real second send with the same subject to the same person in that window is hidden. This is a false hide, not a duplicate.
- **D3 (possible duplicate, owner view):** if the owner's personal mailbox is the same as the company inbox account, the same message is in `owner_mail` and in `inbox_messages`. The owner view shows both (`emailcenter.js:109` and `:113`). Depends on which accounts are connected. Not confirmed.
- **D4 (automated mail invisible):** triage marks automated and marketing mail `triage != 'person'`, and `personMail()` excludes them from every row (`emailcenter.js:59`). Not a duplicate, but it means those messages are not counted or shown anywhere in the Email Center. Owner decision needed.
- **D5 (performance):** `sysSends` and `alsoLogged` (`emailcenter.js:64-65`) scan all `email_log` rows for each `sent_messages` row, and `inbound.some(...)` and `sent.some(...)` (`:73`, `:90-92`, `:101`) do the same per row. Cost grows with the square of mail volume. Not measured.
- **D6 (no conversation record):** threads are not stored. Inbound `conversation_id` is kept (`m365.js:218`) and used for "Answered", but there is no conversation table. Threads are rebuilt per request (`m365.js:492`, `workqueue.js:572`).
- **D7 (no periodic reconciliation beyond polling):** a missed notice is covered only by the 3-minute poll. No check that the poll itself succeeded beyond a log line.
- **D8 (test noise):** `tests/outlook-write-test.js` prints `mail triage failed no such column: id` and `email match failed no such table: vendors`. These are caught errors in the test schema. The test still passes.
- **D9 (placeholder or incomplete):** calendar write, employee task assignment, reminders, attachment storage (attachments are read from Outlook on request, `m365.js:415`), Phase 2 items in the spec. Not built.

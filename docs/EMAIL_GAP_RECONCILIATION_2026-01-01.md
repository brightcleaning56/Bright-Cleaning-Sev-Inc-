# Email gap list reconciled against phase 3 (2026-01-01)

Source: docs/EMAIL_PHASE2_GAP_ANALYSIS_2026-12-30.md (OPEN and PARTIAL rows).
Evidence: code at d3e1a22 and tests in docs/EMAIL_PHASE3_PLAN_2026-12-30.md. Nothing here was run live.
Status words: **Resolved** = code and a passing automated test exist. **Still open** = not built or not tested. **Partial** = some code, gap remains.

## Resolved by phase 3

| Gap row (phase 2) | Was | Now | Evidence |
|---|---|---|---|
| Rate-limit handling | OPEN | Resolved | m365.js retries reads on 429 and 503, and writes (send, move, draft) on 429 only, waiting the Retry-After delay, at most two retries. Writes are not retried on 503 to avoid duplicate mail. tests/email-phase3-test.js: 429 retried after Retry-After. (Phase 3 item 3) |
| Stable identity across folder moves | OPEN | Resolved | A moved message keeps its id; outlookMove updates graph_id. tests/email-phase3-test.js. (Item 2) |
| Message deletion and archive | PARTIAL | Resolved | Outlook delete moves to Deleted Items; local hide. Live: two test messages removed, audit confirmed. (Item 9, delete) |
| Delivery status (bounce) | not in gap list | Resolved | Bounced shows in Failed; live test sent and cleared. (Item 4, item 9) |
| Accepted vs Delivered | not in gap list | Resolved | tests/email-phase3-test.js. (Item 7) |
| Conversation-level Needs reply | PARTIAL | Resolved | Three messages count as one conversation. (Item 5) |
| Suggested vs confirmed appointment | not in gap list | Resolved | tests/appointment-proposals-test.js: 15 passed. (Item 6) |

## Partly resolved (code exists, gap remains)

| Gap row | Status | What is left |
|---|---|---|
| Attachment sync (store) | Partial | outlookSend accepts attachments and uploads them through Graph. No production caller passes attachments yet (only tests). Inbound attachments are still read on request, not stored. |
| Participants and CC | Partial | outlookSend accepts cc, but no production caller passes it yet (only tests). Inbound CC is not stored. |
| Threaded send and reply through Outlook | Partial | Mocked only (tests/outlook-write-test.js). Live check is item 9 and has not been run for threaded reply. |
| Sent copy vs system send | Partial | Outlook copy hidden by a 2-hour same-subject rule; can hide a real second send (phase 1 D2). |
| Duplicate synchronization jobs | Partial | One in-process syncing flag. Multiple processes not considered. |
| Delta sync | Partial | Used for read state; new mail comes from the dated list. Not tested against Graph. |
| Subscription renewal | Partial | Renews under 12 h left. Not tested. |
| Graph notifications with secret | Partial | Secret checked. Not run against a live subscription. |
| Recovery after an outage | Partial | 3-minute poll covers missed notices. No alert when the poll fails. |
| Restart during active sync | Partial | Restart done 2026-12-31 (build 65f33e0e3b9f). Sync-active state could not be confirmed. |

## Still open

| Gap row | Status | Note |
|---|---|---|
| Draft sync | Open | Drafts are local (email_drafts). A draft is created in Graph only during send. |
| Folder and category sync | Open | Only inbox and sent folders are read. |
| Owner and company copies of one message | Open | Possible double display in owner view (phase 1 D3). |
| Explanation of "Infinity Remod" repeats | Open | Needs live data read. Not investigated. |
| Forwarded and quoted messages | Open | Not handled. |
| Subject-change association | Open | Depends on provider keeping conversation id. Not tested. |
| No orphaned messages | Open | Not checked. |
| Multiple classifications per email | Open | Single category per row. |
| Confidence and human review when unsure | Open | No confidence score. |
| Avoid merging unrelated threads | Partial | Two customers sharing one address link to the first row (ORDER BY id LIMIT 1). Spec asks for clarification; not built. |
| Indexes | Partial | Other email tables lack lookup indexes (email_log.to_addr, inbox_messages.from_addr). |
| Migrations | Partial | Runtime ALTERs with try/catch. No versioned history. |
| Timestamps consistent | Partial | Compared as strings; works for ISO-8601 only. |

## Owner decisions this list needs

1. Whether the "Infinity Remod" repeats need a live read (requires owner approval for read access; read-only).
2. Whether inbound attachment storage and inbound CC storage are wanted now or later.
3. Whether to build the clarify-before-merge rule for shared addresses (spec item 9).

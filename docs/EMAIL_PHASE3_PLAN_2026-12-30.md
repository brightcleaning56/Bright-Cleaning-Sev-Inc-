# Email Center: Phase 3 implementation plan, 2026-12-30

Baseline: docs/EMAIL_PHASE1_PHASE2_AUDIT_2026-12-30.md (commit 4ff708c, local only). Live build at 0706c14. Nothing here is deployed. Each item needs owner approval before code changes go live.

## Rules for every item

- Expected behavior is written first, then a test that fails before the fix and passes after it.
- A feature is PASS only with a passing automated test. A live check is listed separately.
- No change to production data. Test data only in the test suite.

## Work items, in order

### 1. Failed delete must not look like success (D-1, D-2)
- Expected: the UI shows "Deleted." only after the server confirms the record is hidden. The server logs the requested key, the response, and the Graph result.
- Change: log every delete request (key, outcome, Graph status) to audit_log. Return the key in the response. The UI shows the key's subject and date in the "Deleted." message.
- Test: delete request for a key that is not in the list returns 404 and logs a failure; delete for a visible key logs success with the same key.

### 2. Stable Outlook identifiers (D-4)
- Expected: a moved message is found again after a move (Graph returns a new id on move).
- Change: request `Prefer: IdType="ImmutableId"` on Graph reads and writes; store the returned id after move/archive.
- Test: mocked Graph move returns a new id; the local row is updated and the old id no longer resolves.

### 3. Graph rate limits and retries (D-3)
- Expected: 429 and 503 responses are retried after the `Retry-After` delay, not repeated immediately. Repeated failures are logged.
- Change: one retry wrapper used by graph() and graphWrite().
- Test: mocked 429 with Retry-After: 2 waits before retrying; a second 429 is recorded as a failure.

### 4. Bounces change the reply status (D-6)
- Expected: a bounced send is listed as "Bounced", not "No reply yet", and is counted in the failure queue, not as a reply.
- Change: when a bounce arrives (or the suppression row is written), set the row's reply status to Bounced.
- Test: a send with bounced_at set shows reply "Bounced" and is not counted as Needs reply.

### 5. Conversation-level action state (D-5)
- Expected: a thread with three inbound messages needs one reply, not three. Needs-reply counts conversations.
- Change: count Needs reply per conversation_id (or per sender when no conversation id).
- Test: three messages in one conversation with no reply count as 1 in Needs reply; a reply clears it.

### 6. Appointment confirmation separate from suggestion (feature 24)
- Expected: a suggested date is not shown as confirmed.
- Change: label suggested vs confirmed in the email detail; do not change the calendar.
- Test: a message that proposes a date is labeled Suggested, not Confirmed.

### 7. Send and delivery states (feature 14)
- Expected: "Accepted by provider" is shown separately from "Delivered".
- Change: add an accepted state when the provider accepts a send and no delivery event has arrived.
- Test: a send with a provider id and no delivery shows Accepted.

### 8. Verify threading and reply through Outlook (feature 15, outlook-write-test)
- Expected: a reply sent from Bright Clean threads in Outlook and appears in the same thread view.
- Test: already covered by outlook-write-test with mocks. Add one live check on a designated test address (owner approval needed for the send).

### 9. Live checks (owner approval needed for each)
- Delete a designated test message in Outlook and in Bright Clean; confirm Deleted Items and the list.
- Refresh after delete; confirm it does not return.
- Restart during sync; confirm no duplicates.
- Bounce a test address; confirm the failure row.

## What is not in Phase 3

- Compose, forward and attachments: verified in Phase 2 as PARTIAL; deferred to Phase 4 after items 1-8 pass.
- AI drafting and suggestions: deferred to Phase 5. Nothing is sent by AI without approval.
- Business classification of customers and leads: counts fixed in item 5; full CRM linking deferred to Phase 5.

## Approval needed before starting

1. Code changes to items 1-8 (local commits, tests in the chain, no push).
2. Push of approved commits to production (each push deploys; needs your go-ahead).
3. Any live check in item 9 (sends or deletes on a test address need your OK).

## Status, 2026-12-31 (evidence from the automated suite; item 9 partly run live)

| Item | Status | Evidence |
|---|---|---|
| 1. Failed delete not shown as success | PASS (automated) | tests/email-delete-request-test.js: 13 passed. The server answers only after hiding; the box shows the subject and deletion time. |
| 2. Stable Outlook identifiers after move | PASS (automated) | tests/email-phase3-test.js: "A moved message keeps the new Outlook id". |
| 3. Graph 429/503 retry | PASS (automated) | tests/email-phase3-test.js: 429 retried after Retry-After; repeated 503 stops after two retries and reports. |
| 4. Bounces change reply status | PASS (automated) | tests/email-phase3-test.js: "A bounced send shows Bounced, not No reply yet". |
| 5. Conversation-level Needs reply | PASS (automated) | tests/email-phase3-test.js: three messages count as one; a reply clears it. |
| 6. Suggested vs confirmed appointment | PASS (automated) | tests/appointment-proposals-test.js: 15 passed, a proposal stays `proposed`, never touches the calendar or mailer. The row reads "Requested time, not agreed". |
| 7. Accepted vs Delivered | PASS (automated) | tests/email-phase3-test.js: "A send the provider accepted ... shows Accepted by provider". |
| 8. Threading and reply through Outlook | PASS with mocks | tests/outlook-write-test.js passes. A live check needs owner approval (item 9). |
| 9. Live checks | PARTIAL | 2026-12-31, live site, owner-approved. Delete: two test messages removed through the Delete button (Outlook one moved to Deleted Items; system one hidden only); API showed no "Phase 3 test" rows left. Bounce: test send to ericdmoorenah@mae.com shows "Bounced" in Failed (22 to 23); the test row was then removed from the list (hidden only). Restart: Render restart of brightclean-web succeeded, health OK on build 8ff6fe9fefb9. Refresh: after a reload, the Inbox (Outlook) card no longer listed the deleted test message; this failed before the fix in commit 2476d35 and passes on build 65f33e0e3b9f (live /api/admin/inbox has no "Phase 3 test" row). Not yet done: a restart during an active sync (the restart above was not timed to a sync). |

Test-run note: outlook-write-test prints "no such column: id" and "no such table: vendors" from background triage and matching. Those errors are caught and logged, and the test's minimal database lacks those tables. The live schema has them.

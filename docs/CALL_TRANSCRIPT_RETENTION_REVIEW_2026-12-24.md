# Call transcript retention: review (2026-12-24)

Status: assessment only. The 30-day setting is NOT changed. Owner decision pending on the points in "Decisions needed". Candidate `stabilize-candidate`; production stays on `e586204d5612`.

## What the transcripts contain

- `ai_call_sessions.messages`: the full AI conversation with the caller, plus details the AI saved from the caller (`save_caller_details`). Names, phone numbers, addresses and job details can appear here.
- `call_review_items.excerpt`: short caller excerpts copied into the nightly review list (flags such as AI fallback, pricing questions, complaints).
- Live call transcript shown on the calls screen while a call is in progress (monitor state, not stored by the retention job).

## Who can access them

- The nightly review list (`/api/admin/call-review`) is owner-only, enforced in code.
- Call detail views (`calls2.js`, including the AI conversation shown with a call) are reached through the calls area. The calls area is listed for owner, manager, supervisor, staff and sales in `roles.js`. **Not yet verified:** whether every call-detail route returns the stored `messages` to each of those roles. That check is needed before the review closes.

## Use: disputes, quality, employee performance

- The nightly review (`call-review.js`) is an AI-wording quality review. It writes suggestions for the owner and does not change the live AI.
- No link from `ai_call_sessions` to complaints or employee records was found. Complaints (`complaints.js`) and the employee screens do not read the transcript table.
- Use in customer disputes is possible in practice (the transcript is the record of what the AI told a caller). Whether it may be used in a dispute or for employee performance is a policy decision for the owner.

## Configuration and deletion

- Retention is configurable: 7 to 365 days, set by the owner through `PUT /api/admin/call-review/settings` (default 30). The change is audit-logged as `changed call review settings`.
- Deletion is `purgeOld` in `call-review.js`. It clears `ai_call_sessions.messages` and `call_review_items.excerpt` older than the limit.
- **Finding:** the purge runs only when the call-review switch is on, and that switch is off by default. While it is off, transcripts are kept without any time limit. This is the most important gap.
- **Finding:** `purgeOld` writes no audit-log row. Deletions of transcript text are not recorded. (Recording deletion, by contrast, is logged through `logAccess` in `recording-consent.js`.)
- Recordings have their own limit (`RECORDING_RETENTION_DAYS`, default 30) in `recording-consent.js`. It is separate from the transcript limit.

## Legal, contract and consent

- Consent records include the method `ai_call_transcript` (`recording-consent.js`), so the business already treats AI-call transcripts as a consent-tracked record.
- Whether a 30-day limit meets legal, tax, contract or customer-dispute needs is a question for the owner and counsel. Nothing in the code shows a required period.

## Decisions needed (owner)

1. Should transcripts be purged when the review switch is off? (Current: no purge at all.)
2. Should transcript purges be written to the audit log (count and cut-off date, not the text)?
3. Which roles may see stored transcripts? (Verify first; recommend owner and manager only, with staff and sales seeing the summary.)
4. Is a transcript allowed in disputes or employee reviews? If not, record that as policy.
5. What retention period do legal or contract needs require? No change until this is answered.

## Not changed

- The 30-day default, the 7 to 365 range, and the switch default are unchanged.
- No code was changed by this review.

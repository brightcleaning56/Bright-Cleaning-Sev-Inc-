# Platform audit: defect register and production readiness (Phases 3 and 4), 2027-01-02

Built from the verified results in docs/PLATFORM_AUDIT_PHASE2_RESULTS_2027-01-02.md. Severity is proposed by the audit, not final: P0 blocks use, P1 breaks a core money or customer path, P2 is a defect with a workaround, P3 is cosmetic or unexplained.
Status key: FIXED (code changed, test PASS), DECISION (owner must choose), OPEN (not fixed), NOT VERIFIED (no test evidence, so no PASS is claimed).

## 1. Defect register

| ID | Severity | Area | Finding | Status | Evidence |
|---|---|---|---|---|---|
| G1 | P1 | Proposals | With mail off, a proposal send returned 503 and the proposal could not be sent at all | FIXED | tests/gap-checks-test.js PASS; marketing-hooks-test PASS (no event when mail is off) |
| G2 | P2 | Proposals | Owner-recorded approval lost the customer name | FIXED | tests/gap-ui-test.js 7/7 PASS (page + server) |
| G3 | P2 | Pricing | Typed price is replaced by the calculated price (tax-inclusive $1,761.56 shown) | DECISION | Behaviour confirmed (workflow D1); owner must confirm the correct customer price |
| G4 | P2 | Customers | No customer contact path when proposal mail is off | FIXED (with G1) | tests/gap-checks-test.js PASS; delivery still depends on staff sharing the link |
| G5 | P2 | Crew onboarding | New employee with open onboarding cannot be assigned to a visit | PASS | tests/g5-g8-checks-test.js (409 names the onboarding items) |
| G6 | P1 | Project sign-off | Sign-off could be recorded before work was complete | FIXED | workflow-chain check 13 PASS (409 "completed visit") |
| G7 | P1 | Invoices | Manual payment accepted on a Draft invoice; no no-mail path to mark sent | FIXED | chain check 14 PASS; gap-ui-test 12/12 PASS (page record-sent path) |
| G8 | P2 | Labor | Labor report with real hours; manual time entry | PARTLY VERIFIED | chain check 16 PASS (report totals); tests/g5-g8-checks-test.js PASS (valid entry 201, overlap 409, end-before-start 400); crew-page clock-in/out and project actual cost NOT VERIFIED |
| G9 | P1 | Contracts | Countersign allowed without a customer signature | FIXED | tests/gap-checks-test.js PASS (409) |
| L1 | P1 | Ledger | Project costs 1 and 862 were deleted on Dec 21, but Dec 22 reposts restored their amounts to the ledger. Ledger and project disagree | DECISION | Read-only check, doc section 6; nothing changed on live |
| L2 | P2 | Email Center | Shared mailboxes are attributed to the lowest-id customer (emailcenter.js linkFor) | FIXED (option a) | emailcenter.js adds shared_customers when 2+ customers share an address; tests/shared-address-test.js 6/6 PASS. The app itself refuses duplicate customer emails, so sharing comes from legacy or imported data |
| C1 | P2 | Comms | GET /api/admin/comms returned 400 "Give a customer or a lead" (41 times in 7 days) | OPEN | code read only (comms.js); caller not identified, needs live request logs |
| T1 | P1 | Texting | Twilio error 30034 blocks SMS; balance top-up needed | OPEN (owner action) | docs/OWNER_ACTION_LIST.md; workaround: Portal Message or Email Center |
| F1 | P3 | Follow-ups | Follow-ups send on weekdays only; tests expected weekend sends | FIXED (test) | tests/followup-hold-test.js passes on Saturday and on a fixed Monday |
| D2 | P3 | Mail triage | The restart-sync test logs "mail triage failed: no such column: id" during runs that still pass. Cause not investigated | OPEN | tests/restart-sync-test.js 4/4 PASS; log lines printed |
| D1 | P3 | Duplicate submits | Two record-sent calls at the same moment both succeeded (send_count 2, two audit entries) | FIXED | invoices2.js: a record-sent within 60 seconds of the first returns duplicate:true and records nothing; tests/duplicate-submit-test.js 7/7 PASS |
| P1 | P3 | Tests | Two stale test expectations (price notice, pre-tax vs tax-inclusive total) | FIXED (test) | workflow-chain D1 and D2 corrected in b0fb33e |
| P2c | P3 | Tests | Earlier full-chain pass count was 1817 and is now 1821; cause unexplained | OPEN | not investigated |

## 2. Not verified (no PASS claimed)

- Stripe live payment (the success path is PASS on the isolated database with locally signed events: tests/stripe-success-test.js 7/7; no live Stripe payment has been made).
- Duplicate submissions: covered for proposal approval, invoice record-sent and proposal send (D1 above). Payments were covered earlier.
- Sales sign-off on a real project (needs a real project).
- Network loss (not tested). Restart during an Outlook sync is PASS with mocked Graph (restart-sync-test 4/4, in the npm chain); duplicate submissions are covered (D1 above).
- Live email and SMS providers end to end.
- The admin page for a sales user seeing the record-sent fallback (server refuses 403; page not checked).

## 3. Production readiness verdict

Verdict: NOT READY for full production sign-off.

Blocking items (must close before a sign-off):
1. L1, the ledger mismatch: owner decides whether the reposted amounts stay or are reversed.
2. T1, Twilio SMS block: owner tops up the balance.
3. G3, the customer price rule: owner confirms which price is owed.

Not blocking, but to close next:
4. L2, shared mailboxes: owner picks one of the three options.
5. C1, comms 400s: identify the caller from live request logs (needs owner approval to look).
6. G5 and G8 clock-in/out: run a test.
7. Stripe success path, PDF text, restart during sync: test on the isolated database.

Passing evidence: the full npm test chain exits 0 on Node 22 at b435f82, and the gap, role, webhook, and page suites all pass.

## 4. Change log

- 2027-01-02: fixes G1, G2, G6, G7, G9 and the follow-up and proposal-sent test corrections are on feature/gap-checks-nov-2026 and deployed on 2027-01-02 (build 00c2af61bf82).

# Platform audit, Phase 2: functional test results (2027-01-01)

Scope: functional checks run against an isolated temporary database and a local test mailbox. No live writes, sends, deletions, downloads or deploys. Node 22 (v22.24.0). Build fingerprint 217bba82f953 (code unchanged since the deployed build; the Phase 1 commits are docs only).

## 1. Workflow chain (contract to project to billing)

Source: tests/workflow-chain-test.js, run once on 2027-01-01 with `node tests/workflow-chain-test.js`. Log: scratchpad `p2-chain.log`.

Result: **13 of 15 PASS, 2 FAIL, exit 1.**

| # | Check | Result |
|---|---|---|
| 1 | Priced proposal for a general contractor | FAIL (stale expectation, see D1) |
| 2 | Proposal sent by email; status Sent | PASS |
| 3 | Customer approval needs signer name and agreement | PASS |
| 4 | Customer approves; draft contract and planning project created | PASS |
| 5 | Second approval refused; no second contract | PASS |
| 6 | Contract needs dates before sending for signature | PASS |
| 7 | Sales cannot countersign; owner countersigns; contract Active, project Contracted | PASS |
| 8 | Dispatch refused until all readiness items confirmed | PASS |
| 9 | All six readiness items confirmed; dispatch approved | PASS |
| 10 | Sales cannot approve dispatch (403); billing refused until job complete (409) | PASS |
| 11 | One-time visit scheduled | PASS |
| 12 | Project In Progress; open task blocks completion | PASS |
| 13 | Task verified; inspection signed; customer sign-off recorded | PASS |
| 14 | Project completes; draft invoice equals contract value | FAIL (check compares pre-tax amount, see D2) |
| 15 | Completed project cannot be reopened from the status control | PASS |

## 2. Defect candidates from this run

**D1. Not a pricing defect. The test's expected value is stale (root-caused 2027-01-01).**
- `estimating.js` `estimateMath` returns `proposal_total = price × (1 + tax_pct/100)`, so the customer-facing proposal total includes sales tax. The notice in `server.js` (estimates POST) reports that same tax-inclusive total.
- $1,661.85 is the pre-tax price. $1,661.85 × 1.06 = $1,761.56 exactly, so the 6% is the tax line. The test (line 76) expects the pre-tax figure and does not set `tax_pct`, so the app default applies.
- Open question for the owner: confirm that the tax-inclusive total is the intended customer price (it is what the code does today).

**D2. Not a billing defect. The test compares a pre-tax amount to a tax-inclusive value (root-caused 2027-01-01).**
- `pm.js` `billingDraftFor` (lines 456–490) sets `amount` = due ÷ (1 + tax), stores the tax in `tax_amount`, and the code comments say the invoice shows subtotal, tax and total. Invoice amount $1,661.85 + tax $99.71 = $1,761.56 = contract value.
- Check 14 (line 243) compares `inv.amount` alone with `contract.value`. It should compare `amount + tax_amount`. The billing is correct; the check is wrong.
- Proposed fix (not made yet, needs approval): update tests/workflow-chain-test.js lines 76 and 243 to the tax-inclusive comparison, then add the test to the npm chain.

**Gating note:** tests/workflow-chain-test.js is NOT in the npm test chain (package.json does not reference it), so these failures did not block the last full-chain run (1,821 PASS). Add it to the chain after D1 and D2 are resolved, or mark it as a known-failing check.

## 3. Status of the November 2026 end-to-end gaps

The earlier run (docs/audit/workflow-end-to-end.md, 2026-11-17) listed nine gaps. This run did not repeat that harness. The status below is from a static read of the current code on docs/platform-audit-phase1 (no run, no live calls). Static reads are not PASS evidence; a gap is only marked closed if code shows the fix, and it still needs a test before it counts as verified.

| Gap | Status (static read of current code) |
|---|---|
| 1. Proposal send has no email fallback | Still open. server.js proposal send returns 503 when no mailer is configured, while contract send returns the signing link (emailed=false). Not run. |
| 2. Owner-recorded approval loses the signer name | Still open by design. record-approval (server.js ~213) takes only a note and does not take or store a signer name. Not run. |
| 3. Typed price replaced by calculated price | Confirmed behavior (D1 notice). The app states this openly. Design decision pending. |
| 4. No email means no customer contact | Still open. Contract send returns the link to staff only; no alternative delivery. Not run. |
| 5. Crew assignment onboarding gate | Intended. Gate still in place. Not run. |
| 6. Customer sign-off accepted before any work | Refusal verified. Workflow chain check 13 (tests/workflow-chain-test.js, Node 22, 15/15 PASS on feature/gap-checks-nov-2026): sign-off before a completed visit returns 409. The fix is in pm.js ~413. |
| 7. Manual payment needs a sent invoice | Refusal verified. Workflow chain check 14: a payment on the Draft invoice returns 409 "Send this invoice before recording a payment on it." Not yet a "send then pay" success test. |
| 8. Labor and profitability with real hours | Labor report path verified: workflow chain check 16 writes one approved hour at $30 and the labor report shows 1 hour and $30 approved cost (Node 22, 16/16). Not yet verified: clock-in and clock-out through the crew page, and the project actual-cost figure. |
| 9. Countersign on an owner-recorded approval | Still open. contracts2.js ~106–120: approvedOnline lets a contract be countersigned without a customer signature on the contract. Not run. |

## 4. Not covered in Phase 2 so far (remain NOT VERIFIED)

- Role gating across all 25 views (needs a synthetic manager account).
- Real email, SMS, voice and Twilio webhook behavior (no providers configured by design).
- Public customer portal login and MFA.
- Payments (Stripe and manual) end to end.
- PDF output for proposals, contracts and invoices.
- Failure conditions (network loss, duplicate submissions, restart during sync).

## 5. Next steps

1. Root-cause D1 and D2 (read pricing history and the billing-handoff code; no changes yet).
2. Decide the D1 expected value with the owner.
3. Re-run the gap checks listed in section 3 on the same isolated harness.
4. Live items still pending owner decision: the Test Account staff login on live, and which TEST records to delete.

Nothing in this file has been marked PASS for a live feature.

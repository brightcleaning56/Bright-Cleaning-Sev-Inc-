# Consolidated QA report (2026-12-25)

Candidate: `stabilize-candidate` at `e9a6a71`. Production: `e586204d5612` (unchanged). No merge, deployment or production migration.

## Passed (with test evidence)

| Area | Evidence |
|---|---|
| Round 7 customer archive (manager archives with reason; blockers; owner-only restore and permanent delete; status edit cannot undo archive) | `tests/round7-decisions-test.js` 17/17 |
| Round 7 pay rates (manager sees rates and hour limits; owner-only changes; payroll number owner-only; pay views audited) | same test file |
| Round 7 six-role matrix (282 cells, 15 checks) | `tests/round7-role-audit.js` |
| Call transcript retention runs with review off; audit row per run; failure recorded; no text in log | `tests/transcript-retention-test.js` A1–A4 |
| Transcript access: owner and manager only; other roles get no transcript text and transcript-only routes refused; owner and manager reads audited | same file B1–B5 |
| Full regression chain | `CHAIN PASSED` on `e9a6a71` (log `chain-round8b.log`) |

## Not verified (outstanding; not counted as passed)

| # | Gap | Status |
|---|---|---|
| 1 | Browser menu verification for all six roles | NOT TESTED |
| 2 | Routes outside the existing audit matrix | NOT TESTED |
| 3 | Successful email-send path on the candidate | NOT TESTED |
| 4 | Session revocation after password changes | NOT TESTED |
| 5 | Owner browser verification with legitimate MFA | NOT RUN |
| 6 | Transcript text in export files and alternate routes not in the audit matrix | NOT TESTED |
| 7 | Employee-use rule for transcripts (documentation only, not enforced in code) | NOT ENFORCED |

## Email Workspace (separate local branch, not in the candidate)

Branch `email-workspace` at `11fb69f` (local, not pushed). Scheduled sending stays disabled.

- Passed (fork report): proposal and project entry points; attachments sent and downloaded; customer and lead send routes use the shared audit helper; failed send, retry and blocked send checked in the database; full chain 153/153.
- Not tested: staff and inspector browser checks (sign-in rate-limited); live Outlook inbound email; the admin audit page after a server restart.
- Open defect (found by reading code, not tested): a failed "send to all contacts" stores addresses joined by commas, so retry is refused with "Add a full email address". The old route had the same problem.
- Owner decision needed: a blocked address is reported to the employee as sent. Changing that to an error changes behaviour.

## Decisions recorded

- Customer archive blockers kept; payroll file number owner-only; no automatic purge of archived customers.
- Transcript retention: purge regardless of review switch; period unchanged at 30 days pending legal review; owner and manager only; employee-related use requires documented authorization.

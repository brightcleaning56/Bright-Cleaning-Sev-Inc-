# Round 7: owner decisions and outstanding gaps (2026-12-24)

Candidate: `stabilize-candidate` at `71e2ad8`. Production stays on `e586204d5612`. No merge, deployment or production migration.

## Owner decisions (approved, implemented as shipped)

1. **Customer archiving keeps its blockers.** Managers cannot archive a customer with unpaid invoices, active projects, open contracts or unresolved issues.
2. **Payroll file number is owner-only.** Managers see hourly pay rates and weekly hour limits. Only owners change pay rates or see the payroll file number.
3. **Archived customer retention: no automatic purge.** Archived records stay available until a formal retention policy is approved. There is no automatic deletion and no background purge. Invoices, contracts, project history, communications and audit records are preserved. Any future purge must respect legal, tax, contractual and record-retention obligations. No retention timer is set in code.

Note: the call-review module (`call-review.js`) already clears call transcript text after a retention limit (default 30 days). That is a separate existing setting, not the customer archive, and the owner should review it separately.

## Round 7 gaps, tracked separately (all NOT TESTED; none counted as passed)

| # | Gap | Status | What closes it |
|---|---|---|---|
| 1 | Browser menu verification for all six roles (which menus and buttons each role sees) | NOT TESTED | Browser pass per role on a test database, compared with `roles.js` VIEWS |
| 2 | Routes outside the existing audit matrix (marketing, ledger and bank writes, payroll import, AI calls, email centre, inspection writes, time entries, customer portal) | NOT TESTED | Extend `tests/round7-role-audit.js` route by route |
| 3 | Successful email-send path (the send success path was not reached in the audit) | NOT TESTED | Seed a due date and a valid recipient, then test the send for allowed roles |
| 4 | Session revocation after password changes | NOT TESTED | Change a password, then confirm existing tokens are refused |
| 5 | Owner browser verification with legitimate MFA | NOT RUN | Owner signs in with real MFA access; nothing is bypassed |

## Related, not part of Round 7

- `email-workspace` branch (PR #10 fork, commit `9fc9b69`): local only, not pushed. Automatic scheduled sending stays disabled until separately approved.

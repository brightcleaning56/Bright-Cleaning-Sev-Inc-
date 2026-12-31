# Full platform correction plan (draft)

Priority order for the Communication area, based on the defect register. Nothing here is approved for implementation yet.

1. E-1: confirm the Tim Fung delete failure from the server log for the request (needs the owner's answer on which row was open).
2. C-5: transfer rollback when the removal of the staff member fails. Regression test: force the removal to fail.
3. C-4: one server action for follow-up save (date, time, type, status together). Regression test: force the second step to fail.
4. C-1 and C-2: no default consent answer; the outcome dropdown shows the stored value or "Not set". Regression tests: render each stored state.
5. C-6: owner decision on phone controls live without the verification the code asks for.
6. E-2: live check of the new delete logging with one approved test record (needs your approval).

Each correction needs a failing test before the fix, a passing test after, and owner approval before a push.

## Added after the full read-only pass (2026-12-31)

Priority A, confirmed by code and live data (fix with failing test first, then owner approval before push):
1. C-20: include tax in the receivable on the Command Center and in the QuickBooks invoice export (Balance = total owed, not amount minus paid). Regression: invoice with tax shows $584.22 on every surface.
2. C-8 and C-9: read call_next_steps_past_due from the right place; make the Needs attention total equal the sum of the alert rows. Regression: the tile equals the rows on the live fixture.
3. C-12: point the Email Settings button at the Outlook connection panel, or rename it. Regression: the button opens the email connection.
4. C-21: label the basis (before or after tax) on the accounting overview and P&L; owner decides which.

Priority B (confirm before fixing): C-10, C-11, C-14, C-16, C-19, C-23 to C-29.

Priority C (owner decisions): C-6 phone controls on live; C-17 and C-22 test records on live.

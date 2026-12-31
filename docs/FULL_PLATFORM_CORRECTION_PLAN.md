# Full platform correction plan (draft)

Priority order for the Communication area, based on the defect register. Nothing here is approved for implementation yet.

1. E-1: confirm the Tim Fung delete failure from the server log for the request (needs the owner's answer on which row was open).
2. C-5: transfer rollback when the removal of the staff member fails. Regression test: force the removal to fail.
3. C-4: one server action for follow-up save (date, time, type, status together). Regression test: force the second step to fail.
4. C-1 and C-2: no default consent answer; the outcome dropdown shows the stored value or "Not set". Regression tests: render each stored state.
5. C-6: owner decision on phone controls live without the verification the code asks for.
6. E-2: live check of the new delete logging with one approved test record (needs your approval).

Each correction needs a failing test before the fix, a passing test after, and owner approval before a push.

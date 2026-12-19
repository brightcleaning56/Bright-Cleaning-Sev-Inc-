# Production readiness audit, 2026-12-18

Scope: whole codebase (static read), CRM, marketing, users/roles/account, overlaps and leftovers. Test suite run on Node 22.

## Test suite
- `npm test` on Node 22: 9 suites, 1181 PASS lines, 0 FAIL, exit 0.
- Env note: better-sqlite3 needed `npm rebuild` for Node 22 in this copy. Not an app defect.

## Confirmed defects (fix first)
1. Owner password change does not change sign-in. `server.js:145` checks env `ADMIN_PASSWORD_HASH` only; `admin-ext.js:361-365` writes to `admin_users`, which owner login never reads. UI still says "Password changed."
2. Hard-coded personal phone and name in customer documents: `bids.js:164,214`, `invoices2.js:39`, `contracts2.js:180` (footers, 469-267-8472); `calls2.js:729-730` AI receptionist prompt. Needs owner decision on the replacement text.
3. Realtime route `GET /api/admin/events` (`command.js:220`) has no `auth`; uses a 60-second ticket in the query string.
4. No password reset for other users; temporary password field is `type="text"` (`public/admin/index.html:1606`); no must-change flag (`admin-ext.js:460-471`).
5. Account lockout keyed to email plus IP (`security-defense.js:74,86-88,97`); owner exempt from email lock (`security-defense.js:81,86`).
6. `/api/admin/people` (`admin-ext.js:312-319`) returns all sign-in emails and roles to sales, staff and supervisor roles (`roles.js` does not deny it).
7. Role policy duplicated: `server.js:72-118` and `roles.js:21-59`; `roleOf` copied in 5 files.
8. Test routes reachable only when `MONITORING_TEST_ROUTE=1` and not production: `server.js:210`, `monitoring.js:35`.
9. CSRF check tests header presence, not value (`server.js:67`). SameSite=Lax is the real protection.

## Suspected (verify)
- IP limits skipped for private addresses; silently disabled behind a proxy without `TRUST_PROXY` (`security-defense.js:34-43,83,104`; `server.js:13`).
- JWT secret check exits only when `NODE_ENV=production` (`server.js:12`).
- Sales and staff can edit employee records (`sched.js:119,128`); only pay fields gated.
- Settings loads `/api/admin/users` for every role (`admin.js:4888`); non-managers likely see an error.
- Deleting a user leaves `mfa_factors` row (`admin-ext.js:473-481`).
- `admin.js:3418` renders `${r.body}` as raw HTML.
- `admin.js:2830` unawaited promise stored in `leadPending`.

## Dead server routes (no UI caller)
`followups/auto-sms` (followups.js:211), `email/test` (followups.js:260), `leads/follow-ups/run` (leadstage.js:344), `marketing/campaigns/:id` GET and PATCH (marketing.js:425,505), Google Ads `create-paused` and `build-paused` (marketing-providers.js:818,978), `google_ads/query-check` (marketing-providers.js:1019), `sales/learning-report` (outreach-learning.js:97).

## Overlaps (owner to choose one of each)
- Notes in three stores: customer notes, conversation notes (clientmsgs.js:161), lead activity.
- Follow-ups in five mechanisms (lead, customer next-action, project next-action, estimate followups, dead runner).
- Email sending in four paths (lead email, customer email, email-center drafts, reply-drafts).
- Three inbox-style screens: Conversations, Inbox, Email center.
- Two report centers: Reports & Analytics, and Accounting > Reports.
- Two budget setters (marketing.js:529, marketing-providers.js:890); two autopilot screens.
- Two people lists (`/api/admin/users`, `/api/admin/people`); two "sign out other devices" controls (index.html:1566, admin.js:4921-4931).
- Four sign-in systems: admin, client portal, crew PIN, operator console. Intentional but worth documenting.
- Nav duplicates: "CRM Dashboard" and "All Leads" open the same view (index.html:966-967); "Tasks" and "Issues & tasks" open the same view (index.html:970, 974).

## Visible placeholders
- "Reports are not built yet" in Marketing SEO tab (`public/assets/marketing.js:229`).
- Starting unit rates labelled placeholders (`unit-requests.js:10`); speed-to-lead 60-minute target labelled placeholder (`marketing.js:988`).

## Checked and fine
- No "Miss Lee" or stray "Lee" in product code (test fixtures and logs only).
- No TODO/FIXME/lorem in product code.
- Every admin sidebar entry has a matching screen and handler.
- All UI calls to CRM and marketing routes resolve to server routes.
- Passwords and PINs are bcrypt-hashed; deleted users lose access immediately; MFA enforced for owners and managers.

## Live checks
- `/api/health`: ok, db ok, build 828665baab06, errors_1h 0, backup 13.3h at the time of check.
- Intermittent 502s: restarts seen outside app code (uptime reset); cause needs Render Logs and Metrics.
- Admin live screens not re-checked this round: the admin session expired and needs a sign-in.

## Status 2026-12-19
Done and pushed:
- Project 6 renamed to "Des Moines Christian High School (DMCS)" (owner yes). Estimate 12 left as is: it is Approved and the app locks approved proposals (409). Renaming it needs a decision to edit the signed proposal.
- Defect 1 fixed (7f35156): sign-in checks the saved owner password first; the Render hash applies only when none is saved. Recovery: `scripts/clear-saved-password.js`. Live build 6c95d009e170. Confirmed by the owner on 2026-12-19: a changed password signs in.
- Defect 4 partly fixed (e186ada): temporary password field is masked. Password reset for other users is still missing.
- Suite: exit 0, 1182 PASS, 0 FAIL. Follow-up test made weekend-aware (today is a Saturday).

Still open, needs owner decisions:
- Defect 2: replacement name and phone for customer documents and the AI receptionist.
- Defect 3: realtime route auth (ticket design; decide whether to keep).
- Defect 5: owner lockout exemption.
- Defect 6: who may see the people list.
- Overlaps and dead routes (see above).
- Rate card tiers (Move-in 70 / 90 / 120 for 1 / 2 / 3 bedrooms, needs confirmation).
- Duplicate inspections and "(copy)" records: which to keep.
- Render Logs and Metrics for the restart times.

## Status 2026-12-19 (owner's option: accept suggestions, in order)
1. Done (7d9d1f7): customer documents, emails, contract page and AI receptionist show the office number (515) 303-3024 and no personal name or number. Rendered PDFs not checked by eye.
2. Done (7d9d1f7): owner account locks after repeated wrong passwords like any other account, for 15 minutes. Test updated.
3. Done (7d9d1f7): /api/admin/people returns all users to owner and manager; other roles see only themselves.
4. Partly done: projects 7 and 10 ("(copy)") archived; originals kept. Not done: inspections QC-2026-1003 and QC-2026-1005 are both signed completed records for the same area; owner to choose which to cancel. Estimate 15 ("(copy)") is Approved and locked, so it stays unless owner decides otherwise.
5. Done (7d9d1f7): Move-in bedroom tiers 1 = $70, 2 = $90, 3 = $120 are live. A unit prices from its tier when its room says how many bedrooms it has ("2 Bedroom", "3BR"); other units use the $180 base. The tiers are changed through PUT /api/admin/unit-rates/:service/bedrooms; the rate-card screen does not show them yet.

Other session (PR #10, 6eb3506): standard clauses added to the contract PDF and public contract page. Signed contracts from before that keep their frozen copy with no clauses. Approval records still store the proposal's own terms; needs owner yes to change.

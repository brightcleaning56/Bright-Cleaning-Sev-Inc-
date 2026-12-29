# System audit, 2026-12-29

Scope: a targeted audit, not a line-by-line review of all code. It covers the test suite, the production dependencies, live read-only checks, a re-check of the priority findings in [AUDIT_FULL_2026-12-21.md](AUDIT_FULL_2026-12-21.md), and the Outlook and Email Center work from this session. Commit checked: `349d941` (live build `dbf006bd6e2a` runs the same code, apart from the test-only commit).

Not covered: a full review of every module against the 17 sections of [MASTER_REQUIREMENTS_AUDIT.md](MASTER_REQUIREMENTS_AUDIT.md), UI walkthroughs of each module, and live tests with real customer mail. Those items stay Not certified.

## Evidence

| Check | Result |
|---|---|
| Full test chain (`npm test`) | 1680 PASS, 0 FAIL, exit 0 |
| Production dependencies (`npm audit --omit=dev`, lockfile dated 2026-12-28) | 0 vulnerabilities (the 2026-12-21 audit reported 2 moderate) |
| Live health | `/api/health` 200, build reported, error count tracked |
| Live admin routes without sign-in | 401 for email center, events, people, system health, Outlook status, owner mail, invoices, customers, portal |
| Live test or debug routes | `/api/test`, `/api/debug` return 404 |
| Live security headers | HSTS, CSP (enforced script policy), nosniff, frame options, no-referrer |
| Outlook sync (live) | Last sync ran with no error; change-notification subscription active; delta sync ready |
| Outlook notification endpoint (live) | Answers the Microsoft validation check; ignores a notification with the wrong secret |

## Re-check of the 2026-12-21 priority findings

| Finding | Status now | Evidence |
|---|---|---|
| Role gates missing on write routes (complaints, sched) | Fixed for employee identity: name, phone, email and role need owner or manager | `sched.js` identityRefusal |
| Project PATCH accepts `contract_id` and `budget` | Fixed: contract link owner only, budget owner or manager | `pm.js` role checks |
| Public proposal approval writes before the signer check | Changed: writes only after the same name and agree check; anyone with the link can still approve with a typed name (same trust model as before) | `proposal-options.js` respond route |
| Cost correction crashes on undeclared `burden` | Fixed: the identifier is quoted | `expenses.js` burdenAdjust |
| Marketing budget guard never fires | Fixed: reads the shared-budget flag from the right field | `marketing-providers.js` |
| Portal sign-in tokens stored in plaintext | Fixed: stored as a hash | `portal.js` |
| Admin user delete leaves MFA enrollment | Fixed: MFA row deleted with the user | `admin-ext.js` |
| CSRF check only tests header presence | Fixed: checks the value | `server.js` auth |
| `/api/admin/events` ticket in query string | Fixed: the event stream uses the session cookie | `admin.js` connectLive |
| Role policy duplicated (`server.js` and `roles.js` disagree on DELETE payments) | Still open: the two lists are not merged | `roles.js` and `server.js` |
| Password reset for other users; temporary password field; no must-change flag | Still open: no reset route exists | no matching route in code |
| Email hold bypassed for multiple recipients or cc | Not re-verified | `contact-context.js:143` |
| Lockout and private-IP trust edge cases | Not re-verified | `server.js` trust proxy |

## New items

- **CSP reports still arriving.** The live policy allows the Twilio script's CDN, but the browser reported it as blocked at 12:25 UTC today (138 reports since 2026-12-22). Check whether the Phone feature loads after a fresh sign-in.
- **Outlook sync (this session).** Reconnect is needed only for sending, deleting and read write-back (Mail.Send and Mail.ReadWrite grants). Read sync and notifications work without it.
- **Owner mailbox.** Built and live, but not connected. It shows only to the owner.
- **Unread tile.** Counts only customer, lead and other mail that is unread; internal notices are counted separately under Internal.
- **Test that was failing.** `tests/email-internal-alerts-test.js` expected an old lead rule. It now matches the lead rule and is in the chain.

## Open items, priority order

1. Add the password reset flow and must-change flag (no route exists).
2. Merge the duplicated role policy into one source.
3. Re-verify the email hold for multiple recipients and cc.
4. Investigate the CSP reports from the Phone feature.
5. Connect your own mailbox and grant Mail.Send and Mail.ReadWrite if you want Outlook sending, deleting and read write-back.

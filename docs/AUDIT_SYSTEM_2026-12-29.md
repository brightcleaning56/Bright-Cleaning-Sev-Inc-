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
| Role policy duplicated | Fixed: the route rules now live in `roles.js` only; `server.js` imports them | `roles.js` RULES, `server.js` import |
| Password reset for other users; no must-change flag | Fixed: owner sets a temporary password; user must choose their own before using anything else; old sessions end | `admin-ext.js` reset route, `server.js` auth check, `tests/password-reset-test.js` (8 checks) |
| Email hold bypassed for multiple recipients or cc | Fixed: every To, Cc and Bcc address is checked | `contact-context.js` guardMailer, `tests/contact-hold-recipients-test.js` |
| Proposal follow-ups marked "Sent" when a hold stopped them | Fixed (found this round): a held follow-up is cancelled with the reason, or stays Scheduled under the pause | `followups.js`, `tests/followup-hold-test.js` (4 checks) |
| Manual calls ignored a stop request (click-to-call and browser call) | Fixed (found this round): both routes now refuse with the reason | `calls2.js`, `tests/call-hold-test.js` (3 checks) |
| Lockout and private-IP trust edge cases | Not re-verified | `server.js` trust proxy |

## New items

- **CSP reports still arriving.** The live policy allows the Twilio script's CDN, but the browser reported it as blocked at 12:25 UTC today (138 reports since 2026-12-22). Check whether the Phone feature loads after a fresh sign-in.
- **Outlook sync (this session).** Reconnect is needed only for sending, deleting and read write-back (Mail.Send and Mail.ReadWrite grants). Read sync and notifications work without it.
- **Owner mailbox.** Built and live, but not connected. It shows only to the owner.
- **Unread tile.** Counts only customer, lead and other mail that is unread; internal notices are counted separately under Internal.
- **Test that was failing.** `tests/email-internal-alerts-test.js` expected an old lead rule. It now matches the lead rule and is in the chain.

## Follow-up and calling systems

- Follow-up tests (25 files: lead follow-ups, sequences, proposal follow-ups, speed-to-lead, call queue, call audio, live call cards): all pass.
- The 15-minute proposal follow-up runner was checked in code: weekend skip, business-day scheduling, sold/withdrawn/superseded cancel, automatic text off by default, no-consent text refused. The hold fix above is the one defect found.
- Calling: automatic calls refuse a stop request and an unreadable record; click-to-call and browser calls now do the same (fixed this round).
- Not verified live: no production sign-in was used, so the live follow-up queue and Twilio status were not read. They need an owner-run check after the next deploy.

## Open items, priority order

1. Live checks after deploy: sign in, confirm the Phone feature loads (CSP reports), and confirm a follow-up and a call work end to end. Nothing here has been deployed.
2. Connect your own mailbox and grant Mail.Send and Mail.ReadWrite if you want Outlook sending, deleting and read write-back.
3. Decide whether to keep "Lead inquiries" including outbound lead outreach.

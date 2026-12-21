# Full system audit, 2026-12-21

Scope: whole codebase (about 63k lines in `.js` and `.html`), read-only. Seven parallel reviews covered auth and roles, calls and webhooks, money, public site and uploads, data and deploy config, and CRM, projects and crew. Key findings were checked against the source. No code was changed and nothing was deployed by this audit. Admin HTML escaping was excluded because another session is reviewing it.

Baseline: `npm audit --omit=dev` reports 2 moderate, 0 high, 0 critical. Test suite on the current head (`54112f5`) passes, 13/13.

## Priority order

1. **Role gates bypassed or missing on write routes** (auth, CRM). Several write routes have no role check of their own, and the central gate is deny-list based for sales, staff and supervisor. Encoded ids may skip the gate entirely.
2. **Public proposal approval writes before the signer check** (public). Anyone with a proposal link can change the chosen option and stored total.
3. **Money posting errors** (money). A cost-correction crash when burden is on, and a $200 labor entry and $288 test labor that can recur.
4. **Backups and production config** (data). A fresh deploy can write unencrypted backups and skip off-site copies.
5. **Dependency and tidy-up items** (data).

## Prior defects (from the 2026-12-18 readiness audit)

| Defect | Status |
|---|---|
| Owner password change does not change sign-in | Fixed |
| `/api/admin/events` has no auth; ticket in query string | Still open |
| No password reset for other users; temp password field is text; no must-change flag | Still open |
| Lockout keyed to email+IP; owner exempt | Changed: owner no longer exempt; `isOwnerEmail` is dead code |
| `/api/admin/people` leaks emails and roles to lower roles | Fixed |
| Role policy duplicated in `server.js` and `roles.js` (they disagree on DELETE payments) | Still open |
| Test routes gated only by env var | Still open |
| CSRF check tests header presence, not value | Still open |
| JWT and trust-proxy edge cases; private IPs skip limits | Still open |
| `sched.js` lets sales and staff edit employee records (only pay fields gated) | Still open, confirmed |
| User delete leaves `mfa_factors` row (re-added user inherits enrollment) | Still open, confirmed |

## Confirmed in code (checked by reading)

- **Money: undeclared identifier.** `expenses.js:563,565` use bare `burden` instead of `'burden'`. Any cost correction throws when a burden rate is set. The adjustment rolls back, so no partial posting remains.
- **Public: proposal written before signer check.** `proposal-options.js:196-209` updates `selected_option_id` and `proposal_total` and then calls `next()`. The signer and agreement check in `server.js:182` returns 400, but the update has already committed. `LOCKED` does not cover Sent or Viewed proposals.
- **CRM: project PATCH accepts `contract_id` and `budget`** (`pm.js:186-191`). Only `link-contract` is owner-only (`pm.js:227`). `billing-handoff` then bills the linked contract's balance.
- **CRM: complaint customer acceptance** (`complaints.js:223-231`). The handler has no role check, and `accepted:true` resolves the complaint. Walkthrough acceptance is owner-only (`qc.js:172-173`).
- **CRM: employee edits** (`sched.js:119-128`). Only pay fields are gated. Name, phone, email, role, crew, skills, work days and day start/end are writable by lower roles, which changes dispatch availability.
- **Marketing: budget guard never fires** (`marketing-providers.js:905-911`). It reads `hit.campaignBudget` but the value is at `hit.campaign.campaignBudget`. A shared budget change goes through silently.
- **Email: multi-address holds bypassed** (`contact-context.js:143`). `to` is matched as one string, so a second recipient or a cc skips a stop-request hold.
- **Portal: sign-in links in email log** (`server.js:211`, `portal.js:84`). One-time tokens are stored in plaintext and returned to the customer by `/api/portal/me`.
- **Files: any signed-in role can download uploads** (`server.js:151`). Names are UUIDs, so guessing is impractical.
- **Backups: no production guard** (`server.js:12` checks only `JWT_SECRET`). `render.yaml` has no `BACKUP_KEY`. Without it, backups stay plaintext on the disk and the off-site step is skipped silently.
- **Dependency:** `semver@7.8.5` is in the advisory's vulnerable range (fix in 7.8.6). `yauzl@3.2.0` carries an off-by-one advisory. `multer@1.4.5-lts` has DoS advisories fixed only in 2.x (not in npm audit output; needs registry check).

## Likely (not yet reproduced)

- **Auth: encoded ids bypass the role gate.** `server.js:121` matches the raw path, and gate regexes use `\d+`. Express decodes `:id` after matching, so `/api/admin/invoices/%31/payment` may skip the gate. Routes such as the invoice payment, user delete and tax have no role check of their own. Needs a live request test on a local server.
- **Money: sales tax may be booked as revenue.** Invoice BC-2026-0001 (`$14,329.44`) was sent as one line with no tax split. `invoice-ledger.js:67` may post the full amount to revenue (`$937.44` overstated).
- **Money: labor burden posted without a recorded owner rate.** The reconciliation shows `$195.71` posted to cost. The default rate is 0 (`accounting-rates.js:7`), and the origin of 20% is not recorded in the code.
- **Money: recurring test labor.** `sched.js:404` posts labor for any approved time with no test-project check.
- **Money: duplicate pay runs and crew receipts.** Pay runs (`expenses.js:366-377`) have no idempotency key. Crew receipts (`sched.js:983-992`) skip duplicate checks.
- **Money: managers can post any journal entry** (`ledger.js:158-166`), with no second approver.
- **Money: invoice send accepts any address** (`invoices2.js:175-176`). Office staff can send an invoice and its W-9 to any address.
- **Calls: AI session stays unfinalized** when the status webhook is missed (`calls2.js:398`). `finalizeAi` never runs, so no transcript or summary is written, and listening to the call is blocked.
- **Calls: concurrent AI turns** (`calls2.js:872-926`) can overwrite message history and reset a handoff to `waiting`.
- **Calls: accept can start two staff legs** (`calls2.js:365-366`, `:560`). A second accept orphans the first leg.
- **Calls: hear stream can outlive a stop** (`call-audio.js:46`) if the stop races the `twPost`.
- **Proposals: reopen guard skipped for offline approvals** (`server.js:172`). Sales or staff can reopen a Record-approval proposal and delete it, which leaves a dangling contract.
- **Contracts: second contract for a converted proposal** (`server.js:188`).
- **Marketing: duplicate ad groups on retry** (`marketing-providers.js:978-1016`). Ads are paused, so there is no spend.
- **Scale: unbounded lists** (leads, estimates, customers, work-queue summary). Responses will slow as data grows.

## Lower risk

- Calls: caller-chosen agent number gated only on `NODE_ENV` (`calls2.js:227`); webhook signatures have no timestamp, so requests can be replayed; press-1 fallback regex misses `/outbound-press` (`calls2.js:73`).
- Calls: owner's personal phone appears in a code comment (`calls2.js:63`) and an admin placeholder (`admin.js:4960`). `public/` is served without auth, so the placeholder is public if the file is fetched.
- Money: manual payments not rounded to cents (`admin-ext.js:203,229`); void reverses linked entries one sync late (`invoice-ledger.js:47-49`); `approveTime` not atomic (`sched.js:404-406`).
- Public: CSP allows jsDelivr (a known script gadget) and lacks `default-src`/`form-action`; quote form outside the intake rate limit and its duplicate check confirms prior requests (`intake.js:191,209`); insurance policy numbers on the public proposal route (`server.js:181`); crew PIN lockout can be triggered by anyone who knows a number (`sched.js:529-545`); PDF upload check misses obfuscated keys (`filecheck.js:27`).
- Data: raw `e.message` on several 500 responses (`command.js:197`, `leadstage.js:347`, `server.js:220-223`, others); token encryption key falls back to empty string outside production (`m365.js:25`); backup key uses plain SHA-256 (`backupcrypto.js:7-9`); off-site backups never pruned; `.dockerignore` excludes only `.env`; `/health` shows version and backup age to anyone (`ops.js:261`); no CI gate before `autoDeploy` (`render.yaml:11`).
- Ops: runbook says `DISABLE_SCHEDULER=1` stops automation, but about 15 timers ignore that flag (`appointment-confirm.js:49`, `expenses.js:493`, and others), so a restored copy can still write rows.
- `buildintel.zip` (tracked in git) contains `src/credentials.js` (76 lines, no long secret-like literals, appears to be a credential-type list) and `.env.example`. Remove from the repo if not needed.

## Checked and fine (summary)

- SQL: every interpolated identifier is allowlisted; values are bound.
- Static serving is limited to `public/`; upload paths use `basename` and a registry check.
- Stripe and Postmark webhooks verify signatures; Twilio webhooks verify on every route; TwiML values are escaped.
- Stream and ticket tokens are single-use and expire.
- Ledger entries balance; database triggers block edits to posted entries.
- Marketing spend and send actions are owner-only with state checks.
- Public XSS: stored and URL-derived data is escaped on public pages; no `eval` or `document.write`.
- Session cookie is HttpOnly, SameSite=Lax, Secure on HTTPS; MFA challenges are single-use.

## Owner decisions needed

1. Burden rate: confirm 20% and the date it was set, or set it to 0 and reverse the `$195.71` posting.
2. Invoice BC-2026-0001: confirm whether the `$937.44` tax is revenue or liability.
3. Role matrix: decide whether sales, staff and supervisor should be able to edit employee records, change project contract and budget, and accept complaints. The default should be owner or manager.
4. Backups: set `BACKUP_KEY` on the production host and confirm off-site backups are encrypted.
5. Proposal link: decide whether a proposal link should be able to change the chosen option (recommend no).

## Not reviewed in full

- `marketing-providers.js` lines 130–370 and 660–740; `work-engine.js`; the `expenses.js` chain after `createBill`; `bank.js`, `bids.js`, `crew-units.js`, `job-cost.js`, `task-costs.js`, `receipt-read.js`, `expense-review.js`.
- `public/admin` HTML escaping (other session).
- Live Render environment settings, live `JWT_SECRET`, live `BACKUP_KEY`, and live log retention.
- `npm audit` against the registry (the `multer` item needs it).

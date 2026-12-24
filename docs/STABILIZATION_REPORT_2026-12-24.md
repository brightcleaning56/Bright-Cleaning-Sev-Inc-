# Stabilization report, 2026-12-24 (first pass)

Status: **Production NOT approved.** This is the first pass of the stabilization brief. It covers the inventory, a defect register with the audit items re-checked against the code, and a QA matrix that shows what is verified and what is not. Nothing here has been deployed. Checked-out head: `b6876bd` (deploy branch, revert of the fork's `882dce5` and `b427ea4`). Live build before the revert: `8bf27bde12f2`; after the revert: `e586204d5612` (the approved build).

## 1. System inventory

| Area | Size (from the repo) | Notes |
|---|---|---|
| Server modules (`*.js` at root) | about 110 files | Express + better-sqlite3. Key modules: `server.js`, `roles.js`, `work-engine.js`, `workqueue.js`, `lead-conversion.js`, `expenses.js`, `pm.js`, `complaints.js`, `sched.js`, `proposal-options.js`, `marketing*.js`, `call-*.js`, `payments.js`, `postmark.js`, `backupb2.js` |
| Admin UI | `public/admin/admin.js` 9,133 lines, `index.html` | One IIFE. Work Center, Calls, Email, Customers, Projects, Contracts, Ledger, Marketing |
| Routes | about 731 route registrations | Counted by pattern; not every route has a test |
| Tests | 208 files in `tests/` | Chain runs through `package.json` `test` (`run-chain.js`) |
| Docs | about 50 files in `docs/` | Audit history in `AUDIT_FULL_2026-12-21.md`, `INCOMPLETE_WORK_2026-12-18.md`, `OWNER_ACTION_LIST.md`, `MASTER_REQUIREMENTS_AUDIT.md` |

Canonical sources of truth (from code):
- **Lead**: `leads` plus `lead_activity`. Conversion writes to `customers`, `estimates`, `contracts`, `projects` through `lead-conversion.js`.
- **Customer**: `customers`, matched by `match_key` (email, then company, then phone). Conversion matches by email only when company also matches.
- **Task**: `customer_issues`, with `work_items` and `work_item_events` for history.
- **Call**: `calls`. A call-linked task carries `callback_issue_id`.
- **Estimate or proposal**: `estimates` with `selected_option_id` and `proposal_total`.
- **Project and contract**: `projects` (`contract_id`), `contracts` (signature status).
- **Money**: ledger tables through `ops`/`expenses.js`.

## 2. Defect register

Severity: **S1** blocks money, data or access. **S2** breaks a workflow. **S3** UX or clarity. Status is from reading the code at `b6876bd`; **no runtime test was run for these in this pass**.

| ID | Sev | Area | Finding | Status | Owner |
|---|---|---|---|---|---|
| D-01 | S1 | Public proposal | The 12-21 audit said the option and total were written before the signer check. The current code checks signer and agreement first and only then writes (`proposal-options.js`, respond route). | **Stale.** Fixed in code. Needs a runtime test. | Dev |
| D-02 | S1 | Money | The 12-21 audit said `burden` was a bare identifier in `expenses.js:563,565`. The current `burdenAdjust` uses `burdenPct(db)` and no bare identifier was found. | **Stale.** Needs a test that a correction with burden set does not throw. | Dev |
| D-03 | S1 | CRM | Project `contract_id` edits were open to lower roles. Current code returns 403 unless the role is owner. Budget is owner or manager. | **Stale.** Fixed in code. | Dev |
| D-04 | S1 | Quality | Complaint `accepted:true` was open to any role. Current code returns 403 unless owner. | **Stale.** Fixed in code. | Dev |
| D-05 | S2 | CRM | Employee edits: identity fields (name, phone, email, role) are allowed for owner, manager and staff. Pay fields are owner-or-manager by `roles.js`. | **Open, needs a business decision.** Staff may edit identity fields; the 12-21 audit called this a defect. Confirm intent with the owner before changing. | Owner decision, then dev |
| D-06 | S2 | Auth | `/api/admin/events` has no auth; ticket in query string (from 12-18 audit). | **Open.** Not re-checked in this pass. | Dev |
| D-07 | S2 | Auth | Role policy duplicated in `server.js` and `roles.js`; they disagree on DELETE payments (from 12-18 audit). | **Open.** Not re-checked. | Dev |
| D-08 | S2 | Users | Deleting a user leaves an `mfa_factors` row, so a re-added user inherits enrollment (from 12-18 audit). | **Open, confirmed earlier.** | Dev |
| D-09 | S2 | Fork commits | `882dce5` and `b427ea4` (reopen and closed-call follow-up behavior) were on the deploy branch without owner approval and went live. | **Reverted** on the deploy branch (`b6876bd`). The reopen-date question is still open. | Owner decision |
| D-10 | S2 | Popup gaps | Five Work Center gaps (history for all types, email for leads and customers, owner change for tasks, next action for tasks, call outcome for call tasks). | **Built on `popup-gaps-fix` (`e196b4f`), not merged.** Backend tests pass. Browser test partial. | Owner review |
| D-11 | S3 | Popup | Four different popups for queue item types. Consolidation is a separate project. | **Deferred** by owner brief. | Owner |
| D-12 | S3 | Test hygiene | Test runs leave `bc-test-*` temp folders (16 found earlier); disk has about 7 GB free. | **Open.** | Dev |

Items from the 12-18 and 12-21 audits that are still marked open were carried over, not re-verified. Do not treat them as current until re-checked.

## 3. UI and UX refinement (first pass, not verified in browser)

- Work Center: one order of tabs (Summary, History, Email, Notes, Next action) is in place for all queue types after the `popup-gaps-fix` work. Not reviewed on tablet or phone.
- Call tasks: the outcome select is required on completion. Confirmed by source test only.
- Not done: responsive checks on desktop, tablet and mobile widths; review of the sidebar (kept as the brief requires).

## 4. Integration status

| Service | Status | Evidence |
|---|---|---|
| Live health | `brightclean.net/api/health` reports build `8bf27bde12f2` before the revert; it should now report `e586204d5612`. Recheck after deploy. | Checked earlier this session |
| Email (Postmark) | Code present (`postmark.js`). Live send not tested here. | No evidence in this pass |
| Phone and SMS (Twilio) | Phone controls disabled until `PHONE_CONTROLS_ENABLED=true` on a test deployment. SMS blocked by carrier error 30034 per owner notes. | `OWNER_ACTION_LIST.md`, memory notes |
| Payments | Code present (`payments.js`). Not tested against a provider here. | No evidence in this pass |
| Google Ads | Sync fails with USER_PERMISSION_DENIED; needs a developer token at Standard access (owner action). | `INCOMPLETE_WORK_2026-12-18.md` |
| Meta | Not set up (owner blocker). | `INCOMPLETE_WORK_2026-12-18.md` |
| Backups (B2) | Code present (`backupb2.js`). Restore runbook in `docs/RESTORE_RUNBOOK.md`. Not exercised in this pass. | No evidence in this pass |

## 5. QA test matrix (what is verified now)

| Module | Scenario | Result | Evidence |
|---|---|---|---|
| Full test chain (`run-chain.js`) on `b6876bd` | All suites | **PASS** | `scratchpad/chain-revert.log` ends with `CHAIN PASSED` |
| Conversion (lead to customer, contract, project) | Unsigned contract, retry, sign, confirm, no duplicates | **PASS** (local browser) | Earlier this session, evidence in that run |
| Conversion | Shared email with different company | **PASS** (backend test) | `tests/lead-conversion-test.js` scenario 10 |
| Call-linked task | Completing with note alone is refused | **PASS** (backend test) | `tests/popup-gaps-test.js`, on `popup-gaps-fix` |
| Task schedule | Date and time kept; bad time refused | **PASS** (backend test) | `tests/popup-gaps-test.js` |
| Task reassign | Recorded as `reassigned` event | **PASS** (backend test and local browser) | `popup-gaps-test.js`; browser History tab |
| Proposal approve with bad signer | No write before refusal | **Not run** | Code read only (D-01) |
| Expense correction with burden set | No throw | **Not run** | Code read only (D-02) |
| Project contract_id by staff | 403 | **Not run** | Code read only (D-03) |
| Complaint accept by staff | 403 | **Not run** | Code read only (D-04) |
| Employee identity edit by staff | Expected per owner decision | **Not run; decision open** | D-05 |
| Email send from customer or task popup | Provider response | **Not run** | Not built to browser level |
| Call-outcome rule through UI | Refused without outcome | **Not run through UI** | Backend only |
| Responsive layouts | Desktop, tablet, phone | **Not run** | — |
| Backup restore | Restore from B2 | **Not run** | — |

Every PASS above names its evidence. Rows marked **Not run** are not passes.

## 6. Production readiness

- Production is **not approved**. The owner withheld approval until the popup fixes are verified.
- The deploy branch now holds the approved build `e586204d5612` plus the revert.
- Blocking items before any approval: run the test rows marked Not run; decide D-05 and the reopen-date question; merge `popup-gaps-fix` only after browser verification of email send and call outcome in the UI.

## 7. Outstanding risk register

1. The 12-21 audit is partly stale. Several "confirmed" defects are already fixed in code. Any new readiness decision must be based on runtime tests, not on that audit alone.
2. Role policy is still duplicated in two files (D-07). A future edit could reopen a gate.
3. The fork's commits reached the deploy branch without approval. Process gap: the deploy branch needs a review gate before push.
4. Browser evidence for the popup fixes is partial.
5. Backup restore has not been exercised in this pass.
6. Disk space is limited and test runs leave temp folders (D-12).

## 8. Final release recommendation

**Do not release.** Current state: approved build live; popup gaps unmerged; no new runtime evidence for the audit items beyond the passing test chain. Re-evaluate after the Not-run rows in section 5 are tested with evidence and the owner has decided D-05 and the reopen-date question.

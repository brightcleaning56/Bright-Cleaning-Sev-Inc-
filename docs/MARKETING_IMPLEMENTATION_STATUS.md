# Marketing & Growth — implementation status

Branch: `feature/marketing-module`, created from `0ba0471` (the commit live origin was at when this work started).
Not pushed. Live build (`claude/bright-cleaning-rebuild-nt1y6e`) is unchanged.

## Baseline finding
The handoff's `Integrated Source` ZIP and its `BASELINE_BRIGHTCLEAN_SOURCE.zip` are an older snapshot of the app.
They lack about 40 files that are live (expense review, receipt reading, crew receipts, recurring bills and their tests),
and `expenses.js` differs by about 785 lines. Do not build from them. Build from `0ba0471`.

## Status by gate (from `00_DEVELOPER_EXECUTION_ORDER.md`)

| Gate | Status | What is true now |
|---|---|---|
| 0 Baseline | Done | Branch from `0ba0471`. Full suite passes before and after. |
| 1 Data model | Done (additive) | `marketing-schema.sql` creates 7 `marketing_*` tables. No existing table is changed. `marketing_events.lead_id` is `ON DELETE SET NULL` so audit events survive a lead delete. |
| 2 Backend | Done for the MVP routes | Owner/manager/staff rules in `server.js` `ROLE_RULES`. Input validated server-side. Spend import is all-or-nothing and idempotent. Audit rows written. |
| 3 Intake attribution | Done | Wired: public bid form (`/api/bids`) and contact form (`/api/inquiries`). First touch is kept, latest touch moves, every touch is appended. Declined consent records nothing. Duplicate-review path does not attach (by design). Phone intake (`calls2.js`), external lead webhook (`integrations.js`) and customer portal request (`portal.js`) are wired too. |
| 4 Lifecycle feedback | Done | Wired: `contract_created` (create-contract route), `payment_received` (manual payment and Stripe). Joins resolve lead through estimate → contract → project → invoice. Unresolved chains are stored with no lead and shown only to the owner. Also wired: proposal sent, approved and declined; lead lost and qualified; project completed; invoice issued; refund issued. Estimate creation is not a lifecycle event. |
| 5 UI | Partial | 12 screens in the nav. 6 are wired to the API (dashboard, campaigns, attribution, content, ROI spend and leads, settings). 6 say **Not built yet** and show no numbers (studio, keywords, publishing, Google Ads, Meta Ads, local SEO). The demo-data fallback is removed. Uses the cookie session and CSRF header. **Not done:** a nav link from the admin shell (the page is at `/admin/marketing`). |
| 6 Providers | Not started | No OAuth, no sync, no publishing, no webhooks. Needs owner-side app approvals first. |
| 7 Finance / ROI | Built, paid basis | Revenue is cash received; gross profit is revenue minus recorded job cost; ROI shows once a campaign has spend and payments. The accountant still needs to confirm the definitions. |
| 8 Release | Not started | No staging deploy, no user acceptance, no rollback drill for this module. |

## Verified (local, real server on a temporary database)
- `tests/marketing-test.js`: 24/24. Covers owner/manager/staff access, the status and budget rules, public-form attribution (first and latest touch, declined consent, malformed input), spend import (idempotent, refuses partial batches), lifecycle joins and duplicate delivery, lead-delete behaviour, and that the public events endpoint is gone.
- Full `npm test`: exit 0 (321/321 in `run-tests.js`, plus the chained suites, including the new marketing suite).
- `tests/ai-test.js` 22/22, `tests/ui-tests.js` 101/101.
- Browser, local only: all 12 screens render with no JavaScript errors, using fixture data injected in the page. The public contact form gets the attribution hidden field from a campaign URL.
- Not verified in a browser: a real signed-in admin session on the marketing page. Owner and manager accounts require MFA, and I did not enroll MFA on the test server.

## Decisions the owner or counsel must make
1. **Consent and tracking.** Attribution uses UTM parameters and a campaign ID from the page URL. No click IDs (gclid, fbclid) are read or stored. Visitors with Do Not Track are not tracked. Whether a consent banner is required, and what it covers, needs counsel. The server records `consent_state='unknown'` until a consent source exists. Owner chose to keep this as it is until counsel answers (2026-12-09).
2. **Retention.** Attribution and touchpoints are deleted with the lead (`ON DELETE CASCADE`). Lifecycle events are kept with no lead. Owner chose 12 months (2026-12-09): visit records (touchpoints, and a lead's first and latest campaign) are deleted after 12 months without a visit. Leads and lifecycle events are kept. Reports stop counting a lead once its visit record is deleted.
3. **"Qualified lead".** Defined as a lead status of Site Walkthrough, Proposal in Progress, Proposal Sent or Won. Owner approved this definition on 2026-12-08.
4. **Attribution model and window.** First touch is shown on reports; latest touch is kept alongside it. Owner set the window to 30 days (2026-12-09): a campaign's first touch counts only if it was seen within 30 days before the lead came in. Otherwise the page where the lead was submitted is used. Undated first touches are not used.
5. **Revenue and profit definitions.** Accounting owns these. Owner chose (2026-12-09): revenue is cash received on invoices. Gross profit is revenue minus job costs recorded on the projects. ROI shows once a campaign has spend and payments. The accountant still needs to confirm these.
6. **Activation.** Activating a campaign changes only Bright Clean's internal status. No ad account is touched, because no provider is connected.

## Known limits in this build
- A visitor's first touch in an earlier session is kept only in that browser's session storage. A lead created in a later session gets the touch from the page it was submitted on, unless the first touch was in the same session.
- The marketing page is served only to signed-in admins. A signed-out visitor sees a plain 401 page, not a sign-in redirect.
- The owner-only spend import needs provider record IDs, so spend can only be entered from exports that include them.

## Deployment and rollback
- Deploy to staging first. Run the migration on a copy of the production database and check lead, estimate, contract, invoice and ledger counts are unchanged.
- The migration only creates new tables. Rollback: revert the commit and drop the `marketing_*` tables. No existing data is changed, and no existing table is altered.
- Per the notes in this repo, Render deploys from `claude/bright-cleaning-rebuild-nt1y6e`. Confirm the Render branch setting before pushing this branch.

## Source-package update (AI Autopilot workspace)
The current ZIP has been updated after the baseline notes above:
- Added an **AI Autopilot** workspace and navigation entry.
- Added live readiness overview and a supervised marketing-record audit.
- Work items go in the existing `marketing_jobs` table. A run creates a task for a recommendation only when no queued or running task of that type exists and none of that type was completed or dismissed in the last 7 days. Open tasks whose condition has cleared are set to `resolved`. Complete/dismiss actions and audit logging are included.
- The workspace clearly labels external execution as disabled until provider authorization and owner approval exist.
- Added `docs/AUTONOMOUS_MARKETING_ROADMAP.md` describing the full target operating model and production gates.

This is an additive source change. It does not mean the full autonomous marketing roadmap is complete. In particular, generative AI content/image production, market-data discovery, provider OAuth and publishing, email automation, complete lead lifecycle attribution, financial reconciliation, staging deployment and UAT remain separate work.

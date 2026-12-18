# Incomplete work inventory, 2026-12-18

Consolidated from `OWNER_ACTION_LIST.md`, `MARKETING_IMPLEMENTATION_STATUS.md`, `LOCAL_SEO_SETUP.md`,
`PRODUCTION_READINESS_AUDIT_2026-11-18.md`, `BUSINESS_PLAN.md`, `AUDIT_REGISTER_2026-11-21.md` and the admin UI.
Each item is marked by what blocks it. Items marked **verified** were checked against code or the live site on
2026-12-18. Items marked **from doc** are taken from a status document and were not re-checked.

## A. The four named Marketing items (not shown anywhere yet)

| Item | Status | What is missing |
|---|---|---|
| Map view (Local SEO / service areas) | Not built | Needs a map key or a mapping provider. Owner choice and billing. |
| Keyword rankings from a provider | Not built | Needs a rank or search-data provider. Search Console is the free option but needs Google steps (below). |
| Local SEO revenue | Not built | Needs (1) location tags on leads and (2) a Google Business Profile or Search Console connection for the source data. Revenue by location can be built from existing lead, project and invoice data once tagging exists. |
| Location-page indexing | Not built | Needs the Google Search Console connector. Location pages are static files in `public/service-areas/` (count can be done without Google). |

Blocking owner steps (from `LOCAL_SEO_SETUP.md`): create the Google Cloud project and OAuth client, confirm the
Search Console property (domain or URL prefix), apply for Business Profile API access (Google can take days), and set
`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` in Render. The connector code is not written yet.

Buildable now without an account: the page count of `public/service-areas/`, a location tag on leads, and
revenue by location from the existing ledger. None of these show a number until a source is connected, and the
screens must keep saying so.

## B. Marketing module (from doc)

- Studio, Publishing, Google Ads, Meta Ads screens: "Not built yet", no numbers shown (`MARKETING_IMPLEMENTATION_STATUS.md`, gate 5).
- Providers (gate 6): no OAuth, sync, publishing or webhooks. Needs owner app approvals.
- Google Ads sync fails with USER_PERMISSION_DENIED; account 4628114894 needs a developer token at Standard access and, if under an MCC, `GOOGLE_ADS_LOGIN_CUSTOMER_ID` (owner, OWNER_ACTION_LIST "Google Ads sync failing").
- Marketing release gate 8: no staging deploy, no acceptance test, no rollback drill.
- Admin nav has no link to `/admin/marketing`.
- Sending outreach, AI provider for drafts, prospect data source, voice vendor: owner decisions.

## C. Calls, email and phone (partly verified)

- **Verified 2026-12-18:** inbound calls answered (21 of 21, none fell back); Twilio account active; the automatic callback sweep was enabled but had nothing to dial. Fixed in `5f726e9` (missed callers matching a lead now join the sweep).
- **Owner step:** lower the automatic callback daily limit to 3 (currently 25).
- **Owner step:** Caller ID "Scam Likely". Register the company name as CNAM in the Twilio console.
- **Owner step:** real call tests (audio, Take Over, Listen, hand-back) need a yes for each test call.
- **Owner step:** Twilio texts. The OWNER list says the account was inactive on 2026-12-06 and texts fail. Confirm in Twilio console.
- **Owner step:** Microsoft 365 inbox app registration. Customer auto-replies stay idle until it is connected.
- **Owner decision:** 18 callback tasks; 11 closed 2026-12-18, 6 open for a person to call back.
- **Owner decision:** global email pause (built, off) and wording for real-estate and property-management emails.

## D. Production readiness (from doc, 2026-11-18 audit)

- Upload malware scanning: `filecheck.js` is not a virus scanner. (`clamav-test.js` exists; confirm whether ClamAV is live.)
- Backup restore: unproven. Needs `BACKUP_KEY` from owner (must match the key the backups were encrypted with).
- Zero-downtime deploys: intermittent 502 after some deploys, cause not diagnosed.
  - Checked 2026-12-18: the server code has no process exit path; uncaught errors are only recorded (monitoring.js). Live sampling caught a 502 followed by uptime reset to 38 seconds, so the process is restarting outside the app code, most likely a platform restart or memory limit on the starter plan. Needs the Render Logs and Metrics for the restart times (owner account, view only).
- Crew phone test (`CREW_PHONE_TEST.md`): one real phone with a crew member, owner-run.
- Operator console: Render service not created (owner step, `render-operator.yaml`).
- Test company copy (`render-staging.yaml`): not created (owner step).
- Uptime monitor: owner to create an external check on `/api/health`.
- Anthropic API key in Render is rejected; AI stays off until a new key is pasted (owner step, `OWNER_ACTION_LIST` decided 2026-12-03). Balance check also listed on 2026-12-01.

## E. Business plan items not built (from doc)

- Residential subscriptions: extra-visit price approved 2026-11-21, but nothing is billed until a price is set on a subscription (owner step per subscription).
- Office pricing by frequency: not built (`BUSINESS_PLAN.md`).
- Insurance directory and expiry alerts: not built. Insurance on file: none (owner, OWNER list item 7).
- Workforce: live payroll provider and GPS not built. GPS needs a privacy review first.
- Consolidated portfolio billing: not built (milestone billing is per project).
- Accounting: live bank feed, multiple companies, card and loan feeds, employee portal submission (by design, deferred, `ACCOUNTING_SPEC.md`).

## F. Owner decisions and access (from OWNER_ACTION_LIST)

- Counsel review of the terms and privacy wording (`TERMS_DRAFT_FOR_COUNSEL.md`, `COUNSEL_REVIEW_PRIVACY.md`). Required before the first paying customer.
- Insurance and legal quotes for the software budget.
- Labor and margin starting values: confirm on the Labor assumptions page.
- Rate card placeholders for unit requests (Touch-up $120, Move-in $180, Move-out $220): real figures needed.
- Route ordering address service: keep manual, or choose a lookup service and cost.
- Receipt inbox option (Option 1 forwarding rule, or a shared mailbox) and whether unknown senders are accepted.
- Invoice BC-2026-0001 (Cutler / Goldfinch, $14,329.44): reissue with the tax breakdown, or keep.
- GROK BOT API key: keep or revoke.
- Test records on the live site (customers "TEST…", a $1.79M "house" contract, P-2026-1022, ZZ TEST project, QC-2026-1001): reply which to delete or archive. Nothing deleted without yes.
- Public website photos: 12 still shown; confirm cleared for public use.
- Test account `ericd567@icloud.com` is Inspector on live: confirm it stays.
- Two customers left Active: "Eric Moore" (info@compass.com) and "Cutler Construction". Set Inactive?
- Automated follow-up to josh.wallace@robinsmorton.com (Nov 11): keep the proposal follow-up rule on, or off.
- Pricing learned from proposals: not built, needs approved pricing rules.

## G. Buildable now by the system team (no owner step)

These are real defects or gaps in the admin. Each still needs a check in the browser before it is called done.

1. **Today's work: RESOLVED 2026-12-18** (`9e598c4`, `1d3fa80`). The owner filter now drives the tabs, KPIs and "other departments" links, as well as the list.
2. **Numbers across screens: checked 2026-12-18, no code fault found.** Collected 10,194.96 matches on Command Center, Reports and the invoice sum. Active contracts 4 and 4. Billed 10,074 on Reports and the ledger. Leads use the same definition; Command Center counts 30 days and Reports counts the calendar month. Gross profit has three definitions: estimate (11,689.44, Reports executive), booked P&L (8,878.34 year to date, ledger), and job actuals (none recorded). **Owner decision:** which one "Gross profit" should mean on each screen. Also: December collected (10,194.96) is higher than December billed (10,074); confirm whether that is sales tax.
3. **Units page: largely RESOLVED on live 2026-12-18.** The "Floor Floor" header is gone ("Floor 2", or "No floor"). Checklists read "No checklist items on this job" rather than 0/0. **Still open (data, owner decision):** all 37 units have blank area, and room names are mixed ("1", "1Bedroom"). Checklists need defining for the touch-up and move-in job type.
4. **Projects:** a "(copy)" duplicate and a truncated name ("es Moines Christian High School"). Data fix needs owner yes. *From doc.*
  - Checked 2026-12-18: the name is cut in the stored data, not by the display. Estimate 12 and project 6 both read "es Moines Christian High School (DMCS)"; the copies (estimate 15, project 7) start with "Des". No code path shortens names. Fix: rename estimate 12 and project 6 to "Des Moines Christian High School (DMCS)" (a live edit, needs your yes).
5. **Cleaning scopes:** near-duplicate items. Data fix needs owner yes. *From doc.*
6. **Goldfinch inspections:** QC-2026-1003 and QC-2026-1005 are both signed passed. Owner decides which stays. *From doc.*
7. **Projects not linked to their property: diagnosed 2026-12-18. No code change needed; the matcher is working.** `property-link.js` links only on an exact address match for the same customer, and never guesses. BRICKTOWNE (id 11): its customer has no property at all, so a property record must be created (owner). Goldfinch "(copy)" (id 10): the copy has site 515 Railroad Ave, but the customer's only property is 3404 Ingersoll Ave, so the copy's site address is wrong (owner to correct). Both are live data changes that need your yes.
8. **Unit request screens: viewed 2026-12-18, render correctly** (project Units tab, Unit requests card: list, Touch-up / Move-in / Move-out, unit and building condition, price button). Not submitted; no test request was created. The rate values are still the owner's to confirm (item 6).
9. **Crew member panel upcoming jobs: code fixed 2026-12-18** (live build `828665baab06`). The panel read a week key the dispatch board no longer returns, so it was always empty. It now reads visits. No visits exist from today onward on live yet, so it cannot be seen with real data until jobs are scheduled.
10. **Marketing nav link: exists, RESOLVED 2026-12-18.** `#navMarketing` is shown to owner and manager; it sits in a collapsed menu group.
11. **Automatic callback duplicates:** the new code stops repeats for new calls. Older tasks were closed by hand on 2026-12-18.
12. **AI out of credit: RESOLVED 2026-12-18** (`87a9f54`, live build `d1966efb1d62`). A credit or key refusal is recorded and the Command Center shows AI as Paused with the fix; the next successful call clears it. The Command Center showed On because no refusal had been recorded yet.

## H. By design, deferred (not incomplete)

Live bank feed, multiple companies, incremental sync, card and loan feeds, employee portal submission, reading
receipt photos with AI (the receipt reading now runs in code; the expense plan doc is out of date), and the
full autonomous marketing roadmap (`AUTONOMOUS_MARKETING_ROADMAP.md`).

## What to do first

1. Owner decisions in section F, especially counsel review, the test-record deletions, and the invoice reissue. These block the most work.
2. Owner account steps in sections A, B and C (Google Cloud project, Search Console, Business Profile access, Twilio console, Microsoft 365 app registration, Anthropic key). These unlock the four Marketing items.
3. Buildable items in section G, starting with 1 (Today's work) and 3 (Units page), after a browser check.

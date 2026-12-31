# Owner action list

Items that need the owner before the system can move forward. Everything else is built and tested locally and listed in git history.
Last updated: 2026-12-29.

## Email Phase 3, 2026-12-31 (owner decisions and steps)

- **Bounce link fix is live (build e2258d90016f).** Outlook non-delivery notices mark the matching sent email Bounced and suppress that address. Checked live 2026-12-31: the earlier test email (out-877) now shows Bounced.
- **Live test records: done 2026-12-31.** out-877 and out-878 (to bounce-test@example.invalid) are hidden in the system only; their copies stay in Outlook Sent Items. The notice in-7020 was moved to Outlook Deleted Items (restorable there). The notice in-7012 never appeared in the list, so nothing was removed for it.
- **Restart during sync: done 2026-12-31.** brightclean-web was restarted from the Render dashboard (Restart service). It came back on the same build with no errors; inbox and total counts were unchanged, and sync resumed with no error. The offline test (f7c2883) covers a sync stopped partway.
- **Test mail delivered.** The Phase 3 test email reached ericd567@icloud.com. Deleting it in Bright Clean hid it only in the system; that inbox copy is not removed.
## Today, 2026-12-29 (what needs you; the assistant keeps working on everything else)

Live build 3d0e5d85f2ee (health OK, 0 errors in the last hour). Pushed today: email workspace (intent, work counts, appointment proposals, "Email work" card) and the admin toast and email-history fixes.

1. **Reconnect Outlook. DONE 2026-12-30:** the owner reports Outlook is connected and working. The assistant did not verify the live connection state.
2. **Connect your own mailbox** and grant Mail.Send and Mail.ReadWrite if you want Outlook sending and write-back.
3. **Check on live in your browser:** insurance certificate badge (add a test record, see the badge, remove it); extra-visit billing left blank bills nothing; the Email work card on the Email Center.
4. **Phone feature.** The browser security policy still logs blocked-script reports from some visitors' browsers (Twilio on the admin page, Google analytics on public pages). The assistant checked both load in the owner's Chrome. If you want them chased, say which browser you use on the admin page.
5. **Decisions recorded today:** Lead outreach stays on. The proposal list stays visible to everyone who can open the queue.
6. **Proposal call-in items still open from earlier:** the "TEST - Waco Place" proposal (keep or delete), and the rate card and insurance placeholders (send real figures).
7. **Release policy.** Commits are made and tested locally. Pushes to live still wait for your yes, so the assistant will batch finished, tested work and ask you once per batch.

## AI, email and calls, 2026-12-17 (owner decisions and steps)

- **Automatic callbacks: lower the daily limit to 3.** Set it in the admin's Automatic callbacks card and save. The system cannot change this value itself. Vendor outreach has its own limit and is off.
- **Caller ID "Scam Likely".** Register the company name as the caller name (CNAM) for the company number in the Twilio Console, check the number's spam status, and keep the limit low until it clears. The code sends no name, so the console is the only fix.
- **Global email pause: built, off.** Turn on only if outgoing email must stop for everyone. Set `CONTACT_EMAIL_PAUSE` to `1` in Render. Check that Render applies the change on save, and that held mail is dropped, not queued.
- **Email wording for real estate and property management.** The system recognises both types, but still uses the existing wording. Approve the wording before any email goes to them.
- **Company web research.** On for new business leads only (not people, not leads older than 7 days, once per company). Set `AI_COMPANY_RESEARCH=off` to stop it. Each search costs extra; check the cost on the Anthropic bill.
- **Test lead deletions (479, 480, 481).** Still waiting for your explicit yes.
- **Real call tests** (audio, Take Over, Listen, hand-back). Not run. Each test call needs your yes.

## Access and retention decisions, 2026-12-10 (live, owner to confirm)

- **Visit records after 12 months.** Visit details (landing page, referrer, content, term) are cleared after 12 months without a visit, as decided on 2026-12-09. A lead that became a project keeps its campaign link, so campaign cost and revenue still match. Leads without a project are deleted as before. **Owner step:** send this to counsel with the privacy notice (see "Counsel review" under "Needs your decision or access").
- **Pricebook prices.** Supervisors and inspectors see pricebook items without unit prices. Owner, manager, office staff and sales keep prices. **Owner step:** reply "show prices to supervisors" if you want that changed; nothing else is needed.
- **New crew link.** Only owner or manager can make a new crew link, since it signs the person out on every phone. The button is hidden from supervisors.

## Marketing prospects, 2026-12-07 (owner decisions still open)

- **Built and live (build 614133e8a14e, dc524e9):** researched prospects with owner approval, outreach text that must be approved before use (no prices), and "Add to lead list" (owner only). A new lead is saved as origin `manual`, so automatic emails do not go to it. Nothing is sent from the marketing module.
- **Sending outreach is not built.** Needs your decision on: consent and do-not-contact rules, TCPA and CAN-SPAM wording, and whether a person sends each email by hand.
- **AI provider for marketing drafts.** Not chosen. Needs your choice and billing.
- **Google Ads and Meta Ads accounts.** Connections are not set up. See the Google marketing section above for the Google steps.
- **Prospect data source.** Prospects are entered by hand. Say whether to use a list source and which one.
- **Voice vendor.** Not chosen. Phone outreach stays off until then. Twilio is also inactive (see the item above).
- **Pricing learned from proposals.** Not built. Needs your approved pricing rules first.

## Google Ads sync failing, found 2026-12-03

- The live sync returns "The caller does not have permission [USER_PERMISSION_DENIED]" and has never completed (last sync: none). The Google Ads account 4628114894 is connected, but no manager (MCC) account is set, and the developer token may only have test access.
- Owner steps: (1) confirm the developer token access level in the Google Ads API Center; apply for Standard access if it is still Test (see item 3 under Google marketing); (2) if the Bright Clean account is managed under an MCC, set the manager account ID in Render as the environment variable GOOGLE_ADS_LOGIN_CUSTOMER_ID (there is no Marketing settings field for it). No code change is needed.

## Decided 2026-12-03 (owner said: take care of these)

- **Proposal visibility: restricted (kept).** Proposals on the work queue are owner and manager only, like invoices. Live since 2026-11-22.
- **TEST - Waco Place proposal: removed.** It was hard-deleted from live on 2026-11-22 (id 17). The older "keep or remove" line is closed.
- **Overdue leads, calls and sent emails: left alone.** Nothing closed, per owner. Someone else is handling them.
- **Render ANTHROPIC_API_KEY: still needs the owner.** The current key is rejected. Paste a new key in the Render dashboard (Environment tab of the brightclean service). AI stays off until then.
- **BACKUP_KEY for the restore test: still needs the owner.** It must be the same key the backups were encrypted with, so it cannot be generated here.

## Google marketing, 2026-12-03 (owner-only steps)

1. **Google Business Profile.** Create or claim the Bright Clean profile in your Google account, with the Des Moines address and service area, and add the site link. Only you can sign in to it.
2. **Google Ads conversion.** In Google Analytics, open the property (G-KXN0JFWZ8G), mark the `generate_lead` event as a key event, then link the Google Ads account. The site sends `generate_lead` when a quote, contact, bid or career form succeeds (form name only, no field values). Import it in Ads as the conversion goal.
3. **Google Ads Standard access.** Not submitted. Apply only when you decide to; it is a separate application.
4. **Support email on the consent screen.** Still your Gmail address. Switch to info@brightclean.net only after Google Workspace (a Google Group) is set up.
5. **Privacy wording.** Counsel review of the Google Analytics disclosure in the privacy notice (see "Counsel review" under "Needs your decision or access").

## Status, 2026-12-01 (live build 00e01045b4b0, code at 230881d)

**Done and live since 2026-11-25**
- Invoices: "Waiting for review" gate before send; History per invoice (who did what, send status, copied emails, W-9); due date 30 days from creation, carried to month end; W-9 on every email; other billing emails copied on.
- Invoice lines come from the proposal's chosen option (units, price per unit, window cleaning). Sales tax is on its own line, so amount plus tax equals the contract balance.
- Owner or manager can override a draft (amount, tax, due date, lines) with a required reason. Review is cleared so it is checked again before sending.
- A voided invoice no longer blocks a new draft.
- Unit requests: pick units on a project's Units tab; price per unit from the rate card; one project per request; client approves at `/unit-approve/<token>`, or staff record phone, email or owner approval. The property page links to each project's requests.
- Change orders: a contract price change (signed or not) takes effect only after client approval (link, or staff-recorded phone, email or owner). Sent invoices are not changed. Owner or manager only. Client page at `/change-order/<token>`.
- Units: click a unit for who did the work, what was done, what is left, photos, history and inspections.
- Public website: the 20 Goldfinch Lofts job photos are hidden (not deleted), on the owner's yes, 2026-12-01.

**Owner decisions needed**
1. **Invoice BC-2026-0001** (Cutler Construction, Goldfinch Lofts, $14,329.44) was sent to peter.rettig@roerscompanies.com with one line and no tax split. The proposal is $13,392.00 plus 7% tax ($937.44), which makes $14,329.44. Reply "reissue" to void it and send a corrected invoice with the breakdown, or "keep". Either way, the customer gets an email. Nothing is changed until you say so.
2. **GROK BOT API key** sends daily batches of leads (about 8:03 and 8:08 AM), some counted as repeats. Keep or revoke it under Settings → Integrations.
3. **Automated emails with the wrong label or recipient.** The Email Center labels mail to info@brightclean.net as "Customer". "Job approved" and "Dispatched" emails went to crew members (Daniel Sailee, Ivan Grigsby) and to a test address. Confirm the recipients are right, and say whether to fix the labels.
4. **Test records on the live site.** Customers ("TEST…", "testcompany"), a $1,792,683.69 "house" contract under Bright Cleaning, proposal P-2026-1022 ("TEST - delete after crew receipt test"), ZZ TEST project, contracts and subscription, and a test inspection (QC-2026-1001). Reply with which to delete and which to archive. Nothing is deleted without your yes.
5. **Other photos on the public website.** 12 photos are still shown (Des Moines and other projects). Confirm they are cleared for public use.
6. **Rate card values** for unit requests are still placeholders (Touch-up $120, Move-in $180, Move-out $220, with unit and build surcharges). Send the real figures.
7. **Insurance.** No company policies or subcontractor certificates are on file. Add them under Insurance.
8. **Anthropic credit.** AI triage and reply drafts stop when the balance runs out. Add credit under Plans & Billing.
9. **Test account ericd567@icloud.com** is Inspector on live. Confirm it should stay.

**Still open (build or verify)**
- Not yet clicked through in a browser: the unit request screens, the property "Request work" button, the change-order card, the override form, and the client approval pages. Those were checked by the server test chain and API smoke tests only.
- Projects are not yet linked to their property when created.
- Detail panels: jobs, inspections, complaints and leads already have them; a crew member panel was added 2026-12-03 (status, contact, hours and cost this month, upcoming jobs; Message and Edit). Message and Edit were clicked through on live 2026-12-03; the upcoming-jobs list still needs a check with real data.
- Numbers that disagree across screens: Command Center, Today's work, Reports, Invoices, Accounting (collected, leads, active contracts, gross profit).
- Today's work shows "Nothing here right now" while its side card shows 13 overdue items.
- Project data: a "(copy)" duplicate and a truncated name ("es Moines Christian High School").
- Units page: "Floor Floor" header and inconsistent area values. Every checklist reads 0/0.
- Cleaning scopes: near-duplicate items.
- Intermittent 502s after some deploys. The cause is not diagnosed.
- Owner portal live check.
- 79 unlinked photos: not re-checked.
- Duplicate Goldfinch inspections (QC-2026-1003 and QC-2026-1005 are both signed as passed). Decide which stays.
- Lead page: already in the workstation layout (step bar, snapshot, related records, More actions). Clicked through on live 2026-12-04: Log activity, Assign and Save follow-up all saved (checked on a test lead, now deleted). Command Center layout: not yet reviewed.

## Needs your decision or access (new, from the software plan)

1. **Operator console: create the Render service.** Use New > Blueprint with `render-operator.yaml`, then enter its secrets (`OPS_ADMIN_EMAIL`, `OPS_PASSWORD_HASH`, `OPS_TOTP_SECRET`, `OPS_ALERT_EMAIL`, `FROM_EMAIL`, `POSTMARK_TOKEN`). Send the address back so it can be checked. Until then the operator console is not running.
2. **Test company copy (Test Cleaning Co).** Create it with `render-staging.yaml` under a new service name, and enter its settings from its `env.txt`. The dry run passed locally; this is the first real check on a separate copy.
3. **Extra-visit price. APPROVED 2026-11-21 by the owner: "prices for extra visit is good".** Nothing is billed for extra visits until a price is set on a subscription; the default stays blank. **Original item:** Set the price per visit above a subscription's monthly allowance, or leave it blank so nothing is billed extra. The plan has no figure. Extra visits count every non-cancelled visit for the customer in the month.
4. **Counsel review.** Send `docs/TERMS_DRAFT_FOR_COUNSEL.md` to counsel. Every bracketed value needs a decision. Required before the first paying customer.
5. **Insurance and legal quotes.** Get quotes for general liability and a legal retainer. The software budget uses placeholders ($200 a month insurance, $300 a month legal, $4,000 one-time counsel) until these come in.
6. **Uptime monitor.** Create a free external monitor (for example UptimeRobot) that checks https://brightclean.net/api/health every five minutes. Point a second check at the operator console once it is running.
7. **Pricing per company. Approved 2026-11-15.** Each company enters its own pricebook, labor rates and margins. Bright Clean’s prices are never copied into another company. **Done 2026-11-19:** all 38 unpriced items on the live Cleaning scopes page now have prices (draft table approved by the owner; any can be changed on that page). Items marked as estimates with no market source should be checked first.
8. **Labor and margin starting values. Approved 2026-11-15.** The starting values (0 wage, 20% burden, 30% minimum margin) stay for Bright Clean until you change them. **Still to do:** confirm or change them on the live Labor assumptions page (you save the page; that also confirms it). New company copies stay blocked from quoting until they save their own.
9. **Crew phone test.** Run `docs/CREW_PHONE_TEST.md` on one real phone with a crew member before any pilot.
10. **Route ordering address service.** Plan: keep manual ordering until phase 2. Confirm, or pick a lookup service and its cost.
11. **Receipt inbox: what to set up (2026-11-26).** The system can read a mailbox through Microsoft 365 (Outlook), and the Command Center says the inbox still needs an app registration. Steps, in order:
    - a. Make the app registration in the Microsoft 365 admin center (Mail.Read permission, the same one the inbox already uses). Put the app's values in Render as the Microsoft 365 settings.
    - b. Decide where receipts arrive. Option 1 (quickest): a mail rule in your own Outlook that forwards receipt emails to the system, so no new address. Option 2: a shared mailbox such as `receipts@` on your domain, which needs an admin to grant the app access to that one mailbox.
    - c. Tell me which option, and send the mailbox address. I'll build the intake: attachments are saved as held items for you to review, nothing becomes a bill or is approved automatically, and each attachment is limited to PDF and photo types under 20 MB.
    - d. Whether an email from an unknown sender should be accepted. Default: accepted into the review list only, never posted.

## Still open from earlier (unchanged)

- **AI lead triage. Working again 2026-11-25** (drafts regenerated on live). The earlier credit problem is not blocking now. Keep an eye on the Anthropic balance in Plans & Billing; if the balance runs out, triage stops again.
- **GROK BOT lead key** sent five leads on 2026-11-13 and is still active. Confirm the leads are real, then keep or revoke the key.
- **QC-1001 and QC-1002 are overdue.** Approve the corrective-cleaning visits, and approve the customer reply for QC-1001. QC-1002 is linked to a ZZ TEST customer and needs the real customer.
- **Two customers left Active on purpose:** "Eric Moore" (info@compass.com) and "Cutler Construction". Set them Inactive?
- **Twilio account is not active, so texts and phone calls fail.** A test text to 469-267-8472 on 2026-12-06 was rejected by Twilio: the account is not active (Twilio status 4). Log in to Twilio, check the account status and billing, and fix it. Then send a test text from the admin to confirm.
- **Microsoft 365 inbox: connected.** Checked live 2026-12-31: the mailbox is connected and syncing (no sync error). Nothing needed unless it disconnects.
- **Customer auto-replies are on but idle until the inbox is connected.** The switch "Reply to existing customers' emails automatically" is on (set 2026-12-06). It only acts on new mail the inbox sync reads, and the Microsoft 365 connection is not configured yet, so no replies go out. Finish the app registration above and connect the inbox in Settings. Until then nothing is sent.
- **Overdue follow-ups:** "Call back Danielle Kelly" (due Nov 11) is done (see below). "Call back TEST" (due Nov 5) was a test record and was closed on 2026-11-19 with the other test records.
- **Automated follow-up email to a customer.** On Nov 11 the system emailed josh.wallace@robinsmorton.com a follow-up on the Terrell proposal ($291,652.56). The proposal follow-up rule is on in Settings. Keep it on, or turn it off?
- **Danielle Kelly calls. DONE 2026-11-19 (owner approved).** The overdue "Call back Danielle Kelly" task (FUP-1012) is marked Resolved. The call-back request on lead #49 ("Daniel Sailee", number 515-778-5860) is cleared, so automatic callbacks to that number have stopped. Whether it is the same person as Danielle Kelly is still unconfirmed.
- **Blueprint upload limit.** The Goldfinch Lofts drawing set is 128 MB; uploads are capped at 30 MB. Split the PDF into sets, or approve raising the cap for drawings.
- **Window access.** Confirm with the architect whether exterior glass is done from ladders or a lift.
- **Onboarding gate (employees).** New employees added from 2026-11-16 and anyone whose checklist has started cannot be assigned until required items are done. Confirm the rule, and confirm with counsel which items the background check applies to.
- **ADP payroll file.** Send the company code, the file-number format, and whether you run RUN or Workforce Now.

## Done since the last list (2026-11-15)

- Insurance directory with expiry badges and 30-day expiry emails to the owner.
- Overtime (1.5x past 40 hours a week) in the quote labor model.
- Extra-visit billing in the monthly bill run, blank price by default.
- Price book import from Bright Clean's prices is off unless explicitly enabled.
- Quote gate for new company copies until labor and margins are saved.
- Operator console (read-only) with a registry, health and build checks, and alerts.
- Company setup script: settings, checklist, and an optional registry entry.
- Public status page at /status.html.
- Decisions recorded in the software plan: pilot path, pilot offer, value prices, support budget, route ordering manual until phase 2, consolidated billing in phase 2.

## Verify after the next deploy

- Insurance page: add a test certificate, see the badge, then remove it (use a test record first).
- Extra-visit billing: leave the price blank and confirm nothing extra is billed.
- Status page at /status.html shows "All systems running".

## Competitive gaps (from the business plan)

1. **Direct QuickBooks Online sync.** Needs an Intuit developer account and an app review. Until then, import the CSV files into QuickBooks and test with the bookkeeper first.
2. **Payroll provider.** Choose the payroll provider the first customers use.
3. **Reviews and references.** Ask each pilot company for a reference and a review after its first month. Approve the wording first.

## From the 2026-11-18 audit

Source: `docs/audit/13-15-portal-security-infra.md`. Items 1 to 4 need your access or a decision. Items 5 and 6 are known risks that are accepted for now.

1. **External uptime monitor (F-15.5, must fix before launch).** Create a free external monitor (for example UptimeRobot) that checks `https://brightclean.net/api/health` every five minutes, and alerts you by text or a second email address that is not the one the app sends from. The app's own alerts are email-only and go silent if SMTP fails. The health endpoint returns 503 when the database check fails, but it does not report a stale backup, so the monitor will not notice a missed backup. Add a check on the backup age in the monitor if the provider allows it, or check the `backup-offsite` rows in System health each morning until then.
2. **Test one alert end to end (F-15.5).** Force a failure you can see (for example, pause the monitor's target in a test copy, or let the monitor fire once on a test URL), confirm the alert reaches your phone or second inbox, and write the date in the notes of this item. Do not send test email to customers.
3. **Confirm the Render restart and deploy settings (F-15.7, F-15.9).** In the Render dashboard, confirm what Render does when the health check fails on a running instance, and whether `autoDeploy` should stay on. Note the answers here. Do not change the blueprint without a rollback test on a staging service.
   - **Answer from Render's public docs (checked 2026-11-19, not yet confirmed in the dashboard):** a running instance that fails checks for 15 seconds stops receiving traffic while other healthy instances keep serving; after 60 consecutive seconds of failure Render restarts it. Health check passes on a 2xx or 3xx response within 5 seconds. For a new deploy that keeps failing for 15 minutes, Render cancels the deploy, keeps the old version running, and marks the deploy failed. Sources: https://render.com/docs/health-checks and https://render.com/articles/how-render-handles-deploy-failures.md. One Render community thread and one Render article report that a failing deploy still went live, so check the service's Events log after the next deploy before relying on this.
   - **Rollback:** https://render.com/docs/rollbacks says rollback reuses the target deploy's build, start command, health check path and environment variables, and does not revert the database or disk data. A third-party guide says rollback turns auto-deploy off, which is not confirmed here; check the dashboard before any rollback.
   - **autoDeploy:** leave on. Changing the blueprint needs a rollback test on a staging service first.
   - **Read in the Render dashboard on 2026-11-21:** Auto-Deploy is "On Commit" (left on). Health check path is `/api/health`. The Events log shows every deploy from 2026-11-20 14:31 to 2026-11-21 01:37 as "started" then "live"; none failed. The live build is `257d109` at that point. Render's own docs (above) still describe the failed-deploy behaviour; no failed deploy has been seen to confirm it.
4. **Owner-run restore drill (F-15.3, must fix before launch).** Follow `docs/RESTORE_RUNBOOK.md` on a separate instance with a recent real B2 backup, then fill in the results log in that file. The decrypt and integrity checks in older notes do not count as a drill. The drill is not passed until the results log says so.
5. **Customers that share one email (F-13.4). CLOSED 2026-11-19.** Checked on the live system: 111 customers and every contact, no email belongs to more than one customer record, and the duplicate-review queue is empty. Nothing to merge. The portal rule (refuse sign-in when an email matches more than one customer record) stays in place for any future duplicate.
6. **Admin sign-in token (corrected 2026-11-23).** The token is in an HttpOnly, SameSite=Lax cookie, so page scripts cannot read it. An old copy in the browser's localStorage is only cleared, never written. The public proposal page still reads that old key and should be cleaned up (see the 2026-11-23 audit notes).
7. **Content security policy (corrected 2026-11-23).** The policy is enforced on the live site (the response header is Content-Security-Policy, not report-only). The earlier report-only note is out of date.

## From the 2026-11-22 work-queue review

1. **Maintenance records (decision needed).** Equipment and facility upkeep (vans, vacuums, machines with service dates) can join the work queue once records exist. Reply "build" or "leave out". Nothing is built until you choose.
2. **Test records on the live site (decided: keep).** The "Eric Moore test" conversation stays. Nothing is deleted. The "TEST - Waco Place final clean (options)" proposal is still open for a decision: keep it or remove it yourself.
3. **Proposal visibility (decision needed).** Proposals show on the queue to everyone who can open it, with names and projects but no prices. Invoices are owner and manager only. Reply "keep" or "restrict proposals too".
4. **Live AI call-extract error (open).** `/api/admin/ai/calls/extract` returned HTTP 502 on the live site. It predates this work and has not been diagnosed. Check the Render logs for that route, or ask for it to be looked at.
5. **Staff and inspector sign-in checks (done 2026-11-22, local).** Role refusals pass on the local test server. An inspector could not finish two-step sign-in; fixed in `ddf4215` (roles.js). Live was checked for build fingerprint only. Create one real inspector test account on live yourself, sign in once, and confirm it works.

## Recheck, 2026-11-22 (after the last deploy, build 419607acf14a)

1. **New proposal price options (deployed in c329e5b).** A new proposal now shows Price options and saves them with the proposal. Check on live: open New proposal, add an option with two lines, save, reopen the proposal and confirm the breakdown. The save path is checked on the server only, not clicked through in a browser yet.
2. **Inspector account (not created).** Create ericd567@icloud.com with role Inspector in Settings → Users & Access. You type the password. Then tell me so I can confirm sign-in.
3. **Still open decisions:** maintenance records (build or leave out), proposal visibility (keep or restrict), and whether to remove the "TEST - Waco Place" proposal on live.
4. **Not clicked through in a browser yet:** estimate assign and follow-up buttons on the work queue, and conversation actions. Their rules are covered by the test suite, but not the buttons.

## Status, 2026-11-22 (build f248a79be125 live)

1. **Inspector account (created by owner).** ericd567@icloud.com, role Inspector, is on the live list. Owner to sign in once and confirm quality opens and invoices are refused.
2. **AI extract error: cause found.** The Anthropic account has no credit left ("credit balance is too low"). Add credits under Plans & Billing in Anthropic. The app code is fine.
3. **TEST - Waco Place proposal removed from live (id 17).** Hard delete, owner request.
4. **Proposals on the work queue are owner and manager only**, like invoices. Sales staff no longer see the proposal queue. Say if sales should keep it.
5. **Maintenance records built.** Add the first vans, vacuums and machines under Maintenance on the work queue (Add equipment). Mark each one serviced when done; the next due date moves on by its interval.
6. **Decision for you:** a customer text that still needs a reply stays under "Needs reply" even after someone clicks Waiting. The follow-up date is kept. Say if Waiting should move it out of "Needs reply".
7. **Browser-checked on the local test site:** proposal assign, follow-up date and waiting; conversation assign, follow-up date, waiting, close and reopen; maintenance add and mark serviced.

## Update, 2026-11-22 (build 000715d0b2b7 live)

- **Waiting on a customer text (decided: yes).** Waiting moves the conversation out of Needs reply, into Waiting. A new message from the customer after the wait was set brings it back to Needs reply.
- **New estimate price options.** The Price options box now sits above "What the customer sees", so it is easy to find on a new proposal. If the page looks old, do a hard refresh (Ctrl+Shift+R).

## Production readiness list, 2026-11-22 (build a2fb7f11c5ed live)

Checked: full server test chain (passes), admin UI tests 94/94, undefined-name check on all backend and front-end scripts (clean), every admin screen loads on live with no script errors, live health shows no errors in the last hour, no TODO or FIXME markers in the code. Test calls (9) and test sent emails (26) are closed on live.

Owner decisions and actions still needed:
1. Inspector sign-in: sign in once with ericd567@icloud.com and confirm quality opens and invoices are refused.
2. Anthropic credits: add credits under Plans & Billing. This clears the AI extract error and the "Bright Clean error: http 502" alert emails.
3. Maintenance: send the real vans, vacuums and machines with service intervals, and they go on the list.
4. Open real work (not closed, needs your decision): 168 overdue leads, 52 calls, 353 sent emails awaiting a reply (19 days old at most). Say which to close, and whether closing leads should mark them lost.
5. Twilio support ticket #30436964 is open in the browser. Check whether it is still needed.
6. From the security audit (see items above): the uptime monitor, the restore drill and the script policy stay as listed in this file.

## Money and access fixes, 2026-11-23 (build 95f69a3761dd live)

Fixed and live: card payments include sales tax; sales and supervisor no longer see invoice, payment, collected or outstanding figures, or project costs; only owner and manager can hand a project to billing; invoices with payments cannot be voided; one balance rule (tax and credit notes) across Command Center, reminders, overdue list and AI summary; drafts no longer block each other's send; a project bills only what is left on its contract; monthly repeats keep the day; a failed issue follow-up no longer hangs; a waiver is saved only after the email goes out; a bad invoice amount is refused. The admin page shows a Reload banner when a newer version is live (reload each open tab once after this update).

Owner actions:
1. Sign in as owner once, then try to save an invoice amount of "abc" or a negative number. It should be refused with a clear message.
2. Confirm which account ericd567@icloud.com is. The owner list above names it as the inspector account, but it signs in with the sales role now. Say which role it should have.
3. The sales test account (ericd567@icloud.com, sales role) stays as it is for now. Say when you want it removed.

## Decisions taken (best option), 2026-11-23

- Major dependency upgrades (Express 5, multer 2, better-sqlite3 13, jsdom 31, dotenv 18, bcryptjs 3, express-rate-limit 8): stay on current versions for now. Planned separately with a full test pass.
- Overdue leads, calls and sent emails awaiting a reply: left open. Nothing closed without the owner.
- Twilio support ticket #30436964: kept open.
- Account ericd567@icloud.com: changed to Inspector on live, 2026-11-23, by the owner's yes (was Sales). The owner can check it by signing in as that user.

## Status check, 2026-11-23

- Off-site backup: verified. The app log shows a daily upload to the backup bucket after every local backup (status ok, latest 2026-11-23 04:33 UTC). The BACKUP_* settings are present in Render (values not read here).
- Two-step sign-in on the owner account: on (verified from the account settings API).
- Restore test: still open. It needs the BACKUP_KEY value from Render, which only the owner can supply or run. Steps: download the newest backup from Settings > Backups, decrypt it with that key into a temporary folder, open it, and confirm invoices and customers are there. Tell the assistant the result.
- Two-step sign-in secrets are not encrypted at rest. Decision: not changed, because the backups are already encrypted and encrypting with the JWT secret would lock owners out if that secret is rotated.

## Status, 2026-11-25 (lead reply drafts)

- **Lead reply drafts fixed and checked.** Leads from our own lead feeds are now written as outreach, not as a request the person sent in. No draft thanks them for interest or names where the contact came from. Build `a47f5dd` on the deploy branch; tests pass (96/96). Triage also retries an unparseable AI reply once.
- **All 157 saved drafts checked on live.** Only lead 346 matches the wording check, and that is correct: she wrote to us through the contact form.
- **Nothing has been sent.** Each draft still needs your approval before it goes to the lead.
- **Lead 4 (1730 Boulevard Avenue, return cleaning, archived).** The draft addresses the contact as "Eric." Check that is right before anyone sends it.
- **Stray local branch `prod-security-merge`** in the working copy. Tell the assistant whether to delete it.

## Status, 2026-11-26 (Phase 3 receipt reading)

- **Built and deployed (`71e724a`, `712c728`).** On an expense bill with a receipt photo or PDF, a Read receipt button asks the AI for the vendor, date, total, tax and lines. The reading shows under the bill as a suggestion. It never changes the bill, and a total that does not match the bill is flagged. Tests pass (suite 96/96, admin UI 97/97).
- **Not yet clicked through on live.** Live has one expense bill and it has no receipt. Testing needs a real or test receipt attached to a bill, which sends that file to the AI service. Say yes to test it, and say which bill to use.
- **Crew link.** `https://brightclean.net/crew.html` has no crew member's token, so it always shows "This link is not valid." Each crew member needs their own `/crew/<token>` link, copied from the Employees screen. Done 2026-11-26: the bare page `/crew.html` now opens the phone and PIN sign-in (`c890a6c`, checked live).

## Status check, 2026-11-23 (later)

- Inbound phone greeting: verified by the owner on a live call. Callers hear "Thank you for calling Bright Cleaning Sev Inc." before the office phone rings or a voicemail is taken (build 7984f0c77823).
- Restarts: the two short restarts came from Render auto-deploys of this branch, not crashes. Memory on the service stayed around 10-20% of the 512 MB limit over 12 hours (Render Metrics).
- Open for the owner: the restore test (needs BACKUP_KEY), and a check that TWILIO_GREETING on Render does not repeat the company name (the code now says it first).

## Status, 2026-12-05 (deep bug hunt)

- **Fixed and pushed (`631e82a`, suite 330/330, live not yet confirmed).** An invoice can no longer be created as Overdue; the contract cap now counts the invoice's own tax; monthly work orders keep the last day of the month (Jan 31 gives Feb 28); a visit that is Done or In progress cannot be skipped.
- **Verified but not changed: these need your decision.** Each is a policy choice, so the fix depends on what you want:
  1. Supervisors can read and change the pricebook (scopes). The role text says "No pricing". Should supervisors lose pricebook access?
  2. Top search shows proposal totals to supervisors. Should amounts be hidden for them, or search denied to them?
  3. The customer profile shows proposals and contracts to supervisors. Should it?
  4. Supervisors can record a unit approval, and that creates an invoice. Should only owner and manager do that?
  5. Editing a sent contract's value keeps the old signing link live, so a customer can sign the old link at the new value. Should a value change void the signature and send a new link?
  6. Offline approval of a proposal with several options contracts at the lowest option. Should the office have to pick the option first?
  7. Revising a proposal drops its pricing options. Should the revision copy them?
  8. The public bid form has no spam screen and no per-IP limit. Should it get the same protection as the inquiry form?
  9. Corrective cleaning can book a crew member who is on time off or already busy, and a complaint reinspection accepts any inspection. Should both be checked like normal scheduling?
  10. Admin sign-in checks the password saved in the app before the Render environment hash. After a password change in the app, rotating the Render hash does nothing. Which should win: the saved password or the Render hash?
  11. Payroll weekly close uses the UTC date, so a Sunday evening Central shift can fall into the next week. Should it use the business day, as the time report does?
- **Still unverified:** the human-sent email skip of the suppression list (it may be intended), and whether a won lead can still get automatic callbacks.

## Business Profile API access (parked 2026-12-13)
- Google quota for My Business Account Management API is 0 for bright-clean-operations; Connect is blocked.
- Application: "Apply for Google Business Profile API access" in the GBP API Support page. Not submitted.
- Blocker: the Business Profile must be verified and active for at least 60 days. Bright Cleaning Sev Inc shows "Verification required".
- Next: verify the profile, then come back and submit the application, then Connect once.

## Leads, follow-ups and sent mail (added 2026-12-16)
- **Sign in to the admin again.** The admin session ended, so the system cannot show the sent-mail summary or the reply count until you sign in at brightclean.net/admin.
- **Lead follow-ups:** should they keep waiting for your approval, or send automatically? Current setting: approval (nothing sends on its own).
- **Draft tone:** the drafts now copy your tone from sent mail. Say if you want the plain fixed text back.
- **Live test call:** the fork is ready to place one test call to 469-267-8472 to check that Listen works. It has not been placed; it needs your yes.

## Mail routing staff (added 2026-12-20)
- **Add the people who should own mail by role.** The staff list has only you (owner) and one inspector test account. Mail for sales, managers, office staff and general mail now suggests the owner because nobody holds those roles. Add the people in Settings > Users & Access with the right role (sales, manager, staff). Creating accounts is yours to do.
- **Check the test account.** "Test Account" (inspector) is still on the live staff list.
- **Phoenix Crystal Clear bills (checked 2026-12-20):** the "factura pendiente" and "factura nueva" emails are real vendor invoices sent through Square ($2,500 #000008 and $1,800 #000015, due 15 Dec 2026). They stay in the queue for finance. Pay or dispute them.
- **Project costs do not match the ledger:** the project tiles show $711.95 of recorded costs, but the ledger shows $1,195.66 of job costs since 1 Oct 2026 (direct labor $1,174.30, materials $21.36). Someone should check which is right before the margins are used.

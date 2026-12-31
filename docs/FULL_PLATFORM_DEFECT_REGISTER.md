# Full platform defect register (draft)

Carried forward from earlier audits. Each has an ID, status and evidence level. Nothing is fixed in this draft.

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-1 | Calls: recording consent | The consent answer dropdown defaults to "Customer consent received" with no stored answer. admin.js ~6234. | CODE | Open |
| C-2 | Calls: outcome | The outcome dropdown shows "Connected" when the stored outcome (e.g. "Dialing", "Answered") is not in its list. admin.js ~6126. Live sample call 227 is "Answered". | CODE; LIVE-READ of call 227 data | Open |
| C-3 | Calls: phone controls | Phone controls are enabled on the live site. | LIVE-READ (control status endpoint) | Open (owner decision) |
| C-4 | Calls: follow-up | "Set follow-up" sends two requests; the second can fail and leave a half-saved callback. admin.js ~6287. | CODE | Open |
| C-5 | Calls: transfer | Transfer adds the new number before removing the staff member; no rollback if removal fails. call-control.js. | CODE | Open |
| C-6 | Calls: controls documentation | call-control.js says controls are not verified on live calls, but they are enabled live. | CODE + LIVE-READ | Open (owner decision) |
| C-7 | Client messages / texts | Duplicate-text check stopped working once a text was delivered. FIXED in a801524 (test sms-duplicate-test.js). | CODE + TEST | Fixed locally and pushed; live not re-tested |
| E-1 | Email Center: delete | Tim Fung sent copy (osent-7060) remains listed; the server has no delete record for it. Cause not confirmed. | LIVE-READ + audit log | Open |
| E-2 | Email Center: delete | Delete success message did not correspond to the record shown. Logging added in 5a15c41/50004ec. | CODE + LIVE-READ | Partly addressed; live check pending |

## Confirmed in code only (not yet reproduced live)

- None beyond the items above.

## Found in the Communication Dashboard walkthrough (2026-12-31, read-only)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-8 | Command Center: Alerts & Attention | "Call next steps past due" row shows "undefined". The server puts call_next_steps_past_due at the top of attention, but the alert list reads it from attention.parts, which does not contain it. Live value is 1. | LIVE-READ: /api/admin/command-center?days=30 returns call_next_steps_past_due: 1; page shows "undefined". CODE: command.js:92, admin.js:1023 | Open |
| C-9 | Command Center: attention counts | The "Needs attention" KPI (272) and the Alerts list total (271) disagree. The KPI includes awaiting_approval (1); the alert list does not include it, and the list omits call_next_steps_past_due. Two separate sums of the same data. | LIVE-READ: attention.value 272 vs visible rows 264+6+0+1+0 = 271 (plus undefined). CODE: command.js:89-92 | Open |
| C-10 | Command Center: lead counts | "Leads not contacted (2+ days)" is 264, while "New Leads" in the same 30-day period is 203. The stale count is not period-limited; this is probably intended, but the label does not say so. | LIVE-READ; CODE not yet traced for the period filter | Decided by owner: keep all time. The label now says all time; no windowing. |
| C-11 | Command Center: Quality tile | "Autopilot: awaiting your decision" shows 3 on the page, while attention.parts.awaiting_approval is 1 in the API. Different sources; not yet traced. | LIVE-READ | Explained by code, not a bug: the Quality tile is Autopilot decisions (ops_actions needs_approval, 3); attention awaiting_approval is estimates needing approval (approvals.pendingCount, 1). Different metrics. Live numbers to confirm |

## Found in the Issues, Calls and Email Center controls pass (2026-12-31, read-only)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-12 | Email Center: Email Settings button | The button sets the location to #settings, which opens System Settings. No Email section is confirmed there, so the button may not reach email settings. | CODE: admin.js:7798; live target not opened | Needs check |
| C-13 | Issues: counters | The tabs show all-time totals ("Issues (2)", "Tasks (40)", "All items (43)") while the stat cards show open counts (8 open). The labels do not say which set is counted. | LIVE-READ: /api/admin/issues counts; CODE: issues.js:118 | Fixed: Issues tab counts are labelled as all time; the cards show open items. Live check pending |

## C-12 resolved (2026-12-31, read-only)

- Confirmed defect: the Email Center "Email Settings" button (admin.js:7798) opens System Settings at the General tab. Live tabs: General, Phone & Communication, AI Receptionist, Users & Access, Automation, Approval Rules, Integrations (API), Backups & Data, System health, Security. None is an email settings tab.
- The Outlook connection is managed by the separate Outlook button (admin.js:7794, openM365), not from Settings.
- Status: Open. Fix options for the owner's decision: point the button at the Outlook connection panel, or rename it to "System settings".

## Communication pass, remaining controls (2026-12-31, code trace)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-14 | Client messages: Automations drawer | "Automation settings" sets location to #settings, which opens the General tab, not the Automation tab. Same pattern as C-12. | CODE: admin.js:1394; tab list confirmed live | Needs check (may need a tab parameter) |
| C-15 | Command Center: Quick Actions | "Create Estimate" and "New Proposal" both call openEstimator(). Two labels, one action, no visible difference. | CODE: admin.js:1066 | Fixed: the duplicate New Proposal quick action is removed; Create Estimate remains |

## CRM pass (2026-12-31, read-only, Leads and Customers)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-16 | Leads: pipeline tiles | Pipeline tiles show "Won 0" while the API has 7 leads with status Won. The tiles may be limited to the selected period (Last 30 days). Not confirmed. | LIVE-READ: tiles vs /api/admin/leads (567 leads, Won 7); CODE not traced | Explained and labelled: KPI tiles follow the period picker (last 30 days by created date), the Sales Pipeline counts are all time. Pipeline heading now says so. Live check pending |
| C-17 | Customers: data hygiene | Live customer list includes test records: "TEST - delete after crew receipt te..." and "Owner test call (TEST)". No customer delete route exists, so these cannot be removed from the UI. | LIVE-READ; CODE: no DELETE route for /api/admin/customers | Owner decision |

No new defects found in the customer detail or lead conversion code reads. C-16 and C-17 still stand.

## Sales pass (2026-12-31)

No new defects confirmed. Checked and cleared:
- Contract tab counts exclude archived contracts (documented in code), so they are not a defect.
- Estimate PATCH cannot set Approved or Declined without the client's own decision.

## Operations pass (2026-12-31, read-only)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-18 | Documents: category tabs | The library has 430 files, but the tabs (Drawings 19, Specifications, Addenda, Finish schedules, Photos 405) add up to 424. The 6 files of kinds Other (2), Proposal (3) and Customer upload (1) have no tab of their own. They appear only under "All current" and by search. | LIVE-READ: /api/admin/docs/library kinds; page tabs | Fixed: added an Other tab for current files whose kind has no tab (proposals, customer uploads). Tabs now add up to every current file. Test: tests/admin-ui-fixes-test.js |
| C-19 | Quality: inspection tab label | The tab reads "All inspections (4)" while the page is about complaint cases (2 in the API). The count source is not confirmed. | LIVE-READ; API /api/admin/quality/complaints returns 2 | Explained by code: the tab counts inspections (qc), not complaints; complaints are a separate list. Live count to confirm |

## Finance pass (2026-12-31, read-only)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-20 | Command Center vs Invoices: outstanding receivable | The Command Center "Outstanding invoices" shows $546.00, but the invoice itself is owed $584.22 (the Invoices page and the Accounting overview). The Command Center query uses the amount before tax (command.js:137); the Invoices page includes tax_amount $38.22. The Command Center understates receivables by the tax. | LIVE-READ: invoice BC-2026-0003 amount 546, tax 38.22, balance 584.22; CODE: command.js:137 | Confirmed defect |
| C-21 | Accounting: basis labels | Accounting overview shows "Total revenue $10,074.00" (before tax) beside "Invoices outstanding $584.22" (with tax). The two use different bases on the same page. Labels do not say so. | LIVE-READ | Clarity (needs owner's basis decision) |
| C-22 | Invoices: test records | The live invoice list includes "TEST-SEND-0001" (Test Recipient, $25, void). Test data on the live site, as with C-17. | LIVE-READ | Owner decision |

## Reports pass (2026-12-31, read-only)

- C-20 extended (confirmed in code, not downloaded): the QuickBooks invoice export (admin-ext.js:411-420) writes Amount as the pre-tax amount and Balance as amount minus paid. Tax is left out, so the exported balance of BC-2026-0003 is 546.00, not the 584.22 owed. This goes to the accountant, so it matters more than the dashboard figure. Not downloaded, because downloads need your permission.
- C-21 extended (confirmed live): Profit & loss shows "Invoiced (revenue) $10,074.00" beside "Collected on those $10,194.96". Collected includes tax and invoiced does not, so collected exceeds invoiced on the same report.
- C-23 (needs a check): Reports "What the results suggest" reports "1 decided proposal, 100% won, 1.9 days on average"; the estimate table shows 9 Approved and 0 Declined over all time. The window used has not been traced.

## Marketing pass (2026-12-31, read-only)

Marketing is a separate page at /admin/marketing (marketing.js:344), not part of the main navigation. Owner and manager only (roles.js:150); budgets, approvals, spend, provider connections and content approval are owner only (roles.js:146).

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-24 | Marketing: attribution | Every CRM lead (567) is unattributed; attributed leads and qualified leads are both 0. Either attribution is not capturing source data, or nothing is linked yet. | LIVE-READ: /api/admin/marketing/summary (attributed 0, qualified 0, unattributed 567) | Explained by code: attribution reads UTM and campaign_id only (public/assets/attribution.js) and ignores gclid/fbclid by design. Google Ads auto-tagging uses gclid, so those leads stay unattributed unless the ads use UTM tags. Owner decision: add UTM tags to ads, or change the capture policy |
| C-25 | Marketing: Search Console | The Search Console connection shows "connected" but has never synced (last_sync_at null). Google Ads synced today. | LIVE-READ: /api/admin/marketing/connections | Explained by code, not a sync fault: Search Console is connect-only in this release (marketing-providers.js), and performance is read on demand. Owner decision: show it as connect-only instead of never synced |
| C-26 | Marketing: page window | The page opens on "Last 7 days" while the summary endpoint with no window returns all time, so figures on the page and in the API are not comparable without the same window. Labels do not show the window in the figure. | LIVE-READ | Explained by code: the overview defaults to Last 30 days with period chips (assets/marketing.js:39), and the ROI view is labelled All time on each figure. The 7-day default in the report was not found in code; confirm on the live page. |

## Settings and Administration pass (2026-12-31, read-only)

| ID | Area | Defect | Evidence | Status |
|---|---|---|---|---|
| C-27 | Activity log: history limit | The activity log shows "250 loaded" and the audit endpoint returns 250 events, while audit ids reach 11,708. Older entries cannot be reached from the page (no load-more or date range was seen). | LIVE-READ: /api/admin/audit-log returns 250; activity page "250 loaded"; CODE: server.js:161 | Fixed: activity log accepts before= paging (250 per page, max 1000) and a Load older events button. Test: tests/audit-log-paging-test.js. Live check pending |
| C-28 | Activity log: sign-ins | "Sign-ins today 0" while the owner signed in today. Sign-in events may not be recorded. | LIVE-READ | Fixed as a consequence of C-27: sign-ins were logged (action signed in) but fell outside the newest 250 shown, so the count was 0. Today counts now come from every event since midnight. Live check pending |
| C-29 | Backups | The newest backup is 2026-12-30 08:06 UTC, about 24 hours before this pass. The backup schedule was not checked. | LIVE-READ: /api/admin/backups (14 kept, encrypted) | Explained by code: the daily backup runs from the automation tick when the newest backup is 0.95 days old (ops.js:387). Newest backup 2026-12-30 08:06 UTC is one day old, so the next tick should create one. Live last_run check needed |

# Full platform test results (draft)

Only read-only evidence is recorded here so far. No test records were created, no messages sent, and no calls placed. A test is not PASS unless its complete behaviour was verified end to end.

## Completed read-only checks

| Check | Evidence | Result |
|---|---|---|
| Admin signed in and loads | Browser session as owner (earlier), health endpoint | Loads |
| Email Center list loads | GET /api/admin/email-center | HTTP 200, 1,849 rows at last count |
| Calls list loads | GET /api/admin/calls | HTTP 200, 227 call records, sample call 227 |
| Phone control status | GET /api/admin/calls/227/control | enabled: true |
| Mailbox identity | GET /api/admin/m365/status | Connected, Mail.ReadWrite granted, account on brightclean.net |
| Audit log readable | GET /api/admin/audit-log | Readable; entries as recorded |

## Not yet tested

Every control on the Communication Dashboard and Communication Center, page by page, with the required categories (loading, buttons, forms, dropdowns, search, tables, notifications, refresh, mobile, permissions). To be recorded as each page is read.

## Communication Dashboard and Communication Center: read-only walkthrough (2026-12-31)

Method: signed-in Chrome tab on brightclean.net/admin, page text and control lists read with JavaScript; GET requests only. No button was clicked, no record created, no message sent, no call placed.

| Page (view id) | Loads | Visible controls | Traced to code | Live data checked | Result |
|---|---|---|---|---|---|
| Command Center (overview) | Yes, no console errors | 132 | Partly: KPIs, alerts, communications card, Quick Add menu | GET command-center?days=30 (200) | Loads. Defects C-8, C-9; C-10, C-11 need checks |
| Calls (calls) | Yes | 81 | Partly: Log call, dial pad, tabs (queue/all/voicemail/history), filters, search | GET /api/admin/calls (200, 227 rows) | Loads. Approve/Reject controls on the page not yet traced |
| Client messages (clientmsgs) | Yes | 40+ | Not yet | Counts on page: 6 customer, 0 lead, 2 unread, 3 needs reply | Loads; controls not yet traced |
| Email Center (emails) | Yes | 40+ | Earlier passes (see defect register) | Counts on page: 1845 all, 1583 sent, 22 failed, 4 scheduled | Loads; earlier delete work covered |

Not yet walked: Issues (issues), Compose/New message forms, Templates, Automations, Email Settings, block-address form, Voicemail playback, AI call approvals, the Command Center "New" menu and Quick Add destinations. No submit or send was performed for any of these.

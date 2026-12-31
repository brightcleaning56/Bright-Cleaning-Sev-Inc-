# Full platform API and database audit (draft)

Read-only so far. Routes and tables come from source code; live reads are noted.

## Communication routes (from code)

| Area | Route | File | Notes |
|---|---|---|---|
| Calls list | GET /api/admin/calls | suite.js:96 | Live: HTTP 200 |
| Call detail | GET /api/admin/calls/:id/detail | calls2.js:249 | Not yet live-read |
| Call update | PATCH /api/admin/calls/:id | suite.js:130 | Guarded for calls on the work queue |
| Call work actions | POST /api/admin/calls/:id/work | workqueue.js:721 | complete, wait, schedule, cancel, reopen, do_not_call |
| Recording consent | GET/POST /api/admin/calls/:id/recording-consent | calls2.js:793-812 | Evidence required (3-300 chars) |
| Recording start/stop | POST /api/admin/calls/:id/recording/{start,stop} | calls2.js:820-838 | Refused when a block applies |
| Phone controls | GET/POST /api/admin/calls/:id/control | calls2.js:1391-1412 | Live: enabled |
| Text send | POST /api/admin/messages/sms | followups.js:280 | Duplicate rule fixed (C-7) |
| Email delete | POST /api/admin/email-center/:key/delete | emailcenter.js:295 | Logged per request (5a15c41) |
| Mailbox status | GET /api/admin/m365/status | m365.js:330 | Live: connected |
| Audit log | GET /api/admin/audit-log | server.js:161 | Last 250 rows |

## Tables (from code)

| Table | Defined in | Used by |
|---|---|---|
| calls | suite.js and calls2.js migrations | Calls |
| call_recording_consent, call_consent_history, contact_consent | recording-consent.js | Consent |
| call_control_log | call-control.js | Phone controls |
| sms_messages | followups.js:20 | Texts |
| email_log, inbox_messages, sent_messages, email_deleted | emailcenter.js, m365.js | Email Center |
| audit_log | server.js | All audited actions |

## Not yet verified

Database writes for each control; timestamps; employee ownership; the Twilio and Microsoft Graph responses for each action (only tested with mocks in the test chain).

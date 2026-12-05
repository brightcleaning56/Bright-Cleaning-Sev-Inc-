# Marketing Autopilot update — implementation notes

## Added in this source package
- New **AI Autopilot** navigation item and workspace.
- Live readiness metrics from the existing CRM, campaigns, content, attribution and provider-connection tables.
- `POST /api/admin/marketing/autopilot/run` analyzes current records and creates idempotent action items in the existing `marketing_jobs` queue.
- `GET /api/admin/marketing/autopilot/overview` returns readiness, task queue, and explicit execution controls.
- `POST /api/admin/marketing/autopilot/tasks/:id/complete` and `/dismiss` allow staff to clear work from the open queue while retaining history.
- Every run and task state change is written to the existing marketing audit log.

## Safety boundaries
The new engine is a supervised rules-based operations audit, not a connected generative AI service. It does not send emails/SMS, publish posts, create or modify Google/Meta ads, spend money, edit CRM lead status, or write accounting records. Those integrations require separate credentials, consent, provider approval, and end-to-end verification.

## Verification
Run `node --check marketing.js` and `node --check public/assets/marketing.js`, then run the full project test suite and browser/UAT checks on staging. This ZIP is a source update only; it has not been deployed to brightclean.net.

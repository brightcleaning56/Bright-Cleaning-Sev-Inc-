# Email integration audit, 2026-12-29

Read-only inspection of how the email code connects to the other Bright Clean modules, compared with the owner's connection table (email type → department record). Nothing here was changed. Live build at the time: 169ccfece384.

## What is connected today

| Link | How it works | Where |
| --- | --- | --- |
| Email → customer or lead | Exact sender address match sets `customer_id` / `lead_id` on the inbox row. Other matches (invoice number in the text, vendor name) are suggestions a person confirms. | `email-match.js` (rule 1 and suggestions); `workqueue.js:562-563` |
| Email → staff routing | Triage by role (owner, finance, sales, manager, general). | `mail-triage.js` |
| Email → work item | One `email` work item per message (`ref_type='inbox'`); actions record history. | `work-engine.js` `ensureEmailItem` / `applyEmailAction` |
| Appointment proposal → work item | Confirming a proposal opens one `message` work item "Book visit: <name>" (added 2026-12-29, `ab04c02`). | `appointment-proposals.js` `createVisitTask` |
| Proposal → customer or lead name | Shown in the proposal list and the Email work card (added 2026-12-29, `1096722`). | `appointment-proposals.js` `list` |
| Email → Lead history | Replies from the Email Center write to lead history (`leadlog`). | `emailcenter.js` reply route |

## What is not connected (gaps against the connection table)

| Owner's table | Current state | Gap |
| --- | --- | --- |
| New business inquiry → Leads & CRM | Connected by sender match only. A new sender with no lead record gets no lead. | Creating or linking a lead from a new inquiry is not automatic. |
| Customer communication → Customers | Connected by sender match. | Works only for an exact address. Different addresses for the same customer do not link. |
| Cleaning proposal → Estimates & Proposals | Intent is classified (`estimate_request`, `proposal_response`). No link to an estimate or proposal record. | Missing. |
| Contract discussion → Contracts | Intent classified (`contract`). No link to a contract record. | Missing. |
| Project update → Projects | No reference. `projectstatus.js` and `contracts2.js` never read inbox mail. | Missing. |
| Invoice question → Invoices | Invoice numbers in the text are suggested (`email-match.js`), and an invoice is linked only after a person confirms. | Partly connected. No invoice-question work item. |
| Appointment confirmation → Scheduling & Dispatch | Proposal is recorded and a task opened. `sched.js` (scheduling) is never touched. No calendar event. | Missing. Calendar writes need Outlook write permission (owner step). |
| Employee assignment → Crew Management | No assignee on proposals or email work items from crew records. | Missing. |
| Quality complaint → Issues & Tasks | **Done 2026-12-29 (`d3f252a`).** A complaint email becomes one customer issue on request (`email-issue.js`), one per email, linked customer required, nothing sent. | Automatic creation is not on; staff press Create. |
| Project drawings → Drawings & Documents | Attachments are not linked to any record. | Missing. |

## Conversation record

- One email conversation does not map to one shared record. `conversation_id` is a string on inbox rows and on proposals. The `conversations` module (`convState`, `syncConversation` in `work-engine.js`) exists, but this audit did not confirm whether email conversations feed it. **Unverified.**

## Numbers

- "Needs response" counts inbound rows whose reply status is "Needs reply" (`email-intent.js` `workspaceCounts`). It falls when an email is answered.
- Appointment proposals stay open until decided, and the email work item stays open. This matches the owner's rule that responsibilities outlive the reply count. **Not verified end to end** (did not confirm that answering an email leaves its work item open).
- Not built: "Awaiting customer", "Employee tasks outstanding", "Overdue actions". The current card shows Needs response, Urgent, Awaiting confirmation, and Appointment proposals.

## Layout

- The Email work card sits above the Email Center grid. It is not the four-area layout (sidebar, center thread, right intelligence panel, top bar). There is no conversation thread view with connected records and no right-hand panel.

## Recommended order

1. **Done:** proposal → work item; proposal → customer or lead name.
2. **Can build without owner decisions:** Issues & Tasks link for a complaint intent (create an issue from the email, with a duplicate guard); projects link by customer (show the open projects for the linked customer on the email); estimate link by sender (show the open estimate for the linked customer or lead).
3. **Needs an owner decision:** calendar and scheduling writes (Outlook write permission, and who may book); crew assignment rules; drawings storage.
4. **Layout:** the four-area layout with a thread view and right-hand panel, after the links above exist, so the panel has real records to show.

## Verified by

- Code read: `email-match.js`, `email-intent.js`, `appointment-proposals.js`, `mail-triage.js`, `work-engine.js` (email and proposal paths), `emailcenter.js` (build and routes), `sched.js`, `projectstatus.js`, `contracts2.js`, `issues.js`, `crew-units.js`.
- Grep for inbox table writers and readers across the server modules.
- Not run: no live check, no browser check.

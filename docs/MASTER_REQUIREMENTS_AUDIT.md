# Bright Cleaning Sev Inc.: Master System Requirements Audit and Operating Blueprint

Status: requirements baseline. Every item below is a requirement or a test to run, not a result. No item is marked PASS until it has test evidence. The short day-by-day audit is in [AUDIT_BASELINE.md](AUDIT_BASELINE.md); this document is the requirements it is measured against.

Purpose: establish what Bright Clean is building, what every part of the system must do, how the modules must communicate, what employees and AI should be able to accomplish, and how developers must prove that the platform works.

This is an audit of the business requirements and architecture. It is not yet a source-code audit or certification of the live application.

---

## 1. Executive audit findings

Bright Clean is an integrated Enterprise Operations Management System, not simply a CRM with cleaning-company features.

The platform has ten major operational responsibilities:

1. Manage customers and sales opportunities.
2. Manage all employee and AI responsibilities.
3. Manage calls, texts, emails, and follow-ups.
4. Read construction drawings and produce estimates.
5. Manage proposals, contracts, and projects.
6. Manage employees, schedules, and field operations.
7. Manage cleaning quality and inspections.
8. Manage accounting, billing, and profitability.
9. Manage marketing and customer acquisition.
10. Give management complete operational visibility.

The biggest architectural risk is building each of these areas independently.

The biggest operational risk is a system that displays work but cannot reliably complete, transfer, reschedule, or verify that work.

The biggest business risk is sales, operations, and accounting working from different versions of the same customer, project, or contract.

Conclusion: the foundation must be a shared customer and business record system, a unified work-item engine, and a reliable event-processing layer.

## 2. Master module audit

Status definitions: **Defined** = requirements established; **Partial** = some design or implementation discussed; **Verify** = current implementation needs inspection; **Not certified** = no production evidence available.

| Module | Required outcome | Requirements status |
|---|---|---|
| Command Center | Complete business visibility | Defined / Verify |
| CRM & Leads | Full customer and sales lifecycle | Defined / Verify |
| Today's Work | Reliable unified work queue | Defined / Known issues reported |
| Work Center Popup | Consistent functional work interface | Defined / Known UI issue |
| Calls | Complete communication and outcome tracking | Defined / Verify |
| Texts | Full customer messaging workflow | Defined / Verify |
| Email | Full email and response workflow | Defined / Verify |
| AI Workforce | Accountable AI employees and handoffs | Defined / Partial |
| Blueprint Estimating | Drawing interpretation and takeoffs | Defined / Verify |
| Proposal Management | Estimate-to-proposal workflow | Defined / Verify |
| Contracts | Approved scope and terms | Defined / Verify |
| Project Management | Full project lifecycle | Defined / Verify |
| Scheduling | Employee and crew dispatch | Defined / Verify |
| Employee Management | Workforce records and permissions | Defined / Verify |
| Field Operations | Mobile work execution | Defined / Verify |
| Quality Control | Inspections and corrections | Defined / Verify |
| Accounting | Financial system of record | Defined / Major implementation verification |
| Marketing | Campaigns and lead attribution | Defined / Verify |
| Customer Portal | Customer self-service | Defined / Verify |
| Reporting | Accurate business intelligence | Defined / Verify |
| Security | Access, privacy, and audit controls | Defined / Verify |

"Verify" marks where to focus the investigation. It does not establish that an item is broken.

## 3. Central architecture

The platform should have one central architecture supporting all modules:

- **User interfaces:** Admin, Employee, Customer, AI.
- **Shared application services:** CRM, Work engine, Communications, Projects, Finance, Marketing.
- **Business APIs:** rules and permissions.
- **Event engine:** triggers and automation.
- **AI services:** analysis and approved actions.
- **Integrations:** external providers.
- **Central data infrastructure:** database, document storage, audit logs, backups.

Audit requirements:

| Requirement | Expected behavior |
|---|---|
| Shared customer identity | One customer record across all modules |
| Shared project identity | One project record from proposal through completion |
| Shared employee identity | One employee profile and permission structure |
| Shared activity history | Calls, texts, emails, tasks, and notes linked to records |
| Shared work engine | One source for actionable responsibilities |
| Shared event processing | Successful actions trigger appropriate downstream updates |
| Shared permission system | Access controlled consistently |
| Shared audit trail | Important changes traceable to the person or system responsible |

Critical failure conditions. The architecture fails if:

- The same customer is recreated in different modules without linkage.
- A proposal has different pricing from its approved contract.
- A completed call remains in the active work queue.
- An employee completes a task but the CRM never receives the activity.
- A payment is recorded but the invoice remains unpaid.
- An AI action occurs without an identifiable owner or audit history.
- A project is created without its approved scope.

Acceptance requirement: every module reads and writes through the shared business records and approved services. No duplicate, disconnected copies of critical business data.

## 4. Today's Work and the unified Work Center

Highest operational priority. Employees and administrators must see what still requires action, not inflated counts of leads, emails, calls, or other records that have already been handled.

The system must distinguish between:

- A customer record that remains active.
- A task that is currently due.
- A completed interaction.
- A future follow-up.
- A waiting-for-response situation.
- An item that needs human attention.

These are different things and must never be counted as the same.

Required work-item lifecycle: new work arrives → assign human or AI owner → employee or AI performs action → save verified outcome and activity → completed. Close current work; create the next action as future work. Future work becomes due on schedule.

Audit of specific problems and required corrections:

| Problem | Required correction |
|---|---|
| Completed leads still appear as active tasks | Separate lead records from work items |
| Follow-up counts remain after work | Close resolved tasks immediately |
| Employee shows "Nobody yet" | Require ownership or controlled exception routing |
| AI sends email but queue does not update | Connect successful email events to work engine |
| Customer responds but no task appears | Evaluate inbound message and create response work |
| Follow-ups do not appear on correct date | Use scheduled next-action records |
| Different popup designs | One reusable Work Center |
| Popup has no way to perform the work | Context-specific working tools inside popup |
| Refresh brings old tasks back | Persist state and make event processing idempotent |
| Waiting tasks stay overdue | Separate waiting state and review date |

Correct queue categories. The employee should see: 1. Due Today. 2. Overdue. 3. In Progress. 4. Waiting. 5. Scheduled. 6. Completed Today. 7. Unassigned Exceptions. Scheduled future tasks must not inflate today's due count. Waiting tasks need a legitimate reason, an owner, and a review date, and must stay visible to management.

Popup standard. Every popup shares one design framework:

| Section | Required functionality |
|---|---|
| Header | Customer, company, task identity |
| Ownership | Assigned employee or AI |
| Status | Current task status |
| Overview | Details relevant to the task |
| Communication | Call, text, and email tools where applicable |
| Notes | Save and retrieve notes |
| History | Complete activity timeline |
| Outcome | Record what happened |
| Next action | Schedule or generate next work |
| Footer | Complete, wait, transfer, cancel where permitted |

Work-specific content changes without changing the popup design.

Completion rule: the system does not close an action until its required work has been successfully saved.

- An email task cannot close because someone pressed Send. It must receive the successful send result.
- A call task needs a recorded outcome.
- A text task needs a successful send or another valid documented resolution.
- A waiting task needs a reason and review date.

Required acceptance tests:

1. Complete a task and verify it leaves the active queue.
2. Refresh the browser and verify it stays completed.
3. Schedule a future task and verify it does not count as due today.
4. Advance to the due date and verify the task appears.
5. Send an email and verify the email activity and work-item status synchronize.
6. Fail an email send and verify the task stays open.
7. Transfer a task and verify ownership changes without losing history.
8. Complete all due tasks and verify the due count reaches zero without deleting any CRM records.

Pass condition: zero means zero outstanding due responsibilities, not zero customers, leads, or opportunities.

## 5. CRM, communication, and AI lead coverage

CRM requirements. Every lead has: contact information; company information; lead source; customer type; requested service; location; communication history; consent and preferences; sales stage; assigned owner; next action; documents; proposal history; activity history.

Lead coverage. The system identifies: new leads without owners; leads not yet contacted; leads waiting on customers; leads with overdue actions; leads with active proposals; leads requiring human intervention. An AI coverage owner must be clearly distinguishable from a human employee.

Communication requirements:

| Channel | Must work |
|---|---|
| Phone | Real call, history, outcome, owner, next action |
| SMS | Conversation, sending, delivery status, opt-out |
| Email | Threading, reply, sending, failure handling |
| AI communication | Disclosure, permissions, source history, handoff |

AI calling restrictions:

- The existing calling sweep must not be silently changed.
- Automatic outbound calling stays OFF until legal review and explicit activation.
- No real customer test calls. Use simulated calls and test records.
- Check consent, do-not-call status, contact frequency, time zone, preferences, and ownership.
- Stop AI outreach when a human takes ownership.
- Escalate pricing, contracts, complaints, complex scopes, and other sensitive matters.

AI handoff. When a customer requests a human, the AI must: 1. stop the applicable AI interaction; 2. generate a summary; 3. preserve the conversation; 4. assign the appropriate employee; 5. notify that employee; 6. create a follow-up task; 7. show the handoff status.

Call recording. Recording is disabled by default. The popup exposes consent state, prevents unauthorized recording, retains the consent record, and enforces withdrawal and access controls. Legal review covers the applicable federal and state requirements before activation.

## 6. Construction estimating and blueprint intelligence

The system does not simply collect manually entered quantities. It interprets the actual documents and provides a traceable takeoff.

Required workflow: upload → classification → interpretation (dimensions, symbols, room tags, schedules) → takeoff → cross-reference (plans against schedules) → verification (uncertainty and conflicts) → pricing (approved price book) → estimate (labor, materials, equipment, costs) → review by estimator → approved customer proposal.

Required quantities: buildings; floors and levels; units and unit types; bedrooms and bathrooms; rooms and common areas; square footage; windows and window assemblies; finish types; relevant cleaning scope.

Accuracy requirement. Every AI-generated quantity identifies: source drawing; sheet or page; location or region; calculation method; confidence; review status. The AI never silently makes up a quantity when a drawing is unclear.

Estimating tests:

1. Upload a drawing package.
2. Confirm sheets are identified correctly.
3. Compare detected dimensions against the source drawing.
4. Check unit and room counts.
5. Check window schedules against elevations.
6. Identify missing or conflicting information.
7. Recalculate after a drawing revision.
8. Apply the correct price book.
9. Verify labor calculations.
10. Generate an estimate for human review.
11. Confirm no proposal can bypass required approval.

The estimating system distinguishes multifamily pricing from commercial construction final-clean pricing.

## 7. Proposals, contracts, and projects

Proposal requirements: correct customer; correct project; approved scope; pricing breakdown; assumptions and exclusions; equipment and safety requirements; schedule; payment terms; version history; approval history; sending history; acceptance status.

Contract requirements. When an authorized proposal is accepted: create or update the contract; carry over approved scope and price; record acceptance and version; identify special requirements; prepare the project handoff.

Project workspace: customer and GC; project information; contract; approved scope; drawings; buildings; floors; zones; schedule; employees; work orders; equipment; safety requirements; quality inspections; change orders; costs; invoices.

Project handoff test: take an awarded proposal and show the project is created without retyping the customer's information, project scope, approved pricing, and relevant documents. If information must be entered again, the handoff is incomplete.

## 8. Workforce, scheduling, and field operations

Scheduling considers: employee availability; skills and qualifications; service requirements; crew size; travel; equipment; customer schedule; project deadlines; existing commitments. It identifies conflicts before confirming assignments.

Employees have access to: their assignments; work instructions; locations; service checklists; time tracking; photos and documents; issue reporting; quality feedback.

Required field execution: 1. receives work assignment; 2. checks in at the approved location; 3. reviews scope and instructions; 4. performs cleaning and completes checklist; 5. uploads required evidence; 6. submits work for inspection; 7. inspector approves or returns deficiencies; 8. corrections are completed and reinspected; 9. approved work becomes eligible for billing.

Field acceptance tests:

- Employee sees the correct assigned job.
- Employee cannot see unauthorized customer or financial records.
- Time entries persist.
- Photos are connected to the right job.
- Checklist completion is recorded.
- Deficiencies create correction work.
- Final approval is traceable.
- Billing receives the correct approved work information.

## 9. Accounting and financial management

Bright Clean Operations is intended to become the company's primary accounting system. That requires more than an invoice generator.

Required foundation: chart of accounts; double-entry general ledger; accounts receivable; accounts payable; customer invoices; vendor bills; payments; bank transactions; reconciliation; expenses; payroll integration or controlled payroll processing; financial statements; period close; audit history.

Job costing compares each project's estimate against actual delivery costs:

| Category | Required tracking |
|---|---|
| Revenue | Contract and approved change orders |
| Labor | Actual employee labor cost |
| Supplies | Job-related consumption |
| Equipment | Rental and operating costs |
| Subcontractors | Approved outside costs |
| Other expenses | Direct project expenses |
| Billing | Invoiced amount |
| Collections | Payments received |
| Profitability | Gross profit and operating contribution |

Critical financial acceptance tests:

- Generate an invoice from approved work.
- Apply a customer payment.
- Confirm the invoice balance updates.
- Reconcile the payment with the bank transaction.
- Verify ledger entries balance.
- Verify project costs and revenue are updated.
- Verify financial reports agree with the ledger.
- Verify a user without permission cannot alter posted accounting records.

No migration away from the existing accounting system occurs until historical balances and transactions reconcile and the new ledger has been tested.

## 10. Marketing and customer acquisition

The Growth Command Center connects campaigns directly to sales outcomes.

Required functions: campaign creation; AI campaign planning; creative production; content calendar; social media scheduling; provider connections; advertising budget controls; lead source tracking; conversion attribution; campaign analytics; customer acquisition reporting.

Integration acceptance tests:

- Connect an authorized Meta account.
- Connect an authorized Google account.
- Verify the permissions granted.
- Create a campaign draft.
- Require approval where appropriate.
- Publish through the provider.
- Verify the provider confirms publication.
- Attribute an incoming lead to the campaign.
- Track the lead through the CRM.
- Calculate the campaign's actual cost and resulting business value.

The system must not report estimated conversions as confirmed customers.

## 11. User experience

The platform has one shared design system.

| Area | Requirement |
|---|---|
| Navigation | Preserve the established Bright Clean sidebar |
| Page headers | Consistent across modules |
| Popup framework | One reusable component |
| Buttons | Clear labels and real actions |
| Inputs | Validated and persistent |
| Statuses | Consistent across screens |
| Tables | Search, filter, pagination where needed |
| Notifications | Show success and failure |
| Responsive layout | Desktop, tablet, mobile |
| Loading states | Show processing |
| Error states | Explain what failed and how to recover |
| Accessibility | Keyboard and readable interface support |

Test at 1648 × 918, 1440 × 900, 1366 × 768, and 1280 × 720, plus smaller tablet and mobile layouts. No button is presented as functional unless its real backend action works.

## 12. Security and production readiness

| Area | Required proof |
|---|---|
| Authentication | Login and session tests |
| Authorization | Role and permission tests |
| Tenant isolation | Cross-organization access tests |
| Data security | Encryption and access controls |
| Audit logging | User and system action records |
| API security | Authentication and validation |
| Error handling | Failure and recovery tests |
| Backups | Verified restore test |
| Performance | Load and response testing |
| Monitoring | Alerts and error tracking |
| Privacy | Retention, export, deletion processes |
| Integrations | Provider failure and recovery tests |

Security and compliance are evaluated as a whole program, not by checking a few UI controls.

## 13. Master end-to-end system audit

Each test runs in a real test environment, with results documented.

| Test | Expected result |
|---|---|
| Website lead arrives | CRM record and actionable work created |
| Lead receives owner | Ownership is visible |
| AI handles permitted lead action | Activity recorded and next step processed |
| Employee completes lead task | Current task closes |
| Email successfully sends | Email history and queue update |
| Email fails | Task remains open and failure is visible |
| Customer replies | Response task created when necessary |
| Future follow-up scheduled | Does not inflate today's due count |
| Follow-up becomes due | Appears automatically |
| Human takes AI lead | AI outreach stops and human owns it |
| Proposal awarded | Contract and project handoff works |
| Blueprint revised | Takeoff changes are traceable |
| Estimate approved | Correct proposal can be generated |
| Project scheduled | Correct crews and work orders appear |
| Cleaning completed | Evidence and checklist are saved |
| Inspection fails | Correction task is created |
| Inspection passes | Work approval is recorded |
| Invoice generated | Correct approved work is billed |
| Payment received | Invoice and ledger update |
| Bank transaction reconciled | Financial records agree |
| Campaign generates lead | Lead source is preserved |
| User loses permission | Unauthorized action is blocked |
| Browser refreshes | Saved data and task status persist |
| Provider goes offline | No false success; recovery is managed |

For every test, developers submit: test ID; environment; test date; test account or record; steps performed; expected result; actual result; pass or fail; screenshot or recording; API or database evidence where relevant; defect ID if failed; retest result. A green dashboard without supporting test evidence is not an acceptable sign-off.

## 14. Priority and severity register

**P0, critical, fix first:** shared customer and activity data integrity; unified work-item engine; work completion and follow-up automation; ownership and assignment; consistent functional popup; communication success and failure synchronization; permissions and audit trail.

**P1, high:** AI lead coverage and human handoff; blueprint takeoff and estimating; proposal-to-contract-to-project handoff; scheduling and field operations; quality inspections and corrections.

**P2, important:** accounting expansion and migration; marketing automation; customer portals; recurring subscriptions; advanced profitability intelligence.

**P3, optimization:** AI performance optimization; advanced forecasting; route optimization; automated business recommendations; advanced benchmarking and analytics.

This order does not postpone accounting or security if they already handle real business transactions. It means the shared architecture and core work workflows are stabilized before their complexity grows.

## 15. Required audit report format

Every feature is classified with one status:

| Status | Meaning |
|---|---|
| PASS | Implemented and verified |
| PARTIAL | Some functionality works |
| FAIL | Existing functionality does not work |
| MISSING | Required functionality not implemented |
| NOT TESTED | No verification evidence |

Audit checklist (current counts, not test results): Pass 0, Partial 0, Fail 0, Missing 0, Not tested all items.

| Area | Items | Status |
|---|---|---|
| 1. Core architecture | Shared customer and project records; common work-item engine; event processing and synchronization; permissions and audit history | Not tested |
| 2. Today's Work | Task completion and closure; ownership and assignment; automatic next actions; waiting and scheduled work; unified popup | Not tested |
| 3. Communication and AI | Phone provider and call controls; SMS conversations and opt-outs; email threads and send confirmation; AI lead coverage and human handoff; recording consent safeguards | Not tested |
| 4. Sales and estimating | CRM pipeline; blueprint interpretation; quantity takeoff verification; pricing engine; proposal and contract workflow | Not tested |
| 5. Operations | Project management; scheduling and dispatch; employee portal; field work orders; inspections and deficiencies | Not tested |
| 6. Finance and growth | Accounting ledger; invoicing and reconciliation; job costing; marketing integrations; customer portal and subscriptions | Not tested |
| 7. Production | Security and access; responsive UI; performance and reliability; backup and recovery; end-to-end QA | Not tested |

## 16. Final acceptance standard

Bright Clean Operations is not complete until all of the following are true:

- A lead enters the system once and is traceable through its lifecycle.
- Every actionable responsibility has a human or AI owner.
- Employees perform their entire assigned task inside the unified Work Center.
- Completed actions leave the active queue correctly.
- Future actions return automatically when due.
- Communication records and CRM records stay synchronized.
- AI performs only authorized actions and hands work to humans properly.
- Estimates are traceable to source documents and approved pricing.
- Awarded proposals flow into contracts and projects.
- Schedules reflect actual employee and resource availability.
- Cleaning work has documented completion evidence.
- Inspections control the correction and approval process.
- Approved work flows into billing.
- Payments and financial reports reconcile.
- Marketing campaigns connect to real CRM outcomes.
- Administrators have accurate operational visibility.
- Every important operation is permission-controlled, auditable, and tested.

## 17. What is needed for a code-level implementation audit

A code-level audit needs the current source, access to a test environment, and screenshots of the relevant workflows. It would inspect: frontend routes, screens, components, and popups; backend endpoints and business services; database tables, relationships, and migrations; every button and form action; communication provider connections; AI automation and event processing; work-queue status and next-action rules; cross-module data synchronization; security and permission enforcement; automated tests and real execution evidence.

Each finding names the exact file or component, what is wrong, why, what must change, and how developers prove the fix.

This document is the Master Requirements and Audit Baseline. New development and existing feature reviews are measured against it.

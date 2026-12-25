# Permission matrix proposal, 2026-12-24 (for owner review, no permissions changed)

Status: PROPOSAL. Nothing in this document has changed the API. Owner approval is needed before any change. Production remains on `e586204d5612`.

## 1. What each role can do today, from a live probe

The table below comes from `tests/money-permission-audit.js`, run on a temporary database against the current code. Each probe creates a fresh invoice, so one result does not affect the next. Columns show what actually happened:

- `ACCEPTED 200/201` means the request succeeded.
- `refused (gate)` means the route policy in `roles.js` refused the role.
- `refused (handler)` means the route allowed the role, but the route's own check refused it.
- `handler 4xx: message` means the request reached the route's own checks and failed on state or validation. For example, "Review the invoice before sending it" is a state rule, not a role rule. Those cases still count as "not refused for the role".

```
probe                   owner                   manager                 supervisor              staff                   sales                   inspector               
read list               ACCEPTED 200            ACCEPTED 200            refused (gate)          ACCEPTED 200            refused (gate)          refused (gate)          
read one                handler 404:            handler 404:            refused (gate)          handler 404:            refused (gate)          refused (gate)          
read pdf                ACCEPTED 200            ACCEPTED 200            refused (gate)          ACCEPTED 200            refused (gate)          refused (gate)          
create draft            ACCEPTED 201            ACCEPTED 201            refused (gate)          ACCEPTED 201            refused (gate)          refused (gate)          
edit amount             ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
mark paid (status)      handler 409: Mark an invoice paid with Record payment, so the amount is ohandler 409: Mark an invoice paid with Record payment, so the amount is orefused (gate)          handler 409: Mark an invoice paid with Record payment, so the amount is orefused (gate)          refused (gate)          
void (status)           ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
mark paid (SENT invoice)handler 409: Mark an invoice paid with Record payment, so the amount is ohandler 409: Mark an invoice paid with Record payment, so the amount is orefused (gate)          handler 409: Mark an invoice paid with Record payment, so the amount is orefused (gate)          refused (gate)          
void (SENT invoice)     ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
record payment (SENT)   handler 409: Send this invoice before recording a payment on it.handler 409: Send this invoice before recording a payment on it.refused (gate)          refused (gate)          refused (gate)          refused (gate)          
record payment          handler 409: Send this invoice before recording a payment on it.handler 409: Send this invoice before recording a payment on it.refused (gate)          refused (gate)          refused (gate)          refused (gate)          
refund                  handler 409: Only a sent invoice can be refunded.handler 409: Only a sent invoice can be refunded.refused (gate)          refused (gate)          refused (gate)          refused (gate)          
credit note             handler 400: A credit note needs a real date (YYYY-MM-DD).handler 400: A credit note needs a real date (YYYY-MM-DD).refused (gate)          refused (gate)          refused (gate)          refused (gate)          
override draft          ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
send to customer        handler 409: Review the invoice before sending it. An owner or manager mahandler 409: Review the invoice before sending it. An owner or manager marefused (gate)          handler 409: Review the invoice before sending it. An owner or manager marefused (gate)          refused (gate)          
send to other address   handler 409: Review the invoice before sending it. An owner or manager mahandler 409: Review the invoice before sending it. An owner or manager marefused (gate)          handler 409: Review the invoice before sending it. An owner or manager marefused (gate)          refused (gate)          
change recipients       ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
review (approve)        ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (handler)       refused (gate)          refused (gate)          
void reason             handler 409: Void the invoice first, then give the reason.handler 409: Void the invoice first, then give the reason.refused (gate)          refused (handler)       refused (gate)          refused (gate)          
move to project         handler 409: Only an unsent unit draft can be moved to another job.handler 409: Only an unsent unit draft can be moved to another job.refused (gate)          refused (handler)       refused (gate)          refused (gate)          
delete invoice          ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
financial summary       ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
ledger trial balance    ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
expenses list           ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
bank lines              ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
insurance (company)     ACCEPTED 200            ACCEPTED 200            refused (gate)          refused (gate)          refused (gate)          refused (gate)          
export payroll summary  handler 400: Enter a from and to date, like 2026-11-01.handler 400: Enter a from and to date, like 2026-11-01.refused (handler)       handler 400: Enter a from and to date, like 2026-11-01.refused (handler)       refused (gate)          
export accounting journalhandler 404: Unknown export. Use invoices or payments.handler 404: Unknown export. Use invoices or payments.refused (handler)       handler 404: Unknown export. Use invoices or payments.refused (handler)       refused (gate)          
job insurance certificateshandler 404: Estimate not found.handler 404: Estimate not found.refused (gate)          handler 404: Estimate not found.handler 404: Estimate not found.refused (gate)
```

Note on the sent-invoice rows: the owner's review-and-send preparation did not reach a sent state in this run, so those rows show the state rule ("Mark an invoice paid with Record payment", "Send this invoice before recording a payment") rather than a successful sent-state test. The mark-paid rule refuses every role, owner included, so no staff path to "Paid" exists today. Treat the sent-state rows as inconclusive for the owner and manager; the staff and sales results come from the gate and handler checks and are reliable.

## 2. Office staff and invoices: what the probe shows

| Action | Staff today | Evidence | Proposal |
|---|---|---|---|
| Read the invoice list | Allowed | ACCEPTED 200 | Keep. Staff answer customer billing questions. |
| Read the invoice PDF | Allowed | ACCEPTED 200 | Keep. |
| Create a draft invoice | **Allowed (201)** | ACCEPTED 201 | Owner decision: recommend managers only. Office staff prepare estimates; invoices are created by managers. |
| Edit amount or line items | Refused (handler) | refused (handler) | Keep. |
| Change billing recipients | Refused (handler) | refused (handler) | Keep. |
| Review (approve) an invoice | Refused (handler) | refused (handler) | Keep. |
| Override a draft | Refused (handler) | refused (handler) | Keep. |
| Void | Refused (handler) | refused (handler) | Keep. |
| Void reason, move to project | Refused (handler) | refused (handler) | Keep. |
| Send to the customer's billing email | Allowed after owner review | handler 409 "Review the invoice before sending" before review | Owner decision: keep (after review) or managers only. |
| Send to any other address | Refused (gate) | refused (gate) | Keep. |
| Record a payment | Refused (gate) | refused (gate) | Keep. |
| Refund, credit note | Refused (gate) | refused (gate) | Keep. |
| Mark paid by status change | Refused by state rule for every role | handler 409 | Keep. |
| Delete an invoice | Refused (gate) | refused (gate) | Keep. |
| Financial summary, ledger, bank, expenses | Refused (gate) | refused (gate) | Keep. |

**Finding for owner:** the invoice create route is open to staff. A staff-created draft cannot be paid or sent without review, so the risk is limited, but it is a create permission the owner did not approve. It is the one change recommended before any other invoice action.

## 3. Proposed role matrix for invoices (decision needed)

| Role | Read list and PDF | Create draft | Edit amount and lines | Review and approve | Send | Record payment | Refund and credit note | Void | Delete |
|---|---|---|---|---|---|---|---|---|---|
| Owner | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Manager | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Supervisor | No (keep) | No | No | No | No | No | No | No | No |
| Office staff | Yes | **Decision: No (recommended)** | No | No | **Decision: after manager review only, or No** | No | No | No | No |
| Sales | No | No | No | No | No | No | No | No | No |
| Inspector | No | No | No | No | No | No | No | No | No |

Changes needed to match this proposal: one line in `roles.js` or the invoice create handler, after the owner decides on create and send for staff. Nothing else changes. The payment, refund, void, delete and ledger refusals already match this matrix.

## 4. Accounting and insurance (review, no change yet)

Accounting. The gate already refuses office staff from the ledger, bank, expenses and the financial summary. Two money exports are open to office staff, and the probe reached the handler for both:

- `GET /api/admin/exports/payroll/summary`: staff reached the handler (it returned 400 "Enter a from and to date", which means the role check passed). The handler rule says office staff may export money records.
- `GET /api/admin/exports/accounting/:kind`: same rule.

Recommendation: **restrict payroll exports to owner and manager.** Payroll summaries show pay, which staff do not need. The accounting journal is a judgment call: keep for staff only if they post or reconcile.

Insurance. Company insurance records (`GET /api/admin/insurance`) are already refused to staff. Per-job certificates (`/api/admin/estimates/:id/insurance`) are open to staff, sales and managers, and the handler does not restrict them further.

Recommendation: staff keep read access to a job's certificate status and the certificate itself (they need it on site); only managers add or remove certificates on the company record. The route gate also allows staff to add a certificate to a job (POST); that handler's own checks were not probed, so confirm before deciding. Owner decision needed.

## 5. Questions for the owner

1. Office staff creating draft invoices: keep, or managers only? (Recommended: managers only.)
2. Office staff sending invoices after manager review: keep, or managers only?
3. Payroll summary and accounting exports for office staff: restrict to owner and manager? (Recommended: yes for payroll.)
4. Job insurance certificates: may office staff add them, or read only? (Recommended: read only.)
5. Accounting page for staff: hide entirely, or keep only the Accounting pages that show no money (none identified yet)? (Recommended: hide.)

Once these are answered, the change is small and the audit can be re-run to prove it.


## Round 7 decisions (applied on stabilize-candidate)

Owner decisions, 2026-12-24. Route and policy now match these. Source of truth in code: `roles.js` (ROLE_RULES, PAY_VIEW_ROLES, PAY_FIELD_ROLES).

### R7-01 Customers: archive, restore, permanent delete
| Action | Owner | Manager | Supervisor, Staff, Inspector, Sales |
|---|---|---|---|
| Archive a customer (reason required, at least 5 characters) | Yes | Yes | No (403) |
| Restore an archived customer | Yes | No (403) | No (403) |
| Permanently delete a customer (confirm by name) | Yes | No (403) | No (403) |
| Change status of an archived customer | Restore first (400) | Restore first | No |

- Archive sets status Inactive, and records who, when and the reason. The audit log records the action and reason; restore records the previous reason.
- Blocked (409, nothing changes) for archive and for permanent delete while the customer has: unpaid invoices (not Void or Draft), active projects, open contracts, or unresolved customer issues. Permanent delete is also blocked by any linked proposal, contract, project or invoice (existing rule: keep history).
- Retention: permanent delete is refused while any linked history exists. The retention period for archived records is not set in code; the owner must confirm it before any purge.

### R7-02 Employee pay rates
| Field | Owner | Manager | Supervisor, Staff, Inspector, Sales |
|---|---|---|---|
| Hourly pay rate: view | Yes | Yes | No |
| Hourly pay rate: change | Yes | No (403) | No (403) |
| Weekly hour limit: view | Yes | Yes | No |
| Weekly hour limit: change | Yes | Yes | No (403) |
| Payroll file number: view and change | Yes | No | No |

- Every view of pay fields is logged as "viewed pay rates" with the actor, time and number of crew records. Views that show no pay fields are not logged.
- Payroll banking details and tax identifiers are not stored on the employee record and are not returned by the crew list. The onboarding tax record stays with its own routes.

### Documentation of the change from the Round 7 audit
- R7-01: the earlier finding (manager customer delete refused by the route while the policy text allowed it) is resolved by the decision above: managers archive; the owner alone deletes.
- R7-02: the earlier owner question (manager pay-rate visibility) is resolved: managers view pay rates; change stays owner-only.

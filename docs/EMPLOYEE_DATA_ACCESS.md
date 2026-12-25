# Employee information access: policy and route matrix

Status: implemented on local branch `stabilize-p1` (not pushed, not merged, not deployed). Production status: **UNVERIFIED**.

Owner decision, 2026-12-25:

| Employee information | Owner | Manager | Supervisor | Staff | Sales | Inspector |
|---|---|---|---|---|---|---|
| Name, job title / role | Yes | Yes | Yes | Yes | Yes | Yes |
| Availability | Yes | Yes | Yes | Yes | No | No |
| Phone number | Yes | Yes | No | No | No | No |
| Email address | Yes | Yes | No | No | No | No |
| Pay rate | Yes | Yes | No | No | No | No |
| Payroll file number | Yes | No | No | No | No | No |

Choices made while implementing (for the owner to confirm):
- **Max weekly hours** (`max_week_hours`) is treated as pay information (owner and manager), because it sets overtime.
- **Crew link** (the crew page URL, which carries the crew sign-in token) is unchanged: owner, manager and supervisor. It is not in the table above. A supervisor can therefore still see the crew link of any crew member. This needs an owner decision.
- **Crew, skills, active status** are treated as job information (all roles).
- **Pay rate writes** are owner only. Managers view pay rates but cannot change them (owner decision 2026-12-25, reinstating the earlier restriction).
- **Office staff lose pay visibility.** Staff could previously read pay rates on time entries and the directory.

## How it is enforced

- `employee-privacy.js` is the single source of the policy. It denies by default: a field not listed there is never returned.
- Every route that returns employee records passes them through `pickEmployee`, `stripPay` or the availability checks, for the caller's role.
- Refusals are returned as HTTP 403 and written to the audit log as `permission denied`.
- Reads of phone, email, pay, max hours or payroll number are written to the audit log as `viewed employee information` (directory) or `viewed employee pay` (time entries), with actor, time, route-level action and the employee id.
- Payroll exports are written to the audit log as `exported payroll hours` or `exported payroll totals`.
- Customer profiles no longer include the `users` list (sign-in emails and roles).
- Dispatch crew lists no longer include phone or email for any role.

## Route-by-route matrix (what each role can actually retrieve)

Measured by `tests/employee-privacy-test.js`, which reads the response body for each role. "Refused" means the route returns 403 for that role.

| Route | Owner | Manager | Supervisor | Staff | Sales | Inspector |
|---|---|---|---|---|---|---|
| `GET /api/admin/employees` (directory) | name, role, crew, active, work days, availability, week hours, jobs on date, crew link, **phone, email, pay rate, max hours, payroll number** | name, role, crew, active, availability, crew link, **phone, email, pay rate, max hours** (no payroll number) | name, role, crew, active, availability, crew link | name, role, crew, active, availability | name, role, crew, active | name, role, crew, active |
| `GET /api/admin/time` (time entries) | all fields including **pay rate, labor rate, labor cost, cost, totals** | same as owner | entries without pay fields | entries without pay fields | entries without pay fields | refused by role gate (403) |
| `GET /api/admin/dispatch/board` | visits and crew names; availability KPIs and conflicts; no phone, email or pay | same as owner | visits and crew names; availability KPIs and conflicts; no phone, email or pay | same as supervisor | visits and crew names; no availability; no phone, email or pay | visits and crew names; no availability; no phone, email or pay |
| `GET /api/admin/dispatch/visits/:id/candidates` | crew list with availability and scoring; no phone, email or pay | same | same | same | refused (403, availability guard) | refused (403, role gate) |
| `GET /api/admin/customers/:id/profile` | no employee or sign-in data | same | same | same | same | refused (403, role gate) |
| `GET /api/admin/exports/payroll/time` (CSV) | names, hours, pay rate | same | refused (403) | refused (403) | refused (403) | refused (403) |
| `GET /api/admin/exports/payroll/summary` (CSV) | names, pay rate, **payroll file number** | refused (403) | refused (403) | refused (403) | refused (403) | refused (403) |
| `POST/PATCH /api/admin/employees` (write, response) | as directory (owner) | as directory (manager); pay-rate writes refused (403) | refused on identity and pay (403) | refused on identity and pay (403) | refused (403) | refused (403) |
| `GET /api/admin/employees/:id/link` | crew link | crew link | crew link (unchanged; see choices) | refused (403) | refused (403) | refused (403) |
| `GET /api/admin/employees/:id/onboarding` | name, checklist | same | same | refused (403) | refused (403) | refused (403) |

Writes (enforced on the API, not only the UI):
- Name, phone, email, job role: owner and manager (`sched.js` `identityRefusal`).
- Pay rate and max weekly hours: owner only (`roles.js` `PAY_FIELD_ROLES`). Managers view them, but cannot change them.
- Payroll file number: owner only.
- A refused write changes nothing, and is audited.

## Outstanding (not done in this change)

1. **Stored assignee emails.** Many tables store the assignee as an admin sign-in email: issues and customer issues, complaints (`assigned_manager`), leads, projects, visits (`assigned_to`), maintenance, inspections, and conversion owners. List and detail responses return those values to every role that can see the list, so sign-in emails of owners and managers can still reach lower roles through these responses. Fixing this needs a decision on how assignees are stored (opaque id or display name) and a migration. It was not done here.
2. **Assignee dropdowns.** Several screens still call `/api/admin/users` (owner and manager only) to fill owner dropdowns. For other roles these calls return 403 and the dropdowns are empty. A safe assignee endpoint depends on decision 1.
3. **Crew link visibility.** The crew link for each employee is visible to supervisors (unchanged). Confirm whether it should be owner and manager only.
4. **Audit of reads outside the directory and time routes.** Reads of employee contact data through other routes (for example, nested project or visit responses) are not separately audited.
5. **Other pay-derived totals** on job cost, task cost and expense screens are not employee-level pay rates and were not changed. They were not reviewed line by line.

## Tests

- `tests/employee-privacy-test.js` (runtime, real server, six roles): directory fields, time entries, dispatch board, crew candidates, customer profile, payroll exports, pay and payroll writes, and audit rows. Added to the `npm test` chain.
- `tests/identity-permissions-test.js` (20/20) and `tests/role-access-test.js` (10/10) still pass.
- Full chain (`npm test`, 153 steps): exit 0 on 2026-12-25 after the final changes.

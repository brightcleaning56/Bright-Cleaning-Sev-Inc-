# Assignee identity: migration plan (planning only, not implemented)

Status: planning. Branch `stabilize-p1`. Nothing has been migrated, no storage changed, nothing pushed, merged or deployed. Production status: **UNVERIFIED**.

## 1. Decision

Assignments reference a permanent person ID, not an email address. Display names are read from the person record when needed. Emails are never the assignee identity.

Approved fields (per assigned item):

| Field | Purpose |
|---|---|
| `assignee_employee_id` | Permanent reference to the person (see section 3, open question A) |
| `assignee_display_name` | Snapshot of the display name at assignment time, for history only. Current names come from the record |
| `assigned_at` | Assignment timestamp |
| `assigned_by` | Person ID of whoever made the assignment |

## 2. Inventory (read-only, `scripts/assignee-inventory.js`)

The inventory script opens a database read-only and reports, for each field that stores an email:
rows, distinct emails, emails matching a sign-in account, emails matching one employee, emails matching several employees (duplicates), and emails matching nothing (unmatched).

Run it on a **copy** of the production database. It was tested on a synthetic database (matches, duplicates, unmatched and name-valued rows counted correctly). Production has not been inventoried, so no counts are available here.

Fields to convert. The inventory script lists 48 columns in 33 tables (17 assignee, 31 actor). A full code search found more `*_by` actor columns than the script lists, so the script list must be extended before migration (see section 7):

**Assignee fields (who is responsible)** — 17 columns:

| Table | Column | Written by | Notes |
|---|---|---|---|
| `customer_issues` | `assigned_to` | `issues.js`, `calls2.js`, `qc.js`, `conversations.js` | Validated against sign-in accounts (`issues.js:64`) |
| `quality_complaints` | `assigned_manager`, `supervisor` | `complaints.js` | Validated against sign-in accounts |
| `quality_complaint_actions` | `assigned_to` | `complaints.js` | |
| `ops_actions` | `owner` | `complaints.js` | |
| `conversations` | `assigned_to` | `conversations.js` | |
| `conversation_state` | `owner` | `clientmsgs.js` | |
| `call_next_action_history` | `next_action_owner` | `call-next-action.js` | |
| `leads` | `assigned_to` | `work-engine.js:107` | Set from the owner dropdown |
| `work_items` | `assigned_to` | `work-engine.js` | |
| `inbox_state` | `assigned_to` | `workqueue.js` | |
| `maintenance_items` | `assigned_to` | `maintenance.js:59` | |
| `project_tasks` | `assigned_to` | `pm.js` | |
| `projects` | `manager` | `server.js` | |
| `inspections` | `inspector` | `suite.js` | |
| `lead_conversions` | `ops_owner` | `lead-conversion.js` | Stores a **name**, not an email (`lead-conversion.js:158`) |
| `visits` | `assigned_to` | `sched.js:255,269`, `pm.js:275` | Stores **crew names** (joined text), and the work-order text can hold an email. Mixed |

**Actor fields (who did it)** — 31 columns in the script, and more found by the code search (`created_by`, `approved_by`, `done_by`, `verified_by`, `recorded_by`, `updated_by`, `closed_by`, `assigned_by`, `decided_by` and similar). They store the sign-in email of the person who acted. They also appear in nested responses (see section 5).

Run `node scripts/assignee-inventory.js <copy.db>` to get the full list with counts.

## 3. Open decisions

**A. Who can be assigned?** Assignees today are sign-in accounts (`admin_users`: owner, manager, supervisor, sales, staff, inspector). Employees are crew records (`employees`) and are not linked to sign-in accounts. Linking them by email would be unreliable: the same address can appear on both, and the employee `email` is the crew member's own address.

Options:
1. **A `people` directory (recommended).** One permanent person ID for every sign-in account and every crew member. A `person_id` links to `admin_users` and/or `employees`. Assignments store `person_id`. Crew dispatch keeps using `employees`, unchanged.
2. Create an `employees` row for every sign-in account. Not recommended: sales and managers would appear in dispatch and crew lists and in candidates, and would carry pay and contact fields they do not have.

The approved request says "employee ID". Option 1 keeps that intent (a permanent ID for each person) without changing how crew dispatch works. **Needs your decision.**

**B. Actor fields.** Convert all `*_by` actor columns too, or only strip them from nested responses for lower roles? Converting is cleaner but is a larger migration. Stripping is smaller, but the stored values are still emails in the database.

**C. Historical rows.** Assignments on closed items: keep them as they are (with `assignee_display_name` snapshot) or re-point them to the current person record? Recommendation: keep the snapshot and the person ID, so history does not change when a person is renamed or deactivated.

## 4. Migration steps (on a copy first)

1. **Freeze.** Stop writes for the duration (maintenance window). Take a full backup with the backup routine and record its checksum.
2. **Inventory.** Run `scripts/assignee-inventory.js` on the copy. Save the report. This is the baseline.
3. **Build the person map.** For each distinct email found in an assignee or actor field:
   - Match `admin_users.email` (case-insensitive, trimmed). One match gives a person.
   - Match `employees.email`. One match gives a person only if no sign-in account matches.
   - Several matches, or none: write a row to `assignee_map_exceptions` with the table, column, row id, the email and the reason (`duplicate`, `unmatched`). **Do not drop the value.** The original text stays in place.
4. **Add columns** (new, nullable): `assignee_employee_id` (or `person_id`), `assignee_display_name`, `assigned_at`, `assigned_by`. The original email column is **not** changed or dropped in this migration.
5. **Backfill** the new columns from the map. Snapshot the display name at this time.
6. **Verify.** Row counts per table before and after. Every non-null email row is either mapped or listed in `assignee_map_exceptions`. No row is missing. Spot-check historical rows.
7. **Switch reads.** API responses return `assignee_display_name` (from the person record, for permitted roles) and the person ID. They never return an email.
8. **Switch writes.** Dropdowns send the person ID. The server rejects emails in new writes.
9. **Retire the old column** only in a later release, after the rollback window has passed.

Exceptions are reviewed by the owner before step 7. Unmapped rows keep their email text and are shown to owners only, marked as "unlinked".

## 5. Response rules (all routes)

- No sign-in email in any response to any role (`admin_users.email` and actor email fields).
- Assignee values in responses: person ID plus display name, and only where the caller's role may see that item.
- Nested responses (project, complaint, lead, visit, maintenance, issue) use the same rule. The route list in this plan is not complete. Every route that returns a column in the inventory must be found and tested.
- Denied and sensitive reads are audited (the existing audit helper).

## 6. Rollback

- **Before step 7:** rollback is "do nothing". The original columns are intact, and the new columns can be dropped.
- **After step 7, before step 9:** rollback = revert the release. Reads and writes use the original columns again. The new columns are harmless and remain. Test: restore the copy, run the old code, confirm all assignments match the backup.
- **After step 9:** rollback = restore from the pre-migration backup. This is the only path after the old column is dropped.

## 7. Tests required before this branch is ready

- Migration test on a synthetic database with: duplicate emails, unmatched emails, name-valued rows, a renamed person, a deactivated employee, historical closed items, and actor fields.
  - Every email is mapped or in the exceptions table. No value is lost.
  - Row counts match before and after.
- Rollback test: migrate a copy, roll back, verify the original values are unchanged.
- Route test for all six roles on every route that returns an assignee: no email in the raw response body.
- Write test: an email sent as an assignee is refused; a person ID is accepted; the stored value is the person ID.
- History test: renaming a person changes the display name, not the stored assignment; deactivating an employee keeps historical assignments.
- Full `npm test` chain.

## 8. Dropdowns and `/api/admin/users`

`/api/admin/users` (owner and manager only) is still called by several dropdowns (`admin.js` lines 1835, 2057, 5253, 6982, 8711). Replace them with a dedicated endpoint, `GET /api/admin/assignees`, returning only person ID and display name for people the caller may assign. It depends on decision A.

## 9. Pay-rate policy (implemented in this branch)

Owner: view and change pay rates. Manager: view only. Owner-only changes also apply to max weekly hours (overtime) and the payroll file number. Tests: `tests/employee-privacy-test.js` (41 checks).

## 10. Implementation status (owner decision: People Directory, option 1)

Implemented on `stabilize-p1` (local, uncommitted at the time of writing; see commit):

- **People Directory** (`people.js`): `people` (permanent `person_id`, display name, active flag), `people_email_links` (sign-in email to person, for legacy values only), `person_assignments` (history table, created, not yet written by routes), `legacy_assignee_history` (the protected record of every legacy value the migration read).
- **Links:** `admin_users.person_id` and `employees.person_id` (unique, optional). Each login account and each crew record gets its own person. A crew record is never matched to a login account by email.
- **Owner account:** the environment-configured owner gets a person and an email link.
- **Assignee list:** `GET /api/admin/assignees` returns `person_id` and `display_name` only, for every role (inspectors included). Dropdowns can use it.
- **Response safety net:** every `/api/admin` JSON response to a role other than owner or manager has sign-in and crew emails replaced by the person's display name (the viewer's own email is kept). This covers nested responses such as issues, complaints, leads and visits, for the legacy values still stored.
- **Migration tooling:** `scripts/people-migrate.js` (dry run by default; `--apply` writes a backup copy first; `--rollback` clears migration-written person ids). Legacy email columns are never changed. Unmatched values are recorded, not dropped. Re-runs do not duplicate history.
- **Tests:** `tests/people-migration-test.js` (8 checks: dry run, mapping, unmatched kept, legacy unchanged, idempotent, rollback, re-apply, mask) and `tests/people-runtime-test.js` (12 checks: six roles, assignee list, raw responses). Both are in the chain.
- **Pay rates:** owner-only changes; managers view only.

**Not yet done (required before this branch is ready):**
1. **Write paths still store emails.** Issues, complaints, leads, projects, maintenance, visits and the other assignee columns are not yet switched to `assignee_person_id`. New writes still send emails. This needs the notification, filter and work-queue sync code in `issues.js`, `complaints.js`, `work-engine.js`, `maintenance.js` and `pm.js` to move to person ids, with tests per table.
2. **Dropdowns still call `/api/admin/users`.** They should move to `/api/admin/assignees` in step with item 1, because the values they send must be person ids.
3. **`person_assignments` is not written** by any route yet. History (assigned_at, assigned_by) starts with the write-path change.
4. **Migration not run on any database copy.** The inventory has not been run on a production copy. Run `scripts/assignee-inventory.js` and `scripts/people-migrate.js` on a copy, and review `mapped_by_name` rows and the unmatched list before any production decision.
5. **Actor fields** (`created_by`, `approved_by` and similar) are not migrated. Their values are masked for non-owner roles by the safety net, but they remain emails in the database. Decision B is still open.

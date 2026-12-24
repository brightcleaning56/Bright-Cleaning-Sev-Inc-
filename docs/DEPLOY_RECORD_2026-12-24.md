# Deployment record, 2026-12-24: restore of the approved production build

Authorized by the owner in this session, for this restore only. No stabilization branch was deployed.

## Before
- Live build: `8bf27bde12f2` (health check 07:1x, `ok: true`, `db: ok`, `errors_1h: 0`).
- Deploy branch `claude/bright-cleaning-rebuild-nt1y6e` head: `5c2ead0`.
- Unauthorized commits reapplied by another session at 06:18 on 2026-12-24:
  - `e8e8b02` Reapply "Call popup: follow-up field stays blank for closed calls"
  - `5c2ead0` Reapply "Reopening a call leaves its follow-up blank"

## Change
- Two new revert commits on top of `5c2ead0`, no history rewritten:
  - `8a6e560` Revert "Reapply "Reopening a call leaves its follow-up blank""
  - `dd26b13` Revert "Reapply "Call popup: follow-up field stays blank for closed calls""
- Push: fast-forward `5c2ead0..dd26b13`. No force.

## Verification before the push
- Git tree of `dd26b13` equals the tree of the approved commit `b6876bd` (`ea55cf07147c291a4be1f5a9060757d9d3a10699`). `git diff b6876bd dd26b13` is empty.
- Build fingerprint computed locally from that tree: `e586204d5612`.

## After
- Live build: `e586204d5612`, `ok: true`, `db: ok`, `errors_1h: 0`. Process restarted (uptime 16 s at first check).
- Public pages: `/` 200, `/admin/` 200, `/crew/` 200, `/api/health` 200.
- Admin API without sign-in: `/api/admin/customers` 401.

## Not checked, and why
- Existing customer records and admin workflows on production were **not** checked by signing in. No production sign-in was made in this session. Owner should confirm the Customers list, one open lead, and one open task on production.
- No production data was written.

## Unexpected behaviour
- None observed in the checks above.

## Rule going forward
Production changes need: a reviewed commit, a named owner, and a recorded approval in the release notes before the push.

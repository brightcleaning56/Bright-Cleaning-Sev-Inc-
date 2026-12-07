# Hacker defense: how it works

Code: `security-defense.js` (rules and routes), wired in `server.js`. Owner screen: Settings → Health → "Sign-in security".

## What it blocks

| Threat | Rule | Length |
|---|---|---|
| Guessing one account's password | 10 wrong passwords in 15 minutes locks that account | 15 minutes |
| Guessing across many accounts from one address | 25 failed sign-ins in an hour blocks the address | 1 hour |
| Scanning for pages that do not exist | 80 "not found" responses in 10 minutes blocks the address | 2 hours |

Existing protections still apply: 8 sign-in attempts per address per 15 minutes, two-step sign-in (authenticator codes) for owners and managers, role checks, and CSRF protection on admin changes.

Private-network addresses (for example a load balancer or your own LAN) are never blocked.

## What you get

- Every failed sign-in, successful sign-in, lock, block and unblock is written to `security_events` and kept for 90 days.
- An email to `NOTIFY_EMAIL` when an account is locked, an address is blocked, or a scanner is blocked. At most one such email every 30 minutes.
- Owner-only endpoints: `GET /api/admin/security` and `POST /api/admin/security/unblock` (body: `{ "ip": "..." }` or `{ "email": "..." }`).

## Limits to know about

- Someone can lock an account for 15 minutes on purpose. Other accounts are not affected.
- Blocks live in the database, so they survive a restart. Lifting a block is immediate.
- Thresholds can be changed without code: `LOCK_AFTER_FAILS` (default 10) and `IP_LOGIN_MAX` (default 25).

## Tests

`node tests/security-defense-test.js` (part of `npm test`). Checks cover locks, lifting after the window, resets on success, address blocks, private addresses, and scanner detection.

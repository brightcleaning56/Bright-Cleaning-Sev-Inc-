# Bank connections (Plaid): setup and status

Where it lives: Accounting → Settings (connect, choose accounts, sync, reconnect, disconnect, history) and
Accounting → Reconciliation (review, approve, link, split, ignore, undo).

Code: `bank-connections.js` (service, Plaid client, webhook verification, routes), `bank.js` (existing statement
matching and the ledger cash entries it matches against), `public/admin/admin.js` (screens),
`tests/bank-connections-test.js` (32 checks, run in the chain).

## Status

| Requirement | Built | Verified |
|---|---|---|
| Connect checking, savings, credit cards through Plaid Link | Yes | Not yet against a live Plaid sandbox (no keys) |
| Store access tokens on the server, encrypted (AES-256-GCM, `BANK_TOKEN_KEY`) | Yes | Yes (test: encrypted, round-trips, refused without key) |
| Never store bank credentials; never send tokens to the browser | Yes | Yes (token never in API responses; checked in test) |
| Select accounts before import | Yes | Yes |
| Balances from Plaid accounts/get | Yes | Against fake provider only |
| Historical transactions via Transactions Sync | Yes (sync fetches all pages from the start) | Against fake provider only |
| Incremental sync with cursor | Yes (cursor saved per page) | Yes |
| Webhooks: signature (ES256 + body hash), replay window, duplicates | Yes | Yes (test with generated keys) |
| Reconnect on expired sign-in (update-mode link token) | Yes | Status path tested; real bank re-login not tested |
| Manual refresh where enabled | Yes (`PLAID_REFRESH_ENABLED=1`) | Not tested live |
| Disconnect (bank told, token removed, history kept) | Yes | Yes |
| Sync history | Yes | Yes |
| Staging layer, no direct posting | Yes | Yes |
| Match against ledger entries (payments, expenses, deposits) | Yes (link to an existing cash entry) | Yes |
| Duplicate prevention | Yes (unique provider id; pending→posted takeover) | Yes |
| Pending → posted | Yes | Yes |
| Approval before posting (owner/manager) | Yes | Yes |
| Splits (must add up exactly) | Yes | Yes |
| Category suggestions | Yes (keyword rules; owner picks) | Yes |
| Transfer suggestion (opposite amount, other account) | Suggestion only; ignore with reason | Yes |
| Changes after approval flagged for review | Yes | Yes |
| Undo approval (reversal entry, original kept) | Yes | Yes |
| Audit log for connect, disconnect, select, approve, link, ignore, undo, webhooks | Yes | Yes |
| Environments kept separate (`PLAID_ENV`, per-environment secret) | Yes | Yes (hosts and secrets checked) |
| Production readiness | **No** | Not claimed (see below) |

**Not production-ready.** The workflow has not been run against Plaid sandbox or production. Plaid requires
keys and approval. Until a sandbox run passes end to end (connect, OAuth, multi-account selection, transaction
import, pending→posted, webhook delivery and retry, reconnect after expiry, disconnect), it stays off.

## Setup (owner)

1. Create a Plaid account. Get the client ID and the **sandbox** secret.
2. In Render → brightclean-web → Environment, set:
   - `BANK_TOKEN_KEY` — a long random string. Keep a copy in the password manager. Losing it makes stored
     bank connections unreadable (they must then be connected again).
   - `PLAID_ENV` = `sandbox`
   - `PLAID_CLIENT_ID`
   - `PLAID_SANDBOX_SECRET`
   - `PLAID_WEBHOOK_URL` = `https://brightclean.net/api/webhooks/plaid`
3. Connect a sandbox institution (test credentials are Plaid's published test logins). Run the checklist below.
4. For production: request Plaid production access, then set `PLAID_ENV=production` and
   `PLAID_PRODUCTION_SECRET`. Keep sandbox and production keys separate. Do not switch until the sandbox run passes.
5. Optional: `PLAID_REFRESH_ENABLED=1` to show "Refresh from bank" (Plaid may charge for each refresh).

## Checklist for the sandbox run (record date, result and screenshot for each)

- [ ] Connect a bank through Plaid Link (OAuth flow where the institution uses it)
- [ ] Choose two accounts; only the chosen account imports
- [ ] Transactions appear in To review; amounts show money in positive, money out negative
- [ ] A pending item appears under Pending at bank and cannot be approved
- [ ] When it posts, the same row updates (no duplicate)
- [ ] Sync again: no duplicates
- [ ] Webhook delivery reaches `/api/webhooks/plaid` and is accepted once (second delivery reports duplicate)
- [ ] Webhook with a bad signature is refused (401)
- [ ] Force an expired sign-in in sandbox: connection shows Needs reconnect; Reconnect works; data kept
- [ ] Approve a deposit and a split expense; ledger stays balanced; cash matches the bank
- [ ] Link a bank line to an existing ledger entry; no new entry is created
- [ ] Undo an approval: reversal posted, original kept
- [ ] Disconnect: token removed, Plaid item removed, history kept
- [ ] A user without owner or manager role gets refused on every /api/admin/bank route

## Decisions made in the build

- A bank line that matches an invoice payment already on the ledger is linked to that entry, not posted again.
  This avoids counting the same money twice.
- Only owners and managers can connect, select, approve, link, ignore, undo or disconnect (ROLE_RULES covers `/api/admin/bank`).
- The Plaid Link script is allowed from `https://cdn.plaid.com` in the page's script policy. Nothing else is added.

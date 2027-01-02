
## 5. Checks added on 2027-01-02 (isolated, Node 22)

| Area | Check | Result |
|---|---|---|
| Role gating | tests/role-gating-test.js: labor report (owner/manager allowed, sales 403), hand-approval recording (sales 403), countersign on a hand-approved contract (sales 403; owner and manager reach the signature rule, 409), invoice record-sent (sales 403), staff creation (owner only) | 5/5 PASS |
| Stripe webhook | tests/webhook-refusal-test.js: no signature, wrong signature, old timestamp, signature for another body refused (400); a correctly signed current event accepted | 5/5 PASS |
| Invoice PDF | workflow chain: invoice PDF served as application/pdf with a %PDF header | PASS (content not read) |
| Duplicate submission | workflow chain: the same payment again within a minute is refused (409) | PASS |
| Labor report with real hours | workflow chain check 16 | PASS |

Not verified on 2027-01-02:
- **Sales on sign-off:** the sign-off probe needs a real project; the chain covers the owner path only.
- **Comms 400 "Give a customer or a lead" (41 in 7 days):** code read only. comms.js returns 400 when neither the customer nor the lead id resolves. The admin UI guards its calls, so the likely source is a stale id on a deleted or converted record. Needs the live request log to name the caller.
- **Ledger "costs changed after posting" (project-cost:1 and project-cost:862):** code read only. pm.js deletes a posted cost and reverses its ledger entry in the same step, so the books and project agree. The drift view lists the removal for review. Needs a read-only live check of those two entries.
- **Weekend follow-up failures in the full chain:** unchanged. They pass on a weekday.

## 6. Read-only live check, 2027-01-02 (Chrome, Accounting tab; no clicks that save or post)

- **Ledger drift, project-cost:1 and project-cost:862:** the Job Costing sub-tab flags both as "deleted after it posted to the ledger".
- **Journal:** project-cost:862 posted as burden entry #30 ($57.60, Nov 26). Entry #41 reversed it ("Test record reversed at owner request", Dec 21), and entry #45 reposted it ("restored at owner request", Dec 22). The journal for #1 is not in the latest 30 entries.
- **Pattern:** the owner's Dec 21 deletions were reversed, then the Dec 22 reposts put the same amounts back on the ledger. Entries #44 to #47 restore test labor ($288), test burden ($57.60), manual labor ($200) and burden ($40). The project cost rows were deleted, so the ledger and the projects now disagree.
- **Owner decision needed:** whether the reposted amounts should stay on the ledger. No entries were changed in this check.

## 7. Shared address linking (owner decision)

- **Code:** emailcenter.js linkFor() (around line 32) links an address to the lowest-id customer with that email (ORDER BY id LIMIT 1). A lead and proposal with the same address are also linked, the most recent one.
- **Risk:** an address shared by several customers (for example an office mailbox) attributes every email to one customer.
- **Options for the owner:** (a) keep the current rule and add a "shared address: N customers" marker; (b) show the mail as unlinked until staff pick the customer; (c) link by proposal or thread id where one exists. Option (a) is the smallest reversible change.

## 8. Local browser check of gap 2 and gap 7 admin UI (not completed)

- Started an isolated local server (127.0.0.1:3995, temp DB, no mail, build fcaff2e0ffb3) and opened the admin UI in the built-in browser.
- Signing in with the local test owner account reached "Two-step sign-in is required for your account." The test owner has MFA enforced, so the admin views could not be reached.
- The check was stopped there. No MFA bypass, no session token minted by hand, no codes entered.
- Result: the admin.js signer-name prompt (gap 2) and the record-sent button (gap 7) are still NOT VERIFIED in a browser. Their server routes are covered by tests/gap-checks-test.js, tests/role-gating-test.js, and tests/workflow-chain-test.js.
- To finish: a test owner without MFA on the isolated DB, or a seeded MFA secret the owner supplies. Owner decision needed.
- Local server stopped afterwards.

## 9. Gap 2 and gap 7 admin page checks (PASS, local isolated server)

- tests/gap-ui-test.js (jsdom, signs in through tests/mfa-helper.js, no mail, temp DB): 12/12 PASS on Node 22.
- Gap 2: owner records a proposal approved outside the portal; the page asks the reason, then the customer name. Server keeps signer_name, no signature time is invented.
- Gap 7: invoice send with email off now offers "record as sent" in the page (admin.js). The invoice ends Sent with a sent date. Before this change the page had no path to the record-sent route.
- Earlier "not completed" note in section 8 is superseded by this section. The MFA stop was real for the owner test account, so the test uses the project's own MFA helper on the isolated database.
- Not yet covered: sales role seeing the fallback (server refuses with 403), browser rather than jsdom rendering.

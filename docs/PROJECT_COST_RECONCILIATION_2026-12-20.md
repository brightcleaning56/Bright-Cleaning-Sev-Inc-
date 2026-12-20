# Project cost reconciliation, 2026-12-20 (read-only)

Source: live Reports pages (Project profitability, Labor, Profit & loss), read in the owner's browser on 2026-12-20. No data was changed.

## The three numbers

| Figure | Where it comes from | Amount |
|---|---|---|
| Recorded project cost | Project profitability: Goldfinch $511.65 + Mulberry $200.30 | $711.95 |
| Labor cost (approved time) | Labor report, all projects | $778.89 |
| Ledger job cost since 1 Oct | Profit & loss: direct labor $1,174.30 + materials $21.36 | $1,195.66 |

## What ties out

- **Goldfinch Lofts: ties.** Recorded $511.65 = labor $490.29 + materials $21.36. The materials are the whole ledger materials line.
- **Mulberry: does not tie.** Recorded $200.30 = labor $0.30 + $200.00 of non-labor cost. The ledger shows no such cost in direct labor or materials, so the $200.00 is not in the ledger's cost lines.
- **Labor on the ledger: does not tie to the labor report.** Ledger direct labor $1,174.30 vs labor report $778.89, a difference of $395.41. The labor report says its cost is the amount posted to the ledger, so the two should match. The report period and the burden are not visible in the UI, so I cannot say which one explains the gap.

## Breakdown of the $1,195.66 ledger cost

| Part | Amount | Note |
|---|---|---|
| Goldfinch (labor + materials) | $511.65 | ties to recorded cost |
| "TEST crew receipt job - delete after test" labor | $288.00 | test record, posted to the live ledger |
| Mulberry labor | $0.30 | |
| Unassigned labor | $0.30 | time with no project |
| Labor not attributed to any project | $395.41 | **unexplained** |
| **Total** | **$1,195.66** | |

## Findings

1. **$288.00 of ledger cost is a test record.** The labor report shows the "TEST crew receipt job - delete after test" with 16 hours. It is in the ledger and in the labor cost. Removing or reversing it needs an owner yes.
2. **$395.41 of ledger labor has no project in the labor report.** It needs the ledger journal to explain it. Possible causes are burden, a different period, or time that was later removed. Not confirmed.
3. **Mulberry's $200.00 non-labor cost is not in the ledger cost lines.** It is recorded on the project but not posted to the ledger, or it is posted to an account the P&L does not show.
4. **The project tile and the ledger use different rules.** The project tile counts recorded costs plus approved labor not yet posted. The ledger counts posted entries. This is why the two figures never match, and it should be stated on both screens.

## Not done

- No ledger entries were read directly. The $395.41 and the $200.00 need the ledger journal for the period.
- No data was changed. Reversing the test labor, posting the Mulberry cost, or explaining the $395.41 each need an owner decision.

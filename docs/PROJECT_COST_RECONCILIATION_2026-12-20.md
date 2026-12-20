# Project cost reconciliation, 2026-12-20 (read-only)

Source: live Reports pages (Project profitability, Labor, Profit & loss), read in the owner's browser on 2026-12-20. No data was changed.

## The three numbers

| Figure | Where it comes from | Amount |
|---|---|---|
| Recorded project cost | Project profitability: Goldfinch $511.65 + Mulberry $200.30 | $711.95 |
| Labor cost (approved time) | Labor report, all projects | $778.89 |
| Ledger job cost since 1 Oct | Profit & loss: direct labor $1,174.30 + materials $21.36 | $1,195.66 |

## Reconciled (journal read 2026-12-20, account 5000 and related accounts, 1 Oct to 20 Dec)

Source for the postings: `/api/admin/ledger/export/journal.csv`, read in the owner's signed-in browser. Nothing saved to disk.

| Ledger line | Amount | What it is |
|---|---|---|
| Goldfinch time (project 8) | $490.29 | approved time, matches labor report |
| Goldfinch materials (bills) | $21.36 | matches recorded cost |
| "TEST crew receipt job - delete after test" (project 9) | $288.00 | test record, time, posted to live ledger |
| Mulberry flat labor entry (project 5, `project-cost:1`, 14 Nov) | $200.00 | manual job cost entry, not from time |
| Mulberry time (project 5) | $0.30 | approved time |
| Labor burden on job costs (`burden`) | $195.71 | labor burden, 20% of labor, posted to 5000 |
| **Total ledger cost** | **$1,195.66** | ties to Profit & loss |

The labor report ($778.89) = Goldfinch time $490.29 + test $288.00 + Mulberry time $0.30 + unassigned time $0.30. It leaves out the $200.00 manual entry and the $195.71 burden. The $0.30 unassigned time is posted to account 6100 (payroll), not 5000.

So the $395.41 gap = $195.71 burden + $200.00 manual entry - $0.30 unassigned time posted elsewhere. It is fully explained.

## What ties out

- **Goldfinch: ties.** Recorded $511.65 = time $490.29 + materials $21.36.
- **Mulberry: ties.** Recorded $200.30 = $200.00 manual entry + $0.30 time.
- **Labor report vs ledger: differs by design, not by error.** The report counts time only. The ledger also includes the manual Mulberry entry and burden.

## Findings

1. **$288.00 of ledger cost is a test record.** It needs an owner yes to reverse or leave.
2. **$200.00 is a manual labor entry on Mulberry, not from time.** It has no time behind it in the labor report. Check whether it is real labor or a placeholder. It is the source of the project tile's $200.30.
3. **Burden of $195.71 is in the ledger but not in the labor report's cost column.** The report's footer says burden is the amount posted to the ledger, but the cost column leaves it out. This is the largest reason the two labor figures differ.
4. **The project tile and the ledger use different rules.** The project tile counts recorded costs plus approved labor not yet posted. The ledger counts posted entries only.

## Not done

- Reversing the $288.00 test labor, and confirming the $200.00 manual Mulberry entry, need your decision.
- No data was changed. Reversing the test labor and confirming the Mulberry manual entry each need an owner decision. The $395.41 gap is explained above.

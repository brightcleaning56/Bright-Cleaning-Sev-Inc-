# Marketing: decisions needed from the owner

Three decisions block the last marketing items. For each: what the system does today, the options, and a recommendation. Nothing here changes behaviour until you choose.

## 1. Consent for visitor tracking

**What it means.** When a visitor arrives from a campaign link, the site records which campaign brought them to the bid or contact form. Some privacy rules require visitors to agree to this first.

**What the system does today.**
- Reads campaign tags from the page address (UTM parameters and campaign ID). Does not read Google or Facebook click IDs.
- Skips visitors whose browser has Do Not Track on.
- Keeps the first campaign touch in the browser's session storage. That copy includes the full referring page address. When the lead is saved, the server keeps only the referring site's host name.
- Records each lead's consent as "unknown". There is no consent banner.

**Options.**
- A. Keep it as it is, and have counsel confirm that no banner is needed for this level of tracking.
- B. Add a consent banner, and only record campaign data for visitors who accept.

**Recommendation.** Option A until counsel answers. Counsel should confirm whether a banner is needed in Iowa and for visitors elsewhere. If counsel says a banner is needed, option B is a small change: the browser script waits for consent before storing anything.

**Who decides.** You, with counsel's advice.

## 2. How long visit records are kept

**What it means.** How long the records that link a lead to a campaign are kept.

**What the system does today.**
- Visit records (touchpoints and first/latest campaign) are deleted when their lead is deleted.
- Lifecycle events (proposal sent, payment received and similar) are kept with no lead attached.
- There is no time limit on visit records.

**Options.**
- A. 12 months, then delete visit records. Lead and event records stay.
- B. 24 months.
- C. Keep until the lead is deleted (today's behaviour).

**Recommendation.** Option A. It is the shortest period that still covers a full year of campaign reporting, and it limits how much visitor data is kept. Counsel should check it against the privacy policy.

**Who decides.** You, with counsel's check.

## 3. Revenue and profit definitions

**What it means.** The rules for what counts as money earned from a campaign and what counts as profit. These need your accountant's sign-off before any ROI number is shown.

**What the system does today.** The ROI screen shows spend and lead counts only. Revenue, cash collected, direct cost, gross profit and ROI all show a dash.

**Options for revenue.**
- A. Invoiced: the total of invoices issued for the lead's work.
- B. Paid: the money actually received.

**Options for profit.**
- A. Gross profit = revenue minus direct job costs recorded on the project.
- B. Gross profit = revenue minus direct job costs and labor burden.

**Recommendation.** Revenue as paid (option B), because it is the figure that can be reconciled to payments. Gross profit as option A to start, so it uses only costs already recorded on jobs. ROI = (gross profit minus campaign spend) divided by campaign spend, shown only when all three are reconciled.

**Who decides.** Your accountant, then you.

## What happens after you decide

Tell me the choice for each, and I will:
1. Update the browser script and the server rules to match (items 1 and 2).
2. Turn on the revenue and ROI figures on the ROI screen (item 3), with tests.
3. Update `docs/MARKETING_IMPLEMENTATION_STATUS.md`.

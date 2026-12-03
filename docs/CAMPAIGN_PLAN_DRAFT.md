# Google Ads campaign plan: DRAFT, not launched

Status: draft. No campaign has been created and no money has been spent. The owner must approve the budget and the items marked OWNER DECISION before anything goes live.

## Account and tracking (done)
- Customer account: Bright Cleaning Sev Inc, 462-811-4894 (manager account 760-676-4129).
- GA4 property: Bright Cleaning (567010306), linked to Ads.
- Conversion: "Submit lead form" from `generate_lead`, primary.
- Note: the conversion was created in the manager account. Confirm it also appears under 462-811-4894 before campaigns use it.

## OWNER DECISIONS
1. Daily budget. Suggested starting point: a small test budget, for example $10 to $20 per day, for 30 days, then review. OWNER DECISION.
2. Geography. Suggested: Des Moines metro only at first. Nearby towns only if the owner confirms they are served. OWNER DECISION.
3. Services to advertise first. Suggested order from the site: commercial janitorial, post-construction final cleaning, construction rough and punch-list cleaning. OWNER DECISION.
4. Landing pages. Suggested: `/request-a-quote.html` for search ads, with the matching service page in each ad group. OWNER DECISION.
5. Whether to pause until counsel reviews the privacy wording (see `docs/COUNSEL_REVIEW_PRIVACY.md`). Suggested: yes, if the review is not done before launch. OWNER DECISION.

## Proposed structure (for approval)
- One Search campaign, one ad group per service.
- Each ad group: 10 to 15 keywords in phrase and exact match, plus a negative keyword list (jobs, careers, DIY, free, home cleaning).
- Conversion goal: Submit lead form (`generate_lead`).
- Bidding: start with maximize clicks with a cap, then switch to maximize conversions after about 15 conversions.

## Before launch
- Confirm the conversion shows under 462-811-4894.
- Confirm billing and the payment method (owner only).
- Confirm the business name and website URL on the account.
- Review ad copy with the owner. Do not use claims that the business cannot back up.

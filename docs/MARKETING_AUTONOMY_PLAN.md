# Marketing autonomy plan: leads, sales, and marketing that run without anyone present

Status: proposal for owner review. Nothing in this document is built yet, and nothing here changes spend, publishing, or outreach without the owner's explicit approval.

## 1. What the system is for

One sentence: **turn each new lead into a booked job at the lowest cost per won contract, and keep doing that when nobody is logged in.**

That means four loops, each with a measurable result:

| Loop | Question it answers | Result it moves |
| --- | --- | --- |
| Lead capture | Is every request recorded, sourced, and answered fast? | Leads per week, response time |
| Lead to sale | Which leads become estimates, contracts, and paid jobs? | Won contracts, revenue per lead |
| Acquisition | Which spend brings in the leads that close? | Cost per won contract (not cost per lead) |
| Learning | What changed, did it help, and what do we try next? | Measured improvements, kept or reverted |

The current system covers pieces of each loop, but the loops are not connected. Spend is imported, leads are recorded, and attribution is first-touch, but nothing closes the cycle from a won job back into the decision about where the next dollar goes.

## 2. What already exists (verified in code)

- **Lead capture:** leads table, with source attribution (`marketing_attribution`, first-touch) and touchpoints.
- **Spend and campaigns:** `marketing_spend` by day, campaign records, provider connectors (Google Ads, Meta Ads, Search Console, Business Profile). Connector status is shown honestly.
- **Unattended analysis:** one daily review (6am Central, once per business day) plus a manual "run review" button. It writes tasks to `marketing_jobs` only when the condition is new, and resolves tasks whose condition has cleared.
- **Rule-based recommendations:** six task types (attribution review, campaign approval, content review, content proposal, provider setup, performance review). They come from fixed rules, not from measured outcomes.
- **Briefs:** AI Autopilot saves campaign briefs as drafts for AI Studio. Nothing publishes.
- **Guardrails already in place:** the system is labelled supervised; `external_execution_enabled` is false; owner-only activation for service areas; drafts are never publishable.

**The gap:** every recommendation is a rule, and no result is measured against the action taken. So the system can say "review campaign performance" every day, but cannot tell whether last month's change worked.

## 3. What current platforms do, and what we should borrow

Research sources (checked this session):
- Google Ads automation: Smart Bidding sets each bid from conversion data; automated rules apply fixed if-then changes that run within about 2 hours of their trigger. Google itself says rules must be monitored and refined. [support.google.com/google-ads/answer/7065882](https://support.google.com/google-ads/answer/7065882?hl=en) and [answer/2472779](https://support.google.com/google-ads/answer/2472779?)
- Meta Advantage+: moving toward end-to-end automation (audience, placement, budget, creative). Meta's own documentation says it is optional, and the trade press calls the timeline unverified. [mediapost](https://www.mediapost.com/publications/article/418580/meta-unveils-enhanced-ai-business-assistant-autom.html) and [emarketer](https://www.emarketer.com/content/meta-agentic-ai-gives-brands-more-control-while-automating-execution)
- Lead response and scoring (HubSpot, Salesforce): vendors report speed-to-lead as the biggest lever, and tiered scoring that weights high-intent actions (quote requests, pricing views) more than low-intent ones. These figures come from vendors, so treat them as directional. [HubSpot](https://www.hubspot.com/reduce-lead-response-time) and [Salesforce](https://www.salesforce.com/news/?p=82358)

What to take from them:

1. **Rules for the fast, reversible actions.** Google's automated rules are the model for "pause this ad group if cost per lead exceeds X for 3 days." The rule runs without a person, and the owner sets the threshold once.
2. **Learned models for bidding and budget, only where there is enough conversion data.** We do not have enough won-contract volume for this yet. Do not build it until there are roughly 30 or more won jobs per service area per quarter.
3. **Score leads by intent, then route them.** This is the cheapest high-value automation. It needs no spend and no outreach to build.
4. **Measure every change against its own baseline.** This is what Google's rules docs ask for and what our system lacks.

## 4. The autonomy ladder

Each action type sits on one rung, and the owner moves an action up a rung only by explicit choice.

| Rung | System behaviour | Example | Who decides |
| --- | --- | --- | --- |
| 0. Observe | Record and count | Leads by source, spend by day | Automatic |
| 1. Recommend | Write a finding with evidence and a confidence level | "Ankeny CPL is $48, 2x the average" | Automatic |
| 2. Draft | Prepare the artifact, do not send it | Campaign brief, outreach text, ad copy | Automatic |
| 3. Act, reversible and bounded | Take a safe action with a cap | Pause an ad group after N days over CPL target | Owner sets rule and cap once |
| 4. Act with approval | Take the action after a yes | Raise a budget, publish an ad, send a message | Owner, each time |

**Rule for this business, from existing standing instructions:** no spend increase, no publishing, no outreach to customers, and no ad account change happens at rung 4 or lower without the owner's explicit approval. The only actions that may run unattended are rung 0 to 2, and rung 3 limited to *pausing or reducing* spend (the safe direction). Rung 3 that *increases* anything stays at rung 4.

This gives the "works when nobody is there" behaviour without the system spending money or contacting customers on its own. **Decided by the owner (2026-12-12): safe-only unattended.** Rung 0 to 2 run on their own. Rung 3 is limited to pausing or reducing spend. Everything else waits for a yes.

## 5. Feature set, in build order

### Phase A: connect the loop (no AI cost, no provider risk)

1. **Lead scoring by intent.** Score each lead from its source and actions: quote form, phone, pricing page, repeat visit. Store the score and reason on the lead. Rule-based, deterministic, free to run.
2. **Speed-to-lead tracking.** Record the time from lead creation to first owner contact. Show the median and the share of leads answered within the target. This needs a "first contact" timestamp, which may require a small change in the lead portal.
3. **Won-job feedback.** Link each lead to its estimate, contract, and paid invoice (the tables exist in `server.js`). Compute won contracts and revenue per campaign. This is the single most important missing link: it turns cost per lead into cost per won job, and it lets ROI be shown honestly.
4. **Measured changes.** Every action (brief created, budget changed, area activated) records a baseline window. After 14 to 30 days the system reports the change against that baseline and marks it kept, reverted, or inconclusive.

### Phase B: rules that act safely (rung 3, reversible only)

5. **Auto-pause rules, owner-defined.** Example: pause an ad group if cost per won contract stays above the owner's cap for 14 days with at least N clicks. Logged, reversible in one click, and it never raises spend.
6. **Lead-response alerts.** If a new lead has no owner contact within the target time, send the owner an internal alert. The alert goes to the owner, never to the customer.

### Phase C: AI where judgment is needed (rung 1 to 2)

7. **Findings written by AI from structured data.** The AI reads a small, pre-computed summary (for example 30 rows of campaign-by-week metrics), not raw records. Cost is bounded per run.
8. **Brief generation on demand.** A brief is generated only when the owner clicks, or when an opportunity is approved. It is saved as a draft.
9. **Creative variations through AI Studio.** Only for approved briefs, and only as drafts.

### Phase D: learned models (only with enough data)

10. Bid and budget optimisation, and lead-quality prediction. Wait until the conversion volume in Phase A supports it.

## 6. How AI can save tokens

The cost problem is not the model; it is sending raw data to the model every time. The design below keeps the model out of routine work.

1. **Compute, do not ask.** Every metric (CTR, CPC, CPL, cost per won contract, conversion rate) is calculated in SQL. The model never does arithmetic on raw rows.
2. **Send only changes.** The daily review sends the model what changed since yesterday, not the full history. A quiet day costs close to zero.
3. **Cache by content.** Hash the input summary. If the hash matches the last run, reuse the stored output. No re-analysis of unchanged data.
4. **Right-size the model.** Classification, deduplication, and "is this worth a finding?" checks go to the smallest model. Only brief writing and multi-factor analysis use a larger one.
5. **Budget per day.** A hard token limit per day, with a logged counter. If the limit is reached, the system falls back to rules and says so on the screen.
6. **Batch, do not stream.** One scheduled run, not a conversation per record. Output is stored, so the screen reads from the database and makes no model call on page load.
7. **Templates for routine text.** Lead acknowledgements and standard alerts are templates with fields filled from data. The model is used only to draft new campaign copy.

Estimated effect: the daily review should send a few thousand tokens of changed summary, not the full history. Exact savings need measurement on real data before we commit to a number.

## 7. What the owner needs to decide

1. Confirm the autonomy boundary in section 4, or name the rung-3 actions you want to allow.
2. Set the target numbers: speed-to-lead target in minutes, cost-per-won-contract cap by service, and the daily AI token budget.
3. Confirm that first-contact timestamps can be recorded in the lead portal (a small change).
4. Confirm which won-job records are the source of truth: estimates, contracts, or invoices.

## 8. What this plan does not do

- It does not send messages, change ad accounts, or spend money without the owner's approval.
- It does not claim ROI. ROI appears only after won-job revenue is linked to campaign leads (Phase A, step 3), and until then the screen says so.
- It does not depend on the Google Business Profile connection, which is still blocked by the API quota (see docs/OWNER_ACTION_LIST.md).

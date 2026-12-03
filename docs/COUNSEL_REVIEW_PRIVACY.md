# Counsel review brief: website privacy page and Google Analytics

Status: draft for the owner to send to counsel. Nothing here has been reviewed by a lawyer.

## What to review
- Live page: https://brightclean.net/privacy.html (effective date shown on the page: November 1, 2026)
- Source: `public/privacy.html` in the repo

## Current analytics facts (as built)
- Google Analytics 4 property "Bright Cleaning" (property 567010306, data stream "Bright Clean Website", measurement ID G-KXN0JFWZ8G), under the Avyn Google account.
- The tag is loaded from `public/assets/ga.js`. Google signals and ad personalization signals are set to off in the tag config.
- The `generate_lead` event fires only when a website form succeeds (quote, contact, bid, career). It sends the form name only, never field values.
- Google Ads account 462-811-4894 is linked to the GA4 property:
  - Enable Personalized Advertising: OFF
  - Auto-tagging: ON
  - Analytics features inside Google Ads: ON
- A second GA4-to-Ads data sharing link: web metrics ON, GA4 audience import OFF.
- A Google Ads conversion (Submit lead form, `generate_lead`) imports from GA4.

## Wording that may not match the setup
1. Privacy page: the sentence "We have turned off Google advertising features" was inaccurate (auto-tagging and conversion import into Google Ads are on). It has been replaced with an accurate interim sentence about ad personalization and Google signals being off and conversion measurement through Google Ads. Counsel should confirm or edit that wording.
2. Privacy page lists Google Analytics as the only analytics provider. Confirm that is complete.
3. Confirm the opt-out text and the link to the GA opt-out add-on.
4. Confirm the "We do not use other advertising trackers" claim against the live site.

## Questions for counsel
1. Is the current disclosure enough for a GA4 tag plus an Ads link with auto-tagging and conversion import?
2. Should consent be asked before GA4 loads for visitors in regions that require it? The site currently loads GA4 without a consent banner.
3. Should the privacy page name Google Ads if the Ads link is kept?
4. Any other changes required before the Google Business Profile and Ads campaigns start?

## Where to change the text once counsel responds
- `public/privacy.html` (the "What we collect" paragraph, "Who can see it" paragraph)
- Then push; Render deploys automatically.

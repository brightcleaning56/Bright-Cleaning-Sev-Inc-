# Production readiness: checked 2026-12-06

Build checked: 43f9609c30ca (live). Test chain on HEAD: `npm test` exit 0, no FAIL lines. All 101 server and browser scripts pass a syntax check.

## Working now
- Live site healthy: database ok, errors in the last hour 1 (the Twilio text failure below).
- Backups: encrypted daily backups, newest 2026-12-06 16:30 UTC.
- AI on (claude-sonnet-5-5). Live 500s from the old crew-photo and duplicate-review routes are gone; the duplicate-review list returns 200.
- Google Ads connected; last sync 2026-12-06 with no error. Its token showed an expiry of 2026-12-04, but syncs still succeed, so the refresh works.

## Needs an owner action
1. **Twilio account suspended.** Texts and phone calls fail until Twilio is fixed (billing or verification). See the owner list.
2. **Outlook inbox not connected.** Customer auto-replies are on but idle until the Microsoft 365 connection is set up.

## Needs a decision
3. **Intro emails to new prospects send without approval** (switch on, 2026-12-06). The owner's rule is that outreach needs per-message approval. Confirm which rule stands.
4. **Open API leads (about 310).** The Grok feed is still running, per the owner's instruction. Intro emails skip these leads because they come from the API feed.

## Gaps not built yet
5. **AI spend logging and a monthly cap.** AI calls are not tracked by cost and nothing stops overspending.
6. **AI outcome feedback.** Nothing records whether an AI draft was sent, edited or accepted, so the AI cannot learn from results.
7. **Phone-width check.** The admin UI changes from this review were checked on desktop only.
8. **Content-security reports (corrected).** The live policy is enforced, not report-only. Its header is in place unless `CSP_ENFORCE_SCRIPTS` is set to 0. No public or admin page has an executable inline script (a security test checks this). The 13 reports are most likely from the homepage's JSON-LD block, which browsers do not run, or from a browser extension. The health screen previously showed the wrong flag; that is fixed.
9. **Health counters are all-time.** The system-health list keeps errors from weeks ago, which makes it look worse than it is. It should show errors from the last 24 hours.

## Verified in this review
- Live admin routes used by the screens return 200 (duplicate reviews, marketing providers, AI status, backups, system health).
- The admin sweep from earlier in the review loaded 22 screens with no JavaScript errors.

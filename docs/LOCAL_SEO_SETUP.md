# Local SEO: setup checklist (Google Business Profile, Search Console, website pages)

This is the owner checklist for the four "Not connected" cards on Marketing > Local SEO & areas.
Only you can do the Google sign-ins and create the Google accounts and keys. Nothing below changes a live
listing or page. Connections are read-only until a later release says otherwise.

Google Business Profile (GBP) and Search Console share one Google Cloud project and one OAuth client, so do
steps 1 to 3 once.

## 1. Google Cloud project and OAuth client (once)

1. In Google Cloud Console, create or choose a project named for Bright Clean.
2. Configure the OAuth consent screen (type: External, or Internal if the account is a Google Workspace).
   Add the owner's email as a test user while the app is unverified.
3. Create an OAuth 2.0 client ID (type: Web application).
   - Authorized redirect URIs (add both, one per line):
     - `https://brightclean.net/api/marketing/providers/google_business_profile/callback`
     - `https://brightclean.net/api/marketing/providers/search_console/callback`
4. Save the client ID and client secret. Do not paste them into chat or email. Add them in Render (step 4).

## 2. Search Console

1. In Google Search Console, confirm the property for `https://brightclean.net` is verified under the
   owner's Google account. Note whether it is a domain property or a URL-prefix property.
2. In the Cloud project, enable the **Google Search Console API**.
3. Nothing else is needed for read-only access. The connection reads search performance and index coverage.

## 3. Google Business Profile

1. Confirm the Bright Clean profile exists and is verified (see `OWNER_ACTION_LIST.md` item 1).
2. Request access to the Google Business Profile APIs. Google reviews these requests and can take days.
   Check the current request form and rules in Google's Business Profile API documentation before you submit.
3. In the Cloud project, enable the APIs Google approves for the account once access is granted.
4. Until access is approved, the Business Profile card stays "not connected." That is expected.

## 4. Render environment variables

Set these in Render for the `brightclean-web` service, then redeploy:

- `GOOGLE_OAUTH_CLIENT_ID` (from step 1)
- `GOOGLE_OAUTH_CLIENT_SECRET` (from step 1)
- `MARKETING_TOKEN_KEY` (already set for Google Ads and Meta; reuse it, do not create a second key)

The connector code for these two providers is not built yet. These variables are used once it is.

## 5. Website location pages (no CMS needed)

The site's location pages are static HTML files in `public/service-areas/`. There is no CMS to connect.
The "Published location pages" card can count these files once the connector is built. Tell me if you
want a different source.

## 6. Connect (after the code is built)

1. Sign in to the admin as the owner. Open Marketing > Local SEO & areas.
2. Click **Connect** on each card and approve the Google sign-in.
3. Confirm the card shows the connected account. Check that the figures match what you see in Google.

## What to send back to continue

- Confirmation that the Cloud project and OAuth client exist (not the secret itself).
- Whether the Search Console property is a domain or URL-prefix property.
- The status of the Business Profile API access request.

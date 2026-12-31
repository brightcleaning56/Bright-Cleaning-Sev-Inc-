# Calling Center: read-only system audit (first pass), 2026-12-31

Scope: code and database schema review only. No live calls, texts, recordings, consent saves, or deployments were made. Status key: PASS = implemented and verified by an automated test or a live check (none yet in this pass); PARTIAL = implemented with gaps; FAIL = found not to work as intended in code; NOT IMPLEMENTED; NOT VERIFIED = code exists but no evidence it works end to end. Nothing here is a PASS yet.

## 1. Architecture map (from code)

| Area | Files | Routes (main) |
|---|---|---|
| Call workspace, live controls | calls2.js (1459 lines), callcenter.js | /api/admin/calls/live, /live/:sid/{whisper,listen,hear,accept,take-over,hand-back,end}, /calls/phone/hangup, /calls/:id/control |
| Dialing and browser calls | calls2.js | /api/admin/calls/dial, /calls/browser-start, /test-call |
| Call records and detail | suite.js, calls2.js, callcenter.js | /api/admin/calls, /calls/:id/detail, /calls/:id/context, /calls/:id/customer, /calls/:id/lead |
| Recording and consent | recording-consent.js, calls2.js 793-845 | /calls/:id/recording-consent (GET, POST), /recording/start, /recording/stop, /recording (GET, plays from provider) |
| Provider webhooks | calls2.js | /api/webhooks/twilio/{call-notice,recording,callback-dial} |
| Follow-ups and callbacks | followups.js, calls2.js 1322-1352 | /outbound-callbacks, /leads/:id/callback-request, /calls/:id/work |
| Transcripts and AI | calls2.js 1415-1445, ai.js 364-408, call-review.js | /calls/:id/{ai-notes,ai-script,transcribe,transcribe-status}, /calls/:id/transcript, /call-learning, /call-review |
| SMS | comms.js | (see section 4) |
| Issues from calls | issues.js 191 | /calls/:id/issue |

Database tables (from code): call_recording_consent, call_consent_history, contact_consent (recording-consent.js); call records (suite.js `calls` table). Not inspected in detail in this pass.

## 2. The screenshot controls

| Control | What the code does | Status |
|---|---|---|
| Consent answer dropdown | The select always lists "Customer consent received" first, and no option is selected from the stored status. The form therefore shows "consented" as the answer even when nothing has been recorded. | **FAIL (UI defect):** default looks like a recorded answer. Cause: admin.js ~6234 renders the select with no `selected` based on `d.consent.status`. |
| Consent status line ("not yet requested") | Shown from stored state (`RC.getConsent`, default status `not_asked`). | Consistent with the code. |
| Evidence field (empty) | Save is refused unless evidence is 3-300 characters (recording-consent.js:53). | PASS in code (refusal exists). Not verified live. |
| Save consent | POST /recording-consent: writes call_recording_consent, call_consent_history and contact_consent; logs access. | NOT VERIFIED (no live save). |
| Recording: Available / Start recording disabled | Start is refused when `RC.startBlock` returns a reason (recording disabled, AI-handled, conference, not live, no consent). The screenshot's disabled button matches a block reason, which the UI shows only under the button. | Logic present. Which block applied in the screenshot is NOT VERIFIED. |
| Recording enabled setting | The recording message says recording is disabled until counsel approves wording and the owner enables it. | Owner decision; not a defect. |
| Outcome "Dialing" vs dropdown "Connected" | Two separate values. The top status and the outcome dropdown are not derived from one call-state model. | **FAIL (design):** inconsistent state sources. Cause not yet traced to a specific field pair; needs live call-state trace. |
| Follow-up date/time and Set follow-up | Route for callback requests exists (leads/:id/callback-request, outbound-callbacks). Persistence not traced in this pass. | NOT VERIFIED. |
| Complete & close, Wait, Schedule, Do not call, Cancel | Control route /calls/:id/control exists (GET and POST). Action set not traced. | NOT VERIFIED. |
| Mute, keypad, hold, transfer, add call | Provider-side controls; not found as separate routes in this pass. | NOT VERIFIED. Needs telephony trace. |
| Text messaging (templates, send, delivery) | See section 4. | NOT VERIFIED. |

## 3. Defects confirmed by code reading

- **C-1 (FAIL, UI):** the consent answer defaults to "Customer consent received". An employee who saves without choosing will record a consent answer. The evidence check blocks saving with no evidence, but the default is still misleading. Fix: no default selection; the choice must be made explicitly. Test: render with no stored consent and assert no option is pre-selected.
- **C-2 (FAIL, UI):** the status badge shows the stored outcome ("Dialing", or a legacy value like "Answered"), but the outcome dropdown has no option for that value. Its markup (admin.js ~6126) marks an option "selected" only when it matches, so with no match the browser shows the first option, "Connected". The stored value and the dropdown can therefore disagree. Confirmed in code; live sample call 227 has stored outcome "Answered", which is not in the dropdown list. Fix: show the stored value as an explicit option, or show "Not set" until an employee chooses one. Test: for each stored outcome, the dropdown shows that outcome, or "Not set".
- **C-3 (verified live, status only):** phone controls are enabled on the live site (GET /api/admin/calls/227/control returns enabled: true). Mute, hold, transfer and add call are therefore active. Their actions were not exercised.

## 3a. Follow-up and call completion (second pass)

- **Set follow-up (ccTaskSave):** the UI sends two requests, not one: first POST /calls/:id/work with action "schedule" (the date), then PATCH /calls/:id with the time, type and status. If the second request fails, the date is saved without the time or type, and the employee sees an error. **C-4 (FAIL, partial save):** fix with one server action that saves all three together. Test: force the second step to fail and assert nothing is left half-saved.
- **Backend call actions** (work-engine.js: complete/handle, wait, schedule, cancel, reopen, do_not_call, assign): PARTIAL. Automated tests exist and are in the chain: call-queue-test (39 checks, including an impossible callback date refused and a guard on a call already scheduled) and work-engine-test (34 checks). These cover the engine, not the buttons.
- **Buttons to actions** (Complete & close, Wait, Schedule, Do not call, Cancel): the mapping from each button to its action was not traced in this pass. NOT VERIFIED.
- **Live follow-up and completion:** not run. Needs approval and a test call.

## 3b. Telephony controls (third pass)

- **Server actions** (call-control.js): hold, resume, add, transfer. Each goes through one Twilio conference call. Transfer only to numbers on the approved list (PHONE_TRANSFER_NUMBERS). PARTIAL: the code exists; call-hold-test (8 checks in the chain) covers hold; transfer failure paths are barely covered.
- **C-5 (FAIL, partial transfer):** transfer adds the new number first, then removes the staff member. If the removal fails, the new number stays in the call and the staff member stays too, with no rollback, and the error is what the employee sees. Fix: check and roll back the add when the removal fails. Test: force the removal to fail and assert the added leg is removed or reported.
- **C-6 (documentation mismatch):** the header of call-control.js says "Not verified on live calls yet: check with a real call before turning it on." The live site has PHONE_CONTROLS_ENABLED on (C-3). The controls are therefore running live without the check the file asks for. This needs an owner decision.
- **Mute and keypad:** no server action exists for either (ACTIONS = hold, resume, transfer, add). The UI contains "mute" in several places and "keypad" once, so they are most likely browser-side. NOT VERIFIED; needs a test with a real browser call, which is not authorized yet.

## 3c. Notes, texts, files (fourth pass)

- **Call notes (ccNoteSave):** a note goes to the customer's notes, the lead's activity, or appends to the call summary when there is neither. Retrieval is through the communication history (comms.js). PARTIAL: the save paths exist; no test covers them, and no live save was made. Save and edit of an existing note were not traced.
- **AI call drafting (ai-notes, ai-script, transcribe):** routes exist (calls2.js 1415-1445). NOT VERIFIED: no test, and output quality was not checked.
- **Texts from a call (POST /api/admin/messages/sms, followups.js:280):** the route checks the body, the number, and whether texting is set up; it refuses a repeat of the same text to the same number within 10 minutes, records every attempt, and writes the result into the call history. Delivery receipts go to /api/webhooks/twilio/sms-status (clientmsgs.js:233), which updates the stored status. PARTIAL: no automated test covers SMS (no sms test file in the chain).
- **C-7 (FAIL, duplicate protection):** the send route stores a new text as status "Sent" (capital S). The delivery receipt then changes the status to lowercase, for example "delivered". The 10-minute duplicate check looks only for "Sent", so once a text is delivered, the same text to the same number is no longer refused. Whether a double click gets through depends on timing, but the protection is lost after delivery. Fix: check all non-failed statuses. Test: send, mark delivered, send again, and assert a refusal.
- **Call files (upload, view, download, associate):** no call-specific file route was found in this pass. NOT IMPLEMENTED for calls unless the customer file routes are reached from a call; not traced.

## 4. Not yet audited (required before any PASS)

- Live call controls (mute, keypad, hold, transfer, add call) against the telephony provider.
- Call outcomes (connected, no answer, voicemail, callback, not interested, DNC) and their database writes.
- Follow-up persistence and callback creation.
- Call notes: enter, save, edit, retrieve; AI drafting.
- SMS: templates, send, provider response, delivery status, history (comms.js is 81 lines; its send path needs review).
- Files upload and association; customer timeline.
- Concurrency, refresh, navigation, duplicate clicks, server restart during a call (the required test scenarios).

## 5. Required tests before any PASS

For each control: UI result, API result, database result, provider result, audit result, and the scenarios listed in the owner's directive (success, missing data, invalid input, network loss, provider failure, duplicate click, refresh, navigate away, two employees on one customer, unexpected disconnect, server restart). None have been run in this pass.

## 5a. Status summary (end of first full pass)

| Area | Status | Defects |
|---|---|---|
| Recording consent answer | FAIL | C-1 |
| Call outcome display | FAIL | C-2 |
| Phone controls (live) | PARTIAL, enabled live without the check the code asks for | C-3, C-6 |
| Set follow-up | FAIL | C-4 |
| Call completion engine | PARTIAL (tests in chain) | none found in code |
| Transfer | FAIL on failure path | C-5 |
| Mute, keypad | NOT VERIFIED (browser side) | none |
| Call notes | PARTIAL | none found in code |
| AI call drafting | NOT VERIFIED | none |
| Texts from a call | FAIL on duplicate protection | C-7 |
| Call files | NOT IMPLEMENTED for calls (not traced) | none |
| Live tests of any control | NOT RUN | none |

Priority order for corrections: C-7 (duplicate texts), C-5 (transfer), C-4 (partial follow-up save), C-1 and C-2 (default values shown as answers), C-6 (decision on live controls).

## 6. What is NOT claimed

- No control in the screenshot is marked PASS.
- No live call, text, recording or consent was tested.
- Telephony and SMS provider behavior is not verified.

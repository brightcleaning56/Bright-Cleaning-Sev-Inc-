# Bright Clean Marketing AI — target operating model

## Objective
Turn Marketing & Growth into a dedicated, supervised marketing operations application connected to Bright Clean Operations. It should reduce routine manual marketing work while preserving owner control over money, claims, customer communications, and external publishing.

## Operating workflow
1. Read approved business knowledge: service catalogue, service territories, brand assets, pricing rules approved for public use, operating capacity, CRM outcomes, estimates, proposals, contracts, projects, invoices, payments, and accounting-approved cost definitions.
2. Discover and qualify target companies and projects using permitted data sources. Record source, date, confidence, contact provenance, and review state. Do not scrape restricted sources or invent decision-maker details.
3. Analyze demand and historical performance by service, market, audience, channel, qualified lead, proposal, contract, collected revenue, and verified contribution margin.
4. Create a strategy brief and campaign plan. Draft campaign variants for general contractors, multifamily/property managers, and commercial facilities.
5. Generate creative assets: brochures, service sheets, ad images, social graphics, email layouts, landing-page copy, and campaign-specific variants. Store source prompt, brand-kit version, output, dimensions, rights/provenance, and approval status.
6. Route every item through review rules. Owner approval is required for budget changes, external launch, pricing/discount claims, guarantees, new service-area claims, and material changes to public-facing business statements.
7. Execute only through authorized provider integrations. Persist provider IDs, request/response metadata, delivery status, retries, and idempotency keys. A UI status must never imply publication or delivery without provider confirmation.
8. Synchronize leads and touchpoints to the existing canonical CRM. Keep marketing attribution separate from CRM lifecycle status and never create duplicate customer or accounting records.
9. Reconcile campaign spend with provider statements and downstream revenue/cost with accounting. Do not call contract value, invoice value, cash collected, gross profit, contribution profit, and operating profit interchangeable.
10. Learn from verified outcomes. Recommend reallocations and creative changes; apply only within owner-approved guardrails.

## Required application workspaces
- Command Center: active runs, approvals, exceptions, spend guardrails, qualified leads, proposal/contract outcomes, and verified ROI.
- AI Autopilot: scheduled analysis, work queue, approvals, run history, retries, pause/resume, and audit log.
- Market Intelligence: target accounts, projects, service fit, geography, source provenance, confidence, exclusions, and deduplication.
- Strategy: audience, offer, service, geography, channel mix, budget recommendation, landing page, success metric, and assumptions.
- Campaign Manager: editable campaign plans, variants, budgets, approvals, launch state, provider identifiers, and performance.
- Creative Studio: reusable brand kit, brochure builder, image generation, ad variants, email templates, social graphics, asset library, and review history.
- Content Calendar: draft, review, approved, scheduled, published, failed, and archived states.
- Lead Nurture: consent-aware sequences, suppression lists, frequency caps, opt-outs, reply detection, and CRM handoff.
- SEO & Website: approved service areas, landing pages, analytics, search console, canonical/duplicate checks, and form attribution.
- Attribution & ROI: first/last touch, assisted touches, lead-to-proposal-to-contract journey, imported spend, collected revenue, and accounting-approved cost/margin.
- Settings: providers, secrets, permissions, brand rules, consent, budgets, automation policies, retention, and audit exports.

## Current ZIP implementation update
This ZIP now includes an AI Autopilot workspace and API routes that analyze current marketing records and create actionable, idempotent work items. Users can complete or dismiss each work item. The analysis is intentionally supervised and does not send messages, publish content, alter provider accounts, change CRM statuses, or spend money.

The existing source status document remains authoritative for limitations: provider OAuth/sync/publishing, complete lifecycle attribution, full financial reconciliation, and staging/UAT/release approval remain unfinished. The new Autopilot screen must not be represented as a fully autonomous AI marketing department yet.

## Integration and production gates
- AI provider: secure server-side secret, provider abstraction, model/version logging, cost limits, timeout/retry controls, prompt-injection defenses, approved data retrieval, and output validation.
- Creative generation: image generation provider, asset storage, file scanning, dimensions/format validation, rights/provenance metadata, and human approval.
- Google/Meta: OAuth with least privilege, verified account identity, campaign-level read/write scopes, webhook signature validation, rate limits, sync reconciliation, and provider-confirmed publishing.
- Email: authorized Microsoft 365 or approved sending provider, verified domain, SPF/DKIM/DMARC, consent/suppression, unsubscribe, bounce/complaint handling, and rate limits.
- Market research: permitted sources, provenance, freshness, contact confidence, duplicate resolution, and suppression/opt-out handling.
- Accounting: written definitions for earned revenue, cash collected, direct costs, gross profit, contribution profit, operating profit, and campaign attribution windows.
- Security: tenant/role checks, encrypted secrets, CSRF protection, audit events, retention controls, malware scanning, and no tokens in browser storage.
- Operations: job idempotency, bounded retries, dead-letter queue, run history, alerting, pause switch, and rollback procedure.

## Release acceptance
A feature is complete only when its UI control invokes a real authorized action, its API validates permissions and inputs, the database state is persisted, the result is visible in the correct workspace, errors are recoverable, audit history exists, and automated plus browser tests pass. Placeholder controls must be disabled and labeled honestly until their integration is operational.

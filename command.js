// Bright Clean Command Center: real figures only. Modules that need an outside account report
// "not connected" with what is required, instead of showing sample data.
module.exports = function mountCommand(app, ctx) {
  const { db, auth } = ctx;
  const roleOfReq = req => { const e = String((req.user && req.user.email) || '').toLowerCase(), ow = String(ctx.adminEmail || process.env.ADMIN_EMAIL || '').toLowerCase(); if (ow && e === ow) return 'owner'; return ((db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e) || {}).role) || 'staff'; };

  db.exec(`CREATE TABLE IF NOT EXISTS payments(
    id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, amount REAL NOT NULL, note TEXT,
    received_at TEXT NOT NULL, recorded_by TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS payments_received ON payments(received_at);`);

  const iso = d => d.toISOString();
  const pct = (cur, prev) => prev > 0 ? Math.round((cur - prev) / prev * 100) : null;
  const one = (sql, ...a) => db.prepare(sql).get(...a);

  app.get('/api/admin/command-center', auth, (req, res) => {
    // Collected and invoice money are for owners, managers and office staff. Other roles keep the proposal, pipeline and work figures.
    if (!require('./roles').seesMoney(roleOfReq(req))) { const send = res.json.bind(res); res.json = body => { if (body && body.kpis) { delete body.kpis.collected_month; delete body.kpis.collected_period; delete body.kpis.invoice_tiles; if (body.kpis.attention && body.kpis.attention.parts) delete body.kpis.attention.parts.overdue_invoices; } return send(body); }; }
    const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const now = new Date();
    const from = iso(new Date(now - days * 864e5)), prevFrom = iso(new Date(now - 2 * days * 864e5));
    const bz = require('./bizdate');
    const monthStart = iso(new Date(now.getFullYear(), now.getMonth(), 1));
    const today = bz.today(now);
    // Business dates for the collected windows (Central by default), so a payment lands on the day it was received on the business clock.
    const monthDay = today.slice(0, 7) + '-01';
    const d30Day = bz.today(new Date(now - 30 * 864e5));
    const fromDay = bz.today(new Date(now - days * 864e5)), prevFromDay = bz.today(new Date(now - 2 * days * 864e5));

    const leadsIn = (a, b) => one(`SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND created_at>=? AND created_at<?`, a, b).n;
    const sentIn = (a, b) => one(`SELECT COUNT(*) n, COALESCE(SUM(proposal_total),0) v FROM estimates WHERE sent_at>=? AND sent_at<?`, a, b);
    const wonIn = (a, b) => one(`SELECT COUNT(*) n, COALESCE(SUM(proposal_total),0) v FROM estimates WHERE archived_at IS NULL AND status='Approved' AND COALESCE(decided_at,updated_at)>=? AND COALESCE(decided_at,updated_at)<?`, a, b);
    const nowIso = iso(now);
    const leads = leadsIn(from, nowIso), leadsPrev = leadsIn(prevFrom, from);
    const sent = sentIn(from, nowIso), sentPrev = sentIn(prevFrom, from);
    const won = wonIn(from, nowIso), wonPrev = wonIn(prevFrom, from);
    // Collected = payments received less refunds paid out (refunds live in their own table, dated by refund_date).
    const refundsIn = (a, b) => { try { return b ? one(`SELECT COALESCE(SUM(amount),0) v FROM refunds WHERE refund_date>=? AND refund_date<?`, a, b).v : one(`SELECT COALESCE(SUM(amount),0) v FROM refunds WHERE refund_date>=?`, a).v; } catch { return 0; } };
    const collectedMonth = Math.round((one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE status<>'Void') AND received_at>=?`, bz.startUTC(monthDay)).v - refundsIn(monthDay)) * 100) / 100;
    // Command Center invoice tile: money received in the last 30 days (fixed window, like the mockup's "Collected (30 days)")
    const d30 = d30Day;
    const collected30 = one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE status<>'Void') AND received_at>=?`, bz.startUTC(d30)).v - refundsIn(d30);
    // Revenue tile: money collected in the selected period, compared with the period before it
    const collectedPeriod = one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE status<>'Void') AND received_at>=?`, bz.startUTC(fromDay)).v - refundsIn(fromDay);
    const collectedPrev = one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE status<>'Void') AND received_at>=? AND received_at<?`, bz.startUTC(prevFromDay), bz.startUTC(fromDay)).v - refundsIn(prevFromDay, fromDay);
    const callNextDue = require('./call-next-action').pastDueCount(db, today, require('./bizdate').hhmm(now));
    const followUpsToday = one(`SELECT COUNT(*) n FROM calls WHERE follow_up_date = ? AND COALESCE(follow_up_done,0)=0`, today).n;
    const activeProjects = one(`SELECT COUNT(*) n FROM projects WHERE status NOT IN ('Completed','On Hold','Cancelled','Archived')`).n;

        // Command Center invoice tiles: what is open, what is overdue, and what came in this month
    // Owed = amount + sales tax - paid (the same figure the receivables tie-out and aging use).
    const hasTaxCol = db.prepare('PRAGMA table_info(invoices)').all().some(c => c.name === 'tax_amount');
    const owedExpr = hasTaxCol ? 'amount+COALESCE(tax_amount,0)' : 'amount';
    const overdueInvoices = one(`SELECT COUNT(*) n FROM invoices WHERE status NOT IN ('Paid','Void','Draft') AND due_date<>'' AND due_date IS NOT NULL AND due_date<? AND COALESCE(paid_amount,0)<${owedExpr}`, today).n;
    const invOpen = one(`SELECT COUNT(*) n, COALESCE(SUM(${owedExpr}-COALESCE(paid_amount,0)),0) v FROM invoices WHERE status NOT IN ('Paid','Void','Draft') AND COALESCE(paid_amount,0)<${owedExpr}`);
    const invOver = one(`SELECT COUNT(*) n, COALESCE(SUM(${owedExpr}-COALESCE(paid_amount,0)),0) v FROM invoices WHERE status NOT IN ('Paid','Void','Draft') AND COALESCE(paid_amount,0)<${owedExpr} AND due_date<>'' AND due_date IS NOT NULL AND due_date<?`, today);
    const lateProjects = one(`SELECT COUNT(*) n FROM projects WHERE status NOT IN ('Completed','On Hold','Cancelled') AND due_date<>'' AND due_date IS NOT NULL AND due_date<?`, today).n;
    // Converted leads (customer_id set) are no longer leads, so they are not counted; the Leads "Not contacted" tab uses the same rule.
    const staleLeads = one(`SELECT COUNT(*) n FROM leads WHERE kind IN ('bid','inquiry') AND status='New' AND customer_id IS NULL AND created_at<?`, iso(new Date(now - 2 * 864e5))).n;
    const iss = one(`SELECT SUM(type='complaint') complaints, SUM(type<>'complaint' AND due_date IS NOT NULL AND due_date<>'' AND due_date<?) overdue FROM customer_issues WHERE status NOT IN ('Resolved','Verified','Closed')`, today);
    const openComplaints = iss.complaints || 0, overdueItems = iss.overdue || 0;
    const awaitingApproval = require('./approvals').pendingCount();
    const failedEmails = one(`SELECT COUNT(*) n FROM automation_log WHERE status='failed' AND kind NOT LIKE 'ai_%' AND created_at>=?`, iso(new Date(now - 7 * 864e5))).n;

    // Sales pipeline, four stages (same data as before, shown as Leads, Qualified, Proposal, Won):
    // Leads = open bid requests, Qualified = estimates in progress (Draft/Ready), Proposal = sent or viewed, Won = approved in the period.
    const pipeline = [
      { stage: 'Leads', ...one(`SELECT COUNT(*) n, 0 v FROM leads WHERE kind='bid' AND status NOT IN ('Won','Lost','Archived')`), valued: true },
      { stage: 'Qualified', ...one(`SELECT COUNT(*) n, COALESCE(SUM(proposal_total),0) v FROM estimates WHERE status IN ('Draft','Ready')`), valued: true },
      { stage: 'Proposal', ...one(`SELECT COUNT(*) n, COALESCE(SUM(proposal_total),0) v FROM estimates WHERE archived_at IS NULL AND status IN ('Sent','Viewed')`), valued: true },
      { stage: 'Approved', n: won.n, v: won.v, valued: true }
    ];

    const scopes = one(`SELECT COUNT(*) total, SUM(CASE WHEN pricing_method='hourly' THEN (production_rate IS NULL OR production_rate<=0) ELSE unit_price IS NULL END) missing FROM scope_items WHERE active=1`);
    const viaPostmark = !!process.env.POSTMARK_TOKEN;
    const emailReady = viaPostmark || !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    const aiKey = !!process.env.ANTHROPIC_API_KEY;
    // Set by ai.js when Anthropic refuses for credit or key; cleared on the next successful call.
    const aiBlock = app.locals.aiBlock ? app.locals.aiBlock() : null;

    res.json({
      days,
      kpis: {
        new_leads: { value: leads, change: pct(leads, leadsPrev) },
        proposals_sent: { value: sent.n, amount: sent.v, change: pct(sent.n, sentPrev.n) },
        won: { value: won.n, amount: won.v, change: pct(won.n, wonPrev.n) },
        collected_month: { value: collectedMonth },
        collected_period: { value: Math.round(collectedPeriod * 100) / 100, change: pct(collectedPeriod, collectedPrev) },
        invoice_tiles: { open: invOpen, overdue: invOver, collected_month: collectedMonth, collected_30: Math.round(collected30 * 100) / 100 },
        active_projects: { value: activeProjects },
        attention: { value: overdueInvoices + lateProjects + staleLeads + failedEmails + openComplaints + overdueItems + awaitingApproval + followUpsToday + callNextDue,
          parts: { awaiting_approval: awaitingApproval, open_complaints: openComplaints, overdue_tasks: overdueItems, overdue_invoices: overdueInvoices, late_projects: lateProjects, leads_waiting_2_days: staleLeads, failed_emails_7_days: failedEmails, follow_ups_today: followUpsToday, call_next_steps_past_due: callNextDue }, follow_ups_today: followUpsToday, call_next_steps_past_due: callNextDue }
      },
      pipeline,
      activity: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 6').all(),
      modules: {
        email: { connected: emailReady, label: 'Email', status: emailReady ? `Sending enabled via ${viaPostmark ? 'Postmark' : 'Microsoft 365'} (outgoing only)` : 'Not set up',
          needs: emailReady ? 'Inbox inside Bright Clean needs a Microsoft 365 app registration.' : 'Add POSTMARK_TOKEN in Render (Postmark server API token). The full inbox needs a Microsoft 365 app registration.' },
        calls: process.env.TWILIO_AUTH_TOKEN ? { connected: true, label: 'Call Center', status: 'Connected (Twilio): calls ring your phones, log, record and transcribe automatically', needs: '' } : { connected: false, label: 'Call Center', status: 'Not connected', needs: 'Add TWILIO_AUTH_TOKEN in Render and point the Twilio number at /api/webhooks/twilio/voice.' },
        blueprint: aiBlock ? { connected: false, label: 'AI (takeoff & leads)', status: 'Paused: ' + (aiBlock.code === 'AI_CREDIT' ? 'the Anthropic account has no credit left' : 'the ANTHROPIC_API_KEY was rejected'), needs: aiBlock.code === 'AI_CREDIT' ? 'Add credit under Plans & Billing in Anthropic. AI starts again on the next call.' : 'Paste a valid key into ANTHROPIC_API_KEY in Render. AI starts again on the next call.' }
          : { connected: aiKey, label: 'AI (takeoff & leads)', status: aiKey ? 'On: leads are triaged automatically; AI takeoff runs from Drawings' : 'Off', needs: aiKey ? '' : 'Add ANTHROPIC_API_KEY in Render to turn on AI lead triage, reply drafts, call notes and drawing takeoff.' },
        scopes: { connected: scopes.total > 0 && !scopes.missing, label: 'Cleaning scopes', status: scopes.missing ? `${scopes.total - scopes.missing} of ${scopes.total} items priced` : 'All items priced', needs: scopes.missing ? `${scopes.missing} items have no price yet. Price or archive them under Cleaning scopes; import the price book for your standard rates.` : '' }
      }
    });
  });

  // ---- Live metrics with drill-down. Each metric is defined ONCE; the same WHERE builds the count and the list,
  // so the number on the card always matches the records behind it. ----
  const bd = () => require('./bizdate').today(), addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const since = days => new Date(Date.now() - days * 864e5).toISOString();
  const OPEN_ISSUE = "status NOT IN ('Resolved','Verified','Closed')";
  // Resolved at request time: on a fresh database the tax column is added after this module mounts.
  const invOwed = () => require('./invoice-owed').owedSql(require('./invoice-owed').hasTaxColumn(db));
  const M = [
    // Sales
    { key: 'new_leads', group: 'Sales', label: 'Leads received', table: 'leads', where: d => ["kind IN ('bid','inquiry') AND created_at>=?", [since(d)]], title: "COALESCE(company,contact_name,'Lead')", sub: "COALESCE(service,project_name,status)", date: 'created_at', view: 'leads', open: 'lead', period: true },
    { key: 'uncontacted_leads', group: 'Sales', label: 'Leads not contacted (2+ days, all time)', table: 'leads', where: () => ["kind IN ('bid','inquiry') AND status='New' AND customer_id IS NULL AND created_at<?", [since(2)]], title: "COALESCE(company,contact_name,'Lead')", sub: "COALESCE(phone,email,'')", date: 'created_at', view: 'leads', open: 'lead', alert: true },
    { key: 'bids_due_7', group: 'Sales', label: 'Bids due in 7 days', table: 'leads', where: () => ["kind='bid' AND bid_due_date>=? AND bid_due_date<=? AND status NOT IN ('Won','Lost','Archived','Proposal Sent')", [bd(), addDays(bd(), 7)]], title: "COALESCE(project_name,company,'Bid')", sub: "'Due '||bid_due_date", date: 'bid_due_date', view: 'leads', open: 'lead', alert: true },
    { key: 'estimates_in_progress', group: 'Sales', label: 'Estimates in progress', table: 'estimates', where: () => ["status IN ('Draft','Ready')", []], title: "COALESCE(project_name,company,customer_name)", sub: "status", amount: 'proposal_total', date: 'created_at', view: 'proposals', open: 'estimate' },
    { key: 'proposals_awaiting', group: 'Sales', label: 'Proposals awaiting the customer', table: 'estimates', where: () => ["archived_at IS NULL AND status IN ('Sent','Viewed')", []], title: "COALESCE(project_name,company,customer_name)", sub: "status", amount: 'proposal_total', date: 'sent_at', view: 'proposals', open: 'estimate' },
    { key: 'contracts_unsigned', group: 'Sales', label: 'Contracts not yet signed', table: 'contracts', where: () => ["archived_at IS NULL AND COALESCE(signature_status,'Not sent')<>'Signed' AND status NOT IN ('Closed','Cancelled','Void','Archived')", []], title: "COALESCE(title,company,customer_name)", sub: "COALESCE(signature_status,'Not sent')", amount: 'value', date: 'created_at', view: 'contracts', open: 'contract' },
    // Operations
    { key: 'jobs_today', group: 'Operations', label: 'Jobs today', table: 'visits', where: () => ["date=? AND COALESCE(status,'') NOT IN ('Cancelled')", [bd()]], title: 'title', sub: "COALESCE(start_time,'')||CASE WHEN dispatched_at IS NULL THEN ' · not dispatched' ELSE ' · dispatched' END", date: 'date', view: 'schedule' },
    { key: 'not_dispatched', group: 'Operations', label: 'Jobs next 2 days not dispatched', table: 'visits', where: () => ["date>=? AND date<=? AND dispatched_at IS NULL AND COALESCE(status,'') NOT IN ('Cancelled','Completed')", [bd(), addDays(bd(), 2)]], title: 'title', sub: "date||' '||COALESCE(start_time,'')", date: 'date', view: 'schedule', alert: true },
    { key: 'failed_inspections', group: 'Operations', label: 'Failed inspections (period)', table: 'inspections', where: d => ["passed=0 AND COALESCE(date,created_at)>=?", [since(d).slice(0, 10)]], title: 'area', sub: "'Score '||COALESCE(score,'—')", date: 'date', view: 'quality', alert: true, period: true },
    // Same rule as the Tasks queue (workqueue.js): follow-ups that belong to a lead or call are shown on that record, not counted here twice.
    { key: 'overdue_tasks', group: 'Operations', label: 'Overdue tasks & issues', table: 'customer_issues', where: () => [OPEN_ISSUE + " AND due_date IS NOT NULL AND due_date<>'' AND due_date<?" + " AND id NOT IN (SELECT follow_up_issue_id FROM leads WHERE follow_up_issue_id IS NOT NULL) AND id NOT IN (SELECT callback_issue_id FROM calls WHERE callback_issue_id IS NOT NULL) AND NOT (type='follow_up' AND title LIKE 'Follow up: %')", [bd()]], title: 'title', sub: "'Due '||due_date||' · '||priority", date: 'due_date', view: 'issues', open: 'issue', alert: true },
    { key: 'open_complaints', group: 'Quality', label: 'Open complaint cases', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status NOT IN ('RESOLVED','CLOSED')", []], alert: true },
    { key: 'complaints_today', group: 'Quality', label: 'New complaints (last 24 h)', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["created_at>=?", [since(1)]] },
    { key: 'complaints_unassigned', group: 'Quality', label: 'Awaiting assignment / info', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status IN ('NEW','TRIAGE','INFO_NEEDED')", []], alert: true },
    { key: 'complaints_investigating', group: 'Quality', label: 'Being investigated', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status IN ('ASSIGNED','INVESTIGATING')", []] },
    { key: 'complaints_corrective', group: 'Quality', label: 'Corrective actions outstanding', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status='CORRECTIVE_ACTION'", []], alert: true },
    { key: 'complaints_reinspect', group: 'Quality', label: 'Reinspections pending', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status='REINSPECTION'", []] },
    { key: 'complaints_overdue', group: 'Quality', label: 'Overdue / escalated complaints', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: () => ["status NOT IN ('RESOLVED','CLOSED') AND (status='ESCALATED' OR response_due<?)", [new Date().toISOString()]], alert: true },
    { key: 'complaints_resolved', group: 'Quality', label: 'Resolved (period)', table: 'quality_complaints', title: "'QC-'||(1000+id)||' · '||substr(COALESCE(description,''),1,70)", sub: "status||' · '||severity||CASE WHEN response_due<strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status NOT IN ('RESOLVED','CLOSED') THEN ' · OVERDUE' ELSE '' END", date: 'created_at', view: 'quality', open: 'complaint', where: d => ["resolved_at>=?", [since(d)]], period: true },
    { key: 'autopilot_approvals', group: 'Quality', label: 'Autopilot: awaiting your decision', table: 'ops_actions', title: "'QC-'||(1000+ref_id)||' · '||step", sub: "COALESCE(evidence,'')", date: 'created_at', id: 'ref_id', view: 'quality', open: 'complaint', where: () => ["status='needs_approval'", []], alert: true },
    { key: 'late_projects', group: 'Operations', label: 'Late projects', table: 'projects', where: () => ["status NOT IN ('Completed','On Hold','Cancelled','Archived') AND due_date IS NOT NULL AND due_date<>'' AND due_date<?", [bd()]], title: "COALESCE(name,company)", sub: "'Due '||due_date||' · '||status", date: 'due_date', view: 'projects', open: 'project', alert: true },
    // Finance
    { key: 'outstanding', group: 'Finance', label: 'Outstanding invoices', table: 'invoices', where: () => [`status NOT IN ('Paid','Void','Draft') AND COALESCE(paid_amount,0)<(${invOwed()})`, []], title: "invoice_number||' · '||COALESCE(company,customer_name,'')", sub: "'Due '||COALESCE(due_date,'—')", get amount() { return `(${invOwed()})-COALESCE(paid_amount,0)`; }, date: 'due_date', view: 'invoices', open: 'invoice' },
    { key: 'overdue_invoices', group: 'Finance', label: 'Overdue invoices', table: 'invoices', where: () => [`status NOT IN ('Paid','Void','Draft') AND COALESCE(paid_amount,0)<(${invOwed()}) AND due_date IS NOT NULL AND due_date<>'' AND due_date<?`, [bd()]], title: "invoice_number||' · '||COALESCE(company,customer_name,'')", sub: "'Due '||due_date", get amount() { return `(${invOwed()})-COALESCE(paid_amount,0)`; }, date: 'due_date', view: 'invoices', open: 'invoice', alert: true },
    { key: 'collected', group: 'Finance', label: 'Collected (period)', table: 'payments p JOIN invoices i ON i.id=p.invoice_id LEFT JOIN projects pr ON pr.id=i.project_id', where: (d, q) => q && q.service ? ["p.received_at>=? AND COALESCE(NULLIF(pr.service,''),'Unassigned')=?", [require('./bizdate').startUTC(require('./bizdate').today(new Date(since(d)))), String(q.service).slice(0, 80)]] : ["p.received_at>=?", [require('./bizdate').startUTC(require('./bizdate').today(new Date(since(d))))]], title: "i.invoice_number||' · '||COALESCE(i.company,i.customer_name,'')", sub: "'Payment '||p.received_at", amount: 'p.amount', date: 'p.received_at', id: 'i.id', view: 'invoices', open: 'invoice', period: true },
    { key: 'unbilled', group: 'Finance', label: 'Completed work not invoiced', table: 'projects', where: () => ["status='Completed' AND NOT EXISTS (SELECT 1 FROM invoices x WHERE x.project_id=projects.id AND x.status<>'Void')", []], title: "COALESCE(name,company)", sub: "'Completed · no invoice'", date: 'created_at', view: 'projects', open: 'project', alert: true },
    // Calls & AI
    // Management
    { key: 'won_value', group: 'Management', label: 'Won value (period)', table: 'estimates', where: d => ["archived_at IS NULL AND status='Approved' AND COALESCE(decided_at,updated_at)>=?", [since(d)]], title: "COALESCE(project_name,company,customer_name)", sub: "'Approved '||substr(COALESCE(decided_at,updated_at),1,10)", amount: 'proposal_total', date: 'COALESCE(decided_at,updated_at)', view: 'proposals', open: 'estimate', period: true },
    { key: 'over_budget', group: 'Management', label: 'Projects over budget', table: 'projects', where: () => ["COALESCE(budget,0)>0 AND (SELECT COALESCE(SUM(amount),0) FROM project_costs c WHERE c.project_id=projects.id)>budget", []], title: "COALESCE(name,company)", sub: "'Costs '||printf('%.0f',(SELECT COALESCE(SUM(amount),0) FROM project_costs c WHERE c.project_id=projects.id))||' vs budget '||printf('%.0f',budget)", amount: "(SELECT COALESCE(SUM(amount),0) FROM project_costs c WHERE c.project_id=projects.id)-budget", date: 'created_at', view: 'projects', open: 'project', alert: true },
    { key: 'time_unapproved', group: 'Management', label: 'Crew time awaiting approval', table: 'time_entries t LEFT JOIN employees e ON e.id=t.employee_id', where: () => ["t.clock_out IS NOT NULL AND t.approved_at IS NULL", []], title: "COALESCE(e.name,'Employee')", sub: "printf('%.2f h · ',COALESCE(t.minutes,0)/60.0)||substr(t.clock_in,1,10)", date: 't.clock_in', id: 't.id', view: 'schedule', alert: true },
    { key: 'inspections_passed', group: 'Management', label: 'Inspections passed (period)', table: 'inspections', where: d => ["passed=1 AND COALESCE(date,created_at)>=?", [since(d).slice(0, 10)]], title: 'area', sub: "'Score '||COALESCE(score,'—')", date: 'date', view: 'quality', period: true },
    { key: 'calls', group: 'Calls & AI', label: 'Calls (period)', table: 'calls', where: d => ["created_at>=?", [since(d)]], title: "COALESCE(NULLIF(company,''),NULLIF(contact_name,''),phone)", sub: "direction||' · '||COALESCE(outcome,'')", date: 'created_at', view: 'calls', open: 'call', period: true },
    { key: 'ai_calls', group: 'Calls & AI', label: 'Answered by AI (period)', table: 'calls', where: d => ["handling='AI' AND created_at>=?", [since(d)]], title: "COALESCE(NULLIF(company,''),NULLIF(contact_name,''),phone)", sub: "COALESCE(summary,'')", date: 'created_at', view: 'calls', open: 'call', period: true },
    { key: 'voicemails', group: 'Calls & AI', label: 'Voicemails (period)', table: 'calls', where: d => ["outcome IN ('Voicemail','Left Voicemail') AND created_at>=?", [since(d)]], title: "COALESCE(NULLIF(company,''),NULLIF(contact_name,''),phone)", sub: "COALESCE(summary,'')", date: 'created_at', view: 'calls', open: 'call', period: true },
    { key: 'missed', group: 'Calls & AI', label: 'Missed calls (period)', table: 'calls', where: d => ["outcome IN ('Missed','No answer','Busy','No Answer') AND created_at>=?", [since(d)]], title: "COALESCE(NULLIF(company,''),NULLIF(contact_name,''),phone)", sub: 'outcome', date: 'created_at', view: 'calls', open: 'call', period: true },
    { key: 'callbacks_due', group: 'Calls & AI', label: 'Callbacks due', table: 'calls', where: () => ["follow_up_date IS NOT NULL AND follow_up_date<=? AND COALESCE(follow_up_done,0)=0", [bd()]], title: "COALESCE(NULLIF(company,''),NULLIF(contact_name,''),phone)", sub: "'Due '||follow_up_date||' · '||COALESCE(outcome,'')", date: 'follow_up_date', view: 'calls', open: 'call', alert: true },
    { key: 'ai_leads', group: 'Calls & AI', label: 'Leads created by AI (period)', table: 'leads', where: d => ["details LIKE 'Phone call with Bright Clean''s AI receptionist%' AND created_at>=?", [since(d)]], title: "COALESCE(company,contact_name,'Lead')", sub: "COALESCE(service,'')", date: 'created_at', view: 'leads', open: 'lead', period: true },
    { key: 'ai_fallbacks', group: 'Calls & AI', label: 'AI calls that fell back', table: 'ai_call_sessions s LEFT JOIN calls c ON c.provider_sid=s.call_sid', where: d => ["s.status='fallback' AND s.started_at>=?", [since(d)]], title: "COALESCE(c.phone,s.caller)", sub: "COALESCE(s.error,'')", date: 's.started_at', id: 'c.id', view: 'calls', open: 'call', alert: true, period: true }
  ];
  const daysOf = q => [1, 7, 30, 90, 365].includes(Number(q.days)) ? Number(q.days) : 30;
  const run = (m, d, list, q) => {
    const [w, p] = m.where(d, q), idc = m.id || (m.table.split(' ')[0] + '.id').replace(/^([a-z_]+)\.id$/, '$1.id');
    const base = `FROM ${m.table} WHERE ${w}`;
    if (!list) { const r = db.prepare(`SELECT COUNT(*) n${m.amount ? `, COALESCE(SUM(${m.amount}),0) v` : ''} ${base}`).get(...p); return { n: r.n, v: m.amount ? Math.round(r.v * 100) / 100 : null }; }
    return db.prepare(`SELECT ${m.id || idc} id, ${m.title} title, ${m.sub} sub${m.amount ? `, ${m.amount} amount` : ''}, ${m.date} date ${base} ORDER BY ${m.date} DESC LIMIT 200`).all(...p);
  };
  // Monthly trend: collected money, proposal value sent and win rate, for the Command Center chart.
  app.get('/api/admin/command-center/trend', auth, (req, res) => {
    if (!require('./roles').seesMoney(roleOfReq(req))) return res.status(403).json({ error: 'Only owners, managers and office staff see revenue trends.' });
    const months = Math.min(12, Math.max(3, Number(req.query.months) || 6));
    const now = new Date(), out = [];
    for (let i = months - 1; i >= 0; i--) {
      // Months are business months (Central), so a payment at 7 pm on the last day lands in that month, not the next.
      const bz = require('./bizdate'), [by, bm] = bz.today(now).split('-').map(Number);
      const start = new Date(Date.UTC(by, bm - 1 - i, 1)), end = new Date(Date.UTC(by, bm - i, 1));
      const a = bz.startUTC(start.toISOString().slice(0, 10)), b = bz.startUTC(end.toISOString().slice(0, 10));
      const revenue = one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE status<>'Void') AND received_at>=? AND received_at<?`, a, b).v;
      const estimates = one(`SELECT COALESCE(SUM(proposal_total),0) v FROM estimates WHERE sent_at>=? AND sent_at<?`, a, b).v;
      const sent = one(`SELECT COUNT(*) n FROM estimates WHERE sent_at>=? AND sent_at<?`, a, b).n;
      const won = one(`SELECT COUNT(*) n FROM estimates WHERE sent_at>=? AND sent_at<? AND status='Approved'`, a, b).n;
      out.push({ label: start.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }), revenue, estimates, win_rate: sent ? Math.round(won / sent * 100) : null });
    }
    res.json({ months: out });
  });
  app.get('/api/admin/command-center/metrics', auth, (req, res) => {
    const _rl = roleOfReq(req), _x = (() => { const e = String((req.user && req.user.email) || '').toLowerCase(), ow = String(ctx.adminEmail || process.env.ADMIN_EMAIL || '').toLowerCase(); if (ow && e === ow) return 'owner'; return ((db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e) || {}).role) || 'staff'; })(), _money = require('./roles').seesMoney(_rl);
    const d = daysOf(req.query), out = [];
    for (const m of M) { try { const r = run(m, d, false); out.push({ key: m.key, group: m.group, label: m.label, count: r.n, amount: r.v, alert: !!m.alert && r.n > 0, period: !!m.period, view: m.view }); } catch (e) { out.push({ key: m.key, group: m.group, label: m.label, error: 'Not available: ' + e.message.slice(0, 80) }); } }
    res.json({ days: d, as_of: new Date().toISOString(), today: bd(), metrics: _money ? out : out.filter(x => !['Finance', 'Management', 'Sales'].includes(x.group)) });
  });
  app.get('/api/admin/command-center/drill/:key', auth, (req, res) => {
    { const mm = M.find(x => x.key === req.params.key); if (mm && ['Finance', 'Management', 'Sales'].includes(mm.group) && !require('./roles').seesMoney(roleOfReq(req))) return res.status(403).json({ error: 'This figure is limited to roles that handle sales and finance.' }); }
    const m = M.find(x => x.key === req.params.key); if (!m) return res.status(404).json({ error: 'Unknown metric.' });
    const d = daysOf(req.query);
    try { const rows = run(m, d, true, req.query), c = run(m, d, false, req.query); res.json({ key: m.key, label: m.label + (req.query.service && m.key === 'collected' ? ' — ' + String(req.query.service).slice(0, 80) : ''), group: m.group, days: d, count: c.n, amount: c.v, view: m.view, open: m.open || null, rows }); }
    catch (e) { res.status(500).json({ error: 'This list is not available: ' + e.message }); }
  });
  // Collected by service line (period): each bar drills into the matching payments.
  app.get('/api/admin/command-center/divisions', auth, (req, res) => {
    if (!require('./roles').seesMoney(roleOfReq(req))) return res.status(403).json({ error: 'Only owners, managers and office staff see collections by service.' });
    const d = daysOf(req.query);
    try { res.json({ days: d, rows: db.prepare(`SELECT COALESCE(NULLIF(pr.service,''),'Unassigned') service, COUNT(*) n, ROUND(SUM(p.amount),2) collected FROM payments p JOIN invoices i ON i.id=p.invoice_id LEFT JOIN projects pr ON pr.id=i.project_id WHERE p.received_at>=? GROUP BY 1 ORDER BY 3 DESC`).all(since(d).slice(0, 10)) }); }
    catch (e) { console.error("payments-by-service report failed:", e.message); res.status(500).json({ error: "Could not load this report. Try again." }); }
  });

  // ---- Personal preferences (per signed-in user; never business data) ----
  db.exec('CREATE TABLE IF NOT EXISTS user_prefs(email TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at TEXT, PRIMARY KEY(email, key))');
  const me = req => String((req.user && req.user.email) || '').toLowerCase();
  const PREF_KEYS = ['command_center', 'calls_filters', 'leads_filters'];
  app.get('/api/admin/prefs', auth, (req, res) => { const out = {}; for (const r of db.prepare('SELECT key, value FROM user_prefs WHERE email=?').all(me(req))) { try { out[r.key] = JSON.parse(r.value); } catch { /* */ } } res.json(out); });
  app.put('/api/admin/prefs/:key', auth, (req, res) => {
    if (!PREF_KEYS.includes(req.params.key)) return res.status(400).json({ error: 'Unknown preference.' });
    const v = JSON.stringify(req.body || {}); if (v.length > 4000) return res.status(400).json({ error: 'Preference too large.' });
    db.prepare('INSERT INTO user_prefs(email,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(email,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(me(req), req.params.key, v, new Date().toISOString());
    res.json({ ok: true });
  });

  // ---- Live updates: a server-sent event stream fed by the activity log (written on every business change). ----
  // Clients receive only "what kind of record changed" (no details), then reload from the authoritative API.
  const clients = new Set();
  let lastId = (db.prepare('SELECT MAX(id) m FROM audit_log').get() || {}).m || 0;
  // Also watch key tables directly so changes made outside the admin (website forms, customer decisions, webhooks) are pushed too.
  const WATCH = [['lead', 'SELECT MAX(id) m FROM leads'], ['call', 'SELECT MAX(id) m FROM calls'], ['estimate', 'SELECT MAX(updated_at) m FROM estimates'], ['issue', 'SELECT MAX(updated_at) m FROM customer_issues'], ['payment', 'SELECT MAX(id) m FROM payments'], ['visit', 'SELECT MAX(updated_at) m FROM visits']];
  const marks = {}; for (const [k, q] of WATCH) { try { marks[k] = (db.prepare(q).get() || {}).m; } catch { marks[k] = undefined; } }
  // Signed in by the admin cookie (the browser sends it with EventSource) or a Bearer header. No token in the URL.
  app.get('/api/admin/events', auth, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.flushHeaders && res.flushHeaders();
    res.write(`event: hello\ndata: ${JSON.stringify({ last: lastId })}\n\n`);
    const c = { res }; clients.add(c); req.on('close', () => clients.delete(c));
  });
  const tick = () => {
    try {
      const rows = db.prepare('SELECT id, entity, action, entity_id FROM audit_log WHERE id>? ORDER BY id LIMIT 200').all(lastId);
      const evs = rows.map(r => ({ id: r.id, entity: r.entity, action: r.action, entity_id: r.entity_id }));
      if (rows.length) lastId = rows[rows.length - 1].id;
      for (const [k, q] of WATCH) { let v; try { v = (db.prepare(q).get() || {}).m; } catch { continue; } if (v != null && v !== marks[k]) { if (marks[k] !== undefined) evs.push({ entity: k, action: 'changed' }); marks[k] = v; } }
      if (evs.length) { const msg = `event: change\ndata: ${JSON.stringify(evs)}\n\n`; for (const c of clients) { try { c.res.write(msg); } catch { clients.delete(c); } } }
    } catch { /* table may be busy; next tick */ }
  };
  const t1 = setInterval(tick, Number(process.env.EVENTS_POLL_MS || 1500)), t2 = setInterval(() => { for (const c of clients) { try { c.res.write(': keep-alive\n\n'); } catch { clients.delete(c); } } }, 25000);
  t1.unref && t1.unref(); t2.unref && t2.unref();
};

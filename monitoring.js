// Built-in monitoring: records server errors (5xx responses, crashes, unhandled rejections) and CSP violation reports,
// emails the owner once per distinct problem per hour, and exposes counts for /health and the admin.
module.exports = function mountMonitoring(app, ctx) {
  const { db, auth, adminEmail, getMailer } = ctx, now = () => new Date().toISOString();
  db.exec(`CREATE TABLE IF NOT EXISTS app_errors(id INTEGER PRIMARY KEY AUTOINCREMENT, signature TEXT NOT NULL, kind TEXT, method TEXT, path TEXT, status INTEGER, message TEXT, count INTEGER DEFAULT 1, first_at TEXT, last_at TEXT, alerted_at TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS app_errors_sig ON app_errors(signature);
    CREATE TABLE IF NOT EXISTS csp_reports(id INTEGER PRIMARY KEY AUTOINCREMENT, signature TEXT UNIQUE NOT NULL, directive TEXT, blocked TEXT, page TEXT, sample TEXT, count INTEGER DEFAULT 1, first_at TEXT, last_at TEXT);`);
  const alert = row => {
    const r = db.prepare('SELECT alerted_at FROM app_errors WHERE signature=?').get(row.signature);
    if (r && r.alerted_at && Date.now() - Date.parse(r.alerted_at) < 3600e3) return;
    db.prepare('UPDATE app_errors SET alerted_at=? WHERE signature=?').run(now(), row.signature);
    const m = getMailer && getMailer(), to = process.env.ALERT_EMAIL || process.env.NOTIFY_EMAIL || adminEmail;
    if (m && to) m.sendMail({ from: process.env.FROM_EMAIL || process.env.SMTP_USER || adminEmail, to, subject: `Bright Clean error: ${row.kind} ${row.status || ''} ${row.path || ''}`.slice(0, 160), text: `${row.message || ''}\n\n${row.method || ''} ${row.path || ''}\nFirst seen: ${now()}\nOpen Settings → System health in the admin for details.` }).catch(() => {});
  };
  const record = (kind, { method, path, status, message }) => {
    try {
      const p = String(path || '').split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token');
      const sig = `${kind}|${method || ''}|${p}|${status || ''}|${String(message || '').slice(0, 80)}`;
      db.prepare(`INSERT INTO app_errors(signature,kind,method,path,status,message,first_at,last_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(signature) DO UPDATE SET count=count+1, last_at=excluded.last_at`).run(sig, kind, method || null, p, status || null, String(message || '').slice(0, 1000), now(), now());
      alert({ signature: sig, kind, method, path: p, status, message });
    } catch { /* never let monitoring break a request */ }
  };
  // 5xx responses (route errors are already turned into responses by handlers)
  // A 502 caused by the email provider refusing the RECIPIENT is not a server fault: answer 422 with guidance, no alert.
  const REJECT = /code 406|inactive|invalid email|recipient.*(rejected|suppress)/i;
  app.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = body => { if (res.statusCode === 502 && body && REJECT.test(String(body.error || ''))) { res.status(422); body = { ...body, error: String(body.error) + ' — The email provider refused this address: it bounced before or was marked as spam. Check the spelling of the email address (for example the domain) and correct it on the record; if it is correct, the address must be reactivated in Postmark.', recipient_rejected: true }; } return json(body); };
    res.on('finish', () => { if (res.statusCode >= 500 && res.statusCode !== 503) record('http', { method: req.method, path: req.originalUrl, status: res.statusCode, message: res.statusMessage }); });
    next();
  });
  process.on('unhandledRejection', e => record('unhandledRejection', { message: (e && e.stack) || String(e) }));
  process.on('uncaughtExceptionMonitor', e => record('uncaughtException', { message: (e && e.stack) || String(e) }));
  ctx.recordError = record;
  if (process.env.MONITORING_TEST_ROUTE === '1' && process.env.NODE_ENV !== 'production') app.get('/api/test/boom', () => { throw new Error('Test failure for monitoring'); });
  // CSP violation collector (report-uri). Public, tiny bodies only, deduplicated.
  const express = require('express');
  app.post('/api/csp-report', express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }), (req, res) => {
    try {
      const list = Array.isArray(req.body) ? req.body.map(x => x.body || x) : [req.body && (req.body['csp-report'] || req.body)];
      for (const r of list.slice(0, 10)) { if (!r) continue;
        const directive = String(r['effective-directive'] || r.effectiveDirective || r['violated-directive'] || '').slice(0, 80), blocked = String(r['blocked-uri'] || r.blockedURL || '').slice(0, 200), page = String(r['document-uri'] || r.documentURL || '').split('?')[0].replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token').slice(0, 200), sample = String(r['script-sample'] || r.sample || '').slice(0, 120);
        const sig = `${directive}|${blocked}|${page}|${sample}`.slice(0, 500);
        db.prepare('INSERT INTO csp_reports(signature,directive,blocked,page,sample,first_at,last_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(signature) DO UPDATE SET count=count+1, last_at=excluded.last_at').run(sig, directive, blocked, page, sample, now(), now()); }
    } catch { /* ignore malformed reports */ }
    res.status(204).end();
  });
  const roleOk = req => { const e = String((req.user && req.user.email) || '').toLowerCase(), ow = String(adminEmail || '').toLowerCase(); if (ow && e === ow) return true; const r = db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(e); return r && ['owner', 'manager'].includes(r.role); };
  app.get('/api/admin/system-health', auth, (req, res) => {
    if (!roleOk(req)) return res.status(403).json({ error: 'Only an owner or manager can view system health.' });
    // Only the last 24 hours: older errors are fixed or stale and would make the screen look worse than it is.
    const since = new Date(Date.now() - 864e5).toISOString();
    res.json({ window_hours: 24,
      errors: db.prepare('SELECT kind, method, path, status, message, count, first_at, last_at FROM app_errors WHERE last_at>=? ORDER BY last_at DESC LIMIT 50').all(since),
      // server.js enforces script-src unless CSP_ENFORCE_SCRIPTS is set to 0 (the header in use is the source of truth).
      csp: { enforced_scripts: process.env.CSP_ENFORCE_SCRIPTS !== '0', reports: db.prepare('SELECT directive, blocked, page, sample, count, first_at, last_at FROM csp_reports WHERE last_at>=? ORDER BY last_at DESC LIMIT 50').all(since) } });
  });
  app.get('/api/admin/email-undeliverable', auth, (req, res) => { const em0 = String((req.user && req.user.email) || '').toLowerCase(), ow0 = String(process.env.ADMIN_EMAIL || '').toLowerCase(); const role0 = (ow0 && em0 === ow0) ? 'owner' : ((db.prepare('SELECT role FROM admin_users WHERE lower(email)=?').get(em0) || {}).role || 'staff'); if (!['owner', 'manager'].includes(role0)) return res.status(403).json({ error: 'Only owners and managers can see undeliverable addresses.' }); try { res.json({ addresses: db.prepare('SELECT address, reason, last_at, count FROM email_undeliverable ORDER BY last_at DESC LIMIT 500').all() }); } catch { res.json({ addresses: [] }); } });
  // Usage and friction log: every API call is counted by route, who made it (crew, office or public) and the outcome.
  // Refusals keep their message, so the owner can see where people get stuck. Kept for 90 days.
  db.exec(`CREATE TABLE IF NOT EXISTS usage_daily(day TEXT NOT NULL, route TEXT NOT NULL, kind TEXT NOT NULL, status INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, route, kind, status));
    CREATE TABLE IF NOT EXISTS friction(day TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL, message TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, route, status, message));`);
  const dayOf = t => new Date(t).toISOString().slice(0, 10);
  let pruned = '';
  const routeKey = (method, url) => method + ' ' + String(url || '').split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:token');
  const kindOf = url => /^\/api\/crew\//.test(url) ? 'crew' : /^\/api\/admin\//.test(url) ? 'office' : 'public';
  app.use('/api/', (req, res, next) => {
    const t0 = Date.now(), url = String(req.originalUrl || '');
    let refusal = '';
    const json = res.json.bind(res);
    res.json = body => { if (res.statusCode >= 400 && body && typeof body.error === 'string') refusal = body.error; return json(body); };
    res.on('finish', () => {
      try {
        const day = dayOf(Date.now()), route = routeKey(req.method, url), kind = kindOf(url), status = res.statusCode, ms = Date.now() - t0;
        db.prepare('INSERT INTO usage_daily(day,route,kind,status,n,ms) VALUES(?,?,?,?,1,?) ON CONFLICT(day,route,kind,status) DO UPDATE SET n=n+1, ms=ms+excluded.ms').run(day, route, kind, status, ms);
        if (status >= 400 && refusal) db.prepare('INSERT INTO friction(day,route,status,message,n) VALUES(?,?,?,?,1) ON CONFLICT(day,route,status,message) DO UPDATE SET n=n+1').run(day, route, status, refusal.slice(0, 160));
        if (pruned !== day) { pruned = day; const cut = dayOf(Date.now() - 90 * 86400e3); db.prepare('DELETE FROM usage_daily WHERE day<?').run(cut); db.prepare('DELETE FROM friction WHERE day<?').run(cut); }
      } catch { /* the log never breaks a request */ }
    });
    next();
  });
  app.get('/api/admin/usage-insights', auth, (req, res) => {
    if (!roleOk(req)) return res.status(403).json({ error: 'Only an owner or manager can view insights.' });
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const from = dayOf(Date.now() - (days - 1) * 86400e3);
    const totals = db.prepare("SELECT COALESCE(SUM(n),0) requests, COALESCE(SUM(CASE WHEN status>=400 AND status<500 THEN n ELSE 0 END),0) refused, COALESCE(SUM(CASE WHEN status>=500 THEN n ELSE 0 END),0) server_errors FROM usage_daily WHERE day>=?").get(from);
    res.json({ days, from, totals,
      where_people_get_stuck: db.prepare('SELECT route, status, message, SUM(n) n FROM friction WHERE day>=? GROUP BY route, status, message ORDER BY n DESC LIMIT 25').all(from),
      worth_a_look: db.prepare('SELECT route, status, message, SUM(n) n FROM friction WHERE day>=? GROUP BY route, status, message HAVING SUM(n)>=5 ORDER BY n DESC LIMIT 10').all(from),
      busiest: db.prepare('SELECT route, kind, SUM(n) n FROM usage_daily WHERE day>=? GROUP BY route, kind ORDER BY n DESC LIMIT 25').all(from),
      slowest: db.prepare('SELECT route, kind, SUM(n) n, ROUND(SUM(ms)*1.0/SUM(n)) avg_ms FROM usage_daily WHERE day>=? AND status<400 GROUP BY route, kind HAVING SUM(n)>=3 ORDER BY avg_ms DESC LIMIT 15').all(from),
      server_errors: db.prepare('SELECT route, status, SUM(n) n FROM usage_daily WHERE day>=? AND status>=500 GROUP BY route, status ORDER BY n DESC LIMIT 15').all(from) });
  });
  ctx.errorsLastHour = () => { try { return db.prepare('SELECT COALESCE(SUM(count),0) n FROM app_errors WHERE last_at>=?').get(new Date(Date.now() - 3600e3).toISOString()).n; } catch { return null; } };
};

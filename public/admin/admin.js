/* Bright Clean operations portal. Plain JS, no build step. */
(() => {
  'use strict';

  // ---------- Helpers ----------
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const TOKEN_KEY = 'bc_admin_token';
  let token = null;
  let phoneStarted = false;
  // The session is an HttpOnly cookie that the server sets; this page never holds the token. Remove any token an older version stored.
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* private browsing */ }
  // Asks the server whether this browser is signed in (the cookie cannot be read by the page).
  const probeSession = () => fetch('/api/admin/me', { credentials: 'same-origin', headers: { 'X-BC-CSRF': '1' } }).then(r => { if (r.ok) token = 'session'; return r.ok; }).catch(() => false);
  // True after a sign-out (or a 401) until the next sign-in. While it is set, no API calls are sent, so
  // timers and retries cannot keep hitting the server with a dead session.
  let signedOut = false;

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // A link taken from data is used only if it is a web address; anything else (javascript:, data:) becomes a harmless "#".
  const safeSrc = u => (/^\s*(javascript|vbscript|data):/i.test(String(u || '')) ? '#' : String(u || ''));
  const webHref = u => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#');
  // CSV cell text: quotes doubled; a leading = + - @ or tab/CR is prefixed so Excel does not run it as a formula.
  const csvText = v => { const t = String(v ?? ''); return (/^[=+\-@\t\r]/.test(t) ? "'" + t : t).replace(/"/g, '""'); };
  const money = v => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(v || 0));
  // A unit's floor may be stored as "2", "Floor 2" or just "Floor": always show "Floor 2", or nothing when there is no number.
  const floorTxt = f => { const n = String(f || '').replace(/^(floor\s*)+/i, '').trim(); return n ? 'Floor ' + n : ''; };
  // Local calendar date of this device (Central time for the office), not UTC — UTC flips to tomorrow every evening.
  const localISO = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const fmtDate = v => {
    if (!v) return '—';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T12:00:00') : new Date(v);
    return isNaN(d) ? esc(v) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const fmtWhen = v => {
    const d = new Date(v);
    return isNaN(d) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const ago = v => {
    const s = (Date.now() - new Date(v).getTime()) / 1000;
    if (!isFinite(s)) return '';
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 86400 * 30) return Math.round(s / 86400) + ' d ago';
    return fmtDate(v);
  };
  // Compact helpers for the Command Center cards: initials for avatars, "20h ago", and 12-hour clock times.
  const initialsOf = s => (String(s || '?').trim().split(/\s+/).slice(0, 2).map(x => x[0] || '').join('') || '?').toUpperCase();
  const agoShort = v => ago(v).replace(' min ago', 'm ago').replace(' h ago', 'h ago').replace(' d ago', 'd ago');
  const clockTime = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); if (!m || /am|pm/i.test(t)) return t || 'Any time'; const h = Number(m[1]) % 12 || 12; return h + ':' + m[2] + ' ' + (Number(m[1]) < 12 ? 'AM' : 'PM'); };
  const formObj = form => Object.fromEntries(new FormData(form).entries());

  // Copy text without ever throwing: clipboard API when available, otherwise select the field so the user can press Ctrl+C.
  async function copyText(text, field, okMsg) {
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); toast(okMsg || 'Copied'); return true; } } catch { /* fall through */ }
    if (field && field.select) { field.focus(); field.select(); }
    toast('Press Ctrl+C (Cmd+C on Mac) to copy'); return false;
  }
  // ---- Phone: in-browser calling (Twilio Voice SDK) when an API key is set; otherwise ring-my-phone-first. ----
  let phoneCfg = null, device = null, activeCall = null, callTimer = null;
  const SDK = { src: 'https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@2.18.5/dist/twilio.min.js', sri: 'sha384-LUG7DmzDPWNKRYoqyGpV4d/IByMLiya/oUhMSc/4/6hi0wbzO/8PffM4lzeFEYS8' };
  const phonePanel = () => { let el = document.getElementById('phonePanel'); if (!el) { el = document.createElement('div'); el.id = 'phonePanel'; el.setAttribute('role', 'region'); el.setAttribute('aria-label', 'Phone');
    el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9999;background:#fff;border:1px solid #d6dee8;border-radius:14px;box-shadow:0 10px 30px rgba(15,38,66,.18);padding:12px 14px;min-width:230px;font:14px/1.4 inherit;display:none'; document.body.appendChild(el); } return el; };
  function showPanel(html) { const el = phonePanel(); el.innerHTML = html; el.style.display = html ? 'block' : 'none'; }
  const fmtNum = n => { const d = String(n || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (n || 'Unknown'); };
  function inCallUI(label) {
    const t0 = Date.now(); clearInterval(callTimer);
    showPanel(`<b>📞 ${esc(label)}</b><div id="phT" class="muted" style="margin:4px 0 10px">Connecting…</div><div id="phKeys" style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px;max-width:150px;margin:0 0 10px">${['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map(k => `<button type="button" class="btn small ghost" data-d="${k}" style="padding:4px 0;font-size:15px">${k}</button>`).join('')}</div><button class="btn small ghost" id="phMute">Mute</button> <button class="btn small" id="phEnd" style="background:#c0392b;border-color:#c0392b">Hang up</button>`);
    callTimer = setInterval(() => { const s = Math.floor((Date.now() - t0) / 1000), el = document.getElementById('phT'); if (el && activeCall && activeCall.status && activeCall.status() === 'open') el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 1000);
    document.getElementById('phEnd').onclick = () => activeCall && activeCall.disconnect();
    document.querySelectorAll('#phKeys [data-d]').forEach(b => b.onclick = () => { if (activeCall && activeCall.status && activeCall.status() === 'open') { activeCall.sendDigits(b.dataset.d); } });
    document.getElementById('phMute').onclick = ev => { if (!activeCall) return; const m = !activeCall.isMuted(); activeCall.mute(m); ev.target.textContent = m ? 'Unmute' : 'Mute'; };
  }
  function wireCall(call, label) {
    activeCall = call; inCallUI(label);
    call.on('accept', () => { const el = document.getElementById('phT'); if (el) el.textContent = '0:00'; });
    const done = () => { activeCall = null; clearInterval(callTimer); showPanel(''); if (state.view === 'calls' && typeof loadCalls === 'function') setTimeout(loadCalls, 2500); };
    call.on('disconnect', done); call.on('cancel', done); call.on('reject', done); call.on('error', e => { toast('Call error: ' + (e.message || e), true); done(); });
  }
  function loadSdk() { return new Promise((ok, bad) => { if (window.Twilio && window.Twilio.Device) return ok(); const sc = document.createElement('script'); sc.src = SDK.src; sc.integrity = SDK.sri; sc.crossOrigin = 'anonymous'; sc.onload = ok; sc.onerror = () => bad(new Error('Could not load the phone software')); document.head.appendChild(sc); }); }
  // One-click "AI handoffs on/off" chip on every admin page, for the owner and managers (staff get no chip).
  // Green = on and the browser phone is connected; amber = on but the phone is off; grey = off.
  async function initAvailChip() {
    if (document.getElementById('availChip')) return;
    let cur; try { cur = await api('/api/admin/supervisor/status'); } catch { return; }
    const chip = document.createElement('button');
    chip.id = 'availChip'; chip.type = 'button';
    chip.style.cssText = 'position:fixed;right:18px;bottom:60px;z-index:9998;border:0;border-radius:999px;padding:6px 12px;font-size:12px;line-height:1.2;cursor:pointer;color:#fff;box-shadow:0 4px 12px rgba(0,0,0,.2)';
    const paint = s => {
      chip.style.background = !s.available ? '#6b7280' : s.phone ? '#1e8e3e' : '#b06d00';
      chip.textContent = !s.available ? 'AI handoffs: off' : s.phone ? 'AI handoffs: on' : 'AI handoffs: on (phone off)';
      chip.title = (s.available ? 'Click to turn AI handoffs off' : 'Click to turn AI handoffs on') + '. The AI hands a caller to you only when this is on and your browser phone is connected.';
      chip.setAttribute('aria-pressed', String(!!s.available));
    };
    paint(cur);
    chip.onclick = async () => {
      chip.disabled = true;
      try { cur = await api('/api/admin/supervisor/available', { method: 'POST', json: { available: !cur.available } }); paint(cur); }
      catch (e) { toast(e.message, true); }
      finally { chip.disabled = false; }
    };
    document.body.appendChild(chip);
    // Keep the colour honest: the browser phone may connect or drop after the page loads.
    setInterval(() => { api('/api/admin/supervisor/status').then(s => { cur = s; paint(s); }).catch(() => {}); }, 10000);
  }
  // True when this incoming call is one of our own monitor legs (a listen or takeover started from the Calls screen).
  async function monitorLegCall(call) {
    const p = call.parameters || {};
    const ids = [p.CallSid, p.ParentCallSid].filter(Boolean);
    if (!ids.length) return false;
    try { const r = await api('/api/admin/supervisor/monitor-legs'); return (r.sids || []).some(s => ids.includes(s)); } catch { return false; }
  }
  async function initPhone() {
    if (phoneStarted) return; // started once per page: the session check and the timer may both call this
    phoneStarted = true;
    try { phoneCfg = await api('/api/admin/phone/settings'); } catch { phoneStarted = false; return; }
    initAvailChip(); // shown even without the browser phone, so it can be switched on and off in one click
    if (!phoneCfg.softphone) return;
    if (device) return; // already registered in this page: do not create a second device
    try {
      await loadSdk();
      const t = await api('/api/admin/voice/token');
      device = new window.Twilio.Device(t.token, { codecPreferences: ['opus', 'pcmu'], closeProtection: 'A call is in progress. Leave anyway?' });
      device.on('tokenWillExpire', async () => { try { device.updateToken((await api('/api/admin/voice/token')).token); } catch { /* retried next time */ } });
      device.on('incoming', async call => {
        // Our own listen or takeover legs are answered at once: the supervisor asked to hear the call, so nothing waits on a click.
        if (await monitorLegCall(call)) { call.accept(); wireCall(call, 'Monitoring call'); return; }
        const from = call.parameters && call.parameters.From;
        showPanel(`<b>📞 Incoming call</b><div style="margin:4px 0 10px">${esc(fmtNum(from))}<div class="muted" id="phWho"></div></div><button class="btn small" id="phAns">Answer</button> <button class="btn small ghost" id="phDec">Decline</button>`);
        api('/api/admin/customers').then(r => { const d = String(from || '').replace(/\D/g, '').slice(-10), m = (r.customers || []).filter(c => String(c.phone || '').replace(/\D/g, '').slice(-10) === d); const w = document.getElementById('phWho'); if (w && m.length === 1) w.textContent = m[0].company || m[0].name; }).catch(() => {});
        document.getElementById('phAns').onclick = () => { call.accept(); wireCall(call, fmtNum(from)); };
        document.getElementById('phDec').onclick = () => { call.reject(); showPanel(''); };
        call.on('cancel', () => showPanel(''));
      });
      device.on('error', e => console.warn('phone:', e && e.message));
      // Presence: tell the server this browser phone is registered, so the AI can hand calls to a supervisor.
      // Heartbeat every 30s; the server treats the phone as off after 90s without one.
      const beat = on => api('/api/admin/supervisor/presence', { method: 'POST', json: { phone: on } }).catch(() => { /* staff get 403: fine */ });
      device.on('unregistered', () => beat(false));
      setInterval(() => { if (device && device.isRegistered && device.isRegistered()) beat(true); }, 30000);
      await device.register();
      beat(true);
      const chip = document.createElement('div'); chip.id = 'phoneChip'; chip.title = 'Browser phone is on: calls to ' + fmtNum(phoneCfg.number) + ' ring here too';
      // On a phone-width screen the chip shrinks to an icon so it does not cover form fields; it stays draggable.
      const narrow = innerWidth < 600;
      chip.style.cssText = `position:fixed;right:18px;bottom:18px;z-index:9998;background:#1e8e3e;color:#fff;border-radius:999px;padding:${narrow ? '10px 12px' : '6px 12px'};font-size:${narrow ? '18px' : '12px'};line-height:1;box-shadow:0 4px 12px rgba(0,0,0,.15)`;
      chip.textContent = narrow ? '📞' : '📞 Phone on'; chip.setAttribute('aria-label', 'Phone on. Open the dial pad'); chip.style.cursor = 'pointer'; chip.title += ' — click to dial'; chip.onclick = () => { if (chip.dataset.moved === '1') { chip.dataset.moved = ''; return; } openDialPad(); }; document.body.appendChild(chip);
  // The phone button can be dragged to any spot; a small press still counts as a click. The spot is remembered on this browser.
  (function (el) {
    let saved = null; try { saved = JSON.parse(localStorage.getItem('bc_phone_pos') || 'null'); } catch { /* private browsing */ }
    const clampTo = (x, y) => ({ x: Math.min(Math.max(0, x), innerWidth - el.offsetWidth), y: Math.min(Math.max(0, y), innerHeight - el.offsetHeight) });
    const placeAt = (x, y) => { const p = clampTo(x, y); el.style.right = 'auto'; el.style.bottom = 'auto'; el.style.left = p.x + 'px'; el.style.top = p.y + 'px'; };
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) placeAt(saved.x, saved.y);
    let press = null;
    el.addEventListener('pointerdown', e => { press = { sx: e.clientX, sy: e.clientY, l: el.offsetLeft, t: el.offsetTop, moved: false }; try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ } });
    el.addEventListener('pointermove', e => {
      if (!press) return;
      const dx = e.clientX - press.sx, dy = e.clientY - press.sy;
      if (!press.moved && Math.hypot(dx, dy) < 6) return;
      press.moved = true; el.dataset.moved = '1';
      placeAt(press.l + dx, press.t + dy);
    });
    const end = () => { if (press && press.moved) { try { localStorage.setItem('bc_phone_pos', JSON.stringify({ x: el.offsetLeft, y: el.offsetTop })); } catch { /* ignore */ } } press = null; };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (el.style.left) placeAt(el.offsetLeft, el.offsetTop); });
  })(chip);
    } catch (e) { console.warn('phone off:', e.message); device = null; }
  }
  // Any [data-dial] button: call from this computer when the browser phone is on; otherwise ring the user's phone first.
  document.addEventListener('click', ev => {
    const b = ev.target.closest && ev.target.closest('[data-dial]'); if (!b) return;
    ev.preventDefault(); ev.stopPropagation();
    b.disabled = true; setTimeout(() => { b.disabled = false; }, 4000);
    startDial(b.dataset);
  }, true);
  async function startDial(d) {
    const b = { dataset: d };
    try { phoneCfg = phoneCfg || await api('/api/admin/phone/settings'); } catch { phoneCfg = null; }
    if (!phoneCfg || !phoneCfg.can_dial) { toast('Calling is not set up yet (Settings → Phone).', true); return; }
    const name = b.dataset.name || b.dataset.dial;
    if (activeCall) { toast('Finish the current call first.', true); return; }
    if (device) {
      if (!confirm(`Call ${name} at ${b.dataset.dial} from this computer?\n\nThe customer sees ${phoneCfg.number}. The call is recorded and logged.`)) return;
      try { const r = await api('/api/admin/calls/browser-start', { method: 'POST', json: { to: b.dataset.dial, customer_id: b.dataset.cust || undefined, lead_id: b.dataset.lead || undefined, name: b.dataset.name || '' } });
        const call = await device.connect({ params: { To: r.to, call_id: String(r.call_id) } }); wireCall(call, name); }
      catch (e) { toast(e.message, true); }
      return;
    }
    if (!confirm(`Call ${name} at ${b.dataset.dial}?\n\nYour phone ending ${String(phoneCfg.ring_phone || '').slice(-4)} rings first — answer it and you'll be connected. Calls show ${phoneCfg.number} as the caller ID and are recorded.`)) return;
    try { const r = await api('/api/admin/calls/dial', { method: 'POST', json: { to: b.dataset.dial, customer_id: b.dataset.cust || undefined, lead_id: b.dataset.lead || undefined, name: b.dataset.name || '' } }); toast(r.message); }
    catch (e) { toast(e.message, true); }
  }
  // Dial pad: call any number (optionally matched to a customer as you type).
  // The dial pad is a small panel in the corner, not a full-screen drawer.
  function closeDialPanel() { document.getElementById('dialPanel')?.remove(); }
  function openDialPanel({ title, body, footer }) {
    closeDialPanel();
    const p = document.createElement('div');
    p.id = 'dialPanel'; p.setAttribute('role', 'dialog'); p.setAttribute('aria-label', title);
    p.style.cssText = 'position:fixed;right:18px;bottom:64px;z-index:9999;width:300px;max-width:calc(100vw - 36px);max-height:75vh;overflow:auto;background:#fff;border-radius:14px;box-shadow:0 12px 34px rgba(0,0,0,.25);padding:14px';
    p.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b style="font-size:16px">${esc(title)}</b><button type="button" id="dialClose" class="btn small ghost" aria-label="Close">✕</button></div><div>${body}</div><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px">${footer}</div>`;
    document.body.appendChild(p);
    $('#dialClose').onclick = closeDialPanel;
    p.querySelectorAll('[data-close]').forEach(b => { b.onclick = closeDialPanel; });
  }
  async function openDialPad(prefill) {
    let custs = []; try { custs = (await api('/api/admin/customers')).customers || []; } catch { /* */ }
    const withPhone = custs.filter(c => c.phone);
    openDialPanel({ title: 'Call a number', body: `<form id="dpForm" class="ig"><div class="wide"><label for="dpNum">Phone number</label><input id="dpNum" type="tel" inputmode="tel" autocomplete="off" placeholder="(515) 555-0123" value="${esc(prefill || '')}" required style="font-size:20px;letter-spacing:.5px"></div>
      <div class="wide"><label for="dpWho">Or pick a customer</label><input id="dpWho" list="dpList" placeholder="Start typing a name or company…"><datalist id="dpList">${withPhone.map(c => `<option value="${esc((c.company || c.name) + ' — ' + c.phone)}">`).join('')}</datalist></div>
      <div class="wide" id="dpKeys" style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;max-width:170px">${['1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '0', '⌫'].map(k => `<button type="button" class="btn small ghost" data-k="${k}" style="font-size:18px;padding:12px 0">${k}</button>`).join('')}</div></form>`,
      footer: '<button class="btn ghost" data-close>Close</button><button class="btn" id="dpGo">📞 Call</button>' });
    const num = $('#dpNum'); num.focus();
    $$('#dpKeys [data-k]').forEach(k => k.onclick = () => { num.value = k.dataset.k === '⌫' ? num.value.slice(0, -1) : num.value + k.dataset.k; num.focus(); });
    $('#dpWho').oninput = ev => { const m = withPhone.find(c => (c.company || c.name) + ' — ' + c.phone === ev.target.value); if (m) { num.value = m.phone; num.dataset.cust = m.id; num.dataset.name = m.company || m.name; } };
    const go = () => { const v = num.value.trim(); if (String(v).replace(/\D/g, '').length < 10) { toast('Enter a 10-digit phone number.', true); return; } closeDialPanel(); startDial({ dial: v, cust: num.dataset.cust || '', name: num.dataset.name || '' }); };
    $('#dpGo').onclick = go; $('#dpForm').onsubmit = ev => { ev.preventDefault(); go(); };
  }
  // Save an unknown caller as a customer (or link to an existing one).
  async function openSaveCaller(c) {
    let custs = []; try { custs = (await api('/api/admin/customers')).customers || []; } catch { /* */ }
    openDrawer({ title: 'Save caller as customer', body: `<p class="muted">Calls from <b>${esc(c.phone || '')}</b> will be linked to this customer — past calls and every future call.</p>
      <form id="scForm" class="ig"><div><label for="scName">Name *</label><input id="scName" value="${esc(c.contact_name || '')}" placeholder="Danielle Kelly"></div><div><label for="scCo">Company (if a business)</label><input id="scCo" value="${esc(c.company || '')}"></div>
      <div class="wide"><label for="scEm">Email (optional)</label><input id="scEm" type="email"></div><div class="wide"><label for="scNotes">Notes (optional)</label><textarea id="scNotes" rows="2" placeholder="e.g. residential, cleaning Monday"></textarea></div>
      <div class="wide"><label for="scExisting">…or link to an existing customer</label><select id="scExisting"><option value="">— Create a new customer —</option>${custs.map(x => `<option value="${x.id}">${esc((x.company || x.name || 'Customer #' + x.id) + (x.phone ? ' · ' + x.phone : ''))}</option>`).join('')}</select></div></form>`,
      footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="scGo">Save customer</button>' });
    $('#scGo').onclick = async () => {
      const ex = $('#scExisting').value, body = ex ? { customer_id: Number(ex) } : { name: $('#scName').value, company: $('#scCo').value, email: $('#scEm').value, notes: $('#scNotes').value };
      try { const r = await api(`/api/admin/calls/${c.id}/customer`, { method: 'POST', json: body }); const nm = r.customer.company || r.customer.name; toast(`${r.created ? 'Saved' : 'Linked to'} ${nm} — ${r.linked_calls} call${r.linked_calls === 1 ? '' : 's'} linked`); closeDrawer(); if (typeof loadCalls === 'function') loadCalls(); openCall({ ...c, customer_id: r.customer.id }); }
      catch (e) { toast(e.message, true); }
    };
  }
  setTimeout(() => { if (token) initPhone(); }, 1500);
  // In-app replacement for the browser's prompt(): resolves to the typed text, or null if cancelled.
  // Keeps the same contract as prompt() so callers only need `await`, and it is styled like the rest of the app.
  function askText(message, opts = {}) {
    return new Promise(resolve => {
      const wrap = document.createElement('div');
      wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.dataset.ask = '1';
      wrap.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:16px;z-index:900';
      wrap.innerHTML = `<div style="background:#fff;color:#1e293b;border-radius:14px;padding:18px;width:min(480px,100%);box-shadow:0 20px 50px rgba(15,23,42,.3)">
        <p style="white-space:pre-wrap;margin:0 0 10px">${esc(message)}</p>
        <textarea rows="${opts.multiline ? 4 : 1}" style="width:100%;box-sizing:border-box" placeholder="${esc(opts.placeholder || '')}">${esc(opts.value || '')}</textarea>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button type="button" class="btn ghost" data-no>Cancel</button><button type="button" class="btn" data-yes>OK</button></div></div>`;
      document.body.appendChild(wrap);
      const ta = wrap.querySelector('textarea');
      const finish = v => { document.removeEventListener('keydown', onKey, true); wrap.remove(); resolve(v); };
      const onKey = e => { if (e.key === 'Escape') finish(null); };
      document.addEventListener('keydown', onKey, true);
      wrap.querySelector('[data-no]').onclick = () => finish(null);
      wrap.querySelector('[data-yes]').onclick = () => finish(ta.value);
      ta.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !opts.multiline) { e.preventDefault(); finish(ta.value); } };
      ta.focus(); ta.select();
    });
  }
  function toast(text, isErr) {
    const t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : '');
    t.setAttribute('role', 'status');
    t.textContent = text;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), isErr ? 5000 : 2600);
  }

  // Tells an open admin page when a newer version is live, so it never runs old code against new data.
  const LOADED_BUILD = '__BUILD__';
  async function checkBuild() {
    if (LOADED_BUILD.indexOf('__BUILD') === 0 || document.getElementById('bcNewVersion')) return;
    try {
      const j = await (await fetch('/api/health', { cache: 'no-store' })).json();
      if (!j || !j.build || j.build === 'unknown' || j.build === LOADED_BUILD) return;
      const b = document.createElement('div');
      b.id = 'bcNewVersion'; b.setAttribute('role', 'status');
      b.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:9999;background:#1f6fd1;color:#fff;padding:10px 14px;border-radius:10px;display:flex;gap:10px;align-items:center;justify-content:space-between;box-shadow:0 4px 16px rgba(0,0,0,.2)';
      const s = document.createElement('span'); s.textContent = 'A newer version of Bright Clean is available. Reload this page to use it.';
      const r = document.createElement('button'); r.type = 'button'; r.textContent = 'Reload'; r.className = 'btn small'; r.onclick = () => location.reload();
      b.append(s, r); document.body.appendChild(b);
    } catch (e) { /* offline: check again later */ }
  }
  checkBuild(); setInterval(checkBuild, 5 * 60 * 1000);

  async function api(url, opts = {}) {
    if (signedOut && !url.startsWith('/api/admin/login')) throw new Error('Signed out');
    opts.headers = { ...(opts.headers || {}), 'X-BC-CSRF': '1' };
    if (opts.json !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.json);
      delete opts.json;
    }
    const r = await fetch(url, opts);
    let j = {};
    try { j = await r.json(); } catch { /* no body */ }
    if (r.status === 403 && j.mfa_setup_required) routeToMfaSetup();
    if (r.status === 401 && !url.startsWith('/api/admin/login')) {
      signOut('Your session ended. Please sign in again.');
      throw new Error('Signed out');
    }
    if (!r.ok) throw new Error(j.error || 'Request failed');
    return j;
  }

  // ---------- Status vocabularies ----------
  const STATUS = {
    leads: ['New', 'In Review', 'Site Walkthrough', 'Proposal in Progress', 'Proposal Sent', 'Won', 'Lost', 'Archived'],
    estimates: ['Draft', 'Ready', 'Sent', 'Viewed', 'Approved', 'Declined', 'Expired'],
    contracts: ['Draft', 'Review', 'Active', 'Renewal Due', 'Closed'],
    signature: ['Not sent', 'Sent', 'Viewed', 'Customer signed', 'Signed', 'Declined'],
    projects: ['Planning', 'Contracted', 'Mobilization', 'In Progress', 'Quality Review', 'Completed', 'On Hold'],
    invoices: ['Draft', 'Sent', 'Partially Paid', 'Paid', 'Overdue', 'Void']
  };
  const TONE = {
    New: 'blue', 'In Review': 'amber', 'Site Walkthrough': 'amber', 'Proposal in Progress': 'amber', 'Proposal Sent': 'blue', Won: 'green', Lost: 'red', Archived: '',
    Draft: '', Ready: 'blue', Sent: 'blue', Viewed: 'amber', Approved: 'green', Declined: 'red', Expired: 'red',
    Review: 'amber', Active: 'green', 'Renewal Due': 'amber', Closed: '',
    'Not sent': '', Signed: 'green',
    Planning: 'blue', Contracted: 'purple', Mobilization: 'amber', 'In Progress': 'blue', 'Quality Review': 'amber', Completed: 'green', 'On Hold': 'red',
    'Partially Paid': 'amber', Paid: 'green', Overdue: 'red', Void: ''
  };
  const badge = s => `<span class="badge ${TONE[s] || ''}">${esc(s || '—')}</span>`;
  // A job's status as the office sees it: while it is not complete, the review state shows (the crew still has to mark it complete after approval)
  const jobBadge = x => x && x.status !== 'Done' && x.review_status === 'Approved' ? `<span class="badge">Approved · crew to complete</span>`
    : x && x.status !== 'Done' && x.review_status === 'Submitted' ? `<span class="badge">Waiting for your review</span>`
    : badge(x && x.status);
  const options = (list, selected) => list.map(s => `<option${s === selected ? ' selected' : ''}>${esc(s)}</option>`).join('');
  const KIND_LABEL = { bid: 'Bid request', inquiry: 'Contact message', career: 'Job application' };

  // Invoice display status: past due and unpaid shows Overdue.
  const invoiceState = i => {
    const bal = Math.max(0, Number(i.amount || 0) - Number(i.paid_amount || 0));
    if (['Paid', 'Void', 'Draft'].includes(i.status)) return i.status;
    if (i.due_date && i.due_date < todayISO() && bal > 0) return 'Overdue';
    return i.status;
  };

  // ---------- State ----------
  const state = { leads: [], estimates: [], contracts: [], projects: [], invoices: [], customers: [], leadKind: 'all', view: 'overview' };

  // ---------- Auth ----------
  function signOut(message) { signedOut = true; try { if (es) { es.close(); es = null; } } catch { /* */ }
    // Revoke this device's token on the server too, so a copy of it stops working. Best effort: the browser forgets it either way.
    if (token) { try { fetch('/api/admin/logout', { method: 'POST', keepalive: true, headers: { 'X-BC-CSRF': '1' } }).catch(() => { /* */ }); } catch { /* */ } }
    // A signed-out browser must stop receiving calls: release the phone device.
    try { if (device) { device.destroy(); device = null; } } catch { /* */ }
    token = null;
    localStorage.removeItem(TOKEN_KEY);
    try { $('#tbName').textContent = '—'; $('#tbRole').textContent = ''; } catch { /* */ }
    closeDrawer();
    $('#app').hidden = true;
    $('#login').hidden = false;
    $('#loginStatus').textContent = message || '';
    $('#loginStatus').className = 'msg' + (message ? ' err' : '');
  }

  // Second sign-in step: when two-step sign-in is on, the password step returns a short-lived challenge and asks for the app code.
  let mfaToken = null;
  function showMfaStep(on) {
    mfaToken = on ? mfaToken : null;
    $('#lpField').hidden = !!on; $('#lp').required = !on;
    $('#mfaField').hidden = !on; $('#mfaCode').required = !!on;
    $('#loginBtn').textContent = on ? 'Confirm' : 'Sign in';
    if (on) { $('#mfaCode').value = ''; $('#mfaCode').focus(); }
  }
  $('#loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    const st = $('#loginStatus');
    st.className = 'msg'; st.textContent = 'Signing in…';
    try {
      let x;
      if (mfaToken) {
        x = await api('/api/admin/login/mfa', { method: 'POST', json: { mfa_token: mfaToken, code: $('#mfaCode').value } });
      } else {
        x = await api('/api/admin/login', { method: 'POST', json: formObj(e.target) });
        if (x.mfa_required) { mfaToken = x.mfa_token; showMfaStep(true); st.textContent = 'Enter the 6-digit code from your authenticator app.'; return; }
      }
      token = 'session'; signedOut = false;
      e.target.reset();
      showMfaStep(false);
      st.textContent = '';
      loadPrefs().finally(() => { start(); setTimeout(connectLive, 800); setTimeout(startLiveCard, 1200); setTimeout(() => { if (token) initPhone(); }, 1500); });
    } catch (err) { st.className = 'msg err'; st.textContent = err.message; if (mfaToken && /Start again/.test(err.message)) showMfaStep(false); }
  });
  $('#logout').addEventListener('click', () => signOut());
  // Narrow screens: the sidebar sits behind a Menu button; choosing a section closes it.
  $('#navToggle').addEventListener('click', () => { const open = document.querySelector('.side').classList.toggle('open'); $('#navToggle').setAttribute('aria-expanded', String(open)); });
  if ($('#navMarketing')) $('#navMarketing').addEventListener('click', () => { location.assign('/admin/marketing'); });
  $('#nav').addEventListener('click', e => { if (e.target.closest('button[data-view]')) { document.querySelector('.side').classList.remove('open'); $('#navToggle').setAttribute('aria-expanded', 'false'); } });

  // Owners and managers must set up two-step sign-in before using the app: send them straight to the Security card.
  // Restricted session: only Settings stays open, and the redirect runs at most once every few seconds, so a
  // refused request can never start a loop of refused requests.
  let mfaRouteUntil = 0;
  function routeToMfaSetup() {
    if (Date.now() < mfaRouteUntil) return;
    mfaRouteUntil = Date.now() + 4000;
    $$('#nav [data-view]').forEach(b => { b.hidden = b.dataset.view !== 'settings'; });
    { const g = $('#navAccGroup'); if (g) g.hidden = true; }
    const nav = document.querySelector('#nav [data-view="settings"]');
    if (nav) nav.click();
    try { setSettingsTab('security'); } catch { /* settings not built yet */ }
    if (typeof toast === 'function') toast('Set up two-step sign-in to continue (Settings → Security).', true);
  }
  // Settings → Security: turn two-step sign-in on or off for the signed-in account.
  const mfaMsg = (text, bad) => { const s = $('#mfaStatus'); s.className = bad ? 'msg err' : 'msg'; s.textContent = text; };
  async function loadMfa() {
    if (!$('#mfaCard')) return;
    try {
      const x = await api('/api/admin/mfa');
      $('#mfaOn').hidden = !x.enabled; $('#mfaStartBar').hidden = !!x.enabled; $('#mfaSetup').hidden = true;
      $('#mfaDisable').hidden = !!x.required;
      mfaMsg(x.enabled ? (x.required ? 'On, and required for your role. Signing in asks for a code from your app.' : 'On. Signing in asks for a code from your app.') : (x.required ? 'Required for your role. Set it up now to use Bright Clean.' : 'Off. Your password alone signs you in.'));
    } catch (err) { mfaMsg(err.message, true); }
  }
  function wireMfa() {
    if (!$('#mfaCard')) return;
    $('#mfaStart').addEventListener('click', async () => {
      try {
        const x = await api('/api/admin/mfa/setup', { method: 'POST' });
        $('#mfaSecret').textContent = x.secret; $('#mfaSetup').hidden = false; $('#mfaStartBar').hidden = true; $('#mfaConfirm').value = '';
        mfaMsg('Add this key to your app, then enter the 6-digit code it shows.');
        $('#mfaConfirm').focus();
      } catch (err) { mfaMsg(err.message, true); }
    });
    $('#mfaCancel').addEventListener('click', async () => {
      try { await api('/api/admin/mfa/cancel', { method: 'POST' }); } catch (err) { mfaMsg(err.message, true); return; }
      $('#mfaSetup').hidden = true; $('#mfaStartBar').hidden = false; mfaMsg('Set-up cancelled. Nothing was turned on. Start again for a new key.');
    });
    $('#mfaEnable').addEventListener('click', async () => {
      try {
        const x = await api('/api/admin/mfa/enable', { method: 'POST', json: { code: $('#mfaConfirm').value } });
        // The server issues a session that has passed the code check; keep it and reload into the full app.
        token = 'session';
        mfaMsg('Two-step sign-in is on. Reloading…'); toast('Two-step sign-in is on');
        setTimeout(() => location.reload(), 700);
      } catch (err) { mfaMsg(err.message, true); }
    });
    $('#mfaDisable').addEventListener('click', async () => {
      try {
        await api('/api/admin/mfa/disable', { method: 'POST', json: { code: $('#mfaOffCode').value } });
        $('#mfaOffCode').value = ''; toast('Two-step sign-in is off');
        loadMfa();
      } catch (err) { mfaMsg(err.message, true); }
    });
  }
  wireMfa();

  async function start() {
    try {
      const me = await api('/api/admin/me'); state.me = me;
      { const ag = $('#navAccGroup'); if (ag) ag.hidden = !['owner', 'manager'].includes(me.role); }
      { const cf = $('#navCrewFacts'); if (cf) cf.hidden = me.role !== 'owner'; }
      { const mk = $('#navMarketing'); if (mk) mk.hidden = !['owner', 'manager'].includes(me.role); }
      loadMfa();
      if (me.mfa_setup_required) routeToMfaSetup();
      state.people = {}; try { for (const x of ((await api('/api/admin/people')).people || [])) state.people[String(x.email).toLowerCase()] = x; } catch { /* names fall back to email */ }
      $('#whoEmail').textContent = me.email || ''; loadTopbar();
      { const lbl = document.querySelector('#whoRole') || (() => { const x = document.createElement('small'); x.id = 'whoRole'; x.style.cssText = 'display:block;opacity:.75'; $('#whoEmail').after(x); return x; })(); lbl.textContent = [me.name, me.label].filter(Boolean).join(' · '); }
      if (Array.isArray(me.views)) { $$('#nav [data-view]').forEach(b => { b.hidden = !me.views.includes(b.dataset.view); }); if (!me.views.includes((location.hash || '').slice(1) || 'overview')) location.hash = '#' + (me.home || me.views[0]); }
    } catch { return; }
    $('#login').hidden = true;
    $('#app').hidden = false;
    go((location.hash || '#overview').slice(1).split('/')[0] || 'overview', true);
  }

  // ---------- Insurance certificates ----------
  const INS_KINDS = { general_liability: 'General liability', workers_comp: 'Workers’ comp', auto: 'Auto', umbrella: 'Umbrella', bond: 'Bond', subcontractor: 'Subcontractor', other: 'Other' };
  const INS_BADGE = { expired: ['Expired', 'red'], expiring: ['Expires within 30 days', 'amber'], ok: ['Current', 'green'], no_date: ['No expiry date', 'blue'] };
  function insRow(r) {
    const [label, tone] = INS_BADGE[r.status] || INS_BADGE.no_date;
    const detail = [INS_KINDS[r.kind] || r.kind, r.carrier, r.policy_no ? 'policy ' + r.policy_no : ''].filter(Boolean).map(esc).join(' · ');
    return `<div class="insrow"><div><strong>${esc(r.holder)}</strong><div class="hint">${detail}</div>${r.notes ? `<div class="hint">${esc(r.notes)}</div>` : ''}</div>` +
      `<div class="insright"><span class="badge ${tone}">${label}</span> <span class="hint">${r.expires_on ? 'until ' + esc(r.expires_on) : ''}</span> ` +
      `<button class="btn ghost small danger" data-insdel="${r.id}">Remove</button></div></div>`;
  }
  async function loadInsurance() {
    const rows = (await api('/api/admin/insurance')) || [];
    $('#insNew').onclick = () => openForm({ title: 'Add certificate', sub: 'A policy the company holds, or a subcontractor certificate', defs: [
        { name: 'holder', label: 'Holder (company or person)' },
        { name: 'kind', label: 'Type', type: 'select', options: Object.entries(INS_KINDS) },
        { name: 'carrier', label: 'Carrier' }, { name: 'policy_no', label: 'Policy number' },
        { name: 'expires_on', label: 'Expires on', type: 'date' },
        { name: 'notes', label: 'Notes', type: 'textarea', wide: true }],
      submit: b => api('/api/admin/insurance', { method: 'POST', json: b }),
      after: () => { toast('Certificate saved'); loadInsurance(); } });
    const order = { expired: 0, expiring: 1, no_date: 2, ok: 3 };
    rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
    $('#insRows').innerHTML = rows.length ? rows.map(insRow).join('') : '<p class="empty">No certificates yet. Add the company policies first, then subcontractor certificates.</p>';
    $$('#insRows [data-insdel]').forEach(btn => btn.onclick = async () => {
      if (!confirm('Remove this certificate?')) return;
      try { await api('/api/admin/insurance/' + btn.dataset.insdel, { method: 'DELETE' }); toast('Certificate removed'); loadInsurance(); }
      catch (err) { toast(err.message, true); }
    });
  }

  // ---------- Proposal options: several choices, each with its own units and prices ----------
  // The price the options give (before tax), for the estimator's total box. Null when the estimate has no options.
  let estOptionsSubtotal = null, estOptionsFor = null;
  // A proposal that is not saved yet keeps its price options here; they are saved with it (see the estimate save).
  let pendingEstOptions = [];
  async function loadEstOptions(id, target) {
    const box = target || $('#estOpts'); if (!box) return;
    let d;
    if (id == null) d = { options: pendingEstOptions.map(o => ({ ...o, lines: o.lines.map(l => ({ ...l })) })), selected_option_id: null, locked: false };
    else { try { d = await api('/api/admin/estimates/' + id + '/options'); } catch (err) { box.innerHTML = '<p class="muted">' + esc(err.message) + '</p>'; return; } }
    estOptionsFor = id;
    if (id != null && d.options && d.options.length) { const chosen = d.options.find(o => o.id === d.selected_option_id); estOptionsSubtotal = (chosen || d.options.slice().sort((a, b) => a.total - b.total)[0]).total; } else estOptionsSubtotal = null;
    if (ef.elements.id.value === String(id)) calcEstimate();
    const SCOPE_CHOICES = ['Whole project', 'Per building'];
    const blankLine = () => ({ id: null, description: '', unit: '', quantity: 0, unit_price: 0 });
    let opts = d.options.map(o => ({ ...o, lines: o.lines.map(l => ({ ...l })) }));
    // Read what is on screen back into opts, so a redraw keeps unsaved edits.
    const capture = () => {
      box.querySelectorAll('[data-opt]').forEach(card => {
        const o = opts[Number(card.dataset.opt)]; if (!o) return;
        o.label = card.querySelector('[data-f="label"]').value;
        o.duration_weeks = card.querySelector('[data-f="duration_weeks"]').value;
        o.scope_kind = card.querySelector('[data-f="scope_kind"]').value;
        o.building = card.querySelector('[data-f="building"]').value;
        o.cost = card.querySelector('[data-f="cost"]').value;
        card.querySelectorAll('[data-line]').forEach(row => {
          const l = o.lines[Number(row.dataset.line)]; if (!l) return;
          l.description = row.querySelector('[data-l="description"]').value;
          l.unit = row.querySelector('[data-l="unit"]').value;
          l.quantity = row.querySelector('[data-l="quantity"]').value;
          l.unit_price = row.querySelector('[data-l="unit_price"]').value;
        });
      });
    };
    const lineAmount = l => (Number(l.quantity) || 0) * (Number(l.unit_price) || 0);
    const marginText = o => { const sub = o.lines.reduce((s, l) => s + lineAmount(l), 0), c = Number(o.cost); return sub > 0 && c > 0 ? ' · margin ' + ((sub - c) / sub * 100).toFixed(1) + '%' : ' · no cost entered, so the margin is not checked'; };
    const draw = () => {
      const locked = d.locked;
      const dis = locked ? ' disabled' : '';
      box.innerHTML = '<h3 class="secth" style="margin-top:0">Price options</h3>' +
        '<p class="muted">Offer the client several choices, for example a 1-, 2- or 3-week finish, or one building at a time. Each option lists its units, price per unit and amount. The client picks one on the proposal. Prices stay editable until the client accepts.</p>' +
        (d.selected_option_id ? '<p class="notice">The client chose option #' + d.selected_option_id + '. Its total is the proposal total.</p>' : '') +
        (locked ? '<p class="warn" style="display:block;padding:6px 10px;border-radius:8px">This proposal is ' + esc(String(d.status).toLowerCase()) + ', so its options can not be changed. Duplicate it to revise.</p>' : '') +
        (opts.length ? '' : '<p class="muted">No options yet. The proposal uses its single price below.</p>') +
        opts.map((o, oi) => '<div class="card" style="margin:8px 0;padding:10px" data-opt="' + oi + '">' +
          '<div class="f"><label>Option name</label><input data-f="label" value="' + esc(o.label || '') + '"' + dis + '></div>' +
          '<div class="f"><label>Weeks to finish</label><input type="number" min="1" max="52" data-f="duration_weeks" value="' + esc(o.duration_weeks ?? '') + '"' + dis + '></div>' +
          '<div class="f"><label>Scope</label><select data-f="scope_kind"' + dis + '>' + SCOPE_CHOICES.map(s => '<option' + (s === o.scope_kind ? ' selected' : '') + '>' + esc(s) + '</option>').join('') + '</select></div>' +
          '<div class="f"><label>Building (for a per-building option)</label><input data-f="building" value="' + esc(o.building || '') + '"' + dis + '></div>' +
          '<div class="f"><label>Internal cost of this option (for the margin check; the client does not see it)</label><input type="number" min="0" step="0.01" data-f="cost" value="' + esc(o.cost ?? '') + '"' + dis + '></div>' +
          '<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Item</th><th>Unit</th><th>Units</th><th>Price per unit</th><th>Amount</th><th></th></tr></thead><tbody>' +
          o.lines.map((l, li) => '<tr data-line="' + li + '"><td><input data-l="description" value="' + esc(l.description || '') + '"' + dis + '></td>' +
            '<td><input data-l="unit" value="' + esc(l.unit || '') + '" style="width:90px"' + dis + '></td>' +
            '<td><input data-l="quantity" type="number" min="0" step="any" value="' + esc(l.quantity) + '" style="width:90px"' + dis + '></td>' +
            '<td><input data-l="unit_price" type="number" min="0" step="0.01" value="' + esc(l.unit_price) + '" style="width:110px"' + dis + '></td>' +
            '<td class="num">' + money(lineAmount(l)) + '</td>' +
            '<td>' + (locked ? '' : '<button class="btn ghost small danger" data-rmline="' + li + '">Remove</button>') + '</td></tr>').join('') +
          '</tbody></table></div>' +
          '<p><b>Option total: ' + money(o.lines.reduce((s, l) => s + lineAmount(l), 0)) + '</b> before tax' + marginText(o) + '</p>' +
          (locked ? '' : '<button class="btn ghost small" data-addline="' + oi + '">Add item</button> <button class="btn ghost small danger" data-rmopt="' + oi + '">Remove option</button>') +
          '</div>').join('') +
        (locked ? '' : '<p><button class="btn ghost small" id="optAdd">Add option</button></p>' +
          '<div class="f"><label for="optReason">Why the prices changed (kept in the history)</label><input id="optReason" placeholder="e.g. walkthrough: more floor work"></div>' +
          '<button class="btn small" id="optSave">Save options</button>');
      // Typing in units or prices updates the amounts and the option total at once; saving still uses the typed values.
      const recalc = () => box.querySelectorAll('[data-opt]').forEach(card => {
        let sum = 0;
        card.querySelectorAll('[data-line]').forEach(row => {
          const q = Number(row.querySelector('[data-l="quantity"]').value) || 0, p = Number(row.querySelector('[data-l="unit_price"]').value) || 0;
          sum += q * p; const cell = row.querySelector('td.num'); if (cell) cell.textContent = money(q * p);
        });
        const cost = Number(card.querySelector('[data-f="cost"]').value) || 0;
        const note = sum > 0 && cost > 0 ? ' · margin ' + ((sum - cost) / sum * 100).toFixed(1) + '%' : ' · no cost entered, so the margin is not checked';
        const tot = [...card.querySelectorAll('p')].find(p => /^Option total/.test(p.textContent.trim()));
        if (tot) tot.innerHTML = '<b>Option total: ' + money(sum) + '</b> before tax' + note;
      });
      box.oninput = recalc;
      if (locked) return;
      $('#optAdd').onclick = () => { capture(); opts.push({ id: null, label: 'New option', duration_weeks: null, scope_kind: 'Whole project', building: '', lines: [blankLine()] }); draw(); };
      box.querySelectorAll('[data-addline]').forEach(b => b.onclick = () => { capture(); opts[Number(b.dataset.addline)].lines.push(blankLine()); draw(); });
      box.querySelectorAll('[data-rmline]').forEach(b => b.onclick = () => { capture(); const oi = Number(b.closest('[data-opt]').dataset.opt); opts[oi].lines.splice(Number(b.dataset.rmline), 1); draw(); });
      box.querySelectorAll('[data-rmopt]').forEach(b => b.onclick = () => { if (!confirm('Remove this option and its items?')) return; capture(); opts.splice(Number(b.dataset.rmopt), 1); draw(); });
      $('#optSave').onclick = async () => {
        capture();
        const payload = opts.map(o => ({ id: o.id || null, label: String(o.label || '').trim(), duration_weeks: o.duration_weeks === '' ? null : Number(o.duration_weeks), scope_kind: o.scope_kind, building: o.building || '', cost: o.cost === '' || o.cost == null ? null : Number(o.cost),
          lines: o.lines.map(l => ({ id: l.id || null, description: String(l.description || '').trim(), unit: l.unit || '', quantity: Number(l.quantity) || 0, unit_price: Number(l.unit_price) || 0 })) }));
        if (id == null) { pendingEstOptions = payload; toast('Options added. They are saved with the proposal.'); draw(); return; }
        try {
          const r = await api('/api/admin/estimates/' + id + '/options', { method: 'PUT', json: { options: payload, reason: $('#optReason').value } });
          toast('Options saved');
          if (r.resend_needed) toast('The client already has the link. Send the proposal again so they see the new prices.');
          if (ef.contains(box)) loadEstOptions(id, box); else openEstimate(id);
        } catch (err) { toast(err.message, true); }
      };
    };
    draw();
  }

  // ---------- Client insurance on a proposal ----------
  const INS_TYPES_UI = { general_liability: 'General liability', workers_comp: 'Workers comp', auto: 'Auto', umbrella: 'Umbrella', bond: 'Bond', subcontractor: 'Subcontractor', other: 'Other' };
  async function loadEstIns(id) {
    const box = $('#estIns'); if (!box) return;
    let req = { required: [], attached: [], missing: [] }, certs = [];
    try { [req, certs] = await Promise.all([api('/api/admin/estimates/' + id + '/insurance'), api('/api/admin/insurance')]); } catch (err) { box.innerHTML = '<p class="muted">' + esc(err.message) + '</p>'; return; }
    const attachedIds = new Set(req.attached.map(c => c.id));
    box.innerHTML = '<h3 class="secth" style="margin-top:0">Client insurance requirements</h3>' +
      '<p class="muted">Tick what the client requires. Sending is blocked until a current certificate is attached for each.</p>' +
      '<div style="margin:6px 0">' + Object.keys(INS_TYPES_UI).map(t => '<label style="display:inline-block;margin:0 14px 6px 0"><input type="checkbox" data-insreq="' + t + '"' + (req.required.includes(t) ? ' checked' : '') + '> ' + esc(INS_TYPES_UI[t]) + '</label>').join('') + '</div>' +
      '<button class="btn ghost small" id="insReqSave">Save requirements</button>' +
      '<h3 class="secth">Attached certificates</h3>' +
      (req.attached.length ? '<ul class="plain">' + req.attached.map(c => '<li style="margin:4px 0">' + esc(INS_TYPES_UI[c.kind] || c.kind) + ' · ' + esc(c.holder) + ' · ' + esc(c.status === 'expired' ? 'EXPIRED ' + (c.expires_on || '') : (c.expires_on ? 'until ' + c.expires_on : 'no expiry date')) + ' <button class="btn ghost small danger" data-insrem="' + c.id + '">Remove</button></li>').join('') + '</ul>' : '<p class="muted">No certificate attached yet.</p>') +
      '<div class="f"><label for="insAdd">Attach a certificate</label><select id="insAdd"><option value="">Choose…</option>' + certs.filter(c => !attachedIds.has(c.id)).map(c => '<option value="' + c.id + '">' + esc(INS_TYPES_UI[c.kind] || c.kind) + ' · ' + esc(c.holder) + ' · ' + esc(c.expires_on || 'no expiry') + (c.status === 'expired' ? ' (expired)' : '') + '</option>').join('') + '</select> <button class="btn ghost small" id="insAttach">Attach</button></div>' +
      (req.missing.length ? '<p class="warn" style="display:block;padding:6px 10px;border-radius:8px">Sending is blocked until these are attached and current: ' + esc(req.missing.join(', ')) + '.</p>' : '');
    $('#insReqSave').onclick = async () => { const required = [...box.querySelectorAll('[data-insreq]:checked')].map(x => x.dataset.insreq); try { await api('/api/admin/estimates/' + id + '/insurance', { method: 'PUT', json: { required } }); toast('Requirements saved'); loadEstIns(id); } catch (err) { toast(err.message, true); } };
    $('#insAttach').onclick = async () => { const cid = $('#insAdd').value; if (!cid) return; try { await api('/api/admin/estimates/' + id + '/insurance/' + cid, { method: 'POST' }); toast('Certificate attached'); loadEstIns(id); } catch (err) { toast(err.message, true); } };
    box.querySelectorAll('[data-insrem]').forEach(b => b.onclick = async () => { try { await api('/api/admin/estimates/' + id + '/insurance/' + b.dataset.insrem, { method: 'DELETE' }); toast('Certificate removed'); loadEstIns(id); } catch (err) { toast(err.message, true); } });
  }

  // ---------- Navigation ----------
  // The Accounting page's current tab (set from the sidebar drop-down or the tab bar on the page).
  let accTab = 'overview';
  const VIEWS = ['website','overview', 'workqueue', 'leads', 'customers', 'issues', 'calls', 'emails', 'proposals', 'estimator', 'contracts', 'projects', 'invoices', 'subscriptions', 'clientmsgs', 'schedule', 'units', 'quality', 'documents', 'takeoffs', 'reports', 'crewfacts', 'accounting', 'scopes', 'activity', 'settings', 'insurance'];
  // ---------- Collapsible cards ----------
  // A tall card on a page gets a header that opens and closes it. Closing only hides the card's contents (they stay in the
  // page, so forms and charts keep their values). A card that is taller than about 300px starts closed unless the user has
  // opened or closed it, and that choice is remembered per card title.
  const CS_TALL = 300;
  const csKey = (view, title) => 'bc_cs:' + view + ':' + title;
  const csGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const csSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: state just is not remembered */ } };
  function csSetOpen(card, open, key) {
    card.classList.toggle('cs-closed', !open);
    const tog = card.querySelector('.cs-toggle');
    if (tog) { tog.setAttribute('aria-expanded', String(open)); tog.textContent = open ? '▾' : '▸'; }
    if (key) csSet(key, open ? '1' : '0');
  }
  function csApply(view) {
    const el = view && document.getElementById('v-' + view); if (!el) return;
    // .pipeblock is the lead Sales Pipeline: its heading and the pipeline card open and close together.
    el.querySelectorAll('.card, .pipeblock').forEach(card => {
      if (card.closest('#leadWorkspace, .lppane, .tablewrap, dialog, [role="dialog"], .drawer, #drawer, .lpcard')) return;
      const head = card.firstElementChild;
      if (!head || card.children.length < 2) return;
      if (!(head.tagName === 'H2' || head.tagName === 'H3' || head.classList.contains('secth') || head.classList.contains('cardhead'))) return;
      if (head.closest('.pagehead') || head.querySelector('input, select, textarea')) return;
      // The title is read without the toggle's arrow, so the saved key stays the same on every pass.
      const title = [...head.childNodes].filter(n => !(n.nodeType === 1 && n.classList.contains('cs-toggle'))).map(n => n.textContent).join(' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!title) return;
      const key = csKey(view, title);
      if (!card.classList.contains('cs-head-able')) {
        card.classList.add('cs-head-able'); head.classList.add('cs-head');
        // A dedicated button, so links and buttons inside the header keep working.
        const tog = document.createElement('button');
        tog.type = 'button'; tog.className = 'cs-toggle'; tog.setAttribute('aria-label', 'Open or close ' + title);
        tog.addEventListener('click', () => csSetOpen(card, card.classList.contains('cs-closed'), key));
        head.appendChild(tog);
      }
      const saved = csGet(key);
      if (saved !== null) { csSetOpen(card, saved === '1'); return; }
      // No saved choice: remember the last open height so a closed card keeps its size and does not flip back and forth.
      if (!card.classList.contains('cs-closed')) card.dataset.csH = String(Math.round(card.getBoundingClientRect().height));
      csSetOpen(card, Number(card.dataset.csH || 0) <= CS_TALL);
    });
  }
  let csTimer = null;
  // Cards on a page fill in after data loads, so re-check after each render burst (class changes do not trigger it).
  new MutationObserver(() => { clearTimeout(csTimer); csTimer = setTimeout(() => csApply(state.view), 250); })
    .observe(document.body, { childList: true, subtree: true });
  function go(view, replace) {
    view = String(view || '').split('/')[0];
    if (view === 'customer') view = 'customers';
    if (leadWsOpen && view !== 'leads') closeLeadWorkspace();
    if (!VIEWS.includes(view)) view = 'overview';
    if (state.me && Array.isArray(state.me.views) && !state.me.views.includes(view)) view = state.me.home || state.me.views[0];
    state.view = view;
    $$('.view').forEach(v => v.classList.toggle('active', v.id === 'v-' + view));
    const navView = view === 'estimator' ? 'proposals' : view === 'customer' ? 'customers' : view;
    $$('#nav button[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === navView && !b.dataset.schTab && (!b.dataset.accTab || b.dataset.accTab === accTab)));
    if (view === 'accounting') setAccExpanded(true);
    const cur = location.hash || '';
    const hash = view === 'contracts' && cur.startsWith('#contracts/') ? cur : '#' + view;
    if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
    window.scrollTo(0, 0);
    load(view);
  }
  // Back/Forward: the address bar has already changed when this runs. If the open contract has unsaved edits and the
  // user is leaving it, ask first; if they cancel, put the address bar back on the contract still on screen.
  window.addEventListener('popstate', () => {
    const to = location.hash || '';
    const toId = to.startsWith('#contracts/') ? Number(to.split('/')[1]) : null;
    if (cwDirty && cwData && cwData.contract.id !== toId && !leaveContract()) { history.pushState(null, '', '#contracts/' + cwData.contract.id); return; }
    go((location.hash || '#overview').slice(1));
  });
  $$('#nav button[data-view]').forEach(b => b.addEventListener('click', () => { if (b.dataset.view === 'contracts') { if (!leaveContract()) return; history.replaceState(null, '', '#contracts'); } if (b.dataset.accTab) accTab = b.dataset.accTab; if (b.dataset.leadTab) { state.leadTab = b.dataset.leadTab; state.leadKind = b.dataset.leadPipe ? 'bid' : 'all'; leadStatusSel.value = b.dataset.leadPipe ? 'open' : ''; state.leadPage = 1; } go(b.dataset.view); if (b.dataset.schTab) setTimeout(() => { const t = $('#schTabs [data-sp="' + b.dataset.schTab + '"]'); if (t) { t.click(); $$('#nav button[data-view="schedule"]').forEach(x => x.classList.toggle('active', (x.dataset.schTab || '') === b.dataset.schTab)); } }, 0); }));
  document.addEventListener('click', e => {
    const link = e.target.closest('[data-view-link]');
    if (link) go(link.dataset.viewLink);
    const act = e.target.closest('[data-action="new-estimate"]');
    if (act) openEstimator();
    const nw = e.target.closest('[data-new]');
    if (nw) openRecord(nw.dataset.new, null);
  });

  async function load(view) {
    try {
      if (view === 'overview') { await loadOverview(); loadCcWork().catch(() => {}); }
      if (view === 'workqueue') await loadWorkQueue();
      if (view === 'leads') await loadLeads();
      if (view === 'customers') await loadCustomers();
      if (view === 'proposals') await loadEstimates();
      if (['contracts', 'projects', 'invoices'].includes(view)) await loadRegister(view);
      if (view === 'contracts') showContractRoute();
      if (view === 'subscriptions') loadSubscriptions();
      if (view === 'clientmsgs') loadClientMsgs();
      if (view === 'issues') await loadIssues();
      if (view === 'calls') await loadCalls();
      if (view === 'schedule') await loadSchedule();
      if (view === 'units') await loadUnits();
      if (view === 'quality') await loadQuality();
      if (view === 'documents') await loadDocuments();
      if (view === 'reports') await loadReports();
      if (view === 'crewfacts') await loadCrewFacts();
      if (view === 'accounting') await loadAccounting();
      if (view === 'emails') await loadEmails();
      if (view === 'takeoffs') await loadTakeoffs();
      if (view === 'scopes') await loadScopes();
      if (view === 'website') await loadWebsite();
      if (view === 'activity') await loadActivity();
      if (view === 'settings') await loadSettings();
      if (view === 'insurance') await loadInsurance();
    } catch (err) { if (err.message !== 'Signed out') toast(err.message, true); }
    refreshNewCount();
  }

  // Top cards can be dragged into a new order. The order is remembered on this browser for each card set.
  function arrangeKpis(sel, key) {
    const box = document.querySelector(sel); if (!box) return;
    const labelOf = el => cardLabel(el);
    let order = []; try { order = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* private browsing */ }
    const cards = [...box.children];
    cards.sort((a, b) => { const ia = order.indexOf(labelOf(a)), ib = order.indexOf(labelOf(b)); return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib); });
    cards.forEach(c => box.appendChild(c));
    cards.forEach(c => {
      c.setAttribute('draggable', 'true'); c.style.cursor = 'grab'; c.title = 'Drag to move this card';
      c.ondragstart = e => { e.dataTransfer.setData('text/plain', labelOf(c)); c.style.opacity = '0.5'; };
      c.ondragend = () => { c.style.opacity = ''; };
      c.ondragover = e => e.preventDefault();
      c.ondrop = e => {
        e.preventDefault();
        const from = [...box.children].find(x => labelOf(x) === e.dataTransfer.getData('text/plain'));
        if (!from || from === c) return;
        const kids = [...box.children];
        if (kids.indexOf(from) < kids.indexOf(c)) box.insertBefore(from, c.nextSibling); else box.insertBefore(from, c);
        try { localStorage.setItem(key, JSON.stringify([...box.children].map(labelOf))); } catch { /* ignore */ }
      };
    });
  }
  async function refreshNewCount() {
    try {
      const a = (await api('/api/admin/leads')).leads || [];
      state.leads = a;
      const n = a.filter(l => l.status === 'New').length;
      $('#navNew').hidden = !n;
      $('#navNew').textContent = n;
    } catch { /* ignore */ }
  }

  // ---------- Overview ----------
  const ICON = {
    leads: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    dollar: '<path d="M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a7 7 0 0 1 14 0v1M19 8v6M22 11h-6"/>',
    inv: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 18v-6M9.5 13.5h4a1.5 1.5 0 0 1 0 3h-3a1.5 1.5 0 0 0 0 3h4"/>',
    layers: '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    calls: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
    emails: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/>',
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    voicemail: '<circle cx="6" cy="12" r="4"/><circle cx="18" cy="12" r="4"/><path d="M6 16h12"/>',
    customers: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3M16 3.13a4 4 0 0 1 0 7.75"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>'
  };
  const svg = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
  const chg = c => c === null || c === undefined ? '<small class="flat">no prior data</small>' : `<small class="${c > 0 ? 'up' : c < 0 ? 'down' : 'flat'}">${c > 0 ? '▲' : c < 0 ? '▼' : ''} ${Math.abs(c)}% vs prior</small>`;
  $('#ccDays').addEventListener('change', () => { savePref('command_center', { ...(prefs.command_center || {}), days: $('#ccDays').value }); loadOverview(); });
  setInterval(() => { if (!signedOut && token && state.view === 'overview' && document.visibilityState === 'visible' && !document.querySelector('#drawerRoot .drawer')) loadOverview().catch(() => {}); }, 30000);
  // ---- Crew message alert: a card pops up when a crew member writes; the first check only sets the baseline ----
  let crewUnreadSeen = null;
  const crewHourAlerted = new Set(); // last-message ids already re-alerted after an hour with no reply
  async function checkCrewMessages() {
    if (!token || signedOut || document.visibilityState !== 'visible') return;
    const r = await api('/api/admin/crew-messages');
    const threads = r.threads || [];
    const unread = threads.reduce((n, t) => n + (t.unread || 0), 0);
    if (crewUnreadSeen === null) { crewUnreadSeen = unread; }
    else if (unread > crewUnreadSeen) {
      const hot = threads.filter(t => t.unread).sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)))[0];
      if (hot) showCrewAlert(hot, unread - crewUnreadSeen);
    }
    crewUnreadSeen = unread;
    // Still no office reply after an hour: alert again, once for each crew message.
    for (const t of threads) {
      if (t.waiting_over_hour && !crewHourAlerted.has(t.waiting_id)) { crewHourAlerted.add(t.waiting_id); showCrewAlert(t, 0, true); }
    }
  }
  function showCrewAlert(t, n, overHour) {
    document.querySelectorAll('.crew-alert').forEach(x => x.remove());
    const box = document.createElement('div');
    box.className = 'crew-alert'; box.setAttribute('role', 'alert');
    box.innerHTML = '<div><b></b><small></small></div><button class="btn small" type="button">Open</button><button class="btn ghost small" type="button" aria-label="Dismiss">✕</button>';
    box.querySelector('b').textContent = overHour ? 'No reply for over an hour: ' + t.name : (n > 1 ? n + ' new messages from ' : 'New message from ') + t.name;
    box.querySelector('small').textContent = t.last_body || '';
    const btns = box.querySelectorAll('button');
    btns[0].onclick = () => { box.remove(); openCrewMessages(t.id).catch(err => toast(err.message, true)); };
    btns[1].onclick = () => box.remove();
    document.body.appendChild(box);
    setTimeout(() => { if (box.isConnected) box.classList.add('faded'); }, 15000); // dims after 15 seconds; stays until dismissed or opened
  }
  setInterval(() => { checkCrewMessages().catch(() => {}); }, 15000);
  // ---- Personal preferences (per user) ----
  let prefs = {};
  async function loadPrefs() { try { prefs = await api('/api/admin/prefs'); } catch { prefs = {}; } }
  async function savePref(key, value) { prefs[key] = value; try { await api('/api/admin/prefs/' + key, { method: 'PUT', json: value }); } catch (e) { toast('Could not save your view: ' + e.message, true); } }
  // ---- Live updates: the server pushes "something changed"; the open screen reloads from the API ----
  let es = null, esTimer = null, esBackoff = 2000, liveOn = false, pending = new Set();
  function setLiveBadge(on) { liveOn = on; const b = document.querySelector('#todayLine .live'); if (b) { b.textContent = on ? 'Live' : 'Offline — retrying'; b.style.opacity = on ? '1' : '.6'; b.title = on ? 'Updates appear within seconds' : 'Live updates paused; data still refreshes every minute'; } }
  async function connectLive() {
    if (!token || signedOut || es) return;
    try { const { ticket } = await api('/api/admin/events/ticket', { method: 'POST', json: {} }); es = new EventSource('/api/admin/events?ticket=' + ticket); }
    catch { return setTimeout(connectLive, esBackoff = Math.min(esBackoff * 2, 60000)); }
    es.addEventListener('hello', () => { esBackoff = 2000; setLiveBadge(true); });
    es.addEventListener('change', ev => { try { JSON.parse(ev.data).forEach(e => pending.add(e.entity)); } catch { /* */ } clearTimeout(esTimer); esTimer = setTimeout(applyLive, 1200); });
    es.onerror = () => { setLiveBadge(false); try { es.close(); } catch { /* */ } es = null; setTimeout(connectLive, esBackoff = Math.min(esBackoff * 2, 60000)); };
  }
  function applyLive() {
    const ents = [...pending]; pending.clear();
    if ($('#drawerRoot') && $('#drawerRoot').children.length) { ents.forEach(e => pending.add(e)); esTimer = setTimeout(applyLive, 4000); return; } // never refresh under an open panel
    if (ents.some(e => /call/.test(e))) refreshLiveCard();
    const v = state.view;
    if (v === 'overview') loadOverview().catch(() => {});
    else if (v === 'calls' && ents.some(e => /call/.test(e))) loadCalls().catch(() => {});
    else if (v === 'leads' && ents.some(e => /lead/.test(e))) loadLeads().catch(() => {});
  }
  // ---- Live operations: every number opens the exact records behind it ----
  let liveTimer = null, liveData = null;
  const OPEN_BY = { lead: id => openLead(id), estimate: id => openEstimate(id), contract: id => openContract(id), invoice: id => openRecord('invoices', id), project: id => openProject(id), call: id => openCall({ id }),
    issue: async id => { try { const r = await api('/api/admin/issues/' + id); openIssue(r.item || r.issue || r); } catch (e) { toast(e.message, true); } }, complaint: id => openComplaint(id) };
  async function loadLive() {
    const el = $('#ccLive'); if (!el) return;
    try {
      const d = liveData = await api('/api/admin/command-center/metrics?days=' + $('#ccDays').value);
      const hidden = (prefs.command_center && prefs.command_center.hidden) || [], groups = ['Quality', 'Sales', 'Operations', 'Finance', 'Calls & AI', 'Management'].filter(g => !hidden.includes(g));
      el.innerHTML = `<div class="sechead" style="display:flex;justify-content:space-between;align-items:baseline;margin:18px 0 8px"><h2 style="margin:0">Live operations</h2><small class="muted">Click any line to see the exact records · updated ${esc(new Date(d.as_of).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))} · <a href="#" id="liveRefresh">Refresh</a> · <a href="#" id="liveCustom">Customize</a>${hidden.length ? ` <span class="muted">(${hidden.length} hidden)</span>` : ''}</small></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:12px;align-items:start">${groups.map(g => `<div class="card" style="padding:12px 14px"><h3 class="secth" style="margin:0 0 6px">${esc(g)}</h3>${d.metrics.filter(m => m.group === g).map(m => m.error
          ? `<div class="muted" style="font-size:13px;padding:6px 0" title="${esc(m.error)}">${esc(m.label)}: unavailable</div>`
          : `<button type="button" class="liverow" data-drill="${m.key}" style="display:flex;width:100%;justify-content:space-between;align-items:center;gap:8px;padding:7px 4px;border:0;border-bottom:1px solid #eef2f6;background:none;cursor:pointer;text-align:left;font:inherit;color:inherit">
              <span>${esc(m.label)}</span><span style="white-space:nowrap"><b style="color:${m.alert ? '#c0392b' : 'inherit'}">${m.count}</b>${m.amount != null && m.count ? ` <small class="muted">${money(m.amount)}</small>` : ''} ›</span></button>`).join('')}</div>`).join('')}</div>`;
      if (!hidden.includes('Finance')) { try { const dv = await api('/api/admin/command-center/divisions?days=' + $('#ccDays').value); const tot = dv.rows.reduce((t, r) => t + r.collected, 0);
        const box = document.createElement('div'); box.className = 'card'; box.style.cssText = 'padding:12px 14px;margin-top:12px';
        box.innerHTML = `<h3 class="secth" style="margin:0 0 6px">Collected by service (period)</h3>${dv.rows.length ? dv.rows.map(r => `<button type="button" class="liverow" data-svc="${esc(r.service)}" style="display:block;width:100%;border:0;background:none;cursor:pointer;text-align:left;font:inherit;color:inherit;padding:5px 0"><span style="display:flex;justify-content:space-between"><span>${esc(r.service)}</span><b>${money(r.collected)} ›</b></span><span style="display:block;height:6px;background:#e6edf5;border-radius:4px;margin-top:3px"><span style="display:block;height:6px;border-radius:4px;background:#2563eb;width:${tot ? Math.max(2, Math.round(r.collected / tot * 100)) : 0}%"></span></span></button>`).join('') : '<p class="muted" style="margin:0">No payments recorded in this period. Record payments on invoices to see collections by service.</p>'}`;
        $('#ccLive').appendChild(box); $$('#ccLive [data-svc]').forEach(b => b.onclick = () => openDrill('collected', { service: b.dataset.svc })); } catch { /* optional panel */ } }
      try { const ap = await api('/api/admin/autopilot/activity'); const ic = { done: '✅', needs_approval: '⏳', blocked: '⚠️', failed: '❌' };
        const row = x => `<button type="button" class="liverow" data-cmpo="${x.ref_id}" title="${esc(x.step)}" style="display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #eef2f6;background:none;padding:5px 2px;cursor:pointer;font:inherit;font-size:13px;color:inherit;overflow-wrap:anywhere">${ic[x.status] || '•'} <b>${esc(x.ref_number || '')}</b> ${esc(x.step)} <small class="muted">· ${esc(fmtWhen(x.created_at))}</small></button>`;
        const ab = document.createElement('div'); ab.className = 'card'; ab.style.cssText = 'padding:12px 14px;margin-top:12px';
        ab.innerHTML = `<h3 class="secth" style="margin:0 0 6px">Autopilot activity</h3><small class="muted">What the system detected, decided and did — and what is waiting on a person.</small>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-top:8px;align-items:start">${[['Awaiting your decision', ap.awaiting, 'Nothing waiting.'], ['Exceptions', ap.exceptions, 'None.'], ['Recent actions', ap.recent, 'No activity yet.']].map(([t, list, empty], k) => `<div><b>${t}${k < 2 ? ` (${list.length})` : ''}</b>${list.slice(0, 3).map(row).join('') || `<p class="muted">${empty}</p>`}${list.length > 3 ? `<details><summary class="muted" style="cursor:pointer;font-size:13px;margin-top:4px">Show all ${list.length}</summary>${list.slice(3).map(row).join('')}</details>` : ''}</div>`).join('')}</div>`;
        $('#ccLive').appendChild(ab); $$('#ccLive [data-cmpo]').forEach(b => b.onclick = () => { go('quality'); setTimeout(() => openComplaint(Number(b.dataset.cmpo)), 350); });
      } catch { /* optional panel */ }
      const LEAD_LISTS = { new_leads: ['all', ''], uncontacted_leads: ['all', ''], bids_due_7: ['bid', ''] };
      $$('#ccLive [data-drill]').forEach(b => b.onclick = () => LEAD_LISTS[b.dataset.drill] ? openLeadList(...LEAD_LISTS[b.dataset.drill]) : openDrill(b.dataset.drill));
      $('#liveRefresh').onclick = ev => { ev.preventDefault(); loadLive(); };
      $('#liveCustom').onclick = ev => { ev.preventDefault(); const all = ['Quality', 'Sales', 'Operations', 'Finance', 'Calls & AI', 'Management'];
        openDrawer({ title: 'Customize Live operations', sub: 'Only changes what you see. Business records are not affected.', body: `<p class="muted">Show these groups:</p>${all.map(g => `<label class="chk" style="display:block;margin:6px 0"><input type="checkbox" data-g="${esc(g)}"${hidden.includes(g) ? '' : ' checked'}> ${esc(g)}</label>`).join('')}`,
          footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="custSave">Save</button>' });
        $('#custSave').onclick = async () => { const h = $$('#drawerRoot [data-g]').filter(x => !x.checked).map(x => x.dataset.g); await savePref('command_center', { ...(prefs.command_center || {}), hidden: h }); closeDrawer(); loadLive(); }; };
    } catch (e) { el.innerHTML = `<p class="msg err">Live operations could not load: ${esc(e.message)} <a href="#" id="liveRetry">Retry</a></p>`; const r = $('#liveRetry'); if (r) r.onclick = ev => { ev.preventDefault(); loadLive(); }; }
    clearTimeout(liveTimer); liveTimer = setTimeout(() => { if (state.view === 'overview' && !document.hidden) loadLive(); }, 60000);
  }
  async function openDrill(key, extra) {
    let d; try { d = await api(`/api/admin/command-center/drill/${key}?days=${$('#ccDays').value}${extra && extra.service ? '&service=' + encodeURIComponent(extra.service) : ''}`); } catch (e) { return toast(e.message, true); }
    const per = d.days === 1 ? 'today' : `last ${d.days} days`;
    openDrawer({ title: `${d.label} (${d.count})`, sub: `${d.group}${d.amount != null ? ' · total ' + money(d.amount) : ''} · period: ${per} · as of ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`,
      body: d.rows.length ? `<div>${d.rows.map(r => `<button type="button" class="liverow" data-open="${r.id}" style="display:flex;width:100%;justify-content:space-between;gap:10px;padding:10px 4px;border:0;border-bottom:1px solid #eef2f6;background:none;cursor:pointer;text-align:left;font:inherit;color:inherit">
          <span style="min-width:0"><b>${esc(r.title || '—')}</b><br><small class="muted">${esc(r.sub || '')}</small></span><span style="white-space:nowrap;text-align:right">${r.amount != null ? `<b>${money(r.amount)}</b><br>` : ''}<small class="muted">${esc(String(r.date || '').slice(0, 10))}</small></span></button>`).join('')}${d.count > d.rows.length ? `<p class="muted">Showing the latest ${d.rows.length} of ${d.count}.</p>` : ''}</div>`
        : `<p class="muted">Nothing here right now${d.view ? ` — <a href="#" id="drillGo">open ${esc(d.view)}</a>` : ''}.</p>`,
      footer: `<button class="btn ghost" data-close>Close</button>${d.view ? `<button class="btn ghost" id="drillPage">Open ${esc(d.view)} page</button>` : ''}` });
    $$('#drawerRoot [data-open]').forEach(b => b.onclick = async () => { const id = Number(b.dataset.open); closeDrawer(); go(d.view); if (d.open && OPEN_BY[d.open]) { await new Promise(r => setTimeout(r, 350)); OPEN_BY[d.open](id); } });
    if ($('#drillPage')) $('#drillPage').onclick = () => { closeDrawer(); go(d.view); };
    if ($('#drillGo')) $('#drillGo').onclick = ev => { ev.preventDefault(); closeDrawer(); go(d.view); };
  }
  async function openAttention() {
    const d = liveData || await api('/api/admin/command-center/metrics?days=' + $('#ccDays').value).catch(() => null); if (!d) return;
    const items = d.metrics.filter(m => m.alert);
    openDrawer({ title: `Needs attention (${items.reduce((s, m) => s + m.count, 0)})`, sub: 'Each line opens the exact records',
      body: items.length ? items.map(m => `<button type="button" class="liverow" data-drill="${m.key}" style="display:flex;width:100%;justify-content:space-between;padding:10px 4px;border:0;border-bottom:1px solid #eef2f6;background:none;cursor:pointer;font:inherit;color:inherit"><span>${esc(m.group)} · ${esc(m.label)}</span><b style="color:#c0392b">${m.count} ›</b></button>`).join('') : '<p class="muted">Nothing needs attention right now.</p>',
      footer: '<button class="btn ghost" data-close>Close</button>' });
    $$('#drawerRoot [data-drill]').forEach(b => b.onclick = () => openDrill(b.dataset.drill));
  }
  // Revenue & activity trend: collected money and proposal value by month, with win rate.
  function renderCcTrend(t) {
    const box = $('#ccTrend'); if (!box || !t || !t.months) return;
    // Stacked bars per month: collected (revenue) at the base, proposals sent (estimates) on top; win rate as a green line on a 0-100% scale.
    const W = 640, H = 280, PL = 58, PR = 44, PT = 14, PB = 30, n = t.months.length, cw = (W - PL - PR) / n, bw = Math.min(56, cw * 0.5);
    const top = Math.max(1000, ...t.months.map(m => Number(m.revenue) + Number(m.estimates)));
    const mag = Math.pow(10, Math.floor(Math.log10(top))), scale = Math.ceil(top / mag) * mag;
    const y = v => PT + (H - PT - PB) * (1 - v / scale);
    const kfmt = v => v >= 1000 ? '$' + Math.round(v / 1000) + 'K' : '$' + Math.round(v);
    let grid = '', bars = '', labels = '', pts = [];
    for (let k = 0; k <= 4; k++) {
      const v = scale * k / 4, yy = y(v).toFixed(1);
      grid += '<line x1="' + PL + '" x2="' + (W - PR) + '" y1="' + yy + '" y2="' + yy + '" stroke="#e9eef4"/>'
        + '<text x="' + (PL - 8) + '" y="' + (Number(yy) + 4) + '" text-anchor="end" font-size="11" fill="#6b7a8c">' + kfmt(v) + '</text>'
        + '<text x="' + (W - PR + 8) + '" y="' + (Number(yy) + 4) + '" text-anchor="start" font-size="11" fill="#6b7a8c">' + (k * 25) + '%</text>';
    }
    t.months.forEach((m, i) => {
      const rev = Number(m.revenue) || 0, est = Number(m.estimates) || 0, x = PL + i * cw + (cw - bw) / 2, cx = PL + i * cw + cw / 2;
      if (rev > 0) bars += '<rect x="' + x.toFixed(1) + '" y="' + y(rev).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(0) - y(rev)).toFixed(1) + '" fill="#1f5fd6" rx="3"><title>Collected ' + money(rev) + '</title></rect>';
      if (est > 0) bars += '<rect x="' + x.toFixed(1) + '" y="' + y(rev + est).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(rev) - y(rev + est)).toFixed(1) + '" fill="#9cc4f2" rx="3"><title>Proposals sent ' + money(est) + '</title></rect>';
      labels += '<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12" fill="#6b7a8c">' + esc(m.label) + '</text>';
      if (m.win_rate != null) pts.push(cx.toFixed(1) + ',' + (PT + (H - PT - PB) * (1 - Number(m.win_rate) / 100)).toFixed(1));
    });
    const line = pts.length ? '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#1f9d55" stroke-width="2.5"/>' + pts.map(p => '<circle cx="' + p.split(',')[0] + '" cy="' + p.split(',')[1] + '" r="3.5" fill="#1f9d55"/>').join('') : '';
    box.innerHTML = '<div class="cardhead"><h2>Revenue &amp; Activity Trend</h2><small class="muted">Last ' + n + ' months</small></div>'
      + '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto" role="img" aria-label="Collected, proposals sent and win rate by month">' + grid + bars + line + labels + '</svg>'
      + '<p class="muted" style="margin:6px 0 0;font-size:12px;text-align:center"><span style="color:#1f5fd6">■</span> Revenue (collected) &nbsp; <span style="color:#9cc4f2">■</span> Estimates (proposals sent) &nbsp; <span style="color:#1f9d55">●</span> Win Rate</p>';
  }

  // Command Center cards: what needs attention (opens Today's Work), communications (opens each center), and today's schedule.
  async function loadCcExtras() {
    const days = $('#ccDays') ? $('#ccDays').value : 30;
    const alerts = null; // the attention list is built from the records in loadOverview
    if (alerts) {
      try {
        const a = await api('/api/admin/work-queue/assistant');
        alerts.innerHTML = '<div class="cardhead"><h2>Needs attention</h2><button class="linklike" data-view-link="workqueue">Today’s work</button></div>'
          + (a.suggestions.length ? '<ul class="plain">' + a.suggestions.map((s, i) => '<li style="margin:6px 0">' + esc(s.text) + ' <button type="button" class="btn small ghost" data-cc-att="' + i + '">Open</button></li>').join('') + '</ul>' : '<p class="muted">Nothing needs attention right now.</p>')
          + '<p class="muted" style="font-size:12px;margin:6px 0 0">' + esc(a.note) + '</p>';
        alerts.querySelectorAll('[data-cc-att]').forEach(b => b.onclick = () => { const s = a.suggestions[Number(b.dataset.ccAtt)]; wq.dept = s.dept; wq.bucket = s.bucket; go('workqueue'); });
      } catch (err) { alerts.innerHTML = '<p class="muted">Attention list could not load: ' + esc(err.message) + '</p>'; }
    }
    const comms = $('#ccComms');
    if (comms) {
      try {
        const c = await api('/api/admin/communications-summary?days=' + encodeURIComponent(days));
        const tile = (label, n, go_, note, ic, col, bg) => '<button type="button" class="ccq" data-cc-go="' + go_ + '"><span class="cicon" style="background:' + bg + ';color:' + col + '">' + svg(ic) + '</span><span><small>' + esc(label) + '</small><b>' + n + '</b>' + (note ? '<span class="note">' + esc(note) + '</span>' : '') + '</span></button>';
        comms.innerHTML = '<div class="cardhead"><h2>Communications <small class="muted" style="font-weight:500">(Last ' + c.days + ' days)</small></h2><button type="button" class="linklike" data-cc-all="1">View all communications →</button></div>'
          + '<div class="commrow">'
          + tile('Calls', c.calls, 'calls', c.missed + ' missed', 'calls', '#1f6fd1', '#e6f0fd') + tile('Messages (SMS)', (c.texts_in || 0) + (c.texts_out || 0), 'clientmsgs', c.texts_in + ' in · ' + c.texts_out + ' out', 'chat', '#1f9d55', '#e6f6ec') + tile('Emails', (c.emails_sent || 0) + (c.emails_received || 0), 'emails', c.emails_sent + ' sent · ' + c.emails_received + ' in', 'emails', '#7c4dd6', '#f0eafc') + tile('Voicemails', c.voicemails, 'calls', '', 'voicemail', '#d64545', '#fdeaea') + '</div>';
        comms.querySelectorAll('[data-cc-go]').forEach(b => b.onclick = () => go(b.dataset.ccGo));
        comms.querySelectorAll('[data-cc-all]').forEach(b => b.onclick = () => go('calls'));
      } catch (err) { comms.innerHTML = '<p class="muted">Communications could not load: ' + esc(err.message) + '</p>'; }
    }
    const sched = $('#ccSched');
    if (sched) {
      try {
        const r = await api('/api/admin/work-queue/schedule');
        // Today's schedule: time chip then the item. Follow-ups stay listed (count, overdue count and the first two) without crowding the card.
        const fu = r.follow_ups || [], overdueFu = fu.filter(f => f.overdue).length;
        sched.innerHTML = '<div class="cardhead"><h2>Today’s Schedule</h2><button class="linklike" data-view-link="schedule">View calendar →</button></div>'
          + (r.appointments.length ? r.appointments.map(v => '<div class="srow"><span class="tpill">' + esc(clockTime(v.start_time)) + '</span><span style="flex:1;min-width:0">' + esc(v.title) + '</span><small class="muted">' + esc(v.status) + '</small></div>').join('') : '<p class="muted">No appointments today.</p>')
          + '<p style="margin:10px 0 2px;font-size:13px"><b>Follow-ups due</b> ' + fu.length + (overdueFu ? ' · <span class="badge red">' + overdueFu + ' overdue</span>' : '') + '</p>'
          + fu.slice(0, 2).map(f => '<div class="muted" style="margin:2px 0;font-size:13px">' + esc(f.who) + ' · ' + esc(f.what) + '</div>').join('');
      } catch (err) { sched.innerHTML = '<p class="muted">Schedule could not load: ' + esc(err.message) + '</p>'; }
    }
  }

  async function loadOverview() {
    if (state.me && state.me.sees_money === false) { // supervisors: live operations only (no revenue, proposals or collections)
      $$('#v-overview > *').forEach(el => { el.hidden = !(el.classList.contains('pagehead') || el.contains($('#ccLive')) || el.id === 'ccLive'); });
      $('#todayLine').innerHTML = esc(new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })) + ' · <span class="live">Live</span>';
      return loadLive();
    }
    const [d, cc] = await Promise.all([api('/api/admin/dashboard'), api('/api/admin/command-center?days=' + $('#ccDays').value)]);
    loadCcExtras();
    $('#todayLine').innerHTML = esc(new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })) + ` · <span class="live">Live</span> <small class="muted">updated ${esc(new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}</small>`;
    const k = cc.kpis, per = `last ${cc.days} days`;
    const att = Object.assign({ follow_ups_today: k.attention.follow_ups_today }, k.attention.parts);
    // The five alerts shown on the Command Center, in the mockup's order. The total is the sum of these rows.
    const ALERTS = [['Leads not contacted (2+ days)', att.leads_waiting_2_days, 'leads'], ['Overdue tasks', att.overdue_tasks, 'workqueue'], ['Follow-ups due today', att.follow_ups_today, 'calls'], ['Open issues / complaints', att.open_complaints, 'issues'], ['Invoices past due', att.overdue_invoices, 'invoices']];
    if ($('#ccAlerts')) {
      const alertTotal = ALERTS.reduce((s, a) => s + (Number(a[1]) || 0), 0);
      const AICON = { leads: 'user', workqueue: 'check', calls: 'cal', issues: 'alert', invoices: 'inv' };
      $('#ccAlerts').innerHTML = '<div class="cardhead"><h2>Alerts &amp; Attention</h2><span class="badge red" aria-label="' + alertTotal + ' items">' + alertTotal + '</span></div>' + ALERTS.map(([l, n, v]) => '<button type="button" class="arow" data-ccal="' + v + '"><span class="achip" style="background:var(--tint-red);color:var(--red)">' + svg(AICON[v]) + '</span><span class="alabel">' + esc(l) + '</span><span class="acount">' + n + '</span><svg class="achev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>').join('');
      // "Overdue tasks" must land on the overdue tasks, not the default Emails tab (which showed "Nothing here").
      $$('#ccAlerts [data-ccal]').forEach(b => b.onclick = () => { if (b.dataset.ccal === 'workqueue') { wq.dept = 'tasks'; wq.bucket = 'overdue'; } if (b.dataset.ccal === 'leads') { state.leadTab = 'uncontacted'; state.leadKind = 'all'; const lsf = document.querySelector('#leadStatusFilter'); if (lsf) lsf.value = ''; state.leadPage = 1; } go(b.dataset.ccal); });
    }
    api('/api/admin/command-center/trend?months=6').then(renderCcTrend).catch(() => { /* chart is optional */ });
    if ($('#ccNewBtn')) $('#ccNewBtn').onclick = () => openDrawer({ title: 'New', sub: 'Start something new', body: '<div class="qa" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">' + [['New lead', 'newLead'], ['Log call', 'logCall'], ['New estimate', 'openEstimator'], ['Add customer', 'addCustomer'], ['Create task', 'createTask'], ['Upload drawings', 'uploadDocs']].map(([l, k2]) => '<button type="button" class="btn ghost" data-newk="' + k2 + '">' + esc(l) + '</button>').join('') + '</div>', footer: '<button class="btn ghost" data-close>Close</button>' });
    $$('[data-newk]').forEach(b => b.onclick = () => { closeDrawer(); ({ newLead: () => newLead(), logCall: () => logCall(), openEstimator: () => openEstimator(), addCustomer: () => { go('customers'); setTimeout(() => $('#custAdd').click(), 300); }, createTask: () => { wq.dept = 'tasks'; go('workqueue'); }, uploadDocs: () => uploadDocs() })[b.dataset.newk](); });
    // Change line under each figure: arrow and colour, compared with the same period before (no arrow when there is no prior data).
    const kpiChg = c => c === null || c === undefined ? '<small class="flat">no prior data</small>' : `<small class="${c > 0 ? 'up' : c < 0 ? 'down' : 'flat'}">${c > 0 ? '↑ +' + c : c < 0 ? '↓ ' + c : '— 0'}%</small> <small class="flat">vs prior ${cc.days} days</small>`;
    const tiles = [
      { label: 'New Leads', sub: per, value: k.new_leads.value, change: k.new_leads.change, icon: 'leads', c: '#1f6fd1', to: 'leads', drill: 'new_leads' },
      { label: 'Proposals Sent', sub: per, value: k.proposals_sent.value, change: k.proposals_sent.change, icon: 'doc', c: '#7c4dd6', to: 'proposals' },
      { label: 'Won / Closed', sub: k.won.amount ? money(k.won.amount) : per, value: k.won.value, change: k.won.change, icon: 'check', c: '#1f9d55', to: 'proposals' },
      { label: 'Revenue (Collected)', sub: per, value: money(k.collected_period.value), change: k.collected_period.change, icon: 'dollar', c: '#178a4c', to: 'invoices', drill: 'collected' },
      { label: 'Active Projects', value: k.active_projects.value, sub: 'no prior data', icon: 'cal', c: '#d68a1f', to: 'projects' },
      { label: 'Needs attention', value: k.attention.value, sub: 'no prior data', icon: 'alert', c: '#d64545', to: 'workqueue', alert: k.attention.value > 0 },
    ];
    $('#ccKpis').innerHTML = tiles.map((t, i) => `<button class="kpi${t.alert ? ' alert' : ''}" data-i="${i}" style="background:linear-gradient(180deg,${t.c}1f,#fff 80%)"${t.title ? ` title="${esc(t.title)}"` : ''}><span class="ic" style="background:${t.c}">${svg(t.icon)}</span><span style="min-width:0"><span>${esc(t.label)}</span><b>${esc(t.value)}</b>${'change' in t ? kpiChg(t.change) : `<small class="flat">${esc(t.sub || (t.alert ? 'see details' : ''))}</small>`}</span></button>`).join('');
    $$('#ccKpis .kpi').forEach(b => b.onclick = () => { const t = tiles[b.dataset.i]; if (t.label === 'Needs attention') return openAttention(); if (t.drill === 'new_leads') return openLeadList('all', ''); if (t.drill) return openDrill(t.drill); go(t.to); });
    loadLive();
    if (!window.matchMedia || !matchMedia('(prefers-reduced-motion: reduce)').matches) $$('#ccKpis .kpi b').forEach(el => {
      const txt = el.textContent, m = txt.match(/^(\$?)([\d,]+)(\.\d+)?$/); if (!m) return;
      const target = Number((m[2] + (m[3] || '')).replace(/,/g, '')); if (!(target > 0)) return;
      const t0 = performance.now(), dur = 600;
      const step = t => { const p = Math.min(1, (t - t0) / dur), v = target * (1 - Math.pow(1 - p, 3)); el.textContent = m[1] ? money(v) : Math.round(v).toLocaleString(); if (p < 1) requestAnimationFrame(step); else el.textContent = txt; };
      requestAnimationFrame(step);
    });
    const colors = ['#1d4f91', '#2563eb', '#1497b5', '#1f9d55'];
    // Each stage shows its share of the stage before it, so you can see where deals stall
    // A percentage chip between stages shows how many move on from the stage before (like the mockup)
    // Funnel: bars in column 1, the conversion from the stage before in column 2, between the two bars.
    $('#ccPipe').innerHTML = cc.pipeline.map((p, i) => { const prev = i ? cc.pipeline[i - 1] : null; const conv = prev ? `<div class="conv" style="grid-row:${2 * i}"><b>${prev.n ? Math.min(999, Math.round(p.n / prev.n * 100)) + '%' : '—'}</b>${esc(prev.stage)} → ${esc(p.stage)}</div>` : ''; return conv + `<div class="st" style="--w:${100 - i * 10}%;--c:${colors[i]};grid-row:${2 * i + 1}"><span>${esc(p.stage)} (${p.n})</span><span>${p.valued ? money(p.v) : ''}</span></div>`; }).join('')
      + (cc.pipeline.every(p => !p.n) ? '<p class="empty" style="margin-top:6px">Your pipeline fills in as leads, estimates and proposals come in.</p>' : '');
    // Total value: the sum of the stages that carry money (the mockup's "Total Value" header)
    if ($('#ccPipeTotal')) $('#ccPipeTotal').textContent = money(cc.pipeline.reduce((s, p) => s + (p.valued ? Number(p.v) || 0 : 0), 0)) + ' Total Value';
    $('#ccAct').innerHTML = renderActivity(cc.activity) || '<p class="empty">No activity yet.</p>';
    const QA = [
      ['New Lead', 'user', () => newLead()], ['Log Call', 'calls', () => logCall()], ['Send Email', 'emails', () => go('emails')],
      ['Send SMS', 'calls', () => go('clientmsgs')], ['Create Estimate', 'doc', () => openEstimator()], ['New Proposal', 'doc', () => openEstimator()],
      ['Create Task', 'alert', () => { wq.dept = 'tasks'; go('workqueue'); }], ['Add Customer', 'customers', () => { go('customers'); setTimeout(() => $('#custAdd').click(), 300); }],
      ['Upload Drawings', 'layers', () => uploadDocs()]
    ];
    $('#ccQuick').innerHTML = QA.map(([l, ic], i) => `<button type="button" data-qa="${i}">${svg(ic)}${esc(l)}</button>`).join('');
    $$('#ccQuick [data-qa]').forEach(b => b.onclick = QA[b.dataset.qa][2]);
    const PORTALS = [['Multifamily', 'Apartments · units · common areas', '/quote.html?service=multifamily'], ['Construction final clean', 'New builds · punch list · windows', '/quote.html?service=construction_final'],
      ['Commercial janitorial', 'Offices · facilities · recurring', '/quote.html?service=janitorial'], ['Exterior services', 'Power washing · windows · parking', '/quote.html?service=power_washing'], ['Other services', 'Unit turns · valet trash', '/quote.html?service=unit_turnover']];
    $('#ccPortals').innerHTML = PORTALS.map(([t, s2, u]) => `<a href="${u}" target="_blank" rel="noopener"><b>${esc(t)}</b><small>${esc(s2)}</small></a>`).join('');
    api('/api/admin/calls').then(c => {
      const t = todayISO();
      $('#ccCalls').innerHTML = `<div class="kpis small" style="margin:6px 0 10px"><div class="kpi"><span><span>Today</span><b>${c.today.total}</b></span></div><div class="kpi"><span><span>Answered</span><b>${c.today.answered}</b></span></div><div class="kpi${c.today.missed ? ' alert' : ''}"><span><span>Missed</span><b>${c.today.missed}</b></span></div><div class="kpi${c.follow_ups_due ? ' alert' : ''}"><span><span>Follow-ups due</span><b>${c.follow_ups_due}</b></span></div></div>`
        + (c.calls.length ? '<ul class="mini">' + c.calls.slice(0, 4).map(x => `<li><b>${esc(x.company || x.customer_company || x.contact_name || x.phone || 'Caller')}</b> · ${esc(x.purpose)}${x.follow_up_date && !x.follow_up_done && x.follow_up_date <= t ? ' · <span class="badge amber">follow up</span>' : ''}<br><small class="muted">${esc(fmtWhen(x.created_at))} · ${esc((x.summary || '').slice(0, 70))}</small></li>`).join('') + '</ul>' : '<p class="empty">No calls logged yet. Use Log call in Quick actions.</p>');
    }).catch(() => { $('#ccCalls').innerHTML = '<p class="empty">Could not load calls.</p>'; });
    api('/api/admin/issues?status=all').then(r => {
      $('#ccNotes').innerHTML = r.issues.length ? '<ul class="mini">' + r.issues.slice(0, 5).map(i => `<li><b>${esc(i.customer_company || i.customer_name || 'No customer')}</b> ${badge(i.status)}${i.overdue ? ' <span class="badge red">Overdue</span>' : ''}<br><small class="muted">${esc(r.options.types[i.type])}: ${esc(i.title)} · ${esc(fmtWhen(i.created_at))}</small></li>`).join('') + '</ul>' : '<p class="empty">No notes, complaints or tasks yet.</p>';
    }).catch(() => { $('#ccNotes').innerHTML = '<p class="empty">Could not load notes.</p>'; });
    $('#ccMods').innerHTML = Object.values(cc.modules).map(m => `<div class="card mod"><div class="cardhead"><h2>${esc(m.label)}</h2>${m.connected ? '<span class="badge green">Ready</span>' : '<span class="badge amber">Setup needed</span>'}</div><p><b>${esc(m.status)}</b>${m.needs ? '<br>' + esc(m.needs) : ''}</p></div>`).join('');

    const list = (el, rows, render, empty) => {
      $(el).innerHTML = rows.length ? rows.map(render).join('') : `<li class="empty" style="cursor:default">${esc(empty)}</li>`;
    };
    // Recent leads: initials, company (or name), time since it came in, status pill. Shows five, opens the lead.
    list('#ovNew', d.newLeads.slice(0, 5), l => { const name = l.company || l.contact_name || 'Unnamed'; const sub = l.company ? (l.contact_name || '') : (KIND_LABEL[l.kind] || l.kind);
      return `<li data-lead="${l.id}"><span class="cl-av">${esc(initialsOf(name))}</span><span class="cl-who"><b>${esc(name)}</b><small>${esc(sub)}</small></span><span class="cl-side"><span class="badge blue">${esc(l.status || 'New')}</span><small>${esc(agoShort(l.created_at))}</small></span></li>`; }, 'No new leads. You’re caught up.');
    // Proposals waiting on the customer: name and company, amount, "Sent 20h ago" or "Viewed 12d ago".
    list('#ovAwait', d.awaitingResponse.slice(0, 4), e => `<li data-est="${e.id}"><span class="cl-who"><b>${esc(e.customer_name || 'Customer')}</b><small>${esc(e.company || e.project_name || '')}</small></span><span class="cl-side"><b>${money(e.proposal_total)}</b><small>${esc(e.status)} ${esc(agoShort(e.updated_at))}</small></span></li>`, d.draftProposals ? `Nothing sent is waiting. ${d.draftProposals} draft proposal(s) not sent yet.` : 'Nothing waiting on a customer.');
    // Projects: name with status pill, customer and site line, progress bar with percentage. Opens the project.
    list('#ovDue', d.activeProjects || [], p => { const pct = Math.min(100, Math.max(0, Number(p.progress || 0))); const line = [p.company || p.customer_name, p.site_address].filter(Boolean).join(' · ');
      return `<li data-rec="projects:${p.id}"><span class="cl-who"><span class="cl-prow"><b>${esc(p.name || 'Project')}</b><span class="cl-pills">${badge(p.status)}${p.due_date && p.due_date < todayISO() ? ' <span class="badge red">Past due</span>' : ''}</span></span><small>${esc(line)}</small><span class="cl-pbar"><span class="cl-bar"><i style="width:${pct}%"></i></span><span>${pct}%</span></span></span></li>`; }, 'No active projects.');
    const it = cc.kpis.invoice_tiles;
    if (it && $('#ovInvTiles')) $('#ovInvTiles').innerHTML = [['Overdue', money(it.overdue.v), it.overdue.n, '#fdecec', '#b42318'], ['Open', money(it.open.v), it.open.n, '#e8f0fb', '#1f6fd1'], ['Collected (30 days)', money(it.collected_30), null, '#e7f6ee', '#178a4c']].map(([l, v, n, bg, fg]) => `<div style="background:${bg};color:${fg}"><b>${esc(v)}</b><small>${esc(l)}${n == null ? '' : ' (' + n + ')'}</small></div>`).join('');
    $('#ovRenewCard').hidden = !d.renewals.length;
    list('#ovRenew', d.renewals, c => `<li data-rec="contracts:${c.id}"><span><b>${esc(c.title || 'Contract')}</b><small>${esc(c.company || c.customer_name || '')}</small></span><span class="r"><small>Ends ${fmtDate(c.end_date)}</small></span></li>`, '');
    bindOpeners($('#v-overview'));
  }

  function bindOpeners(root) {
    $$('[data-lead]', root).forEach(el => el.onclick = () => openLead(Number(el.dataset.lead)));
    $$('[data-est]', root).forEach(el => el.onclick = () => openEstimate(Number(el.dataset.est)));
    $$('[data-rec]', root).forEach(el => el.onclick = () => { const [t, id] = el.dataset.rec.split(':'); openRecord(t, Number(id)); });
  }

  function renderActivity(rows) {
    return (rows || []).map(x => {
      const who = x.actor === 'website' ? 'Website' : x.actor === 'customer' ? 'Customer' : x.actor;
      const what = `${esc(x.action)} ${esc(x.entity)}${x.entity_id ? ' #' + esc(x.entity_id) : ''}${x.details ? ' — ' + esc(x.details) : ''}`;
      return `<p><time datetime="${esc(x.created_at)}">${esc(fmtWhen(x.created_at))}</time><span><b>${esc(who)}</b> ${what}</span></p>`;
    }).join('');
  }

  // ---------- Leads ----------
  const leadStatusSel = $('#leadStatusFilter');
  leadStatusSel.innerHTML = '<option value="open">Open (new and due follow-ups)</option><option value="review">Needs review (not yet real or fake)</option><option value="stage:worked">Being worked</option><option value="stage:waiting">Waiting on customer</option><option value="stage:followup">Follow-ups (all dates)</option><option value="">Everything (incl. archived)</option><option value="converted">Converted to customers</option>' + options(STATUS.leads);
  $$('#leadKinds button').forEach(b => b.onclick = () => { state.leadKind = b.dataset.kind; renderLeads(); });
  $('#leadSearch').addEventListener('input', () => renderLeads());
  leadStatusSel.addEventListener('change', () => renderLeads());

  // Monthly subscriptions: a monthly price per customer. Billing creates ONE draft invoice per subscription per month.
  async function loadSubscriptions() {
    const box = $('#subsCard'); if (!box) return;
    let r; try { r = await api('/api/admin/subscriptions'); } catch { box.hidden = true; const kb = $('#subsKpis'); if (kb) kb.hidden = true; return; }
    box.hidden = false;
    const subs = r.subscriptions || [];
    const active = subs.filter(x => x.status === 'Active');
    const mo = new Date().toISOString().slice(0, 7);
    // KPI row: only numbers already loaded above (no new data)
    const kpiBox = $('#subsKpis');
    if (kpiBox) {
      kpiBox.hidden = false;
      kpiBox.innerHTML = [kt('check', 'green', 'Active subscriptions', active.length, `${subs.length} in total`), kt('money', 'blue', 'Monthly value', money(active.reduce((t, x) => t + Number(x.monthly_amount || 0), 0)), 'active only'),
        kt('issues', 'amber', 'Paused', subs.filter(x => x.status === 'Paused').length, ''), kt('invoices', 'navy', 'All subscriptions', subs.length, '')].join('');
    }
    box.innerHTML =`<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px"><div><h2 style="margin:0">Monthly subscriptions</h2><small class="muted">${active.length} active · ${money(active.reduce((t, x) => t + Number(x.monthly_amount || 0), 0))} a month. Billing creates one draft invoice per subscription per month. Drafts are reviewed and sent from the list below.</small></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><input type="month" id="subsPeriod" value="${mo}" aria-label="Billing month"><button class="btn ghost" id="subsRun" type="button">Create draft invoices</button><button class="btn" id="subsNew" type="button">New subscription</button></div></div>
      <table class="t" style="margin-top:10px"><thead><tr><th>Customer</th><th>Plan</th><th>Visits a month</th><th>Per month</th><th>Start</th><th>Status</th><th></th></tr></thead><tbody>${subs.map(x => `<tr><td>${custBtn(x, x.customer_name || x.company || '—')}<small>${esc(x.company || '')}</small></td><td>${esc(x.plan_type || x.service || '—')}</td><td>${x.visits_per_month ? esc(x.visits_per_month) : esc(x.frequency)}</td><td>${money(x.monthly_amount)}</td><td>${esc(x.start_date)}</td><td>${badge(x.status)}</td><td>${x.status === 'Active' ? `<button class="btn small ghost" data-subs="${x.id}" data-to="Paused" type="button">Pause</button> <button class="btn small ghost" data-subs="${x.id}" data-to="Cancelled" type="button">Cancel</button>` : x.status === 'Paused' ? `<button class="btn small ghost" data-subs="${x.id}" data-to="Active" type="button">Resume</button>` : ''}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="7">No subscriptions yet.</td></tr>'}</tbody></table>`;
    box.querySelectorAll('[data-subs]').forEach(b => b.onclick = async () => {
      const to = b.dataset.to; if (!confirm(`${to} this subscription?`)) return;
      try { await api('/api/admin/subscriptions/' + b.dataset.subs, { method: 'PATCH', json: { status: to } }); toast('Updated'); loadSubscriptions(); } catch (e) { toast(e.message, true); }
    });
    $('#subsRun').onclick = async () => {
      const period = $('#subsPeriod').value; if (!period) return toast('Choose the month.', true);
      if (!confirm(`Create draft invoices for ${period} for the ${active.length} active subscription(s)? Drafts are not sent to customers.`)) return;
      try { const x = await api('/api/admin/subscriptions/bill-run', { method: 'POST', json: { period } }); toast(`${x.created.length} draft invoice(s) created, ${x.skipped.length} already billed`); loadRegister('invoices'); loadSubscriptions(); }
      catch (e) { toast(e.message, true); }
    };
    $('#subsNew').onclick = () => openForm({ title: 'New subscription', defs: [
        { name: 'customer_name', label: 'Customer name' }, { name: 'company', label: 'Company' }, { name: 'email', label: 'Billing email' },
        { name: 'plan_type', label: 'Plan', type: 'select', options: ['Home', 'Apartment', 'Office'] },
        { name: 'service', label: 'Service (for example 2 bed / 2 bath, weekly)' },
        { name: 'visits_per_month', label: 'Visits a month (for example 4)' },
        { name: 'frequency', label: 'Frequency', type: 'select', options: ['Monthly', 'Biweekly', 'Weekly'] },
        { name: 'included', label: 'What is included (one item per line)', type: 'textarea' },
        { name: 'extra_visit_price', label: 'Price per extra visit (blank = not billed)' },
        { name: 'monthly_amount', label: 'Price per month' }, { name: 'start_date', label: 'Start date', type: 'date' },
        { name: 'end_date', label: 'End date (optional)', type: 'date' }, { name: 'notes', label: 'Notes', type: 'textarea' }],
      values: { frequency: 'Monthly' },
      submit: b => api('/api/admin/subscriptions', { method: 'POST', json: b }),
      after: () => { toast('Subscription saved'); loadSubscriptions(); } });
  }
  // Messages customers sent from the client portal. Staff reply here; the reply goes to the customer's portal and email.
  // ---- Client Messages: inbox, conversation, customer panel (layout follows the approved design) ----
  const cm = { box: 'All', key: null, data: null, channel: 'sms', panelTab: 'overview', profile: null, status: { open: true, waiting: true, closed: false }, types: { sms: true, portal: true }, days: '30', search: '' };
  const CM_BOXES = ['All', 'Customer', 'Lead', 'My conversations', 'Unread', 'Follow-up due', 'Needs reply', 'Waiting on customer', 'Closed'];
  const CM_INBOX = [['All', 'All Messages'], ['Customer', 'Customer Messages'], ['Lead', 'Lead Messages'], ['My conversations', 'My Conversations'], ['Unread', 'Unread'], ['Follow-up due', 'Follow-up Due']];
  const cmInit = s => (s || '').split(' ').map(w => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
  async function loadClientMsgs() {
    const boxes = cm.box === 'Closed' || cm.status.closed && !cm.status.open && !cm.status.waiting ? 'Closed' : cm.box;
    let r; try { r = await api('/api/admin/conversations?box=' + encodeURIComponent(boxes)); } catch (e) { $('#cmList').innerHTML = '<p class="emptyrow">' + esc(e.message) + '</p>'; return; }
    if (cm.status.closed && boxes !== 'Closed') { try { const c = await api('/api/admin/conversations?box=Closed'); r.conversations = r.conversations.concat(c.conversations); } catch { /* optional */ } }
    cm.data = r;
    renderCmKpis(); renderCmSide(); renderCmList();
    if (cm.key) renderCmThread(cm.key);
  }
  function renderCmKpis() {
    const c = cm.data.counts;
    const tile = (label, n, icon, tone, go) => '<button type="button" class="kpi" data-cmk="' + esc(go) + '" style="text-align:left"><span class="ic" style="background:' + tone + '">' + ic(icon) + '</span><div><span>' + esc(label) + '</span><b>' + n + '</b></div></button>';
    $('#cmKpis').innerHTML = tile('Unread', c['Unread'] || 0, 'emails', '#1f6fd1', 'Unread') + tile('Needs Reply', c['Needs reply'] || 0, 'calls', '#d64545', 'Needs reply')
      + tile('Customer Messages', c['Customer'] || 0, 'customers', '#1f9d55', 'Customer') + tile('Lead Messages', c['Lead'] || 0, 'activity', '#7b3fe4', 'Lead')
      + tile('Follow-ups', c['Follow-up due'] || 0, 'cal', '#e0a100', 'Follow-up due');
    $$('#cmKpis [data-cmk]').forEach(b => b.onclick = () => { cm.box = b.dataset.cmk; loadClientMsgs(); });
  }
  function renderCmSide() {
    const c = cm.data.counts;
    $('#cmBoxes').innerHTML = '<h3 class="secth" style="margin:4px 6px 8px">Inboxes</h3>' + CM_INBOX.map(([k, l]) => '<button type="button" class="ccq' + (cm.box === k ? ' on' : '') + '" data-cmb="' + esc(k) + '"><span>' + esc(l) + '</span><b>' + (c[k] || 0) + '</b></button>').join('')
      + '<button type="button" class="ccq' + (cm.box === 'Closed' ? ' on' : '') + '" data-cmb="Closed"><span>Closed</span><b>' + (c['Closed'] || 0) + '</b></button>';
    $$('#cmBoxes [data-cmb]').forEach(b => b.onclick = () => { cm.box = b.dataset.cmb; loadClientMsgs(); });
    const openN = cm.data.conversations.filter(x => x.status === 'Open').length, waitN = cm.data.conversations.filter(x => x.status === 'Waiting on customer').length;
    $('#cmFilters').innerHTML = '<h3 class="secth" style="margin:14px 6px 6px">Status</h3>'
      + [['open', 'Open', openN], ['waiting', 'Waiting on customer', waitN], ['closed', 'Closed', c['Closed'] || 0]].map(([k, l, n]) => '<label class="chk" style="display:flex;justify-content:space-between;margin:4px 6px"><span><input type="checkbox" data-cms="' + k + '"' + (cm.status[k] ? ' checked' : '') + '> ' + esc(l) + '</span><b>' + n + '</b></label>').join('')
      + '<h3 class="secth" style="margin:14px 6px 6px">Type</h3>'
      + [['sms', 'SMS / Text'], ['portal', 'Portal Message']].map(([k, l]) => '<label class="chk" style="margin:4px 6px"><input type="checkbox" data-cmt="' + k + '"' + (cm.types[k] ? ' checked' : '') + '> ' + esc(l) + '</label>').join('')
      + '<p class="muted" style="font-size:12px;margin:2px 6px">Type follows each conversation’s latest message.</p>'
      + '<h3 class="secth" style="margin:14px 6px 6px">Date range</h3><select id="cmDays" aria-label="Date range" style="margin:0 6px;width:calc(100% - 12px)">'
      + [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['0', 'All time']].map(([v, l]) => '<option value="' + v + '"' + (cm.days === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>';
    $$('#cmFilters [data-cms]').forEach(i => i.onchange = () => { cm.status[i.dataset.cms] = i.checked; loadClientMsgs(); });
    $$('#cmFilters [data-cmt]').forEach(i => i.onchange = () => { cm.types[i.dataset.cmt] = i.checked; renderCmList(); });
    $('#cmDays').onchange = () => { cm.days = $('#cmDays').value; renderCmList(); };
  }
  function cmVisible() {
    const d = cm.data; if (!d) return [];
    const q = (cm.search || '').toLowerCase();
    const minAt = cm.days === '0' ? '' : new Date(Date.now() - Number(cm.days) * 864e5).toISOString();
    const seen = new Set();
    return d.conversations.filter(c => {
      if (seen.has(c.key)) return false; seen.add(c.key);
      if (c.status === 'Closed' && !cm.status.closed) return false;
      if (c.status === 'Open' && !cm.status.open) return false;
      if (c.status === 'Waiting on customer' && !cm.status.waiting) return false;
      if (!((c.last_channel === 'sms' && cm.types.sms) || (c.last_channel !== 'sms' && cm.types.portal))) return false;
      if (minAt && c.last_at < minAt) return false;
      if (q && ![c.name, c.company, c.property, c.last_text].join(' ').toLowerCase().includes(q)) return false;
      return true;
    });
  }
  function renderCmList() {
    const rows = cmVisible();
    $('#cmCount').textContent = rows.length + ' conversation' + (rows.length === 1 ? '' : 's');
    $('#cmList').innerHTML = rows.length ? rows.map(c => '<button type="button" class="cmrow' + (cm.key === c.key ? ' on' : '') + '" data-ckey="' + esc(c.key) + '" style="display:flex;gap:10px;width:100%;text-align:left;border:0;border-bottom:1px solid #eef2f7;background:' + (cm.key === c.key ? '#eef4fb' : 'none') + ';padding:10px 8px;cursor:pointer;color:inherit">'
      + '<span style="flex:0 0 36px;height:36px;border-radius:50%;background:#e8f1fd;display:flex;align-items:center;justify-content:center;font-weight:700;color:#1f6fd1">' + esc(cmInit(c.name)) + '</span>'
      + '<span style="min-width:0;flex:1"><span style="display:flex;justify-content:space-between;gap:6px"><b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (c.unread ? '<span style="color:#1f6fd1">●</span> ' : '') + esc(c.name) + '</b><small class="muted" style="white-space:nowrap">' + esc(fmtWhen(c.last_at)) + '</small></span>'
      + '<small class="muted" style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(c.last_text) + '</small>'
      + '<span style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px"><span class="pill" style="font-size:11px">' + esc(c.type) + '</span>' + (c.needs_reply ? '<span class="badge amber">Needs reply</span>' : '') + (c.follow_up_due ? '<span class="badge red">Follow-up</span>' : '') + '<span class="badge ' + (c.status === 'Closed' ? '' : 'blue') + '">' + esc(c.status) + '</span></span></span></button>').join('')
      : '<p class="emptyrow">No conversations match these filters.</p>';
    $$('#cmList [data-ckey]').forEach(r => r.onclick = () => { cm.key = r.dataset.ckey; renderCmList(); renderCmThread(cm.key); });
  }
  async function renderCmThread(key) {
    const box = $('#cmThread'); if (!box) return;
    box.innerHTML = '<p class="muted">Loading the conversation…</p>';
    let d; try { d = await api('/api/admin/conversations/' + encodeURIComponent(key)); } catch (err) { box.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; return; }
    if (cm.key !== key) return;
    const c = d.conversation, items = d.items;
    const first = String(c.name || '').split(' ')[0] || 'there';
    const latestPortal = [...items].reverse().find(x => x.channel === 'portal');
    const phone = c.contact && /\d{7,}/.test(c.contact) ? c.contact : '';
    const custId = key.startsWith('cust:') ? Number(key.slice(5)) : null, leadId = key.startsWith('lead:') ? Number(key.slice(5)) : null;
    if (cm.channel === 'portal' && !latestPortal) cm.channel = 'sms';
    if (cm.channel === 'sms' && !phone && latestPortal) cm.channel = 'portal';
    const lastIn = [...items].reverse().find(x => x.dir === 'in');
    const unansweredQs = items.filter(x => x.dir === 'in' && /\?/.test(x.body || '') && !items.some(y => y.dir === 'out' && y.at > x.at)).map(x => String(x.body).split(/(?<=\?)/).filter(s => /\?/.test(s)).join(' ').trim());
    const tpl = d.templates.map(t => '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>').join('');
    const statusOpts = d.states.map(s => '<option value="' + esc(s) + '"' + (c.status === s ? ' selected' : '') + '>' + esc(s) + '</option>').join('');
    box.innerHTML = ''
      + '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start"><div style="min-width:0"><h3 style="margin:0;overflow-wrap:anywhere">' + esc(c.name) + ' <span class="badge ' + (c.type === 'Customer' ? 'green' : 'blue') + '">' + esc(c.type === 'Customer' ? 'Existing Customer' : 'New Lead') + '</span></h3>'
      + '<p class="muted" style="margin:4px 0">' + (phone ? '📞 ' + esc(phone) + ' · ' : '') + esc(c.property || c.company || '') + '</p></div>'
      + '<div>' + (custId ? custBtn({ customer_id: custId, company: c.company, customer_name: c.name, email: '' }, 'Open customer', 'btn small ghost') : leadId ? '<button type="button" class="btn small ghost" id="cmOpenLead">Open lead</button>' : '') + '</div></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;align-items:center">'
      + '<label class="muted" for="cmStatus">Status</label><select id="cmStatus" aria-label="Conversation status">' + statusOpts + '</select>'
      + '<label class="muted" for="cmOwner">Owner</label><input id="cmOwner" value="' + esc(c.owner || '') + '" placeholder="Who handles this" style="max-width:180px">'
      + '<label class="muted" for="cmFu">Follow-up</label><input type="date" id="cmFu" value="' + esc(c.follow_up_date || '') + '">'
      + '<button type="button" class="btn small ghost" id="cmSaveState">Save</button><button type="button" class="btn small ghost" id="cmRead">Mark read</button></div>'
      + '<div id="cmMsgs" style="max-height:360px;overflow:auto;border:1px solid #eef2f7;border-radius:10px;padding:10px;background:#fafcff">'
      + (items.length ? items.map(x => '<div style="margin:8px 0;' + (x.dir === 'out' ? 'text-align:right' : '') + '"><span class="muted" style="font-size:12px">' + esc(x.channel === 'sms' ? 'Text' : 'Portal') + ' · ' + esc(x.dir === 'in' ? (c.type === 'Customer' ? 'Customer' : 'Lead') : (x.by || 'Bright Clean')) + ' · ' + esc(fmtWhen(x.at)) + '</span>' + (x.subject ? '<br><b>' + esc(x.subject) + '</b>' : '') + '<div class="pre" style="white-space:pre-wrap;display:inline-block;max-width:85%;text-align:left;background:' + (x.dir === 'out' ? '#1f6fd1;color:#fff' : '#fff') + ';border:1px solid #e3e8ef;border-radius:12px;padding:8px 10px">' + esc(x.body) + '</div>' + (x.error ? '<br><span class="err">' + esc(x.error) + '</span>' : '') + '</div>').join('') : '<p class="muted">No messages yet.</p>')
      + '</div>'
      + '<div style="display:flex;gap:8px;margin:12px 0 6px" role="tablist" aria-label="Channel">'
      + '<button type="button" class="btn small' + (cm.channel === 'sms' ? '' : ' ghost') + '" id="cmTabSms"' + (phone ? '' : ' disabled title="No phone number on file"') + '>SMS / Text</button>'
      + '<button type="button" class="btn small' + (cm.channel === 'portal' ? '' : ' ghost') + '" id="cmTabPortal"' + (latestPortal ? '' : ' disabled title="No portal message in this conversation"') + '>Portal Message</button></div>'
      + '<label class="chk" style="margin:4px 0"><input type="checkbox" id="cmInternal"> Internal note (customer cannot see)</label>'
      + '<textarea id="cmBody" rows="3" aria-label="Message" placeholder="Type a message to ' + esc(c.name) + '…" style="width:100%"></textarea>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px"><select id="cmTpl" aria-label="Approved template"><option value="">Approved template…</option>' + tpl + '</select>'
      + '<label class="btn small ghost" style="cursor:pointer" title="Attach to customer documents">Attach<input type="file" id="cmFile" hidden></label>'
      + '<span style="flex:1"></span><button type="button" class="btn" id="cmSend">' + (cm.channel === 'portal' ? 'Send portal reply' : 'Send SMS') + '</button></div>'
      + '<div class="formsection">Assistant</div>'
      + '<p class="muted" style="margin:0 0 6px">Built from this conversation. Nothing is sent or saved until you press a button.</p>'
      + (unansweredQs.length ? '<p><b>Unanswered questions</b></p><ul>' + unansweredQs.map(q => '<li>' + esc(q) + '</li>').join('') + '</ul>' : '<p>No unanswered questions from the customer.</p>')
      + '<p>' + (lastIn ? 'Last message from the customer: “' + esc(String(lastIn.body).slice(0, 160)) + '”' : 'No messages from the customer yet.') + '</p>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn small ghost" id="aiAsk">Ask AI for a summary</button><button type="button" class="btn small ghost" id="aiDraft">Suggested reply</button><button type="button" class="btn small ghost" id="aiSaveSum">Save summary to history</button><button type="button" class="btn small ghost" id="aiFlag">Flag for a person</button><button type="button" class="btn small ghost" id="aiFollow">Follow-up tomorrow</button></div>'
      + '<div id="aiOut"></div>';
    if ($('#cmOpenLead')) $('#cmOpenLead').onclick = () => openLead(leadId);
    const first2 = first;
    const saveState = async extra => { try { await api('/api/admin/conversations/' + encodeURIComponent(key) + '/state', { method: 'POST', json: Object.assign({ status: $('#cmStatus').value, owner: $('#cmOwner').value.trim(), follow_up_date: $('#cmFu').value || '' }, extra || {}) }); await loadClientMsgs(); return true; } catch (err) { toast(err.message, true); return false; } };
    $('#cmSaveState').onclick = async () => { if (await saveState()) toast('Saved'); };
    $('#cmRead').onclick = async () => { await saveState({ mark_read: true }); toast('Marked read'); };
    $('#cmTabSms').onclick = () => { cm.channel = 'sms'; renderCmThread(key); };
    $('#cmTabPortal').onclick = () => { cm.channel = 'portal'; renderCmThread(key); };
    $('#cmTpl').onchange = () => { const t = d.templates.find(x => x.id === $('#cmTpl').value); if (t) $('#cmBody').value = t.body.replace('{first}', first2); };
    $('#aiDraft').onclick = () => { const t = d.templates.find(x => x.id === 'received') || d.templates[0]; $('#cmBody').value = t.body.replace('{first}', first2); toast('Draft placed in the message box. Edit it, then press Send.'); };
    $('#aiFlag').onclick = async () => { $('#cmOwner').value = d.me; if (await saveState({ status: 'Open', owner: d.me })) toast('Flagged for you to handle'); };
    $('#aiFollow').onclick = async () => { const dt = localISO(new Date(Date.now() + 864e5)); if (await saveState({ follow_up_date: dt })) toast('Follow-up set for ' + fmtDate(dt)); };
    $('#aiSaveSum').onclick = async () => {
      const summary = 'Summary (' + items.length + ' messages): ' + (unansweredQs.length ? 'unanswered questions: ' + unansweredQs.join(' | ') : 'no unanswered questions') + (lastIn ? '. Last from customer: ' + String(lastIn.body).slice(0, 160) : '');
      if (!confirm('Save this summary to the history of this ' + c.type.toLowerCase() + '?')) return;
      try { await api('/api/admin/conversations/' + encodeURIComponent(key) + '/note', { method: 'POST', json: { body: summary } }); toast('Summary saved to history'); renderCmThread(key); }
      catch (err) { toast(err.message, true); }
    };
    $('#aiAsk').onclick = async () => {
      const out = $('#aiOut'); out.innerHTML = '<p class="muted">Reading the conversation…</p>';
      try {
        const r = await api('/api/admin/conversations/' + encodeURIComponent(key) + '/assist', { method: 'POST', json: {} });
        out.innerHTML = '<div class="card" style="background:#f7f9fc;margin:8px 0"><p class="muted" style="margin:0 0 6px;font-size:12px">' + (r.source === 'ai' ? 'AI' : 'Rules') + ' · ' + esc(r.note) + '</p>'
          + '<p><b>Summary.</b> ' + esc(r.summary) + '</p>' + (r.requests.length ? '<p><b>Requests:</b> ' + esc(r.requests.join(', ')) + '</p>' : '')
          + (r.unanswered_questions.length ? '<p><b>Unanswered questions</b></p><ul>' + r.unanswered_questions.map(q => '<li>' + esc(q) + '</li>').join('') + '</ul>' : '')
          + '<p><b>Next step.</b> ' + esc(r.next_action) + '</p>'
          + (r.needs_human ? '<p class="err" style="display:block"><b>Needs a person:</b> ' + esc(r.human_reason || 'Read this conversation before replying.') + '</p>' : '')
          + (r.suggested_reply ? '<p><button type="button" class="btn small ghost" id="aiUse">Use suggested reply (not sent)</button></p>' : '') + '</div>';
        if ($('#aiUse')) $('#aiUse').onclick = () => { $('#cmBody').value = r.suggested_reply; toast('Placed in the message box. Edit it, then press Send.'); };
      } catch (err) { out.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; }
    };
    $('#cmFile').onchange = async ev => {
      const f = ev.target.files && ev.target.files[0]; if (!f || !custId) return toast(custId ? 'Pick a file.' : 'Link this conversation to a customer first.', true);
      const fd = new FormData(); fd.append('files', f); fd.append('kind', 'Other'); fd.append('customer_id', String(custId)); fd.append('title', f.name.replace(/\.[^.]+$/, ''));
      try { const r = await fetch('/api/admin/documents', { method: 'POST', headers: { 'X-BC-CSRF': '1' }, body: fd }); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Upload failed'); toast('File saved to the customer documents'); }
      catch (err) { toast(err.message, true); }
    };
    $('#cmSend').onclick = async () => {
      const body = $('#cmBody').value.trim(); if (body.length < 2) return toast('Write the message first.', true);
      const internal = $('#cmInternal').checked;
      try {
        if (internal) {
          if (!confirm('Save this internal note? The customer will not see it.')) return;
          await api('/api/admin/conversations/' + encodeURIComponent(key) + '/note', { method: 'POST', json: { body } });
        } else if (cm.channel === 'sms') {
          if (!confirm('Send this text to ' + c.name + ' now?')) return;
          await api('/api/admin/messages/sms', { method: 'POST', json: { customer_id: custId || undefined, lead_id: leadId || undefined, to: phone, body } });
        } else {
          if (!latestPortal) return toast('No portal message to reply to.', true);
          if (!confirm('Send this reply to the customer portal now?')) return;
          await api('/api/admin/portal-messages/' + latestPortal.msgId + '/reply', { method: 'POST', json: { body } });
        }
        toast(internal ? 'Note saved' : 'Sent');
        await saveState({ status: 'Waiting on customer' });
      } catch (err) { toast(err.message, true); }
    };
    renderCmPanel(c, items, custId, leadId, d);
  }
  // Right-hand customer panel: profile, tabs (Overview, History, Notes, Tasks) and recent activity.
  async function renderCmPanel(c, items, custId, leadId, d) {
    const p = $('#cmPanel'); if (!p) return;
    const tabs = [['overview', 'Overview'], ['history', 'History'], ['notes', 'Notes'], ['tasks', 'Tasks']];
    let prof = null;
    if (custId) { try { prof = await api('/api/admin/customers/' + custId + '/profile'); } catch { prof = null; } }
    if (cm.key !== c.key) return;
    const cu = prof && prof.customer, ld = leadId ? null : null;
    const money = v => '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const openProjects = prof ? (prof.projects || []).filter(x => !['Completed', 'Closed', 'Customer accepted', 'Archived'].includes(x.status)).length : 0;
    const openInv = prof ? (prof.invoices || []).filter(x => !['Paid', 'Void'].includes(x.status)).length : 0;
    const lastProject = prof && (prof.projects || []).find(x => x.status !== 'Archived');
    const overview = cu
      ? '<dl class="facts"><dt>Account owner</dt><dd>' + esc(cu.account_owner || '—') + '</dd><dt>Customer since</dt><dd>' + esc(fmtDate(cu.created_at)) + '</dd><dt>Active projects</dt><dd>' + openProjects + '</dd><dt>Open invoices</dt><dd>' + openInv + ' · ' + money((prof.financials && prof.financials.outstanding && prof.financials.outstanding.value) || 0) + ' owed</dd><dt>Last service</dt><dd>' + esc(lastProject ? lastProject.name || fmtDate(lastProject.start_date) : 'None yet') + '</dd></dl>'
      : '<dl class="facts"><dt>Type</dt><dd>Lead (not a customer yet)</dd><dt>Contact</dt><dd>' + esc(c.contact || '—') + '</dd></dl><p class="muted">Convert the lead to a customer to see projects and invoices.</p>';
    const history = prof ? (prof.communications || []).slice(0, 12).map(h => '<li style="margin:6px 0"><b>' + esc(h.title || h.kind || 'Activity') + '</b><div class="muted">' + esc(fmtWhen(h.at || h.created_at)) + '</div></li>').join('') : '';
    const notes = prof ? (prof.notes || []).slice(0, 10).map(n => '<li style="margin:6px 0">' + esc(n.body) + '<div class="muted">' + esc(fmtWhen(n.created_at)) + ' · ' + esc(n.author || '') + '</div></li>').join('') : '';
    const tasks = prof ? (prof.issues || []).filter(x => !['Resolved', 'Verified', 'Closed'].includes(x.status)).slice(0, 10).map(x => '<li style="margin:6px 0">' + esc(x.title) + ' <small class="muted">' + esc(x.status) + (x.due_date ? ' · due ' + esc(fmtDate(x.due_date)) : '') + '</small></li>').join('') : '';
    const body = cm.panelTab === 'overview' ? overview : cm.panelTab === 'history' ? '<ul class="plain">' + (history || '<li class="muted">Nothing recorded yet.</li>') + '</ul>'
      : cm.panelTab === 'notes' ? '<ul class="plain">' + (notes || '<li class="muted">No notes yet.</li>') + '</ul>' : '<ul class="plain">' + (tasks || '<li class="muted">No open tasks.</li>') + '</ul>';
    p.innerHTML = '<div style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><span style="width:44px;height:44px;border-radius:10px;background:#e8f1fd;display:flex;align-items:center;justify-content:center;font-weight:700;color:#1f6fd1">' + esc(cmInit(c.name)) + '</span><div style="min-width:0"><b style="overflow-wrap:anywhere">' + esc(c.name) + '</b><div><span class="badge ' + (c.type === 'Customer' ? 'green' : 'blue') + '">' + esc(c.type === 'Customer' ? 'Existing Customer' : 'New Lead') + '</span></div></div></div>'
      + '<p style="margin:4px 0">' + (c.contact && /\d{7,}/.test(c.contact) ? '📞 ' + esc(c.contact) : '') + '</p>'
      + (cu && cu.email ? '<p style="margin:4px 0">✉ ' + esc(cu.email) + '</p>' : '')
      + (c.property ? '<p style="margin:4px 0">📍 ' + esc(c.property) + '</p>' : '')
      + '<div style="display:flex;gap:4px;flex-wrap:wrap;margin:10px 0" role="tablist">' + tabs.map(([k, l]) => '<button type="button" class="btn small' + (cm.panelTab === k ? '' : ' ghost') + '" data-cmp="' + k + '">' + l + '</button>').join('') + '</div>'
      + body
      + '<div class="formsection">Recent activity</div><ul class="plain">' + (items.slice(-4).reverse().map(x => '<li style="margin:4px 0"><span class="muted">' + esc(fmtWhen(x.at)) + '</span> · ' + esc(x.channel === 'sms' ? 'Text' : 'Portal') + ' · ' + esc(x.dir === 'in' ? 'from customer' : 'from us') + '</li>').join('') || '<li class="muted">No activity yet.</li>') + '</ul>';
    $$('#cmPanel [data-cmp]').forEach(b => b.onclick = () => { cm.panelTab = b.dataset.cmp; renderCmPanel(c, items, custId, leadId, d); });
  }
  // Header buttons: approved templates, automation status, and a new message to a customer.
  $('#cmTemplates').onclick = () => {
    const list = (cm.data && cm.data.templates) || [];
    openDrawer({ title: 'Approved templates', sub: 'Pick one in a conversation, edit it, then send.', body: list.map(t => '<div class="card" style="margin:8px 0"><b>' + esc(t.name) + '</b><div class="pre" style="white-space:pre-wrap;margin-top:6px">' + esc(t.body) + '</div></div>').join('') || '<p class="muted">No templates yet.</p>', footer: '<button class="btn ghost" data-close>Close</button>' });
  };
  $('#cmAutomations').onclick = () => {
    openDrawer({ title: 'Automations', sub: 'What the system does on its own', body: '<ul><li>Two business days after a proposal is sent, a follow-up is scheduled. It goes out automatically unless you cancel it.</li><li>An inbound text or portal message that a customer sends reopens a closed conversation.</li><li>Nothing is sent to a customer without a person pressing Send, except the scheduled follow-ups above.</li></ul><p class="muted">Change automation settings in Settings → Automation.</p>', footer: '<button class="btn ghost" data-close>Close</button><button class="btn" id="cmAutoSettings">Open Settings</button>' });
    $('#cmAutoSettings').onclick = () => { closeDrawer(); location.hash = '#settings'; };
  };
  $('#cmNew').onclick = async () => {
    let custs = []; try { custs = (await api('/api/admin/customers')).customers || []; } catch { /* list optional */ }
    openDrawer({ title: 'New message', sub: 'Text an existing customer. A new customer is added under Customers first.', body: '<div class="f wide"><label for="nmTo">To</label><select id="nmTo"><option value="">Choose a customer…</option>' + custs.filter(c => c.phone).map(c => '<option value="' + c.id + '">' + esc((c.company || c.name || 'Customer') + ' · ' + c.phone) + '</option>').join('') + '</select></div><div class="f wide"><label for="nmBody">Message</label><textarea id="nmBody" rows="4" placeholder="Short, clear message"></textarea></div>', footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="nmSend">Send SMS</button>' });
    $('#nmSend').onclick = async () => {
      const id = $('#nmTo').value, body = $('#nmBody').value.trim();
      if (!id) return toast('Choose a customer.', true); if (body.length < 2) return toast('Write the message first.', true);
      if (!confirm('Send this text now?')) return;
      try { await api('/api/admin/messages/sms', { method: 'POST', json: { customer_id: Number(id), body } }); closeDrawer(); toast('Text sent'); cm.key = 'cust:' + id; await loadClientMsgs(); }
      catch (err) { toast(err.message, true); }
    };
  };
  $('#cmSearch').oninput = () => { cm.search = $('#cmSearch').value; renderCmList(); };

  // Repeat bids that matched an existing lead wait here. Merge adds them to that lead; New lead makes a separate lead.
  async function loadDupReviews() {
    const box = $('#dupReviews'); if (!box) return;
    let r; try { r = await api('/api/admin/duplicate-reviews'); } catch { box.hidden = true; return; }
    box.hidden = !r.reviews.length;
    if (!r.reviews.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<h2 style="font-size:17px;margin:0 0 6px">Repeat bids to review (' + r.reviews.length + ')</h2><p class="muted" style="margin:0 0 8px">These matched an existing lead by email, project and address. Nothing has changed on the lead yet.</p>' +
      r.reviews.map(x => '<div class="card" style="margin:8px 0;padding:10px"><b>' + esc(x.bid.project_name || 'Project') + '</b> · ' + esc(x.bid.contact_name) + (x.bid.company ? ', ' + esc(x.bid.company) : '') + '<div class="muted">' + esc(x.bid.email) + ' · ' + esc(x.bid.phone) + ' · ' + esc(x.bid.address) + '</div><p style="white-space:pre-wrap;margin:6px 0">' + esc(x.bid.details) + '</p>' +
        (x.files.length ? '<p class="muted">' + x.files.length + ' file(s) attached</p>' : '') +
        '<p class="muted">Matches lead #' + (x.lead ? x.lead.id : '?') + (x.lead && x.lead.status ? ' (' + esc(x.lead.status) + ')' : '') + '</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn small" data-dmerge="' + x.id + '">Merge into lead #' + (x.lead ? x.lead.id : '') + '</button><button type="button" class="btn small ghost" data-dnew="' + x.id + '">Create as a new lead</button></div></div>').join('');
    box.querySelectorAll('[data-dmerge]').forEach(b => b.onclick = async () => { if (!confirm('Add this repeat bid to the existing lead?')) return; try { await api('/api/admin/duplicate-reviews/' + b.dataset.dmerge + '/merge', { method: 'POST', json: {} }); toast('Merged into the lead'); loadDupReviews(); loadLeads(); } catch (err) { toast(err.message, true); } });
    box.querySelectorAll('[data-dnew]').forEach(b => b.onclick = async () => { if (!confirm('Create this as a separate new lead?')) return; try { await api('/api/admin/duplicate-reviews/' + b.dataset.dnew + '/new-lead', { method: 'POST', json: {} }); toast('New lead created'); loadDupReviews(); loadLeads(); } catch (err) { toast(err.message, true); } });
  }
  async function loadLeads() {
    loadDupReviews();
    state.leads = (await api('/api/admin/leads')).leads || [];
    try { state.leadEsts = (await api('/api/admin/estimates')).estimates || []; } catch { state.leadEsts = []; }
    renderLeads();
  }

  const stageTag = l => l.stage === 'worked' ? ' <small class="muted">Being worked</small>' : l.stage === 'waiting' ? ' <small class="muted">Waiting on customer</small>' : l.stage === 'followup' ? ` <small class="muted">Follow up ${esc(l.follow_up_date || '')}</small>` : '';
  const reviewTag = l => (l.review === 'real' ? ' <span class="chip green">Real</span>' : l.review === 'fake' ? ' <span class="chip">Fake</span>' : '') + stageTag(l);
  // Bulk review for the leads list: pick rows, then mark real, mark fake (archives), archive or restore. Every action asks first.
  function wireLeadBulk() {
    const tb = $('#leadRows').closest('table');
    if (!tb) return;
    if (!$('#leadBulk')) tb.insertAdjacentHTML('beforebegin', '<div id="leadBulk" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 10px" hidden><span id="leadPickCount" class="muted"></span><button class="btn small" data-lb="real">Mark real</button><button class="btn small danger" data-lb="fake">Mark fake and archive</button><button class="btn small ghost" data-lb="archive">Archive</button><button class="btn small ghost" data-lb="restore">Restore to New</button></div>');
    const picks = () => [...document.querySelectorAll('#leadRows .leadPick:checked')].map(x => Number(x.value));
    const refresh = () => { const n = picks().length; const bar = $('#leadBulk'); bar.hidden = !n; $('#leadPickCount').textContent = `${n} selected`; const all = $('#leadPickAll'); if (all) all.checked = !!document.querySelectorAll('#leadRows .leadPick').length && document.querySelectorAll('#leadRows .leadPick:not(:checked)').length === 0; };
    document.querySelectorAll('#leadRows .leadPick').forEach(x => { x.onclick = ev => { ev.stopPropagation(); refresh(); }; });
    document.querySelectorAll('#leadRows td.pick').forEach(td => { td.onclick = ev => ev.stopPropagation(); });
    const all = $('#leadPickAll'); if (all) all.onclick = ev => { ev.stopPropagation(); document.querySelectorAll('#leadRows .leadPick').forEach(x => { x.checked = all.checked; }); refresh(); };
    $$('#leadBulk [data-lb]').forEach(btn => btn.onclick = async () => {
      const ids = picks(); if (!ids.length) return;
      const words = { real: `Mark ${ids.length} lead(s) as real?`, fake: `Mark ${ids.length} lead(s) as fake and archive them? They can be restored later.`, archive: `Archive ${ids.length} lead(s)?`, restore: `Restore ${ids.length} lead(s) to New?` };
      if (!confirm(words[btn.dataset.lb])) return;
      try { await api('/api/admin/leads/bulk', { method: 'POST', json: { ids, action: btn.dataset.lb } }); toast(`Updated ${ids.length} lead(s)`); await refreshNewCount(); renderLeads(); }
      catch (e) { toast(e.message, true); }
    });
    refresh();
  }
  const leadView = (kind, st) => { state.leadKind = kind; leadStatusSel.value = st; renderLeads(); };
  const inKind = (l, k) => k === 'all' ? (l.kind || 'bid') !== 'career' : (l.kind || 'bid') === k;
  // Opens the Leads page on the matching tab and filter (used by the Command Center cards and Live operations lines).
  const openLeadList = (kind, st) => { state.leadKind = kind; leadStatusSel.value = st; go('leads'); };
  // The lead list in view, in order. "Next lead" moves through it, so staff do not go back to the list between leads.
  let leadQueue = [];
  // Still open for work: not won, lost, archived or converted, and not waiting on a later follow-up.
  const leadIsOpenStatus = l => !['Won', 'Lost', 'Archived'].includes(l.status) && l.stage !== 'converted';
  const leadOpenNow = x => { const l = state.leads.find(z => z.id === x); return !!l && leadIsOpenStatus(l) && (!l.follow_up_date || l.follow_up_date <= todayISO()); };
  function leadNextId(id) {
    const i = leadQueue.indexOf(id);
    const after = i >= 0 ? leadQueue.slice(i + 1) : leadQueue;
    return after.find(x => x !== id && leadOpenNow(x)) || null;
  }
  function leadPrevId(id) {
    const i = leadQueue.indexOf(id);
    const before = i > 0 ? leadQueue.slice(0, i).reverse() : [];
    return before.find(x => leadOpenNow(x)) || null;
  }
  const LEAD_TABS = [['all', 'All Leads'], ['mine', 'My Leads'], ['overdue', 'Overdue'], ['uncontacted', 'Not contacted (2+ days)'], ['follow', 'Follow-Ups']];
  // Same rule as the Overview count (command.js): a new bid or inquiry, not converted, untouched for 2+ days.
  const isUncontacted = l => ['bid', 'inquiry'].includes(l.kind || 'bid') && l.status === 'New' && !l.customer_id && Date.parse(l.created_at) < Date.now() - 2 * 864e5;
  const LEAD_PAGE = 25;
  const leadInitials = s => String(s || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';
  const leadMoney = n => n ? '$' + Math.round(n).toLocaleString('en-US') : '—';
  // The largest estimate total for each lead, from the estimates loaded with the list.
  function leadValues() {
    const m = new Map();
    (state.leadEsts || []).forEach(e => { if (e.lead_id) m.set(e.lead_id, Math.max(m.get(e.lead_id) || 0, Number(e.proposal_total) || 0)); });
    return m;
  }
  function renderLeads() {
    const vals = leadValues(), valOf = l => vals.get(l.id) || 0;
    const tab = state.leadTab || 'all';
    // Converted leads (now customers) are not counted in the pipeline cards or the lead figures.
    const LB = state.leads.filter(l => (l.kind || 'bid') === 'bid' && !l.customer_id);
    // The figures cover the period picked above the cards (last 7 days, last 30 days, or all time).
    const days = state.leadPeriod === 'all' ? null : Number(state.leadPeriod || 30);
    const inWin = l => !days || (Date.now() - Date.parse(l.created_at)) <= days * 864e5;
    { const ps = $('#leadPeriod'); if (ps) { ps.value = state.leadPeriod || '30'; ps.onchange = () => { state.leadPeriod = ps.value; renderLeads(); }; } }
    { const KB = LB.filter(inWin);
      const periodTxt = days ? (days === 7 ? 'last 7 days' : 'last 30 days') : 'all time';
      const won = KB.filter(l => l.status === 'Won').length;
      const qualified = KB.filter(l => ['Site Walkthrough', 'Proposal in Progress', 'Proposal Sent', 'Won'].includes(l.status)).length;
      const ids = new Set(KB.map(l => l.id));
      const estCount = (state.leadEsts || []).filter(e => ids.has(e.lead_id)).length;
      const proposals = KB.filter(l => l.status === 'Proposal Sent').length;
      const pipeline = KB.filter(leadIsOpenStatus).reduce((s, l) => s + valOf(l), 0);
      if ($('#leadKpis')) {
        $('#leadKpis').innerHTML = [kt('leads', 'blue', 'Total Leads', state.leads.filter(l => !l.customer_id).filter(leadIsOpenStatus).filter(inWin).length, `${KB.length} bid requests · ${periodTxt}`), kt('check', 'green', 'Qualified', qualified, 'past first contact'), kt('overview', 'navy', 'Estimates', estCount, 'built for a lead'), kt('reports', 'teal', 'Proposals', proposals, 'proposal sent'), kt('check', 'green', 'Won', won, periodTxt), kt('emails', 'amber', 'Pipeline Value', leadMoney(pipeline), 'open leads with an estimate')].join('');
        arrangeKpis('#leadKpis', 'bc_leadkpi_order');
      }
      wireTiles('#leadKpis', { 'Total Leads': () => leadView('bid', ''), 'Qualified': () => leadView('bid', 'open'), 'Estimates': () => leadView('bid', 'open'), 'Proposals': () => leadView('bid', 'Proposal Sent'), 'Won': () => leadView('bid', 'Won'), 'Pipeline Value': () => leadView('bid', 'open') });
    }
    {
      const stages = ['New', 'In Review', 'Site Walkthrough', 'Proposal in Progress', 'Proposal Sent', 'Won', 'Lost'];
      const STAGE_LABEL = { 'In Review': 'Contacting' };
      if ($('#leadPipe')) {
        $('#leadPipe').innerHTML = stages.map(st => { const xs = LB.filter(l => l.status === st), v = xs.reduce((s, l) => s + valOf(l), 0); return `<button type="button" data-pipe="${esc(st)}" class="pt-${TONE[st] || 'blue'} ${leadStatusSel.value === st && state.leadKind === 'bid' ? 'on' : ''}"><span>${esc(STAGE_LABEL[st] || st)}</span><b>${xs.length}</b>${v ? `<small>${leadMoney(v)}</small>` : ''}</button>`; }).join('');
        $$('#leadPipe [data-pipe]').forEach(b => b.onclick = () => { state.leadKind = 'bid'; leadStatusSel.value = leadStatusSel.value === b.dataset.pipe ? 'open' : b.dataset.pipe; renderLeads(); });
      } }
    // Counts match the list: converted leads (now customers) are not counted here.
    { const live = state.leads.filter(l => !l.customer_id); const counts = { all: live.filter(leadIsOpenStatus).length, mine: state.me ? live.filter(l => l.assigned_to === state.me.email).length : 0, overdue: live.filter(l => leadIsOpenStatus(l) && l.follow_up_date && l.follow_up_date < todayISO()).length, uncontacted: live.filter(isUncontacted).length, follow: live.filter(l => l.stage === 'followup').length };
      if ($('#leadTabs')) {
        $('#leadTabs').innerHTML = LEAD_TABS.map(([k, t]) => `<button type="button" data-ltab-list="${k}" class="${tab === k ? 'active' : ''}">${t} <b>${counts[k]}</b></button>`).join('');
        $$('#leadTabs [data-ltab-list]').forEach(b => b.onclick = () => { state.leadTab = b.dataset.ltabList; state.leadPage = 1; renderLeads(); });
      } }
    { const fo = leadStatusSel.querySelector('option[value="stage:followup"]'); if (fo) fo.textContent = `Follow-ups scheduled (${state.leads.filter(l => l.stage === 'followup').length})`; }
    $$('#leadKinds button').forEach(b => {
      const n = state.leads.filter(l => (l.kind || 'bid') === b.dataset.kind && l.status === 'New').length;
      b.classList.toggle('active', b.dataset.kind === state.leadKind);
      b.textContent = { all: 'All leads', bid: 'Bid requests', inquiry: 'Contact messages', career: 'Job applications' }[b.dataset.kind] + (b.dataset.kind === 'all' ? '' : n ? ` (${n} new)` : '');
    });
    const k = state.leadKind;
    const q = $('#leadSearch').value.trim().toLowerCase();
    const st = leadStatusSel.value;
    // A lead that has been converted to a customer is no longer a lead: it leaves the Leads list (it stays on the customer's record).
    // It can still be found with the "Converted to customers" filter.
    const rows = state.leads.filter(l => inKind(l, k))
      .filter(l => st === 'converted' ? !!l.customer_id : !l.customer_id)
      .filter(l => st === 'open' ? (leadIsOpenStatus(l) && (!l.follow_up_date || l.follow_up_date <= todayISO())) : st === 'review' ? (l.review || 'unreviewed') === 'unreviewed' : st.startsWith('stage:') ? l.stage === st.slice(6) : st === 'converted' ? true : !st || l.status === st)
      .filter(l => tab === 'all' ? (st ? true : leadIsOpenStatus(l)) : tab === 'mine' ? !!state.me && l.assigned_to === state.me.email : tab === 'overdue' ? (leadIsOpenStatus(l) && !!l.follow_up_date && l.follow_up_date < todayISO()) : tab === 'uncontacted' ? isUncontacted(l) : l.stage === 'followup')
      .filter(l => !state.leadOrigin || (l.origin || 'website') === state.leadOrigin)
      .filter(l => !state.leadOwner || (state.leadOwner === 'mine' ? (!!state.me && l.assigned_to === state.me.email) : !l.assigned_to))
      .filter(l => !q || [l.contact_name, l.company, l.email, l.phone, l.project_name, l.address, l.service, l.details].join(' ').toLowerCase().includes(q));
    const pkey = [k, st, tab, q].join('|');
    if (state.leadPageKey !== pkey) { state.leadPageKey = pkey; state.leadPage = 1; }
    const pages = Math.max(1, Math.ceil(rows.length / LEAD_PAGE));
    state.leadPage = Math.min(Math.max(1, state.leadPage || 1), pages);
    const from = (state.leadPage - 1) * LEAD_PAGE, shown = rows.slice(from, from + LEAD_PAGE);
    const heads = {
      bid: ['Lead', 'Company / project', 'Value', 'Stage', 'Next follow-up', ''],
      inquiry: ['Received', 'Name', 'Email / phone', 'Message', 'Status'],
      career: ['Received', 'Name', 'Email / phone', 'Role / message', 'Status'],
      all: ['Lead', 'Company / project', 'Value', 'Stage', 'Next follow-up', '']
    }[k];
    $('#leadHead').innerHTML = '<tr><th><input type="checkbox" id="leadPickAll" aria-label="Select all leads on this list"></th>' + heads.map(h => `<th>${h}</th>`).join('') + '</tr>';
    const snippet = (t, n = 90) => esc(String(t || '').replace(/\s+/g, ' ').slice(0, n)) + (String(t || '').length > n ? '…' : '');
    leadQueue = rows.map(l => l.id);
    const rowHtml = l => {
      const pick = `<td class="pick"><input type="checkbox" class="leadPick" value="${l.id}" aria-label="Select this lead"></td>`;
      if (k === 'bid' || k === 'all') return `<tr class="click" data-lead="${l.id}">${pick}<td><div class="lpcell"><span class="lpav sm" aria-hidden="true">${esc(leadInitials(l.contact_name || l.company))}</span><div><b>${esc(l.contact_name || '—')}</b><small>${esc(l.email || '')}</small><small>${esc(ago(l.created_at))}</small></div></div></td><td>${esc(l.company || '—')}<small>${esc(l.project_name || '')}</small></td><td>${leadMoney(valOf(l))}</td><td>${badge(l.status)}${reviewTag(l)}</td><td>${l.follow_up_date ? fmtDate(l.follow_up_date) : '<span class="muted">Not set</span>'}</td><td><button type="button" class="rowmore" aria-label="Open this lead">⋯</button></td></tr>`;
      return `<tr class="click" data-lead="${l.id}">${pick}<td>${fmtDate(l.created_at)}<small>${esc(ago(l.created_at))}</small></td><td><b>${esc(l.contact_name)}</b></td><td>${esc(l.email)}<small>${esc(l.phone || '')}</small></td><td>${snippet(l.details)}</td><td>${badge(l.status)}${reviewTag(l)}</td></tr>`;
    };
    $('#leadRows').innerHTML = shown.length ? shown.map(rowHtml).join('') : `<tr><td class="emptyrow" colspan="${heads.length + 1}">${q || tab !== 'all' || (st && st !== 'open') ? 'No leads match your search or tab.' : 'Nothing here yet. New website submissions will show up automatically.'}</td></tr>`;
    { const el = $('#leadCount'); if (el) { const all = state.leads.filter(l => inKind(l, k)).length; el.textContent = `Showing ${shown.length ? from + 1 : 0}–${from + shown.length} of ${rows.length}`; el.title = `${all} for this kind. Leads received in the Command Center count every bid request and contact message in the period, including archived ones; use Everything (incl. archived) to see them all.`; } }
    { const p = $('#leadPager'); if (p) {
      const cur = state.leadPage;
      const win = []; for (let i = Math.max(1, cur - 2); i <= Math.min(pages, cur + 2); i++) win.push(i);
      p.innerHTML = pages > 1 ? `<button type="button" class="btn small ghost" data-lpage="prev" aria-label="Previous page" ${cur <= 1 ? 'disabled' : ''}>‹ Prev</button> ${win.map(i => `<button type="button" class="btn small ${i === cur ? '' : 'ghost'} pgnum" data-lpage-n="${i}" ${i === cur ? 'aria-current="page"' : ''}>${i}</button>`).join(' ')} <button type="button" class="btn small ghost" data-lpage="next" aria-label="Next page" ${cur >= pages ? 'disabled' : ''}>Next ›</button>` : '';
      p.querySelectorAll('[data-lpage]').forEach(b => b.onclick = () => { state.leadPage += b.dataset.lpage === 'next' ? 1 : -1; renderLeads(); });
      p.querySelectorAll('[data-lpage-n]').forEach(b => b.onclick = () => { state.leadPage = Number(b.dataset.lpageN); renderLeads(); });
    } }
    // List or cards: the same rows, shown as a table or as cards that open the lead.
    { const grid = state.leadView === 'grid';
      const tw = $('#leadRows') && $('#leadRows').closest('.tablewrap'); if (tw) tw.hidden = grid;
      const g = $('#leadGrid');
      if (g) { g.hidden = !grid; g.innerHTML = grid ? (shown.length ? shown.map(l => `<button type="button" class="card lpcard leadcard" data-lead="${l.id}"><span class="lpcell"><span class="lpav sm" aria-hidden="true">${esc(leadInitials(l.contact_name || l.company))}</span><span style="min-width:0"><b>${esc(l.contact_name || '—')}</b><small>${esc(l.company || '')}</small></span></span><span class="leadcard-proj">${esc(l.project_name || '—')}</span><span class="lpheadrow">${badge(l.status)}<b>${leadMoney(valOf(l))}</b></span><small class="muted">${l.follow_up_date ? 'Follow-up ' + esc(fmtDate(l.follow_up_date)) : 'No follow-up set'}</small></button>`).join('') : '<p class="muted">No leads match your search or tab.</p>') : ''; }
      const vb = $('#leadViewBar'); if (vb) vb.innerHTML = `<button type="button" class="btn small ghost" data-lview-filter aria-label="Show filters" title="Filters" aria-expanded="${state.leadFiltersOpen ? 'true' : 'false'}"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18l-7 8v6l-4-2v-4z"/></svg> Filters</button> <button type="button" class="btn small ${grid ? 'ghost' : ''}" data-lview="list" aria-label="List view" title="List view">☰</button> <button type="button" class="btn small ${grid ? '' : 'ghost'}" data-lview="grid" aria-label="Card view" title="Card view">▦</button>`;
      $$('#leadViewBar [data-lview]').forEach(b => b.onclick = () => { state.leadView = b.dataset.lview; renderLeads(); });
      { const fb = $('#leadViewBar [data-lview-filter]'); if (fb) fb.onclick = () => { state.leadFiltersOpen = !state.leadFiltersOpen; renderLeads(); }; }
      { const fp = $('#leadFilters'); if (fp) { fp.hidden = !state.leadFiltersOpen; const o = $('#leadOwnerFilter'), g = $('#leadOriginFilter'); if (o) { o.value = state.leadOwner || ''; o.onchange = () => { state.leadOwner = o.value; state.leadPage = 1; renderLeads(); }; } if (g) { g.value = state.leadOrigin || ''; g.onchange = () => { state.leadOrigin = g.value; state.leadPage = 1; renderLeads(); }; } } }
      if (g) bindOpeners(g);
    }
    wireLeadBulk();
    bindOpeners($('#leadRows'));
  }

  // Flag email addresses the email provider refused (bounced / spam complaint / suppressed).
  function markBounced() { const spans = $$('#drawerRoot [data-bounce]'); if (!spans.length) return; api('/api/admin/email-undeliverable').then(r => { const bad = new Map((r.addresses || []).map(a => [a.address, a])); spans.forEach(sp => { const a = bad.get(sp.dataset.bounce); if (a) { sp.innerHTML = '<span class="pill" style="background:#c0392b;color:#fff" title="' + esc(a.reason || '') + '">⚠ Email bounced — check the spelling</span>'; } }); }).catch(() => {}); }
  // ---------- Conversation: sent mail and replies for a set of addresses ----------
  async function loadConversation(targetId, addresses) {
    const box = document.getElementById(targetId);
    if (!box) return;
    const list = [...new Set((addresses || []).map(x => String(x || '').trim()).filter(Boolean))];
    if (!list.length) { box.innerHTML = '<p class="muted">Add an email address to see the conversation.</p>'; return; }
    try {
      const j = await api('/api/admin/conversation?addresses=' + encodeURIComponent(list.join(',')));
      const note = j.inbox_connected ? '' : '<p style="color:#a46a00;margin:6px 0"><b>Replies are not being captured.</b> The company inbox is not connected, so a reply from this customer will not appear here. Connect Outlook in Settings to see replies.</p>';
      box.innerHTML = note + (j.messages.length
        ? '<table class="t"><thead><tr><th>When</th><th></th><th>Who</th><th>Subject</th><th>Opened</th></tr></thead><tbody>' + j.messages.map(m => `<tr class="click" data-conv="${m.kind}:${m.id}"><td>${esc(fmtWhen(m.at))}</td><td>${m.kind === 'sent' ? '<span class="badge teal">Sent</span>' : '<span class="badge green">Reply</span>'}${m.status === 'failed' ? ' <span class="badge red">Failed</span>' : ''}</td><td>${esc(m.who || '')}</td><td>${esc(m.subject || '')}</td><td>${m.kind !== 'sent' ? '—' : m.open_label ? esc(m.open_label) : m.tracked ? '<span class="muted">No open recorded</span>' : '<span class="muted">Not tracked</span>'}</td></tr>`).join('') + '</tbody></table>'
        : '<p class="muted">No emails with this address yet.</p>');
      box.querySelectorAll('[data-conv]').forEach(row => row.addEventListener('click', () => {
        const [kind, id] = row.dataset.conv.split(':');
        const m = j.messages.find(x => x.kind === kind && String(x.id) === id);
        if (m) openConvItem(m);
      }));
    } catch (err) { box.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  }
  function openConvItem(m) {
    const attachments = m.kind === 'reply' ? '<h3>Attachments</h3><div id="convAtt"><p class="muted">Loading…</p></div>' : '';
    openDrawer({
      title: m.subject || '(no subject)',
      sub: (m.kind === 'sent' ? 'To ' : 'From ') + (m.who || '') + ' · ' + fmtWhen(m.at) + (m.status === 'failed' ? ' · failed' + (m.error ? ': ' + m.error : '') : ''),
      body: `<pre style="white-space:pre-wrap;font:inherit">${esc(m.text || '')}</pre>${attachments}`,
      footer: ''
    });
    if (m.kind === 'reply') loadAttachments(m.id, 'convAtt');
  }
  async function loadAttachments(inboxId, targetId) {
    const box = document.getElementById(targetId);
    if (!box) return;
    try {
      const att = await api(`/api/admin/inbox/${inboxId}/attachments`);
      box.innerHTML = att.attachments.length
        ? att.attachments.map(x => `<p><button class="btn ghost" type="button" data-att="${esc(x.id)}" data-att-name="${esc(x.name)}">${esc(x.name)} · ${Math.max(1, Math.round(x.size / 1024))} KB</button></p>`).join('')
        : '<p class="muted">No attachments.</p>';
      box.addEventListener('click', async e => {
        const b = e.target.closest('[data-att]'); if (!b) return;
        try {
          const r = await fetch(`/api/admin/inbox/${inboxId}/attachments/${encodeURIComponent(b.dataset.att)}`, { headers: { 'X-BC-CSRF': '1' } });
          if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || 'Download failed'); }
          const url = URL.createObjectURL(await r.blob());
          const link = document.createElement('a'); link.href = url; link.download = b.dataset.attName || 'attachment'; document.body.appendChild(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        } catch (err) { toast(err.message, true); }
      });
    } catch (err) { box.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  }
  // ---------- Lead history: who worked this lead, what happened, what is next ----------
  const LEAD_KIND_UI = { note: 'Note', email: 'Email sent', meeting: 'Meeting', status: 'Status change', assigned: 'Assigned', follow_up: 'Follow-up', call: 'Call', estimate: 'Estimate', converted: 'Converted', viewed: 'Opened', received: 'Received', call_attempt: 'Call attempt', conversation: 'Conversation with the customer', voicemail: 'Voicemail left', text_out: 'Text sent' };
  // One communication history for a customer or a lead (see comms.js): calls, texts, emails, notes, proposal events, follow-ups.
  async function loadComms(q, boxId = 'commsList', sumId = null) {
    const box = $('#' + boxId); if (!box) return;
    let h; try { h = await api('/api/admin/comms?' + new URLSearchParams(q).toString()); } catch (err) { box.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; return; }
    const CH = { call: 'Call', sms: 'Text', email: 'Email sent', email_in: 'Email received', note: 'Note', activity: 'Activity', followup: 'Follow-up', proposal: 'Proposal' };
    if (sumId && $('#' + sumId)) $('#' + sumId).textContent = h.counts.calls + ' calls · ' + h.counts.texts + ' texts · ' + h.counts.emails + ' emails · ' + h.counts.notes + ' notes · ' + h.counts.followups + ' follow-ups · ' + h.counts.proposals + ' proposal events';
    const ICON = { call: '📞', sms: '💬', email: '✉', email_in: '📥', note: '📝', activity: '●', followup: '⏰', proposal: '📄' };
    box.innerHTML = h.entries.length
      ? '<div class="tl">' + h.entries.map(e => {
          const label = e.kind && LEAD_KIND_UI[e.kind] ? LEAD_KIND_UI[e.kind] : (CH[e.channel] || e.channel);
          return '<div class="tl-row"><span class="tl-icon tl-' + esc(e.channel) + '" aria-hidden="true">' + (ICON[e.channel] || '•') + '</span>'
            + '<div class="tl-body"><div><b>' + esc(label) + '</b>' + (e.title ? ' · ' + esc(e.title) : '') + '</div>'
            + (e.detail ? '<div class="muted tl-detail">' + esc(e.detail) + '</div>' : '')
            + (e.actor ? '<div class="muted tl-meta">' + esc(e.actor) + '</div>' : '')
            + (e.recording && e.call_id ? '<div><button type="button" class="btn small ghost" data-rec="' + esc(e.call_id) + '">▶ Play recording</button></div>' : '') + '</div>'
            + '<time class="tl-when">' + esc(fmtWhen(e.at)) + '</time></div>';
        }).join('') + '</div>'
      : '<p class="empty">Nothing recorded yet.</p>';
    // Recorded calls: load the audio on demand (same secure endpoint as the Command Center player).
    box.querySelectorAll('[data-rec]').forEach(b => b.onclick = () => playCallRecording(b.dataset.rec, b, b.parentElement));
    // On a lead, also offer the latest recorded call on the Overview, so it can be played without opening Activity.
    if (boxId === 'leadComms') {
      const latest = h.entries.find(e => e.recording && e.call_id);
      const top = $('#leadRecLatest');
      if (top) top.innerHTML = latest ? '<button type="button" class="btn small ghost" id="leadRecLatestBtn">▶ Play latest recorded call</button> <span class="muted">' + esc(fmtWhen(latest.at)) + '</span>' : '';
      const lb = $('#leadRecLatestBtn');
      if (lb && latest) lb.onclick = () => playCallRecording(latest.call_id, lb, top);
    }
  }

  // Loads a recorded call's audio and puts a player under the given holder; the button it came from goes away.
  async function playCallRecording(callId, btn, holder) {
    try {
      const r = await fetch('/api/admin/calls/' + callId + '/recording', { headers: { 'X-BC-CSRF': '1' } });
      if (!r.ok) { let m = 'The recording is not available.'; try { m = (await r.json()).error || m; } catch { /* keep default */ } throw new Error(m); }
      const url = URL.createObjectURL(await r.blob());
      if (holder && !holder.querySelector('audio')) holder.insertAdjacentHTML('beforeend', '<audio controls src="' + url + '" style="width:100%;margin-top:6px"></audio>');
      if (btn) btn.remove();
    } catch (err) { toast(err.message, true); }
  }

  // Briefing and accountability for the lead, built only from logged records (see leadlog.js).
  function renderLeadBrief(h) {
    const el = $('#leadBrief'); if (!el || !h || !h.briefing) return;
    const B = h.briefing, L = h.lead;
    const tile = (label, value, hint) => `<div style="background:#fff;border:1px solid #e3e8ef;border-radius:8px;padding:8px 10px"><b style="font-size:20px">${value}</b><div>${esc(label)}</div>${hint ? `<small class="muted">${esc(hint)}</small>` : ''}</div>`;
    const last = L.no_work_yet ? 'None yet' : `${esc(fmtDate(L.last_activity_at))}`;
    el.innerHTML = `<div class="card" style="margin:12px 0;background:#f7f9fc">
      <h3 class="secth" style="margin-top:0">Before you follow up</h3>
      <p class="muted" style="margin:0 0 8px">Built only from the ${B.source_entries} record${B.source_entries === 1 ? '' : 's'} logged for this lead. Nothing is guessed.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:10px">
        ${tile('Call attempts', B.attempts, 'calls tried, answered or not')}
        ${tile('Conversations', B.conversations, 'customer actually spoke with us')}
        ${tile('Voicemails', B.voicemails)}
        ${tile('Emails sent', B.emails_sent)}
        ${tile('Last worked', last, L.last_worked_by ? 'by ' + L.last_worked_by : '')}
        ${tile('Follow-up', L.follow_up_date ? esc(fmtDate(L.follow_up_date)) : 'Not set', L.follow_up_overdue ? 'overdue' : '')}
      </div>
      <p style="margin:6px 0"><b>Last conversation:</b> ${B.last_conversation
        ? `${esc(fmtWhen(B.last_conversation.at))} by ${esc(B.last_conversation.by || '')}. ${esc(B.last_conversation.text)}${B.last_conversation.detail ? '<br><span class="muted" style="white-space:pre-wrap">' + esc(B.last_conversation.detail) + '</span>' : ''}`
        : '<span class="muted">No conversation recorded yet. Call attempts do not count as conversations.</span>'}</p>
      ${B.notes.length ? `<p style="margin:6px 0"><b>Logged notes:</b></p><ul class="mini" style="margin:0 0 6px">${B.notes.map(n => `<li>${esc(fmtWhen(n.at))} · ${esc(n.text)}${n.detail ? '<br><span class="muted">' + esc(n.detail) + '</span>' : ''}</li>`).join('')}</ul>` : ''}
      ${B.next_action ? `<p style="margin:6px 0"><b>Suggested next step:</b> ${esc(B.next_action)}</p>` : ''}
      <p class="muted" style="margin:6px 0 0;font-size:12px">${esc(B.note)}</p>
    </div>`;
  }

  async function loadLeadHistory(id) {
    const box = $('#leadHist'); if (!box) return;
    let h;
    try { h = await api('/api/admin/leads/' + id + '/activity'); } catch (err) { box.innerHTML = '<p class="muted">' + esc(err.message) + '</p>'; return; }
    const L = h.lead;
    renderLeadBrief(h);
    const worked = L.no_work_yet
      ? '<span class="badge amber">No work recorded yet</span>'
      : `<span class="badge ${L.days_since_contact > 7 ? 'red' : 'green'}">Last worked ${esc(fmtWhen(L.last_activity_at))} by ${esc(L.last_worked_by || 'someone')} (${L.days_since_contact} day${L.days_since_contact === 1 ? '' : 's'} ago)</span>`;
    const overdue = L.follow_up_overdue ? `<p style="color:#a46a00;margin:6px 0">⚠ Follow-up was due ${esc(fmtDate(L.follow_up_date))} and is overdue.</p>` : (L.follow_up_date ? `<p class="muted" style="margin:6px 0">Next follow-up: ${esc(fmtDate(L.follow_up_date))}</p>` : '');
    box.innerHTML = `
      <div class="formsection">Log activity</div>
      <p style="margin:4px 0">${worked} <span class="muted">Assigned to: ${esc(L.assigned_to || 'nobody')}</span></p>
      ${overdue}
      <p class="muted" style="margin:6px 0 0;font-size:12px">Entries appear in the activity timeline above.</p>
      <div class="f"><label for="lhKind">What did you do?</label><select id="lhKind"><option value="call_attempt">Call attempt, no answer</option><option value="voicemail">Voicemail left</option><option value="conversation">Conversation, spoke with the customer</option><option value="email">Email sent</option><option value="meeting">Meeting</option><option value="text_out">Text sent</option><option value="note">Note</option></select></div>
      <div class="f"><label for="lhSummary">What happened</label><input id="lhSummary" placeholder="For example: Left a voicemail; sent walkthrough times"></div>
      <div class="f"><label for="lhNext">Next follow-up (optional)</label><input id="lhNext" type="date"></div>
      <button class="btn small" id="lhSave">Save to lead history</button> <span class="muted">Opening a lead does not count as work. Each entry is saved with your name and the time.</span>`;
    // A Text button press pre-selects "Text sent" once the form exists.
    if (state.leadKindPref && $('#lhKind')) { $('#lhKind').value = state.leadKindPref; state.leadKindPref = null; }
    // The lead drawer may have closed while the history loaded; then there is nothing to wire.
    const lhSave = $('#lhSave'); if (!lhSave) return;
    lhSave.onclick = async () => {
      const summary = $('#lhSummary').value.trim();
      if (summary.length < 3) return toast('Describe what happened.', true);
      try { await api('/api/admin/leads/' + id + '/activity', { method: 'POST', json: { kind: $('#lhKind').value, summary, follow_up_date: $('#lhNext').value || undefined } }); toast('Saved to lead history'); loadLeadHistory(id); loadComms({ lead_id: id }, 'leadComms', 'leadCommsSum'); loadLeads(); }
      catch (err) { toast(err.message, true); }
    };
  }

  // The lead record sits beside the list on wide screens; on narrow screens it takes the full width, as before.
  let leadWsOpen = false;
  // The lead record is a pop-up over the list. Click the dimmed area, press Escape, or use Close to leave it.
  function openLeadWorkspace({ title, sub, head, body }) {
    leadWsOpen = true;
    const ws = $('#leadWorkspace'); ws.hidden = false;
    const fallbackHead = `<div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:flex-start"><div style="min-width:0"><h1 style="margin:6px 0 2px;font-size:22px;overflow-wrap:anywhere">${esc(title)}</h1><p class="muted" style="margin:0">${esc(sub)}</p></div><button type="button" class="btn ghost" id="lwBack">Close</button></div>`;
    ws.innerHTML = `<div class="lwdialog" role="dialog" aria-modal="true" aria-label="Lead record">${head || fallbackHead}<div class="lpbody">${body}</div></div>`;
    const back = $('#lwBack'); if (back) back.onclick = () => closeLeadWorkspace();
    ws.onclick = e => { if (e.target === ws) closeLeadWorkspace(); };
    const dlg = ws.querySelector('.lwdialog'); if (dlg) dlg.scrollTop = 0;
  }
  function closeLeadWorkspace() {
    if (!leadWsOpen) return;
    leadWsOpen = false;
    const ws = $('#leadWorkspace'); if (ws) { ws.hidden = true; ws.innerHTML = ''; ws.onclick = null; }
    loadLeads().catch(() => { /* list refreshes on next visit */ });
  }
  // Escape closes the top layer only: a drawer or call pop-up open over the lead record closes first.
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && leadWsOpen && !$('#drawerRoot').innerHTML && !callPopupOpen()) closeLeadWorkspace(); });
  async function openLead(id) {
    let l;
    try { l = (await api('/api/admin/leads/' + id)).lead; } catch (err) { return toast(err.message, true); }
    const facts = [
      ['Type', KIND_LABEL[l.kind] || l.kind], ['Received', fmtWhen(l.created_at)], ['Contact', l.contact_name], ['Company', l.company],
      ['Email', l.email ? `<a href="mailto:${esc(l.email)}">${esc(l.email)}</a> <span data-bounce="${esc(String(l.email).toLowerCase())}"></span>` : '<span class="muted">None on file</span>'], ['Phone', l.phone ? `<span>${esc(l.phone)}</span>` + ` <button type="button" class="btn small ghost" data-dial="${esc(l.phone)}" data-lead="${l.id}" data-name="${esc(l.company || l.contact_name || '')}">📞 Call</button>` : ''],
      ['Project', l.project_name], ['Project type', l.project_type], ['Services', l.service], ['Site address', l.address],
      ['Square footage', l.square_footage], ['Bid due', l.bid_due_date && fmtDate(l.bid_due_date)], ['Start date', l.start_date && fmtDate(l.start_date)],
      ['Frequency', l.frequency], ['Walkthrough', l.walkthrough]
    ].filter(([, v]) => v);
    const raw = new Set(['Email', 'Phone']);
    const files = (l.files || []);
    let intake = null; try { intake = l.intake ? JSON.parse(l.intake) : null; } catch { intake = null; }
    const flagBox = intake && intake.flags && intake.flags.length ? `<div class="formsection">Needed before pricing</div><ul class="needs">${intake.flags.map(f => `<li>${esc(f.text)}</li>`).join('')}</ul>` : (intake ? '<div class="formsection">Needed before pricing</div><p class="muted">Nothing flagged. The answers cover what is needed to price this service.</p>' : '');
    setTimeout(() => { if (l.email) loadConversation('leadConv', [l.email]); }, 0);
    setTimeout(() => loadLeadHistory(l.id), 0);
    setTimeout(() => loadComms({ lead_id: l.id }, 'leadComms', 'leadCommsSum'), 0);
    setTimeout(async () => { const box = $('#leadRelated'); let ests = []; try { ests = ((await api('/api/admin/estimates')).estimates || []).filter(e => e.lead_id === l.id); } catch { ests = []; } const sent = ests.filter(e => ['Sent', 'Viewed', 'Approved', 'Declined'].includes(e.status)); const estRow = e => `<li>Estimate #${e.id} · ${esc(e.status || 'draft')} · <b>$${Number(e.proposal_total || 0).toFixed(2)}</b></li>`; if (box) { const relRow = (lbl, val, act) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px solid #e6edf5"><span>${lbl}</span><span style="display:flex;align-items:center;gap:8px"><b>${val}</b>${act}</span></div>`; box.innerHTML = '<div class="lpheadrow"><h3 class="secth" style="margin:0">Related Records</h3></div>' + relRow('Estimates', ests.length, '<button type="button" class="btn small" id="lRelEst">+ Create</button>') + relRow('Proposals', sent.length, '<a href="#" data-go-tab="proposals" aria-label="Open proposals">›</a>') + relRow('Contracts', l.customer_id ? 'See customer' : 'After conversion', '') + relRow('Projects', l.customer_id ? 'See customer' : 'After conversion', '') + relRow('Customer', l.customer_id ? 'Linked' : 'Not yet', l.customer_id ? '<a href="#" data-open-cust aria-label="Open customer">›</a>' : ''); box.querySelectorAll('[data-go-tab]').forEach(a => a.onclick = ev => { ev.preventDefault(); showTab(a.dataset.goTab); }); box.querySelectorAll('[data-open-cust]').forEach(a => a.onclick = ev => { ev.preventDefault(); closeDrawer(); go('customers'); setTimeout(() => openCustomerPage(l.customer_id), 350); }); } const tt = $('#leadTasksTab'); if (tt) { let items = []; try { items = ((await api('/api/admin/work-items')).items || []).filter(x => x.ref_type === 'lead' && Number(x.ref_id) === l.id); } catch { items = []; } tt.innerHTML = items.length ? '<ul class="plain">' + items.map(x => `<li><b>${esc(x.title)}</b> · ${esc(x.kind)}${x.due_date ? ' · due ' + esc(fmtDate(x.due_date)) : ''}${x.overdue ? ' <span class="badge red">Overdue</span>' : ''}<br><small class="muted">${esc(x.status)}${x.assigned_to ? ' · ' + esc(x.assigned_to) : ''}</small></li>`).join('') + '</ul>' : '<p class="muted">No open tasks for this lead.</p>'; }
    const ce = $('#lRelEst'); if (ce) ce.onclick = () => openEstimator(null, l);
    const et = $('#leadEstTab'); if (et) et.innerHTML = ests.length ? '<ul class="plain">' + ests.map(estRow).join('') + '</ul>' : '<p class="muted">No estimate built for this lead yet. Use Build estimate.</p>'; const pt = $('#leadPropTab'); if (pt) pt.innerHTML = sent.length ? '<ul class="plain">' + sent.map(estRow).join('') + '</ul>' : '<p class="muted">No proposal sent yet.</p>'; }, 0);
    const title = l.contact_name || 'Lead #' + l.id;
    // Recommended actions: the open steps for this lead, checked off as they are done (read from the record).
    const flagsOpen = !!intake && !!intake.flags && intake.flags.length > 0;
    const checks = [[!!l.follow_up_date, 'Set a follow-up date'], [!!l.assigned_to, 'Assign a responsible person'], [(state.leadEsts || []).some(e => e.lead_id === l.id), 'Build an estimate'], [!!intake && !flagsOpen, 'Answer the pricing questions']];
    const sub = `${KIND_LABEL[l.kind] || 'Lead'} #${l.id}${l.company ? ' · ' + l.company : ''}`;
    const initials = leadInitials(l.contact_name || l.company);
    const estVal = (state.leadEsts || []).filter(e => e.lead_id === l.id).reduce((m, e) => Math.max(m, Number(e.proposal_total) || 0), 0);
    const ORIGIN = { website: 'Website form', inbound_call: 'Called us', portal: 'Client portal', manual: 'Added by our team', import: 'Bulk list', api: 'Partner or API' };
    const summary = [
      ['Lead Source', ORIGIN[l.origin || 'website'] || 'Website form'],
      ['Service Interest', l.service],
      ['Project / Property', [l.project_name, l.project_type].filter(Boolean).join(' · ')],
      ['Estimated Value', leadMoney(estVal)],
      ['Assigned To', l.assigned_to || 'Unassigned'],
      ['Received', fmtWhen(l.created_at)],
    ].filter(([k, v]) => v || k === 'Estimated Value' || k === 'Assigned To');
    const insightRows = [['Bid due', l.bid_due_date && fmtDate(l.bid_due_date)], ['Start date', l.start_date && fmtDate(l.start_date)], ['Frequency', l.frequency], ['Square footage', l.square_footage], ['Walkthrough', l.walkthrough]].filter(([, v]) => v);
    const curIdx = ({ "New": 0, "In Review": 1, "Attempting contact": 1, "Contacting": 1, "Qualified": 2, "Estimate": 3, "Estimate Sent": 3, "Proposal Sent": 4, "Proposal in Progress": 4, "Won": 5, "Lost": 5 })[l.status] ?? 0;
    const stepsHtml = ['New', 'Contacting', 'Qualified', 'Estimate', 'Proposal', 'Won'].map((lbl, i) => `<span class="${i === curIdx ? 'on' : i < curIdx ? 'done' : ''}">${lbl}</span>`).join('');
    const dialAttrs = `data-dial="${esc(l.phone || '')}" data-lead="${l.id}" data-name="${esc(l.company || l.contact_name || '')}"`;
    const head = `<p class="lpbread"><a href="#leads" data-crm-back>Leads &amp; CRM</a> › Lead details</p><div class="lphead">
        <span class="lpav" aria-hidden="true">${esc(initials)}</span>
        <div class="lpid">
          <h1 class="lpname">${esc(title)}</h1>
          <p class="muted lpsub">${esc(sub)}</p>
          <div class="lpcontact">
            ${l.phone ? `<span>${esc(l.phone)}</span> <button type="button" class="btn small ghost" ${dialAttrs}>📞 Call</button>` : '<span class="muted">No phone on file</span>'}
            ${l.email ? `<a href="#" id="lEmailAddr">${esc(l.email)}</a> <span data-bounce="${esc(String(l.email).toLowerCase())}"></span>` : '<span class="muted">No email on file</span>'}
            ${l.address ? `<span>${esc(l.address)}</span>` : ''}
          </div>
        </div>
        <div class="lpcontrols">
          <select id="ls" aria-label="Lead status">${options(STATUS.leads, l.status)}</select>
          <button type="button" class="btn ghost" id="lPrev" aria-label="Previous lead" ${leadPrevId(l.id) ? '' : 'disabled'}>‹</button>
          <button type="button" class="btn ghost" id="lNext" aria-label="Next lead" ${leadNextId(l.id) ? '' : 'disabled'}>›</button>
          <button type="button" class="btn ghost" id="lwBack">Close</button>
        </div>
      </div>`;
    const TABS = [['overview', 'Overview'], ['activity', 'Activity'], ['tasks', 'Tasks'], ['files', 'Files'], ['estimates', 'Estimates'], ['proposals', 'Proposals'], ['automations', 'Automations']];
    const actions = `<div class="lpactions">
        ${l.phone ? `<button type="button" class="btn" ${dialAttrs}>📞 Call</button>` : '<button type="button" class="btn" disabled>📞 Call</button>'}
        <button type="button" class="btn ghost" id="lEmail" ${l.email ? '' : 'disabled'}>✉ Email</button>
        <button type="button" class="btn ghost" id="lText">💬 Text</button>
        <button type="button" class="btn ghost" id="lSched">📅 Set follow-up</button>
        ${l.kind !== 'career' ? '<button class="btn ghost" id="lQuote" type="button">🧾 Build Estimate</button>' : ''}
        <details class="lwmore"><summary class="btn ghost">More ▾</summary><div class="lwmorelist"><button class="btn ghost" id="lEdit" type="button">Edit lead</button>${l.customer_id ? '<button class="btn ghost" id="lOpenCust" type="button">Open customer</button>' : '<button class="btn ghost" id="lConvert" type="button">Convert to customer</button>'}<button class="btn danger" id="lDel" type="button">Delete lead</button></div></details>
      </div>`;
    const tabsHtml = `<nav class="lptabs" aria-label="Lead sections">${TABS.map(([key, t]) => `<button type="button" class="lptab" data-ltab="${key}">${t}</button>`).join('')}</nav>`;
    const origins = [['website', 'Filled in our website form'], ['inbound_call', 'Called us'], ['portal', 'Client portal request'], ['manual', 'Added by our team (we are reaching out)'], ['import', 'Bulk list for staff to call'], ['api', 'Partner or API']];
    const body = `${actions}${tabsHtml}
      <section class="lppane" data-pane="overview">
        <div class="lpmock">
          <div class="card lpcard lpsumm"><div class="lpheadrow"><h3 class="secth" style="margin:0">Lead Summary</h3><button type="button" class="btn small ghost" id="lEditTop">Edit</button></div><dl class="facts">${summary.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${flagBox}<div id="leadRecLatest" style="margin-top:6px"></div></div>
          <div class="lpmid">
            <div class="card lpcard lpprog"><h3 class="secth" style="margin-top:0">Pipeline Progress</h3><div class="lwstep">${stepsHtml}</div></div>
              <div class="card lpcard" id="leadStands"><h3 class="secth" style="margin-top:0">Where this stands</h3><p class="muted">Loading…</p></div>
            <div class="lpmidrow">
              <div class="card lpcard lpnext"><h3 class="secth" style="margin-top:0">Next Action</h3>
                <p class="muted" style="margin:0 0 8px">${l.follow_up_date ? 'Due ' + esc(fmtDate(l.follow_up_date)) + '. The lead stays out of the open list until then, and a task is kept in Issues &amp; tasks.' : 'No follow-up set yet. Set a date and what to do, so the lead is picked up and a task is kept.'}</p>
                <div class="lpfu"><input type="date" id="lFu" value="${esc(l.follow_up_date || '')}" aria-label="Follow-up date"><input type="time" id="lFuTime" aria-label="Follow-up time"><select id="lFuAct" aria-label="Action">${['Call', 'Email', 'Visit', 'Text', 'Send proposal', 'Other'].map(a => `<option>${a}</option>`).join('')}</select><input id="lFuNote" placeholder="What to do next" value="${esc(l.follow_up_note || '')}" aria-label="Follow-up note" style="flex:1 1 220px"><button type="button" class="btn" id="lFuSave">Save Follow-Up</button></div>
                ${l.follow_up_date ? '<div class="lpfu2"><button type="button" class="btn ghost" id="lFuClear">Clear</button><button type="button" class="btn ghost" id="lFuDone">Complete next step</button></div>' : ''}
              </div>
              <div class="card lpcard lpownercard"><h3 class="secth" style="margin-top:0">Responsible</h3>
                <div class="lpowner"><input id="lOwner" list="lOwnerList" value="${esc(l.assigned_to || '')}" placeholder="Unassigned" aria-label="Responsible employee"><datalist id="lOwnerList"></datalist><button type="button" class="btn ghost" id="lOwnerSave">Assign</button></div>
              </div>
            </div>
          </div>
          <div class="lpside">
            <div class="card lpcard lpnotes"><h3 class="secth" style="margin-top:0">Internal Notes</h3><p class="muted" style="margin:0 0 6px">Private to the Bright Clean team.</p><textarea id="ln" placeholder="Calls, site walk notes, next steps. Only visible here." style="width:100%;min-height:90px">${esc(l.notes || '')}</textarea><button class="btn" id="lSave" type="button" style="margin-top:8px">Save note</button></div>
          </div>
        </div>
      </section>
      <section class="lppane" data-pane="activity" hidden>
        <div class="card lpcard lpact"><div class="lpheadrow"><h3 class="secth" style="margin:0">Recent Activity</h3><button type="button" class="btn small" id="lLog">+ Log Activity</button></div><p class="muted" id="leadCommsSum"></p><div id="leadComms"></div><p style="margin:8px 0 0"><a href="#" data-goto-activity>Open the full history</a></p></div>
        <div id="leadHist" class="lpcard"></div>
        ${l.email ? '<div class="card lpcard"><h3 class="secth" style="margin-top:0">Conversation</h3><div id="leadConv"><p class="muted">Loading…</p></div></div>' : ''}
        <div class="card lpcard"><h3 class="secth" style="margin-top:0">Email addresses</h3><div id="lEmails"></div></div>
          <div class="card lpcard lpins"><h3 class="secth" style="margin-top:0">Lead Insights</h3><dl class="facts"><dt>Lead Type</dt><dd>${esc(KIND_LABEL[l.kind] || l.kind || 'Not set')}</dd><dt>Property Type</dt><dd>${esc(l.property_type || l.project_type || 'Not set')}</dd>${insightRows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}<dt>AI Summary</dt><dd class="muted">Off. The AI assistant is switched off on this system.</dd></dl></div>

      </section>
      <section class="lppane" data-pane="tasks" hidden><div class="card lpcard"><h3 class="secth" style="margin-top:0">Next step</h3>${l.follow_up_date ? `<p style="margin:0 0 6px"><b>${esc(fmtDate(l.follow_up_date))}</b> · ${esc(l.follow_up_note || 'No note')}</p>` : '<p class="muted">No follow-up set yet. Set one under Next action on the Overview tab.</p>'}<h3 class="secth">Open tasks for this lead</h3><div id="leadTasksTab"><p class="muted">Loading…</p></div><p class="muted">Tasks are kept in Issues &amp; tasks.</p><button type="button" class="btn ghost" id="lGoIssues">Open Issues &amp; tasks</button></div></section>
      <section class="lppane" data-pane="files" hidden><div class="card lpcard"><h3 class="secth" style="margin-top:0">Files</h3>${files.length ? `<ul class="plain">${files.map((f, i) => `<li><button class="linklike" data-file="${i}">${esc(f.name)}</button></li>`).join('')}</ul>` : '<p class="muted">No files on this lead.</p>'}</div></section>
      <section class="lppane" data-pane="estimates" hidden><div class="card lpcard" id="leadRelated"><h3 class="secth" style="margin-top:0">Related Records</h3><p class="muted">Loading…</p></div><div class="card lpcard" id="leadEstTab"><p class="muted">Loading…</p></div></section>
      <section class="lppane" data-pane="proposals" hidden><div class="card lpcard" id="leadPropTab"><p class="muted">Loading…</p></div></section>
      <section class="lppane" data-pane="automations" hidden><div class="card lpcard lpai" id="leadAssistant"><h3 class="secth" style="margin-top:0">AI CRM Assistant</h3><h4 class="secth" style="margin:6px 0 4px;font-size:13px">Recommended Next Steps</h4><ul class="lpcheck">${checks.map(([ok, t]) => `<li><span aria-hidden="true">${ok ? '✔' : '○'}</span><span>${esc(t)}</span></li>`).join('')}</ul><button type="button" class="btn ghost" disabled title="The AI assistant is switched off on this system">Run AI Follow-Up (AI is off)</button><div id="leadAI" class="lpcard"></div></div>
        <div class="card lpcard"><h3 class="secth" style="margin-top:0">Automations</h3>
        <div id="leadAutoHost"></div>
        <div class="f"><label for="lOrigin">Came from</label><select id="lOrigin">${origins.map(([v, t]) => `<option value="${v}"${(l.origin || 'website') === v ? ' selected' : ''}>${t}</option>`).join('')}</select><span class="hint">Decides how the AI writes to them: a thank-you for people who reached out, an introduction for people we added.</span></div>
        <label class="chk" style="margin-top:8px"><input type="checkbox" id="lCb" ${l.callback_requested ? 'checked' : ''}> Call back requested (automatic calls only go to leads marked this way)</label>
      </div></section>`;
    openLeadWorkspace({ title: l.contact_name || 'Lead #' + l.id, sub: `${KIND_LABEL[l.kind] || 'Lead'} #${l.id}${l.company ? ' · ' + l.company : ''}`, head, body });
    const showTab = name => { state.leadPane = name; $$('#leadWorkspace .lppane').forEach(p => { p.hidden = p.dataset.pane !== name; }); $$('#leadWorkspace .lptab').forEach(b => b.classList.toggle('active', b.dataset.ltab === name)); };
    $$('#leadWorkspace .lptab').forEach(b => b.onclick = () => showTab(b.dataset.ltab));
    $$('#leadWorkspace [data-goto-activity]').forEach(a => a.onclick = ev => { ev.preventDefault(); showTab('activity'); });
    showTab(state.leadPane || 'overview');
    $$('#leadWorkspace [data-crm-back]').forEach(a => a.onclick = ev => { ev.preventDefault(); closeLeadWorkspace(); go('leads'); });
    $('#ls').onchange = async () => {
      // Keep what the user typed in the open record (notes, follow-up fields) when the status change rebuilds it.
      const snap = {}; $$('#drawerRoot input[id], #drawerRoot textarea[id], #drawerRoot select[id]').forEach(el => { if (el.id && el.id !== 'ls') snap[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
      try { await api(`/api/admin/leads/${l.id}`, { method: 'PATCH', json: { status: $('#ls').value } }); toast('Status saved'); loadLeads().catch(() => { }); await openLead(l.id); Object.entries(snap).forEach(([k, v]) => { const el = document.querySelector('#drawerRoot #' + CSS.escape(k)); if (!el) return; if (el.type === 'checkbox') el.checked = v; else el.value = v; }); } catch (err) { toast(err.message, true); }
    };
    $('#lPrev').onclick = () => { const pv = leadPrevId(l.id); if (pv) openLead(pv); else toast('That is the first lead in this list.'); };
    $('#lText').onclick = () => openLeadText(l);
    const lEm = $('#lEmail');
    const openEmailFromLead = async () => { let addrs = []; try { const r = await api('/api/admin/leads/' + l.id + '/emails'); addrs = [r.primary, ...((r && r.emails) || []).map(x => x.email)].filter(Boolean); } catch { /* fall back below */ } if (!addrs.length) addrs = [l.email].filter(Boolean); openLeadEmail(l.id, addrs); };
    if (lEm) lEm.onclick = openEmailFromLead;
    const lEA = $('#lEmailAddr'); if (lEA) lEA.onclick = ev => { ev.preventDefault(); openEmailFromLead(); };
    // The notice: what has happened, where it stands, what is held for a person, and the steps done so far.
    (async () => { const box = $('#leadStands'); if (!box) return; try { const s = await api('/api/admin/leads/' + l.id + '/deal-status'); box.innerHTML = `<h3 class="secth" style="margin-top:0">Where this stands: ${esc(s.stage)}</h3><p>${esc(s.summary)}</p><p><b>Next:</b> ${esc(s.next_step)}</p>${s.holds.length ? '<ul class="flagl">' + s.holds.map(h => `<li class="warn">${esc(h.reason)}</li>`).join('') + '</ul>' : ''}<ol class="mini">${s.steps.map(x => `<li>${x.done ? '✓ ' : ''}${x.current ? '<b>' + esc(x.name) + ' (now)</b>' : esc(x.name)}</li>`).join('')}</ol><p class="muted"><small>${esc(s.note)}</small></p>`; } catch (err) { box.innerHTML = '<p class="muted">' + esc(err.message) + '</p>'; } })();
    $('#lSched').onclick = () => { showTab('overview'); const f = $('#lFu'); if (f) { f.scrollIntoView({ block: 'center' }); f.focus(); } };
    const goIssues = $('#lGoIssues'); if (goIssues) goIssues.onclick = () => { closeLeadWorkspace(); go('issues'); };
    $$('[data-file]').forEach(b => b.onclick = () => downloadFile(files[b.dataset.file]));
    renderLeadAI(l);
    api('/api/admin/users').then(j => { const dl = $('#lOwnerList'); if (dl) dl.innerHTML = (j.users || []).map(u => `<option value="${esc(u.email)}"></option>`).join(''); }).catch(() => {});
    if ($('#lOwnerSave')) $('#lOwnerSave').onclick = async () => { try { await api(`/api/admin/leads/${l.id}/assign`, { method: 'POST', json: { assigned_to: $('#lOwner').value.trim() } }); toast('Responsible person saved'); openLead(l.id); } catch (e) { toast(e.message, true); } };
    if ($('#lNext')) $('#lNext').onclick = () => { const nx = leadNextId(l.id); if (nx) openLead(nx); else toast('That is the last lead in this list.'); };
    if ($('#lEditTop')) $('#lEditTop').onclick = () => { const e = $('#lEdit'); if (e) e.click(); };
    if ($('#lLog')) $('#lLog').onclick = () => { showTab('activity'); const f = $('#lhSummary'); if (f) { f.scrollIntoView({ block: 'center' }); f.focus(); } };
    if ($('#lEdit')) $('#lEdit').onclick = () => openForm({ title: 'Edit lead details', sub: `${KIND_LABEL[l.kind] || 'Lead'} #${l.id}`,
      defs: [{ name: 'contact_name', label: 'Contact name' }, { name: 'company', label: 'Company' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone' },
        { name: 'project_name', label: 'Project name' }, { name: 'project_type', label: 'Project type' }, { name: 'service', label: 'Service' }, { name: 'address', label: 'Address', wide: true },
        { name: 'square_footage', label: 'Square footage' }, { name: 'bid_due_date', label: 'Bid due date', type: 'date' }, { name: 'start_date', label: 'Start date', type: 'date' }, { name: 'frequency', label: 'Frequency' },
        { name: 'property_type', label: 'Property type', type: 'select', options: ['', 'Single-family home', 'Multi-family building', 'Office space', 'Other commercial'] }, { name: 'dwelling_units', label: 'Dwelling units', type: 'number' }, { name: 'offices', label: 'Offices', type: 'number' }, { name: 'office_rooms', label: 'Office rooms', type: 'number' }, { name: 'rooms', label: 'Rooms', type: 'number' }, { name: 'bathrooms', label: 'Bathrooms', type: 'number' },
        { name: 'details', label: 'Details', type: 'textarea', wide: true }],
      values: { contact_name: l.contact_name || '', company: l.company || '', email: l.email || '', phone: l.phone || '', project_name: l.project_name || '', project_type: l.project_type || '', service: l.service || '', address: l.address || '', square_footage: l.square_footage || '', bid_due_date: l.bid_due_date || '', start_date: l.start_date || '', frequency: l.frequency || '', property_type: l.property_type || '', dwelling_units: l.dwelling_units || 0, offices: l.offices || 0, office_rooms: l.office_rooms || 0, rooms: l.rooms || 0, bathrooms: l.bathrooms || 0, details: l.details || '' },
      submit: f => api('/api/admin/leads/' + l.id, { method: 'PATCH', json: f }), after: () => { toast('Lead updated'); openLead(l.id); } });
    $('#lSave').onclick = async () => {
      try {
        await api('/api/admin/leads/' + l.id, { method: 'PATCH', json: { status: $('#ls').value, notes: $('#ln').value, origin: $('#lOrigin').value } });
        toast('Lead saved'); openLead(l.id);
      } catch (err) { toast(err.message, true); }
    };
    if ($('#lQuote')) $('#lQuote').onclick = () => { closeDrawer(); openEstimator(null, l); };
    if ($('#lCb')) $('#lCb').onchange = async () => { try { await api(`/api/admin/leads/${l.id}/callback-request`, { method: 'POST', json: { requested: $('#lCb').checked } }); toast($('#lCb').checked ? 'Marked: call back requested' : 'Cleared call back request'); } catch (err) { toast(err.message, true); } };
    if ($('#lConvert')) $('#lConvert').onclick = async () => {
      if (!confirm('Convert this lead into a customer? The customer keeps this lead’s details, and quotes can be built from it.')) return;
      try { const r = await api(`/api/admin/leads/${l.id}/convert`, { method: 'POST' }); toast('Converted to a customer'); closeDrawer(); await refreshNewCount(); go('customers'); setTimeout(() => openCustomerPage(r.customer_id), 350); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#lOpenCust')) $('#lOpenCust').onclick = () => { closeDrawer(); go('customers'); setTimeout(() => openCustomerPage(l.customer_id), 350); };
    loadLeadEmails(l.id);
    $('#lFuSave').onclick = async () => {
      const d = $('#lFu').value;
      if (!d) { toast('Choose a follow-up date', true); return; }
      const act = $('#lFuAct').value, extra = $('#lFuNote').value.trim(), tm = ($('#lFuTime') && $('#lFuTime').value) || '';
      try {
        // The follow-up keeps its date; a chosen time is written into the note so staff see it with the task.
        await api(`/api/admin/leads/${l.id}/follow-up`, { method: 'POST', json: { date: d, note: (act + (tm ? ' at ' + tm : '')) + (extra ? ': ' + extra : '') } });
        // The scheduled lead leaves the queue, so the next open lead comes up automatically.
        const nx = leadNextId(l.id);
        leadQueue = leadQueue.filter(x => x !== l.id);
        if (nx) { toast('Follow-up saved. Next lead.'); openLead(nx); }
        else { toast('Follow-up saved. No more leads in this list.'); closeLeadWorkspace(); }
      }
      catch (err) { toast(err.message, true); }
    };
    if ($('#lFuDone')) $('#lFuDone').onclick = () => openForm({ title: 'Complete this next step', sub: 'The note is kept with the lead and in its history.', defs: [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }],
      submit: f => api(`/api/admin/leads/${l.id}/work`, { method: 'POST', json: { action: 'complete', ...f } }),
      after: () => { toast('Next step completed'); closeDrawer(); load(state.view); } });
    if ($('#lFuClear')) $('#lFuClear').onclick = async () => {
      if (!confirm('Clear this follow-up? The lead will no longer show it as due.')) return;
      try { await api(`/api/admin/leads/${l.id}/follow-up`, { method: 'DELETE' }); toast('Follow-up cleared'); closeDrawer(); load(state.view); }
      catch (err) { toast(err.message, true); }
    };
    // Only owners and managers can delete (the server enforces it too). Other roles do not see the button.
    if (!['owner', 'manager'].includes(state.me && state.me.role)) { const d = $('#lDel'); if (d) d.remove(); }
    $('#lDel') && ($('#lDel').onclick = async () => {
      if (!confirm(`Delete this lead from ${l.contact_name || 'this contact'}? Attachments are deleted too. This can’t be undone.`)) return;
      try { await api('/api/admin/leads/' + l.id, { method: 'DELETE' }); toast('Lead deleted'); closeDrawer(); load(state.view); }
      catch (err) { toast('Could not delete this lead: ' + (err.message || 'unknown error'), true); }
    });
    markBounced();
  }

  async function downloadFile(f) {
    try {
      const r = await fetch(f.url, { headers: { 'X-BC-CSRF': '1' } });
      if (!r.ok) throw new Error('File not available');
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = f.name || 'attachment';
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (err) { toast(err.message, true); }
  }

  $('#exportCsv').addEventListener('click', () => {
    const k = state.leadKind;
    const rows = state.leads.filter(l => inKind(l, k));
    const cols = ['id', 'created_at', 'kind', 'status', 'contact_name', 'company', 'email', 'phone', 'project_name', 'project_type', 'service', 'address', 'square_footage', 'bid_due_date', 'start_date', 'frequency', 'details', 'notes'];
    const q = v => '"' + csvText(v) + '"';
    const blob = new Blob([[cols.join(','), ...rows.map(r => cols.map(c => q(r[c])).join(','))].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `bright-clean-${{ bid: 'bid-requests', inquiry: 'contact-messages', career: 'job-applications' }[k]}-${todayISO()}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  // ---------- Customers ----------
  $('#custSearch').addEventListener('input', () => renderCustomers());
  async function loadCustomers() {
    state.customers = (await api('/api/admin/customers')).customers || [];
    if (cp.id && !state.customers.some(c => c.id === cp.id)) cp.id = null;
    if (!cp.id && state.customers.length && innerWidth > 1100) cp.id = state.customers[0].id;
    renderCustomers();
    if (cp.id) await loadCustomerPage();
  }
  $('#custStatus').addEventListener('change', () => renderCustomers());
  $('#custSort').addEventListener('change', () => renderCustomers());
  function renderCustomers() {
    const q = $('#custSearch').value.trim().toLowerCase(), st = $('#custStatus').value, so = $('#custSort').value;
    let rows = state.customers.filter(c => (!q || [c.company, c.name, c.email, c.phone, c.notes].join(' ').toLowerCase().includes(q)) && (!st || (c.status || 'Active') === st));
    rows = rows.slice().sort((a, b) => so === 'name' ? String(a.company || a.name).localeCompare(String(b.company || b.name)) : so === 'balance' ? ((b.billed || 0) - (b.paid || 0)) - ((a.billed || 0) - (a.paid || 0)) : String(b.updated_at).localeCompare(String(a.updated_at)));
    $('#custCount').textContent = `${rows.length} of ${state.customers.length}`;
    const tone = s => ({ Active: 'green', Prospect: 'amber', Inactive: 'navy' }[s] || 'navy');
    $('#custRows').innerHTML = rows.length ? rows.map(c => `<button type="button" role="listitem" class="crow${c.id === cp.id ? ' on' : ''}" data-cust="${c.id}"><span class="chip ${tone(c.status || 'Active')}">${ic('customers')}</span><span style="min-width:0"><b>${esc(c.company || c.name || c.email)}</b><small>${esc(c.company && c.name ? c.name : c.email || '')}</small></span>${badge(c.status || 'Active')}<span class="chev">${ic('chev')}</span></button>`).join('')
      : `<p class="empty">${q || st ? 'No customers match.' : 'Customers are added automatically from bid requests, inquiries and estimates, or click “New customer”.'}</p>`;
    $$('#custRows [data-cust]').forEach(r => r.onclick = () => openCustomerPage(Number(r.dataset.cust)));
  }
  $('#custAdd').addEventListener('click', () => openCustomer(null));
  // ---------- Customer profile page (full CRM workspace) ----------
  const cp = { id: Number(sessionStorage.getItem('bc_cust')) || null, tab: 'overview', d: null };
  // One way to reach a customer profile from any screen. The button carries the customer id when the record has one,
  // otherwise the company, email and name, which are matched against the customer list when clicked.
  const custBtn = (c, label, cls = 'linklike') => {
    const m = { company: (c && c.company) || '', email: (c && c.email) || '', name: (c && (c.customer_name || c.name)) || '' };
    const id = (c && c.customer_id) || '';
    return `<button type="button" class="${cls}" data-open-cust="${esc(id)}" data-cust-match="${esc(JSON.stringify(m))}">${esc(label || m.company || m.name || 'Customer profile')}</button>`;
  };
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-open-cust]'); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    if (!leaveContract()) return; // unsaved contract edits: stay put
    let id = Number(b.dataset.openCust) || null;
    if (!id) {
      const m = JSON.parse(b.dataset.custMatch || '{}'), low = v => String(v || '').trim().toLowerCase();
      let list = []; try { list = (await api('/api/admin/customers')).customers || []; } catch { /* handled below */ }
      const hit = list.find(c => (low(m.email) && low(c.email) === low(m.email)) || (low(m.company) && low(c.company) === low(m.company)) || (low(m.name) && low(c.name) === low(m.name)));
      id = hit ? hit.id : null;
    }
    if (!id) return toast('No customer record matches yet. Add the customer under Customers first.', true);
    closeDrawer();
    go('customers'); setTimeout(() => openCustomerPage(id), 350);
  }, true);
  // Special-handling pop-up: shown each time a customer profile is opened from a click (not on later refreshes).
  function showSpecialHandling(d) {
    const notes = (d.notes || []).filter(n => n.pinned || n.category === 'Special handling');
    document.getElementById('specialHandlingPop')?.remove();
    if (!notes.length) return;
    const wrap = document.createElement('div');
    wrap.id = 'specialHandlingPop'; wrap.className = 'callPopup';
    const who = esc((d.customer && (d.customer.company || d.customer.name)) || 'Customer');
    wrap.innerHTML = `<div class="callPopupCard" role="dialog" aria-label="Special handling"><div class="callPopupHead"><button class="btn small ghost" type="button" id="spHandleClose">Close</button></div><h3>Special handling: ${who}</h3><p class="muted">Read before you contact or visit this customer.</p>${notes.map(n => `<div class="card" style="margin:8px 0"><span class="badge amber">${esc(n.category)}</span><p style="white-space:pre-wrap;margin:6px 0 0">${esc(n.body)}</p><small class="muted">${esc(n.author || '')}</small></div>`).join('')}</div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#spHandleClose').onclick = close;
    wrap.onclick = e => { if (e.target === wrap) close(); };
  }
  function openCustomerPage(id) { cp.id = id; cp.tab = 'overview'; cp.showSpecial = true; sessionStorage.setItem('bc_cust', id); if (state.view !== 'customers') go('customers'); else { renderCustomers(); loadCustomerPage(); } }
  async function loadCustomerPage() {
    if (!cp.id) return;
    const seq = loadCustomerPage.seq = (loadCustomerPage.seq || 0) + 1, id = cp.id;
    // Take the one-time pop-up request now, so an inspector view (which returns early) cannot leave it pending.
    const showSpecial = !!cp.showSpecial; cp.showSpecial = false;
    // Inspectors get the site details they need for a visit (contacts, properties, projects). Sales, money and notes stay with the office.
    if (state.me && state.me.role === 'inspector') {
      try {
        const [lst, l] = await Promise.all([api('/api/admin/customers'), api(`/api/admin/customers/${id}/links`)]);
        if (seq !== loadCustomerPage.seq || id !== cp.id) return;
        const cust = (lst.customers || []).find(x => x.id === Number(id)) || {};
        const rows = (xs, f) => xs.length ? xs.map(f).join('') : '<li class="muted">None on file</li>';
        $('#custPage').innerHTML = `<div class="card"><h2 style="margin-top:0">${esc(cust.company || cust.name || 'Customer')}</h2><p class="muted">Site details for an inspection. Pricing, invoices and sales notes are not shown.</p>
          <h3 class="secth">Contacts</h3><ul class="plain">${rows(l.contacts || [], k => `<li>${esc(k.name || '')}${k.is_primary ? ' <small class="muted">(primary)</small>' : ''} · ${esc(k.phone || '')} ${esc(k.email || '')}</li>`)}</ul>
          <h3 class="secth">Properties</h3><ul class="plain">${rows(l.properties || [], x => `<li>${esc(x.name || '')} · ${esc(x.address || '')} <small class="muted">${esc(x.status || '')}</small></li>`)}</ul>
          <h3 class="secth">Projects</h3><ul class="plain">${rows(l.projects || [], p => `<li>${esc(p.name || 'Project #' + p.id)} <small class="muted">${esc(p.status || '')}</small></li>`)}</ul><div id="inspSiteQc"></div></div>`;
        // This customer's inspections, and a way to start a new one with the customer already chosen.
        const dash = await api('/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01');
        if (seq !== loadCustomerPage.seq || id !== cp.id) return;
        const mine = (dash.inspections || []).filter(x => Number(x.customer_id) === Number(id));
        $('#inspSiteQc').innerHTML = `<h3 class="secth">Inspections</h3><p><button class="btn" type="button" id="inspStart">Start inspection</button></p><ul class="plain">${rows(mine, x => `<li><button class="linklike" type="button" data-insp="${x.id}">${esc(x.area || 'Inspection')} · ${esc(x.date || '')}</button> <small class="muted">${esc(x.status || '')}${x.score != null ? ' · ' + x.score + '%' : ''}</small></li>`)}</ul>`;
        $('#inspStart').onclick = () => newInspection({ customer_id: Number(id) });
        $$('#inspSiteQc [data-insp]').forEach(b => b.onclick = () => showInspection(Number(b.dataset.insp)));
      } catch (e) { if (seq === loadCustomerPage.seq && id === cp.id) $('#custPage').innerHTML = `<p class="empty">${esc(e.message)}</p>`; }
      return;
    }
    let d; try { d = await api(`/api/admin/customers/${id}/profile`); } catch (e) { if (seq === loadCustomerPage.seq && id === cp.id) $('#custPage').innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
    // Ignore a slow reply for a customer the user has already left.
    if (seq !== loadCustomerPage.seq || id !== cp.id) return;
    cp.d = d;
    renderCustomerPage();
    if (showSpecial) showSpecialHandling(d);
  }
  const TABS = [['overview', 'Overview'], ['contacts', 'Contacts'], ['properties', 'Properties'], ['notes', 'Notes'], ['calls', 'Calls'], ['emails', 'Emails'], ['comms', 'Communication'], ['issues', 'Issues'], ['estimates', 'Estimates'], ['proposals', 'Proposals'], ['contracts', 'Contracts'], ['projects', 'Projects'], ['invoices', 'Invoices'], ['documents', 'Documents'], ['activity', 'Activity']];
  function renderCustomerPage() {
    const d = cp.d, c = d.customer, f = d.financials, pc = d.contacts.find(x => x.is_primary) || d.contacts[0] || {};
    const cnt = { contacts: d.contacts.length, properties: d.properties.length, notes: d.notes.length, calls: d.calls.length, emails: d.emails.length, issues: d.issues.length, estimates: d.estimates.length, proposals: d.proposals.length, contracts: d.contracts.length, projects: d.projects.length, invoices: d.invoices.length, documents: d.documents.length };
    const TI = { overview: 'overview', contacts: 'user', properties: 'customers', notes: 'note', calls: 'calls', emails: 'emails', comms: 'calls', issues: 'issues', estimates: 'proposals', proposals: 'proposals', contracts: 'contracts', projects: 'projects', invoices: 'invoices', documents: 'documents', activity: 'activity' };
    $('#custPage').innerHTML = `
      <div class="card cphero"><div class="bimg">${ic('customers')}</div>
        <div style="min-width:0;flex:1"><h1>${esc(c.company || c.name || c.email)} ${badge((c.status || 'Active') + ' customer')}</h1><div class="sub">${esc([c.customer_type, c.industry].filter(Boolean).join(' · ') || 'Commercial cleaning customer')}</div>
          <div class="cpmeta2"><div><span class="chip blue">${ic('user')}</span><div><span>Primary contact</span><b>${esc(pc.name || '—')}</b></div></div><div><span class="chip blue">${ic('calls')}</span><div><span>Phone</span><b>${pc.phone || c.phone ? `<span>${esc(pc.phone || c.phone)}</span> <button type="button" class="btn small ghost" data-dial="${esc(pc.phone || c.phone)}" data-cust="${c.id}" data-name="${esc(pc.name || c.company || c.name || '')}">📞 Call</button>` : '—'}</b></div></div><div><span class="chip blue">${ic('emails')}</span><div><span>Email</span><b>${esc(pc.email || c.email || '—')}</b></div></div><div><span class="chip blue">${ic('pin')}</span><div><span>Address</span><b>${esc(c.address || '—')}</b></div></div><div><span class="chip blue">${ic('cal')}</span><div><span>Customer since</span><b>${fmtDate(c.created_at)}</b></div></div></div></div>
        <div class="cpbtns"><button class="btn" id="cpActBtn" aria-haspopup="true" aria-expanded="false">${ic('gear')} Actions ▾</button><button class="btn ghost" data-a="call">${ic('calls')} Log call</button><button class="btn ghost" data-a="note">${ic('note')} New note</button><button class="btn ghost" data-a="edit">${ic('edit')} Edit customer</button>
          <div class="menu" id="cpMenu" hidden><button data-a="note">${ic('note')} New note</button><button data-a="call">${ic('calls')} Log call</button><button data-a="email">${ic('emails')} Send email</button>${['supervisor', 'inspector'].includes(d.role) ? '' : '<button data-a="estimate">' + ic('proposals') + ' Create estimate</button><button data-a="proposal">' + ic('send') + ' Create proposal</button>'}<button data-a="issue">${ic('issues')} Create issue</button>${d.role === 'owner' ? `<button data-a="remove" class="danger">${ic('trash')} Remove customer</button>` : ''}</div></div></div>
      <div class="fin2">${kt('proposals', 'purple', 'Estimates', money(f.estimates.value), `${f.estimates.count} draft`)}${kt('proposals', 'blue', 'Proposals', money(f.proposals_out.value), `${f.proposals_out.count} awaiting reply`)}${kt('check', 'green', 'Approved proposals', money(f.approved.value), `${f.approved.count} · not revenue`)}${kt('contracts', 'purple', 'Contract value', money(f.contracts_signed.value), `${f.contracts_signed.count} signed${f.contracts_unsigned.count ? ` · ${f.contracts_unsigned.count} unsigned` : ''}`)}${f.invoiced ? kt('invoices', 'blue', 'Invoiced', money(f.invoiced.value), `${f.invoiced.count} invoices`) + kt('money', 'teal', 'Collected', money(f.collected.value), `${f.collected.count} payments`) + kt('clock', 'red', 'Outstanding', money(f.outstanding.value), `${f.outstanding.count} open`) : ''}</div>
      <div class="ctabs2 ctabs" role="tablist">${TABS.map(([k, l]) => `<button role="tab" data-t="${k}" class="${cp.tab === k ? 'on' : ''}" aria-selected="${cp.tab === k}">${ic(TI[k])}<span>${l}${cnt[k] != null ? ` (${cnt[k]})` : ''}</span></button>`).join('')}</div>
      <div id="cpBody"></div>`;
    $('#cpActBtn').onclick = e => { e.stopPropagation(); const m = $('#cpMenu'); m.hidden = !m.hidden; $('#cpActBtn').setAttribute('aria-expanded', String(!m.hidden)); };
    document.addEventListener('click', () => { const m = $('#cpMenu'); if (m) m.hidden = true; }, { once: true });
    $$('#custPage .ctabs button').forEach(b => b.onclick = () => { cp.tab = b.dataset.t; renderCustomerPage(); });
    $$('#custPage [data-a]').forEach(b => b.onclick = () => custAction(b.dataset.a));
    renderCustTab();
  }
  const rowsOr = (rows, cols, empty) => rows.length ? `<div class="tablewrap"><table class="t"><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : `<p class="empty">${empty}</p>`;
  function renderCustTab() {
    const d = cp.d, c = d.customer, B = $('#cpBody'), t = cp.tab, o = d.options;
    const recLink = (type, id, label) => `<button class="linklike" data-rec="${type}:${id}">${esc(label)}</button>`;
    if (t === 'overview') {
      const openIss = d.issues.filter(i => !['Resolved', 'Closed'].includes(i.status));
      // Next action: one date, one type, an owner and a note. Completing it asks what was done and keeps that in the log.
      const cNa = c.next_action_date ? `<p style="margin:4px 0"><b>Due ${esc(fmtDate(c.next_action_date))}</b> · ${esc(c.next_action_type || 'Other')}${c.next_action_owner ? ' · ' + esc(c.next_action_owner) : ' · nobody assigned'}${c.next_action_note ? '<br><span class="muted">' + esc(c.next_action_note) + '</span>' : ''}</p><p style="margin:6px 0 0"><button class="btn small" id="cuNaDone" type="button">Complete</button> <button class="btn small ghost" id="cuNaClear" type="button">Clear</button></p>`
        : '<p class="muted" style="margin:0 0 8px">Nothing is set. Set a date and what to do, so the customer is picked up.</p>';
      const naCard = `<div class="card"><h2>${ic('calls')} Next action</h2>${cNa}<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px"><input type="date" id="cuNaDate" value="${esc(c.next_action_date || '')}" aria-label="Next action date"><select id="cuNaType" aria-label="Next action type">${['Call', 'Email', 'Visit', 'Send proposal', 'Follow up', 'Other'].map(t => `<option${(c.next_action_type || 'Other') === t ? ' selected' : ''}>${t}</option>`).join('')}</select><input id="cuNaOwner" value="${esc(c.next_action_owner || '')}" placeholder="Who (name or email)" aria-label="Next action owner" list="cuNaOwners"><datalist id="cuNaOwners"></datalist><input id="cuNaNote" value="${esc(c.next_action_note || '')}" placeholder="What to do" aria-label="Next action note" style="flex:1;min-width:180px"><button class="btn" id="cuNaSave" type="button">Save next action</button></div></div>`;
      const ACT = { call: ['calls', 'blue'], email: ['emails', 'teal'], note: ['note', 'amber'] };
      B.innerHTML = `<div class="ov3"><div>
          ${naCard}
          <div class="card"><h2>${ic('user')} Customer details</h2><dl class="stat">${[['Company', c.company], ['Customer type', c.customer_type], ['Status', c.status], ['Industry', c.industry], ['Account owner', c.account_owner], ['Source', c.source], ['Tax ID / EIN', c.tax_id]].map(([k, v]) => `<dt>${k}</dt><dd>${k === 'Status' ? badge(v || 'Active') : esc(v == null || v === '' ? '—' : v)}</dd>`).join('')}</dl></div>
          <div class="card"><h2>${ic('pin')} Service areas / properties (${d.properties.length}) <button class="linklike more" data-gotab="properties">+ Add property</button></h2>${d.properties.length ? '<ul class="prop">' + d.properties.slice(0, 4).map(p => `<li><span class="chip navy">${ic('customers')}</span><span style="min-width:0;flex:1"><b>${esc(p.name)}</b><small class="muted" style="display:block">${esc(p.address || '')}</small></span>${badge(p.status)}</li>`).join('') + '</ul>' : '<p class="empty">No properties yet.</p>'}</div></div>
        <div><div class="card"><h2>${ic('activity')} Recent activity <button class="linklike more" data-gotab="activity">View all</button></h2>${d.communications.length || d.activity.length ? '<div class="tl">' + [...d.communications.slice(0, 4).map(x => ({ i: (ACT[x.type] || ['activity', 'navy']), t: x.title, s: x.text, at: x.at })), ...d.activity.slice(0, 2).map(a => ({ i: ['check', 'green'], t: `${a.action} ${a.entity}`, s: a.details || '', at: a.created_at }))].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 5).map(x => `<div class="tl-row"><span class="tl-icon">${ic(x.i[0])}</span><div class="tl-body"><div><b>${esc(x.t)}</b></div><div class="muted tl-detail">${esc(String(x.s).slice(0, 110))}</div></div><time class="tl-when">${esc(fmtWhen(x.at))}</time></div>`).join('') + '</div>' : '<p class="empty">No activity yet.</p>'}</div>
          ${(d.lead_history || []).length ? `<div class="card"><h2>${ic('activity')} Lead history before conversion</h2>${d.lead_history.map(h => `<p class="mini" style="margin:6px 0"><b>Lead #${h.lead.id}</b>${h.lead.last_worked_by ? ' · last worked by ' + esc(h.lead.last_worked_by) : ' · no work recorded'}</p><ul class="mini">${h.entries.slice(-8).map(e => `<li>${esc(e.summary)} <small class="muted">${esc(fmtWhen(e.created_at))} · ${esc(e.actor || '')}</small></li>`).join('')}</ul>`).join('')}</div>` : ''}
          <div class="card"><h2>${ic('scopes')} Quick actions</h2><div class="qa6"><button class="b" data-a="note">${ic('note')} New note</button><button class="b" data-a="call">${ic('calls')} Log call</button><button class="b" data-a="email">${ic('emails')} Send email</button>${['supervisor', 'inspector'].includes(d.role) ? '' : '<button class="g" data-a="estimate">' + ic('proposals') + ' Create estimate</button><button class="p" data-a="proposal">' + ic('send') + ' Create proposal</button>'}<button class="r" data-a="issue">${ic('issues')} Create issue</button></div></div></div>
        <div><div class="card"><h2>${ic('emails')} Communication summary</h2><div class="comm3">${kt('calls', 'green', 'Calls', d.calls.length)}${kt('emails', 'blue', 'Emails', d.emails.length)}${kt('note', 'amber', 'Notes', d.notes.length)}</div></div>
          <div class="card"><h2>${ic('issues')} Open issues / complaints (${openIss.length}) <button class="linklike more" data-gotab="issues">View all</button></h2>${openIss.length ? '<ul class="mini">' + openIss.slice(0, 3).map(i => `<li><b>${esc(i.title)}</b> ${badge(i.priority)} ${badge(i.status)}<br><small class="muted">Assigned to ${esc(i.assigned_to || 'nobody yet')}${i.due_date ? ' · due ' + fmtDate(i.due_date) : ''}</small></li>`).join('') + '</ul>' : '<p class="empty">No open issues.</p>'}</div>
          <div class="card"><h2>${ic('projects')} Current projects (${d.projects.length}) <button class="linklike more" data-gotab="projects">View all</button></h2>${d.projects.length ? '<ul class="prop">' + d.projects.slice(0, 3).map(p => `<li><span class="chip blue">${ic('projects')}</span><span style="min-width:0;flex:1">${recLink('projects', p.id, p.name || 'Project #' + p.id)}<small class="muted" style="display:block">${esc(p.site_address || '')}${p.due_date ? ' · target ' + fmtDate(p.due_date) : ''}</small><span class="cl-bar" style="width:${Math.max(3, Number(p.progress) || 0)}%;display:block;margin-top:6px"></span></span>${badge(p.status)}</li>`).join('') + '</ul>' : '<p class="empty">No projects.</p>'}</div></div></div>`;
      $$('#cpBody [data-gotab]').forEach(b => b.onclick = () => { cp.tab = b.dataset.gotab; renderCustomerPage(); });
      $$('#cpBody [data-a]').forEach(b => b.onclick = () => custAction(b.dataset.a));
      bindOpeners(B);
      api('/api/admin/users').then(j => { const dl = $('#cuNaOwners'); if (dl) dl.innerHTML = (j.users || []).map(u => `<option value="${esc(u.email)}"></option>`).join(''); }).catch(() => {});
      if ($('#cuNaSave')) $('#cuNaSave').onclick = async () => {
        const date = $('#cuNaDate').value;
        if (!date) return toast('Choose a date for the next action.', true);
        try { await api(`/api/admin/customers/${c.id}/next-action`, { method: 'POST', json: { date, type: $('#cuNaType').value, owner: $('#cuNaOwner').value.trim(), note: $('#cuNaNote').value.trim() } }); toast('Next action saved'); loadCustomerPage(); }
        catch (e) { toast(e.message, true); }
      };
      if ($('#cuNaDone')) $('#cuNaDone').onclick = () => openForm({ title: 'Complete this next action', sub: 'The note is kept in the customer log.', defs: [{ name: 'note', label: 'What was done', type: 'textarea', wide: true }],
        submit: f => api(`/api/admin/customers/${c.id}/next-action/complete`, { method: 'POST', json: { note: f.note } }),
        after: () => { toast('Next action completed'); loadCustomerPage(); } });
      if ($('#cuNaClear')) $('#cuNaClear').onclick = async () => {
        if (!confirm('Clear the next action?')) return;
        try { await api(`/api/admin/customers/${c.id}/next-action`, { method: 'DELETE' }); toast('Next action cleared'); loadCustomerPage(); }
        catch (e) { toast(e.message, true); }
      };
    } else if (t === 'contacts') {
      B.innerHTML = `<div class="card"><h2>Contacts</h2><form class="inl" id="ctForm"><div><label>Name *</label><input name="name" required></div><div><label>Title</label><input name="title"></div><div><label>Email</label><input name="email" type="email"></div><div><label>Phone</label><input name="phone"></div><div><label class="chk"><input type="checkbox" name="is_primary"> Primary contact</label></div><div><label class="chk"><input type="checkbox" name="can_sign"> Can sign contracts</label></div><div class="wide"><button class="btn">Save contact</button></div></form>
        ${rowsOr(d.contacts.map(k => `<tr><td><b>${esc(k.name)}</b>${k.is_primary ? ' <span class="badge green">Primary</span>' : ''}${k.can_sign ? ' <span class="badge blue">Signer</span>' : ''}<small>${esc(k.title || '')}</small></td><td>${esc(k.email || '—')}</td><td>${esc(k.phone || '—')}</td><td><button class="btn small ghost" data-ctedit="${k.id}">Edit</button> ${k.is_primary ? '' : `<button class="btn small ghost" data-prim="${k.id}">Make primary</button> <button class="btn small danger" data-rmct="${k.id}">Remove</button>`}</td></tr>`), ['Name', 'Email', 'Phone', ''], 'No contacts yet.')}</div>`;
      $('#ctForm').onsubmit = async e => { e.preventDefault(); if (e.target.dataset.busy) return; e.target.dataset.busy = '1'; try { const b = formObj(e.target); b.is_primary = e.target.elements.is_primary.checked; b.can_sign = e.target.elements.can_sign.checked; await api(`/api/admin/customers/${c.id}/contacts`, { method: 'POST', json: b }); toast('Contact saved'); loadCustomerPage(); } catch (err) { toast(err.message, true); } finally { delete e.target.dataset.busy; } };
      $$('[data-ctedit]').forEach(b => b.onclick = () => {
        const k = d.contacts.find(x => String(x.id) === b.dataset.ctedit);
        if (!k) return;
        openForm({ title: 'Edit contact', sub: esc(c.company || c.name || ''),
          defs: [{ name: 'name', label: 'Name' }, { name: 'title', label: 'Title' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone' },
            { name: 'is_primary', label: 'Primary contact', type: 'checkbox' }, { name: 'can_sign', label: 'Can sign contracts', type: 'checkbox' }],
          values: { name: k.name || '', title: k.title || '', email: k.email || '', phone: k.phone || '', is_primary: !!k.is_primary, can_sign: !!k.can_sign },
          submit: f => api(`/api/admin/customers/${c.id}/contacts/${k.id}`, { method: 'PATCH', json: { name: f.name, title: f.title || '', email: f.email || '', phone: f.phone || '', is_primary: !!f.is_primary, can_sign: !!f.can_sign } }),
          after: () => { toast('Contact updated'); loadCustomerPage(); } });
      });
      $$('[data-prim]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/customers/${c.id}/contacts/${b.dataset.prim}`, { method: 'PATCH', json: { is_primary: true } }); toast('Primary contact updated'); loadCustomerPage(); } catch (err) { toast(err.message, true); } });
      $$('[data-rmct]').forEach(b => b.onclick = async () => { if (!confirm('Remove this contact?')) return; try { await api(`/api/admin/customers/${c.id}/contacts/${b.dataset.rmct}`, { method: 'DELETE' }); toast('Contact removed'); loadCustomerPage(); } catch (err) { toast(err.message, true); } });
    } else if (t === 'properties') {
      B.innerHTML = `<div class="card"><h2>Properties &amp; service locations</h2><form class="inl" id="prForm"><div><label>Name *</label><input name="name" placeholder="Main Campus – Bldg B" required></div><div><label>Type</label><select name="property_type">${o.property_types.map(x => `<option>${x}</option>`).join('')}</select></div><div><label>Address</label><input name="address"></div><div><label>Units</label><input name="units" inputmode="numeric"></div><div><label>Square feet</label><input name="square_feet" inputmode="decimal"></div><div class="wide"><label>Access instructions (internal)</label><textarea name="access_notes" rows="2" placeholder="Gate code, parking, key pickup, contact on site"></textarea></div><div class="wide"><button class="btn">Save property</button> <button type="button" class="btn ghost" id="prCancel" hidden>Cancel</button></div></form>
        ${rowsOr(d.properties.map(p => `<tr class="click" data-prop="${p.id}"><td><b>${esc(p.name)}</b><small>${esc(p.property_type || '')}</small></td><td>${esc(p.address || '—')}</td><td>${p.units ?? '—'} units · ${p.square_feet ? Number(p.square_feet).toLocaleString() + ' SF' : '— SF'}</td><td><small>${esc(p.access_notes || '')}</small></td><td>${badge(p.status)} <button class="btn small ghost" data-pedit="${p.id}" type="button">Edit</button> <button class="btn small ghost" data-pst="${p.id}" data-to="${p.status === 'Active' ? 'Inactive' : 'Active'}">${p.status === 'Active' ? 'Deactivate' : 'Activate'}</button></td></tr>`), ['Property', 'Address', 'Size', 'Access', 'Status'], 'No properties yet.')}</div><div id="propDetail"></div>`;
      // One property in full: projects, units, photos, inspections and unit requests. Opening a project goes to it.
      const showProperty = async pid => {
        const box = $('#propDetail'); if (!box) return;
        box.innerHTML = '<p class="muted" style="margin-top:14px">Loading the property…</p>';
        let pd; try { pd = await api(`/api/admin/customers/${c.id}/properties/${pid}`); } catch (err) { box.innerHTML = `<p class="msg err">${esc(err.message)}</p>`; return; }
        const pr = pd.property;
        box.innerHTML = `<div class="card" style="margin-top:14px"><h2>${esc(pr.name)}</h2><p class="muted">${esc(pr.address || 'No address')}${pr.property_type ? ' · ' + esc(pr.property_type) : ''}</p>
          <h3 class="secth">Projects (${pd.projects.length})</h3>${rowsOr(pd.projects.map(x => `<tr class="click" data-openproj="${x.id}"><td><b>${esc(x.name)}</b></td><td>${badge(x.status)}</td><td>${Math.round(Number(x.progress) || 0)}%</td></tr>`), ['Project', 'Status', 'Progress'], 'No projects at this property yet.')}
          <h3 class="secth">Units (${pd.units.length})</h3>${rowsOr(pd.units.map(u => `<tr><td><b>${esc(u.unit_type || 'Unit')} ${esc(u.unit_number)}</b></td><td>${esc([u.building, floorTxt(u.floor), u.area, u.room].filter(Boolean).join(' · ') || '—')}</td><td>${esc(u.unit_detail || '')}</td></tr>`), ['Unit', 'Location', 'Detail'], 'No units on this property yet.')}
          <h3 class="secth">Photos (${pd.photos.length})</h3>${pd.photos.length ? pd.photos.map(x => `<div style="font-size:13px;margin:3px 0"><button class="linklike" data-pph="${x.id}">${esc(x.title || x.file_name || 'Photo')}</button> <small class="muted">${x.unit_number ? `Unit ${esc(x.unit_number)}${x.unit_stage ? ' · ' + esc(x.unit_stage) : ''}${x.unit_area ? ' · ' + esc(x.unit_area) : ''}` : 'Not linked to a unit'}${x.created_at ? ' · ' + esc(fmtDate(x.created_at)) : ''}</small></div>`).join('') : '<p class="muted">No photos yet.</p>'}
          <h3 class="secth">Inspections (${pd.inspections.length})</h3>${rowsOr(pd.inspections.map(x => `<tr><td>${fmtDate(x.date)}</td><td>${esc(x.area)}</td><td>${x.passed == null ? 'Not recorded' : x.passed ? 'Passed' : 'Failed'}</td></tr>`), ['Date', 'Area', 'Result'], 'No inspections yet.')}
          <h3 class="secth">Unit requests (${pd.unit_requests.length})</h3>${rowsOr(pd.unit_requests.map(x => `<tr><td>${esc(x.unit_label || '')}</td><td>${esc(x.service)}</td><td>${money(x.amount)}</td><td>${esc(x.status)}${x.approval_method ? ' · ' + esc(x.approval_method) : ''}</td></tr>`), ['Unit', 'Service', 'Amount', 'Status'], 'No unit requests yet.')}
          ${pd.projects.length ? `<p class="muted" style="margin-top:8px">A request is built from the units on one project. Open the project, tick its units, then price and create the request there.</p>${pd.projects.map(x => `<button class="btn small ghost" data-reqproj="${x.id}" type="button">Request work on ${esc(x.name)}</button>`).join(' ')}` : ''}
        </div>`;
        box.querySelectorAll('[data-openproj]').forEach(r => r.onclick = () => openProject(Number(r.dataset.openproj)));
        box.querySelectorAll('[data-reqproj]').forEach(b => b.onclick = () => openProject(Number(b.dataset.reqproj), 'units'));
        box.querySelectorAll('[data-pph]').forEach(b => b.onclick = () => { const x = pd.photos.find(y => y.id === Number(b.dataset.pph)); if (x) downloadFile({ name: x.file_name || x.title, url: x.file_url }); });
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      $$('[data-prop]').forEach(r => r.onclick = e => { if (e.target.closest('button')) return; showProperty(Number(r.dataset.prop)); });
      // Only sales, office staff and managers change property records (the server refuses the rest). Everyone else sees them read-only.
      const canEditProp = ['owner', 'manager', 'staff', 'sales'].includes(state.me && state.me.role);
      if (!canEditProp) { $('#prForm').style.display = 'none'; $$('[data-pedit],[data-pst]').forEach(b => b.remove()); }
      // Edit: the form loads the property and saves as an update (PATCH); Cancel or a saved change returns the form to "add a property".
      let prEditing = null;
      const prForm = $('#prForm'), prSave = prForm.querySelector('button.btn'), prCancel = $('#prCancel');
      const prReset = () => { prEditing = null; prForm.reset(); prSave.textContent = 'Save property'; prCancel.hidden = true; };
      prCancel.onclick = prReset;
      $$('[data-pedit]').forEach(b => b.onclick = e => {
        e.stopPropagation();
        const p = d.properties.find(x => x.id === Number(b.dataset.pedit)); if (!p) return;
        prEditing = p.id;
        for (const k of ['name', 'property_type', 'address', 'units', 'square_feet', 'access_notes']) { const el = prForm.elements[k]; if (el) el.value = p[k] == null ? '' : String(p[k]); }
        prSave.textContent = 'Save changes'; prCancel.hidden = false;
        prForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      prForm.onsubmit = async e => { e.preventDefault(); if (e.target.dataset.busy) return; e.target.dataset.busy = '1'; setTimeout(() => { delete e.target.dataset.busy; }, 1500);
        try {
          if (prEditing) { await api(`/api/admin/customers/${c.id}/properties/${prEditing}`, { method: 'PATCH', json: formObj(e.target) }); toast('Property updated'); }
          else { await api(`/api/admin/customers/${c.id}/properties`, { method: 'POST', json: formObj(e.target) }); toast('Property saved'); }
          loadCustomerPage();
        } catch (err) { toast(err.message, true); } };
      $$('[data-pst]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/customers/${c.id}/properties/${b.dataset.pst}`, { method: 'PATCH', json: { status: b.dataset.to } }); loadCustomerPage(); } catch (err) { toast(err.message, true); } });
    } else if (t === 'notes') {
      B.innerHTML = `<div class="card"><h2>Internal notes</h2><p class="muted">Visible to your team only. Notes never appear in customer emails or proposals.</p><form class="inl" id="ntForm"><div><label>Category</label><select name="category">${o.note_categories.map(x => `<option>${x}</option>`).join('')}</select></div><div><label class="chk"><input type="checkbox" name="pinned"> Pin to top</label></div><div></div><div class="wide"><label>Note *</label><textarea name="body" rows="3" required></textarea></div><div class="wide"><button class="btn">Save note</button></div></form>
        ${d.notes.length ? '<ul class="tl">' + d.notes.map(n => `<li>${n.pinned ? '<span class="badge amber">Pinned</span> ' : ''}<span class="ty">${esc(n.category)}</span> <small class="muted">${esc(n.author || 'unknown')} · ${esc(fmtWhen(n.created_at))}${n.updated_at !== n.created_at ? ' · edited' : ''}</small><br>${esc(n.body)} <button class="linklike" data-pin="${n.id}" data-v="${n.pinned ? 0 : 1}">${n.pinned ? 'Unpin' : 'Pin'}</button></li>`).join('') + '</ul>' : '<p class="empty">No notes yet.</p>'}</div>`;
      $('#ntForm').onsubmit = async e => { e.preventDefault(); if (e.target.dataset.busy) return; e.target.dataset.busy = '1'; try { await api(`/api/admin/customers/${c.id}/notes`, { method: 'POST', json: { ...formObj(e.target), pinned: e.target.elements.pinned.checked } }); toast('Note saved'); loadCustomerPage(); } catch (err) { toast(err.message, true); } finally { delete e.target.dataset.busy; } };
      $$('[data-pin]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/customers/${c.id}/notes/${b.dataset.pin}`, { method: 'PATCH', json: { pinned: b.dataset.v === '1' } }); loadCustomerPage(); } catch (err) { toast(err.message, true); } });
    } else if (t === 'calls') {
      B.innerHTML = `<div class="card"><h2>Calls</h2><button class="btn" id="cpLog">Log call</button>${rowsOr(d.calls.map(x => `<tr><td>${esc(fmtWhen(x.created_at))}<small>${esc(x.direction)}</small></td><td>${esc(x.contact_name || x.phone || '—')}</td><td>${badge(x.purpose)}</td><td>${esc(x.outcome)}</td><td>${esc(x.summary || '')}</td></tr>`), ['When', 'Caller', 'Purpose', 'Outcome', 'Summary'], 'No calls recorded for this customer.')}</div>`;
      $('#cpLog').onclick = () => custAction('call');
    } else if (t === 'emails') {
      B.innerHTML = `<div class="card"><h2>Emails</h2><p class="muted">Emails we sent to this customer and the replies that came back.</p><button class="btn" id="cpMail">Send email</button><div id="cpConv"><p class="muted">Loading…</p></div></div>`;
      $('#cpMail').onclick = () => custAction('email');
      loadConversation('cpConv', [d.customer.email, ...(d.contacts || []).map(c => c.email)]);
    } else if (t === 'issues') {
      const cmp = d.complaints || [];
      B.innerHTML = `<div class="card"><h2>Issues &amp; complaints</h2><button class="btn" id="cpIss">Create issue</button>${rowsOr(d.issues.map(i => `<tr class="click" data-iss="${i.id}"><td><b>${esc(i.title)}</b><small>${esc(i.type)} · ${esc(i.category || '')}</small></td><td>${badge(i.priority)}</td><td>${badge(i.status)}</td><td>${esc(i.assigned_to || 'Unassigned')}</td><td>${i.due_date ? fmtDate(i.due_date) : '—'}</td></tr>`), ['Item', 'Priority', 'Status', 'Assigned', 'Due'], 'No issues for this customer.')}</div>
        <div class="card"><h2>Complaint history (${cmp.length})</h2><p class="muted" style="margin:0 0 8px">Every complaint for this customer stays here, including resolved and closed cases.</p>${rowsOr(cmp.map(q => `<tr><td><b>QC-${1000 + q.id}</b><small>${esc(q.category || '')}${q.service_date ? ' · service ' + fmtDate(q.service_date) : ''}</small></td><td>${esc(String(q.description || '').slice(0, 160))}</td><td>${badge(q.severity || '')}</td><td>${esc(String(q.status || '').replace(/_/g, ' ').toLowerCase())}</td><td>${q.reported_at ? fmtDate(q.reported_at) : '—'}</td><td>${q.closed_at ? 'Closed ' + fmtDate(q.closed_at) : q.resolved_at ? 'Resolved ' + fmtDate(q.resolved_at) : '—'}</td></tr>`), ['Case', 'Complaint', 'Severity', 'Stage', 'Reported', 'Outcome'], 'No complaints for this customer.')}</div>`;
      $('#cpIss').onclick = () => custAction('issue');
      $$('[data-iss]').forEach(r => r.onclick = () => openIssue(d.issues.find(i => i.id === Number(r.dataset.iss)), { id: c.id }));
    } else if (t === 'estimates' || t === 'proposals') {
      const list = t === 'estimates' ? d.estimates : d.proposals;
      B.innerHTML = `<div class="card"><h2>${t === 'estimates' ? 'Estimates (internal drafts)' : 'Proposals (sent to the customer)'}</h2><button class="btn" id="cpEst">${t === 'estimates' ? 'Create estimate' : 'Create proposal'}</button> <button class="btn ghost" id="cpDraw">Upload drawings &amp; draft</button>${rowsOr(list.map(e => `<tr class="click" data-est="${e.id}"><td>#${e.id} <b>${esc(e.project_name || '')}</b></td><td>${esc(e.scope_category || 'Not categorized')}</td><td class="num">${money(e.proposal_total)}</td><td>${badge(e.status)}${e.archived_at ? ' <span class="badge">Archived</span>' : ''}</td><td>${e.sent_at ? fmtDate(e.sent_at) : '—'}</td></tr>`), ['Proposal', 'Service', 'Total', 'Status', 'Sent'], t === 'estimates' ? 'No draft estimates.' : 'No proposals sent yet.')}</div>`;
      $('#cpEst').onclick = () => custAction(t === 'estimates' ? 'estimate' : 'proposal'); bindOpeners(B);
      $('#cpDraw').onclick = () => uploadDocs({ customer_id: c.id, kind: 'Drawings', onUploaded: res => draftFromDrawings(res.ids, { button: $('#cpDraw') }) });
    } else if (t === 'contracts') {
      B.innerHTML = `<div class="card"><h2>Contracts</h2>${rowsOr(d.contracts.map(k => `<tr class="click" data-rec="contracts:${k.id}"><td><b>${esc(k.title || 'Contract #' + k.id)}</b></td><td class="num">${money(k.value)}</td><td>${badge(k.status)}</td><td>${badge(k.signature_status || 'Not sent')}</td><td>${k.start_date ? fmtDate(k.start_date) : '—'} – ${k.end_date ? fmtDate(k.end_date) : '—'}</td></tr>`), ['Contract', 'Value', 'Status', 'Signature', 'Term'], 'No contracts.')}</div>`; bindOpeners(B);
    } else if (t === 'projects') {
      B.innerHTML = `<div class="card"><h2>Projects</h2>${rowsOr(d.projects.map(p => `<tr class="click" data-rec="projects:${p.id}"><td><b>${esc(p.name || 'Project #' + p.id)}</b><small>${esc(p.site_address || '')}</small></td><td>${badge(p.status)}</td><td>${p.progress || 0}%</td><td>${p.due_date ? fmtDate(p.due_date) : '—'}</td></tr>`), ['Project', 'Status', 'Progress', 'Due'], 'No projects.')}</div>`; bindOpeners(B);
    } else if (t === 'invoices') {
      const all = d.invoices.filter(i => i.status !== 'Void');
      const invs = all.filter(i => i.status !== 'Draft');
      const drafts = all.length - invs.length;
      const invNo = id => (invs.find(i => i.id === id) || {}).invoice_number || '';
      const ev = [];
      invs.forEach(i => ev.push({ date: String(i.issue_date || i.created_at || '').slice(0, 10), kind: 'Invoice', ref: i.invoice_number || ('#' + i.id), charge: Number(i.amount) || 0, credit: 0, note: [i.status, parseInvLines(i.line_items).map(l => l.service).join(', ')].filter(Boolean).join(' · ') }));
      (d.payments || []).filter(p => invs.some(i => i.id === p.invoice_id)).forEach(p => ev.push({ date: String(p.received_at || '').slice(0, 10), kind: (Number(p.amount) || 0) < 0 ? 'Refund' : 'Payment', ref: invNo(p.invoice_id), charge: (Number(p.amount) || 0) < 0 ? -Number(p.amount) : 0, credit: (Number(p.amount) || 0) > 0 ? Number(p.amount) : 0, note: p.note || ((Number(p.amount) || 0) < 0 ? 'Refund' : 'Payment received') }));
      ev.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'Invoice' ? -1 : 1));
      let run = 0;
      const ledgerRows = ev.map(x => { run = Math.round((run + x.charge - x.credit) * 100) / 100; return `<tr><td>${fmtDate(x.date)}</td><td>${esc(x.kind)}</td><td>${esc(x.ref)}</td><td>${esc(x.note)}</td><td class="num">${x.charge ? money(x.charge) : ''}</td><td class="num">${x.credit ? money(x.credit) : ''}</td><td class="num"><b>${money(run)}</b></td></tr>`; }).join('');
      const billed = invs.reduce((s, i) => s + (Number(i.amount) || 0), 0), paid = invs.reduce((s, i) => s + (Number(i.paid_amount) || 0), 0), bal = Math.max(0, billed - paid);
      const overdue = invs.filter(i => i.status === 'Overdue');
      B.innerHTML = `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><h2 style="margin:0">Customer ledger</h2><button class="btn" id="cuNewInv">New invoice</button></div>
        <div class="fin2" style="margin-top:12px"><div><small>Billed</small><b>${money(billed)}</b></div><div><small>Paid</small><b>${money(paid)}</b></div><div><small>Balance due</small><b>${money(bal)}</b></div><div><small>Overdue invoices</small><b>${overdue.length}</b></div><div><small>Drafts (not sent)</small><b>${drafts}</b></div></div>
        ${ev.length ? `<table class="t" style="margin-top:12px"><thead><tr><th>Date</th><th>Entry</th><th>Invoice</th><th>Note</th><th class="num">Charged</th><th class="num">Paid</th><th class="num">Balance</th></tr></thead><tbody>${ledgerRows}</tbody></table>` : '<p class="muted" style="margin-top:12px">No invoices yet. Create one for this customer, then record payments as they come in.</p>'}
      </div>
      <div class="card" style="margin-top:12px"><h2>Invoices</h2>${rowsOr(all.map(i => { const b = Math.max(0, Number(i.amount) - Number(i.paid_amount || 0)); return `<tr class="click" data-rec="invoices:${i.id}"><td><b>${esc(i.invoice_number || '#' + i.id)}</b></td><td class="num">${money(i.amount)}</td><td class="num">${money(i.paid_amount)}</td><td class="num">${money(b)}</td><td>${i.due_date ? fmtDate(i.due_date) : '—'}</td><td>${badge(i.status)}</td><td>${b > 0 && i.status !== 'Draft' ? `<button class="btn small ghost" data-pay="${i.id}">Record payment</button>` : ''}</td></tr>`; }), ['Invoice', 'Amount', 'Paid', 'Balance', 'Due', 'Status', ''], 'No invoices yet.')}</div>`;
      bindOpeners(B);
      $('#cuNewInv').onclick = async () => { await openRecord('invoices', null); if ($('#recForm')) fillInvoiceCustomer($('#recForm'), c); };
      $$('[data-pay]').forEach(b => b.onclick = () => recordPayment(Number(b.dataset.pay)));
    } else if (t === 'documents') {
      B.innerHTML = `<div class="card"><h2>Documents</h2><button class="btn" id="cpUp">Upload files</button>${rowsOr(d.documents.map(x => `<tr><td><button class="linklike" data-dl="${x.id}">${esc(x.title)}</button><small>${esc(x.file_name || '')}</small></td><td>${esc(x.kind)}</td><td>${esc(x.revision || '—')}</td><td>${fmtDate(x.created_at)}</td></tr>`), ['Document', 'Type', 'Rev', 'Uploaded'], 'No documents for this customer.')}</div>`;
      $('#cpUp').onclick = () => uploadDocs();
      $$('[data-dl]').forEach(b => b.onclick = () => { const x = d.documents.find(y => y.id === Number(b.dataset.dl)); downloadFile({ name: x.file_name || x.title, url: x.file_url }); });
    } else if (t === 'comms') {
      B.innerHTML = '<div class="card"><h2>Communication history</h2><p class="muted">Calls, texts, emails, notes, proposal events and follow-ups, newest first.</p><p class="muted" id="commsSum"></p><div id="commsList"><p class="muted">Loading…</p></div></div>';
      loadComms({ customer_id: c.id }, 'commsList', 'commsSum');
    } else if (t === 'activity') {
      B.innerHTML = `<div class="card"><h2>Activity history</h2><p class="muted">Every change to this customer and its records, with who made it and when.</p><div class="activity">${renderActivity(d.activity) || '<p class="empty">No activity yet.</p>'}</div></div>`;
    }
  }
  async function custAction(a) {
    const d = cp.d, c = d.customer, pc = d.contacts.find(x => x.is_primary) || {};
    if (a === 'note') { cp.tab = 'notes'; renderCustomerPage(); setTimeout(() => $('#ntForm textarea').focus(), 50); }
    else if (a === 'call') logCall({ customer_id: c.id, company: c.company || '', contact_name: pc.name || '', phone: pc.phone || c.phone || '' });
    else if (a === 'issue') openIssue(null, { id: c.id });
    else if (a === 'estimate' || a === 'proposal') { go('estimator'); setTimeout(() => openEstimator(null, { contact_name: pc.name || c.name || '', company: c.company || '', email: pc.email || c.email || '', address: c.address || '' }), 50); }
    else if (a === 'email') {
      const tos = d.contacts.filter(k => k.email);
      if (!tos.length) return toast('Add a contact with an email address first.', true);
      openForm({ title: 'Send email', sub: esc(c.company || c.name), defs: [{ name: 'to', label: 'To', type: 'select', options: tos.map(k => [k.email, `${k.name} <${k.email}>`]) }, { name: 'subject', label: 'Subject', wide: true }, { name: 'body', label: 'Message', type: 'textarea' }],
        values: { to: pc.email || tos[0].email }, submit: b => api(`/api/admin/customers/${c.id}/email`, { method: 'POST', json: b }), after: () => { toast('Email sent'); loadCustomerPage(); } });
    } else if (a === 'edit') {
      openForm({ title: 'Edit account', defs: [{ name: 'company', label: 'Company' }, { name: 'name', label: 'Contact name' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'status', label: 'Status', type: 'select', options: d.options.statuses }, { name: 'account_owner', label: 'Account owner', type: 'select', options: [['', 'Unassigned'], ...d.users] }, { name: 'customer_type', label: 'Customer type', type: 'select', options: ['', 'Commercial', 'General contractor', 'Property management', 'Multifamily', 'Healthcare', 'Education', 'Government', 'Residential'] }, { name: 'industry', label: 'Industry' }, { name: 'tax_id', label: 'Tax ID / EIN' }, { name: 'phone', label: 'Main phone' }, { name: 'address', label: 'Billing address', wide: true }],
        values: c, submit: b => api(`/api/admin/customers/${c.id}/account`, { method: 'PATCH', json: b }), after: r => { toast(r.changed.length ? 'Saved' : 'No changes'); loadCustomerPage(); } });
    } else if (a === 'remove') {
      const label = c.company || c.name || c.email;
      const typed = await askText(`Removing a customer cannot be undone. Customers with proposals, contracts, projects or invoices cannot be removed; set them to Inactive instead.\n\nType the customer name to confirm:\n${label}`);
      if (typed == null) return;
      try { await api('/api/admin/customers/' + c.id, { method: 'DELETE', json: { confirm: typed } }); toast('Customer removed'); sessionStorage.removeItem('bc_cust'); go('customers'); } catch (err) { toast(err.message, true); }
    }
  }

  function openCustomer(c) {
    const isNew = !c;
    c = c || { name: '', company: '', email: '', phone: '', address: '', notes: '', leads: [], proposals: [], contracts: [], projects: [], invoices: [], billed: 0, paid: 0 };
    const sec = (title, items, render) => items.length ? `<h3>${title} (${items.length})</h3><ul>${items.map(render).join('')}</ul>` : '';
    openDrawer({
      title: isNew ? 'New customer' : (c.company || c.name || c.email),
      sub: isNew ? '' : `Customer since ${fmtDate(c.created_at)} · source: ${c.source || '—'}`,
      body: `
        ${isNew ? '' : `<div class="stats" style="grid-template-columns:repeat(3,1fr)"><div class="stat" style="cursor:default"><span>Billed</span><b>${money(c.billed)}</b></div><div class="stat" style="cursor:default"><span>Collected</span><b>${money(c.paid)}</b></div><div class="stat" style="cursor:default"><span>Open balance</span><b>${money(c.billed - c.paid)}</b></div></div>`}
        <form id="custForm" class="grid" novalidate>
          <div class="f"><label for="c1">Contact name</label><input id="c1" name="name" value="${esc(c.name)}"></div>
          <div class="f"><label for="c2">Company</label><input id="c2" name="company" value="${esc(c.company)}"></div>
          <div class="f"><label for="c3">Email</label><input id="c3" name="email" type="email" value="${esc(c.email)}"></div>
          <div class="f"><label for="c4">Phone</label><input id="c4" name="phone" value="${esc(c.phone)}"></div>
          <div class="f" style="grid-column:1/-1"><label for="cBill">Other billing emails (one per line: accounting, a second contact)</label><textarea id="cBill" name="billing_emails" rows="2">${esc(c.billing_emails || '')}</textarea><small class="muted">Copied onto every new invoice for this customer, along with the billing email.</small></div>
          <div class="f wide"><label for="c5">Address</label><input id="c5" name="address" value="${esc(c.address)}"></div>
          <div class="f wide"><label for="c6">Notes</label><textarea id="c6" name="notes" placeholder="Billing contacts, site access, preferences">${esc(c.notes)}</textarea></div>
        </form><p class="msg" id="custMsg" role="status"></p>
        ${isNew ? '' : `<div class="related">
          ${sec('Leads', c.leads, x => `<li><button class="linklike" data-lead="${x.id}">${esc(KIND_LABEL[x.kind] || 'Lead')} #${x.id}${x.project_name ? ' · ' + esc(x.project_name) : ''}</button> ${badge(x.status)} <small>${fmtDate(x.created_at)}</small></li>`)}
          ${sec('Proposals', c.proposals, x => `<li><button class="linklike" data-est="${x.id}">${esc(x.project_name || 'Proposal #' + x.id)}</button> ${money(x.proposal_total)} ${badge(x.status)}</li>`)}
          ${sec('Contracts', c.contracts, x => `<li><button class="linklike" data-rec="contracts:${x.id}">${esc(x.title || 'Contract #' + x.id)}</button> ${money(x.value)} ${badge(x.status)}</li>`)}
          ${sec('Projects', c.projects, x => `<li><button class="linklike" data-rec="projects:${x.id}">${esc(x.name || 'Project #' + x.id)}</button> ${badge(x.status)} ${Number(x.progress || 0)}%</li>`)}
          ${sec('Invoices', c.invoices, x => `<li><button class="linklike" data-rec="invoices:${x.id}">${esc(x.invoice_number)}</button> ${money(x.amount)} ${badge(invoiceState(x))}</li>`)}
        </div>`}
        ${isNew ? '' : '<div class="cardhead" style="margin-top:14px"><h3 style="margin:0">Notes, complaints &amp; tasks</h3><button class="btn ghost" id="cIssue" type="button">Add</button></div><div id="cIssues" class="related"><p class="muted">Loading…</p></div>'}`,
      footer: `<button class="btn" id="cSave">${isNew ? 'Add customer' : 'Save'}</button>${isNew ? '' : `<button class="btn ghost" id="cQuote">New estimate</button>${c.email ? `<a class="btn ghost" href="mailto:${esc(c.email)}">Email</a>` : ''}<span class="grow"></span><button class="btn danger" id="cDel">Remove</button>`}`
    });
    bindOpeners($('#drawerRoot'));
    $('#cSave').onclick = async () => {
      const v = formObj($('#custForm'));
      try {
        if (isNew) await api('/api/admin/customers', { method: 'POST', json: v });
        else {
          // Name, company, phone, address and notes go through the customer route; email and the other account fields through the account route.
          const { email, ...rest } = v;
          await api('/api/admin/customers/' + c.id, { method: 'PATCH', json: rest });
          if ((email || '') !== (c.email || '')) await api('/api/admin/customers/' + c.id + '/account', { method: 'PATCH', json: { email } });
        }
        toast(isNew ? 'Customer added' : 'Saved'); closeDrawer(); loadCustomers();
      } catch (err) { $('#custMsg').className = 'msg err'; $('#custMsg').textContent = err.message; }
    };
    if (!isNew) {
      $('#cQuote').onclick = () => { closeDrawer(); openEstimator(null, { contact_name: c.name, company: c.company, email: c.email, address: c.address }); };
      $('#cIssue').onclick = () => openIssue(null, c);
      api('/api/admin/issues?status=all&customer_id=' + c.id).then(r => {
        const box = $('#cIssues'); if (!box) return;
        box.innerHTML = r.issues.length ? '<ul>' + r.issues.map(i => `<li><button class="linklike" data-iss="${i.id}">${esc(i.title)}</button> ${badge(r.options.types[i.type])} ${badge(i.status)}${i.overdue ? ' <span class="badge red">Overdue</span>' : ''} <small>${fmtDate(i.created_at)}</small></li>`).join('') + '</ul>' : '<p class="muted">Nothing recorded yet.</p>';
        $$('#cIssues [data-iss]').forEach(b => b.onclick = () => openIssue(r.issues.find(i => i.id === Number(b.dataset.iss)), c));
      }).catch(() => { const box = $('#cIssues'); if (box) box.innerHTML = '<p class="muted">Could not load.</p>'; });
      $('#cDel').onclick = async () => {
        if (!confirm('Remove this customer from the directory? Their leads, proposals, contracts, projects and invoices are kept.')) return;
        try { await api('/api/admin/customers/' + c.id, { method: 'DELETE' }); toast('Removed'); closeDrawer(); loadCustomers(); } catch (err) { toast(err.message, true); }
      };
    }
  }

  // ---------- Estimates, proposals & bids (mockup layout) ----------
  const prop = { view: 'all', page: 1, dash: null, steps: [], sel: null };
  $('#propStatusFilter').innerHTML = '<option value="">Status: All</option>' + options([...STATUS.estimates, 'Withdrawn']);
  ['#propStatusFilter', '#propService', '#propRange'].forEach(x => $(x).addEventListener('change', () => { prop.page = 1; renderEstimates(); }));
  $('#propSearch').addEventListener('input', () => { prop.page = 1; renderEstimates(); });
  $$('#propTabs button').forEach(b => b.onclick = () => { if (b.dataset.pv === 'contracts') return go('contracts'); prop.view = b.dataset.pv; prop.page = 1; $$('#propTabs button').forEach(x => x.classList.toggle('on', x === b)); loadEstimates(); });
  const SVC = { construction: 'Construction', multifamily: 'Multifamily', janitorial: 'Janitorial', windows: 'Windows', exterior: 'Exterior', other: 'Other' };
  const pnum = e => e.number || `P-${String(e.created_at || '').slice(0, 4)}-${1000 + e.id}`;
  async function loadEstimates() {
    const [r, d] = await Promise.all([api('/api/admin/bids?view=' + prop.view), api('/api/admin/bids/dashboard')]);
    state.estimates = r.estimates || []; prop.steps = r.steps || []; prop.dash = d;
    $('#propKpis').innerHTML = [['proposals', 'blue', 'Draft estimates', d.drafts.n, d.drafts.week ? `+${d.drafts.week} this week` : money(d.drafts.v)], ['clock', 'amber', 'Awaiting review', d.review.n, money(d.review.v)], ['send', 'blue', 'Proposals pending', d.waiting.n, money(d.waiting.v)], ['check', 'green', 'Approved', d.approved.n, money(d.approved.v)], ['issues', 'red', 'Declined', d.declined.n, money(d.declined.v)], ['cal', 'amber', 'Expiring soon', d.expiring.n, 'Next 7 days']].map(x => kt(...x)).join('');
    $('#propSum').innerHTML = `<div><span>Total proposed value</span><b>${money(d.proposed_value)}</b></div><div><span>Contracted value (signed)</span><b>${money(d.contracted_value)}</b></div><div><span>Projected gross profit (estimate)</span><b>${d.projected_gp.costed ? money(d.projected_gp.v) + (d.projected_gp.pct != null ? ` <small>(${d.projected_gp.pct}%)</small>` : '') : '—'}</b></div><div><span>Win rate</span><b>${d.win.rate == null ? '—' : d.win.rate + '%'}</b> <small class="muted">${d.win.rate == null ? `${d.win.decided} of ${d.win.needed || 5} decisions needed for a win rate` : `${d.win.won} of ${d.win.decided} decided`}</small></div>`;
    const svcs = [...new Set(state.estimates.map(e => e.scope_category).filter(Boolean))];
    { const cur = $('#propService').value; $('#propService').innerHTML = '<option value="">Service: All</option>' + svcs.map(x => `<option value="${esc(x)}">${esc(SVC[x] || x)}</option>`).join(''); $('#propService').value = cur; }
    renderEstimates(); drawFlow(prop.sel ? state.estimates.find(e => e.id === prop.sel) : null);
    try { const a = await api('/api/admin/ai/status'); $('#propAiState').textContent = a.enabled ? 'Active' : 'Off'; $('#propAiState').className = 'badge ' + (a.enabled ? 'green' : ''); } catch { $('#propAiState').textContent = 'Off'; }
  }
  function drawFlow(e) {
    const st = e ? e.stage : null, steps = prop.steps.length ? prop.steps : ['Draft', 'Internal review', 'Approved for sending', 'Sent', 'Viewed', 'Accepted', 'Contract', 'Project planning'];
    const k = e ? steps.indexOf(st) : -1;
    const sub = { 'Draft': 'Estimate and pricing created', 'Internal review': 'Scope, pricing and margin checked', 'Approved for sending': 'Cleared by approval rules', 'Sent': 'Emailed with a secure review link', 'Viewed': 'Customer opened the proposal', 'Accepted': 'Customer approved and signed', 'Contract': 'Agreement generated from the approved version', 'Project planning': 'Handed off to operations' };
    $('#propFlow').innerHTML = steps.map((s, n) => `<li class="${k > n ? 'done' : k === n ? 'now' : ''}"><i></i><b>${esc(s)}</b><small>${esc(sub[s] || '')}</small></li>`).join('');
    $('#propFlowFor').textContent = e ? `${pnum(e)} · ${e.stage}${['Declined', 'Withdrawn', 'Expired', 'Superseded'].includes(e.stage) ? ' (ended)' : ''}` : 'Select a proposal to see where it is.';
  }
  function renderEstimates() {
    const q = $('#propSearch').value.trim().toLowerCase(), st = $('#propStatusFilter').value, sv = $('#propService').value, rg = Number($('#propRange').value) || 0;
    const since = rg ? new Date(Date.now() - rg * 864e5).toISOString() : '';
    const all = state.estimates.filter(e => (!st || e.status === st) && (!sv || e.scope_category === sv) && (!since || e.created_at >= since))
      .filter(e => !q || [e.customer_name, e.company, e.project_name, e.email, e.site_address, pnum(e)].join(' ').toLowerCase().includes(q));
    const per = 10, pages = Math.max(1, Math.ceil(all.length / per)); prop.page = Math.min(prop.page, pages);
    const rows = all.slice((prop.page - 1) * per, prop.page * per);
    $('#propRows').innerHTML = rows.length ? rows.map(e => {
      const expired = e.expires_on && e.expires_on < todayISO() && !['Approved', 'Declined', 'Withdrawn'].includes(e.status);
      const act = e.status === 'Approved' ? `Accepted<small>${e.signer_name ? 'by ' + esc(e.signer_name) : fmtDate(e.decided_at)}</small>` : e.view_count ? `Viewed (${e.view_count})<small>${fmtDate(e.last_viewed_at || e.viewed_at)}</small>` : e.sent_at ? 'Not opened yet' : '—';
      const warn = e.flags && e.flags.some(f => f.level !== 'info') ? ` <span title="${esc(e.flags.filter(f => f.level !== 'info').map(f => f.text).join('\n'))}" style="color:#c26a00">⚠</span>` : '';
      return `<tr class="click" data-est="${e.id}"><td><b style="color:#1f6fd1">${esc(pnum(e))}</b><small>v${e.version || 1}${e.bid_type === 'gc_bid' ? ' · GC bid' : ''}</small></td><td>${custBtn(e, e.company || e.customer_name)}<small>${esc(e.project_name || '')}</small></td>
        <td>${e.scope_category ? `<span class="pill t-task">${esc(SVC[e.scope_category] || e.scope_category)}</span>` : '<span class="muted">Not set</span>'}</td><td class="num">${e.option_count && !e.option_chosen ? `<b>from ${money(e.option_min)}</b><small class="muted" style="display:block">${e.option_count} options</small>` : `<b>${money(e.proposal_total)}</b>`}${warn}</td>
        <td>${fmtDate(e.created_at)}</td><td>${e.sent_at ? fmtDate(e.sent_at) : '—'}</td><td class="${expired ? 'due-late' : ''}">${e.expires_on ? fmtDate(e.expires_on) : '—'}</td><td>${act}</td>
        <td><span class="pill st-${esc(e.status)}">${esc(e.status === 'Approved' ? 'Accepted' : e.status)}</span>${e.archived_at ? ' <span class="badge">Archived</span>' : ''}</td><td><button class="btn small ghost" data-det="${e.id}" title="Details, versions and history">Details</button> <button class="btn small ghost" data-edit="${e.id}">Edit</button></td></tr>`;
    }).join('') : `<tr><td class="emptyrow" colspan="10">${q || st || sv || rg ? 'No proposals match your filters.' : 'No estimates yet. Click “New estimate” or describe a project to the AI assistant.'}</td></tr>`;
    $('#propShowing').textContent = all.length ? `Showing ${(prop.page - 1) * per + 1} – ${Math.min(prop.page * per, all.length)} of ${all.length}` : '';
    $('#propPages').innerHTML = pages > 1 ? Array.from({ length: pages }, (_, n) => `<button class="${n + 1 === prop.page ? 'on' : ''}" data-pg="${n + 1}">${n + 1}</button>`).join('') : '';
    $$('#propPages button').forEach(b => b.onclick = () => { prop.page = Number(b.dataset.pg); renderEstimates(); });
    $$('#propRows [data-est]').forEach(r => r.onclick = ev => { if (ev.target.closest('[data-edit],[data-det]')) return; prop.sel = Number(r.dataset.est); drawFlow(state.estimates.find(e => e.id === prop.sel)); openEstimate(prop.sel); });
    $$('#propRows [data-edit]').forEach(b => b.onclick = () => editEstimate(Number(b.dataset.edit)));
    $$('#propRows [data-det]').forEach(b => b.onclick = () => { prop.sel = Number(b.dataset.det); drawFlow(state.estimates.find(e => e.id === prop.sel)); openBid(prop.sel); });
  }
  $('#propCsv').addEventListener('click', () => {
    const q = v => `"${csvText(v)}"`, rows = [['Proposal', 'Version', 'Type', 'Customer', 'Project', 'Service', 'Amount', 'Estimated cost', 'Status', 'Stage', 'Created', 'Sent', 'Valid until', 'Views', 'Accepted by'], ...state.estimates.map(e => [pnum(e), e.version || 1, e.bid_type === 'gc_bid' ? 'GC bid' : 'Proposal', e.company || e.customer_name, e.project_name, e.scope_category, e.proposal_total, e.total_cost, e.status, e.stage, e.created_at, e.sent_at, e.expires_on, e.view_count, e.signer_name])];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' })); a.download = 'proposals.csv'; a.click();
  });
  $('#propAiBtn').addEventListener('click', () => { $('#propAiDesc').focus(); $('#propAiDesc').scrollIntoView && $('#propAiDesc').scrollIntoView({ block: 'center' }); });
  $('#propAiUp').addEventListener('click', () => uploadDocs({ kind: 'Drawings', onUploaded: res => draftFromDrawings(res.ids, { button: $('#propAiUp') }) }));
  $('#propAiGo').addEventListener('click', async () => {
    const d = $('#propAiDesc').value.trim(); if (d.length < 20) return toast('Describe the project in a sentence or two, with square footage or unit counts.', true);
    const b = $('#propAiGo'); b.disabled = true; b.textContent = 'Reading the price book…'; $('#propAiOut').textContent = '';
    try {
      const r = await api('/api/admin/ai/estimates/generate', { method: 'POST', json: { description: d, company: $('#propAiCo').value.trim() } });
      if (!r.created) $('#propAiOut').textContent = 'Not enough information to price it yet:\n• ' + r.questions.join('\n• ');
      else { $('#propAiOut').textContent = `Draft created: ${money(r.total)} from ${r.lines} price-book line(s).${r.questions.length ? '\nOpen questions:\n• ' + r.questions.join('\n• ') : ''}`; $('#propAiDesc').value = ''; await loadEstimates(); openBid(r.id); }
    } catch (e) { $('#propAiOut').textContent = e.message; }
    b.disabled = false; b.textContent = 'Generate estimate with AI';
  });
  async function openBid(id) {
    let r; try { r = await api('/api/admin/bids/' + id); } catch (e) { return toast(e.message, true); }
    // Why the proposal was won, lost or is still open. The options come from the server so the list is kept in one place.
    let oOpts = {}; try { oOpts = (await api('/api/admin/sales/outcome-reasons')).options || {}; } catch { /* no list: the control is hidden */ }
    const e = r.estimate, items = (() => { try { return Array.isArray(e.line_items) ? e.line_items : JSON.parse(e.line_items || '[]'); } catch { return []; } })();
    const margin = e.proposal_total > 0 && e.total_cost > 0 ? ((e.proposal_total - e.total_cost) / e.proposal_total * 100).toFixed(1) + '%' : '—';
    const sent = ['Sent', 'Viewed', 'Approved', 'Declined', 'Expired'].includes(e.status), editable = ['Draft', 'Ready'].includes(e.status);
    openDrawer({ title: `${pnum(e)} v${e.version || 1}`, sub: `${e.company || e.customer_name}${e.project_name ? ' · ' + e.project_name : ''} · ${e.stage}`,
      body: `${e.flags.length ? `<ul class="flagl">${e.flags.map(f => `<li class="${f.level}">${esc(f.text)}</li>`).join('')}</ul>` : '<p class="muted">No pricing flags.</p>'}
        <h3 class="secth">Customer &amp; project</h3><dl class="stat"><dt>Customer</dt><dd>${esc(e.company || '—')}</dd><dt>Contact</dt><dd>${esc(e.customer_name)}${e.email ? ' · ' + esc(e.email) : ''}</dd><dt>Site</dt><dd>${esc(e.site_address || '—')}</dd><dt>Service</dt><dd>${esc(SVC[e.scope_category] || e.scope_category || 'Not set')}</dd><dt>Type</dt><dd>${e.bid_type === 'gc_bid' ? `GC bid${e.gc_name ? ' · ' + esc(e.gc_name) : ''}${e.bid_due_date ? ' · due ' + fmtDate(e.bid_due_date) : ''}` : 'Customer proposal'}</dd></dl>
        <h3 class="secth">Scope of work</h3><p style="white-space:pre-wrap">${esc(e.scope || '')}</p>
        ${items.length ? `<h3 class="secth">Line items</h3><div class="tablewrap"><table class="t"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead><tbody>${items.map(i => `<tr><td>${esc(i.description || i.name || '')}${i.basis ? `<small>${esc(i.basis)}</small>` : ''}</td><td class="num">${Number(i.quantity || i.qty || 0).toLocaleString()}</td><td class="num">${money(i.unit_price || i.rate)}</td><td class="num">${money(i.amount != null ? i.amount : (i.quantity || 0) * (i.unit_price || 0))}</td></tr>`).join('')}</tbody></table></div>` : ''}
        <form id="bidForm" class="ig" style="margin-top:12px"><div class="wide"><label>Assumptions (shown to customer)</label><textarea name="assumptions" rows="2" ${editable ? '' : 'disabled'}>${esc(e.assumptions || '')}</textarea></div><div class="wide"><label>Exclusions (shown to customer)</label><textarea name="exclusions" rows="2" ${editable ? '' : 'disabled'}>${esc(e.exclusions || '')}</textarea></div>
          <div class="wide"><label>Internal notes (never shown to the customer)</label><textarea name="internal_notes" rows="2">${esc(e.internal_notes || '')}</textarea></div>
          <div><label>Bid type</label><select name="bid_type"><option value="proposal"${e.bid_type !== 'gc_bid' ? ' selected' : ''}>Customer proposal</option><option value="gc_bid"${e.bid_type === 'gc_bid' ? ' selected' : ''}>General contractor bid</option></select></div><div><label>General contractor</label><input name="gc_name" value="${esc(e.gc_name || '')}"></div><div><label>Bid due date</label><input type="date" name="bid_due_date" value="${esc(e.bid_due_date || '')}"></div><div></div></form>
        ${!editable ? '<p class="muted">Customer-facing terms are locked after sending. Use <b>Revise</b> to change them; the sent version stays on record.</p>' : ''}
        <h3 class="secth">Internal costs &amp; margin</h3><dl class="stat"><dt>Estimated cost</dt><dd>${money(e.total_cost)}</dd><dt>Price</dt><dd>${money(e.proposal_total)}</dd><dt>Gross margin (estimate)</dt><dd>${margin}</dd><dt>Labor hours</dt><dd>${Number(e.labor_hours || 0).toLocaleString()}</dd></dl>
        ${e.signed_at ? `<h3 class="secth">Acceptance</h3><p>Accepted by <b>${esc(e.signer_name)}</b>${e.signer_title ? ', ' + esc(e.signer_title) : ''} on ${fmtWhen(e.signed_at)}${e.decision_ip ? ` <small class="muted">from ${esc(e.decision_ip)}</small>` : ''}</p>` : ''}${e.decline_reason ? `<p><b>Decline reason:</b> ${esc(e.decline_reason)}</p>` : ''}${e.withdrawn_reason ? `<p><b>Withdrawn:</b> ${esc(e.withdrawn_reason)}</p>` : ''}
        ${r.contract ? `<p>Contract: <button class="linklike" data-rec="contracts:${r.contract.id}">${esc(r.contract.title || 'Contract #' + r.contract.id)}</button> ${badge(r.contract.signature_status || 'Not sent')}</p>` : ''}
        ${r.takeoffs.length || r.documents.length ? `<h3 class="secth">Drawings &amp; takeoffs</h3><ul class="mini">${r.takeoffs.map(t => `<li>Takeoff: ${esc(t.title)} ${badge(t.status)}${t.building_sf ? ' · ' + Number(t.building_sf).toLocaleString() + ' SF' : ''}</li>`).join('')}${r.documents.map(x => `<li>${esc(x.title)} <small class="muted">${esc(x.kind)}</small></li>`).join('')}</ul>` : ''}
        ${(() => { const k = { Approved: 'won', Declined: 'lost', Sent: 'open', Viewed: 'open' }[e.status]; if (!k || !oOpts[k]) return ''; const head = k === 'won' ? 'Why it was won' : k === 'lost' ? 'Why it was lost' : 'Why it is still open';
          return `<h3 class="secth">${head}</h3><div class="ig"><div><label>Reason</label><select id="oReason">${oOpts[k].map(o => `<option${e.outcome_reason === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></div><div class="wide"><label>Note (optional)</label><input id="oNote" value="${esc(e.outcome_note || '')}"></div></div><p><button class="btn ghost" id="oSave">Save reason</button> <small class="muted">${e.outcome_reason ? 'Recorded: ' + esc(e.outcome_reason) + (e.outcome_by ? ' by ' + esc(e.outcome_by) : '') : 'No reason recorded yet.'}</small></p>`; })()}
        <h3 class="secth">Versions (${r.versions.length})</h3><ul class="mini">${r.versions.map(v => `<li>${v.id === e.id ? '<b>' : ''}v${v.version || 1} · ${badge(v.status)} ${money(v.proposal_total)} · ${fmtDate(v.created_at)}${v.id === e.id ? '</b> (this one)' : ` <button class="linklike" data-ver="${v.id}">open</button>`}</li>`).join('')}</ul>
        <h3 class="secth">Who viewed it</h3>${(r.views || []).length ? `<ul class="mini">${r.views.map(x => `<li>${esc(fmtWhen(x.at))} · ${esc(x.device)}${x.ip ? ' · ' + esc(x.ip) : ''}</li>`).join('')}</ul><p class="muted">Device and network of each view. A name appears only when the viewer signs in to the client portal.</p>` : '<p class="muted">No views recorded yet.</p>'}
        <h3 class="secth">Customer communications (${r.communications.length})</h3>${r.communications.length ? `<ul class="mini">${r.communications.slice(0, 10).map(m => `<li>${esc(m.subject)} <small class="muted">${fmtWhen(m.created_at)} · ${esc(m.status)}</small></li>`).join('')}</ul>` : '<p class="muted">No emails yet.</p>'}
        <h3 class="secth">Approval &amp; history</h3>${r.approval ? `<p class="flagl"><span class="warn" style="display:block;padding:6px 10px;border-radius:8px">${esc(r.approval)}</span></p>` : ''}<div class="activity">${renderActivity(r.history) || '<p class="empty">No history yet.</p>'}</div>`,
      footer: `<button class="btn ghost" data-close>Close</button>${editable ? '<button class="btn ghost" id="bEdit">Edit</button>' : ''}${['Sent', 'Viewed', 'Declined', 'Expired'].includes(e.status) || (e.status === 'Approved' && !r.contract) ? '<button class="btn ghost" id="bRevise">Revise</button>' : ''}<button class="btn" id="bSave">Save</button><button class="btn" id="bMore">${['Sent', 'Viewed'].includes(e.status) ? 'Resend / actions' : editable ? 'Send / approve…' : 'Actions…'}</button><details class="lwmore"><summary class="btn ghost">More actions</summary><div class="lwmorelist"><button class="btn ghost" id="bPdf">Download PDF</button>${e.public_token && sent ? '<button class="btn ghost" id="bPreview">Customer view</button>' : ''}<button class="btn ghost" id="bDup">Duplicate</button>${['Draft', 'Ready', 'Sent', 'Viewed'].includes(e.status) ? '<button class="btn ghost danger" id="bWithdraw">Withdraw</button>' : ''}</div></details>` });
    bindOpeners($('#drawerRoot'));
    $$('#drawerRoot [data-ver]').forEach(b => b.onclick = () => openBid(Number(b.dataset.ver)));
    $('#bPdf').onclick = () => downloadFile({ name: `${pnum(e)}-v${e.version || 1}.pdf`, url: `/api/admin/bids/${e.id}/pdf` });
    $('#bPreview') && ($('#bPreview').onclick = () => window.open('/proposal/' + e.public_token, '_blank'));
    $('#bEdit') && ($('#bEdit').onclick = () => { closeDrawer(); editEstimate(e.id); });
    $('#bMore').onclick = () => openEstimate(e.id);
    $('#bDup').onclick = async () => { try { const x = await api(`/api/admin/estimates/${e.id}/duplicate`, { method: 'POST' }); toast('Duplicated as a new draft'); await loadEstimates(); openBid(x.id || (x.estimate && x.estimate.id)); } catch (err) { toast(err.message, true); } };
    $('#oSave') && ($('#oSave').onclick = async () => { try { await api('/api/admin/sales/estimates/' + e.id + '/outcome-reason', { method: 'POST', json: { reason: $('#oReason').value, note: $('#oNote').value } }); toast('Reason saved'); openBid(e.id); } catch (err) { toast(err.message, true); } });
    $('#bSave').onclick = async () => { try { await api('/api/admin/bids/' + e.id, { method: 'PATCH', json: formObj($('#bidForm')) }); toast('Saved'); loadEstimates(); openBid(e.id); } catch (err) { toast(err.message, true); } };
    $('#bRevise') && ($('#bRevise').onclick = async () => { if (!confirm(`Create version ${(e.version || 1) + 1}? This version stays on record and its customer link closes.`)) return; try { const x = await api(`/api/admin/bids/${e.id}/revise`, { method: 'POST' }); toast(`Version ${x.version} created as a draft`); await loadEstimates(); openBid(x.id); } catch (err) { toast(err.message, true); } });
    $('#bWithdraw') && ($('#bWithdraw').onclick = async () => { const reason = await askText('Why are you withdrawing this proposal? (kept on record; the customer link will close)'); if (!reason) return; try { await api(`/api/admin/bids/${e.id}/withdraw`, { method: 'POST', json: { reason } }); toast('Withdrawn'); await loadEstimates(); openBid(e.id); } catch (err) { toast(err.message, true); } });
  }

  // Proposal follow-ups and customer texts. The office sees whether the customer opened the proposal, what follow-ups are
  // scheduled or sent, and can text the customer from the same place.
  async function loadEstFollow(id, custName) {
    const box = $('#estFollow'); if (!box) return;
    let d; try { d = await api(`/api/admin/estimates/${id}/followups`); } catch (err) { box.innerHTML = `<p class="muted">Could not load follow-ups: ${esc(err.message)}</p>`; return; }
    const v = d.viewed;
    const viewedTxt = v.count
      ? `Reviewed: opened ${v.count} time${v.count === 1 ? '' : 's'}. First ${esc(fmtWhen(v.first))}${v.count > 1 && v.last ? ', last ' + esc(fmtWhen(v.last)) : ''}.`
      : (d.sent_at ? 'Not opened yet. The customer has not viewed this proposal.' : 'Not sent yet, so there is nothing to review.');
    const defMsg = `Hello ${String(custName || '').trim().split(/\s+/)[0] || 'there'}, this is Bright Clean checking that our proposal reached you. Have you had a chance to look it over? Reply here or call (515) 303-3024 with any questions, and we will help you decide.`;
    const rows = d.followups.map(f => `<tr><td>${fmtDate(f.due_date)}</td><td>${f.channel === 'sms' ? 'Text' : 'Email'}${f.auto ? ' <small class="muted">automatic</small>' : ''}</td><td>${badge(f.status)}<small>${esc(f.result || '')}</small></td><td class="num">${f.status === 'Scheduled' ? `<button class="btn small ghost" type="button" data-fcancel="${f.id}">Cancel</button> <button class="btn small ghost" type="button" data-fsend="${f.id}">Send now</button>` : f.status === 'Failed' ? `<button class="btn small ghost" type="button" data-fsend="${f.id}">Try again</button>` : ''}</td></tr>`).join('');
    const texts = d.texts.map(t => `<li><b>${esc(fmtWhen(t.created_at))}</b> · ${esc(t.status)}${t.error ? ' <span class="err">' + esc(t.error) + '</span>' : ''}<br><small>${esc(t.body)}</small></li>`).join('');
    const d2 = new Date(todayISO() + 'T12:00:00'); d2.setDate(d2.getDate() + 2);
    box.innerHTML = `<h3 class="secth" style="margin-top:0">Follow-up &amp; reviews</h3>
      <p>${viewedTxt}</p>${(v.views || []).length ? `<ul class="mini">${v.views.slice(0, 20).map(x => `<li>${esc(fmtWhen(x.at))} · ${esc(x.device)}${x.ip ? ' · ' + esc(x.ip) : ''}</li>`).join('')}</ul><p class="muted">This shows the device and network of each view. A name appears only when the viewer signs in to the client portal.</p>` : ''}
      ${d.followups.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Due</th><th>By</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No follow-ups scheduled. A follow-up is set automatically two days after the proposal is sent.</p>'}
      <div class="formsection">Schedule a follow-up</div>
      <div class="grid"><div class="f"><label for="fuDate">Send on</label><input id="fuDate" type="date" value="${localISO(d2)}"></div>
      <div class="f"><label for="fuChan">By</label><select id="fuChan"><option value="email"${d.email ? '' : ' disabled'}>Email${d.email ? '' : ' (no address on proposal)'}</option><option value="sms"${d.phone ? '' : ' disabled'}>Text${d.phone ? '' : ' (no phone on file)'}</option></select></div>
      <div class="f wide"><label for="fuMsg">Message</label><textarea id="fuMsg" rows="4">${esc(defMsg)}</textarea></div></div>
      <button class="btn small" type="button" id="fuAdd">Schedule follow-up</button>
      <div class="formsection">Text the customer</div>
      ${d.text_ready
        ? (d.phone ? `<div class="f wide"><label for="smsBody">Message to ${esc(d.phone)}</label><textarea id="smsBody" rows="2" placeholder="Short, clear message"></textarea></div><button class="btn small" type="button" id="smsSend">Send text</button>` : '<p class="muted">No phone number on file. Add one on the customer record.</p>')
        : '<p class="muted">Texting is not set up yet. Texting needs Twilio settings added in Render (owner item).</p>'}
      ${d.texts.length ? `<div class="formsection">Texts sent</div><ul class="mini">${texts}</ul>` : ''}`;
    const again = () => loadEstFollow(id, custName);
    $('#fuAdd').onclick = async () => {
      try { await api(`/api/admin/estimates/${id}/followups`, { method: 'POST', json: { due_date: $('#fuDate').value, channel: $('#fuChan').value, message: $('#fuMsg').value } }); toast('Follow-up scheduled'); again(); }
      catch (err) { toast(err.message, true); }
    };
    box.querySelectorAll('[data-fcancel]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/estimates/${id}/followups/${b.dataset.fcancel}/cancel`, { method: 'POST', json: {} }); toast('Follow-up cancelled'); again(); } catch (err) { toast(err.message, true); } });
    box.querySelectorAll('[data-fsend]').forEach(b => b.onclick = async () => {
      if (!confirm('Send this follow-up to the customer now?')) return;
      try { const r = await api(`/api/admin/estimates/${id}/followups/${b.dataset.fsend}/send`, { method: 'POST', json: {} }); toast(r.ok ? 'Follow-up sent' : 'Not sent: ' + (r.result || 'see the status'), !r.ok); again(); } catch (err) { toast(err.message, true); }
    });
    if ($('#smsSend')) $('#smsSend').onclick = async () => {
      const body = $('#smsBody').value.trim(); if (!body) return toast('Write the text first.', true);
      if (!confirm('Send this text to the customer now?')) return;
      try { await api(`/api/admin/estimates/${id}/sms`, { method: 'POST', json: { body } }); toast('Text sent'); again(); } catch (err) { toast(err.message, true); again(); }
    };
  }

  async function openEstimate(id) {
    let e;
    try { e = (await api('/api/admin/estimates/' + id)).estimate; } catch (err) { return toast(err.message, true); }
    const url = location.origin + '/proposal/' + e.public_token;
    const items = e.line_items || [];
    // Proposal workstation: a summary strip on top; Email to customer stays visible; the less-used actions sit under More actions.
    const pTiles = [[e.option_count && !e.option_chosen ? 'From' : 'Total', money(e.proposal_total)], ['Status', esc(e.status || 'Draft')], ['Sent', e.sent_at ? esc(fmtDate(e.sent_at)) : 'Not yet'], ['Viewed', e.viewed_at ? esc(String(e.view_count || 1)) + ' view(s)' : 'Not yet'], ['Valid through', esc(fmtDate(e.expires_on) || '—')]];
    const pMore = `<details class="lwmore"><summary class="btn ghost">More actions</summary><div class="lwmorelist"><a class="btn ghost" href="${esc(url)}?preview=1" target="_blank" rel="noopener">Preview customer view</a><button class="btn ghost" id="eCopy">Copy link</button><button class="btn ghost" id="eEdit"${e.status === 'Approved' ? ' disabled title="Approved proposals are locked. Duplicate to change."' : ''}>Edit</button><button class="btn ghost" id="eDup">Duplicate</button><button class="btn ghost" id="eArch">${e.archived_at ? 'Restore' : 'Archive'}</button><button class="btn danger" id="eDel"${e.status === 'Approved' ? ' disabled title="Approved proposals are kept for your records."' : ''}>Delete</button></div></details>`;
    openDrawer({
      title: e.project_name || 'Proposal #' + e.id,
      sub: `${e.customer_name}${e.company ? ' · ' + e.company : ''} · created ${fmtDate(e.created_at)}`,
      body: `
        <div class="snaptiles">${pTiles.map(([k, v]) => `<div class="snaptile"><small>${k}</small><b>${v}</b></div>`).join('')}</div>
        ${e.flags && e.flags.length ? `<ul class="flagl">${e.flags.map(f => `<li class="${f.level}">${esc(f.text)}</li>`).join('')}</ul>` : ''}
        <dl class="facts">
          <dt>Customer</dt><dd>${e.customer_id ? `<button class="linklike" id="eCust">Open customer profile →</button>` : `<span class="muted">No customer record matches this company or email yet</span>`}</dd>
          <dt>Contract</dt><dd>${e.contract_id ? `<button class="linklike" id="eContract">Open contract #${e.contract_id}</button>`
      : e.status === 'Approved' ? `<button class="btn small" type="button" id="eMakeContract">Create contract &amp; project</button> <small class="muted">No second approval needed.</small>`
      : ['Declined', 'Withdrawn'].includes(e.status) ? '<span class="muted">Not available for a declined or withdrawn proposal.</span>'
      : `<button class="btn small ghost" type="button" id="eOffline">Customer approved outside the portal</button> <small class="muted">Owner or manager. Needs a reason, kept on record.</small>`}</dd>
          <dt>${e.option_count && !e.option_chosen ? 'From (lowest option)' : 'Proposal total'}</dt><dd><b style="font-size:20px;color:var(--navy)">${money(e.proposal_total)}</b>${e.option_count && !e.option_chosen ? ` <span class="muted">· ${e.option_count} options, ${money(e.option_min)} to ${money(e.option_max)}. The client picks one.</span>` : ''}</dd>
          ${Number(e.tax_pct) > 0 ? `<dt>Subtotal before tax</dt><dd>${money(e.proposal_total / (1 + Number(e.tax_pct) / 100))}</dd><dt>Tax (${Number(e.tax_pct)}%)</dt><dd>${money(e.proposal_total - e.proposal_total / (1 + Number(e.tax_pct) / 100))}</dd>` : ''}
          ${Number(e.total_cost) > 0 && !(e.option_count && !e.option_chosen) ? `<dt>Cost incl. overhead</dt><dd>${money(e.total_cost)} · ${Number(e.labor_hours || 0).toFixed(1)} labor hours</dd>
          <dt>Gross margin</dt><dd>${Math.round((1 - e.total_cost / (e.proposal_total / (1 + Number(e.tax_pct || 0) / 100))) * 1000) / 10}% · profit ${money(e.proposal_total / (1 + Number(e.tax_pct || 0) / 100) - e.total_cost)}</dd>` : `<dt>Cost &amp; margin</dt><dd class="muted">${e.option_count && !e.option_chosen ? 'Margin is worked out for the option the client picks.' : 'No costs entered, so margin can\x27t be calculated.'} Add labor and costs (or price it from a takeoff) to see profit.</dd>`}
          <dt>Email</dt><dd>${esc(e.email || '— add one to email the proposal')}</dd>
          <dt>Site</dt><dd>${esc(e.site_address || '—')}</dd>
          <dt>Valid through</dt><dd>${fmtDate(e.expires_on)}</dd>
          <dt>Crew plan</dt><dd>${Number(e.crew_days || 0).toFixed(1)} crew days · ${Number(e.visits || 1)} visit(s) · crew of ${Number(e.crew_size || 1)}</dd>
          <dt>Sent</dt><dd>${e.sent_at ? esc(fmtWhen(e.sent_at)) : 'Not emailed yet'}</dd>
          <dt>Customer viewed</dt><dd>${e.viewed_at ? `First ${esc(fmtWhen(e.viewed_at))}${e.view_count > 1 ? ` · ${e.view_count} views, last ${esc(fmtWhen(e.last_viewed_at))}` : ''}` : 'Not yet'}</dd>
          ${e.decided_at ? `<dt>Decision</dt><dd>${badge(e.status)} ${esc(fmtWhen(e.decided_at))}${e.decision_ip ? ' · by the customer online' : ' · set in admin'}</dd>` : ''}
          ${e.lead_id ? `<dt>From lead</dt><dd><button class="linklike" data-lead="${e.lead_id}">Lead #${e.lead_id}</button></dd>` : ''}
        </dl>
        <div class="card" id="estOpts" style="margin:10px 0"></div>
        <div class="card" id="estIns" style="margin:10px 0"></div>
        <div class="card" id="estFiles" style="margin:10px 0"><h3 class="secth" style="margin-top:0">Attached files</h3><p class="muted">Loading…</p></div>
        <div id="apprBox"></div>
        <div class="card" id="estFollow" style="margin:10px 0"></div>
        <div class="grid"><div class="f"><label for="es">Status</label><select id="es"${e.decision_ip ? ' disabled' : ''}>${options(STATUS.estimates.filter(x => x !== 'Approved' || e.status === 'Approved'), e.status)}</select><span class="hint">${e.decision_ip ? 'Locked: the customer made this decision online. Duplicate the proposal to revise it.' : 'Updates automatically when the customer views, approves or declines.'}</span></div></div>
        <div class="formsection">Scope</div><div class="pre">${esc(e.scope)}</div>
        ${items.length ? `<div class="formsection">Line items</div><table class="t"><tbody>${items.map(i => `<tr><td>${esc(i.description)}</td><td class="num">${money(i.amount)}</td></tr>`).join('')}</tbody></table>` : ''}
        ${e.terms ? `<div class="formsection">Terms</div><div class="pre">${esc(e.terms)}</div>` : ''}
        <div class="formsection">Copies</div>
        <div class="f wide"><label for="eCc">Cc (optional)</label><input id="eCc" type="text" autocomplete="off" placeholder="name@company.com, other@company.com"><small class="muted">Sent to the customer's address above, with a copy to these addresses. Everyone on the email can see all addresses.</small></div>
        <div class="formsection">Customer link</div>
        <div class="f"><input readonly value="${esc(url)}" id="eUrl" aria-label="Customer proposal link"></div>`,
      footer: `
        <button class="btn" id="eSend"${e.email ? '' : ' disabled title="Add a customer email first"'}>Email to customer</button>
        ${pMore}
        <span class="grow"></span>`
    });
    const ec = $('#eCust'); if (ec) ec.onclick = () => { closeDrawer(); go('customers'); setTimeout(() => openCustomerPage(e.customer_id), 350); };
    const mc = $('#eMakeContract'); if (mc) mc.onclick = async () => { mc.disabled = true; try { const r = await api(`/api/admin/estimates/${e.id}/create-contract`, { method: 'POST' }); toast('Contract #' + r.contract_id + ' created'); closeDrawer(); go('contracts'); setTimeout(() => openContract(r.contract_id), 350); } catch (err) { mc.disabled = false; toast(err.message, true); } };
    const off = $('#eOffline'); if (off) off.onclick = async () => { const note = await askText('How did the customer approve? (kept on record, for example: signed paper copy received)'); if (!note || !note.trim()) return; try { await api(`/api/admin/estimates/${e.id}/record-approval`, { method: 'POST', json: { note: note.trim() } }); toast('Approval recorded'); openEstimate(e.id); } catch (err) { toast(err.message, true); } };
    const ct = $('#eContract'); if (ct) ct.onclick = () => { closeDrawer(); go('contracts'); setTimeout(() => openContract(e.contract_id), 350); };
    const loadEstFiles = async () => { const box = $('#estFiles'); if (!box) return; let f = []; try { f = (await api(`/api/admin/estimates/${e.id}/files`)).files; } catch { /* */ }
      box.innerHTML = `<h3 class="secth" style="margin-top:0">Attached files</h3>${f.length ? `<ul class="plain">${f.map(x => `<li style="margin:4px 0">📎 <a href="#" data-fdl="${x.id}">${esc(x.title || x.file_name)}</a> <small class="muted">${esc(x.kind)} · ${(x.size / 1024).toFixed(0)} KB · ${esc(fmtDate(x.created_at))}${x.uploaded_by ? ' · ' + esc(x.uploaded_by) : ''}</small></li>`).join('')}</ul>` : '<p class="muted">No files attached yet.</p>'}
        <label class="btn small ghost" style="cursor:pointer">Attach file<input type="file" id="estFileIn" hidden multiple></label> <small class="muted">Also saved to the customer's documents.</small>`;
      $$('#estFiles [data-fdl]').forEach(a => a.onclick = ev => { ev.preventDefault(); const x = f.find(y => y.id === Number(a.dataset.fdl)); downloadFile({ name: x.file_name, url: x.file_url }); });
      $('#estFileIn').onchange = async ev => { const files = [...ev.target.files]; if (!files.length) return; const fd = new FormData(); files.forEach(x => fd.append('files', x)); fd.append('kind', 'Proposal'); fd.append('estimate_id', e.id); if (e.customer_id) fd.append('customer_id', e.customer_id);
        if (files.length === 1) fd.append('title', files[0].name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' '));
        try { const r = await fetch('/api/admin/documents', { method: 'POST', headers: { 'X-BC-CSRF': '1' }, body: fd }); const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Upload failed'); toast(`${files.length} file(s) attached`); loadEstFiles(); } catch (err) { toast(err.message, true); } };
    };
    loadEstFiles();
    loadEstIns(e.id);
    loadEstOptions(e.id);
    loadEstFollow(e.id, e.customer_name);
    bindOpeners($('#drawerRoot'));
    api(`/api/admin/estimates/${e.id}/approval`).then(ap => {
      const box = $('#apprBox'); if (!box) return;
      if (ap.blocked) { box.innerHTML = `<div class="needs" style="background:var(--redbg);color:var(--red)"><b>Can't be sent yet:</b> ${esc(ap.blocked)}</div>`; return; }
      if (!ap.required) { box.innerHTML = ''; return; }
      const ok = ap.approval && ap.approval.valid;
      box.innerHTML = `<div class="formsection">Approval</div><ul class="needs">${ap.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`
        + (ok ? `<p><span class="badge green">Approved</span> by ${esc(ap.approval.approved_by || 'owner')} ${esc(fmtWhen(ap.approval.created_at))}${ap.approval.note ? ' — ' + esc(ap.approval.note) : ''}</p>`
          : `${ap.approval ? '<p class="muted">An earlier approval no longer applies because the proposal was edited.</p>' : ''}${ap.can_approve ? '<div class="grid"><div class="f wide"><label for="apNote">Approval note (optional)</label><input id="apNote" placeholder="Why this is OK to send"></div></div><button class="btn" type="button" id="apGo">Approve for sending</button>' : '<p class="muted">Waiting for the owner to approve.</p>'}`);
      if ($('#apGo')) $('#apGo').onclick = async () => {
        try { await api(`/api/admin/estimates/${e.id}/approve`, { method: 'POST', json: { note: $('#apNote').value } }); toast('Approved for sending'); openEstimate(e.id); }
        catch (err) { toast(err.message, true); }
      };
    }).catch(() => { /* approval info optional */ });
    // Approval-aware actions: the owner (or a manager) approves and acts in one step; staff send the owner a request.
    const clearApproval = async action => {
      const ap = await api(`/api/admin/estimates/${e.id}/approval`);
      if (ap.blocked) { toast(ap.blocked, true); return false; }
      if (!ap.required || (ap.approval && ap.approval.valid)) return true;
      const why = ap.reasons.map(r => '• ' + r).join('\n');
      if (ap.can_approve) {
        if (!confirm(`This proposal needs approval before it ${action}:\n${why}\n\nYou can approve it. Approve and continue?`)) return false;
        await api(`/api/admin/estimates/${e.id}/approve`, { method: 'POST', json: { note: `Approved by ${$('#whoEmail').textContent} when it ${action}` } });
        return true;
      }
      if (confirm(`This proposal needs owner approval before it ${action}:\n${why}\n\nSend the owner an approval request?`)) {
        await api(`/api/admin/estimates/${e.id}/request-approval`, { method: 'POST' }); toast('Approval request sent to the owner');
      }
      return false;
    };
    $('#es').onchange = async ev => {
      const to = ev.target.value;
      if (to === 'Sent' && !confirm('Mark this proposal Sent? This only changes the status. It does not email the customer. Use Email to customer to send it.')) { ev.target.value = e.status; return; }
      try {
        if (['Sent', 'Approved'].includes(to) && ['Draft', 'Ready'].includes(e.status) && !(await clearApproval(to === 'Sent' ? 'goes to the customer' : 'is marked approved'))) { ev.target.value = e.status; return; }
        await api('/api/admin/estimates/' + e.id, { method: 'PATCH', json: { status: to } }); toast('Status updated'); openEstimate(e.id); loadEstimates();
      }
      catch (err) { ev.target.value = e.status; toast(err.message, true); }
    };
    $('#eCopy').onclick = () => copyText(url, $('#eUrl'), 'Link copied');
    $('#eSend').onclick = async () => {
      try { if (!(await clearApproval('goes to the customer'))) return; } catch (err) { return toast(err.message, true); }
      const ccRaw = (($('#eCc') && $('#eCc').value) || '').trim();
      if (!confirm(`Email this proposal to ${e.email}${ccRaw ? ' (cc ' + ccRaw + ')' : ''}?`)) return;
      try { let r; try { r = await api(`/api/admin/estimates/${e.id}/send`, { method: 'POST', json: { cc: ccRaw } }); } catch (er) { if (/was due/.test(er.message) && confirm(er.message + '\n\nSend it anyway?')) r = await api(`/api/admin/estimates/${e.id}/send`, { method: 'POST', json: { late_ok: true, cc: ccRaw } }); else throw er; } toast(r.message || 'Sent'); closeDrawer(); loadEstimates(); }
      catch (err) { toast(err.message, true); }
    };
    $('#eEdit').onclick = () => { closeDrawer(); editEstimate(e.id); };
    $('#eDup').onclick = async () => {
      try { const r = await api(`/api/admin/estimates/${e.id}/duplicate`, { method: 'POST' }); toast('Copy created'); closeDrawer(); editEstimate(r.id); }
      catch (err) { toast(err.message, true); }
    };
    $('#eArch').onclick = async () => {
      const restore = !!e.archived_at;
      if (!restore && !confirm('Archive this proposal? It stays on record but leaves the Command Center and Reports totals. You can restore it later.')) return;
      try { await api('/api/admin/estimates/' + e.id + '/archive', { method: 'POST', json: { archive: !restore } }); toast(restore ? 'Proposal restored' : 'Proposal archived'); closeDrawer(); load(state.view); }
      catch (err) { toast(err.message, true); }
    };
    $('#eDel').onclick = async () => {
      if (!confirm('Delete this proposal? The customer link will stop working. This can’t be undone.')) return;
      try { await api('/api/admin/estimates/' + e.id, { method: 'DELETE' }); toast('Proposal deleted'); closeDrawer(); load(state.view); }
      catch (err) { toast(err.message, true); }
    };
  }

  // Estimator form
  const ef = $('#estimateForm');

  // ---------- Pick an existing customer to fill the estimate ----------
  const pickerCss = document.createElement('style');
  pickerCss.textContent = '.cpick{position:absolute;left:0;right:0;top:100%;z-index:50;background:#fff;border:1px solid #d6dde6;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.12);max-height:260px;overflow:auto;margin-top:4px}.cpick button{display:block;width:100%;text-align:left;background:none;border:0;padding:8px 10px;cursor:pointer;font:inherit;color:inherit}.cpick button:hover{background:#eef4fb}.cpick small{display:block;color:#5b6b7c}';
  document.head.appendChild(pickerCss);
  let pickerCustomers = null;
  async function customersForPicker() {
    if (!pickerCustomers) { try { pickerCustomers = (await api('/api/admin/customers')).customers || []; } catch { pickerCustomers = []; } }
    return pickerCustomers;
  }
  function fillFromCustomer(c) {
    const set = (k, v) => { if (ef.elements[k] && v) ef.elements[k].value = v; };
    set('customer_name', c.name); set('company', c.company); set('email', c.email); set('site_address', c.address);
    toast('Customer details filled in from ' + (c.company || c.name || 'the customer record'));
  }
  function attachCustomerPicker(input) {
    const wrap = input && input.closest('.f'); if (!wrap) return;
    wrap.style.position = 'relative';
    const box = document.createElement('div'); box.className = 'cpick'; box.hidden = true; wrap.appendChild(box);
    const show = async () => {
      const q = input.value.trim().toLowerCase(); if (q.length < 2) { box.hidden = true; return; }
      const hits = (await customersForPicker()).filter(c => [c.name, c.company, c.email, c.phone].join(' ').toLowerCase().includes(q)).slice(0, 8);
      if (!hits.length) { box.hidden = true; return; }
      box.innerHTML = hits.map(c => '<button type="button" data-cid="' + c.id + '"><b>' + esc(c.company || c.name || 'Customer') + '</b><small>' + esc([c.name, c.email, c.phone].filter(Boolean).join(' · ')) + '</small></button>').join('');
      box.hidden = false;
    };
    input.addEventListener('input', show);
    input.addEventListener('focus', show);
    input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 150));
    box.addEventListener('mousedown', ev => {
      const b = ev.target.closest('[data-cid]'); if (!b) return; ev.preventDefault();
      const c = (pickerCustomers || []).find(x => String(x.id) === b.dataset.cid); if (!c) return;
      fillFromCustomer(c); box.hidden = true;
    });
  }
  attachCustomerPicker(ef.elements.customer_name);
  attachCustomerPicker(ef.elements.company);
  // Customer picker for any form (invoices): picks an existing customer and fills the form.
  function attachFormPicker(input, onPick) {
    const wrap = input && input.closest('.f'); if (!wrap) return;
    wrap.style.position = 'relative';
    const box = document.createElement('div'); box.className = 'cpick'; box.hidden = true; wrap.appendChild(box);
    const show = async () => {
      const q = input.value.trim().toLowerCase(); if (q.length < 2) { box.hidden = true; return; }
      const hits = (await customersForPicker()).filter(c => [c.name, c.company, c.email, c.phone].join(' ').toLowerCase().includes(q)).slice(0, 8);
      if (!hits.length) { box.hidden = true; return; }
      box.innerHTML = hits.map(c => '<button type="button" data-cid="' + c.id + '"><b>' + esc(c.company || c.name || 'Customer') + '</b><small>' + esc([c.name, c.email, c.phone].filter(Boolean).join(' · ')) + '</small></button>').join('');
      box.hidden = false;
    };
    input.addEventListener('input', show);
    input.addEventListener('focus', show);
    input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 150));
    box.addEventListener('mousedown', ev => {
      const b = ev.target.closest('[data-cid]'); if (!b) return; ev.preventDefault();
      const c = (pickerCustomers || []).find(x => String(x.id) === b.dataset.cid); if (!c) return;
      onPick(c); box.hidden = true;
    });
  }
  // Fills an invoice form from a customer record and links the invoice to that customer.
  function fillInvoiceCustomer(form, c) {
    const set = (k, v) => { if (form.elements[k]) form.elements[k].value = v || ''; };
    set('customer_name', c.name); set('company', c.company); set('email', c.email);
    if (form.elements.customer_id) form.elements.customer_id.value = c.id;
    toast('Linked to ' + (c.company || c.name || 'customer'));
  }
  const DEFAULTS = { area_sqft: 0, production_rate: 0, labor_hours: 0, labor_rate: 0, supplies_cost: 0, equipment_cost: 0, other_cost: 0, overhead_pct: 10, margin_pct: 25, tax_pct: 0, visits: 1, crew_size: 1, shift_hours: 8, travel_cost: 0, mobilization_cost: 0, subcontractor_cost: 0, disposal_cost: 0, insurance_pct: 0, contingency_pct: 0, minimum_charge: 0 };
  const EXTRA_KEYS = ['property_type', 'dwelling_units', 'offices', 'office_rooms', 'rooms', 'bathrooms', 'visits', 'weekly_hours', 'crew_size', 'shift_hours', 'travel_cost', 'mobilization_cost', 'subcontractor_cost', 'disposal_cost', 'insurance_pct', 'contingency_pct', 'minimum_charge', 'template_key', 'windows_interior_panes', 'windows_interior_rate', 'windows_exterior_panes', 'windows_exterior_rate', 'windows_cost'];
  let templates = [];
  async function loadTemplates() {
    if (templates.length) return;
    try { templates = (await api('/api/admin/templates')).templates || []; } catch { return; }
    $('#eT').innerHTML = '<option value="">No template</option>' + templates.map(t => `<option value="${esc(t.key)}">${esc(t.name)}</option>`).join('');
  }
  $('#eT').addEventListener('change', () => {
    const t = templates.find(x => x.key === $('#eT').value); if (!t) return;
    const f = ef.elements;
    if (f.scope.value.trim() && !confirm('Replace the current scope and terms with this template?')) return;
    f.scope.value = t.scope || ''; f.terms.value = t.terms || '';
    if (t.production_rate) f.production_rate.value = t.production_rate;
    if (t.labor_rate) f.labor_rate.value = t.labor_rate;
    calcEstimate();
  });

  function openEstimator(est, lead) {
    ef.reset();
    pickerCustomers = null;
    ef.elements.id.value = '';
    Object.entries(DEFAULTS).forEach(([k, v]) => { ef.elements[k].value = v; });
    // A new estimate starts at the company sales tax rate (Settings), the same rate invoices use.
    if (!est) api('/api/admin/ledger/rates').then(j => { const r = ((j && j.rates) || []).find(x => x.key === 'sales_tax_rate_pct'); if (r && ef.elements.id.value === '') { ef.elements.tax_pct.value = r.value; calcEstimate(); } }).catch(() => {});
    if (!est) api('/api/admin/labor-assumptions').then(j => { if (ef.elements.id.value === '' && j && j.labor) ef.elements.labor_rate.value = j.labor.productive_labor_hour_cost; }).catch(() => {});
    const d = localISO(new Date(Date.now() + 30 * 864e5));
    ef.elements.expires_on.value = d;
    ef.elements.use_line_items.checked = false;
    loadTemplates();
    scopeLines = []; loadScopeLibrary();
    if (lead) {
      try { const ik = lead.intake ? JSON.parse(lead.intake) : null; if (ik && ik.category) $('#slCat').dataset.want = ik.category; } catch { /* no intake */ }
      Object.entries({
        lead_id: lead.id || '', customer_name: lead.contact_name || '', company: lead.company || '', email: lead.email || '',
        project_name: lead.project_name || '', site_address: lead.address || '',
        area_sqft: parseFloat(String(lead.square_footage || '').replace(/,/g, '')) || 0,
        property_type: lead.property_type || '', dwelling_units: lead.dwelling_units || 0, offices: lead.offices || 0, office_rooms: lead.office_rooms || 0, rooms: lead.rooms || 0, bathrooms: lead.bathrooms || 0,
        scope: lead.id ? [lead.service && 'Requested services: ' + lead.service, lead.details].filter(Boolean).join('\n\n') : ''
      }).forEach(([k, v]) => { if (ef.elements[k]) ef.elements[k].value = v; });
    }
    if (est) {
      ['id', 'lead_id', 'customer_name', 'company', 'email', 'project_name', 'site_address', 'scope', 'area_sqft', 'production_rate', 'labor_rate', 'supplies_cost', 'equipment_cost', 'other_cost', 'overhead_pct', 'margin_pct', 'tax_pct', 'expires_on', 'terms']
        .forEach(k => { if (ef.elements[k]) ef.elements[k].value = est[k] ?? ''; });
      // M6: pin labor hours only when the saved total is not what the estimate's own lines or area/rate produce.
      // Otherwise reopening would freeze the labor and ignore later scope-line changes.
      scopeLines = (est.line_items || []).filter(i => i.scope_id);
      const visitsSaved = Math.max(1, Number(est.visits) || 1);
      const derived = est.area_sqft && est.production_rate ? est.area_sqft / est.production_rate : scopeLines.reduce((t, l) => t + Number(l.hours || 0), 0);
      const perVisitSaved = (Number(est.labor_hours) || 0) / visitsSaved;
      ef.elements.labor_hours.value = Math.abs(derived - perVisitSaved) > 0.01 ? +perVisitSaved.toFixed(2) : 0;
      ef.elements.line_items_text.value = (est.line_items || []).filter(i => !i.scope_id).map(i => `${i.description} | ${i.amount}`).join('\n');
      $('#slCat').dataset.want = est.scope_category || '';
      EXTRA_KEYS.forEach(k => { if (ef.elements[k] && est[k] !== undefined && est[k] !== null) ef.elements[k].value = est[k]; });
      ef.elements.use_line_items.checked = !!est.use_line_items;
    }
    if (!est && !(lead && lead.intake)) $('#slCat').dataset.want = '';
    syncScopeCat(); renderScopeLines();
    { const ob = $('#estOptsForm'); if (ob) { ob.innerHTML = ''; estOptionsSubtotal = null; if (est) loadEstOptions(est.id, ob); else { pendingEstOptions = []; loadEstOptions(null, ob); } } }
    $('#estTitle').textContent = est ? `Edit estimate — ${est.project_name || est.customer_name}` : 'New estimate';
    $('#estSave').textContent = est ? 'Save changes' : 'Save estimate';
    $('#estMsg').textContent = '';
    calcEstimate();
    ensureProposalLead();
    go('estimator');
  }
  async function editEstimate(id) {
    try { openEstimator((await api('/api/admin/estimates/' + id)).estimate); } catch (err) { toast(err.message, true); }
  }

  // ---------- Scope library lines on estimates ----------
  let scopeLines = [];
  async function loadScopeLibrary() {
    if (!scopeState.items.length) {
      try { Object.assign(scopeState, await api('/api/admin/scopes')); } catch { return; }
    }
    syncScopeCat();
  }
  function syncScopeCat() {
    const sel = $('#slCat'), want = sel.dataset.want ?? sel.value;
    sel.innerHTML = '<option value="">Service category…</option>' + Object.entries(scopeState.categories || {}).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('');
    sel.value = want || ''; sel.dataset.prev = sel.value; delete sel.dataset.want;
    fillScopeItems();
  }
  function fillScopeItems() {
    const cat = $('#slCat').value, sel = $('#slItem');
    $('#slPhaseRow').hidden = cat !== 'construction';
    const items = scopeState.items.filter(i => i.active && i.category === cat);
    sel.disabled = !cat;
    sel.innerHTML = !cat ? '<option value="">Choose a category first</option>'
      : '<option value="">Choose an item…</option>' + items.map(i => `<option value="${i.id}"${i.missing.length ? ' disabled' : ''}>${esc(i.name)} — per ${esc(i.unit)}${i.missing.length ? ' (needs rates)' : ''}</option>`).join('');
    const ready = items.filter(i => !i.missing.length).length;
    $('#slHint').textContent = cat && !ready ? 'No items in this category have rates yet. Add production rates and prices under Cleaning scopes to price from the library.'
      : 'Only items from the chosen category can be used, so construction work is never priced with janitorial rates. Lines are priced from your rates in Cleaning scopes; saving re-prices them at the current rates.';
  }
  $('#slCat').addEventListener('change', e => {
    const sel = e.target, other = scopeLines.filter(l => l.category !== sel.value);
    if (other.length && !confirm(`Changing the category removes ${other.length} library line(s) from another category. Continue?`)) { sel.value = sel.dataset.prev || ''; return; }
    scopeLines = scopeLines.filter(l => l.category === sel.value);
    sel.dataset.prev = sel.value; fillScopeItems(); renderScopeLines(); calcEstimate();
  });
  function priceLine(it, qty) {
    const hours = it.production_rate > 0 ? qty / it.production_rate : 0;
    const laborRate = Number(ef.elements.labor_rate.value) || 0;
    const amount = it.pricing_method === 'hourly' ? hours * laborRate : it.pricing_method === 'lump_sum' ? it.unit_price : qty * it.unit_price;
    const r = n => Math.round(n * 100) / 100;
    return { scope_id: it.id, description: `${it.name} (${Number.isInteger(qty) ? qty.toLocaleString('en-US') : r(qty)} ${it.unit})`, category: it.category, unit: it.unit,
      quantity: qty, unit_price: it.unit_price, production_rate: it.production_rate || 0, pricing_method: it.pricing_method, hours: r(hours), amount: r(amount) };
  }
  function repriceHourly() {
    scopeLines = scopeLines.map(l => { const it = scopeState.items.find(i => i.id === l.scope_id); return it && l.pricing_method === 'hourly' ? priceLine(it, l.quantity) : l; });
    renderScopeLines();
  }
  $('#slAdd').addEventListener('click', () => {
    const it = scopeState.items.find(i => i.id === Number($('#slItem').value));
    const qty = Number(String($('#slQty').value).replace(/,/g, ''));
    if (!it) { toast('Choose a scope item.', true); return; }
    if (!Number.isFinite(qty) || qty <= 0) { toast('Enter a quantity above zero.', true); $('#slQty').focus(); return; }
    scopeLines.push(priceLine(it, qty));
    if (scopeLines.length === 1 && !parseLines(ef.elements.line_items_text.value).length) ef.elements.use_line_items.checked = true;
    $('#slQty').value = ''; $('#slItem').value = '';
    renderScopeLines(); calcEstimate();
  });
  $('#slPhases').addEventListener('click', () => {
    const sf = Number(String(ef.elements.area_sqft.value).replace(/,/g, ''));
    if (!(sf > 0)) { toast('Enter the building square footage first.', true); ef.elements.area_sqft.focus(); return; }
    const phases = ['Clean #1', 'Clean #2', 'Clean #3'].map(p => scopeState.items.find(i => i.active && i.category === 'construction' && i.name.startsWith(p) && !i.missing.length));
    const missingPh = ['Clean #1', 'Clean #2', 'Clean #3'].filter((p, i) => !phases[i]);
    if (missingPh.length) { toast(`Add a priced ${missingPh.join(', ')} item under Cleaning scopes first.`, true); return; }
    scopeLines = scopeLines.filter(l => !phases.some(p => p.id === l.scope_id));
    phases.forEach(it => scopeLines.push(priceLine(it, sf)));
    if (!parseLines(ef.elements.line_items_text.value).length) ef.elements.use_line_items.checked = true;
    renderScopeLines(); calcEstimate(); toast(`Added 3 phases at ${sf.toLocaleString()} SF`);
  });
  function renderScopeLines() {
    $('#slWrap').hidden = !scopeLines.length;
    $('#slRows').innerHTML = scopeLines.map((l, i) => `<tr><td>${esc(l.description)}<small>${l.pricing_method === 'hourly' ? 'Hourly' : l.pricing_method === 'lump_sum' ? 'Lump sum' : money(l.unit_price) + ' / ' + esc(l.unit)}${Number(l.production_rate) > 0 ? ` · ${Number(l.production_rate).toLocaleString()} ${esc(l.unit)}/hr` : ''}</small></td><td class="num">${Number(l.quantity).toLocaleString()}</td><td class="num">${Number(l.hours).toFixed(2)}</td><td class="num">${money(l.amount)}</td><td><button type="button" class="btn ghost" data-slrm="${i}" aria-label="Remove line">Remove</button></td></tr>`).join('');
    $$('[data-slrm]').forEach(b => b.onclick = () => { scopeLines.splice(Number(b.dataset.slrm), 1); renderScopeLines(); calcEstimate(); });
  }

  function parseLines(text) {
    return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
      const i = line.lastIndexOf('|');
      const description = (i >= 0 ? line.slice(0, i) : line).trim();
      const amount = i >= 0 ? Number(line.slice(i + 1).replace(/[$,\s]/g, '')) || 0 : 0;
      return { description, amount };
    });
  }

  // Overtime per person per week, same rule as overtimeManHours in estimating.js (weekly 0 = whole job in one week).
  function overtimeManHours(hours, weekly, crew) {
    if (!(hours > 0)) return 0;
    const wk = weekly > 0 ? Math.min(hours, weekly) : hours;
    const fullWeeks = Math.floor(hours / wk + 1e-9);
    const rest = Math.max(0, hours - fullWeeks * wk);
    const over = man => crew * Math.max(0, man / crew - 40);
    return fullWeeks * over(wk) + over(rest);
  }
  // Mirrors estimating.js on the server.
  function estimateMath(v) {
    const n = k => Math.max(0, Number(v[k] || 0));
    const visits = Math.max(1, n('visits') || 1);
    const scopeHours = scopeLines.reduce((t, l) => t + Number(l.hours || 0), 0);
    const perVisit = n('labor_hours') || (n('area_sqft') && n('production_rate') ? n('area_sqft') / n('production_rate') : 0) || scopeHours;
    const hours = perVisit * visits;
    const crew = Math.max(1, n('crew_size') || 1);
    const overtime = overtimeManHours(hours, n('weekly_hours'), crew);
    const labor = hours * n('labor_rate') + overtime * n('labor_rate') * 0.5;
    const windowsTotal = n('windows_interior_panes') * n('windows_interior_rate') + n('windows_exterior_panes') * n('windows_exterior_rate');
    const direct = labor + n('supplies_cost') + n('equipment_cost') + n('other_cost') + n('travel_cost') * visits + n('mobilization_cost') + n('subcontractor_cost') + n('disposal_cost') + n('windows_cost');
    const insurance = direct * n('insurance_pct') / 100;
    const contingency = (direct + insurance) * n('contingency_pct') / 100;
    const overhead = (direct + insurance + contingency) * n('overhead_pct') / 100;
    const cost = direct + insurance + contingency + overhead;
    let price = cost / (1 - Math.min(90, n('margin_pct')) / 100);
    const items = [...scopeLines, ...parseLines(v.line_items_text)];
    // Unit-condition add-on (price book), on any deep clean line. Same rule as lineItemsOf in estimating.js.
    const condLevels = { light: 40, moderate: 60, heavy: 80 };
    const condAmount = condLevels[String(v.unit_condition || '').toLowerCase()] || 0;
    const isDeep = items.some(i => /deep/i.test(i.description) && !/add-on/i.test(i.description));
    const condition = condAmount && isDeep ? condAmount : 0;
    if (condition) items.push({ description: 'Unit condition add-on', amount: condition });
    const itemsTotal = items.reduce((s, i) => s + i.amount, 0);
    const useItems = !!v.use_line_items && itemsTotal > 0;
    if (useItems) price = itemsTotal;
    price += windowsTotal; // windows are always added, even when line items are the price
    if (!useItems) price += condition; // cost pricing: the add-on is priced too
    const minApplied = !useItems && n('minimum_charge') > 0 && price < n('minimum_charge');
    if (minApplied) price = n('minimum_charge');
    const total = price * (1 + n('tax_pct') / 100);
    const crewDays = hours / (Math.max(1, n('crew_size') || 1) * (n('shift_hours') || 8));
    return { hours, cost, price, total, crewDays, items, itemsTotal, useItems, minApplied, n };
  }
  function calcEstimate() {
    const v = formObj(ef);
    const m = estimateMath(v), n = m.n;
    $('#cHours').textContent = m.hours.toFixed(2);
    $('#cCost').textContent = money(m.cost);
    $('#cProfit').textContent = money(m.price - m.cost);
    $('#cTotal').textContent = money(m.total);
    if (estOptionsSubtotal != null && ef.elements.id.value === String(estOptionsFor)) {
      // With price options, the total is the option price, as the server saves it.
      $('#cTotal').textContent = money(Math.round(estOptionsSubtotal * (1 + n('tax_pct') / 100) * 100) / 100);
      $('#cTotal').title = 'Set by the price options below';
    }
    $('#cDays').textContent = m.crewDays.toFixed(1);
    const warn = [];
    if (scopeLines.some(l => l.pricing_method === 'hourly') && !n('labor_rate')) warn.push('Some library lines are priced hourly. Enter the labor cost per hour to price them.');
    if (n('area_sqft') && !n('production_rate') && !n('labor_hours')) warn.push('Enter a production rate or labor hours, or labor won’t be counted.');
    if (m.hours && !n('labor_rate')) warn.push('Labor hours are set but the labor cost per hour is 0.');
    if (m.minApplied) warn.push(`The minimum job charge of ${money(n('minimum_charge'))} is being used.`);
    if (m.useItems && m.price < m.cost) warn.push(`The line-item total (${money(m.itemsTotal)}) is below your cost (${money(m.cost)}).`);
    if (!m.useItems && m.items.length && Math.abs(m.itemsTotal - m.price) > 1 && Math.abs(m.itemsTotal - m.total) > 1) warn.push(`Line items add up to ${money(m.itemsTotal)}, but the proposal total is ${money(m.total)}. The customer will see both. Check “Use the line-item total as the price” if the line items are the price.`);
    if (n('margin_pct') > 90) warn.push('Gross margin is capped at 90%.');
    if (n('area_sqft') > 0 && m.total > 0 && m.total / n('area_sqft') < 0.05) warn.push(`The price is $${(m.total / n('area_sqft')).toFixed(3)} per sq ft, below the typical $0.05. Check the production rate, labor hours and costs before saving.`);
    if (n('area_sqft') > 0 && m.total > 10000 && m.total / n('area_sqft') > 25) warn.push(`The price is $${(m.total / n('area_sqft')).toFixed(2)} per sq ft, far above any cleaning price. Check the production rate and quantities.`);
    $('#cWarn').hidden = !warn.length;
    $('#cWarn').textContent = warn.join(' ');
    const pr = n('production_rate'), ar = n('area_sqft');
    const fix = $('#cFix');
    if (pr > 0 && pr < 20 && ar > 0) {
      fix.hidden = false;
      fix.innerHTML = `<b>Check the production rate.</b> ${pr} sq ft per labor hour means ${Math.round(ar / pr).toLocaleString()} labor hours for ${ar.toLocaleString()} SF. Crews usually clean 150–1,000 SF per hour. If ${money(pr)} is your <b>price per square foot</b>, use the button. <button type="button" class="btn small" id="cFixBtn">Price this as ${ar.toLocaleString()} SF × ${money(pr)}/SF</button>`;
      $('#cFixBtn').onclick = () => {
        const line = `Cleaning: ${ar.toLocaleString()} SF at ${money(pr)}/SF | ${(Math.round(ar * pr * 100) / 100).toFixed(2)}`;
        ef.elements.line_items_text.value = [ef.elements.line_items_text.value.trim(), line].filter(Boolean).join('\n');
        ef.elements.production_rate.value = 0; ef.elements.labor_hours.value = 0; ef.elements.use_line_items.checked = true;
        calcEstimate(); toast('Priced by the square foot. Labor build-up cleared.');
      };
    } else if (m.hours > 3000 * Math.max(1, n('visits') || 1)) {
      fix.hidden = false; fix.innerHTML = `<b>Unusually high labor:</b> ${Math.round(m.hours).toLocaleString()} hours. Check the area, production rate and number of visits before sending.`;
    } else fix.hidden = true;
  }
  ef.addEventListener('input', e => { if (e.target && e.target.name === 'labor_rate') repriceHourly(); calcEstimate(); });
  // "From lead #" fills in as soon as the customer is named (not only at save): one lead per proposal, found or created by the server.
  let leadPending = null;
  async function ensureProposalLead() {
    if (leadPending) return leadPending;
    const f = ef.elements;
    if (!f.customer_name || f.lead_id.value || !f.customer_name.value.trim()) return null;
    leadPending = api('/api/admin/proposal-lead', { method: 'POST', json: { customer_name: f.customer_name.value, company: f.company.value, email: f.email.value, site_address: f.site_address.value, project_name: f.project_name.value } })
      .then(r => { if (r && r.lead_id && !f.lead_id.value) f.lead_id.value = r.lead_id; return r; })
      .catch(() => null)
      .finally(() => { leadPending = null; });
    return leadPending;
  }
  ef.addEventListener('focusout', e => { if (e.target && (e.target.name === 'customer_name' || e.target.name === 'email')) ensureProposalLead(); });

  ef.addEventListener('submit', async e => {
    e.preventDefault();
    const msg = $('#estMsg');
    const b = formObj(ef);
    if (!b.customer_name.trim() || !b.scope.trim()) { msg.className = 'msg err'; msg.textContent = 'Contact name and scope of work are required.'; return; }
    b.line_items = [...scopeLines.map(l => ({ scope_id: l.scope_id, quantity: l.quantity, description: l.description, amount: l.amount })), ...parseLines(b.line_items_text)];
    delete b.line_items_text;
    // A blank typed total means "use the calculated price"; don't send an empty total.
    if (b.proposal_total === '') delete b.proposal_total;
    const id = b.id; delete b.id;
    msg.className = 'msg'; msg.textContent = 'Saving…';
    $('#estSave').disabled = true;
    try {
      let saved, pendingNotice = null;
      let revisedFrom = null;
      if (id) { const up = await api('/api/admin/estimates/' + id, { method: 'PUT', json: b }); saved = up.estimate; revisedFrom = up.revised_from || null; }
      else { const resp = await api('/api/admin/estimates', { method: 'POST', json: b }); saved = resp.estimate; pendingNotice = resp.notice || null; }
      if (b.lead_id && !id) {
        try { await api('/api/admin/leads/' + Number(b.lead_id), { method: 'PATCH', json: { status: 'Proposal in Progress' } }); } catch { /* lead may not exist */ }
      }
      toast(revisedFrom ? `Saved as a new draft #${saved.id}. The sent version #${revisedFrom} is kept as Superseded: send the new draft to the customer.` : (id ? 'Estimate updated' : 'Estimate saved'));
      if (!id && pendingEstOptions.length) {
        try { await api('/api/admin/estimates/' + saved.id + '/options', { method: 'PUT', json: { options: pendingEstOptions, reason: 'Options added with the new proposal' } }); pendingEstOptions = []; }
        catch (err) { toast('Proposal saved, but its price options did not save: ' + err.message, true); }
      }
      if (pendingNotice) toast(pendingNotice, true);
      go('proposals');
      openEstimate(saved.id);
    } catch (err) { msg.className = 'msg err'; msg.textContent = err.message; }
    finally { $('#estSave').disabled = false; }
  });

  // ---------- Accounting: Bright Clean's own ledger (owners and managers) ----------
  // Rates and thresholds (owner sets them; owners and managers see them). Each save is in the activity log.
  async function loadRatesCard(body) {
    let r; try { r = await api("/api/admin/ledger/rates"); } catch (e) { return; }
    const el = document.createElement("div"); el.className = "card"; el.style.margin = "12px 0";
    el.innerHTML = `<h2 class="secth" style="margin-top:0">Rates and thresholds</h2><p class="muted">Only the owner can change these. Each change is recorded in the activity log.</p>` +
      r.rates.map(x => `<form class="inl ratef" data-rkey="${esc(x.key)}"><div><label>${esc(x.label)}</label><input name="value" type="number" step="${x.step}" min="${x.min}" max="${x.max}" value="${x.value}" required></div><div><button class="btn small" type="submit">Save</button></div><p class="muted" style="flex-basis:100%;margin:4px 0 0">${esc(x.applies)} Default ${x.default}.</p></form>`).join("");
    body.appendChild(el);
    el.querySelectorAll(".ratef").forEach(f => f.onsubmit = async ev => { ev.preventDefault(); try { await api("/api/admin/ledger/rates", { method: "POST", json: { key: f.dataset.rkey, value: f.elements.value.value } }); toast("Rate saved"); loadAccounting(); } catch (e) { toast(e.message, true); } });
  }
  // ---- Accounting overview (the first tab): figures from the ledger and the reports API ----
  const ACC_COLORS = ['#1f6fd1', '#2fb67c', '#f2a93b', '#e5534b', '#8b5cf6', '#14b8a6', '#94a3b8'];
  const ACC_GOAL_MARGIN = 30;
  const accMonthName = m => ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(String(m).slice(5, 7)) - 1] || String(m);
  const accTxType = e => ({ invoice: 'Invoice', payment: 'Payment', bill: 'Expense', refund: 'Refund', payroll: 'Payroll', adjustment: 'Adjustment' })[e.source] || 'Entry';
  const accTxAmount = e => Math.round((e.lines || []).reduce((s, l) => s + (Number(l.debit) || 0), 0) * 100) / 100;
  function accTxRowsHtml(entries, filter) {
    const want = { invoices: 'Invoice', payments: 'Payment', expenses: 'Expense' }[filter];
    const rows = entries.filter(e => !want || accTxType(e) === want).slice(0, 8);
    return `<table class="t"><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Memo</th><th class="num">Amount</th><th>Status</th></tr></thead><tbody>${rows.map(e => `<tr><td>${esc(e.entry_date)}</td><td><span class="pill">${esc(accTxType(e))}</span></td><td>${esc(e.source_ref || ('#' + e.id))}</td><td>${esc(e.memo || '')}</td><td class="num">${money(accTxAmount(e))}</td><td>${e.reverses_id ? '<span class="pill st-Declined">Reversal</span>' : '<span class="pill st-Approved">Posted</span>'}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No entries yet.</td></tr>'}</tbody></table>`;
  }
  function accBarsSvg(months) {
    if (!months.length) return '<p class="muted">No posted months yet.</p>';
    const W = 600, H = 240, pad = 40, base = H - 26;
    const max = Math.max(1, ...months.map(m => Math.max(Number(m.revenue) || 0, Number(m.costs) || 0)));
    const step = (W - pad) / months.length, bw = Math.min(24, step * 0.32);
    const y = v => base - (v / max) * (base - 12);
    let s = '';
    for (let i = 0; i <= 4; i++) { const v = max * i / 4, yy = y(v); s += `<line x1="${pad}" x2="${W}" y1="${yy}" y2="${yy}" stroke="#e2e8f0"/><text x="${pad - 6}" y="${yy + 4}" text-anchor="end" font-size="11" fill="#7b8794">${esc('$' + Math.round(v / 1000) + 'k')}</text>`; }
    months.forEach((m, i) => {
      const cx = pad + step * i + step / 2, rv = Number(m.revenue) || 0, cs = Number(m.costs) || 0;
      s += `<rect x="${(cx - bw - 2).toFixed(1)}" y="${y(rv).toFixed(1)}" width="${bw.toFixed(1)}" height="${(base - y(rv)).toFixed(1)}" rx="3" fill="#1f6fd1"><title>Revenue ${esc(money(rv))}</title></rect>`;
      s += `<rect x="${(cx + 2).toFixed(1)}" y="${y(cs).toFixed(1)}" width="${bw.toFixed(1)}" height="${(base - y(cs)).toFixed(1)}" rx="3" fill="#2fb67c"><title>Expenses ${esc(money(cs))}</title></rect>`;
      s += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#7b8794">${esc(accMonthName(m.month))}</text>`;
    });
    return `<svg class="accchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Revenue and expenses by month">${s}</svg>`;
  }
  function accDonutSvg(rows, total) {
    const R = 60, C = 2 * Math.PI * R; let off = 0, arcs = '';
    rows.forEach((r, i) => { const len = total ? (r.amount / total) * C : 0; arcs += `<circle r="${R}" cx="80" cy="80" fill="none" stroke="${ACC_COLORS[i % ACC_COLORS.length]}" stroke-width="26" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 80 80)"/>`; off += len; });
    return `<svg viewBox="0 0 160 160" width="160" height="160" role="img" aria-label="Expense breakdown">${arcs || `<circle r="${R}" cx="80" cy="80" fill="none" stroke="#e2e8f0" stroke-width="26"/>`}<text x="80" y="78" text-anchor="middle" font-size="13" font-weight="700" fill="currentColor">${esc(money(total))}</text><text x="80" y="96" text-anchor="middle" font-size="10" fill="#7b8794">Total expenses</text></svg>`;
  }
  function accOverviewHtml({ pl, tie, monthly, fin, entries }) {
    const expTotal = (Number(pl.cost_of_services_total) || 0) + (Number(pl.operating_expenses_total) || 0);
    const revenue = Number(pl.revenue_total) || 0;
    const owed = Number(tie.invoices_owed) || 0;
    const margin = pl.gross_margin_pct;
    const met = margin != null && margin >= ACC_GOAL_MARGIN;
    const kpis = [
      kt('money', 'navy', 'Total revenue', money(revenue), 'posted to the ledger'),
      kt('clock', 'amber', 'Invoices outstanding', money(owed), revenue ? Math.round(owed / revenue * 100) + '% of revenue' : 'no revenue yet'),
      kt('money', 'blue', 'Total expenses', money(expTotal), 'job costs and operating expenses'),
      kt('check', 'green', 'Contribution profit', money(pl.gross_profit), margin == null ? '' : margin + '% margin'),
      kt('check', met ? 'green' : 'amber', 'Margin vs target', margin == null ? '—' : margin + '%', `Goal ${ACC_GOAL_MARGIN}% · ${met ? 'met' : 'not met'}`)
    ].join('');
    const exp = [...(pl.cost_of_services || []), ...(pl.operating_expenses || [])].map(x => ({ name: x.name, amount: Number(x.amount) || 0 })).filter(x => x.amount > 0).sort((a, b) => b.amount - a.amount);
    const top = exp.slice(0, 6); const rest = exp.slice(6).reduce((s, x) => s + x.amount, 0);
    if (rest > 0) top.push({ name: 'Other', amount: rest });
    const legend = top.map((x, i) => `<div><i style="background:${ACC_COLORS[i % ACC_COLORS.length]}"></i><span style="flex:1">${esc(x.name)}</span><b>${expTotal ? Math.round(x.amount / expTotal * 1000) / 10 : 0}%</b></div>`).join('') || '<p class="muted">No expenses posted yet.</p>';
    const jobRows = [...(fin.projects || [])].sort((a, b) => (Number(b.invoiced) || 0) - (Number(a.invoiced) || 0)).slice(0, 5)
      .map(p => `<tr><td>${esc(p.name || '#' + p.id)}</td><td class="num">${money(p.invoiced)}</td><td class="num">${money(p.cost)}</td><td class="num">${p.margin == null ? '—' : esc(p.margin) + '%'}</td></tr>`).join('')
      || '<tr><td colspan="4" class="muted">No invoiced projects in this year yet.</td></tr>';
    return `
      <div class="kpis5">${kpis}</div>
      <div class="accov-row">
        <div class="card"><h2 class="secth" style="margin-top:0">Revenue vs. expenses</h2><p class="muted" style="margin:0 0 6px"><span style="color:#1f6fd1">■ Revenue</span> &nbsp; <span style="color:#2fb67c">■ Expenses</span> · last six months, from the ledger</p>${accBarsSvg(monthly.months || [])}</div>
        <div class="card"><h2 class="secth" style="margin-top:0">Expense breakdown</h2>
          <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;justify-content:center">${accDonutSvg(top, expTotal)}<div class="legend" style="flex:1;min-width:150px">${legend}</div></div></div>
        <div class="card accov-actions"><h2 class="secth" style="margin-top:0">Quick actions</h2>
          <button class="btn qbtn" type="button" data-accqa="invoice">+ Create invoice</button>
          <button class="btn ghost qbtn" type="button" data-accqa="payment">Record payment</button>
          <button class="btn ghost qbtn" type="button" data-accqa="expense">Add expense</button>
          <button class="btn ghost qbtn" type="button" data-accqa="receipt">Attach a receipt</button>
          <button class="btn ghost qbtn" type="button" data-accqa="jobs">Run profitability report</button></div>
      </div>
      <div class="accov-row2">
        <div class="card"><h2 class="secth" style="margin-top:0">Recent transactions</h2>
          <div class="seg"><button type="button" class="on" data-accseg="all">All</button><button type="button" data-accseg="invoices">Invoices</button><button type="button" data-accseg="payments">Payments</button><button type="button" data-accseg="expenses">Expenses</button></div>
          <div class="tablewrap" id="accTxRows">${accTxRowsHtml(entries, 'all')}</div></div>
        <div class="card"><h2 class="secth" style="margin-top:0">Job profitability (top projects, this year)</h2>
          <div class="tablewrap"><table class="t"><thead><tr><th>Project</th><th class="num">Invoiced</th><th class="num">Cost</th><th class="num">Margin</th></tr></thead><tbody>${jobRows}</tbody></table></div>
          <p class="muted" style="margin:8px 0 0"><button type="button" class="linklike" data-acctab-go="jobs">Open job profitability</button></p></div>
      </div>`;
  }
  // Shows one tab of the Accounting page (cards carry data-accg) and marks the matching sidebar item.
  // ---------- Accounting: bank connections (Plaid) and the review of bank transactions ----------
  // The owner connects through Plaid Link, the bank's own sign-in window. Bright Clean never sees the bank password,
  // and the access token stays on the server (encrypted). Nothing posts to the ledger without an owner's approval here.
  const BANK_STATES = [['Staged', 'To review'], ['Pending', 'Pending at bank'], ['Posted', 'Posted'], ['Linked', 'Matched to ledger'], ['Ignored', 'Ignored'], ['Removed', 'Removed by bank']];
  const BANK_CATEGORIES = [['4000', '4000 Cleaning service revenue'], ['2200', '2200 Customer deposits'], ['1100', '1100 Accounts receivable'], ['5100', '5100 Materials and supplies'], ['5200', '5200 Equipment and rentals'], ['5300', '5300 Subcontractors'], ['5400', '5400 Travel and disposal'], ['5900', '5900 Other job costs'], ['6000', '6000 Operating expenses'], ['6100', '6100 Payroll not assigned to a job'], ['2000', '2000 Accounts payable']];
  let bankState = 'Staged';
  let plaidReady = null;
  const bankDate = s => esc(String(s || '').slice(0, 16).replace('T', ' '));
  const loadPlaidLink = () => plaidReady || (plaidReady = new Promise((resolve, reject) => {
    if (window.Plaid) return resolve(window.Plaid);
    const s = document.createElement('script');
    s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    s.onload = () => resolve(window.Plaid);
    s.onerror = () => { plaidReady = null; reject(new Error('Plaid could not load. Check the connection and try again.')); };
    document.head.appendChild(s);
  }));
  async function connectBank(host, reconnectId) {
    const tok = reconnectId
      ? await api(`/api/admin/bank/connections/${reconnectId}/reconnect-token`, { method: 'POST', json: {} })
      : await api('/api/admin/bank/connections/link-token', { method: 'POST', json: {} });
    const Plaid = await loadPlaidLink();
    Plaid.create({
      token: tok.link_token,
      onSuccess: async (publicToken, meta) => {
        try {
          if (reconnectId) { await api(`/api/admin/bank/connections/${reconnectId}/sync`, { method: 'POST', json: {} }); toast('Reconnected and synced'); }
          else { await api('/api/admin/bank/connections/exchange', { method: 'POST', json: { public_token: publicToken, institution_name: meta && meta.institution ? meta.institution.name : '' } }); toast('Bank connected. Choose the accounts to import.'); }
          renderBankConnections(host);
        } catch (err) { toast(err.message, true); }
      },
      onExit: err => { if (err) toast(err.display_message || err.error_message || 'The bank connection was not completed.', true); },
    }).open();
  }
  function bankConnCard(c, refreshEnabled) {
    const off = c.status === 'Disconnected';
    const accts = c.accounts.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Import</th><th>Account</th><th>Type</th><th class="num">Available</th><th class="num">Current</th></tr></thead><tbody>${c.accounts.map(a => `<tr><td><input type="checkbox" data-bank-acct="${a.id}" aria-label="Import ${esc(a.name)}" ${a.selected ? 'checked' : ''}></td><td>${esc(a.name)}${a.mask ? ' ····' + esc(a.mask) : ''}</td><td>${esc(a.subtype || a.type || '')}</td><td class="num">${a.balance_available == null ? '—' : money(a.balance_available)}</td><td class="num">${a.balance_current == null ? '—' : money(a.balance_current)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No accounts found on this connection.</p>';
    const hist = c.history.length ? '<ul>' + c.history.map(h => `<li>${bankDate(h.at)} · ${esc(h.source)} · ${h.ok ? 'ok' : 'failed'} · +${h.added} new, ${h.modified} updated, ${h.removed} removed${h.message ? ' · ' + esc(h.message) : ''}</li>`).join('') + '</ul>' : '<p class="muted">No syncs yet.</p>';
    return `<div class="card" style="margin:10px 0" data-bank-conn="${c.id}">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center"><b>${esc(c.institution_name || 'Bank')}</b><span class="pill ${c.status === 'Connected' ? 'st-Approved' : 'st-Declined'}">${esc(c.status)}</span></div>
      ${c.error_message ? `<p class="msg err">${esc(c.error_message)}</p>` : ''}
      <p class="muted">Last synced: ${c.last_synced_at ? bankDate(c.last_synced_at) : 'never'}${off ? ' · Disconnected ' + bankDate(c.disconnected_at) : ''}</p>
      ${off ? '' : accts}
      ${off ? '' : `<div class="filt">
        <button class="btn small" type="button" data-bank-save="${c.id}">Save account choice</button>
        <button class="btn small ghost" type="button" data-bank-sync="${c.id}">Sync now</button>
        ${refreshEnabled ? `<button class="btn small ghost" type="button" data-bank-refresh="${c.id}">Refresh from bank</button>` : ''}
        ${c.status === 'Needs reconnect' ? `<button class="btn small" type="button" data-bank-reconnect="${c.id}">Reconnect</button>` : ''}
        <button class="btn small ghost" type="button" data-bank-disconnect="${c.id}">Disconnect</button></div>`}
      <details><summary class="muted">Sync history</summary>${hist}</details>
    </div>`;
  }
  async function renderBankConnections(host) {
    if (!host) return;
    let d;
    try { d = await api('/api/admin/bank/connections'); }
    catch (err) { host.innerHTML = `<h2 class="secth" style="margin-top:0">Bank connections</h2><p class="msg err">${esc(err.message)}</p>`; return; }
    const conns = d.connections || [];
    host.innerHTML = `<h2 class="secth" style="margin-top:0">Bank connections</h2>
      <p class="muted">Connect business checking, savings and eligible credit cards through the bank's own sign-in window (Plaid). Bright Clean never sees the bank password. Only the accounts you choose are imported, and nothing posts to the books until it is approved on the Reconciliation screen.</p>
      ${d.configured ? `<p class="muted">Environment: <b>${esc(d.environment)}</b>${d.environment === 'production' ? '' : ' (test data only: use sandbox accounts)'}</p>` : '<p class="msg">Bank connections are not set up yet. Plaid keys for this environment are needed. Until then no bank is connected and no bank data is pulled.</p>'}
      <div class="filt"><button class="btn small" id="bankConnect" type="button" ${d.configured ? '' : 'disabled'}>Connect a bank</button></div>
      ${conns.length ? conns.map(c => bankConnCard(c, d.refresh_enabled)).join('') : '<p class="muted">No bank is connected.</p>'}`;
    const act = async (fn, okMsg) => { try { const r = await fn(); if (okMsg) toast(okMsg(r)); } catch (err) { toast(err.message, true); } renderBankConnections(host); };
    host.querySelector('#bankConnect').onclick = () => connectBank(host, null).catch(err => toast(err.message, true));
    host.querySelectorAll('[data-bank-save]').forEach(b => b.onclick = () => {
      const card = host.querySelector(`[data-bank-conn="${b.dataset.bankSave}"]`);
      const ids = [...card.querySelectorAll('[data-bank-acct]:checked')].map(i => Number(i.dataset.bankAcct));
      act(() => api(`/api/admin/bank/connections/${b.dataset.bankSave}/accounts`, { method: 'POST', json: { account_ids: ids } }), () => 'Account choice saved. History for new accounts is fetched on the next sync.');
    });
    host.querySelectorAll('[data-bank-sync]').forEach(b => b.onclick = () => act(() => api(`/api/admin/bank/connections/${b.dataset.bankSync}/sync`, { method: 'POST', json: {} }), r => r.busy ? 'A sync is already running' : `Synced: ${r.added} new, ${r.modified} updated, ${r.removed} removed`));
    host.querySelectorAll('[data-bank-refresh]').forEach(b => b.onclick = () => act(() => api(`/api/admin/bank/connections/${b.dataset.bankRefresh}/refresh`, { method: 'POST', json: {} }), () => 'Refreshed from the bank'));
    host.querySelectorAll('[data-bank-reconnect]').forEach(b => b.onclick = () => connectBank(host, b.dataset.bankReconnect).catch(err => toast(err.message, true)));
    host.querySelectorAll('[data-bank-disconnect]').forEach(b => b.onclick = async () => {
      const ok = await askText('Disconnect this bank? Import stops and the bank access is removed. Imported history is kept. Type DISCONNECT to confirm.');
      if (ok !== 'DISCONNECT') return toast('Not disconnected.', true);
      act(() => api(`/api/admin/bank/connections/${b.dataset.bankDisconnect}/disconnect`, { method: 'POST', json: {} }), () => 'Bank disconnected');
    });
  }
  // The review table: each row is one bank transaction with its suggestion. Approve posts; Link matches a ledger entry
  // that already exists; Split posts several categories; Undo reverses the entry; Ignore needs a reason.
  async function renderBankStaging(host, kpiHost) {
    if (!host) return;
    let d;
    try { d = await api('/api/admin/bank/staging?state=' + encodeURIComponent(bankState)); }
    catch (err) { host.innerHTML = `<p class="msg err">${esc(err.message)}</p>`; return; }
    const chips = BANK_STATES.map(([k, l]) => `<button type="button" class="btn small ${k === bankState ? '' : 'ghost'}" data-bank-state="${k}">${esc(l)}${d.counts[k] != null ? ' (' + d.counts[k] + ')' : ''}</button>`).join(' ');
    const rows = d.transactions.map(t => {
      const s = t.suggestion;
      const link = s.link_candidates.length ? `<div class="muted">Ledger: entry #${s.link_candidates[0].entry_id} (${esc(s.link_candidates[0].memo)})</div>` : '';
      const transfer = s.transfer_to ? `<div class="muted">Possible transfer to ${esc(s.transfer_to.account)} on ${esc(s.transfer_to.date)}</div>` : '';
      const note = t.review_note ? `<div class="msg err">${esc(t.review_note)}</div>` : '';
      const pend = t.pending ? ' <span class="pill">Pending</span>' : '';
      const cat = `<select data-bank-cat="${t.id}" aria-label="Category">${BANK_CATEGORIES.map(([v, l]) => `<option value="${v}" ${v === s.category ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
      let acts = '';
      if (t.state === 'Staged') acts = `<button class="btn small" type="button" data-bank-approve="${t.id}" ${t.pending || t.review_note ? 'disabled' : ''}>Approve</button>
        ${s.link_candidates.length ? `<button class="btn small ghost" type="button" data-bank-link="${t.id}" data-entry="${s.link_candidates[0].entry_id}">Link</button>` : ''}
        <button class="btn small ghost" type="button" data-bank-split="${t.id}">Split</button>
        <button class="btn small ghost" type="button" data-bank-ignore="${t.id}">Ignore</button>`;
      else if (t.state === 'Posted' || t.state === 'Linked') acts = `<button class="btn small ghost" type="button" data-bank-undo="${t.id}">Undo</button>`;
      return `<tr><td>${esc(t.txn_date)}${pend}</td><td>${esc(t.account_name)}${t.account_mask ? ' ····' + esc(t.account_mask) : ''}</td><td>${esc(t.description)}${link}${transfer}${note}</td>
        <td class="num" style="color:${t.amount < 0 ? '#b91c1c' : 'inherit'}">${money(t.amount)}</td><td>${t.state === 'Staged' ? cat : esc(t.state)}</td><td>${acts}</td></tr>`;
    }).join('');
    host.innerHTML = `<h2 class="secth" style="margin-top:0">Recent bank activity</h2>
      <div class="filt">${chips}</div>
      <div class="tablewrap"><table class="t"><thead><tr><th>Date</th><th>Account</th><th>Description</th><th class="num">Amount</th><th>Category / status</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="muted">Nothing in this group.</td></tr>'}</tbody></table></div>
      <p class="muted">Money in is positive, money out is negative. Approving posts to the ledger; each approval, link, ignore and undo is recorded in the audit log.</p>`;
    host.querySelectorAll('[data-bank-state]').forEach(b => b.onclick = () => { bankState = b.dataset.bankState; renderBankStaging(host, kpiHost); });
    const run = (fn, msg, q) => async () => { if (q && !confirm(q)) return; try { const r = await fn(); toast(msg(r)); } catch (err) { toast(err.message, true); } renderBankStaging(host, kpiHost); };
    host.querySelectorAll('[data-bank-approve]').forEach(b => b.onclick = run(() => api(`/api/admin/bank/staging/${b.dataset.bankApprove}/approve`, { method: 'POST', json: { account: host.querySelector(`[data-bank-cat="${b.dataset.bankApprove}"]`).value } }), r => 'Posted to the ledger as entry #' + r.posted, 'Post this transaction to the ledger?'));
    host.querySelectorAll('[data-bank-link]').forEach(b => b.onclick = run(() => api(`/api/admin/bank/staging/${b.dataset.bankLink}/approve`, { method: 'POST', json: { entry_id: Number(b.dataset.entry) } }), r => 'Linked to ledger entry #' + r.linked, 'Link this transaction to that ledger entry?'));
    host.querySelectorAll('[data-bank-split]').forEach(b => b.onclick = async () => {
      const txt = await askText('Split this transaction. Enter account:amount pairs that add up exactly, for example 5100:50, 5400:30');
      if (!txt) return;
      const splits = txt.split(',').map(p => p.trim()).filter(Boolean).map(p => { const [account, amount] = p.split(':').map(x => x.trim()); return { account, amount: Number(amount) }; });
      run(() => api(`/api/admin/bank/staging/${b.dataset.bankSplit}/approve`, { method: 'POST', json: { splits } }), r => 'Split and posted as entry #' + r.posted)();
    });
    host.querySelectorAll('[data-bank-ignore]').forEach(b => b.onclick = async () => {
      const reason = await askText('Why is this ignored? For example: transfer between own accounts, duplicate of a line already recorded.');
      if (!reason || !reason.trim()) return toast('A reason is needed to ignore a transaction.', true);
      run(() => api(`/api/admin/bank/staging/${b.dataset.bankIgnore}/ignore`, { method: 'POST', json: { reason } }), () => 'Ignored')();
    });
    host.querySelectorAll('[data-bank-undo]').forEach(b => b.onclick = async () => {
      const reason = await askText('Why undo this approval? The posted entry is reversed; the original stays on the ledger.');
      if (!reason || !reason.trim()) return toast('A reason is needed to undo.', true);
      run(() => api(`/api/admin/bank/staging/${b.dataset.bankUndo}/unapprove`, { method: 'POST', json: { reason } }), () => 'Undone. The reversal is on the ledger.')();
    });
    if (kpiHost) {
      const staged = d.counts.Staged || 0, pending = d.counts.Pending || 0;
      const reviewNotes = d.transactions.filter(t => t.review_note).length;
      const total = Object.values(d.counts).reduce((a, n) => a + (n || 0), 0);
      // A step is done only when there is something to reconcile and it is cleared; nothing imported means nothing is done.
      const stepDone = [total > 0, total > 0 && staged === 0, total > 0 && reviewNotes === 0 && staged === 0, total > 0 && staged === 0 && pending === 0 && reviewNotes === 0];
      kpiHost.innerHTML = `<div class="filt" style="gap:8px;flex-wrap:wrap">
          <div class="card"><b>Unreconciled</b><div>${staged} to review</div><div class="muted">${pending} pending at bank</div></div>
          <div class="card"><b>Flagged after approval</b><div>${reviewNotes}</div><div class="muted">${reviewNotes ? 'Review before posting more' : 'None'}</div></div>
        </div>
        <div class="filt" aria-label="Reconciliation steps">${['Import', 'Match', 'Adjust', 'Complete'].map((l, i) => `<span class="pill ${stepDone[i] ? 'st-Approved' : ''}">${i + 1}. ${l}${stepDone[i] ? ' ✓' : ''}</span>`).join(' ')}</div>`;
    }
  }

  function showAccTab(name) {
    accTab = name;
    const b = $('#accBody'); if (!b) return;
    b.querySelectorAll('[data-accg]').forEach(el => { el.hidden = el.dataset.accg !== name; });
    $$('#accTabs button').forEach(t => t.classList.toggle('on', t.dataset.acctab === name));
    if (name === 'reports' && $('#accReportsHost')) rpRender();
    $$('#navAccSub button').forEach(t => t.classList.toggle('active', t.dataset.accTab === name));
  }

  // ---------- Accounting: Reports Center and the nine report pages ----------
  // Every figure comes from the server's ledger or report endpoints. Where the ledger has no account for a line in the design
  // (inventory, prepaid, equipment, retained earnings), the line is shown at $0.00 with a note, never invented.
  const RP_REPORTS = [
    { key: 'pl', label: 'Profit & Loss', icon: 'bars', tone: 'blue', desc: 'Revenue, expenses, and net profit' },
    { key: 'bs', label: 'Balance Sheet', icon: 'layers', tone: 'navy', desc: 'Assets, liabilities, and equity' },
    { key: 'cf', label: 'Cash Flow', icon: 'arrows', tone: 'green', desc: 'Cash in, cash out, and net change' },
    { key: 'jobs', label: 'Job Profitability', icon: 'briefcase', tone: 'amber', desc: 'Project and job performance' },
    { key: 'payroll', label: 'Payroll', icon: 'team', tone: 'green', desc: 'Labor costs, burden, and overtime' },
    { key: 'ar', label: 'A/R Aging', icon: 'doc', tone: 'amber', desc: 'Customer receivables and aging' },
    { key: 'ap', label: 'A/P Aging', icon: 'doc', tone: 'purple', desc: 'Vendor payables and aging' },
    { key: 'tax', label: 'Tax Reports', icon: 'receipt', tone: 'blue', desc: 'Sales tax, liability, and filings' },
    { key: 'summary', label: 'Financial Summary', icon: 'grid', tone: 'navy', desc: 'Company performance overview' }
  ];
  const RP_TINT = { blue: '#eef5ff', green: '#ecf9f2', amber: '#fff7e6', red: '#fdf0ef', purple: '#f3efff', navy: '#eef2f7', teal: '#e8f8f7' };
  const rp = { key: 'hub', preset: 'month', from: '', to: '', seq: 0, data: null, filter: { project: '', customer: '', status: '', q: '' } };
  const rpIso = d => localISO(d);
  const rpPresets = [['month', 'This month'], ['last', 'Last month'], ['quarter', 'Last 3 months'], ['ytd', 'Year to date'], ['year', 'Last 12 months'], ['custom', 'Custom']];
  function rpRange(preset) {
    const t = new Date(), y = t.getFullYear(), m = t.getMonth();
    if (preset === 'last') return [rpIso(new Date(y, m - 1, 1)), rpIso(new Date(y, m, 0))];
    if (preset === 'quarter') return [rpIso(new Date(y, m - 2, 1)), rpIso(new Date(y, m + 1, 0))];
    if (preset === 'ytd') return [`${y}-01-01`, rpIso(t)];
    if (preset === 'year') return [rpIso(new Date(y, m - 11, 1)), rpIso(t)];
    return [rpIso(new Date(y, m, 1)), rpIso(new Date(y, m + 1, 0))];
  }
  const rpCurrentRange = () => (rp.preset === 'custom' && rp.from && rp.to ? [rp.from, rp.to] : rpRange(rp.preset));
  // The period of the same length right before the current one, for comparisons.
  function rpPrior(from, to) {
    const a = new Date(from + 'T12:00:00'), b = new Date(to + 'T12:00:00');
    const days = Math.round((b - a) / 864e5) + 1;
    const pTo = new Date(a); pTo.setDate(pTo.getDate() - 1);
    const pFrom = new Date(pTo); pFrom.setDate(pFrom.getDate() - days + 1);
    return [rpIso(pFrom), rpIso(pTo)];
  }
  // The six calendar months ending with the month of `to`.
  function rpMonths(to, n = 6) {
    const e = new Date(to + 'T12:00:00'), out = [];
    for (let i = n - 1; i >= 0; i--) {
      const s = new Date(e.getFullYear(), e.getMonth() - i, 1), f = new Date(s.getFullYear(), s.getMonth() + 1, 0);
      out.push({ label: s.toLocaleDateString('en-US', { month: 'short' }), month: `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}`, from: rpIso(s), to: rpIso(f) });
    }
    return out;
  }
  const rpPct = v => (v == null || !isFinite(v) ? '—' : (Math.round(v * 10) / 10) + '%');
  const rpSum = (list, key) => (list || []).reduce((s, x) => s + (Number(x[key]) || 0), 0);
  // Change against the prior period, in the same wording the design uses.
  function rpDelta(cur, prev) {
    if (!prev) return cur ? 'N/A (no prior amount)' : '0% vs prior period';
    const d = Math.round((cur - prev) / Math.abs(prev) * 1000) / 10;
    return `${d >= 0 ? '↑' : '↓'} ${Math.abs(d)}% vs prior period`;
  }
  const rpKpi = (icon, tone, label, value, sub) => `<div class="rpk t-${tone}"><span class="rpk-ic">${ic(icon)}</span><div><small>${esc(label)}</small><b>${esc(value)}</b>${sub ? `<em>${esc(sub)}</em>` : ''}</div></div>`;
  const rpCell = v => (v == null ? '—' : esc(money(v)));
  // A number in a table cell, red when negative.
  const rpNum = v => `<td class="num${Number(v) < 0 ? ' neg' : ''}">${esc(money(v))}</td>`;
  function rpTable(heads, bodyHtml, cls = '') {
    return `<div class="tablewrap"><table class="t rpt ${cls}"><thead><tr>${heads.map((h, i) => `<th${i ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`;
  }
  // Bars for one or two series; negative values go below the zero line.
  function rpBars(labels, series) {
    if (!labels.length) return '<p class="muted">No months to show yet.</p>';
    const W = 560, H = 230, pad = 52, base = H - 26, top = 12;
    const all = series.flatMap(s => s.values.map(v => Number(v) || 0));
    const max = Math.max(0, ...all), min = Math.min(0, ...all), span = (max - min) || 1;
    const y = v => base - ((v - min) / span) * (base - top);
    let s = '';
    for (let i = 0; i <= 4; i++) {
      const v = min + span * i / 4, yy = y(v);
      s += `<line x1="${pad}" x2="${W}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="#e2e8f0"/><text x="${pad - 6}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#7b8794">${esc('$' + Math.round(v))}</text>`;
    }
    const step = (W - pad) / labels.length, bw = Math.min(22, step * 0.3 / Math.max(1, series.length));
    labels.forEach((lab, i) => {
      const cx = pad + step * i + step / 2;
      series.forEach((se, k) => {
        const v = Number(se.values[i]) || 0, x = cx + (k - (series.length - 1) / 2) * (bw + 3) - bw / 2;
        const yTop = Math.min(y(v), y(0)), h = Math.abs(y(v) - y(0));
        s += `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="3" fill="${v < 0 ? '#e5534b' : se.color}"><title>${esc(se.name)} ${esc(lab)}: ${esc(money(v))}</title></rect>`;
      });
      s += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#7b8794">${esc(lab)}</text>`;
    });
    const legend = series.map(se => `<span><i style="background:${se.color}"></i>${esc(se.name)}</span>`).join('');
    return `<div class="rpleg">${legend}</div><svg class="accchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map(x => x.name).join(' and '))} by month">${s}</svg>`;
  }
  const rpBucketsOf = (b, cur) => ({ cur: (Number(b.current) || 0) + (Number(b['1-30']) || 0), d31: Number(b['31-60']) || 0, d61: Number(b['61-90']) || 0, d90: Number(b['over-90']) || 0 });
  function rpCsv(rows, name) {
    const q = v => `"${csvText(v == null ? '' : v)}"`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' }));
    a.download = name; a.click();
  }

  // Each report returns { title, sub, kpis, body, csv:[rows], file }.
  async function rpPL(from, to) {
    const [pf, pt] = rpPrior(from, to), months = rpMonths(to);
    const [cur, prev, mon] = await Promise.all([api(`/api/admin/ledger/pnl?from=${from}&to=${to}`), api(`/api/admin/ledger/pnl?from=${pf}&to=${pt}`), Promise.all(months.map(m => api(`/api/admin/ledger/pnl?from=${m.from}&to=${m.to}`)))]);
    const exp = c => (Number(c.cost_of_services_total) || 0) + (Number(c.operating_expenses_total) || 0);
    const rev = Number(cur.revenue_total) || 0;
    const kpis = [
      rpKpi('money', 'blue', 'Revenue', money(rev), rpDelta(rev, Number(prev.revenue_total) || 0)),
      rpKpi('layers', 'red', 'Expenses', money(exp(cur)), rpDelta(exp(cur), exp(prev))),
      rpKpi('bars', 'amber', 'Gross profit', money(cur.gross_profit), rpDelta(Number(cur.gross_profit) || 0, Number(prev.gross_profit) || 0)),
      rpKpi('check', 'purple', 'Net profit', money(cur.net_profit), rpDelta(Number(cur.net_profit) || 0, Number(prev.net_profit) || 0))
    ].join('');
    const lines = [], pushSec = (title, rows, total) => { lines.push({ section: title }); rows.forEach(r => lines.push({ name: r.name, amount: Number(r.amount) || 0 })); lines.push({ total: title, amount: total }); };
    pushSec('Revenue', cur.revenue, cur.revenue_total);
    pushSec('Cost of services', cur.cost_of_services, cur.cost_of_services_total);
    lines.push({ total: 'Gross profit', amount: cur.gross_profit, strong: true, tone: Number(cur.gross_profit) < 0 ? 'red' : 'green' });
    pushSec('Operating expenses', cur.operating_expenses, cur.operating_expenses_total);
    lines.push({ total: 'Net profit', amount: cur.net_profit, strong: true, tone: Number(cur.net_profit) < 0 ? 'red' : 'green' });
    const body2 = lines.map(l => {
      if (l.section) return `<tr class="sec"><th colspan="3">${esc(l.section)}</th></tr>`;
      if (l.name) return `<tr><td class="ind">${esc(l.name)}</td>${rpNum(l.amount)}<td class="num">${rpPct(rev ? l.amount / rev * 100 : null)}</td></tr>`;
      if (l.strong) return `<tr class="grand t-${l.tone}"><th>${esc(l.total)}</th>${rpNum(l.amount)}<td class="num">${rpPct(rev ? l.amount / rev * 100 : null)}</td></tr>`;
      return `<tr class="tot"><th>Total ${esc(l.total.toLowerCase())}</th>${rpNum(l.amount)}<td class="num">${rpPct(rev ? l.amount / rev * 100 : null)}</td></tr>`;
    }).join('');
    const ins = [];
    if (!rev) ins.push('No revenue was recorded for this period.');
    if (Number(cur.cost_of_services_total) > 0) ins.push(`${money(cur.cost_of_services_total)} in cost of services was posted.`);
    if (Number(cur.operating_expenses_total) > 0) ins.push(`${money(cur.operating_expenses_total)} in operating expenses were recorded.`);
    ins.push(`Net profit is ${money(cur.net_profit)} for the selected period.`);
    if (cur.gross_margin_pct != null) ins.push(`Gross margin is ${cur.gross_margin_pct}% against a ${ACC_GOAL_MARGIN}% target.`);
    (cur.notes || []).forEach(n => ins.push(n));
    const body = `<div class="rpgrid">
      <div class="card rpmain"><div class="rpsec"><h3>Profit &amp; Loss Statement</h3><span class="muted">${esc(from)} to ${esc(to)}</span></div>
        <div class="tablewrap"><table class="t rpt stmt"><thead><tr><th>Account</th><th class="num">Amount</th><th class="num">% of revenue</th></tr></thead><tbody>${body2}</tbody></table></div></div>
      <div class="rpside">
        <div class="card"><h3 class="secth" style="margin-top:0">Profit trend</h3>${rpBars(mon.map((_, i) => months[i].label), [{ name: 'Net profit', color: '#1f6fd1', values: mon.map(m => m.net_profit) }])}</div>
        <div class="card"><h3 class="secth" style="margin-top:0">Report insights</h3><ul class="rpins">${ins.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
      </div></div>`;
    const csv = [['Account', 'Amount', '% of revenue']];
    lines.forEach(l => { if (l.section) csv.push([l.section]); else if (l.name) csv.push([l.name, l.amount, rev ? (l.amount / rev * 100).toFixed(1) : '']); else csv.push([l.total, l.amount, rev ? (l.amount / rev * 100).toFixed(1) : '']); });
    return { title: 'Financial Reports', sub: 'Profit and loss for the period', kpis, body, csv, file: `profit-and-loss-${from}-${to}.csv` };
  }

  async function rpBS(from, to) {
    const bs = await api(`/api/admin/ledger/balance-sheet?as_of=${to}`);
    const amt = (list, code) => { const x = (list || []).find(a => a.code === code); return x ? Number(x.amount) || 0 : 0; };
    const row = (label, v, note) => `<tr><td class="ind">${esc(label)}${note ? ` <small class="muted">${esc(note)}</small>` : ''}</td>${rpNum(v)}</tr>`;
    const NA = 'no ledger account yet';
    const assetsCur = [row('Cash & Bank', amt(bs.assets, '1000')), row('Accounts Receivable', amt(bs.assets, '1100')), row('Inventory & Supplies', 0, NA), row('Prepaid Expenses', 0, NA)].join('');
    const assetsFix = [row('Equipment & Vehicles', 0, NA), row('Accumulated Depreciation', 0, NA)].join('');
    const liab = [row('Accounts Payable', amt(bs.liabilities, '2000')), row('Accrued Payroll', amt(bs.liabilities, '2300')), row('Sales Tax Payable', amt(bs.liabilities, '2100')), row('Customer Deposits', amt(bs.liabilities, '2200')), row('Payroll Taxes Payable', amt(bs.liabilities, '2400'))].join('');
    const eq = [row("Owner's Contributions", amt(bs.equity, '3000')), row('Retained Earnings', 0, 'closed years not tracked yet'), row('Current Year Earnings', Number(bs.earnings_to_date) || 0)].join('');
    const eqTotal = (Number(bs.equity_total) || 0) + (Number(bs.earnings_to_date) || 0);
    const body = `<div class="rpgrid two">
      <div class="card"><div class="rpsec"><h3>Assets</h3><span class="muted">As of ${esc(to)}</span></div>
        <div class="tablewrap"><table class="t rpt stmt"><tbody>
          <tr class="sec"><th colspan="2">Current assets</th></tr>${assetsCur}<tr class="tot"><th>Total current assets</th>${rpNum(bs.assets_total)}</tr>
          <tr class="sec"><th colspan="2">Fixed assets</th></tr>${assetsFix}<tr class="tot"><th>Total fixed assets</th>${rpNum(0)}</tr>
          <tr class="grand t-blue"><th>Total assets</th>${rpNum(bs.assets_total)}</tr></tbody></table></div></div>
      <div class="card"><div class="rpsec"><h3>Liabilities &amp; Equity</h3><span class="badge ${bs.balances ? 'green' : 'red'}">${bs.balances ? 'Balances' : 'Off by ' + esc(money(bs.difference))}</span></div>
        <div class="tablewrap"><table class="t rpt stmt"><tbody>
          <tr class="sec"><th colspan="2">Current liabilities</th></tr>${liab}<tr class="tot"><th>Total liabilities</th>${rpNum(bs.liabilities_total)}</tr>
          <tr class="sec"><th colspan="2">Equity</th></tr>${eq}<tr class="tot"><th>Total equity</th>${rpNum(eqTotal)}</tr>
          <tr class="grand t-blue"><th>Total liabilities &amp; equity</th>${rpNum(bs.liabilities_and_equity_total)}</tr></tbody></table></div></div>
      </div><p class="muted rpnote">Inventory, prepaid expenses, equipment, accumulated depreciation and retained earnings have no ledger account yet, so they show at $0.00.</p>`;
    const csv = [['Line', 'Amount']];
    csv.push(['Cash & Bank', amt(bs.assets, '1000')], ['Accounts Receivable', amt(bs.assets, '1100')], ['Total assets', bs.assets_total], ['Accounts Payable', amt(bs.liabilities, '2000')], ['Sales Tax Payable', amt(bs.liabilities, '2100')], ['Total liabilities', bs.liabilities_total], ["Owner's Contributions", amt(bs.equity, '3000')], ['Current Year Earnings', bs.earnings_to_date], ['Total liabilities & equity', bs.liabilities_and_equity_total]);
    return { title: 'Financial Reports', sub: `Balance sheet as of ${to}`, kpis: rpKpi('layers', 'navy', 'Total assets', money(bs.assets_total), bs.balances ? 'Balances' : 'Does not balance') + rpKpi('bars', 'amber', 'Total liabilities', money(bs.liabilities_total), '') + rpKpi('check', 'green', 'Total equity', money(eqTotal), ''), body, csv, file: `balance-sheet-${to}.csv` };
  }

  async function rpCF(from, to) {
    const months = rpMonths(to);
    const [cf, mon] = await Promise.all([api(`/api/admin/ledger/cash-flow?from=${from}&to=${to}`), Promise.all(months.map(m => api(`/api/admin/ledger/cash-flow?from=${m.from}&to=${m.to}`)))]);
    const line = (l) => `<tr><td class="ind">${esc(l.label)}</td>${rpNum(l.amount)}</tr>`;
    const sec = (title, s) => `<tr class="sec"><th colspan="2">${esc(title)}</th></tr>${s.lines.map(line).join('')}<tr class="tot"><th>Net cash from ${esc(title.toLowerCase())}</th>${rpNum(s.total)}</tr>`;
    const body = `<div class="rpgrid">
      <div class="card rpmain"><div class="rpsec"><h3>Cash Flow Statement</h3><span class="muted">${esc(from)} to ${esc(to)}</span></div>
        <div class="tablewrap"><table class="t rpt stmt"><thead><tr><th>Category</th><th class="num">Amount</th></tr></thead><tbody>
          ${sec('Operating activities', cf.operating)}${sec('Investing activities', cf.investing)}${sec('Financing activities', cf.financing)}
          <tr class="grand t-${Number(cf.net_change) < 0 ? 'red' : 'green'}"><th>Net change in cash</th>${rpNum(cf.net_change)}</tr>
        </tbody></table></div></div>
      <div class="rpside">
        <div class="card"><h3 class="secth" style="margin-top:0">Cash position</h3>
          <dl class="rpdl"><dt>Beginning cash</dt><dd>${esc(money(cf.beginning_cash))}</dd><dt>Net change</dt><dd>${esc(money(cf.net_change))}</dd><dt>Ending cash</dt><dd><b>${esc(money(cf.ending_cash))}</b></dd></dl></div>
        <div class="card"><h3 class="secth" style="margin-top:0">Cash flow trend</h3>${rpBars(months.map(m => m.label), [{ name: 'Net change in cash', color: '#2fb67c', values: mon.map(x => x.net_change) }])}</div>
      </div></div><p class="muted rpnote">${esc(cf.note)}</p>`;
    const csv = [['Category', 'Amount']];
    [['Operating activities', cf.operating], ['Investing activities', cf.investing], ['Financing activities', cf.financing]].forEach(([t, s]) => { csv.push([t]); s.lines.forEach(l => csv.push([l.label, l.amount])); csv.push(['Net ' + t.toLowerCase(), s.total]); });
    csv.push(['Beginning cash', cf.beginning_cash], ['Net change in cash', cf.net_change], ['Ending cash', cf.ending_cash]);
    return { title: 'Financial Reports', sub: 'Cash in, cash out, and net change', kpis: rpKpi('arrows', 'green', 'Net cash from operations', money(cf.operating.total), '') + rpKpi('layers', 'navy', 'Beginning cash', money(cf.beginning_cash), '') + rpKpi('check', 'green', 'Ending cash', money(cf.ending_cash), ''), body, csv, file: `cash-flow-${from}-${to}.csv` };
  }

  async function rpJobs(from, to) {
    const fin = await api(`/api/admin/reports/finance?from=${from}&to=${to}`);
    const all = fin.projects || [];
    const f = rp.filter;
    const customers = [...new Set(all.map(p => p.customer_name || p.company).filter(Boolean))].sort();
    const statuses = [...new Set(all.map(p => p.status).filter(Boolean))].sort();
    const rows = all.filter(p => (!f.project || String(p.id) === f.project) && (!f.customer || (p.customer_name || p.company) === f.customer) && (!f.status || p.status === f.status) && (!f.q || String(p.name || '').toLowerCase().includes(f.q.toLowerCase())));
    const tot = k => rows.reduce((s, p) => s + (Number(p[k]) || 0), 0);
    const revenue = tot('invoiced'), cost = tot('cost'), profit = revenue - cost;
    const margin = revenue > 0 ? Math.round(profit / revenue * 1000) / 10 : null;
    const kpis = rpKpi('money', 'blue', 'Total revenue', money(revenue), 'invoiced to date') + rpKpi('layers', 'red', 'Total cost', money(cost), 'job costs recorded') + rpKpi('bars', 'amber', 'Job margin', money(profit), '') + rpKpi('percent', 'green', 'Margin', rpPct(margin), '');
    const sel = (id, label, list, cur) => `<select id="${id}" data-rp-filter aria-label="${label}"><option value="">All ${label.toLowerCase()}</option>${list.map(v => `<option value="${esc(v.value)}"${String(v.value) === cur ? ' selected' : ''}>${esc(v.label)}</option>`).join('')}</select>`;
    const bar = `<div class="rpfilt">${sel('rpFProject', 'Projects', all.map(p => ({ value: p.id, label: p.name || '#' + p.id })), f.project)}${sel('rpFCustomer', 'Customers', customers.map(c => ({ value: c, label: c })), f.customer)}${sel('rpFStatus', 'Statuses', statuses.map(s => ({ value: s, label: s })), f.status)}<input id="rpFQ" data-rp-filter type="search" placeholder="Search jobs" value="${esc(f.q)}" aria-label="Search jobs"></div>`;
    const tr = p => `<tr><td>${esc(p.name || '#' + p.id)}<small class="muted">${esc(p.status || '')}</small></td><td>${esc(p.customer_name || p.company || '—')}</td>${rpNum(p.invoiced)}${rpNum(p.labor)}${rpNum(p.materials)}${rpNum(p.other_cost)}${rpNum(p.cost)}${rpNum(p.pending && p.pending.total)}<td class="num${p.profit != null && p.profit < 0 ? ' neg' : ''}">${p.profit == null ? '—' : esc(money(p.profit))}</td><td class="num">${rpPct(p.margin)}</td></tr>`;
    const body = `<div class="card"><div class="rpsec"><h3>Job Profitability Report</h3><span class="muted">Invoices and job costs to date; cost-only jobs show no profit</span></div>${bar}
      ${rpTable(['Project / job', 'Customer', 'Revenue', 'Labor', 'Materials', 'Other', 'Total cost', 'Pending approval', 'Profit', 'Margin'], rows.map(tr).join('') || '<tr><td colspan="10" class="muted">No projects match these filters.</td></tr>', 'jobs')}</div>
      <p class="muted rpnote">Project figures use invoices and project costs recorded to date. Pending approval is bills and time waiting for approval: shown separately, not in the cost. Overhead not tied to a project is not included.</p>`;
    const csv = [['Project', 'Customer', 'Revenue', 'Labor', 'Materials', 'Other', 'Total cost', 'Profit', 'Margin %']];
    rows.forEach(p => csv.push([p.name || '#' + p.id, p.customer_name || p.company || '', p.invoiced, p.labor, p.materials, p.other_cost, p.cost, p.profit == null ? '' : p.profit, p.margin == null ? '' : p.margin]));
    return { title: 'Financial Reports', sub: 'Project and job performance', kpis, body, csv, file: `job-profitability-${from}-${to}.csv` };
  }

  async function rpPayroll(from, to) {
    const [lab, rates, ch] = await Promise.all([api(`/api/admin/reports/labor?from=${from}&to=${to}`), api('/api/admin/ledger/rates'), api(`/api/admin/reports/crew-hours?from=${from}&to=${to}`)]);
    const burden = Number((rates.rates || []).find(r => r.key === 'ledger_burden_pct')?.value) || 0;
    // Cost is approved time only, with the overtime premium. Burden is what the ledger posted for that time, so a later rate change does not restate it.
    const emps = (lab.employees || []).map(e => {
      const appr = Number(e.approved_hours) || 0, ot = Number(e.overtime_hours) || 0, direct = Number(e.cost) || 0, bur = Number(e.burden_posted) || 0;
      return { name: e.name, reg: Math.max(0, Math.round((appr - ot) * 100) / 100), ot, rate: appr > 0 ? Math.round(direct / appr * 100) / 100 : 0, direct, burden: Math.round(bur * 100) / 100, total: Math.round((direct + bur) * 100) / 100 };
    });
    const direct = rpSum(emps, 'direct'), bur = rpSum(emps, 'burden'), total = direct + bur, otHrs = rpSum(emps, 'ot');
    const kpis = rpKpi('team', 'green', 'Total payroll', money(direct), 'approved hours at each rate, overtime at 1.5×') + rpKpi('percent', 'amber', 'Labor burden', money(bur), burden ? `posted to the ledger (rate now ${burden}%)` : 'posted to the ledger') + rpKpi('clock', 'blue', 'Overtime hours', String(Math.round(otHrs * 100) / 100), `over ${ch.threshold_hours || 40} hours a week`) + rpKpi('layers', 'navy', 'Total labor cost', money(total), '');
    // Each crew member's hours, with the weeks and every entry behind them. Breaks are shown, not deducted, until the owner decides.
    const crewRows = (ch.employees || []).map(e => {
      const weeks = (e.weeks || []).map(w => `<tr class="sub"><td>Week of ${esc(w.week_start)}</td><td class="num">${esc(w.hours)}</td><td class="num">${esc(w.approved_hours)}</td><td class="num">${esc(w.pending_hours)}</td><td class="num">${esc(w.overtime_hours)}</td><td></td><td></td><td></td></tr>`).join('');
      const entries = (e.entries || []).map(x => `<tr class="sub"><td>${esc(x.day)} · ${esc(x.job)}${x.approved ? '' : ' <span style="color:#c0362d">(not approved)</span>'}</td><td class="num">${esc(x.hours)}</td><td class="num">${x.approved ? esc(x.hours) : ''}</td><td class="num">${x.approved ? '' : esc(x.hours)}</td><td class="num">${esc(x.overtime_hours || '')}</td><td></td><td></td><td class="num">${esc(money(x.cost))}</td></tr>`).join('');
      return `<tr><td><b>${esc(e.name)}</b>${e.role ? ` <small class="muted">${esc(e.role)}</small>` : ''}</td><td class="num">${esc(e.clocked_hours)}</td><td class="num">${esc(e.approved_hours)}</td><td class="num">${esc(e.pending_hours)}</td><td class="num">${esc(e.overtime_hours)}</td><td class="num">${esc(e.break_hours)}</td><td class="num">${esc(e.jobs)}</td><td class="num">${esc(money(e.approved_cost))}</td></tr>${weeks}${entries}`;
    }).join('');
    const donut = total > 0 ? accDonutSvg([{ amount: direct }, { amount: bur }], total) : '<p class="muted">No labor cost in this period.</p>';
    const pending = Number(lab.totals && lab.totals.pending_hours) || 0;
    const body = `<div class="rpgrid">
      <div class="card rpmain"><div class="rpsec"><h3>Payroll Cost Report</h3><span class="muted">${esc(from)} to ${esc(to)}</span></div>
        ${rpTable(['Employee', 'Regular hrs', 'OT hrs', 'Pay rate', 'Direct cost', 'Burden', 'Total cost'], emps.map(e => `<tr><td>${esc(e.name)}</td><td class="num">${esc(e.reg)}</td><td class="num">${esc(e.ot)}</td><td class="num">${esc(money(e.rate))}/hr</td>${rpNum(e.direct)}${rpNum(e.burden)}${rpNum(e.total)}</tr>`).join('') || '<tr><td colspan="7" class="muted">No approved hours in this period.</td></tr>', 'payroll')}
        ${pending ? `<p class="muted">${esc(pending)} hour(s) are not approved yet and are not in these costs.</p>` : ''}</div>
      <div class="rpside"><div class="card"><h3 class="secth" style="margin-top:0">Labor cost breakdown</h3><div class="rpdonut">${donut}<div class="legend"><div><i style="background:#1f6fd1"></i><span style="flex:1">Direct labor</span><b>${esc(money(direct))}</b></div><div><i style="background:#2fb67c"></i><span style="flex:1">Labor burden</span><b>${esc(money(bur))}</b></div></div></div></div></div></div>
      <div class="card"><div class="rpsec"><h3>Crew hours by person</h3><span class="muted">Each person's weeks and entries are listed under their name. Breaks are unpaid and come off paid hours. Overtime is over ${esc(ch.threshold_hours || 40)} hours a week.</span></div>
        ${rpTable(['Person', 'Clocked hrs', 'Approved hrs', 'Not approved hrs', 'Overtime hrs', 'Breaks hrs', 'Jobs', 'Approved cost'], crewRows || '<tr><td colspan="8" class="muted">No time entries in this period.</td></tr>', 'crew')}
      </div>
      <p class="muted rpnote">${esc(lab.basis || '')}${bur ? '' : ' No labor burden is posted to the ledger for this period.'}</p>`;
    const csv = [['Employee', 'Regular hours', 'OT hours', 'Pay rate', 'Direct cost', 'Burden', 'Total cost']];
    emps.forEach(e => csv.push([e.name, e.reg, e.ot, e.rate, e.direct, e.burden, e.total]));
    return { title: 'Financial Reports', sub: 'Labor costs, burden, and overtime', kpis, body, csv, file: `payroll-${from}-${to}.csv` };
  }

  // A/R and A/P aging: the same five buckets. "Current" here means 0 to 30 days (current plus 1 to 30).
  function rpAging(kind, data, to) {
    const isAR = kind === 'ar';
    const rowsOf = isAR ? (() => {
      const byCust = new Map();
      (data.rows || []).forEach(r => { const k = r.customer || 'Unnamed customer'; const b = byCust.get(k) || { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, 'over-90': 0 }; b[r.bucket] = (b[r.bucket] || 0) + (Number(r.owed) || 0); byCust.set(k, b); });
      return [...byCust.entries()].map(([name, b]) => ({ name, b }));
    })() : (data.vendors || []).map(v => ({ name: v.vendor, b: v.buckets || {} }));
    const T = data.totals || {};
    const tot = rpBucketsOf(T, 0);
    const grand = Object.values(tot).reduce((s, x) => s + x, 0);
    const label = isAR ? 'Receivables' : 'Payables';
    const kpis = rpKpi(isAR ? 'money' : 'doc', isAR ? 'amber' : 'purple', `Total ${label.toLowerCase()}`, money(grand), `as of ${data.as_of || to}`) + rpKpi('check', 'green', 'Current (0-30)', money(tot.cur), '') + rpKpi('clock', 'amber', '31-60 days', money(tot.d31), '') + rpKpi('alert', 'red', '61-90 days', money(tot.d61), '') + rpKpi('alert', 'red', 'Over 90 days', money(tot.d90), '');
    const rowsHtml = rowsOf.map(({ name, b }) => { const x = rpBucketsOf(b, 0), t = x.cur + x.d31 + x.d61 + x.d90; return `<tr><td>${esc(name)}</td>${rpNum(x.cur)}${rpNum(x.d31)}${rpNum(x.d61)}${rpNum(x.d90)}${rpNum(t)}</tr>`; }).join('');
    const dRows = [{ amount: tot.cur }, { amount: tot.d31 }, { amount: tot.d61 }, { amount: tot.d90 }];
    const legend = [['Current (0-30)', '#2fb67c', tot.cur], ['31-60 days', '#f2a93b', tot.d31], ['61-90 days', '#e5534b', tot.d61], ['Over 90 days', '#8b5cf6', tot.d90]].map(([n, c, v]) => `<div><i style="background:${c}"></i><span style="flex:1">${n}</span><b>${esc(money(v))}</b></div>`).join('');
    const body = `<div class="rpgrid">
      <div class="card rpmain"><div class="rpsec"><h3>${isAR ? 'Accounts Receivable' : 'Accounts Payable'} Aging</h3><span class="muted">As of ${esc(data.as_of || to)}</span></div>
        ${rpTable(['Customer', 'Current (0-30)', '31-60', '61-90', 'Over 90', 'Total'], rowsHtml || `<tr><td colspan="6" class="muted">No outstanding ${isAR ? 'receivables' : 'payables'}.</td></tr>`, 'aging')}</div>
      <div class="rpside"><div class="card"><h3 class="secth" style="margin-top:0">Aging breakdown</h3><div class="rpdonut">${grand > 0 ? accDonutSvg(dRows, grand) : '<p class="muted">Nothing outstanding.</p>'}<div class="legend">${legend}</div></div></div></div></div>`;
    const csv = [['Name', 'Current (0-30)', '31-60', '61-90', 'Over 90', 'Total']];
    rowsOf.forEach(({ name, b }) => { const x = rpBucketsOf(b, 0); csv.push([name, x.cur, x.d31, x.d61, x.d90, x.cur + x.d31 + x.d61 + x.d90]); });
    return { title: 'Financial Reports', sub: isAR ? 'Customer receivables and aging' : 'Vendor payables and aging', kpis, body, csv, file: `${kind}-aging-${to}.csv` };
  }
  async function rpAR(from, to) { return rpAging('ar', await api(`/api/admin/ledger/ar-aging?as_of=${to}`), to); }
  async function rpAP(from, to) { return rpAging('ap', await api(`/api/admin/ledger/ap-aging?as_of=${to}`), to); }

  async function rpTax(from, to) {
    const [tx, rates] = await Promise.all([api(`/api/admin/reports/tax?from=${from}&to=${to}`), api('/api/admin/ledger/rates')]);
    const configured = Number((rates.rates || []).find(r => r.key === 'sales_tax_rate_pct')?.value) || 0;
    const kpis = rpKpi('money', 'blue', 'Taxable sales', money(tx.taxable_sales), 'invoices issued with tax') + rpKpi('receipt', 'amber', `Sales tax (${configured}%)`, money(tx.tax_collected), tx.effective_rate == null ? 'no taxed invoices yet' : `effective ${tx.effective_rate}%`) + rpKpi('check', 'green', 'Tax collected', money(tx.tax_collected), '') + rpKpi('alert', 'red', 'Tax liability', money(tx.tax_liability), 'owed on the ledger');
    const body = `<div class="card"><div class="rpsec"><h3>Tax Reports</h3><span class="muted">${esc(from)} to ${esc(to)}</span></div>
      ${rpTable(['Period', 'Taxable amount', 'Tax rate', 'Tax collected'], tx.periods.map(p => `<tr><td>${esc(p.month)}</td>${rpNum(p.taxable)}<td class="num">${rpPct(p.rate)}</td>${rpNum(p.tax)}</tr>`).join('') || '<tr><td colspan="4" class="muted">No invoices with sales tax issued in this period.</td></tr>', 'tax')}</div>
      <p class="muted rpnote">${esc(tx.note)} The rate in Settings is ${configured}%.</p>`;
    const csv = [['Period', 'Taxable amount', 'Tax rate', 'Tax collected']];
    tx.periods.forEach(p => csv.push([p.month, p.taxable, p.rate == null ? '' : p.rate, p.tax]));
    return { title: 'Financial Reports', sub: 'Sales tax, liability, and filings', kpis, body, csv, file: `sales-tax-${from}-${to}.csv` };
  }

  async function rpSummary(from, to) {
    const months = rpMonths(to);
    const [pl, bs, mon] = await Promise.all([api(`/api/admin/ledger/pnl?from=${from}&to=${to}`), api(`/api/admin/ledger/balance-sheet?as_of=${to}`), Promise.all(months.map(m => api(`/api/admin/ledger/pnl?from=${m.from}&to=${m.to}`)))]);
    const exp = (Number(pl.cost_of_services_total) || 0) + (Number(pl.operating_expenses_total) || 0);
    const cash = (bs.assets || []).find(a => a.code === '1000');
    const kpis = rpKpi('money', 'blue', 'Revenue', money(pl.revenue_total), '') + rpKpi('layers', 'red', 'Total expenses', money(exp), '') + rpKpi('bars', 'amber', 'Gross profit', money(pl.gross_profit), pl.gross_margin_pct == null ? '' : pl.gross_margin_pct + '% margin') + rpKpi('wallet', 'purple', 'Operating expenses', money(pl.operating_expenses_total), '') + rpKpi('check', Number(pl.net_profit) < 0 ? 'red' : 'green', 'Net profit', money(pl.net_profit), '') + rpKpi('arrows', 'navy', 'Cash position', money(cash ? cash.amount : 0), 'as of ' + to);
    const body = `<div class="rpgrid">
      <div class="card rpmain"><div class="rpsec"><h3>Revenue vs. expenses</h3><span class="muted">Last six months, from the ledger</span></div>${rpBars(months.map(m => m.label), [{ name: 'Revenue', color: '#1f6fd1', values: mon.map(m => m.revenue_total) }, { name: 'Expenses', color: '#2fb67c', values: mon.map(m => (Number(m.cost_of_services_total) || 0) + (Number(m.operating_expenses_total) || 0)) }])}</div>
      <div class="rpside"><div class="card"><h3 class="secth" style="margin-top:0">Key figures</h3>
        <dl class="rpdl"><dt>Revenue</dt><dd>${esc(money(pl.revenue_total))}</dd><dt>Cost of services</dt><dd>${esc(money(pl.cost_of_services_total))}</dd><dt>Gross profit</dt><dd>${esc(money(pl.gross_profit))}</dd><dt>Operating expenses</dt><dd>${esc(money(pl.operating_expenses_total))}</dd><dt>Net profit</dt><dd><b>${esc(money(pl.net_profit))}</b></dd><dt>Assets</dt><dd>${esc(money(bs.assets_total))}</dd><dt>Liabilities &amp; equity</dt><dd>${esc(money(bs.liabilities_and_equity_total))}</dd></dl></div></div></div>`;
    const csv = [['Figure', 'Amount'], ['Revenue', pl.revenue_total], ['Total expenses', exp], ['Gross profit', pl.gross_profit], ['Operating expenses', pl.operating_expenses_total], ['Net profit', pl.net_profit], ['Cash position', cash ? cash.amount : 0]];
    return { title: 'Financial Reports', sub: 'Company performance overview', kpis, body, csv, file: `financial-summary-${from}-${to}.csv` };
  }

  const RP_RUN = { pl: rpPL, bs: rpBS, cf: rpCF, jobs: rpJobs, payroll: rpPayroll, ar: rpAR, ap: rpAP, tax: rpTax, summary: rpSummary };

  function rpPeriodBar(from, to) {
    const opts = rpPresets.map(([k, l]) => `<option value="${k}"${rp.preset === k ? ' selected' : ''}>${esc(l)}</option>`).join('');
    const label = `${fmtDate(from)} – ${fmtDate(to)}`;
    return `<div class="rpbar">
      <label class="rpper"><span>Reporting period</span><select id="rpPreset" data-rp-preset>${opts}</select><b>${esc(label)}</b></label>
      ${rp.preset === 'custom' ? `<label class="rpper"><span>From</span><input type="date" id="rpFrom" value="${esc(from)}"></label><label class="rpper"><span>To</span><input type="date" id="rpTo" value="${esc(to)}"></label>` : ''}
      <button class="btn" type="button" data-rp-act="run">Run Report</button></div>`;
  }
  function rpHubHtml(from, to) {
    const tiles = RP_REPORTS.map(r => `<button type="button" class="rptile" data-rp-open="${r.key}"><span class="chip ${r.tone}">${ic(r.icon)}</span><div><b>${esc(r.label)}</b><small>${esc(r.desc)}</small></div></button>`).join('');
    return `<div class="rphead"><div class="rphd"><span class="rphic">${ic('bars')}</span><div><h2>Reports Center</h2><p class="muted">Generate financial statements and business reports for any period.</p></div></div>${rpPeriodBar(from, to)}</div>
      <div class="rptiles">${tiles}</div>`;
  }
  function rpPageHtml(key, from, to, r) {
    const cur = RP_REPORTS.find(x => x.key === key);
    const subs = RP_REPORTS.map(x => `<button type="button" class="rpsub${x.key === key ? ' on' : ''}" data-rp-open="${x.key}">${ic(x.icon)}<span>${esc(x.label)}</span></button>`).join('');
    const actions = `<div class="rpacts">${key === 'pl' ? '<button class="btn ghost small" type="button" data-rp-act="tx">View Transactions</button>' : ''}<button class="btn ghost small" type="button" data-rp-act="csv">Export CSV</button><button class="btn ghost small" type="button" data-rp-act="print">Export PDF</button><button class="btn ghost small" type="button" data-rp-act="print">Print</button></div>`;
    return `<div class="rphead"><div class="rphd"><span class="rphic">${ic(cur.icon)}</span><div><h2>${esc(r.title)}</h2><p class="muted">${esc(r.sub)}</p></div></div>${rpPeriodBar(from, to)}</div>
      <div class="rpsubs">${subs}</div>
      <div class="rpkpis">${r.kpis}</div>
      <div class="rpacthead"><button class="btn ghost small" type="button" data-rp-act="hub">${ic('back')} Reports Center</button>${actions}</div>
      <div class="rpbody">${r.body}</div>`;
  }
  // Renders the Reports tab. Called on open, on period change and on each report switch.
  async function rpRender() {
    const host = $('#accReportsHost'); if (!host) return;
    const seq = ++rp.seq;
    const [from, to] = rpCurrentRange();
    host.innerHTML = '<p class="muted">Loading the report…</p>';
    if (rp.key === 'hub') { host.innerHTML = rpHubHtml(from, to); return; }
    try {
      const r = await RP_RUN[rp.key](from, to);
      if (seq !== rp.seq) return;
      rp.data = r; host.innerHTML = rpPageHtml(rp.key, from, to, r);
    } catch (err) { if (seq === rp.seq) host.innerHTML = rpPageHtml(rp.key, from, to, { title: 'Financial Reports', sub: '', kpis: '', body: `<p class="msg err">${esc(err.message)}</p>`, csv: null }); }
  }
  // One delegated handler for the whole Reports tab.
  function rpBind() {
    const host = $('#accReportsHost'); if (!host || host.dataset.bound) return;
    host.dataset.bound = '1';
    host.addEventListener('click', e => {
      const open = e.target.closest('[data-rp-open]'), act = e.target.closest('[data-rp-act]');
      if (open) { rp.key = open.dataset.rpOpen; rp.filter = { project: '', customer: '', status: '', q: '' }; return rpRender(); }
      if (!act) return;
      const a = act.dataset.rpAct;
      if (a === 'hub') { rp.key = 'hub'; return rpRender(); }
      if (a === 'run') { const pf = $('#rpFrom'), pt = $('#rpTo'); if (rp.preset === 'custom' && pf && pt) { rp.from = pf.value; rp.to = pt.value; } return rpRender(); }
      if (a === 'tx') return showAccTab('ledger');
      if (a === 'print') return window.print();
      if (a === 'csv' && rp.data && rp.data.csv) return rpCsv(rp.data.csv, rp.data.file);
    });
    host.addEventListener('change', e => {
      const p = e.target.closest('[data-rp-preset]');
      if (p) { rp.preset = p.value; if (p.value !== 'custom') { rp.from = ''; rp.to = ''; return rpRender(); } const [f, t] = rpRange('month'); rp.from = f; rp.to = t; return rpRender(); }
      if (e.target.closest('[data-rp-filter]')) {
        rp.filter = { project: $('#rpFProject') ? $('#rpFProject').value : '', customer: $('#rpFCustomer') ? $('#rpFCustomer').value : '', status: $('#rpFStatus') ? $('#rpFStatus').value : '', q: $('#rpFQ') ? $('#rpFQ').value.trim() : '' };
        return rpRender();
      }
    });
  }

  // The accounting tab bar (in the page header) and the journal rows.
  const ACC_TABS = [['overview', 'Overview', 'home'], ['reports', 'Reports', 'bars'], ['expenses', 'Expenses', 'wallet'], ['jobs', 'Job Costing', 'briefcase'], ['reconciliation', 'Reconciliation', 'bank'], ['ledger', 'Ledger & Audit', 'book'], ['settings', 'Settings', 'gear']];
  function renderAccTabs() {
    const nav = $('#accTabs'); if (!nav) return;
    nav.innerHTML = ACC_TABS.map(([k, l, i]) => `<button type="button" data-acctab="${k}">${ic(i)}<span>${esc(l)}</span></button>`).join('');
    if (!nav.dataset.bound) { nav.dataset.bound = '1'; nav.addEventListener('click', e => { const b = e.target.closest('button[data-acctab]'); if (b) showAccTab(b.dataset.acctab); }); }
  }
  // Journal: the latest posted entries, newest first. The amount is the total of each entry's debits.
  function accJournalHtml(entries) {
    const rows = entries.slice(0, 25).map(e => {
      const amt = (e.lines || []).reduce((s, l) => s + (Number(l.debit) || 0), 0);
      return `<tr><td>${esc(fmtDate(e.entry_date))}</td><td>#${esc(e.id)}</td><td>${esc(e.memo || '')}</td><td>${esc(e.source || '')}</td><td class="num">${esc(money(amt))}</td></tr>`;
    }).join('');
    return rows || '<tr><td colspan="5" class="muted">No entries posted yet.</td></tr>';
  }
  async function accCsv(kind) {
    const url = kind === 'journal' ? '/api/admin/ledger/export/journal.csv' : '/api/admin/ledger/export/trial-balance.csv';
    try {
      const r = await fetch(url, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('Export failed (' + r.status + ')');
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = kind === 'journal' ? 'journal.csv' : 'trial-balance.csv'; a.click();
    } catch (err) { toast(err.message, true); }
  }

  async function loadAccounting() {
    const body = $('#accBody'); if (!body) return;
    body.innerHTML = '<p class="muted">Loading the books…</p>';
    let pl, bs, tie, periods, recs, bills, drift;
    try {
      [pl, bs, tie, periods, recs, bills, drift] = await Promise.all([
        api('/api/admin/ledger/pnl'), api('/api/admin/ledger/balance-sheet'), api('/api/admin/receivables/tie-out'),
        api('/api/admin/ledger/periods'), api('/api/admin/ledger/reconciliations'), api('/api/admin/expenses'), api('/api/admin/ledger/cost-drift')]);
    } catch (err) { body.innerHTML = '<p class="msg err">' + esc(err.message) + '</p>'; return; }
    const rowsOf = list => list.length ? list.map(x => `<tr><td>${esc(x.code)}</td><td>${esc(x.name)}</td><td class="num">${money(x.amount)}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">Nothing posted yet.</td></tr>';
    const total = (label, v) => `<tr><th colspan="2">${esc(label)}</th><th class="num">${money(v)}</th></tr>`;
    const tieBadge = tie.tied_out ? '<span class="pill st-Approved">Tied out</span>' : '<span class="pill st-Declined">Not tied out</span>';
    // The AI's reading of a receipt is a suggestion only; it is shown under the bill for a person to check.
    const aiLine = b => {
      if (!b.ai_read) return '';
      let r; try { r = JSON.parse(b.ai_read); } catch { return ''; }
      const total = r.total == null ? 'unclear' : money(r.total);
      const warn = r.total_matches_bill === false ? ' · does NOT match the bill amount, check it' : '';
      return `<div class="muted"><small>AI reading (suggestion): ${esc(r.vendor || 'vendor unclear')} ${esc(r.date || '')} total ${total}${esc(warn)}</small></div>`;
    };
    // A bill's state comes from fields the server already keeps: void, paid, approved (posted to the books) or waiting for approval.
    const billState = b => b.status === 'Void' ? 'void' : b.status === 'Paid' ? 'paid' : b.approved_by ? 'approved' : 'waiting';
    const allBills = bills.bills || [];
    const countOf = st => allBills.filter(b => billState(b) === st).length;
    const sumOf = st => allBills.filter(b => billState(b) === st).reduce((s, b) => s + (Number(b.amount) || 0), 0);
    const withReceipt = allBills.filter(b => b.receipt_file && b.status !== 'Void').length;
    const withAi = allBills.filter(b => b.ai_read && b.status !== 'Void').length;
    // A possible duplicate: another live bill with the same vendor and amount, dated within three days. Shown as a warning only.
    const dupOf = b => {
      if (b.status === 'Void') return '';
      const d = allBills.find(o => o.id !== b.id && o.status !== 'Void' && String(o.vendor || '').trim().toLowerCase() === String(b.vendor || '').trim().toLowerCase() && Number(o.amount) === Number(b.amount) && Math.abs(new Date(o.bill_date) - new Date(b.bill_date)) <= 3 * 864e5);
      return d ? `<div class="muted"><small>Possible duplicate of bill ${esc(d.id)}. Check before approving.</small></div>` : '';
    };
    const noCategory = allBills.filter(b => b.status !== 'Void' && !String(b.category || '').trim()).length;
    // Possible duplicate (same as the row warning), an AI total that does not match, and the review flag for the workspace.
    const isDupBill = b => b.status !== 'Void' && allBills.some(o => o.id !== b.id && o.status !== 'Void' && String(o.vendor || '').trim().toLowerCase() === String(b.vendor || '').trim().toLowerCase() && Number(o.amount) === Number(b.amount) && Math.abs(new Date(o.bill_date) - new Date(b.bill_date)) <= 3 * 864e5);
    const aiMismatch = b => { try { const r = JSON.parse(b.ai_read || 'null'); return !!(r && r.total_matches_bill === false); } catch { return false; } };
    const needsReview = b => b.status !== 'Void' && b.status !== 'Paid' && (!String(b.category || '').trim() || !b.receipt_file || isDupBill(b) || aiMismatch(b));
    const pad2 = n => String(n).padStart(2, '0');
    const weekStart = (() => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; })();
    const weekBills = allBills.filter(b => b.status !== 'Void' && String(b.bill_date || '') >= weekStart);
    const weekSum = list => list.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    const jobWeek = weekBills.filter(b => b.project_id), overheadWeek = weekBills.filter(b => !b.project_id);
    const waitWeek = weekBills.filter(b => billState(b) === 'waiting');
    const reviewCount = allBills.filter(needsReview).length;
    const dupCount = allBills.filter(isDupBill).length;
    const aiCount = allBills.filter(b => b.ai_read && b.status !== 'Void').length;
    const liveCount = allBills.filter(b => b.status !== 'Void').length;
    const companyCount = allBills.filter(b => b.status !== 'Void' && !b.project_id).length;
    const jobCount = allBills.filter(b => b.status !== 'Void' && b.project_id).length;
    const billRows = allBills.map(b => `<tr data-bstate="${billState(b)}" data-bdate="${esc(b.bill_date)}" data-review="${needsReview(b) ? 1 : 0}" data-ai="${b.ai_read && b.status !== 'Void' ? 1 : 0}" data-company="${b.project_id ? 0 : 1}" data-job="${b.project_id ? 1 : 0}"><td>${esc(b.bill_date)}</td><td>${b.source === 'crew' ? 'Crew' : 'Office'}</td><td>${esc(b.vendor)}${dupOf(b)}</td><td>${esc(b.description || '')}${(b.splits || []).length ? `<div class="muted"><small>${b.splits.map(l => esc(l.project_name || (l.project_id ? 'Job ' + l.project_id : 'Overhead')) + ' ' + money(l.amount)).join(' · ')}</small></div>` : ''}${aiLine(b)}</td><td>${esc(b.category || '—')}</td><td>${b.project_id ? esc(b.project_name || ('Job ' + b.project_id)) : 'Company'}</td><td class="num">${money(b.amount)}</td><td>${esc(b.status)}${b.status === 'Void' && b.void_reason ? `<div class="muted">${esc(b.void_reason)}</div>` : ''}</td><td><button class="btn small ghost" data-accreview="${b.id}" type="button">Review</button> <details class="acc-more"><summary class="btn small ghost">More</summary><div class="acc-more-list">${b.receipt_file ?`<button class="btn small ghost" data-accview="${b.id}" type="button">Receipt</button> ` : ''}<button class="btn small ghost" data-accattach="${b.id}" type="button">Attach receipt</button> ${b.receipt_file ? `<button class="btn small ghost" data-accread="${b.id}" type="button">Read receipt</button> ` : ''}${b.status === 'Open' && !b.approved_by ? `<button class="btn small ghost" data-accappr="${b.id}" type="button">Approve</button> ` : ''}${b.status === 'Open' ? `<button class="btn small ghost" data-accedit="${b.id}" type="button">Edit</button> <button class="btn small ghost" data-accsplit="${b.id}" type="button">Split</button> <button class="btn small ghost" data-accpay="${b.id}" type="button">Mark paid</button> ` : ''}${b.status === 'Paid' ? `<button class="btn small ghost" data-accvoid="${b.id}" type="button">Void (reverses payment)</button>` : b.status === 'Open' ? `<button class="btn small ghost" data-accvoid="${b.id}" type="button">Void</button>` : ''}</div></details></td></tr>`).join('') || '<tr><td colspan="9" class="muted">No bills yet.</td></tr>';
    const reconRows = (recs.reconciliations || []).slice(0, 10).map(r => `<tr><td>${esc(r.as_of)}</td><td class="num">${money(r.statement_balance)}</td><td class="num">${money(r.ledger_balance)}</td><td class="num">${money(r.difference)}</td><td>${esc(r.note || '')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No reconciliations yet.</td></tr>';
    const driftRows = (drift.drift || []).map(d => `<li>${esc(d.ref)}: ${esc(d.issue)}</li>`).join('') || '<li class="muted">No recorded costs changed after posting.</li>';
    const openRows = (tie.unposted || []).map(i => `<tr><td>${esc(i.invoice_number || i.id)}</td><td class="num">${money(i.amount)}</td><td class="num">${money(i.tax_amount)}</td><td><button class="btn small ghost" data-acctax="${i.id}" type="button">Set sales tax</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">Every invoice is on the ledger.</td></tr>';
    const closedTo = periods.closed_through ? 'Closed through ' + esc(periods.closed_through) : 'Books are open (not closed yet)';
    // Overview extras. Each one is optional: if it fails, that part of the overview is empty and the rest still shows.
    const today = new Date().toISOString().slice(0, 10), yearStart = today.slice(0, 4) + '-01-01';
    const sixAgo = (() => { const d = new Date(); d.setMonth(d.getMonth() - 5, 1); return d.toISOString().slice(0, 10); })();
    const [monthlyR, finR, entR] = await Promise.allSettled([
      api(`/api/admin/reports/monthly?from=${sixAgo}&to=${today}`), api(`/api/admin/reports/finance?from=${yearStart}&to=${today}`), api('/api/admin/ledger/entries')]);
    const monthly = monthlyR.status === 'fulfilled' ? monthlyR.value : { months: [] };
    const fin = finR.status === 'fulfilled' ? finR.value : { projects: [] };
    const entries = entR.status === 'fulfilled' ? (entR.value.entries || []) : [];
    const overviewHtml = accOverviewHtml({ pl, tie, monthly, fin, entries });
    body.innerHTML = `
      <div class="accg accov" data-accg="overview">${overviewHtml}</div>
      <div class="accg" data-accg="reports" id="accReportsHost" hidden></div>
      <div class="accg" data-accg="settings" id="accRatesHost" hidden></div>
      <div class="card accg" data-accg="settings" id="bankConnHost" hidden></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><div id="bankKpiHost"></div></div>
      <div class="card accg" data-accg="reconciliation" id="bankStageHost" style="margin:12px 0"></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Receivables tie-out ${tieBadge}</h2>
        <p class="muted">Difference between what customers owe and the ledger's receivable: <b>${money(tie.difference)}</b>. Unposted invoices: ${tie.unposted_invoices}. Unposted payments: ${tie.unposted_payments}.</p>
        <p class="muted">${esc(tie.gap)}</p></div>
      <div class="card accg" data-accg="expenses" style="margin:12px 0"><div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px"><div><h2 class="secth" style="margin:0">Expenses &amp; receipts</h2><p class="muted" style="margin:2px 0 0">Enter a bill, attach its receipt, approve it to post it to the books, then mark it paid.</p></div><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn small ghost" id="accUpload" type="button">Upload receipt</button><button class="btn small ghost" id="accScanGo" type="button">Scan</button><button class="btn small" id="accNewBill" type="button">New bill</button></div></div>
        <div class="acc-stages" aria-label="Expense workflow">
          <div class="acc-stage"><span class="muted">Captured</span><b>${liveCount}</b><span class="muted">bills entered</span></div>
          <div class="acc-stage"><span class="muted">AI read</span><b>${aiCount}</b><span class="muted">suggestion only</span></div>
          <div class="acc-stage"><span class="muted">Needs review</span><b>${reviewCount}</b><span class="muted">${dupCount} possible duplicate${dupCount === 1 ? '' : 's'}</span></div>
          <div class="acc-stage"><span class="muted">Waiting approval</span><b>${countOf('waiting')}</b><span class="muted">${money(sumOf('waiting'))}</span></div>
          <div class="acc-stage"><span class="muted">Approved, not paid</span><b>${countOf('approved')}</b><span class="muted">${money(sumOf('approved'))}</span></div>
          <div class="acc-stage"><span class="muted">Paid</span><b>${countOf('paid')}</b><span class="muted">${money(sumOf('paid'))}</span></div>
        </div>
        <div class="filt" style="margin:4px 0"><label>From <input type="date" id="billFrom"></label><label>To <input type="date" id="billTo"></label><button type="button" class="btn small ghost" id="billClear">Clear dates</button></div>
        <div class="acc-filters" role="tablist" aria-label="Filter bills">
          <button type="button" class="btn small ghost on" data-bfilter="all">Workspace (${allBills.length})</button>
          <button type="button" class="btn small ghost" data-bfilter="review">Needs review (${reviewCount})</button>
          <button type="button" class="btn small ghost" data-bfilter="ai">AI read (${aiCount})</button>
          <button type="button" class="btn small ghost" data-bfilter="waiting">Waiting approval (${countOf('waiting')})</button>
          <button type="button" class="btn small ghost" data-bfilter="approved">Approved (${countOf('approved')})</button>
          <button type="button" class="btn small ghost" data-bfilter="paid">Paid (${countOf('paid')})</button>
          <button type="button" class="btn small ghost" data-bfilter="company">Company bills (${companyCount})</button>
          <button type="button" class="btn small ghost" data-bfilter="job">Job expenses (${jobCount})</button>
          <button type="button" class="btn small ghost" data-bfilter="void">Void (${countOf('void')})</button>
        </div>
        <div class="acc-two">
          <div class="acc-panel"><h3 class="secth" style="margin:0 0 6px">This week</h3>
            <dl class="acc-rv-facts"><dt>Total expenses</dt><dd>${money(weekSum(weekBills))}</dd><dt>Job costs</dt><dd>${money(weekSum(jobWeek))}</dd><dt>Company overhead</dt><dd>${money(weekSum(overheadWeek))}</dd><dt>Waiting approval</dt><dd>${money(weekSum(waitWeek))}</dd></dl>
            <p class="muted"><small>Bills dated from ${esc(weekStart)} (Monday) to now.</small></p></div>
          <div class="acc-panel"><h3 class="secth" style="margin:0 0 6px">Weekly accounting review</h3>
            <div class="acc-tiles"><div><span class="muted">Job receipts</span><b>${jobWeek.length}</b></div><div><span class="muted">Company bills</span><b>${overheadWeek.length}</b></div><div><span class="muted">Exceptions</span><b>${reviewCount}</b></div><div><span class="muted">Possible duplicates</span><b>${dupCount}</b></div><div><span class="muted">No category</span><b>${noCategory}</b></div></div>
            <button class="btn" type="button" id="accBatchGo">Review &amp; approve batch</button>
            <p class="muted"><small>Opens the weekly close below, where you check each bill and approve it.</small></p></div>
        </div>
        <div id="accReview" class="acc-review" hidden>
          <div class="acc-rv-tabs" style="grid-column:1 / -1;display:flex;gap:6px;flex-wrap:wrap" role="tablist" aria-label="Receipt views">
            <button type="button" class="btn small on" data-rvtab="receipt">Receipt preview</button>
            <button type="button" class="btn small ghost" data-rvtab="ai">AI extracted</button>
            <button type="button" class="btn small ghost" data-rvtab="alloc">Allocation</button>
          </div>
          <div class="acc-rv-doc" id="accRvDoc"></div>
          <div class="acc-rv-side">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h3 class="secth" id="accRvTitle" style="margin:0"></h3><button type="button" class="btn small ghost" id="accRvClose">Close</button></div>
            <dl class="acc-rv-facts" id="accRvFacts"></dl>
            <div id="accRvAi"></div>
            <div id="accRvCat"></div>
            <div class="filt" id="accRvUpload"><label for="accRvFile">Receipt: take a photo or choose a file (photo or PDF)</label><input type="file" id="accRvFile" accept="image/*,application/pdf" capture="environment"> <button class="btn small ghost" type="button" id="accRvScan">Scan receipt (crop, several pages)</button></div>
            <div id="accScan" class="acc-scan" hidden>
              <p class="muted"><small>Add one photo per page. Crop each page and turn it if needed. Save makes one PDF receipt from the pages.</small></p>
              <div class="filt"><label for="accScanFile">Add pages (take a photo or choose photos)</label><input type="file" id="accScanFile" accept="image/*" capture="environment" multiple></div>
              <div id="accScanPages"></div>
              <div class="filt"><button class="btn small" type="button" id="accScanSave">Save scan as the receipt</button><button class="btn small ghost" type="button" id="accScanCancel">Cancel</button></div>
            </div>
            <div class="filt" id="accRvActions">
              <button class="btn small ghost" type="button" data-accread="" id="accRvRead" hidden>Read receipt</button>
              <button class="btn small ghost" type="button" data-acccat="" id="accRvSuggest" hidden>Suggest category</button>
              <button class="btn small" type="button" data-accappr="" id="accRvApprove" hidden>Approve</button>
              <button class="btn small ghost" type="button" data-accedit="" id="accRvEdit" hidden>Edit</button>
              <button class="btn small ghost" type="button" data-accsplit="" id="accRvSplit" hidden>Split</button>
              <button class="btn small ghost" type="button" data-accpay="" id="accRvPay" hidden>Mark paid</button>
              <button class="btn small ghost" type="button" data-accvoid="" id="accRvReject" hidden>Reject (void, with a reason)</button>
            </div>
          </div>
        </div>
        <div id="monthlyHost" style="margin:8px 0"></div>
        <div class="tablewrap"><table class="t"><thead><tr><th>Date</th><th>Source</th><th>Vendor</th><th>Description</th><th>Category</th><th>Job</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead><tbody>${billRows}</tbody></table></div>
        <h3 class="secth" style="margin:18px 0 4px;font-size:1rem">Weekly close</h3>
        <p class="muted" style="margin:0 0 8px">Bills waiting for approval in the range. Approving posts the checked bills to the books; unchecked ones stay pending.</p>
        <div class="row" style="display:flex;gap:8px;align-items:end;flex-wrap:wrap"><label>From <input type="date" id="closeFrom"></label><label>To <input type="date" id="closeTo"></label><button class="btn small ghost" id="closeLoad" type="button">Show</button></div>
        <div id="closeHost" style="margin-top:8px"></div>
        <div id="closeTimeHost" style="margin-top:12px"></div></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Periods</h2>
        <p class="muted">${closedTo}. Once closed, nothing can be posted on or before that date.</p>
        <button class="btn small" id="accClose" type="button">Close the books through a date</button></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><div style="display:flex;justify-content:space-between;align-items:center"><h2 class="secth" style="margin:0">Bank reconciliation</h2><button class="btn small" id="accRecon" type="button">Reconcile cash</button></div>
        <div class="tablewrap"><table class="t"><thead><tr><th>As of</th><th class="num">Bank</th><th class="num">Ledger</th><th class="num">Difference</th><th>Note</th></tr></thead><tbody>${reconRows}</tbody></table></div></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Bank statement</h2>
        <p class="muted">Paste the statement as CSV: date, description, amount (money in positive, money out negative). Lines already imported are skipped. Matching then links lines to ledger cash.</p>
        <textarea id="accBankCsv" rows="5" style="width:100%" placeholder="2026-11-21,ACH from customer,25000"></textarea>
        <div class="filt"><button class="btn small" id="accBankImport" type="button">Import and match</button></div>
        <div id="accBankOut"></div></div>
      <div class="card accg" data-accg="jobs" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Task budgets and task cost</h2>
        <p class="muted">Enter a project number to see each task's budget, its actual cost, and what is not on a task yet.</p>
        <div class="filt"><input id="accTaskProject" type="number" min="1" placeholder="Project number"><button class="btn small" id="accTaskGo" type="button">Show tasks</button></div>
        <div id="accTaskOut"></div></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Earn advance billing</h2>
        <p class="muted">For an invoice billed ahead (paid ahead), move the part of the deposit that is now earned into revenue, as the work is done. Work billed after it is done goes to revenue on issue and does not need this.</p>
        <div class="filt"><input id="accEarnId" type="number" min="1" placeholder="Invoice number"><input id="accEarnAmt" type="number" min="0" step="0.01" placeholder="Amount earned ($)"><input id="accEarnDate" type="date" aria-label="Date the work was done"><input id="accEarnNote" placeholder="Note" style="flex:1"><button class="btn small" id="accEarnGo" type="button">Earn</button></div>
        <div id="accEarnOut" class="muted"></div></div>
      <div class="card accg" data-accg="ledger" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Journal</h2><p class="muted">The latest posted entries.</p>
        <div class="tablewrap"><table class="t"><thead><tr><th>Date</th><th>Entry</th><th>Memo</th><th>Source</th><th class="num">Amount</th></tr></thead><tbody>${accJournalHtml(entries)}</tbody></table></div>
        <div class="filt"><button class="btn small ghost" type="button" data-acccsv="journal">Export journal CSV</button><button class="btn small ghost" type="button" data-acccsv="trial">Export trial balance CSV</button></div></div>
      <div class="card accg" data-accg="ledger" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Adjustments</h2>
        <p class="muted">The ledger posts on its own. Use an adjustment for a correction. One line per account: <code>account | debit | credit</code>. Debits must equal credits. Dates in a closed period are refused.</p>
        <div class="filt"><input id="accAdjDate" type="date" aria-label="Adjustment date"><input id="accAdjMemo" placeholder="Memo (why)" style="flex:1"></div>
        <textarea id="accAdjLines" rows="4" style="width:100%" placeholder="1000 | 500 | 0&#10;4000 | 0 | 500"></textarea>
        <div class="filt"><button class="btn small" id="accAdjPost" type="button">Post adjustment</button></div>
        <p class="muted">Reverse an entry (the reversal is a new entry; the original stays):</p>
        <div class="filt"><input id="accRevId" type="number" min="1" placeholder="Entry number"><input id="accRevReason" placeholder="Reason" style="flex:1"><button class="btn small ghost" id="accRevGo" type="button">Reverse</button></div>
      </div>
      <div class="card accg" data-accg="ledger" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Payroll</h2>
        <p class="muted">Owner only. Record each pay run from your payroll provider's report: gross wages must equal net pay plus withholdings. The withholdings stay owed until you remit them.</p>
        <div class="filt"><input id="accPayDate" type="date" aria-label="Pay date"><input id="accPayMemo" placeholder="Pay period (for example Nov 1-7)" style="flex:1"></div>
        <div class="filt"><input id="accPayGross" type="number" min="0" step="0.01" placeholder="Gross wages"><input id="accPayNet" type="number" min="0" step="0.01" placeholder="Net pay"><input id="accPayWh" type="number" min="0" step="0.01" placeholder="Withholdings"><button class="btn small" id="accPayGo" type="button">Record pay run</button></div>
        <p class="muted">Remit withholdings to the government:</p>
        <div class="filt"><input id="accRemitDate" type="date" aria-label="Remittance date"><input id="accRemitAmt" type="number" min="0" step="0.01" placeholder="Amount remitted"><input id="accRemitMemo" placeholder="Pay period covered" style="flex:1"><button class="btn small ghost" id="accRemitGo" type="button">Record remittance</button></div>
        <h3 class="secth" style="margin-top:14px">Import a pay register (any provider)</h3>
        <p class="muted">Upload or paste the provider's pay register CSV (one row per employee, or with a total row). Map the columns, preview the totals, then post one pay run. Nothing posts until you confirm, and the same file cannot be posted twice.</p>
        <div class="filt"><input id="accRegProvider" placeholder="Provider (for example ADP, Gusto, Paychex)"><input id="accRegDate" type="date" aria-label="Pay date"><input id="accRegMemo" placeholder="Pay period" style="flex:1"></div>
        <div class="filt"><input id="accRegGross" placeholder="Gross column (header)" value="Gross"><input id="accRegNet" placeholder="Net column (header)" value="Net"><input id="accRegWh" placeholder="Withholding column (header)" value="Withholding"><input id="accRegEmp" placeholder="Employee column (optional)"></div>
        <div class="filt"><input id="accRegFile" type="file" accept=".csv,text/csv" aria-label="Pay register CSV file"></div>
        <textarea id="accRegText" rows="5" style="width:100%" placeholder="Or paste the CSV here"></textarea>
        <div class="filt"><button class="btn small ghost" id="accRegPreview" type="button">Preview totals</button><button class="btn small" id="accRegPost" type="button" disabled>Post pay run</button></div>
        <div id="accRegOut"></div>
      </div>
      <div class="card accg" data-accg="ledger" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Trace a document</h2>
        <p class="muted">Start from an estimate, contract, project, invoice or subscription number to see the whole chain, the money at each step, and where it sits on the ledger.</p>
        <div class="filt"><select id="accTKind"><option value="estimate">Estimate</option><option value="contract">Contract</option><option value="project">Project</option><option value="invoice">Invoice</option><option value="subscription">Subscription</option></select><input id="accTId" type="number" min="1" placeholder="Number"><button class="btn small" id="accTGo" type="button">Trace</button></div>
        <div id="accTOut"></div></div>
      <div class="card accg" data-accg="reconciliation" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Invoices not yet on the ledger</h2><p class="muted">Set sales tax before the sync posts the invoice. Tax set after posting cannot be changed in place.</p>
        <div class="tablewrap"><table class="t"><thead><tr><th>Invoice</th><th class="num">Amount</th><th class="num">Sales tax</th><th></th></tr></thead><tbody>${openRows}</tbody></table></div></div>
      <div class="card accg" data-accg="jobs" style="margin:12px 0"><h2 class="secth" style="margin-top:0">Recorded costs changed after posting</h2><ul>${driftRows}</ul></div>`;
    // Tab bar, overview quick actions and the transaction filter.
    renderAccTabs(); rpBind();
    // Filter chips show only the bills in that state. Hiding is client-side; the data is unchanged.
    // A row shows only if it passes both the state chip and the date range.
    let billChip = 'all';
    const applyBillFilters = () => {
      const from = ($('#billFrom') || {}).value || '', to = ($('#billTo') || {}).value || '';
      body.querySelectorAll('tr[data-bstate]').forEach(tr => {
        const d = tr.dataset.bdate || '';
        // The flag tabs (review, ai, company, job) read the row's flags; the others read the bill's state.
        const flagTab = ['review', 'ai', 'company', 'job'].includes(billChip);
        const chipOk = billChip === 'all' || (flagTab ? tr.dataset[billChip] === '1' : tr.dataset.bstate === billChip);
        tr.hidden = !chipOk || (!!from && d < from) || (!!to && d > to);
      });
    };
    body.querySelectorAll('[data-bfilter]').forEach(chip => chip.onclick = () => {
      billChip = chip.dataset.bfilter;
      body.querySelectorAll('[data-bfilter]').forEach(x => x.classList.toggle('on', x === chip));
      applyBillFilters();
    });
    ['#billFrom', '#billTo'].forEach(sel => { const el = $(sel); if (el) el.onchange = applyBillFilters; });
    if ($('#billClear')) $('#billClear').onclick = () => { $('#billFrom').value = ''; $('#billTo').value = ''; applyBillFilters(); };
    // The batch button only moves to the weekly close, where each bill is checked and approved by hand. It approves nothing itself.
    if ($('#accBatchGo')) $('#accBatchGo').onclick = () => { const host = $('#closeHost'); if (host && host.scrollIntoView) host.scrollIntoView({ behavior: 'smooth', block: 'start' }); const from = $('#closeFrom'); if (from) from.focus(); };
    body.querySelectorAll('[data-acccsv]').forEach(b => b.onclick = () => accCsv(b.dataset.acccsv === 'journal' ? 'journal' : 'trial'));
    const accEl = body.querySelector('.accov');
    if (accEl) accEl.addEventListener('click', e => {
      const seg = e.target.closest('[data-accseg]'), go2 = e.target.closest('[data-acctab-go]');
      if (go2) return showAccTab(go2.dataset.acctabGo);
      if (!seg) return;
      accEl.querySelectorAll('[data-accseg]').forEach(x => x.classList.toggle('on', x === seg));
      const rows = accEl.querySelector('#accTxRows'); if (rows) rows.innerHTML = accTxRowsHtml(entries, seg.dataset.accseg);
    });
    body.querySelectorAll('[data-accqa]').forEach(b => b.onclick = () => {
      const k = b.dataset.accqa;
      if (k === 'invoice' || k === 'payment') return go('invoices');
      if (k === 'expense') { showAccTab('expenses'); const nb = $('#accNewBill'); if (nb) nb.click(); return; }
      if (k === 'receipt') return showAccTab('expenses');
      if (k === 'jobs') return showAccTab('jobs');
    });
    showAccTab(accTab);
    loadRatesCard(body.querySelector('#accRatesHost'));
    renderBankConnections(body.querySelector('#bankConnHost'));
    renderBankStaging(body.querySelector('#bankStageHost'), body.querySelector('#bankKpiHost'));
    const traceTable = (heads, rows) => `<div class="tablewrap"><table class="t"><thead><tr>${heads.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${heads.length}" class="muted">None in this chain.</td></tr>`}</tbody></table></div>`;
    const renderTrace = t => {
      const e = v => esc(v == null ? '' : v);
      const sec = (title, inner) => `<h3 class="secth" style="margin:14px 0 6px">${esc(title)}</h3>${inner}`;
      const f = t.figures;
      $('#accTOut').innerHTML =
        sec('Estimate and proposal', traceTable(['Number', 'Project', 'Customer', 'Status', 'Proposal total', 'Cost'], t.estimates.map(x => [e(x.id), e(x.project_name), e(x.customer_name), e(x.status), money(x.proposal_total), money(x.total_cost)]))) +
        sec('Contracts, amendments and renewals', traceTable(['Number', 'Kind', 'Status', 'Signature', 'Value'], t.contracts.map(x => [e(x.id), e(x.kind || 'Contract'), e(x.status), e(x.signature_status), money(x.value)]))) +
        sec('Projects', traceTable(['Number', 'Name', 'Status'], t.projects.map(x => [e(x.id), e(x.name), e(x.status)]))) +
        sec('Subscriptions', traceTable(['Number', 'Customer', 'Service', 'Monthly', 'Status'], t.subscriptions.map(x => [e(x.id), e(x.customer_name), e(x.service), money(x.monthly_amount), e(x.status)]))) +
        sec('Invoices', traceTable(['Invoice', 'Kind', 'Amount', 'Sales tax', 'Paid', 'Balance', 'On ledger'], t.invoices.map(x => [e(x.invoice_number || x.id), x.subscription_id ? 'Subscription ' + e(x.billing_period || '') : 'Project', money(x.amount), money(x.tax_amount), money(x.paid), money(x.balance), x.on_ledger ? 'Yes' : 'No']))) +
        sec('Payments', traceTable(['Number', 'Invoice', 'Amount', 'Received'], t.payments.map(x => [e(x.id), e(x.invoice_id), money(x.amount), e(String(x.received_at || '').slice(0, 10))]))) +
        sec('Ledger entries', traceTable(['Entry', 'Date', 'Memo', 'Source', 'Reference', 'Status'], t.ledger_entries.map(x => [e(x.id), e(x.entry_date), e(x.memo), e(x.source), e(x.source_ref || ''), x.reverses_id ? 'Reversal of ' + e(x.reverses_id) : 'Posted']))) +
        sec('Figures', traceTable(['Figure', 'Amount'], [
          ['Estimate proposal total', money(f.estimate_proposal_total)], ['Estimate cost', money(f.estimate_cost)], ['Contract value (reports rule)', money(f.contract_value)],
          ['Project invoices', money(f.project_invoiced)], ['Sales tax on project invoices', money(f.project_sales_tax)], ['Subscription invoices', money(f.subscription_invoiced)],
          ['Paid', money(f.paid)], ['Owed', money(f.owed)]].map(([a, b]) => [esc(a), b]))) +
        (t.notes.length ? sec('What to check', `<ul>${t.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`) : '');
    };
    $('#accTGo').onclick = async () => {
      const kind = $('#accTKind').value, id = $('#accTId').value;
      if (!id) return toast('Enter the number of the document.', true);
      try { renderTrace(await api(`/api/admin/accounting/trace?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`)); }
      catch (err) { $('#accTOut').innerHTML = '<p class="msg err">' + esc(err.message) + '</p>'; }
    };
    const renderBankSummary = s => {
      const n = v => money(v);
      $('#accBankOut').innerHTML = `<p class="muted">Statement lines: ${s.statement_lines} · matched: ${s.matched} · unmatched statement total ${n(s.unmatched_statement_total)} · outstanding ledger total ${n(s.outstanding_ledger_total)}</p>` +
        (s.unmatched_statement.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Date</th><th>Description</th><th class="num">Amount</th></tr></thead><tbody>${s.unmatched_statement.map(l => `<tr><td>${esc(l.line_date)}</td><td>${esc(l.description)}</td><td class="num">${n(l.amount)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Every statement line is matched.</p>') +
        (s.outstanding_ledger.length ? `<p class="muted">Outstanding on the ledger (no statement line yet):</p><ul>${s.outstanding_ledger.map(c => `<li>${esc(c.entry_date)} ${esc(c.memo)}: ${n(c.amount)}</li>`).join('')}</ul>` : '');
    };
    $('#accBankImport').onclick = async () => {
      const csv = $('#accBankCsv').value;
      if (!csv.trim()) return toast('Paste the statement first.', true);
      try {
        const r = await api('/api/admin/bank/import', { method: 'POST', json: { csv } });
        await api('/api/admin/bank/auto-match', { method: 'POST', json: {} });
        toast(`Imported ${r.added} line(s), ${r.skipped} already there`);
        renderBankSummary(await api('/api/admin/bank/summary'));
      } catch (err) { toast(err.message, true); }
    };
    const renderTasks = t => {
      $('#accTaskOut').innerHTML = `<div class="tablewrap"><table class="t"><thead><tr><th>Task</th><th class="num">Budget hours</th><th class="num">Actual hours</th><th class="num">Budget</th><th class="num">Actual</th><th class="num">Remaining</th><th></th></tr></thead><tbody>${
        t.tasks.map(x => `<tr><td>${esc(x.title)}</td><td class="num">${x.budget_hours == null ? '—' : esc(x.budget_hours)}</td><td class="num">${esc(x.actual_hours)}</td><td class="num">${x.budget_cost == null ? '—' : money(x.budget_cost)}</td><td class="num">${money(x.actual_cost)}</td><td class="num">${x.remaining_budget == null ? '—' : money(x.remaining_budget)}${x.over_budget ? ' <span class="pill st-Declined">Over</span>' : ''}</td><td><button class="btn small ghost" data-acctask="${x.task_id}" type="button">Set budget</button></td></tr>`).join('') || '<tr><td colspan="7" class="muted">No tasks on this project.</td></tr>'
      }</tbody></table></div><p class="muted">Not on a task: ${money(t.not_on_a_task)} of ${money(t.project_recorded_cost)} recorded. ${t.reconciles ? 'Adds back to the project cost.' : 'Does not add back: check the figures.'}</p>`;
      $$('#accTaskOut [data-acctask]').forEach(btn => btn.onclick = () => {
        const row = t.tasks.find(x => String(x.task_id) === btn.dataset.acctask);
        openForm({ title: 'Task budget: ' + (row ? row.title : ''), sub: 'Leave a field empty to clear it.',
          defs: [{ name: 'hours', label: 'Budget hours', type: 'number' }, { name: 'cost', label: 'Budget cost ($)', type: 'number' }],
          values: { hours: row && row.budget_hours != null ? row.budget_hours : '', cost: row && row.budget_cost != null ? row.budget_cost : '' },
          submit: b => api(`/api/admin/projects/${t.project_id}/tasks/${btn.dataset.acctask}/budget`, { method: 'POST', json: { hours: b.hours, cost: b.cost } }),
          after: () => { toast('Budget saved'); $('#accTaskGo').click(); } });
      });
    };
    $('#accTaskGo').onclick = async () => {
      const id = $('#accTaskProject').value;
      if (!id) return toast('Enter the project number.', true);
      try { renderTasks(await api('/api/admin/projects/' + encodeURIComponent(id) + '/task-costs')); }
      catch (err) { $('#accTaskOut').innerHTML = '<p class="msg err">' + esc(err.message) + '</p>'; }
    };
    api('/api/admin/bank/summary').then(renderBankSummary).catch(() => {});
    const parseAdjLines = text => String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
      const [account, debit, credit] = l.split(/[|,]/).map(x => (x || '').trim());
      return { account, debit: Number(debit) || 0, credit: Number(credit) || 0 };
    });
    $('#accAdjPost').onclick = async () => {
      const lines = parseAdjLines($('#accAdjLines').value);
      if (lines.length < 2) return toast('An adjustment needs at least two lines.', true);
      if (!confirm('Post this adjustment to the ledger? It cannot be edited afterwards, only reversed.')) return;
      try {
        await api('/api/admin/ledger/adjustments', { method: 'POST', json: { date: $('#accAdjDate').value, memo: $('#accAdjMemo').value, lines } });
        toast('Adjustment posted'); loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    $('#accPayGo').onclick = async () => {
      const gross = $('#accPayGross').value, net = $('#accPayNet').value, withholding = $('#accPayWh').value || 0;
      if (!$('#accPayDate').value || !gross || net === '') return toast('Enter the pay date, gross wages and net pay.', true);
      if (!confirm('Record this pay run? It cannot be edited afterwards, only reversed.')) return;
      try {
        await api('/api/admin/ledger/payroll-payment', { method: 'POST', json: { kind: 'run', date: $('#accPayDate').value, memo: $('#accPayMemo').value, gross, net, withholding } });
        toast('Pay run recorded'); loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    // Pay register import: read the file into the box, preview the totals on the server, and post only after the preview is clean.
    let regReady = null;
    const regBody = () => ({ text: $('#accRegText').value, provider: $('#accRegProvider').value, date: $('#accRegDate').value, memo: $('#accRegMemo').value,
      mapping: { gross: $('#accRegGross').value, net: $('#accRegNet').value, withholding: $('#accRegWh').value, employee: $('#accRegEmp').value } });
    $('#accRegFile').onchange = async () => {
      const f = $('#accRegFile').files[0]; if (!f) return;
      $('#accRegText').value = await f.text(); regReady = null; $('#accRegPost').disabled = true;
    };
    $('#accRegText').oninput = () => { regReady = null; $('#accRegPost').disabled = true; };
    $('#accRegPreview').onclick = async () => {
      const b = regBody();
      if (!b.text.trim()) return toast('Choose a file or paste the pay register first.', true);
      try {
        const r = await api('/api/admin/payroll/import/preview', { method: 'POST', json: b });
        const money2 = v => '$' + Number(v).toFixed(2);
        const errs = (r.errors || []).length ? `<p class="msg err">${(r.errors || []).map(e => esc(e)).join('<br>')}</p>` : '';
        $('#accRegOut').innerHTML = `<p>${r.rows} employee row(s): gross ${money2(r.gross)} · net ${money2(r.net)} · withholdings ${money2(r.withholding)}${r.balanced ? '' : ' <strong>(does not add up)</strong>'}</p>${errs}`;
        regReady = (r.errors || []).length === 0 && r.rows > 0 ? b : null;
        $('#accRegPost').disabled = !regReady;
      } catch (err) { $('#accRegOut').innerHTML = `<p class="msg err">${esc(err.message)}</p>`; regReady = null; $('#accRegPost').disabled = true; }
    };
    $('#accRegPost').onclick = async () => {
      if (!regReady) return toast('Preview the totals first.', true);
      if (!confirm('Post this pay run to the ledger? It cannot be edited afterwards, only reversed.')) return;
      try {
        const r = await api('/api/admin/payroll/import/commit', { method: 'POST', json: regReady });
        toast('Pay run posted (entry ' + r.entry + ')'); regReady = null; $('#accRegPost').disabled = true; loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    $('#accRemitGo').onclick = async () => {
      const amount = $('#accRemitAmt').value;
      if (!$('#accRemitDate').value || !amount) return toast('Enter the remittance date and amount.', true);
      if (!confirm('Record this remittance of payroll taxes? It cannot be edited afterwards, only reversed.')) return;
      try {
        await api('/api/admin/ledger/payroll-payment', { method: 'POST', json: { kind: 'taxes', date: $('#accRemitDate').value, memo: $('#accRemitMemo').value, amount } });
        toast('Remittance recorded'); loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    $('#accRevGo').onclick = async () => {
      const id = $('#accRevId').value, reason = $('#accRevReason').value;
      if (!id) return toast('Enter the entry number.', true);
      if (!reason.trim()) return toast('Give the reason for the reversal.', true);
      if (!confirm(`Reverse entry ${id}? A reversing entry is posted; the original stays on the books.`)) return;
      try { await api(`/api/admin/ledger/entries/${encodeURIComponent(id)}/reverse`, { method: 'POST', json: { reason } }); toast('Entry reversed'); loadAccounting(); }
      catch (err) { toast(err.message, true); }
    };
    $('#accEarnGo').onclick = async () => {
      const id = $('#accEarnId').value, amount = $('#accEarnAmt').value, date = $('#accEarnDate').value;
      if (!id || !amount || !date) return toast('Enter the invoice number, amount and date.', true);
      try {
        const d = await api(`/api/admin/invoices/${encodeURIComponent(id)}/deposit`);
        if (!confirm(`Earn ${money(amount)} from the deposit on invoice ${id}? ${money(d.remaining)} is held as a deposit now.`)) return;
        await api(`/api/admin/invoices/${encodeURIComponent(id)}/earn`, { method: 'POST', json: { amount, date, note: $('#accEarnNote').value } });
        toast('Deposit earned'); loadAccounting();
      } catch (err) { $('#accEarnOut').innerHTML = '<span class="msg err">' + esc(err.message) + '</span>'; }
    };
    $('#accSync').onclick = async () => {
      if (!confirm('Run the ledger sync now? It posts anything not yet on the ledger. Posted entries cannot be edited, only reversed.')) return;
      try { const r = await api('/api/admin/ledger/sync', { method: 'POST' }); toast(`Posted: ${r.invoices_posted} invoice(s), ${r.payments_posted} payment(s), ${r.bills_posted} bill(s), ${r.project_costs_posted} job cost(s), ${r.payroll_posted} payroll line(s)`); loadAccounting(); }
      catch (err) { toast(err.message, true); }
    };
    // What to check on a bill before approving: the usual category and job, then the flags (no AI; nothing is sent anywhere).
    const closeReview = rv => {
      if (!rv) return '';
      const sg = rv.suggestion ? '<div class="muted"><small>Usual: ' + esc(rv.suggestion.category || 'no category') + ', ' + esc(rv.suggestion.project_name || 'no job') + ' (from ' + rv.suggestion.basis + ' bills)</small></div>' : '';
      const fl = (rv.flags || []).map(f => '<div><small>' + esc(f.text) + '</small></div>').join('');
      return (sg + fl) || '<span class="muted">Nothing to check</span>';
    };
    const closeLoad = async () => {
      const from = $('#closeFrom').value || '', to = $('#closeTo').value || '';
      const qs = '?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to);
      let c, t; try { [c, t] = await Promise.all([api('/api/admin/expenses/close' + qs), api('/api/admin/time/close' + qs)]); } catch (err) { $('#closeHost').innerHTML = '<p class="msg err">' + esc(err.message) + '</p>'; return; }
      $('#closeHost').innerHTML = c.count ? `<div class="tablewrap"><table class="t"><thead><tr><th></th><th>Date</th><th>Vendor</th><th class="num">Amount</th><th>Check</th></tr></thead><tbody>${c.bills.map(b => `<tr><td><input type="checkbox" data-closeid="${b.id}" checked></td><td>${esc(b.bill_date)}</td><td>${esc(b.vendor)}</td><td class="num">${money(b.amount)}</td><td>${closeReview(b.review)}</td></tr>`).join('')}</tbody></table></div><p><button class="btn small" id="closeGo" type="button">Approve and post selected bills</button> <span class="muted">${c.count} waiting, ${money(c.total)} in total</span></p>` : '<p class="muted">No bills are waiting for approval in this range.</p>';
      $('#closeTimeHost').innerHTML = t.count ? `<div class="tablewrap"><table class="t"><thead><tr><th></th><th>Date</th><th>Employee</th><th class="num">Hours</th></tr></thead><tbody>${t.entries.map(x => `<tr><td><input type="checkbox" data-closetime="${x.id}" checked></td><td>${esc(String(x.clock_in).slice(0, 10))}</td><td>${esc(x.employee_name)}</td><td class="num">${(x.minutes / 60).toFixed(2)}</td></tr>`).join('')}</tbody></table></div><p><button class="btn small" id="closeTimeGo" type="button">Approve and post selected time</button> <span class="muted">${t.count} entries, ${(t.minutes / 60).toFixed(2)} hours</span></p>` : '<p class="muted">No finished time is waiting for approval in this range.</p>';
      const batch = async (sel, data, path, btn) => {
        const ids = [...$('#closeHost').parentNode.querySelectorAll(sel)].filter(i => i.checked).map(i => Number(i.dataset[data]));
        if (!ids.length) { toast('Check at least one entry to approve.'); return; }
        btn.disabled = true;
        try {
          const out = await api(path, { method: 'POST', json: { ids } });
          toast(out.approved.length + ' approved' + (out.failed.length ? '; ' + out.failed.length + ' not approved: ' + out.failed.map(f => f.error).join(' ') : ''));
        } catch (err) { toast(err.message); }
        loadAccounting();
      };
      const go = $('#closeGo'); if (go) go.onclick = () => batch('[data-closeid]', 'closeid', '/api/admin/expenses/close/approve', go);
      const tgo = $('#closeTimeGo'); if (tgo) tgo.onclick = () => batch('[data-closetime]', 'closetime', '/api/admin/time/close/approve', tgo);
    };
    $('#closeLoad').onclick = closeLoad;
    { const t = new Date(), w = new Date(); w.setDate(w.getDate() - 6); const iso = x => x.toISOString().slice(0, 10); $('#closeFrom').value = iso(w); $('#closeTo').value = iso(t); }
    closeLoad();
    $('#accNewBill').onclick = () => openForm({ title: 'New bill', sub: 'Goes on the books once approved. Mark it paid when it is paid.',
      defs: [{ name: 'vendor', label: 'Vendor' }, { name: 'description', label: 'Description', wide: true }, { name: 'category', label: 'Category (for example materials, equipment, insurance)' },
        { name: 'amount', label: 'Amount ($)', type: 'number' }, { name: 'bill_date', label: 'Bill date', type: 'date' }, { name: 'receipt_ref', label: 'Receipt reference (file name or number)' }, { name: 'project_id', label: 'Project (optional)', type: 'project' }],
      submit: async b => {
        try { return await api('/api/admin/expenses', { method: 'POST', json: b }); }
        catch (err) {
          if (/Possible duplicate/.test(err.message) && confirm(err.message + '\n\nSave it anyway?')) return api('/api/admin/expenses', { method: 'POST', json: { ...b, confirm_duplicate: true } });
          throw err;
        }
      }, after: () => { toast('Bill saved'); loadAccounting(); } });
    body.querySelectorAll('[data-acctax]').forEach(btn => btn.onclick = async () => {
      const inv = (tie.unposted || []).find(i => String(i.id) === btn.dataset.acctax);
      if (!inv) return;
      let sug = null; try { sug = await api('/api/admin/invoices/' + inv.id + '/tax-suggestion'); } catch { /* no suggestion */ }
      const taxLabel = sug ? `Sales tax ($). Iowa state rate ${sug.rate_pct}% suggests ${money(sug.suggested)}` : 'Sales tax ($)';
      openForm({ title: 'Sales tax on ' + (inv.invoice_number || 'invoice'), sub: 'Tax on this invoice posts to sales tax payable. Revenue stays the invoice amount. Leave the exemption reason empty unless the work is exempt.',
        defs: [{ name: 'tax_amount', label: taxLabel, type: 'number' }, { name: 'tax_exempt_reason', label: 'Exemption reason (for example: cleaning tied to new construction)', wide: true }, { name: 'billing_kind', label: 'Billing', type: 'select', options: [['arrears', 'Work done (revenue on issue)'], ['advance', 'Paid ahead (deposit until earned)']] }], values: { tax_amount: inv.tax_amount || (sug ? sug.suggested : 0), billing_kind: inv.billing_kind || 'arrears', tax_exempt_reason: sug && sug.exempt_reason ? sug.exempt_reason : '' },
        submit: b => api('/api/admin/invoices/' + inv.id + '/tax', { method: 'POST', json: { tax_amount: b.tax_amount, billing_kind: b.billing_kind, tax_exempt_reason: b.tax_exempt_reason } }), after: () => { toast('Sales tax saved'); loadAccounting(); } });
    });
    body.querySelectorAll('[data-accattach]').forEach(btn => btn.onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.zip';
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]; if (!f) return;
        const fd = new FormData(); fd.append('receipt', f);
        try { await api('/api/admin/expenses/' + btn.dataset.accattach + '/receipt', { method: 'POST', body: fd }); toast('Receipt attached'); loadAccounting(); }
        catch (err) { toast(err.message, true); }
      };
      inp.click();
    });
    // Review panel: the receipt on the left, the bill's facts and its actions on the right. Actions reuse the buttons above.
    let reviewUrl = null, reviewId = null, rvTab = 'receipt', rvReceiptHtml = '';
    const showReview = id => {
      const bill = allBills.find(x => String(x.id) === String(id)); if (!bill) return;
      const panel = $('#accReview'); if (!panel) return;
      if (reviewId !== bill.id) { scanPages = []; scanBox.hidden = true; pagesHost.innerHTML = ''; } // scanned pages belong to one bill
      reviewId = bill.id;
      rvTab = 'receipt'; rvReceiptHtml = '';
      $('#accReview').querySelectorAll('[data-rvtab]').forEach(x => x.classList.toggle('on', x.dataset.rvtab === 'receipt'));
      const st = billState(bill);
      const stateLabel = { waiting: 'Waiting approval', approved: 'Approved, not paid', paid: 'Paid', void: 'Void' }[st];
      $('#accRvTitle').textContent = 'Bill ' + bill.id + ': ' + (bill.vendor || 'no vendor');
      const jobs = (bill.splits || []).length ? bill.splits.map(l => esc(l.project_name || (l.project_id ? 'Job ' + l.project_id : 'Overhead')) + ' ' + money(l.amount)).join(' · ') : (bill.project_id ? 'Job ' + esc(bill.project_id) : 'Company overhead');
      const facts = [['Date', esc(bill.bill_date)], ['Amount', money(bill.amount)], ['Status', esc(stateLabel)], ['Approved by', bill.approved_by ? esc(bill.approved_by) : 'Not yet'], ['Description', esc(bill.description || '')], ['Job / split', jobs], ['Receipt reference', esc(bill.receipt_ref || '')]];
      $('#accRvFacts').innerHTML = facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v || '<span class="muted">none</span>'}</dd>`).join('');
      const r = (() => { if (!bill.ai_read) return null; try { return JSON.parse(bill.ai_read); } catch { return null; } })();
      $('#accRvAi').innerHTML = r ? `<p class="muted"><small>AI reading (suggestion only): ${esc(r.vendor || 'vendor unclear')} ${esc(r.date || '')} total ${r.total == null ? 'unclear' : esc(money(r.total))}${r.total_matches_bill === false ? ' · does NOT match the bill amount, check it' : ''}</small></p>` : '';
      // Each action button shows only when it applies, and carries this bill's id for the shared handler.
      const set = (sel, attr, on) => { const el = $(sel); if (!el) return; el.hidden = !on; if (on) el.dataset[attr] = String(bill.id); };
      set('#accRvRead', 'accread', !!bill.receipt_file);
      set('#accRvSuggest', 'acccat', !!bill.receipt_file && st !== 'paid');
      set('#accRvApprove', 'accappr', st === 'waiting');
      const cs = r && r.category_suggestion;
      const catBox = $('#accRvCat');
      catBox.innerHTML = cs ? `<p class="muted"><small>Suggested category: <b>${esc(cs.category)}</b> (${Math.round((Number(cs.confidence) || 0) * 100)}% confident). ${esc(cs.reason || '')} Suggestion only.</small></p>${st !== 'paid' && cs.category !== bill.category ? '<button type="button" class="btn small ghost" id="accRvUseCat">Use this category</button>' : ''}` : '';
      const useCat = $('#accRvUseCat'); if (useCat) useCat.onclick = () => applyCategory(bill, cs.category);
      $('#accRvUpload').hidden = st === 'paid';
      body.dataset.reviewId = String(bill.id);
      set('#accRvEdit', 'accedit', st === 'waiting' || st === 'approved');
      set('#accRvSplit', 'accsplit', st === 'waiting' || st === 'approved');
      set('#accRvPay', 'accpay', st === 'approved');
      set('#accRvReject', 'accvoid', st === 'waiting' || st === 'approved');
      panel.hidden = false;
      // The receipt preview is kept even while another view (AI extracted, Allocation) is showing.
      const realDoc = $('#accRvDoc');
      const doc = { set innerHTML(h) { rvReceiptHtml = h; if (rvTab === 'receipt') realDoc.innerHTML = h; } };
      if (!bill.receipt_file) { doc.innerHTML = '<p class="muted">No receipt attached yet. Attach one from the table, then the receipt shows here.</p>'; }
      else {
        doc.innerHTML = '<p class="muted">Loading the receipt…</p>';
        const isPdf = /\.pdf$/i.test(bill.receipt_file);
        fetch('/api/admin/expenses/' + bill.id + '/receipt', { credentials: 'same-origin' }).then(async res => {
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'The receipt could not be opened.');
          const url = URL.createObjectURL(await res.blob());
          if (reviewId !== bill.id) { URL.revokeObjectURL(url); return; }
          if (reviewUrl) URL.revokeObjectURL(reviewUrl); reviewUrl = url;
          doc.innerHTML = isPdf ? `<iframe title="Receipt for bill ${esc(bill.id)}" src="${url}"></iframe>` : `<img alt="Receipt for bill ${esc(bill.id)}" src="${url}">`;
        }).catch(err => { if (reviewId === bill.id) doc.innerHTML = `<p class="msg err">${esc(err.message)}</p>`; });
      }
      if (panel.scrollIntoView) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    // The three views of the open bill: receipt preview, AI extracted details, and the job allocation.
    const renderRvPane = () => {
      const pane = $('#accRvDoc'); if (!pane) return;
      if (rvTab === 'receipt') { pane.innerHTML = rvReceiptHtml; return; }
      const bill = allBills.find(x => String(x.id) === String(reviewId)); if (!bill) { pane.innerHTML = ''; return; }
      if (rvTab === 'ai') {
        let r = null; try { r = JSON.parse(bill.ai_read || 'null'); } catch { r = null; }
        if (!r) { pane.innerHTML = '<p class="muted">No AI reading yet. Click Read receipt, and this view shows what the AI found.</p>'; return; }
        const cs = r.category_suggestion;
        const items = Array.isArray(r.line_items) && r.line_items.length ? `<table class="t"><thead><tr><th>Item</th><th class="num">Amount</th></tr></thead><tbody>${r.line_items.map(l => `<tr><td>${esc(l.description || '')}</td><td class="num">${l.amount == null ? '' : esc(money(l.amount))}</td></tr>`).join('')}</tbody></table>` : '';
        pane.innerHTML = `<dl class="acc-rv-facts"><dt>Vendor</dt><dd>${esc(r.vendor || 'not read')}</dd><dt>Date</dt><dd>${esc(r.date || 'not read')}</dd><dt>Total</dt><dd>${r.total == null ? 'not read' : esc(money(r.total))}</dd><dt>Tax</dt><dd>${r.tax == null ? 'not read' : esc(money(r.tax))}</dd><dt>Matches the bill</dt><dd>${r.total_matches_bill === false ? 'No, check the amount' : r.total_matches_bill === true ? 'Yes' : 'not checked'}</dd><dt>Category suggestion</dt><dd>${cs ? esc(cs.category) + ' (' + Math.round((Number(cs.confidence) || 0) * 100) + '% confident)' : 'none yet'}</dd></dl><p class="muted"><small>Suggestions only. Nothing changes until someone applies it.</small></p>${items}`;
        return;
      }
      const rows = bill.splits || [];
      pane.innerHTML = rows.length
        ? `<table class="t"><thead><tr><th>Job or overhead</th><th>Category</th><th class="num">Amount</th></tr></thead><tbody>${rows.map(l => `<tr><td>${esc(l.project_name || (l.project_id ? 'Job ' + l.project_id : 'Company overhead'))}</td><td>${esc(l.category || '')}</td><td class="num">${esc(money(l.amount))}</td></tr>`).join('')}</tbody></table>`
        : `<p class="muted">Not split. The whole bill goes to ${bill.project_id ? 'Job ' + esc(bill.project_id) : 'company overhead'}.</p>`;
    };
    $('#accReview').querySelectorAll('[data-rvtab]').forEach(b => b.onclick = () => {
      rvTab = b.dataset.rvtab;
      $('#accReview').querySelectorAll('[data-rvtab]').forEach(x => x.classList.toggle('on', x === b));
      renderRvPane();
    });
    body.querySelectorAll('[data-accreview]').forEach(btn => btn.onclick = () => showReview(btn.dataset.accreview));
    $('#accRvClose') && ($('#accRvClose').onclick = () => { $('#accReview').hidden = true; reviewId = null; body.dataset.reviewId = ''; scanPages = []; scanBox.hidden = true; pagesHost.innerHTML = ''; });
    // Receipt upload from the phone camera or a file. Attaches to the bill the panel is showing.
    const rvFile = $('#accRvFile');
    if (rvFile) rvFile.onchange = async () => {
      const f = rvFile.files && rvFile.files[0]; if (!f || !reviewId) return;
      const fd = new FormData(); fd.append('receipt', f);
      try { await api('/api/admin/expenses/' + reviewId + '/receipt', { method: 'POST', body: fd }); toast('Receipt attached'); body.dataset.reviewId = String(reviewId); loadAccounting(); }
      catch (err) { toast(err.message, true); }
    };
    // Scan: several photos become pages. Each page is cropped and turned, and the pages are saved as one PDF receipt.
    let scanPages = [];
    const scanBox = $('#accScan'), pagesHost = $('#accScanPages');
    const loadImage = file => new Promise((res, rej) => {
      const url = URL.createObjectURL(file); const img = new Image();
      img.onload = () => res(img); img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('That file is not a photo this page can read.')); };
      img.src = url;
    });
    const scanRender = (pg, maxSide) => {
      const sw = pg.img.naturalWidth, sh = pg.img.naturalHeight;
      const cx = Math.round(sw * pg.crop.l / 100), cy = Math.round(sh * pg.crop.t / 100);
      const cw = Math.max(1, sw - cx - Math.round(sw * pg.crop.r / 100)), ch = Math.max(1, sh - cy - Math.round(sh * pg.crop.b / 100));
      const turned = pg.rot % 180 !== 0;
      const outW = turned ? ch : cw, outH = turned ? cw : ch;
      const s = Math.min(1, maxSide / Math.max(outW, outH));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(outW * s)); c.height = Math.max(1, Math.round(outH * s));
      const g = c.getContext('2d');
      g.setTransform(c.width / outW, 0, 0, c.height / outH, 0, 0);
      g.translate(outW / 2, outH / 2); g.rotate(pg.rot * Math.PI / 180);
      g.drawImage(pg.img, cx, cy, cw, ch, -cw / 2, -ch / 2, cw, ch);
      return c;
    };
    const redrawPage = (block, pg) => {
      const c = scanRender(pg, 600); c.className = 'acc-scan-canvas';
      const old = block.querySelector('canvas'); if (old) block.replaceChild(c, old); else block.prepend(c);
    };
    const rebuildPages = () => {
      pagesHost.innerHTML = '';
      scanPages.forEach((pg, idx) => {
        const block = document.createElement('div'); block.className = 'acc-scan-page';
        const side = (label, k) => `<label>${label} <input type="range" min="0" max="30" value="${pg.crop[k]}" data-k="${k}"></label>`;
        block.innerHTML = `<div class="filt"><b>Page ${idx + 1}</b> <button type="button" class="btn small ghost" data-rot>Turn</button> <button type="button" class="btn small ghost" data-del>Remove</button></div><div class="acc-scan-crop">${side('Top cut (%)', 't')}${side('Bottom cut (%)', 'b')}${side('Left cut (%)', 'l')}${side('Right cut (%)', 'r')}</div>`;
        redrawPage(block, pg);
        block.querySelectorAll('input[type=range]').forEach(r => r.oninput = () => { pg.crop[r.dataset.k] = Number(r.value); redrawPage(block, pg); });
        block.querySelector('[data-rot]').onclick = () => { pg.rot = (pg.rot + 90) % 360; redrawPage(block, pg); };
        block.querySelector('[data-del]').onclick = () => { scanPages.splice(idx, 1); rebuildPages(); };
        pagesHost.appendChild(block);
      });
    };
    if ($('#accRvScan')) $('#accRvScan').onclick = () => { scanBox.hidden = !scanBox.hidden; };
    const scanFile = $('#accScanFile');
    if (scanFile) scanFile.onchange = async () => {
      const files = Array.from(scanFile.files || []);
      for (const f of files) {
        try { scanPages.push({ img: await loadImage(f), rot: 0, crop: { t: 0, b: 0, l: 0, r: 0 } }); }
        catch (err) { toast(err.message, true); }
      }
      scanFile.value = ''; rebuildPages();
    };
    // Top Scan button: scans the receipt of the bill open in the review panel. It needs a bill; it saves nothing by itself.
    if ($('#accScanGo')) $('#accScanGo').onclick = () => {
      if (!reviewId) { toast('Open a bill with Review first, then scan its receipt.', true); return; }
      $('#accReview').hidden = false; scanBox.hidden = false;
      if (scanBox.scrollIntoView) scanBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    if ($('#accScanCancel')) $('#accScanCancel').onclick =() => { scanPages = []; scanBox.hidden = true; pagesHost.innerHTML = ''; };
    if ($('#accScanSave')) $('#accScanSave').onclick = async () => {
      if (!reviewId) { toast('Open a bill first.', true); return; }
      // Take the bill and the pages as they are now, so opening another bill during the save cannot mix them.
      const billId = reviewId, snapshot = scanPages.slice();
      if (!snapshot.length) { toast('Add at least one page first.', true); return; }
      try {
        const pages = [];
        for (const pg of snapshot) {
          const c = scanRender(pg, 2000);
          const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
          pages.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), width: c.width, height: c.height });
        }
        const pdf = window.BCScanPdf.buildPdf(pages);
        const fd = new FormData(); fd.append('receipt', new File([pdf], 'receipt-scan.pdf', { type: 'application/pdf' }));
        await api('/api/admin/expenses/' + billId + '/receipt', { method: 'POST', body: fd });
        toast('Scan saved as the receipt'); scanPages = []; body.dataset.reviewId = String(billId); loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    // Category suggestion: the AI suggests, a person applies it.
    const applyCategory = async (bill, cat) => {
      if (!confirm('Change this bill\'s category to ' + cat + '? Changing the category of an approved bill asks for approval again.')) return;
      try {
        await api('/api/admin/expenses/' + bill.id, { method: 'PATCH', json: { vendor: bill.vendor, description: bill.description || '', category: cat, amount: bill.amount, bill_date: bill.bill_date, receipt_ref: bill.receipt_ref || '', project_id: bill.project_id || '' } });
        toast((bill.splits || []).length ? 'Category changed on the bill. Its split lines keep their own categories.' : 'Category changed'); body.dataset.reviewId = String(bill.id); loadAccounting();
      } catch (err) { toast(err.message, true); }
    };
    body.querySelectorAll('[data-acccat]').forEach(btn => btn.onclick = async () => {
      btn.disabled = true;
      try { const out = await api('/api/admin/ai/expenses/' + btn.dataset.acccat + '/suggest-category', { method: 'POST', json: {} }); toast('Suggested: ' + out.suggestion.category + ' (suggestion only)'); body.dataset.reviewId = btn.dataset.acccat; loadAccounting(); }
      catch (err) { toast(err.message, true); btn.disabled = false; }
    });
    // Upload a receipt for a new bill: enter the bill, save it, then add its receipt in the panel.
    // Upload a receipt: the AI reads it and fills in the bill (vendor, date, amount, category). Nothing is typed by hand.
    // The bill is created Open; approval still happens in the weekly close.
    if ($('#accUpload')) $('#accUpload').onclick = () => {
      const pick = document.createElement('input');
      pick.type = 'file'; pick.accept = 'image/*,application/pdf'; pick.capture = 'environment';
      pick.onchange = async () => {
        const f = pick.files && pick.files[0]; if (!f) return;
        const fd = new FormData(); fd.append('receipt', f);
        toast('Reading the receipt…');
        try {
          const out = await api('/api/admin/ai/expenses/intake', { method: 'POST', body: fd });
          const x = out.filled;
          toast('Bill created from the receipt: ' + x.vendor + ', $' + Number(x.amount).toFixed(2) + ', ' + x.category + '. Check it, then approve it in the weekly close.');
          body.dataset.reviewId = String(out.id); loadAccounting();
        } catch (err) { toast(err.message, true); }
      };
      pick.click();
    };
    // Monthly bills: templates that make one Open bill a month on their day. Approval stays in the weekly close.
    const monthlyHost = $('#monthlyHost');
    const drawMonthly = async () => {
      if (!monthlyHost) return;
      try {
        const { bills: tpl } = await api('/api/admin/recurring-bills');
        const rows = tpl.filter(t => t.active).map(t => `<tr><td>${esc(t.vendor)}</td><td>${esc(t.description || '')}</td><td>${esc(t.category || '')}</td><td class="num">${money(t.amount)}</td><td>Day ${esc(t.day_of_month)}</td><td>${esc(t.last_month || 'starts on its day')}</td><td><button class="btn small ghost" data-stopmonthly="${esc(t.id)}" type="button">Stop</button></td></tr>`).join('') || '<tr><td colspan="7" class="muted">No monthly bills.</td></tr>';
        monthlyHost.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px"><h3 class="secth" style="margin:0;font-size:1rem">Monthly bills</h3><button class="btn small" id="monthlyNew" type="button">New monthly bill</button></div>
          <p class="muted" style="margin:4px 0">Each month one Open bill is made on its day. Approve it in the weekly close, like any bill.</p>
          <div class="tablewrap"><table class="t"><thead><tr><th>Vendor</th><th>Description</th><th>Category</th><th class="num">Amount</th><th>Day</th><th>Covered through</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
      } catch (err) { monthlyHost.innerHTML = `<p class="msg err">${esc(err.message)}</p>`; return; }
      monthlyHost.querySelectorAll('[data-stopmonthly]').forEach(btn => btn.onclick = async () => {
        if (!confirm('Stop this monthly bill? Bills already made stay.')) return;
        try { await api('/api/admin/recurring-bills/' + btn.dataset.stopmonthly + '/stop', { method: 'POST', json: {} }); toast('Monthly bill stopped'); loadAccounting(); }
        catch (err) { toast(err.message, true); }
      });
      const nb = $('#monthlyNew');
      if (nb) nb.onclick = () => openForm({ title: 'New monthly bill', sub: 'One Open bill is made each month on this day. Enter the amount that stays the same. Approve each bill in the weekly close.',
        defs: [{ name: 'vendor', label: 'Vendor', required: true }, { name: 'description', label: 'Description', wide: true }, { name: 'category', label: 'Category (for example Insurance, Rent, Utilities, Software)' },
          { name: 'amount', label: 'Amount ($)', type: 'number', required: true }, { name: 'day_of_month', label: 'Day of the month (1 to 28)', type: 'number', required: true }],
        values: { day_of_month: 28 },
        submit: b => api('/api/admin/recurring-bills', { method: 'POST', json: b }), after: () => { toast('Monthly bill added'); loadAccounting(); } });
    };
    drawMonthly();
    // Reopen the review panel after a reload, so a change does not lose the bill being looked at.
    if (body.dataset.reviewId) { try { showReview(body.dataset.reviewId); } catch { /* the bill may be gone */ } }
    body.querySelectorAll('[data-accview]').forEach(btn => btn.onclick = async () => {
      try {
        const r = await fetch('/api/admin/expenses/' + btn.dataset.accview + '/receipt', { credentials: 'same-origin' });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'The receipt could not be opened.');
        const url = URL.createObjectURL(await r.blob());
        window.open(url, '_blank', 'noopener');
      } catch (err) { toast(err.message, true); }
    });
    body.querySelectorAll('[data-accread]').forEach(btn => btn.onclick = async () => {
      btn.disabled = true;
      try { const r = await api('/api/admin/ai/expenses/' + btn.dataset.accread + '/read-receipt', { method: 'POST', json: {} }); toast(r.reading && r.reading.total_matches_bill === false ? 'Reading saved. The total does not match the bill; check it.' : 'Receipt read. Suggestion saved under the bill.'); loadAccounting(); }
      catch (err) { toast(err.message, true); btn.disabled = false; }
    });
    body.querySelectorAll('[data-accappr]').forEach(btn => btn.onclick = async () => {
      try { await api('/api/admin/expenses/' + btn.dataset.accappr + '/approve', { method: 'POST', json: {} }); toast('Bill approved'); loadAccounting(); }
      catch (err) { toast(err.message, true); }
    });
    body.querySelectorAll('[data-accpay]').forEach(btn => btn.onclick = async () => {
      if (!confirm('Mark this bill paid today? The payment posts to the ledger.')) return;
      try { await api('/api/admin/expenses/' + btn.dataset.accpay + '/pay', { method: 'POST', json: {} }); toast('Bill marked paid'); loadAccounting(); }
      catch (err) { toast(err.message, true); }
    });
    body.querySelectorAll('[data-accedit]').forEach(btn => btn.onclick = () => {
      const bill = (bills.bills || []).find(x => String(x.id) === btn.dataset.accedit);
      if (!bill) return;
      openForm({ title: 'Edit bill ' + bill.id, sub: 'Changing the amount, vendor, date, category or job asks for approval again. The old entry is reversed and the new one posts.',
        defs: [{ name: 'vendor', label: 'Vendor' }, { name: 'description', label: 'Description', wide: true }, { name: 'category', label: 'Category (for example materials, equipment, insurance)' },
          { name: 'amount', label: 'Amount ($)', type: 'number' }, { name: 'bill_date', label: 'Bill date', type: 'date' }, { name: 'receipt_ref', label: 'Receipt reference (file name or number)' }, { name: 'project_id', label: 'Project (optional)', type: 'project' }],
        values: { vendor: bill.vendor, description: bill.description || '', category: bill.category || '', amount: bill.amount, bill_date: bill.bill_date, receipt_ref: bill.receipt_ref || '', project_id: bill.project_id || '' },
        submit: b => api('/api/admin/expenses/' + bill.id, { method: 'PATCH', json: b }), after: () => { toast('Bill updated'); loadAccounting(); } });
    });
    body.querySelectorAll('[data-accsplit]').forEach(btn => btn.onclick = () => {
      const bill = (bills.bills || []).find(x => String(x.id) === btn.dataset.accsplit);
      if (!bill) return;
      const current = (bill.splits || []).map(l => (l.project_id ? (l.project_name || 'Job ' + l.project_id) : 'Overhead') + ' | ' + Number(l.amount).toFixed(2) + (l.category ? ' | ' + l.category : '')).join('\n');
      openForm({ title: 'Split bill ' + bill.id, sub: 'One line per job or overhead: Job name or Overhead | amount | category (optional). The lines must add up to the bill amount. Changing the split asks for approval again.',
        defs: [{ name: 'lines', label: 'Lines', type: 'textarea', wide: true }],
        values: { lines: current },
        submit: f => {
          const splits = String(f.lines || '').split('\n').map(x => x.trim()).filter(Boolean).map(x => {
            const [name, amt, cat] = x.split('|').map(y => (y || '').trim());
            return /^overhead$/i.test(name) ? { overhead: true, amount: Number(amt), category: cat || '' } : { project_name: name, amount: Number(amt), category: cat || '' };
          });
          return api('/api/admin/expenses/' + bill.id + '/splits', { method: 'PUT', json: { splits } });
        },
        after: () => { toast('Split saved. Approve the bill again to post it.'); loadAccounting(); } });
    });
    body.querySelectorAll('[data-accvoid]').forEach(btn => btn.onclick = () => {
      const bill = (bills.bills || []).find(x => String(x.id) === btn.dataset.accvoid);
      if (!bill) return;
      openForm({ title: 'Void bill ' + bill.id, sub: `${bill.vendor}, ${money(bill.amount)}. The bill is kept on record as void. ${bill.status === 'Paid' ? 'Its payment is reversed too, so cash goes back to the bill as unpaid. ' : ''}Give the reason; it is kept with the bill.`,
        defs: [{ name: 'reason', label: 'Reason for voiding', wide: true, required: true }],
        submit: b => api('/api/admin/expenses/' + bill.id + '/void', { method: 'POST', json: { reason: b.reason } }), after: () => { toast('Bill voided'); loadAccounting(); } });
    });
    $('#accClose').onclick = () => openForm({ title: 'Close the books', sub: 'After this, nothing can be posted on or before the date. Close only after the period is final.',
      defs: [{ name: 'through', label: 'Close through (date)', type: 'date' }],
      submit: b => api('/api/admin/ledger/periods/close', { method: 'POST', json: { through: b.through } }), after: () => { toast('Books closed'); loadAccounting(); } });
    $('#accRecon').onclick = () => openForm({ title: 'Bank reconciliation', sub: 'Enter the bank statement balance for the date.',
      defs: [{ name: 'as_of', label: 'As of (date)', type: 'date' }, { name: 'statement_balance', label: 'Bank statement balance ($)', type: 'number' }, { name: 'note', label: 'Note', wide: true }],
      submit: b => api('/api/admin/ledger/reconciliations', { method: 'POST', json: b }),
      after: r => { toast(r.matched ? 'Matched to the ledger' : 'Difference ' + money(r.difference) + ': ' + r.next_step); loadAccounting(); } });
  }

  // ---------- Contracts / projects / invoices ----------
  const REG = {
    contracts: {
      label: 'contract', status: STATUS.contracts, extra: ['notes'],
      fields: [
        ['title', 'Contract title *', 'text', { wide: true, required: true }],
        ['customer_name', 'Customer contact'], ['company', 'Company'],
        ['start_date', 'Start date', 'date'], ['end_date', 'End / renewal date', 'date'],
        ['value', 'Contract value ($)', 'number'], ['estimate_id', 'From proposal #', 'number'],
        ['status', 'Status', 'select', { list: STATUS.contracts }], ['signature_status', 'Signature', 'select', { list: STATUS.signature }],
        ['scope', 'Scope / agreement summary', 'textarea', { wide: true }], ['notes', 'Notes (PO numbers, insurance, contacts)', 'textarea', { wide: true }]
      ],
      search: r => [r.title, r.customer_name, r.company, r.scope, r.notes],
      row: r => `<td><b>${esc(r.title || 'Contract #' + r.id)}</b>${r.estimate_id ? `<small>From proposal #${esc(r.estimate_id)}</small>` : ''}</td><td>${custBtn(r, r.company || r.customer_name || '—')}${r.company && r.customer_name ? `<small>${esc(r.customer_name)}</small>` : ''}</td><td>${r.start_date || r.end_date ? `${fmtDate(r.start_date)}<small>to ${fmtDate(r.end_date)}</small>` : '<small>No dates set</small>'}</td><td class="num">${money(r.value)}</td><td>${badge(r.signature_status)}</td><td>${badge(r.status)}${r.archived_at ? ' <span class="badge">Archived</span>' : ''}</td>`,
      cols: 6
    },
    projects: {
      label: 'project', status: STATUS.projects, extra: [],
      fields: [
        ['name', 'Project name *', 'text', { wide: true, required: true }],
        ['customer_name', 'Customer contact'], ['company', 'Company'],
        ['site_address', 'Site address', 'text', { wide: true }],
        ['manager', 'Project manager'], ['contract_id', 'Contract #', 'number'],
        ['start_date', 'Start date', 'date'], ['due_date', 'Target completion', 'date'],
        ['status', 'Status', 'select', { list: STATUS.projects }], ['progress', 'Progress (%)', 'number', { min: 0, max: 100 }],
        ['notes', 'Notes / site requirements', 'textarea', { wide: true }]
      ],
      search: r => [r.name, r.customer_name, r.company, r.site_address, r.manager, r.notes],
      row: r => {
        const late = r.due_date && r.due_date < todayISO() && !['Completed', 'On Hold'].includes(r.status);
        return `<td><b>${esc(r.name || 'Project #' + r.id)}</b><small>${esc(r.site_address || '')}</small></td><td>${custBtn(r, r.company || r.customer_name || '—')}</td><td>${esc(r.manager || '—')}</td><td>${fmtDate(r.start_date)}<small>Due ${fmtDate(r.due_date)}${late ? ' · <span class="badge red">Past due</span>' : ''}</small></td><td>${Number(r.progress || 0)}%<div class="cl-bar"><i style="width:${Math.min(100, Number(r.progress || 0))}%"></i></div></td><td>${badge(r.status)}</td>`;
      },
      cols: 6
    },
    invoices: {
      label: 'invoice', status: STATUS.invoices, extra: ['notes', 'issue_date'],
      fields: [
        ['invoice_number', 'Invoice number *', 'text', { required: true }], ['project_id', 'Project #', 'number'],
        ['customer_name', 'Customer contact'], ['company', 'Company'],
        ['email', 'Billing email', 'email', { wide: true, hint: 'Needed for automatic payment reminders.' }],
        ['recipients', 'Other billing emails (one per line: accounting, point of contact)', 'textarea', { wide: true, hint: 'Each address gets the invoice email along with the billing email. Up to 10.' }],
        ['issue_date', 'Invoice date', 'date'], ['due_date', 'Due date', 'date'],
        ['amount', 'Amount ($) *', 'number', { required: true }], ['paid_amount', 'Paid to date ($)', 'number'],
        ['status', 'Status', 'select', { list: STATUS.invoices }],
        ['line_items', 'Services billed (one per line: service | amount)', 'textarea', { wide: true, hint: 'Example: Windows, interior and exterior | 1800 (new line) Hallways | 650 (new line) Flooring | 1200. The invoice total is the sum of these lines.' }],
        ['notes', 'Description / notes (shown on the printed invoice)', 'textarea', { wide: true }]
      ],
      search: r => [r.invoice_number, r.customer_name, r.company, r.notes],
      row: r => {
        const tax = Number(r.tax_amount || 0); const bal = r.balance !== undefined ? Math.max(0, Number(r.balance)) : Math.max(0, Number(r.amount || 0) + tax - Number(r.paid_amount || 0));
        return `<td><b>${esc(r.invoice_number)}</b>${r.project_id ? `<small>Project #${esc(r.project_id)}</small>` : ''}</td><td>${custBtn(r, r.company || r.customer_name || '—')}</td><td>${fmtDate(r.due_date)}</td><td class="num">${money(Number(r.amount || 0) + tax)}${tax ? `<br><small class="muted">incl. ${money(tax)} sales tax</small>` : ''}</td><td class="num">${bal ? `<b>${money(bal)}</b>` : money(0)}</td><td>${badge(invoiceState(r) === 'Draft' ? (r.reviewed_at ? 'Reviewed, not sent' : 'Waiting for review') : invoiceState(r))}</td><td><div class="rowactions">${r.status === 'Draft' && !r.reviewed_at ? `<button class="btn small ghost" data-review="${r.id}">Mark reviewed</button>` : ''}<button class="btn small ghost" data-ihist="${r.id}">History</button>${bal && !['Void', 'Draft'].includes(r.status) ? `<button class="btn small ghost" data-pay="${r.id}">Record payment</button>` : ''}</div></td>`;
      },
      cols: 7
    }
  };

  $$('[data-filter]').forEach(sel => {
    sel.innerHTML = '<option value="">All statuses</option>' + options(REG[sel.dataset.filter].status);
    sel.addEventListener('change', () => renderRegister(sel.dataset.filter));
  });
  $$('[data-search]').forEach(inp => inp.addEventListener('input', () => renderRegister(inp.dataset.search)));

  async function loadRegister(t) {
    if (t === 'projects') return loadProjects();
    state[t] = (await api('/api/admin/' + t))[t] || [];
    renderRegister(t);
    if (t === 'invoices') renderFinance();
  }


  function renderRegister(t) {
    const cfg = REG[t];
    regHeader(t);
    if (t === 'contracts') return renderContractCards();
    const q = ($(`[data-search="${t}"]`).value || '').trim().toLowerCase();
    const st = $(`[data-filter="${t}"]`).value;
    const rows = state[t].filter(r => !st || (t === 'invoices' ? invoiceState(r) === st : r.status === st))
      .filter(r => !q || cfg.search(r).join(' ').toLowerCase().includes(q));
    $('#rows-' + t).innerHTML = rows.length ? rows.map(r => `<tr class="click" data-rec="${t}:${r.id}">${cfg.row(r)}</tr>`).join('')
      : `<tr><td class="emptyrow" colspan="${cfg.cols}">${q || st ? `No ${esc(cfg.label)}s match your search.` : `No ${esc(cfg.label)}s yet.`}</td></tr>`;
    $$(`#rows-${t} [data-rec]`).forEach(el => el.onclick = e => {
      const pay = e.target.closest('[data-pay]');
      if (pay) return recordPayment(Number(pay.dataset.pay));
      const hist = e.target.closest('[data-ihist]');
      if (hist) { e.stopPropagation(); return showInvoiceHistory(Number(hist.dataset.ihist)); }
      const rev = e.target.closest('[data-review]');
      if (rev) { e.stopPropagation(); return api(`/api/admin/invoices/${rev.dataset.review}/review`, { method: 'POST' }).then(() => { toast('Invoice marked reviewed. It can be sent now.'); loadRegister('invoices'); }).catch(err => toast(err.message, true)); }
      openRecord(t, Number(el.dataset.rec.split(':')[1]));
    });
  }

  // ---------- Contract workspace: a full page (not a drawer). Sections are tabs over ONE form, so Save keeps every field. ----------
  var CW_TABS = [['overview', 'Overview'], ['parties', 'Parties & contacts'], ['document', 'Contract document'], ['scope', 'Scope & pricing'], ['terms', 'Terms & conditions'], ['schedule', 'Schedule & duration'], ['signatures', 'Signatures'], ['amendments', 'Amendments & versions'], ['activity', 'Activity & audit'], ['related', 'Related records']];
  var cwTab = 'document', cwDirty = false, cwPdf = null, cwData = null;
  function contractRouteId() { const p = (location.hash || '').slice(1).split('/'); return p[0] === 'contracts' && p[1] ? Number(p[1]) : null; }
  function leaveContract() {
    if (cwDirty && !confirm('You have unsaved changes to this contract. Leave without saving?')) return false;
    cwDirty = false; if (cwPdf) { URL.revokeObjectURL(cwPdf); cwPdf = null; }
    return true;
  }
  function backToContracts() {
    if (!leaveContract()) return;
    history.pushState(null, '', '#contracts');
    showContractRoute();
  }
  // Called after the register loads: shows the register, or the workspace when the URL names a contract.
  var cwPage = 1, CW_PAGE = 8;
  // Left column of the Contracts view: status tiles, filter pills, search and the contract cards, with paging.
  // Filtered and sorted contracts, shared by the cards and the CSV export.
  function contractRows() {
    const q = ($('[data-search="contracts"]').value || '').trim().toLowerCase();
    const st = $('[data-filter="contracts"]').value, by = ($('[data-sort="contracts"]') || {}).value || 'newest';
    const rows = (state.contracts || []).filter(r => !st || r.status === st)
      .filter(r => !q || [r.number, r.title, r.company, r.customer_name, r.email].join(' ').toLowerCase().includes(q));
    const who = r => String(r.company || r.customer_name || '').toLowerCase();
    const cmp = {
      newest: (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || b.id - a.id,
      oldest: (a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id - b.id,
      value: (a, b) => (Number(b.value) || 0) - (Number(a.value) || 0),
      customer: (a, b) => who(a).localeCompare(who(b)),
      ending: (a, b) => String(a.end_date || '9999').localeCompare(String(b.end_date || '9999'))
    }[by] || (() => 0);
    return rows.slice().sort(cmp);
  }
  function exportContracts() {
    const q = v => `"${csvText(v)}"`;
    const rows = [['Number', 'Title', 'Customer', 'Status', 'Signature', 'Value', 'Payment terms', 'Start', 'End', 'Created']]
      .concat(contractRows().map(r => [r.number, r.title, r.company || r.customer_name, r.status, r.signature_status, r.value, r.payment_terms, r.start_date, r.end_date, r.created_at]));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' }));
    a.download = `contracts-${todayISO()}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('[data-sort="contracts"]').addEventListener('change', () => { cwPage = 1; renderContractCards(); });
  $('#cwExport').addEventListener('click', exportContracts);
  function renderContractCards() {
    const list = $('#rows-contracts'); if (!list) return;
    const all = contractRows();
    const pages = Math.max(1, Math.ceil(all.length / CW_PAGE));
    if (cwPage > pages) cwPage = pages;
    const first = (cwPage - 1) * CW_PAGE, rows = all.slice(first, first + CW_PAGE), sel = contractRouteId();
    list.innerHTML = rows.length ? rows.map(r => `<div class="cwCard${r.id === sel ? ' on' : ''}" data-rec="contracts:${r.id}" role="button" tabindex="0" aria-label="Open ${esc(r.number)}">
        <div class="cwCardTop"><small>${esc(r.number)}</small>${badge(r.status)}</div>
        <b>${esc(r.title || 'Contract')}</b>
        <span class="muted">${esc(r.company || r.customer_name || '')}</span>
        <div class="cwCardRow"><span>${money(r.value)}</span>${r.payment_terms ? `<span class="muted">${esc(r.payment_terms)}</span>` : ''}<span class="muted">${esc(r.signature_status || 'Not sent')}</span></div>
      </div>`).join('') : '<p class="muted emptyrow">No contracts match.</p>';
    $$('#rows-contracts [data-rec]').forEach(el => {
      const open = () => openRecord('contracts', Number(el.dataset.rec.split(':')[1]));
      el.onclick = open;
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    });
    const pager = $('#cwPager');
    if (pager) pager.innerHTML = `<button type="button" class="btn ghost small" id="cwPrev"${cwPage <= 1 ? ' disabled' : ''}>Previous</button><span class="muted">${all.length ? `${first + 1}–${Math.min(first + CW_PAGE, all.length)} of ${all.length}` : '0 contracts'}</span><button type="button" class="btn ghost small" id="cwNext"${cwPage >= pages ? ' disabled' : ''}>Next</button>`;
    const prev = $('#cwPrev'), next = $('#cwNext');
    if (prev) prev.onclick = () => { cwPage--; renderContractCards(); };
    if (next) next.onclick = () => { cwPage++; renderContractCards(); };
  }
  // Two-column view on wide screens; on phones the open contract replaces the list.
  function setContractLayout(open) {
    const v = $('#v-contracts'); if (v) v.classList.toggle('has-contract', !!open);
    const w = $('#cwWrap');
    w.hidden = false;
    // Wide screens keep the right column with a prompt; on phones CSS hides it until a contract is open.
    if (!open) w.innerHTML = '<div class="cwcard cwempty"><h3>No contract selected</h3><p class="muted">Choose a contract on the left to see its document, terms, signatures and history.</p></div>';
    renderContractCards();
  }
  function showContractRoute() {
    const id = contractRouteId();
    if (id) return openContract(id);
    cwData = null; cwDirty = false;
    if (cwPdf) { URL.revokeObjectURL(cwPdf); cwPdf = null; }
    setContractLayout(false);
  }
  async function openContract(id) {
    if (cwData && cwData.contract.id !== id && !leaveContract()) return;
    if (contractRouteId() !== id) history.pushState(null, '', '#contracts/' + id);
    setContractLayout(true);
    const seq = openContract.seq = (openContract.seq || 0) + 1;
    let d; try { d = await api('/api/admin/contracts2/' + id); } catch (e) { if (seq === openContract.seq) { toast(e.message, true); return backToContracts(); } return; }
    if (seq !== openContract.seq) return; // a newer contract was opened while this one loaded
    cwData = d; cwDirty = false;
    renderContract();
  }
  async function loadContractPdf(id) {
    const fr = $('#cwFrame'); if (!fr) return;
    try {
      const r = await fetch(`/api/admin/contracts2/${id}/pdf`, { headers: { 'X-BC-CSRF': '1' } });
      if (!r.ok) throw new Error('The contract PDF is not available.');
      if (cwPdf) URL.revokeObjectURL(cwPdf);
      cwPdf = URL.createObjectURL(await r.blob());
      fr.src = cwPdf;
    } catch (e) { fr.outerHTML = `<p class="err" style="display:block">${esc(e.message)}</p>`; }
  }
  function renderContract() {
    const d = cwData, k = d.contract, id = k.id;
    const signed = ['Customer signed', 'Signed'].includes(k.signature_status), exec = ['Signed', 'Executed', 'Fully signed'].includes(k.signature_status);
    const sig = k.signature_status || 'Not sent', ro = signed ? ' disabled' : '';
    const inp = (name, label, val, o = {}) => `<div${o.wide ? ' class="wide"' : ''}><label for="cw_${name}">${label}</label>` +
      (o.area ? `<textarea id="cw_${name}" name="${name}" rows="${o.rows || 4}"${ro}>${esc(val)}</textarea>`
        : `<input id="cw_${name}" name="${name}"${o.type ? ` type="${o.type}"` : ''} value="${esc(val)}"${o.ph ? ` placeholder="${esc(o.ph)}"` : ''}${ro}>`) +
      (o.help ? `<small class="muted">${o.help}</small>` : '') + '</div>';
    const panel = key => `data-panel="${key}"${cwTab === key ? '' : ' hidden'}`;
    const dl = d.documents && d.documents.length ? d.documents.map(x => `<li>${esc(x.title || x.file_name || 'Document')} <small class="muted">${esc(x.kind || '')} · ${fmtWhen(x.created_at)}</small></li>`).join('') : '';
    $('#cwWrap').innerHTML = `
      <div class="cwtop"><button type="button" class="linklike" data-cw-back>← Contracts</button></div>
      <div class="cwhead"><div><h1>${esc(k.number)} · ${esc(k.title || 'Contract')}</h1><p class="muted">${esc(k.kind || 'Contract')} · ${custBtn(k, k.company || k.customer_name || '—')}</p></div>
        <div class="cwbadges">${badge(k.status)} ${badge(sig)}</div></div>
      <div class="cwactions">
        ${!signed ? '<button type="button" class="btn ghost" id="kSave">Save</button>' : ''}
        ${!signed && k.status !== 'Superseded' ? `<button type="button" class="btn" id="kSend">${k.link ? 'Re-send link' : 'Send for signature'}</button>` : ''}
        ${(k.signature_status === 'Customer signed' || k.proposal_status === 'Approved') && !k.countersigned_at ? '<button type="button" class="btn" id="kCs">Countersign</button>' : ''}
        <details class="lwmore"><summary class="btn ghost">More actions</summary><div class="lwmorelist">
          ${custBtn(k, 'Customer profile', 'btn ghost')}
          <button type="button" class="btn ghost" id="kPdf">Download PDF</button>
          ${exec ? '<button type="button" class="btn ghost" id="kAmend">Amend</button><button type="button" class="btn ghost" id="kRenew">Renew</button>' : ''}
          <button type="button" class="btn ghost" id="kArch">${k.archived_at ? 'Restore' : 'Archive'}</button>
        </div></details>
      </div>
      ${k.signature_status === 'Declined' ? `<p class="err" style="display:block">Customer declined: ${esc(k.decline_reason || '')}. Edit the contract and send it again.</p>` : ''}
      ${signed ? '<p class="muted cwlock">This contract is signed and locked. Changes need a formal amendment; the signed version is kept.</p>' : ''}
      <nav class="cwtabs" role="tablist" aria-label="Contract sections">${CW_TABS.map(([key, label]) => `<button type="button" role="tab" class="cwtab${cwTab === key ? ' on' : ''}" data-cwtab="${key}" aria-selected="${cwTab === key}">${label}</button>`).join('')}</nav>
      <div class="cwbody">
      <form id="kForm" class="cwmain">
        <section class="cwpanel" ${panel('overview')}>
          <div style="margin-bottom:12px"><label for="kTitle"><small class="muted">Contract title</small></label><input id="kTitle" name="title" maxlength="200" value="${esc(k.title || '')}" ${signed ? 'disabled' : ''} style="width:100%;font:inherit;padding:8px 10px;border:1px solid var(--line2,#d6dde6);border-radius:8px;margin-top:4px"></div>
          <div class="cwcards">
            <div><small>Contract value</small><b>${money(k.value)}</b></div>
            <div><small>Term</small><b>${esc(k.start_date || '—')} → ${esc(k.end_date || 'open')}</b></div>
            <div><small>Signature</small><b>${esc(sig)}</b></div>
            <div><small>Renewal</small><b>${k.auto_renew ? 'Auto-renews' : 'Does not auto-renew'} · notice ${esc(k.notice_days ?? 30)} days</b></div>
          </div>
          <p class="muted">Edit fields in the other sections, then press Save. Signed contracts are locked; changes need an amendment.</p>
        </section>
        <section class="cwpanel" ${panel('parties')}><div class="ig">
          ${inp('company', 'Company', k.company || '')}${inp('customer_name', 'Customer contact', k.customer_name || '')}
          ${inp('email', 'Customer email (receives the signing link)', k.email || '', { wide: true, ph: 'Required before you send for signature' })}
        </div></section>
        <section class="cwpanel" ${panel('document')}>
          <div class="cwdocbar"><button type="button" class="btn ghost" id="cwPrint">Print</button><button type="button" class="btn ghost" id="cwDl">Download PDF</button><button type="button" class="btn ghost" id="cwFull">Full screen</button></div>
          <iframe id="cwFrame" class="cwframe" title="Contract ${esc(k.number)}"></iframe>
          <p class="muted">Shows the saved contract document. Use the viewer's controls for page navigation, zoom and search (Ctrl+F).</p>
        </section>
        <section class="cwpanel" ${panel('scope')}><div class="ig">
          ${inp('scope', 'Scope of work', k.scope || '', { wide: true, area: true, rows: 6 })}
          ${inp('value', 'Contract value ($)', k.value || '')}${inp('payment_terms', 'Payment terms', k.payment_terms || 'Net 30')}
          ${inp('billing', 'Billing', k.billing || '', { wide: true, ph: 'e.g. Monthly in advance' })}
        </div></section>
        <section class="cwpanel" ${panel('terms')}><div class="ig">
          ${inp('terms', 'Terms and conditions', k.terms || d.default_terms, { wide: true, area: true, rows: 16 })}
        </div>${signed ? '' : '<button type="button" class="btn ghost" id="cwStd">Use standard terms</button>'}</section>
        <section class="cwpanel" ${panel('schedule')}><div class="ig">
          ${inp('start_date', 'Start', k.start_date || '', { type: 'date' })}${inp('end_date', 'End', k.end_date || '', { type: 'date' })}
          <div><label for="cw_auto_renew">Auto-renew</label><select id="cw_auto_renew" name="auto_renew"${ro}><option value="">No</option><option value="1"${k.auto_renew ? ' selected' : ''}>Yes</option></select></div>
          ${inp('notice_days', 'Notice days', k.notice_days ?? 30)}
        </div></section>
        <section class="cwpanel" ${panel('signatures')}>
          <dl class="cwdl">
            <dt>Status</dt><dd>${esc(sig)}</dd>
            <dt>Sent</dt><dd>${k.sent_at ? fmtWhen(k.sent_at) : '—'}</dd>
            <dt>Viewed by customer</dt><dd>${k.viewed_at ? fmtWhen(k.viewed_at) : '—'}</dd>
            <dt>Customer signed</dt><dd>${k.signed_at ? `${esc(k.signer_name || '')}${k.signer_title ? ', ' + esc(k.signer_title) : ''} · ${fmtWhen(k.signed_at)} · IP ${esc(k.signed_ip || '')}` : '—'}</dd>
            <dt>Countersigned</dt><dd>${k.countersigned_at ? `${esc(k.countersigned_by || '')} · ${fmtWhen(k.countersigned_at)}` : '—'}</dd>
          </dl>
          ${k.link && !signed ? `<p>Signing link: <input readonly value="${esc(k.link)}" id="kLink" class="cwlink"></p>` : ''}
        </section>
        <section class="cwpanel" ${panel('amendments')}>
          ${d.versions.length ? `<ul class="cwlist">${d.versions.map(v => `<li><button type="button" class="linklike" data-kv="${v.id}">v${v.version || 1}</button> ${badge(v.status)} ${esc(v.signature_status || '')} · ${money(v.value)}</li>`).join('')}</ul>` : '<p class="muted">No versions yet.</p>'}
          <p class="muted">Amendments and renewals are new versions. The signed version is kept and never overwritten.</p>
        </section>
        <section class="cwpanel" ${panel('activity')}><div class="activity">${renderActivity(d.history) || '<p class="muted">No activity yet.</p>'}</div></section>
        <section class="cwpanel" ${panel('related')}>
          <ul class="cwlist">
            <li>Proposal: ${k.estimate_id ? `#${esc(k.estimate_id)}` : 'Not linked'}</li>
            <li>Customer: ${k.customer_id ? `#${esc(k.customer_id)}` : 'Not linked'}</li>
            <li>Project: ${k.project_id ? `${esc(k.project_name || '#' + k.project_id)}` : 'Not linked'}</li>
          </ul>
          ${dl ? `<h3>Project documents</h3><ul class="cwlist">${dl}</ul>` : ''}
        </section>
      </form><aside class="cwside">
        <div class="cwcard"><h3>Contract details</h3><dl class="cwdl">
          <dt>Contract number</dt><dd>${esc(k.number)}</dd>
          <dt>Status</dt><dd>${esc(k.status)}</dd>
          <dt>Contract value</dt><dd>${money(k.value)}</dd>
          <dt>Payment terms</dt><dd>${esc(k.payment_terms || '—')}</dd>
          <dt>Start date</dt><dd>${esc(k.start_date || '—')}</dd>
          <dt>End date</dt><dd>${esc(k.end_date || '—')}</dd>
          <dt>Auto-renew</dt><dd>${k.auto_renew ? 'Yes' : 'No'}</dd>
          <dt>Notice days</dt><dd>${esc(k.notice_days ?? 30)}</dd>
        </dl></div>
        <div class="cwcard"><h3>Related records</h3><ul class="cwlist">
          <li>Proposal: ${k.estimate_id ? `<button type="button" class="linklike" data-view-link="proposals">#${esc(k.estimate_id)}</button>` : '<span class="muted">Not linked</span>'}</li>
          <li>Customer: ${k.customer_id ? `<button type="button" class="linklike" data-view-link="customers">#${esc(k.customer_id)}</button>` : '<span class="muted">Not linked</span>'}</li>
          <li>Project: ${k.project_id ? `<button type="button" class="linklike" data-view-link="projects">${esc(k.project_name || '#' + k.project_id)}</button>` : '<span class="muted">Not linked</span> <button type="button" class="btn ghost small" data-view-link="projects">Projects</button>'}</li>
        </ul></div>
      </aside></div>`;
    // Tabs switch panels without losing what is typed.
    $$('#cwWrap [data-cwtab]').forEach(b => b.onclick = () => {
      cwTab = b.dataset.cwtab;
      $$('#cwWrap [data-cwtab]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', x === b); });
      $$('#cwWrap [data-panel]').forEach(p => { p.hidden = p.dataset.panel !== cwTab; });
    });
    $('#kForm').addEventListener('submit', e => e.preventDefault());
    $('#kForm').addEventListener('input', () => { cwDirty = true; });
    $('#kForm').addEventListener('change', () => { cwDirty = true; });
    window.onbeforeunload = () => (cwDirty ? 'You have unsaved changes to this contract.' : undefined);
    $('[data-cw-back]').onclick = backToContracts;
    const act = (sel, fn) => { const el = $('#cwWrap ' + sel); if (el) el.onclick = async () => { if (el.disabled) return; el.disabled = true; try { await fn(); } finally { if (el.isConnected) el.disabled = false; } }; };
    const save = () => { const f = formObj($('#kForm')); return api('/api/admin/contracts2/' + id, { method: 'PATCH', json: { ...f, auto_renew: !!f.auto_renew } }); };
    act('#kSave', async () => { try { await save(); toast('Saved'); loadRegister('contracts'); await openContract(id); } catch (e) { toast(e.message, true); } });
    act('#kSend', async () => { try { await save(); const r = await api(`/api/admin/contracts2/${id}/send`, { method: 'POST' }); try { await navigator.clipboard.writeText(r.link); } catch { /* */ } toast(r.emailed ? 'Sent to the customer for signature (link copied)' : 'Signing link created and copied. Email could not be sent, so share the link.'); loadRegister('contracts'); await openContract(id); } catch (e) { toast(e.message, true); } });
    act('#kCs', async () => { const name = await askText('Office sign-off: type your full name to sign off this contract. The project becomes Contracted.'); if (!name) return; try { await api(`/api/admin/contracts2/${id}/countersign`, { method: 'POST', json: { name } }); toast('Signed off. Contract executed, project is Contracted.'); loadRegister('contracts'); await openContract(id); } catch (e) { toast(e.message, true); } });
    act('#kPdf', () => downloadFile({ name: k.number + '.pdf', url: `/api/admin/contracts2/${id}/pdf` }));
    act('#cwDl', () => downloadFile({ name: k.number + '.pdf', url: `/api/admin/contracts2/${id}/pdf` }));
    act('#cwPrint', () => { const fr = $('#cwFrame'); if (fr && fr.contentWindow) fr.contentWindow.print(); });
    act('#cwFull', () => { const fr = $('#cwFrame'); if (fr && fr.requestFullscreen) fr.requestFullscreen(); });
    act('#cwStd', () => { const t = $('#cw_terms'); if (t) { t.value = d.default_terms; cwDirty = true; } });
    act('#kAmend', async () => { const reason = await askText('What does the amendment change?'); if (!reason) return; try { const r = await api(`/api/admin/contracts2/${id}/amend`, { method: 'POST', json: { reason } }); toast('Amendment drafted'); loadRegister('contracts'); await openContract(r.id); } catch (e) { toast(e.message, true); } });
    act('#kRenew', async () => { const pct = await askText('Price change for the renewal term (%), e.g. 3 or 0:', { value: '0' }); if (pct === null) return; try { const r = await api(`/api/admin/contracts2/${id}/renew`, { method: 'POST', json: { increase_pct: Number(pct) || 0 } }); toast(`Renewal drafted: ${r.start_date} to ${r.end_date}`); loadRegister('contracts'); await openContract(r.id); } catch (e) { toast(e.message, true); } });
    act('#kArch', async () => { const restore = !!k.archived_at; if (!restore && !confirm('Archive this contract? It stays on record, becomes read-only and leaves the totals. You can restore it later.')) return; try { await api(`/api/admin/contracts2/${id}/archive`, { method: 'POST', json: { archive: !restore } }); toast(restore ? 'Contract restored' : 'Contract archived'); await load(state.view); openContract(id); } catch (err) { toast(err.message, true); } });
    $$('#cwWrap [data-kv]').forEach(b => b.onclick = () => openContract(Number(b.dataset.kv)));
    loadContractPdf(id);
  }
  function regHeader(t) {
    const R = state[t] || [], sel = $(`[data-filter="${t}"]`), tabs = $('#regTabs-' + t), kp = $('#regKpis-' + t);
    if (!tabs || !kp || !sel) return;
    const sts = t === 'invoices' ? ['Draft', 'Sent', 'Partially Paid', 'Overdue', 'Paid', 'Void'] : ['Draft', 'Review', 'Active', 'Renewal Due', 'Closed'];
    const stOf = r => t === 'invoices' ? invoiceState(r) : r.status;
    // Contract counts leave out archived contracts, the same as the Active contracts figure on the same page.
    const C = t === 'invoices' ? R : R.filter(r => !r.archived_at);
    tabs.innerHTML = `<button data-rt="" class="${!sel.value ? 'on' : ''}">All (${C.length})</button>` + sts.map(x => `<button data-rt="${esc(x)}" class="${sel.value === x ? 'on' : ''}">${esc(x)} (${C.filter(r => stOf(r) === x).length})</button>`).join('');
    $$('#regTabs-' + t + ' button').forEach(b => b.onclick = () => { sel.value = b.dataset.rt; renderRegister(t); });
    if (t === 'contracts') {
      const RL = R.filter(r => !r.archived_at), act = RL.filter(r => r.status === 'Active'), sum = a => a.reduce((s, r) => s + (Number(r.value) || 0), 0), in60 = localISO(new Date(Date.now() + 60 * 864e5));
      kp.innerHTML = [kt('contracts', 'blue', 'Active contracts', act.length, money(sum(act))), kt('money', 'navy', 'Total contracted', money(sum(RL.filter(r => r.status !== 'Closed'))), 'not closed'), kt('issues', 'amber', 'Awaiting signature', RL.filter(r => ['Sent', 'Viewed', 'Customer signed'].includes(r.signature_status) && r.status !== 'Closed').length, `${RL.filter(r => r.signature_status === 'Customer signed').length} need your countersignature`),
        kt('cal', 'red', 'Ending within 60 days', RL.filter(r => r.status === 'Active' && r.end_date && r.end_date <= in60).length, 'plan the renewal'), kt('proposals', 'purple', 'Drafts', RL.filter(r => r.status === 'Draft').length, ''), kt('check', 'green', 'Closed', RL.filter(r => r.status === 'Closed').length, '')].join('');
    } else {
      const live = R.filter(i => i.status !== 'Void' && i.status !== 'Draft'), billed = live.reduce((s, i) => s + Number(i.amount || 0), 0), paid = live.reduce((s, i) => s + Number(i.paid_amount || 0), 0), od = live.filter(i => invoiceState(i) === 'Overdue');
      kp.innerHTML = [kt('invoices', 'blue', 'Billed', money(billed), `${live.length} sent invoices`), kt('check', 'green', 'Collected', money(paid), billed ? Math.round(paid / billed * 100) + '% of billed' : ''), kt('money', 'navy', 'Outstanding', money(Math.max(0, billed - paid)), ''),
        kt('issues', 'red', 'Overdue', money(od.reduce((s, i) => s + Math.max(0, i.amount - i.paid_amount), 0)), `${od.length} invoice(s)`), kt('proposals', 'purple', 'Drafts (not sent)', R.filter(i => i.status === 'Draft').length, ''), kt('check', 'teal', 'Paid in full', live.filter(i => invoiceState(i) === 'Paid').length, '')].join('');
      if ($('#invAging') && !regHeader.agingLoading) { regHeader.agingLoading = true; api('/api/admin/reports/aging').then(a => { $('#invAging').innerHTML = `<div class="st pt-blue"><span>Open balance</span><b>${money(a.total || 0)}</b><small>A/R aging</small></div>` + Object.entries(a.buckets || {}).map(([k, v], i) => `<div class="st pt-${['green', 'amber', 'amber', 'red', 'red'][i] || 'red'}"><span>${k === 'Current' ? 'Current (not due)' : esc(k) + ' days late'}</span><b style="color:${k !== 'Current' && v > 0 ? '#c0362d' : 'inherit'}">${money(v)}</b></div>`).join(''); }).catch(() => { $('#invAging').hidden = true; }).finally(() => { regHeader.agingLoading = false; }); }
    }
  }
  function renderFinance() {
    const live = state.invoices.filter(i => i.status !== 'Void');
    const billed = live.reduce((s, i) => s + Number(i.amount || 0), 0);
    const paid = live.reduce((s, i) => s + Number(i.paid_amount || 0), 0);
    const overdue = live.filter(i => invoiceState(i) === 'Overdue');
    const overdueAmt = overdue.reduce((s, i) => s + Math.max(0, i.amount - i.paid_amount), 0);
    $('#finStats').innerHTML = [['Billed', money(billed)], ['Collected', money(paid)], ['Outstanding', money(Math.max(0, billed - paid))], ['Overdue', money(overdueAmt), overdue.length]]
      .map(([l, v, alert]) => `<div class="stat${alert ? ' alert' : ''}" style="cursor:default"><span>${l}</span><b>${v}</b></div>`).join('');
  }

  function fieldHTML([name, label, type = 'text', o = {}], val) {
    const id = 'r_' + name;
    const v = val ?? '';
    let input;
    if (type === 'select') input = `<select id="${id}" name="${name}">${options(o.list, v || o.list[0])}</select>`;
    else if (type === 'textarea') input = `<textarea id="${id}" name="${name}">${esc(v)}</textarea>`;
    else input = `<input id="${id}" name="${name}" type="${type}"${type === 'number' ? ' step="any" min="' + (o.min ?? 0) + '"' + (o.max ? ` max="${o.max}"` : '') : ''} value="${esc(v)}"${o.required ? ' required' : ''}>`;
    return `<div class="f${o.wide ? ' wide' : ''}"><label for="${id}">${esc(label)}</label>${input}${o.hint ? `<span class="hint">${esc(o.hint)}</span>` : ''}</div>`;
  }

  // Services billed on an invoice: stored as JSON [{service, amount}], typed as "service | amount" lines.
  const parseInvLines = raw => { try { const a = typeof raw === 'string' ? JSON.parse(raw || '[]') : (raw || []); return Array.isArray(a) ? a : []; } catch { return []; } };
  const linesText = raw => parseInvLines(raw).map(l => `${l.service} | ${l.amount}`).join('\n');
  const textLines = txt => String(txt || '').split('\n').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.lastIndexOf('|'); if (i < 0) return { error: x };
    const service = x.slice(0, i).trim(), amount = Number(x.slice(i + 1).replace(/[$,\s]/g, ''));
    return service && amount > 0 ? { service, amount: Math.round(amount * 100) / 100 } : { error: x };
  });
  async function openRecord(t, id) {
    if (t === 'projects' && id) return openProject(id);
    if (t === 'contracts' && id) return openContract(id);
    const cfg = REG[t];
    if (!state[t].length || (id && !state[t].find(r => r.id === id))) {
      try { state[t] = (await api('/api/admin/' + t))[t] || []; } catch (err) { return toast(err.message, true); }
    }
    let rec = id ? state[t].find(r => r.id === id) : null;
    if (id && !rec) return toast(`That ${cfg.label} no longer exists.`, true);
    if (!rec) {
      rec = {};
      if (t === 'invoices') {
        try { rec.invoice_number = (await api('/api/admin/next-invoice-number')).number; } catch { /* optional */ }
        rec.issue_date = todayISO();
        rec.due_date = localISO(new Date(Date.now() + 30 * 864e5));
        rec.status = 'Draft';
      }
    }
    const bal = t === 'invoices' ? Math.max(0, Number(rec.amount || 0) - Number(rec.paid_amount || 0)) : 0;
    // Invoice workstation: a summary strip on top; Send and Record payment stay visible; the less-used actions sit under More actions.
    const invTiles = t === 'invoices' && id ? `<div class="snaptiles">${[['Amount', money(rec.amount)], ['Paid', money(rec.paid_amount || 0)], ['Balance', money(bal)], ['Due', fmtDate(rec.due_date) || '—'], ['Status', esc(rec.status || 'Draft')]].map(([k, v]) => `<div class="snaptile"><small>${k}</small><b>${v}</b></div>`).join('')}</div>` : '';
    const invMore = t === 'invoices' && id ? `<details class="lwmore"><summary class="btn ghost">More actions</summary><div class="lwmorelist">${custBtn(rec, 'Customer profile', 'btn ghost')}${Number(rec.paid_amount) > 0 ? '<button class="btn ghost" id="recRefund">Refund</button>' : ''}<button class="btn ghost" id="recPdf">PDF</button><button class="btn ghost" id="recPrint">Print</button><button class="btn danger" id="recDel">Delete</button></div></details>` : '';
    openDrawer({
      title: id ? (rec.title || rec.name || rec.invoice_number || `${cfg.label} #${id}`) : `New ${cfg.label}`,
      sub: id ? `${cfg.label[0].toUpperCase() + cfg.label.slice(1)} #${id} · created ${fmtDate(rec.created_at)}` : '',
      body: `${invTiles}<form id="recForm" class="grid" novalidate>${cfg.fields.map(f => fieldHTML(f[0] === 'status' && cfg.label === 'invoice' && rec.status !== 'Sent' ? [f[0], f[1], f[2], { ...f[3], list: f[3].list.filter(s => s !== 'Sent') }] : f, f[0] === 'line_items' ? linesText(rec.line_items) : rec[f[0]])).join('')}</form><p class="msg" id="recMsg" role="status"></p>`,
      footer: `<button class="btn" id="recSave">${id ? 'Save changes' : 'Create ' + cfg.label}</button>
        ${t === 'invoices' && id && bal && rec.status !== 'Void' ? '<button class="btn ghost" id="recPay">Record payment</button>' : ''}
        ${t === 'invoices' && id && !['Void', 'Paid'].includes(rec.status) ? `<button class="btn" id="recSend">${rec.sent_at ? 'Resend invoice' : 'Send invoice'}</button>` : ''}
        ${invMore}
        <span class="grow"></span>${id && t !== 'invoices' ? '<button class="btn danger" id="recDel">Delete</button>' : ''}`
    });
    const form = $('#recForm');
    if (t === 'invoices' && form) {
      pickerCustomers = null;
      form.insertAdjacentHTML('beforeend', '<input type="hidden" name="customer_id" value="' + esc(rec.customer_id || '') + '">');
      attachFormPicker(form.elements.customer_name, c => fillInvoiceCustomer(form, c));
      attachFormPicker(form.elements.company, c => fillInvoiceCustomer(form, c));
    }
    if (t === 'contracts' && form && !id) {
      // New contract: pick the customer from the list. Name, company and email fill in; a brand-new customer is added under Customers first.
      let custs = []; try { custs = (await api('/api/admin/customers')).customers || []; } catch { /* list optional: the fields can still be typed */ }
      const opts = custs.map(c => `<option value="${c.id}">${esc((c.company ? c.company + ' · ' : '') + (c.name || c.email || 'Customer #' + c.id))}</option>`).join('');
      form.insertAdjacentHTML('afterbegin', `<div class="f wide"><label for="cPick">Customer (from your customer list)</label><select id="cPick"><option value="">Choose a customer…</option>${opts}</select><span class="hint">Fills in the name, company and email below. A new customer must be added under Customers first.</span></div>`);
      form.insertAdjacentHTML('beforeend', '<input type="hidden" name="customer_id" value=""><input type="hidden" name="email" value="">');
      $('#cPick').onchange = () => {
        const c = custs.find(x => String(x.id) === $('#cPick').value);
        form.elements.customer_id.value = c ? c.id : '';
        form.elements.email.value = c ? (c.email || '') : '';
        if (c) { form.elements.customer_name.value = c.name || ''; form.elements.company.value = c.company || ''; }
      };
    }
    $('#recSave').onclick = async () => {
      const v = formObj(form);
      if (t === 'contracts' && !id && !v.customer_id) { delete v.customer_id; delete v.email; }
      if (t === 'invoices' && String(v.line_items || '').trim()) {
        const parsed = textLines(v.line_items), bad = parsed.filter(x => x.error);
        if (bad.length) { $('#recMsg').className = 'msg err'; $('#recMsg').textContent = 'Each service line needs a name and an amount, like "Windows | 1800". Check: ' + bad[0].error; return; }
        v.amount = String(Math.round(parsed.reduce((s, x) => s + x.amount, 0) * 100) / 100);
        v.line_items = JSON.stringify(parsed);
      }
      const missing = cfg.fields.filter(f => f[3] && f[3].required && !String(v[f[0]] || '').trim()).map(f => f[1].replace(' *', ''));
      if (missing.length) { $('#recMsg').className = 'msg err'; $('#recMsg').textContent = 'Required: ' + missing.join(', '); return; }
      const base = {}, extra = {};
      Object.entries(v).forEach(([k, val]) => (cfg.extra.includes(k) ? extra : base)[k] = val);
      $('#recSave').disabled = true;
      try {
        let rid = id;
        if (id) await api(`/api/admin/${t}/${id}`, { method: 'PATCH', json: base });
        else rid = (await api('/api/admin/' + t, { method: 'POST', json: base })).id;
        if (cfg.extra.length) await api(`/api/admin/extra/${t}/${rid}`, { method: 'PATCH', json: extra });
        toast(id ? 'Saved' : `${cfg.label[0].toUpperCase() + cfg.label.slice(1)} created`);
        closeDrawer();
        state[t] = [];
        load(state.view);
      } catch (err) { $('#recMsg').className = 'msg err'; $('#recMsg').textContent = err.message; }
      finally { const b = $('#recSave'); if (b) b.disabled = false; }
    };
    if ($('#recDel')) $('#recDel').onclick = async () => {
      if (!confirm(`Delete this ${cfg.label}? This can’t be undone.`)) return;
      try { await api(`/api/admin/${t}/${id}`, { method: 'DELETE' }); toast('Deleted'); closeDrawer(); state[t] = []; load(state.view); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#recPay')) $('#recPay').onclick = () => recordPayment(id);
    if ($('#recRefund')) $('#recRefund').onclick = () => openForm({
      title: 'Record refund',
      sub: rec.invoice_number + ' · received ' + money(rec.paid_amount),
      defs: [{ name: 'amount', label: 'Amount refunded ($) *', type: 'number' }, { name: 'note', label: 'Why is the money being refunded? *', wide: true }],
      submit: x => {
        const amount = Number(String(x.amount || '').replace(/[$,\s]/g, ''));
        if (!(amount > 0)) throw new Error('Enter an amount greater than zero.');
        if (!String(x.note || '').trim()) throw new Error('Say why the money is being refunded.');
        if (!confirm('Record a refund of $' + amount.toFixed(2) + ' on ' + rec.invoice_number + '? The refund is recorded on the books.')) throw new Error('Refund cancelled.');
        return api('/api/admin/invoices/' + id + '/refund', { method: 'POST', json: { amount, note: x.note } });
      },
      after: () => { toast('Refund recorded'); state.invoices = []; load(state.view); if (state.view === 'customers') loadCustomerPage(); }
    });
    if ($('#recPrint')) $('#recPrint').onclick = () => printInvoice(rec);
    if ($('#recPdf')) $('#recPdf').onclick = () => downloadFile({ name: (rec.invoice_number || 'invoice') + '.pdf', url: `/api/admin/invoices/${id}/pdf` });
    // The address box starts with the Billing email shown on this form (what the owner sees), then the saved invoice email.
    if ($('#recSend')) $('#recSend').onclick = async () => { const shown = $('#recForm') && $('#recForm').elements.email ? $('#recForm').elements.email.value.trim() : ''; const to = await askText('Send the invoice (PDF attached) to:', { value: shown || rec.email || '' }); if (!to) return; let body = { to };
      try { let r; try { r = await api(`/api/admin/invoices/${id}/send`, { method: 'POST', json: body }); }
        catch (e) { if (/above the contract value/.test(e.message)) { const reason = await askText(e.message + '\n\nOwner/manager: give the reason to bill above the contract (e.g. approved change order #):'); if (!reason) return; r = await api(`/api/admin/invoices/${id}/send`, { method: 'POST', json: { ...body, over_contract_reason: reason } }); } else throw e; }
        toast(`Invoice ${r.resend ? 're-sent' : 'sent'} to ${r.to}`); closeDrawer(); loadRegister('invoices'); } catch (e) { toast(e.message, true); } };
  }

  let paySending = false;
  async function recordPayment(id) {
    let inv = state.invoices.find(i => i.id === id);
    if (!inv) { state.invoices = (await api('/api/admin/invoices')).invoices || []; inv = state.invoices.find(i => i.id === id); }
    if (!inv) return toast('Invoice not found.', true);
    // The balance includes sales tax and credit notes: use the server's figure when it is there.
    const bal = inv.balance != null ? Math.max(0, Math.round(Number(inv.balance) * 100) / 100) : Math.max(0, Math.round((Number(inv.amount) - Number(inv.paid_amount || 0)) * 100) / 100);
    openForm({
      title: 'Record payment',
      sub: `${inv.invoice_number} · balance due ${money(bal)}`,
      defs: [
        { name: 'amount', label: 'Amount received ($) *', type: 'number', hint: `Up to ${money(bal)}. Partial payments are fine.` },
        { name: 'received_on', label: 'Date received', type: 'date' },
        { name: 'note', label: 'Note (check number, method)', wide: true }
      ],
      values: { amount: bal.toFixed(2), received_on: todayISO() },
      submit: x => {
        const amount = Number(String(x.amount || '').replace(/[$,\s]/g, ''));
        if (!(amount > 0)) throw new Error('Enter an amount greater than zero.');
        // One request at a time: a second click while this one is in flight does nothing.
        if (paySending) return Promise.resolve({ status: 'Sending' });
        paySending = true;
        return api(`/api/admin/invoices/${id}/payment`, { method: 'POST', json: { amount, received_on: x.received_on || undefined, note: x.note || undefined } }).finally(() => { paySending = false; });
      },
      after: r => { toast(`Payment recorded. Invoice is now ${r.status}.`); state.invoices = []; load(state.view); if (state.view === 'customers') loadCustomerPage(); }
    });
  }
  function printInvoice(i) {
    const bal = Math.max(0, Number(i.amount || 0) - Number(i.paid_amount || 0));
    const w = window.open('', '_blank');
    if (!w) return toast('Allow pop-ups to print the invoice.', true);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${esc(i.invoice_number)}</title>
      <style>body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#182a3a;max-width:760px;margin:40px auto;padding:0 24px}
      .top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #10263e;padding-bottom:18px}
      h1{font-size:30px;margin:0;color:#10263e}.co b{font-size:18px;color:#10263e}.muted{color:#637587}
      table{width:100%;border-collapse:collapse;margin:26px 0}td,th{padding:10px;border-bottom:1px solid #dce5ec;text-align:left}th{font-size:12px;color:#637587}
      .num{text-align:right}.due{font-size:20px;font-weight:800;color:#10263e}.pre{white-space:pre-wrap}@media print{.noprint{display:none}}</style></head><body>
      <div class="top"><div class="co"><b>Bright Cleaning Sev Inc.</b><br><span class="muted">info@brightclean.net · +1 (515) 303-3024<br>brightclean.net</span></div>
      <div style="text-align:right"><h1>INVOICE</h1><div>${esc(i.invoice_number)}</div><div class="muted">Date: ${fmtDate(i.issue_date || (i.created_at || '').slice(0, 10))}<br>Due: ${fmtDate(i.due_date)}</div></div></div>
      <p style="margin-top:22px"><span class="muted">Bill to</span><br><b>${esc(i.company || i.customer_name || '')}</b>${i.company && i.customer_name ? '<br>' + esc(i.customer_name) : ''}</p>
      <table><thead><tr><th>Description</th><th class="num">Amount</th></tr></thead><tbody>
      <tr><td class="pre">${esc(i.notes || 'Services as agreed')}${i.project_id ? '\nProject #' + esc(i.project_id) : ''}</td><td class="num">${money(i.amount)}</td></tr>
      <tr><td class="num">Paid to date</td><td class="num">${money(i.paid_amount)}</td></tr>
      <tr><td class="num"><b>Balance due</b></td><td class="num due">${money(bal)}</td></tr></tbody></table>
      <p class="muted">Thank you for your business. Please reference ${esc(i.invoice_number)} with your payment.</p>
      <p class="noprint"><button id="printBtn">Print or save as PDF</button></p></body></html>`);
    w.document.close(); const pb = w.document.getElementById('printBtn'); if (pb) pb.addEventListener('click', () => w.print());
  }

  // ---------- Activity ----------
  let actEvents = [];
  async function loadActivity() {
    actEvents = (await api('/api/admin/audit-log')).events || [];
    const t = todayISO(), isToday = e => localISO(new Date(e.created_at)) === t, today = actEvents.filter(isToday);
    $('#actKpis').innerHTML = [kt('reports', 'blue', "Today's events", today.length, `${actEvents.length} loaded`), kt('customers', 'navy', 'Sign-ins today', today.filter(e => /sign|log(ged)? ?in/i.test(e.action)).length, ''),
      kt('proposals', 'purple', 'Changes today', today.filter(e => /creat|updat|edit|delet|archiv|chang|sent|sign/i.test(e.action)).length, ''), kt('leads', 'teal', 'From customers / website', actEvents.filter(e => /^customer|website|public/i.test(e.actor || '')).length, 'signatures, views, forms'),
      kt('calls', 'amber', 'Phone system', actEvents.filter(e => e.actor === 'phone system').length, 'captured calls'), kt('check', 'green', 'People active', new Set(today.map(e => e.actor).filter(Boolean)).size, 'today')].join('');
    renderActRows();
  }
  function renderActRows() {
    const q = ($('#actSearch').value || '').trim().toLowerCase();
    const rows = q ? actEvents.filter(e => [e.actor, e.action, e.entity, e.details].join(' ').toLowerCase().includes(q)) : actEvents;
    $('#activityRows').innerHTML = renderActivity(rows) || `<p class="empty">${q ? 'No activity matches your search.' : 'No activity recorded yet.'}</p>`;
  }
  $('#actSearch').addEventListener('input', () => renderActRows());
  $('#actRefresh').addEventListener('click', async () => { try { await loadActivity(); toast('Activity refreshed'); } catch (err) { toast(err.message, true); } });
  $('#actCsv').addEventListener('click', () => {
    const q = ($('#actSearch').value || '').trim().toLowerCase();
    const rows = q ? actEvents.filter(e => [e.actor, e.action, e.entity, e.details].join(' ').toLowerCase().includes(q)) : actEvents;
    const cols = ['created_at', 'actor', 'action', 'entity', 'entity_id', 'details'];
    const q2 = v => '"' + csvText(v == null ? '' : v) + '"';
    const blob = new Blob([[cols.join(','), ...rows.map(r => cols.map(c => q2(r[c])).join(','))].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `bright-clean-activity-${todayISO()}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    toast(`Exported ${rows.length} event(s)`);
  });

  // ---------- Settings ----------
  $('#pwForm').addEventListener('submit', async e => {
    e.preventDefault();
    const v = formObj(e.target), m = $('#pwMsg');
    if (v.next !== v.confirm) { m.className = 'msg err'; m.textContent = 'The new passwords don’t match.'; return; }
    if (v.next.length < 14) { m.className = 'msg err'; m.textContent = 'Use at least 14 characters.'; return; }
    m.className = 'msg'; m.textContent = 'Saving…';
    try { const r = await api('/api/admin/account/password', { method: 'POST', json: { current: v.current, next: v.next } }); if (r.token) { token = 'session'; } e.target.reset(); m.className = 'msg ok'; m.textContent = r.message; }
    catch (err) { m.className = 'msg err'; m.textContent = err.message; }
  });

  // ---- Settings layout: tabs, status banner, business profile, receptionist mode, security shortcuts ----
  const SETTINGS_TABS = ['general', 'phone', 'ai', 'users', 'automation', 'approvals', 'integrations', 'backups', 'health', 'security'];
  function setSettingsTab(name) {
    if (!SETTINGS_TABS.includes(name)) name = 'general';
    document.querySelectorAll('#sTabs .stab').forEach(b => { const on = b.dataset.stab === name; b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; });
    document.querySelectorAll('#v-settings .sp').forEach(p => { p.hidden = !(p.dataset.panels || '').split(/\s+/).includes(name); });
    try { sessionStorage.setItem('bcSettingsTab', name); } catch (e) { /* private window */ }
  }
  function initSettingsTabs() {
    const bar = document.getElementById('sTabs'); if (!bar || bar.dataset.ready) return; bar.dataset.ready = '1';
    bar.querySelectorAll('.stab').forEach(b => b.addEventListener('click', () => setSettingsTab(b.dataset.stab)));
    document.querySelectorAll('#v-settings [data-goto-tab]').forEach(b => b.addEventListener('click', () => setSettingsTab(b.dataset.gotoTab)));
    let start = 'general'; try { start = sessionStorage.getItem('bcSettingsTab') || 'general'; } catch (e) { /* */ }
    setSettingsTab(start);
  }
  // Unsaved / saved / error states next to each form's Save button.
  function watchForm(form, msgEl) {
    if (!form || form.dataset.watch) return; form.dataset.watch = '1';
    form.addEventListener('input', () => { if (msgEl) { msgEl.className = 'msg warn'; msgEl.textContent = 'Unsaved changes'; } });
  }
  function savedNote(msgEl, text) { if (msgEl) { msgEl.className = 'msg ok'; msgEl.textContent = text || 'Saved.'; } }
  function failNote(msgEl, text) { if (msgEl) { msgEl.className = 'msg err'; msgEl.textContent = text || 'Could not save. Please try again.'; } }
  function loadBusinessForm(st) {
    const b = (st && st.business) || {};
    if (!$('#bizForm')) return;
    $('#bizName').value = b.company_name || ''; $('#bizEmail').value = b.primary_email || ''; $('#bizPhone').value = b.main_phone || ''; $('#bizHours').value = b.business_hours || '';
  }
  function bindSettingsForms() {
    // Company W-9: attached to every invoice email. Shown at the top of Settings, uploaded as a PDF.
    if ($('#bizForm') && !$('#w9Card')) {
      $('#bizForm').parentElement.insertAdjacentHTML('afterbegin', '<div class="card" id="w9Card" style="margin-bottom:12px"><h3 class="secth" style="margin-top:0">Company W-9</h3><p class="muted">Attached to every invoice that is emailed. Sending is refused until it is on file.</p><p id="w9Status" class="muted">Checking…</p><label class="btn ghost small" style="cursor:pointer">Upload W-9 (PDF)<input type="file" id="w9File" accept="application/pdf" hidden></label></div>');
      const showW9 = async () => { try { const s = await api('/api/admin/company/w9'); $('#w9Status').textContent = s.on_file ? `On file (${Math.round(s.bytes / 1024)} KB, uploaded ${fmtWhen(s.uploaded_at)}). It is attached to every invoice.` : 'Not on file yet. Invoices cannot be sent until you upload it.'; } catch (e) { $('#w9Status').textContent = e.message; } };
      showW9();
      $('#w9File').onchange = ev => {
        const f = ev.target.files && ev.target.files[0]; if (!f) return;
        const reader = new FileReader();
        reader.onload = async () => { try { await api('/api/admin/company/w9', { method: 'POST', json: { file: reader.result } }); toast('Company W-9 saved'); showW9(); } catch (e) { toast(e.message, true); } };
        reader.readAsDataURL(f);
      };
    }
    const biz = $('#bizForm');
    if (biz) {
      watchForm(biz, $('#bizMsg'));
      biz.onsubmit = async ev => {
        ev.preventDefault(); $('#bizMsg').textContent = 'Saving…';
        try {
          const r = await api('/api/admin/business-profile', { method: 'PUT', json: { company_name: $('#bizName').value, primary_email: $('#bizEmail').value, main_phone: $('#bizPhone').value, business_hours: $('#bizHours').value } });
          loadBusinessForm({ business: r.business }); savedNote($('#bizMsg'), 'Company profile saved.');
        } catch (e) { failNote($('#bizMsg'), e.message); }
      };
    }
    const so = $('#secSignOutAll');
    if (so) so.onclick = async () => {
      if (!confirm('Sign out every other device and browser using your account? This device stays signed in.')) return;
      try { const r = await api('/api/admin/account/sign-out-everywhere', { method: 'POST', json: {} }); if (r.token) { token = 'session'; } toast(r.message || 'Other devices were signed out.'); }
      catch (e) { toast(e.message, true); }
    };
    watchForm($('#apprCard'), $('#apMsg')); watchForm($('#callbackForm'), $('#cbMsg'));
  }
  function updateSettingsChips(st, ph) {
    const chip = (id, label, on, detail) => { const el = document.getElementById(id); if (!el) return; el.className = 'stile ' + (on === true ? 'ok' : on === false ? 'off' : 'warn'); const small = el.querySelector('small'); if (small) small.textContent = detail || ''; };
    chip('chipPhone', 'Phone', ph ? !!ph.connected : null, ph ? (ph.connected ? 'Connected' : 'Disconnected') : 'Unknown');
    const mode = ph && ph.ai_receptionist ? ph.ai_receptionist.mode : null;
    chip('chipAi', 'AI assistant', mode ? mode !== 'off' : null, mode ? (mode === 'off' ? 'off' : 'on') : 'unknown');
    const s = (st && st.settings) || {};
    const autos = ['auto_proposal_reminders', 'auto_invoice_reminders', 'auto_handoff', 'auto_backup'];
    const onCount = autos.filter(k => s[k]).length;
    chip('chipAuto', 'Automations', st ? onCount > 0 : null, st ? onCount + ' of ' + autos.length + ' on' : 'Unknown');
        const note = document.getElementById('sBannerNote');
    if (note) note.textContent = !st || !ph ? 'Some settings could not be loaded. Refresh to try again.' : ph.connected ? 'All systems operational' : 'Phone is not connected';
  }
  async function loadSettingsOverview() {
    let st = null, ph = null;
    try { st = await api('/api/admin/settings'); } catch (e) { st = null; }
    try { ph = await api('/api/admin/phone/settings'); } catch (e) { ph = null; }
    loadBusinessForm(st);
    if (ph && ph.ai_receptionist && $('#aiMode')) $('#aiMode').value = ph.ai_receptionist.mode || 'off';
    updateSettingsChips(st, ph);
  }
  // System health: server errors, where people get stuck (refusals with their messages), busiest and slowest routes.
  async function loadHealthTab() {
    const box = document.getElementById('healthBody'); if (!box) return;
    let h = null, ins = null;
    try { h = await api('/api/admin/system-health'); } catch (e) { h = { error: e.message }; }
    try { ins = await api('/api/admin/usage-insights?days=7'); } catch (e) { ins = { error: e.message }; }
    const table = (list, cols) => list.length ? '<div class="tablewrap"><table class="t"><thead><tr>' + cols.map(c => '<th>' + c[0] + '</th>').join('') + '</tr></thead><tbody>' + list.map(r => '<tr>' + cols.map(c => '<td>' + esc(String(c[1](r) ?? '')) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>' : '<p class="muted">Nothing recorded.</p>';
    const part = (data, fn) => data.error ? '<p class="muted">' + esc(data.error) + '</p>' : fn(data);
    box.innerHTML =
      '<h3 class="secth">Server errors</h3>' + part(h, d => table(d.errors || [], [['Last seen', r => fmtWhen(r.last_at)], ['Where', r => (r.method || '') + ' ' + (r.path || '')], ['Status', r => r.status], ['Count', r => r.count], ['Message', r => String(r.message || '').slice(0, 140)]])) +
      '<h3 class="secth">Worth a look: repeated refusals (5 or more, last 7 days)</h3>' + part(ins, d => table(d.worth_a_look || [], [['Route', r => r.route], ['Status', r => r.status], ['Message', r => r.message], ['Times', r => r.n]])) +
      '<h3 class="secth">Where people get stuck (last 7 days)</h3>' + part(ins, d => table(d.where_people_get_stuck, [['Route', r => r.route], ['Status', r => r.status], ['Message', r => r.message], ['Times', r => r.n]])) +
      '<h3 class="secth">Busiest routes</h3>' + part(ins, d => table(d.busiest, [['Route', r => r.route], ['Who', r => r.kind], ['Requests', r => r.n]])) +
      '<h3 class="secth">Slowest routes (average ms)</h3>' + part(ins, d => table(d.slowest, [['Route', r => r.route], ['Who', r => r.kind], ['Requests', r => r.n], ['Avg ms', r => r.avg_ms]])) +
      '<h3 class="secth">Server errors by route (last 7 days)</h3>' + part(ins, d => table(d.server_errors, [['Route', r => r.route], ['Status', r => r.status], ['Times', r => r.n]])) +
      '<p class="muted" style="margin-top:10px">' + part(ins, d => 'Requests ' + d.totals.requests + ' · refused ' + d.totals.refused + ' · server errors ' + d.totals.server_errors + ' (last ' + d.days + ' days)') + '</p>';
    box.insertAdjacentHTML('beforeend', '<div id="secPanel"></div>');
    loadSecurityPanel();
  }
  // Sign-in security (owner only): failed sign-ins, locked accounts, blocked addresses, and a way to lift a block.
  async function loadSecurityPanel() {
    const box = document.getElementById('secPanel'); if (!box) return;
    let d; try { d = await api('/api/admin/security'); } catch (e) { box.innerHTML = ''; return; }
    const rows = (list, cols) => list.length ? '<div class="tablewrap"><table class="t"><thead><tr>' + cols.map(c => '<th>' + c[0] + '</th>').join('') + '</tr></thead><tbody>' + list.map(r => '<tr>' + cols.map(c => '<td>' + esc(c[1](r)) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>' : '<p class="muted">None.</p>';
    box.innerHTML =
      '<h3 class="secth">Sign-in security</h3>' +
      '<p class="muted">Failed sign-ins in the last 24 hours: ' + esc(d.failed_sign_ins_24h) + '. Limits: lock an account after ' + esc(d.limits.lock_after_wrong_passwords) + ' wrong passwords for ' + esc(d.limits.lock_minutes) + ' minutes; block an address after ' + esc(d.limits.block_address_after_failed_sign_ins) + ' failed sign-ins in an hour; block a scanning address after ' + esc(d.limits.scanner_limit_404_in_10_min) + ' missing-page requests in 10 minutes.</p>' +
      '<h4 class="secth">Locked accounts</h4>' + rows(d.locked_accounts, [['Email', r => r.email], ['Locked until', r => fmtWhen(r.locked_until)]]) +
      '<h4 class="secth">Blocked addresses</h4>' + rows(d.blocked_addresses, [['Address', r => r.ip], ['Blocked until', r => fmtWhen(r.blocked_until)]]) +
      '<h4 class="secth">Recent security events</h4>' + rows(d.events, [['When', r => fmtWhen(r.created_at)], ['Event', r => r.kind], ['Address', r => r.ip], ['Account', r => r.email], ['Detail', r => r.detail]]) +
      '<form id="unblockForm" style="margin-top:10px"><input name="ip" placeholder="Address to unblock" maxlength="64"> <input name="email" placeholder="Email to unblock" maxlength="254"> <button class="btn" type="submit">Lift block</button> <span id="unblockMsg" class="muted"></span></form>';
    $('#unblockForm').onsubmit = async ev => {
      ev.preventDefault(); const m = $('#unblockMsg'); m.textContent = 'Working...';
      try { await api('/api/admin/security/unblock', { method: 'POST', json: formObj(ev.target) }); m.textContent = 'Lifted.'; loadSecurityPanel(); }
      catch (e) { m.textContent = e.message; }
    };
  }
  async function loadSettings() {
    addSignOutEverywhere();
    initSettingsTabs(); bindSettingsForms();
    // Only owners and managers manage company settings. Everyone else sees just their own password and name.
    const own = state.me && !['owner', 'manager'].includes(state.me.role);
    if (own) { $$('#v-settings .card').forEach(c => { if (!['pwForm', 'mfaCard'].includes(c.id)) c.hidden = true; }); document.querySelectorAll('#sTabs .stab').forEach(b => { b.hidden = b.dataset.stab !== 'security'; }); setSettingsTab('security'); return; }
    // Only owners and managers load company settings. Other roles load nothing here (their own password and MFA forms need no load).
    if (!own) await Promise.all([loadUsers(), loadAutomation(), loadBackups(), loadApprovalRules(), loadAISettings(), loadPhoneSettings(), loadApiKeys(), loadCallbackSettings(), loadSettingsOverview(), loadHealthTab()]);
  }
  async function loadCallbackSettings() {
    if (!$('#callbackForm')) return;
    let r; try { r = await api('/api/admin/outbound-callbacks'); } catch { $('#callbackCard').hidden = true; return; }
    const st = r.settings;
    $('#cbLegal').checked = !!st.legal_review_confirmed; $('#cbOn').checked = !!st.enabled; $('#cbLimit').value = st.daily_limit; $('#cbStart').value = st.start_hour; $('#cbEnd').value = st.end_hour;
    $('#cbSent').textContent = `Sent today: ${r.sent_today} of ${st.daily_limit}.`;
    const live = !!(st.enabled && st.legal_review_confirmed);
    $('#cbTitle').textContent = live ? 'Automatic callbacks (on)' : (st.legal_review_confirmed ? 'Automatic callbacks (off)' : 'Automatic callbacks (off until the legal review is done)');
    $('#callbackForm').onsubmit = async ev => {
      ev.preventDefault();
      if ($('#cbOn').checked && !st.enabled && !confirm('Turn on automatic callbacks? The system will start calling leads marked “Call back requested” within the hours and daily limit you set.')) return;
      try { await api('/api/admin/outbound-callbacks', { method: 'PUT', json: { legal_review_confirmed: $('#cbLegal').checked, enabled: $('#cbOn').checked, daily_limit: Number($('#cbLimit').value), start_hour: Number($('#cbStart').value), end_hour: Number($('#cbEnd').value) } }); $('#cbMsg').textContent = 'Saved.'; loadCallbackSettings(); }
      catch (e) { $('#cbMsg').textContent = e.message; }
    };
  }
  async function loadApiKeys() {
    if (!$('#apiKeyRows')) return;
    let r; try { r = await api('/api/admin/api-keys'); } catch (e) { $('#apiKeyRows').innerHTML = `<tr><td colspan="6" class="muted">${esc(e.message)}</td></tr>`; $('#apiKeyNew').hidden = true; return; }
    $('#apiKeyNew').hidden = false;
    $('#apiKeyRows').innerHTML = (r.keys || []).map(k => `<tr><td><b>${esc(k.name)}</b></td><td><code>${esc(k.prefix)}…</code></td><td>${esc(fmtWhen(k.created_at))}</td><td>${k.last_used_at ? esc(fmtWhen(k.last_used_at)) : 'Never'}</td><td>${k.revoked_at ? '<span class="pill red">Revoked</span>' : '<span class="pill green">Active</span>'}</td><td>${k.revoked_at ? '' : `<button class="btn small danger" data-apirevoke="${k.id}" data-name="${esc(k.name)}">Revoke</button>`}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No keys yet.</td></tr>';
    $$('#apiKeyRows [data-apirevoke]').forEach(b => b.onclick = async () => {
      if (!confirm(`Revoke the key “${b.dataset.name}”? Sources using it will stop sending leads.`)) return;
      try { await api(`/api/admin/api-keys/${b.dataset.apirevoke}/revoke`, { method: 'POST' }); toast('Key revoked'); loadApiKeys(); } catch (e) { toast(e.message, true); }
    });
    $('#apiKeyNew').onclick = () => openForm({
      title: 'New API key', sub: 'For a partner site, ad page or tool that sends leads.',
      defs: [{ name: 'name', label: 'Name', type: 'text', hint: 'For example "Partner website" or "Zapier". Shown on every lead from this source.' }],
      submit: body => api('/api/admin/api-keys', { method: 'POST', json: { name: body.name } }),
      after: res => { $('#apiKeyNote').textContent = ''; openDrawer({ title: 'Copy this key now', sub: 'It will not be shown again.', body: `<p>Key for <b>${esc(res.name)}</b>:</p><pre style="white-space:pre-wrap;word-break:break-all;background:#f3f6fa;padding:12px;border-radius:8px">${esc(res.key)}</pre><p class="hint">Paste it into the other system's X-API-Key header. Anyone with this key can send leads, so keep it private.</p>` }); loadApiKeys(); }
    });
  }
  function addSignOutEverywhere() {
    const pm0 = document.getElementById('pwMsg');
    if (pm0 && !document.getElementById('nameForm')) { const f = document.createElement('form'); f.id = 'nameForm'; f.style.cssText = 'display:flex;gap:8px;align-items:end;flex-wrap:wrap;margin:12px 0';
      f.innerHTML = `<div class="f" style="flex:1;min-width:200px"><label for="myName">Your name</label><input id="myName" value="${esc((state.me && state.me.name) || '')}" maxlength="120"></div><button class="btn ghost">Save name</button><span class="msg" id="nameMsg" role="status"></span>`;
      const pwForm = pm0.closest('form'); (pwForm || pm0).parentNode.insertBefore(f, pwForm || pm0);
      f.onsubmit = async ev => { ev.preventDefault(); try { const r = await api('/api/admin/account/name', { method: 'PUT', json: { name: $('#myName').value } }); if (state.me) state.me.name = r.name; const lbl = $('#whoRole'); if (lbl) lbl.textContent = [r.name, state.me && state.me.label].filter(Boolean).join(' · '); $('#nameMsg').textContent = 'Saved.'; } catch (e) { $('#nameMsg').textContent = e.message; } }; }
    const pm = document.getElementById('pwMsg'); if (!pm || document.getElementById('soEverywhere')) return;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn ghost'; b.id = 'soEverywhere'; b.textContent = 'Sign out all other devices'; b.style.marginLeft = '8px';
    pm.parentNode.insertBefore(b, pm);
    b.onclick = async () => { if (!confirm('Sign out every other device and browser using your account? This device stays signed in.')) return;
      try { const r = await api('/api/admin/account/sign-out-everywhere', { method: 'POST', json: {} }); if (r.token) { token = 'session'; } pm.className = 'msg ok'; pm.textContent = r.message; } catch (e) { pm.className = 'msg err'; pm.textContent = e.message; } };
  }
  const PHONE_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>';
  const nameInitials = s => String(s || '?').split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  async function loadPhoneSettings() {
    let card = document.getElementById('phoneCard');
    if (!card) { card = document.createElement('div'); card.className = 'card'; card.id = 'phoneCard'; card.style.marginBottom = '16px'; document.getElementById('spPhone').appendChild(card); }
    let r; try { r = await api('/api/admin/phone/settings'); } catch (e) { card.innerHTML = `<h2>Phone</h2><p class="muted">${esc(e.message)}</p>`; return; }
    const warn = !r.ring_phones.length && r.render_forward_digits ? `<p class="msg err" style="margin:8px 0">The ring phone in Render (TWILIO_FORWARD_TO) has ${r.render_forward_digits} digits and isn't a valid US number, so incoming calls go straight to voicemail. Enter the phone(s) below instead.</p>` : '';
    card.innerHTML = `<h2><span class="cico">${PHONE_ICON}</span>Phone &amp; Call Settings</h2>
      <p class="muted">Calls to <b>${esc(r.number || 'your Twilio number')}</b> ring the phones below${r.softphone ? ' and this admin (browser phone on)' : ''}. Unanswered calls go to voicemail with a same-day follow-up.</p>
      <dl class="facts"><dt>Phone service</dt><dd>${r.connected ? '<span class="badge green">Connected</span>' : '<span class="badge amber">Not connected</span>'}</dd>
      <dt>Click-to-call</dt><dd>${r.can_dial && r.ring_phones.length ? '<span class="badge green">Ready</span>' : '<span class="badge amber">Needs a ring phone</span>'}</dd>
      <dt>Browser phone</dt><dd>${r.softphone ? '<span class="badge green">On</span>' : '<span class="badge amber">Off</span> <small class="muted">needs TWILIO_API_KEY + TWILIO_API_SECRET in Render</small>'}</dd></dl>${warn}
      <form id="ringForm" style="margin-top:10px"><div class="f"><label for="ringPh">Phones to ring (separate several with commas)</label><input id="ringPh" value="${esc(r.ring_phones.join(', '))}" placeholder="+1 469 267 8472, +1 515 303 3024"></div>
      <div class="formbar"><button class="btn">Save ring phones</button><span class="msg" id="ringMsg" role="status"></span></div></form>`;
    { const hb = document.createElement('div'); hb.style.marginTop = '14px';
      hb.innerHTML = `<form id="cbForm" style="display:flex;gap:8px;align-items:end;flex-wrap:wrap"><div class="f" style="flex:1;min-width:220px"><label for="cbOwner">Callbacks and voicemails are assigned to</label><input id="cbOwner" type="email" value="${esc(r.callback_owner || '')}" placeholder="name@brightclean.net"></div><button class="btn ghost">Save</button><span class="msg" id="cbMsg" role="status"></span></form>
        <div style="margin-top:12px"><button class="btn" type="button" id="phHealth">Run health check</button> <small class="muted">Tests Twilio, the number's routing, a real AI request, ring phones and fallback.</small><div id="phHealthOut" style="margin-top:8px"></div></div>`;
      card.appendChild(hb);
      // Supervisor availability: the AI hands a call to a person only when this is on AND this browser phone is connected.
      const av = document.createElement('div'); av.style.marginTop = '14px'; av.id = 'supAvail';
      av.innerHTML = '<p class="muted">Loading supervisor status…</p>';
      card.appendChild(av);
      const drawAvail = s => {
        av.innerHTML = `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="supAvailBox" ${s.available ? 'checked' : ''}> <b>I am available to take calls the AI hands off</b></label>
          <p class="muted" style="margin:6px 0 0">${s.available && s.phone ? '<span class="badge green">Online</span> The AI can transfer callers to you.' : s.available ? '<span class="badge amber">Waiting</span> Turn on the browser phone on this computer to take transfers.' : '<span class="badge amber">Not available</span> The AI books a callback instead of transferring.'}</p>`;
        document.getElementById('supAvailBox').onchange = async e => {
          try { drawAvail(await api('/api/admin/supervisor/available', { method: 'POST', json: { available: e.target.checked } })); } catch (err) { toast(err.message, 'err'); }
        };
      };
      api('/api/admin/supervisor/status').then(drawAvail).catch(() => { av.hidden = true; });
      $('#cbForm').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/admin/phone/callback-owner', { method: 'PUT', json: { email: $('#cbOwner').value } }); $('#cbMsg').textContent = 'Saved.'; } catch (e) { $('#cbMsg').textContent = e.message; } };
      $('#phHealth').onclick = async ev => { const b = ev.target; b.disabled = true; b.textContent = 'Checking…';
        try { const h = await api('/api/admin/phone/health'); const ic = { pass: '✅', warn: '⚠️', fail: '❌' };
          $('#phHealthOut').innerHTML = `<p><b>${ic[h.overall]} ${h.overall === 'pass' ? 'Everything is working' : h.overall === 'warn' ? 'Working, with warnings' : 'Something needs fixing'}</b> <small class="muted">${esc(new Date(h.checked_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}</small></p><table class="tbl" style="width:100%"><tbody>${h.checks.map(c => `<tr><td style="width:28px">${ic[c.status]}</td><td><b>${esc(c.label)}</b><br><small class="muted">${esc(c.detail || '')}</small></td></tr>`).join('')}</tbody></table>`; }
        catch (e) { $('#phHealthOut').innerHTML = `<p class="msg err">${esc(e.message)}</p>`; }
        b.disabled = false; b.textContent = 'Run health check'; };
    }
    { const ai = r.ai_receptionist || { mode: 'off', hours: { days: [1, 2, 3, 4, 5], open: '08:00', close: '17:00' } }, D = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const box = document.createElement('div'); box.style.marginTop = '18px';
      box.innerHTML = `<p class="muted">Answers calls as Bright Clean's virtual assistant: talks with the caller, creates the lead or complaint, arranges callbacks and transfers to a person on request. It never quotes prices or promises dates. ${ai.ai_key ? '' : '<b>Needs ANTHROPIC_API_KEY in Render.</b>'}</p>
        <form id="aiRecForm" class="ig"><div class="wide aiswitch"><span>Receptionist is on</span><input type="checkbox" id="aiOn" class="swt"></div><div class="wide"><label for="aiMode">When should the AI answer?</label><select id="aiMode">${[['off', 'Off — people and voicemail only'], ['no_answer', 'When no one picks up (instead of voicemail)'], ['after_hours', 'After business hours'], ['always', 'Always (answers every call first)']].map(([v, t]) => `<option value="${v}"${ai.mode === v ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="wide"><label>Business hours (Central)</label><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${D.map((d, i) => `<label class="chk"><input type="checkbox" data-day="${i}"${ai.hours.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}
          <input id="aiOpen" type="time" value="${esc(ai.hours.open)}" style="width:auto"> to <input id="aiClose" type="time" value="${esc(ai.hours.close)}" style="width:auto"></div></div>
        <div class="formbar"><button class="btn">Save AI receptionist</button><span class="msg" id="aiRecMsg" role="status"></span></div></form>`;
      $('#aiRecHost').innerHTML = ''; $('#aiRecHost').appendChild(box);
      const tb = document.createElement('div'); tb.style.marginTop = '14px';
      tb.innerHTML = `<h3 class="secth">Test the AI receptionist</h3><p class="muted">Type what a caller would say. It answers with the real AI, prompt and rules used on calls. Nothing is saved.</p>
        <div id="aiTestLog" style="border:1px solid #d6dee8;border-radius:10px;padding:10px;min-height:60px;max-height:260px;overflow:auto;font-size:14px;background:#fbfcfe"><span class="muted">e.g. “Hi, I need a quote for a final clean on a new 30,000 square foot office in Ankeny.”</span></div>
        <form id="aiTestForm" style="display:flex;gap:8px;margin-top:8px"><input id="aiTestIn" placeholder="Caller says…" style="flex:1"><button class="btn">Send</button><button class="btn ghost" type="button" id="aiTestReset">Reset</button></form>`;
      $('#aiRecHost').appendChild(tb); let conv = [];
      const draw = () => { $('#aiTestLog').innerHTML = conv.map(m => `<div style="margin:4px 0"><b>${m.role === 'ai' ? '🤖 Receptionist' : '📞 Caller'}:</b> ${esc(m.text)}${m.actions && m.actions.length ? `<div class="muted" style="font-size:12px">↳ would ${m.actions.map(a => esc(a.action.replace(/_/g, ' ')) + (a.details && Object.keys(a.details).length ? ' (' + esc(Object.entries(a.details).map(([k, v]) => k + ': ' + v).join(', ')).slice(0, 220) + ')' : '')).join('; ')}</div>` : ''}</div>`).join(''); $('#aiTestLog').scrollTop = 1e6; };
      $('#aiOn').checked = ai.mode !== 'off';
      $('#aiOn').onchange = () => { $('#aiMode').value = $('#aiOn').checked ? (ai.mode !== 'off' ? ai.mode : 'no_answer') : 'off'; };
      $('#aiMode').onchange = () => { $('#aiOn').checked = $('#aiMode').value !== 'off'; };
      $('#aiTestReset').onclick = () => { conv = []; $('#aiTestLog').innerHTML = '<span class="muted">Reset.</span>'; };
      $('#aiTestForm').onsubmit = async ev => { ev.preventDefault(); const t = $('#aiTestIn').value.trim(); if (!t) return; conv.push({ role: 'caller', text: t }); $('#aiTestIn').value = ''; draw();
        try { const r = await api('/api/admin/ai-receptionist/test', { method: 'POST', json: { messages: conv } }); conv.push({ role: 'ai', text: r.reply, actions: r.actions }); } catch (e) { conv.push({ role: 'ai', text: '⚠ ' + e.message }); } draw(); };
      $('#aiRecForm').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/admin/phone/settings', { method: 'PUT', json: { ai_mode: $('#aiMode').value, ai_hours: { days: $$('#aiRecForm [data-day]').filter(x => x.checked).map(x => Number(x.dataset.day)), open: $('#aiOpen').value, close: $('#aiClose').value } } }); $('#aiRecMsg').textContent = 'Saved.'; } catch (e) { $('#aiRecMsg').textContent = e.message; } };
    }
    $('#ringForm').onsubmit = async ev => { ev.preventDefault(); try { const x = await api('/api/admin/phone/settings', { method: 'PUT', json: { ring_phones: $('#ringPh').value } }); phoneCfg = null; $('#ringMsg').textContent = 'Saved.'; setTimeout(loadPhoneSettings, 600); } catch (e) { $('#ringMsg').textContent = e.message; } };
  }
  async function loadAISettings() {
    const r = await api('/api/admin/ai/status'); aiStatus = r;
    $('#aiState').innerHTML = (r.enabled ? `<span class="badge green">On</span> Model: ${esc(r.model)}` : '<span class="badge amber">Off</span> Add ANTHROPIC_API_KEY in Render (Environment) to turn it on.')
      + (r.monthly_cap_usd != null ? `<div class="muted" style="margin-top:6px">Spent this month: $${Number(r.spent_this_month || 0).toFixed(2)} of the $${Number(r.monthly_cap_usd).toFixed(2)} monthly limit. <button type="button" class="btn small ghost" id="aiCapBtn">Change limit</button></div>` : '');
    const capBtn = $('#aiCapBtn'); if (capBtn) capBtn.onclick = async () => { const v = await askText('Monthly AI spending limit in US dollars. When it is reached, AI pauses until next month.', { value: String(r.monthly_cap_usd) }); if (v == null) return; const n = Number(v); if (!Number.isFinite(n) || n < 0) return toast('Enter a dollar amount, for example 50.', true); try { await api('/api/admin/ai/settings', { method: 'PUT', json: { ai_monthly_cap_usd: n } }); toast('Limit saved'); loadAISettings(); } catch (err) { toast(err.message, true); } };
    $('#aiAuto').checked = r.auto_triage; $('#aiInfo').checked = r.auto_request_info === true; $('#aiIntro').checked = r.auto_intro_email === true; $('#aiReply').checked = r.auto_customer_reply === true; $('#aiConfirm').checked = r.auto_appointment_confirm === true; $('#aiDraft').checked = r.auto_draft_estimates !== false;
  }
  [['#aiAuto', 'auto_triage'], ['#aiInfo', 'auto_request_info'], ['#aiIntro', 'auto_intro_email'], ['#aiReply', 'auto_customer_reply'], ['#aiConfirm', 'auto_appointment_confirm'], ['#aiDraft', 'auto_draft_estimates']].forEach(([sel, k]) => $(sel).addEventListener('change', async e => { try { await api('/api/admin/ai/settings', { method: 'PUT', json: { [k]: e.target.checked } }); toast('Saved'); } catch (err) { toast(err.message, true); } }));
  async function loadApprovalRules() {
    const r = await api('/api/admin/approval-rules'), f = $('#apprCard');
    f.elements.min_margin_pct.value = r.rules.min_margin_pct; f.elements.max_total.value = r.rules.max_total;
    f.elements.flag_pre_pricing.checked = r.rules.flag_pre_pricing; f.elements.approve_all.checked = r.rules.approve_all;
    [...f.elements].forEach(el => { el.disabled = !r.can_change; });
    $('#apMsg').className = 'msg'; $('#apMsg').textContent = r.can_change ? '' : 'Only the owner can change these.';
  }
  $('#apprCard').addEventListener('submit', async ev => {
    ev.preventDefault();
    const f = ev.target;
    try {
      await api('/api/admin/approval-rules', { method: 'PUT', json: { min_margin_pct: f.elements.min_margin_pct.value, max_total: f.elements.max_total.value, flag_pre_pricing: f.elements.flag_pre_pricing.checked, approve_all: f.elements.approve_all.checked } });
      $('#apMsg').className = 'msg ok'; $('#apMsg').textContent = 'Saved.';
    } catch (err) { $('#apMsg').className = 'msg err'; $('#apMsg').textContent = err.message; }
  });
  const AUTO = [
    ['auto_handoff', 'Approved proposal handoff', 'When a customer approves a proposal, create a draft contract and a planning project. Nothing is scheduled or mobilized without you.'],
    ['auto_proposal_reminders', 'Proposal follow-up emails', 'Email the customer 3 and 7 days after a sent proposal was last opened, if they have not decided. Each reminder is sent once.'],
    ['auto_invoice_reminders', 'Invoice payment reminders', 'Email the billing contact 3 days before the due date, 1 day overdue and 7 days overdue. Each reminder is sent once.'],
    ['auto_backup', 'Daily database backup', 'Back up the database once a day and keep the 14 newest copies.']
  ];
  async function loadAutomation() {
    const d = await api('/api/admin/settings');
    $('#autoEmail').className = 'msg' + (d.email_configured ? ' ok' : ' err');
    $('#autoEmail').textContent = d.email_configured ? `Email is set up. Links in emails use ${d.public_base_url}.` : 'Email is not set up yet (add POSTMARK_TOKEN in Render), so reminders are logged as skipped and nothing is sent.';
    $('#autoToggles').innerHTML = AUTO.map(([k, label, help]) => `<label class="userrow" style="cursor:pointer;align-items:flex-start"><span><b>${esc(label)}</b><small>${esc(help)}</small></span><input type="checkbox" data-auto="${k}"${d.settings[k] ? ' checked' : ''} style="width:20px;height:20px;margin-top:4px"></label>`).join('');
    $$('[data-auto]').forEach(cb => cb.onchange = async () => {
      try { await api('/api/admin/settings', { method: 'PUT', json: { [cb.dataset.auto]: cb.checked } }); toast(`${AUTO.find(a => a[0] === cb.dataset.auto)[1]} ${cb.checked ? 'on' : 'off'}`); }
      catch (err) { cb.checked = !cb.checked; toast(err.message, true); }
    });
    const kinds = { proposal_reminder: 'Proposal reminder', invoice_reminder: 'Invoice reminder', backup: 'Backup' };
    $('#autoLog').innerHTML = (d.log || []).slice(0, 15).map(x => `<p><time>${esc(fmtWhen(x.created_at))}</time><span><b>${esc(kinds[x.kind] || x.kind)}</b> ${x.ref_id ? '#' + esc(x.ref_id) + ' ' : ''}${esc(x.stage || '')} · <span class="badge ${x.status === 'sent' || x.status === 'ok' ? 'green' : x.status === 'failed' ? 'red' : ''}">${esc(x.status)}</span>${x.sent_to ? ' · ' + esc(x.sent_to) : ''}${x.detail ? ' · ' + esc(x.detail) : ''}</span></p>`).join('') || '<p class="empty">Nothing has run yet. Automations run every hour.</p>';
  }
  $('#autoRun').addEventListener('click', async () => {
    $('#autoMsg').className = 'msg'; $('#autoMsg').textContent = 'Running…';
    try { const r = (await api('/api/admin/automation/run', { method: 'POST' })).result; $('#autoMsg').className = 'msg ok'; $('#autoMsg').textContent = `Done: ${r.proposal_reminders || 0} proposal reminder(s), ${r.invoice_reminders || 0} invoice reminder(s)${r.backup ? ', backup made' : ''}.`; loadAutomation(); loadBackups(); }
    catch (err) { $('#autoMsg').className = 'msg err'; $('#autoMsg').textContent = err.message; }
  });
  async function loadBackups() {
    const d = await api('/api/admin/backups');
    const size = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
    $('#backupList').innerHTML = d.backups.length ? d.backups.map(b => `<div class="userrow"><span><b>${esc(fmtWhen(b.created_at))}</b><small>${esc(b.name)} · ${size(b.size)}</small></span><button class="btn small ghost" data-backup="${esc(b.name)}">Download</button></div>`).join('') : '<p class="empty">No backups yet.</p>';
    $$('[data-backup]').forEach(b => b.onclick = () => downloadFile({ url: '/api/admin/backups/' + b.dataset.backup, name: b.dataset.backup }));
  }
  $('#backupNow').addEventListener('click', async () => {
    $('#backupMsg').className = 'msg'; $('#backupMsg').textContent = 'Backing up…';
    try { const r = await api('/api/admin/backups', { method: 'POST' }); $('#backupMsg').className = 'msg ok'; $('#backupMsg').textContent = 'Backup created: ' + r.name; loadBackups(); }
    catch (err) { $('#backupMsg').className = 'msg err'; $('#backupMsg').textContent = err.message; }
  });
  async function loadUsers() {
    const r = await api('/api/admin/users'), users = r.users || [], canRoles = !!r.can_manage_roles;
    const me = $('#whoEmail').textContent;
    $('#userList').innerHTML = users.map(u => `<div class="userrow"><span class="uav">${esc(nameInitials(u.name || u.email))}</span><span><b>${esc(u.name || u.email)}</b><small>${esc(u.email)} · ${esc(u.role ? u.role[0].toUpperCase() + u.role.slice(1) : (u.owner ? 'Owner' : 'Staff'))}${['owner', 'manager'].includes(u.role) ? ' (can approve proposals)' : ''}${u.last_login_at ? ' · last signed in ' + esc(ago(u.last_login_at)) : ''}</small></span>${u.id && !u.env_owner ? `<select data-role="${u.id}" aria-label="Role for ${esc(u.email)}"${canRoles ? '' : ' disabled'}>${['owner', 'manager', 'supervisor', 'inspector', 'sales', 'staff'].map(r => `<option value="${r}"${u.role === r ? ' selected' : ''}>${r[0].toUpperCase() + r.slice(1)}</option>`).join('')}</select>` : ''}${!u.owner && u.email !== me && u.id ? `<button class="btn small danger" data-deluser="${u.id}" data-email="${esc(u.email)}">Remove</button>` : ''}</div>`).join('');
    // A role change takes effect at once, so confirm first; cancelling puts the old role back on screen.
    $$('[data-role]').forEach(sel => sel.onchange = async () => {
      if (!confirm(`Change ${sel.dataset.role}'s role to ${sel.options[sel.selectedIndex].text}? Their access changes right away.`)) { loadUsers(); return; }
      try { await api(`/api/admin/users/${sel.dataset.role}/role`, { method: 'PATCH', json: { role: sel.value } }); toast('Role updated'); loadUsers(); } catch (err) { toast(err.message, true); loadUsers(); }
    });
    $$('[data-deluser]').forEach(b => b.onclick = async () => {
      if (!confirm(`Remove access for ${b.dataset.email}?`)) return;
      try { await api('/api/admin/users/' + b.dataset.deluser, { method: 'DELETE' }); toast('Access removed'); loadUsers(); }
      catch (err) { toast(err.message, true); }
    });
  }
  $('#userForm').addEventListener('submit', async e => {
    e.preventDefault();
    const m = $('#userMsg');
    m.className = 'msg'; m.textContent = 'Saving…';
    try { await api('/api/admin/users', { method: 'POST', json: formObj(e.target) }); e.target.reset(); m.className = 'msg ok'; m.textContent = 'Access added.'; loadUsers(); }
    catch (err) { m.className = 'msg err'; m.textContent = err.message; }
  });

  // ---------- AI ----------
  let aiStatus = null;
  const getAI = async () => aiStatus || (aiStatus = await api('/api/admin/ai/status').catch(() => ({ enabled: false })));
  async function renderLeadAI(l) {
    const box = $('#leadAI'); if (!box) return;
    const auto = l.auto_estimate_id > 0 ? `<div class="autobox"><b>Draft estimate #${l.auto_estimate_id} was prepared automatically</b> from this request using your price book. <button type="button" class="btn small" id="autoOpen">Review estimate</button></div>`
      : (l.intake ? `<div class="autobox">No automatic estimate yet. <button type="button" class="btn small ghost" id="autoDraft">Draft estimate from this request</button></div>` : '');
    if ($('#leadAuto')) $('#leadAuto').remove();
    // The draft estimate, lead type and introduction boxes live on the Automations tab, so the overview AI card stays short.
    const autoHost = $('#leadAutoHost');
    if (autoHost) autoHost.innerHTML = `<div id="leadAuto">${auto}</div>`; else box.insertAdjacentHTML('beforebegin', `<div id="leadAuto">${auto}</div>`);
    if ($('#autoOpen')) $('#autoOpen').onclick = () => { closeDrawer(); go('proposals'); openEstimate(l.auto_estimate_id); };
    if ($('#autoDraft')) $('#autoDraft').onclick = async () => { try { const r = await api(`/api/admin/leads/${l.id}/draft-estimate`, { method: 'POST' }); toast(`Draft estimate #${r.estimate_id} ready${r.total ? ' – ' + money(r.total) : ''}`); closeDrawer(); go('proposals'); openEstimate(r.estimate_id); } catch (e) { toast(e.message, true); } };
    api(`/api/admin/leads/${l.id}/classification`).then(c => {
      const who = { person: 'a person', company_inbox: 'a company inbox (confirm the right person)', job_inbox: 'a job inbox', missing: 'no usable address' }[c.recipient.type] || c.recipient.type;
      // One summary line; contact, permission and the draft open on click so the AI column stays short.
      const d = `<details id="leadClass" class="autobox lpdet"><summary><b>Lead type:</b> ${esc(c.segment_label)} · ${esc(c.intent_label)}</summary><small class="muted">Contact: ${esc(c.recipient.address || 'none')} (${esc(who)})</small><br><small><b>Permitted:</b> ${esc(c.action_why)}</small>${c.draft ? `<details style="margin-top:6px"><summary>Suggested draft (not sent)</summary><pre style="white-space:pre-wrap">${esc(c.draft.subject)}\n\n${esc(c.draft.body)}</pre></details>` : ''}</details>`;
      if ($('#leadClass')) $('#leadClass').remove();
      if ($('#leadAuto')) $('#leadAuto').insertAdjacentHTML('beforeend', d);
    }).catch(() => {});
    // First introduction: shows what is missing, or a one-click send once the contact is complete. Pricing is never in it.
    api(`/api/admin/leads/${l.id}/contact-check`).then(c => {
      const panel = c.ready
        ? `<p><b>Contact is complete.</b> <button type="button" class="btn" id="leadIntro">Send introduction email</button> <small class="muted">Introduces the company and what we do. Prices are never in this email; a person sends the proposal.</small></p>`
        : `<p class="muted"><b>Introduction not sent yet.</b> ${c.prior_sends ? 'Already introduced; use the follow-up note.' : 'Missing: ' + esc((c.missing || []).join(', ') || 'nothing')}.</p>`;
      if ($('#leadContact')) $('#leadContact').remove();
      if ($('#leadAuto')) $('#leadAuto').insertAdjacentHTML('beforeend', `<div id="leadContact" class="autobox">${panel}</div>`);
      if ($('#leadIntro')) $('#leadIntro').onclick = async () => {
        if (!confirm(`Send the introduction to ${l.email}? Only this one email goes out, and it has no prices.`)) return;
        const b = $('#leadIntro'); b.disabled = true;
        try { const r = await api(`/api/admin/leads/${l.id}/intro-email`, { method: 'POST', json: { confirm: true } }); toast('Introduction sent: ' + r.subject); b.remove(); }
        catch (e) { b.disabled = false; toast(e.message, true); }
      };
    }).catch(() => {});
    const st = await getAI();
    let ai = null; try { ai = l.ai ? JSON.parse(l.ai) : null; } catch { ai = null; }
    if (!st.enabled && !ai) { box.innerHTML = '<div class="formsection">AI assistant</div><p class="muted">AI is off. Add ANTHROPIC_API_KEY in Render to get an automatic summary, missing-information list and a reply draft for every new lead.</p>'; return; }
    const run = '<button type="button" class="btn ghost" id="aiRun">' + (ai && !ai.error ? 'Re-run AI' : 'Run AI triage') + '</button>';
    // Show the first sentence of a failure; the full message stays in the tooltip.
    if (!ai || ai.error) { box.innerHTML = `<div class="formsection">AI assistant</div><p class="muted"${ai && ai.error ? ` title="${esc(ai.error)}"` : ''}>${ai && ai.error ? 'Last AI run failed: ' + esc(String(ai.error).split('. ')[0]) + '.' : 'Not analyzed yet. New leads are analyzed automatically within a minute.'}</p>${run}`; }
    else box.innerHTML = `<div class="formsection">AI assistant</div>
      <p><b>${esc(ai.summary)}</b></p>
      <p>${badge(ai.category)} ${ai.priority === 'High' ? '<span class="badge red">High priority</span>' : badge(ai.priority)} <small class="muted">${esc(fmtWhen(ai.at))}</small></p>
      ${ai.missing && ai.missing.length ? `<ul class="needs">${ai.missing.map(m => `<li>Needed: ${esc(m)}</li>`).join('')}</ul>` : ''}
      <p><b>Next step:</b> ${esc(ai.next_step || '')}</p>
      <div class="grid"><div class="f wide"><label for="aiSubj">Reply subject</label><input id="aiSubj" value="${esc(ai.reply_subject || '')}"></div>
      <div class="f wide"><label for="aiBody">Reply (edit before sending)</label><textarea id="aiBody" rows="8">${esc(ai.reply_body || '')}</textarea></div></div>
      <button type="button" class="btn" id="aiSend"${l.email ? '' : ' disabled'}>Send reply to ${esc(l.email || 'customer')}</button> ${run}${l.email ? '' : '<p class="muted">This lead has no email address, so a reply cannot be sent from here. Call the phone number on this lead, or add an email to the lead first.</p>'}
      ${ai.info_requested_at ? `<p><span class="badge green">Questions emailed to the customer</span> <small class="muted">${esc(fmtWhen(ai.info_requested_at))}</small></p>` : ''}
      <p class="hint">Replies cannot include prices. Automatic questions go out only when information is missing and the setting is on.</p>`;
    $('#aiRun').onclick = async () => { $('#aiRun').disabled = true; $('#aiRun').textContent = 'Analyzing…'; try { const r = await api(`/api/admin/ai/leads/${l.id}/triage`, { method: 'POST' }); l.ai = JSON.stringify(r.ai); renderLeadAI(l); } catch (e) { toast(e.message, true); $('#aiRun').disabled = false; $('#aiRun').textContent = 'Run AI triage'; } };
    if ($('#aiSend')) $('#aiSend').onclick = async () => { if (!confirm(`Send this reply to ${l.email}?`)) return; try { await api(`/api/admin/leads/${l.id}/reply`, { method: 'POST', json: { subject: $('#aiSubj').value, body: $('#aiBody').value } }); toast('Reply sent'); } catch (e) { toast(e.message, true); } };
  }

  // ---------- Icons, sidebar and top bar ----------
  const IC = {
    overview: '<path d="M3 11 12 3l9 8"/><path d="M5 10v10h14V10"/>', leads: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4-6"/>',
    customers: '<path d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-4h6v4M9 9h.01M15 9h.01M9 13h.01M15 13h.01"/>', issues: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/>',
    calls: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>',
    emails: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>', proposals: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
    contracts: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="m9 15 2 2 4-4"/>', projects: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/>',
    invoices: '<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/>', schedule: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    quality: '<path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5z"/><path d="m9 12 2 2 4-4"/>', documents: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    takeoffs: '<path d="m12 2 9 5-9 5-9-5z"/><path d="m3 12 9 5 9-5M3 17l9 5 9-5"/>', reports: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>', crewfacts: '<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M16 3.1a4 4 0 0 1 0 7.8M22 21v-2a5 5 0 0 0-3-4.6"/>', scopes: '<path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z"/>',
    activity: '<path d="M22 12h-4l-3 8-6-16-3 8H2"/>', settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    note: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', pin: '<path d="M12 22s7-6.1 7-12a7 7 0 0 0-14 0c0 5.9 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/>', user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>', check: '<path d="M20 6 9 17l-5-5"/>', money: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', plus: '<path d="M12 5v14M5 12h14"/>', edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', gear: '<circle cx="12" cy="12" r="3"/><path d="M12 1v3M12 20v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M1 12h3M20 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
    chev: '<path d="m9 6 6 6-6 6"/>', trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15"/>', send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>'
  };
  IC.estimator = IC.proposals; IC.customer = IC.customers; IC.website = IC.documents || IC.overview;
  Object.assign(IC, {
    money: '<path d="M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    bars: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    layers: '<path d="m12 2 9 5-9 5-9-5z"/><path d="m3 12 9 5 9-5M3 17l9 5 9-5"/>',
    arrows: '<path d="M17 3l4 4-4 4M3 7h18M7 21l-4-4 4-4M21 17H3"/>',
    briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/>',
    team: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
    receipt: '<path d="M4 2h16v20l-3-2-3 2-2-2-2 2-3-2-3 2z"/><path d="M8 7h8M8 11h8M8 15h5"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/>',
    percent: '<path d="M19 5 5 19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>',
    wallet: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18M16 15h2"/>',
    home: '<path d="M3 10.5 12 3l9 7.5V21a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    bank: '<path d="M3 10h18M5 10v9M9 10v9M15 10v9M19 10v9M2 21h20M12 3 2 8h20z"/>',
    book: '<path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H20v15H6.5A2.5 2.5 0 0 0 4 19.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    back: '<path d="M19 12H5M12 19l-7-7 7-7"/>'
  });
  const ic = (k, cls) => `<svg class="ic${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true">${IC[k] || IC.overview}</svg>`;
  // Accounting sub-items each get their own icon; every other sidebar button uses its view's icon.
  const NAVSUB_ICON = { overview: 'overview', reports: 'bars', expenses: 'wallet', jobs: 'briefcase', reconciliation: 'bank', ledger: 'book', settings: 'settings' };
  $$('#nav button[data-view]').forEach(b => { if (!b.querySelector('.ic')) b.insertAdjacentHTML('afterbegin', b.closest('.navsub') ? ic(NAVSUB_ICON[b.dataset.accTab] || 'overview') : ic(b.dataset.view)); });
  // Accounting in the sidebar is a drop-down: the parent opens the list of accounting pages.
  function setAccExpanded(open) { const t = $('#navAccToggle'), s = $('#navAccSub'); if (!t || !s) return; s.hidden = !open; t.setAttribute('aria-expanded', open ? 'true' : 'false'); }
  $('#navAccToggle') && $('#navAccToggle').addEventListener('click', () => setAccExpanded($('#navAccSub').hidden));
  $('#navMoreToggle') && $('#navMoreToggle').addEventListener('click', () => { const s = $('#navMoreSub'), t = $('#navMoreToggle'); s.hidden = !s.hidden; t.setAttribute('aria-expanded', s.hidden ? 'false' : 'true'); });
  $('#navLeadToggle') && $('#navLeadToggle').addEventListener('click', () => { const s = $('#navLeadSub'), t = $('#navLeadToggle'); s.hidden = !s.hidden; t.setAttribute('aria-expanded', s.hidden ? 'false' : 'true'); });
  // Quick Add: the usual "new" actions, from any page.
  (() => {
    const btn = $('#quickAddBtn'), menu = $('#quickMenu'); if (!btn || !menu) return;
    const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    btn.onclick = e => { e.stopPropagation(); const open = menu.hidden; menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
    document.addEventListener('click', e => { if (!menu.contains(e.target)) close(); });
    menu.querySelectorAll('[data-qa]').forEach(b => b.onclick = () => {
      close(); const k = b.dataset.qa;
      if (k === 'lead') openForm({ title: 'New lead', sub: 'Someone we are reaching out to, or a call you took.', defs: [{ name: 'contact_name', label: 'Contact name' }, { name: 'company', label: 'Company' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone' }, { name: 'project_name', label: 'Project name' }, { name: 'address', label: 'Address', wide: true }, { name: 'details', label: 'Details', type: 'textarea', wide: true }],
        submit: f => api('/api/admin/leads', { method: 'POST', json: { ...f, origin: 'manual', kind: 'bid' } }), after: () => { toast('Lead added'); go('leads'); } });
      else if (k === 'customer') { go('customers'); setTimeout(() => { const c = $('#custAdd'); if (c) c.click(); }, 350); }
      else if (k === 'estimate') openEstimator(null);
      else if (k === 'task') openForm({ title: 'New task', sub: 'Shows in Today’s work and Issues & tasks until it is done.', defs: [{ name: 'title', label: 'What needs doing' }, { name: 'detail', label: 'Details', type: 'textarea', wide: true }, { name: 'due_date', label: 'Due date', type: 'date' }, { name: 'priority', label: 'Priority', type: 'select', options: ['normal', 'high', 'urgent', 'low'] }],
        submit: f => api('/api/admin/work-items', { method: 'POST', json: { ...f, kind: 'other' } }), after: () => { toast('Task added'); go('workqueue'); } });
    });
  })();
  $$('.tbicons [data-go]').forEach(b => b.onclick = () => go(b.dataset.go));
  const kt = (icon, tone, label, value, sub) => `<div class="ktile"><span class="chip ${tone}">${ic(icon)}</span><div style="min-width:0"><span>${esc(label)}</span><b>${esc(value)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div></div>`;
  // Makes KPI cards clickable. Each card's label (the text before its big number) picks what it opens.
  function cardLabel(el) {
    const s = [...el.querySelectorAll('span')].find(x => x.nextElementSibling && x.nextElementSibling.tagName === 'B');
    return s ? s.textContent.trim() : el.textContent.trim().slice(0, 40);
  }
  function wireTiles(sel, map) {
    $$(sel + ' > *').forEach(el => {
      const fn = map[cardLabel(el)]; if (!fn) return;
      el.style.cursor = 'pointer'; el.title = 'Click to review';
      el.onclick = () => fn();
    });
  }
  async function loadTopbar() {
    // Identity comes from /me for the signed-in account, so it can never show someone else's name or role.
    try { const me = await api('/api/admin/me'); $('#tbName').textContent = me.name && me.name !== 'Owner' ? me.name : me.email || ''; $('#tbRole').textContent = me.role === 'owner' ? 'Owner / Admin' : (me.label || me.role || ''); } catch { /* identity is optional here */ }
    // Badges load separately: a role that cannot see one of these (e.g. inspectors have no issues or email) just shows no badge.
    const get = p => api(p).catch(() => null);
    const setDot = (id, n) => { $(id).hidden = !n; $(id).textContent = n > 99 ? '99+' : n; };
    const [iss, mail, calls] = await Promise.all([get('/api/admin/issues?status=open'), get('/api/admin/emails'), get('/api/admin/calls')]);
    setDot('#tbAlerts', iss ? (iss.issues || []).filter(i => i.type === 'complaint' || i.overdue).length : 0);
    setDot('#tbMail', mail && mail.summary ? mail.summary.failed_30d : 0);
    setDot('#tbCalls', calls ? calls.follow_ups_due || 0 : 0);
    // Phone pill: shows the real phone-capture state from the calls intel status; hidden if that cannot be read.
    get('/api/admin/calls-intel').then(x => { const p = $('#tbPhone'); if (!p || !x) return; p.hidden = false; p.classList.toggle('off', !x.connected); p.querySelector('span').textContent = x.connected ? 'Phone: Online' : 'Phone: Not connected'; });
  }
  setInterval(() => { if (!signedOut && document.visibilityState === 'visible' && token) loadTopbar(); }, 60000);

  // ---------- Shared form drawer ----------
  // defs: [{name, label, type: text|textarea|select|date|time|number|checkbox|customer|project|user|file, options, wide, hint, value}]
  async function refs(need) {
    const out = {};
    if (need.customer) out.customers = state.customers && state.customers.length ? state.customers : (state.customers = (await api('/api/admin/customers')).customers || []);
    if (need.project) out.projects = state.projects && state.projects.length ? state.projects : (state.projects = (await api('/api/admin/projects')).projects || []);
    if (need.user) out.users = (await api('/api/admin/users')).users.map(u => u.email);
    if (need.crew) out.employees = ((await api('/api/admin/employees')).employees || []).filter(e => e.active !== 0);
    return out;
  }
  async function openForm({ title, sub, defs, values = {}, submit, after, extraFooter }) {
    const need = { customer: defs.some(d => d.type === 'customer'), project: defs.some(d => d.type === 'project'), user: defs.some(d => d.type === 'user'), crew: defs.some(d => d.type === 'crew') };
    let r = {}; try { r = await refs(need); } catch { /* lists optional */ }
    const v = k => values[k] == null ? '' : values[k];
    const opt = (list, cur, lab) => list.map(o => { const [val, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(val)}"${String(val) === String(cur) ? ' selected' : ''}>${esc(lab ? lab(l) : l)}</option>`; }).join('');
    const field = (d, i) => {
      const id = 'ff' + i, wide = d.wide || ['textarea', 'checkbox', 'file'].includes(d.type) ? ' wide' : '';
      let ctl;
      if (d.type === 'textarea') ctl = `<textarea id="${id}" name="${esc(d.name)}">${esc(v(d.name))}</textarea>`;
      else if (d.type === 'select') ctl = `<select id="${id}" name="${esc(d.name)}">${opt(d.options, v(d.name))}</select>`;
      else if (d.type === 'customer') ctl = `<select id="${id}" name="${esc(d.name)}"><option value="">None</option>${opt((r.customers || []).map(c => [c.id, c.company || c.name || c.email]), v(d.name))}</select>`;
      else if (d.type === 'project') ctl = `<select id="${id}" name="${esc(d.name)}"><option value="">None</option>${opt((r.projects || []).map(p => [p.id, p.name || p.customer_name]), v(d.name))}</select>`;
      else if (d.type === 'user') ctl = `<select id="${id}" name="${esc(d.name)}"><option value="">Unassigned</option>${opt(r.users || [], v(d.name))}</select>`;
      else if (d.type === 'crew') { const picked = (values[d.name] || []).map(String); ctl = `<select id="${id}" name="${esc(d.name)}" multiple size="${Math.min(6, Math.max(3, (r.employees || []).length))}">${(r.employees || []).map(e => `<option value="${e.id}"${picked.includes(String(e.id)) ? ' selected' : ''}>${esc(e.name)}${e.role ? ' · ' + esc(e.role) : ''}</option>`).join('')}</select>`; }
      else if (d.type === 'checkbox') return `<div class="f wide"><label class="chk"><input type="checkbox" id="${id}" name="${esc(d.name)}" value="1"${values[d.name] ? ' checked' : ''}> ${esc(d.label)}</label>${d.hint ? `<span class="hint">${esc(d.hint)}</span>` : ''}</div>`;
      else if (d.type === 'file') ctl = `<input id="${id}" name="${esc(d.name)}" type="file"${d.single ? '' : ' multiple'} accept="${d.accept || '.pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.zip'}">`;
      else ctl = `<input id="${id}" name="${esc(d.name)}" type="${d.type === 'number' ? 'text" inputmode="decimal' : d.type || 'text'}" value="${esc(v(d.name))}"${d.placeholder ? ` placeholder="${esc(d.placeholder)}"` : ''}>`;
      return `<div class="f${wide}"><label for="${id}">${esc(d.label)}</label>${ctl}${d.hint ? `<span class="hint">${esc(d.hint)}</span>` : ''}</div>`;
    };
    openDrawer({ title, sub: sub || '', body: `<form id="genForm" class="grid" novalidate>${defs.map(field).join('')}</form><div id="genExtra"></div><p class="msg" id="genMsg" role="status"></p>`,
      footer: `<button class="btn" id="genSave">Save</button>${extraFooter || ''}` });
    $('#genSave').onclick = async () => {
      const saveBtn = $('#genSave'); if (saveBtn.disabled) return; saveBtn.disabled = true; // one click, one save
      const f = $('#genForm'), body = {};
      for (const d of defs) { const el = f.elements[d.name]; if (!el) continue; body[d.name] = d.type === 'checkbox' ? el.checked : d.type === 'file' ? el.files : d.type === 'crew' ? [...el.selectedOptions].map(o => Number(o.value)) : el.value; }
      try { const res = await submit(body); closeDrawer(); if (after) after(res); }
      catch (err) { saveBtn.disabled = false; $('#genMsg').className = 'msg err'; $('#genMsg').textContent = err.message; }
    };
    return $('#genForm');
  }
  const KT_ICONS = [['overview', 'blue'], ['check', 'green'], ['money', 'navy'], ['clock', 'amber'], ['reports', 'teal'], ['leads', 'purple']];
  const kpiTiles = (el, tiles) => { const box = $(el); box.classList.add('kpis6'); box.classList.remove('small'); box.innerHTML = tiles.map((t, i) => { const [ico, tone] = t.alert ? ['issues', 'red'] : KT_ICONS[i % KT_ICONS.length];
    return `<div class="kpi ktile${t.alert ? ' alert' : ''}"><span class="chip ${tone}">${ic(ico)}</span><div style="min-width:0"><span>${esc(t.label)}</span><b>${esc(t.value)}</b>${t.sub ? `<small class="flat">${esc(t.sub)}</small>` : ''}</div></div>`; }).join(''); };

  // ---------- Global search ----------
  let gTimer = null;
  $('#gSearch').addEventListener('input', () => { clearTimeout(gTimer); gTimer = setTimeout(runSearch, 200); });
  $('#gSearch').addEventListener('keydown', e => { if (e.key === 'Escape') { $('#gResults').hidden = true; } if (e.key === 'ArrowDown') { const b = $('#gResults button'); if (b) { e.preventDefault(); b.focus(); } } });
  document.addEventListener('click', e => { if (!e.target.closest('.gsearch')) $('#gResults').hidden = true; });
  async function runSearch() {
    const q = $('#gSearch').value.trim(), box = $('#gResults');
    if (q.length < 2) { box.hidden = true; return; }
    let r; try { r = await api('/api/admin/search?q=' + encodeURIComponent(q)); } catch { return; }
    box.hidden = false;
    box.innerHTML = r.results.length ? r.results.map((x, i) => `<button type="button" data-g="${i}"><b>${esc(x.title || '(no name)')}</b><small>${esc(x.sub)}</small></button>`).join('') : '<p class="empty" style="padding:12px">Nothing found.</p>';
    $$('#gResults [data-g]').forEach(b => b.onclick = async () => {
      const x = r.results[Number(b.dataset.g)]; box.hidden = true; $('#gSearch').value = '';
      if (x.type === 'lead') { go('leads'); openLead(x.id); }
      else if (x.type === 'customer') openCustomerPage(x.id);
      else if (x.type === 'estimate') { go('proposals'); openEstimate(x.id); }
      else if (x.type === 'project') { go('projects'); openRecord('projects', x.id); }
      else if (x.type === 'invoice') { go('invoices'); openRecord('invoices', x.id); }
      else if (x.type === 'issue') { go('issues'); setTimeout(() => { const it = issState.issues.find(i => i.id === x.id); if (it) openIssue(it, null); }, 600); }
      else if (x.type === 'document') go('documents');
      else if (x.type === 'call') go('calls');
    });
  }

  // ---------- Manual lead ----------
  function newLead() {
    openForm({ title: 'New lead', sub: 'For calls, walk-ins and referrals', defs: [
      { name: 'origin', label: 'How did this lead come in?', type: 'select', options: [['manual', 'Added by our team (we are reaching out)'], ['import', 'Bulk list for staff to call'], ['inbound_call', 'They called us'], ['website', 'Website form'], ['portal', 'Client portal'], ['api', 'Partner or API']] },
      { name: 'kind', label: 'Type', type: 'select', options: [['bid', 'Bid request'], ['inquiry', 'General inquiry']] },
      { name: 'source', label: 'Source (when added by our team)', type: 'select', options: ['Other', 'Referral', 'Walk-in', 'Email', 'Bid invitation'] },
      { name: 'contact_name', label: 'Contact name' }, { name: 'company', label: 'Company' },
      { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone', type: 'tel' },
      { name: 'project_name', label: 'Project / property' }, { name: 'service', label: 'Service needed' },
      { name: 'square_footage', label: 'Square footage', type: 'number' }, { name: 'bid_due_date', label: 'Bid due date', type: 'date' },
      { name: 'address', label: 'Address', wide: true }, { name: 'details', label: 'Details', type: 'textarea' }],
      submit: b => api('/api/admin/leads', { method: 'POST', json: b }),
      after: res => { toast('Lead added'); go('leads'); openLead(res.id); } });
  }

  // ---------- Calls ----------
  const callState = { calls: [], options: null };
  $('#callsAdd').addEventListener('click', () => logCall());
  $('#callSearch').addEventListener('input', () => renderCalls());
  $('#callFollow').addEventListener('change', () => { savePref('calls_filters', { follow: $('#callFollow').checked, vm: !!($('#callVm') && $('#callVm').checked) }); renderCalls(); });
  if ($('#callVm')) $('#callVm').addEventListener('change', () => { savePref('calls_filters', { follow: $('#callFollow').checked, vm: $('#callVm').checked }); renderCalls(); });
  const handlingOf = c => c.handling || (c.source === 'Browser' ? 'Browser' : c.outcome === 'Voicemail' ? 'Voicemail' : ['Twilio', 'Click-to-call'].includes(c.source) ? 'Human' : 'Manual');
  async function loadCalls() {
    if (!document.getElementById('dialPadBtn')) { const h = document.querySelector('#v-calls .pagehead'); if (h) { const btn = document.createElement('button'); btn.className = 'btn'; btn.id = 'dialPadBtn'; btn.type = 'button'; btn.textContent = '📞 Call a number'; btn.onclick = () => openDialPad(); const wrap = h.querySelector('.headact') || h; wrap.appendChild(btn); } }
    const r = await api('/api/admin/calls'); Object.assign(callState, r);
    try { callState.cc = await api('/api/admin/calls-center'); } catch { callState.cc = null; }
    const qc = (callState.cc && callState.cc.queue_counts) || {};
    let cs = {}; try { cs = await api('/api/admin/communications-summary?days=1'); } catch { cs = {}; }
    kpiTiles('#callsKpis', [{ label: 'Live queue', value: qc['Missed / callbacks'] || 0, alert: (qc['Missed / callbacks'] || 0) > 0 }, { label: "Today's calls", value: r.today.total }, { label: 'Customer calls', value: qc['Existing customer'] || 0 }, { label: 'Lead calls', value: (qc['New lead'] || 0) + (qc['Returning lead'] || 0) }, { label: 'New texts', value: cs.texts_in || 0 }, { label: 'Voicemails', value: cs.voicemails || 0, alert: (cs.voicemails || 0) > 0 }]);
    const callFilter = (follow, vm) => { $('#callFollow').checked = follow; $('#callVm').checked = vm; renderCalls(); };
    wireTiles('#callsKpis', { 'Live queue': () => { callState.queue = 'Missed / callbacks'; renderCalls(); }, "Today's calls": () => { callState.tab = 'all'; callState.queue = 'All'; renderCalls(); }, 'Customer calls': () => { callState.queue = 'Existing customer'; renderCalls(); }, 'Lead calls': () => { callState.queue = 'New lead'; renderCalls(); }, 'New texts': () => go('clientmsgs'), 'Voicemails': () => { callState.queue = 'All'; $('#callFollow').checked = false; $('#callVm').checked = true; renderCalls(); } });
    const setTab = id => ['ccTabQueue', 'ccTabAll', 'ccTabVm', 'ccTabHist'].forEach(k => { const b = $('#' + k); if (b) b.classList.toggle('on', k === id); });
    $('#ccTabQueue').onclick = () => { setTab('ccTabQueue'); callState.tab = 'queue'; callState.queue = 'All';$('#callFollow').checked = true; $('#callVm').checked = false; renderCalls(); };
    $('#ccTabAll').onclick = () => { setTab('ccTabAll'); callState.tab = 'all'; callState.queue = 'All';$('#callFollow').checked = false; $('#callVm').checked = false; renderCalls(); };
    $('#ccTabSms').onclick = () => go('clientmsgs');
    $('#ccTabVm').onclick = () => { setTab('ccTabVm'); callState.queue = 'All'; $('#callFollow').checked = false; $('#callVm').checked = true; renderCalls(); };
    $('#ccTabHist').onclick = () => { setTab('ccTabHist'); callState.queue = 'All'; $('#callFollow').checked = false; $('#callVm').checked = false; renderCalls(); };
    $('#navCalls').hidden = !r.follow_ups_due; $('#navCalls').textContent = r.follow_ups_due;
    renderCalls();
    refreshLiveCalls();
    if (!callsPanelTimer) callsPanelTimer = setInterval(() => { const v = document.getElementById('v-calls'); if (v && v.offsetParent !== null) refreshLiveCalls(); }, 4000);
    api('/api/admin/calls-intel').then(x => { const el = $('#callsIntel'); if (!el) return;
      el.innerHTML = `<div class="st"><span>Phone capture</span><b style="font-size:15px;color:${x.connected ? '#17904c' : '#a06a00'}">${x.connected ? 'Connected (Twilio)' : 'Not connected'}</b><small>${x.connected ? (x.forwarding ? 'calls ring your phone, log automatically' : 'calls go to voicemail, log automatically') : 'calls are logged by hand'}</small>${x.connected ? '' : `<small style="word-break:break-all">Twilio voice URL: ${esc(x.voice_url || '')}</small>`}</div>
        ${x.receptionist ? `<div class="st" style="cursor:pointer" data-go-settings title="Change in Settings → Phone"><span>AI receptionist</span><b style="font-size:15px;color:${x.receptionist.answering_now ? '#17904c' : '#a06a00'}">${x.receptionist.mode === 'off' ? 'Off' : !x.receptionist.key ? 'Needs AI key' : x.receptionist.answering_now ? 'On' : 'Waiting (business hours)'}</b><small>${esc({ off: 'people and voicemail only', no_answer: 'answers when no one picks up', after_hours: 'answers after hours', always: 'answers every call first' }[x.receptionist.mode] || '')}</small></div>` : ''}        <div class="st"><span>Last 30 days</span><b>${x.total_30}</b><small>${x.missed_30} missed</small></div>${x.by_intent.slice(0, 3).map(i => `<div class="st"><span>${esc(i.k)}</span><b>${i.n}</b><small>calls (AI)</small></div>`).join('')}
        <div class="st"><span>Hot leads (score 70+)</span><b>${x.hot_leads.length}</b><small>${x.hot_leads.slice(0, 2).map(h => esc(h.company || h.contact_name || '')).join(', ')}</small></div>`; el.querySelectorAll('[data-go-settings]').forEach(b => b.onclick = () => { location.hash = '#settings'; }); }).catch(() => {});
  }
  // Live calls the system is placing: see them, listen in, take over, hand back to the AI, or end. Owner and manager only.
  let callsPanelTimer = null, callsPanelBusy = false;
  const LIVE_ACTIONS = { listen: 'Listen', 'take-over': 'Take over', accept: 'Accept takeover', 'hand-back': 'Hand back to AI', end: 'End call' };
  async function refreshLiveCalls() {
    const host = document.getElementById('callsKpis'); if (!host) return;
    let el = document.getElementById('liveCalls');
    if (!el) { el = document.createElement('div'); el.id = 'liveCalls'; el.className = 'card'; el.style.margin = '6px 0 10px'; el.hidden = true; host.parentNode.insertBefore(el, host); el.onclick = async e => { const pick = e.target.closest('[data-pick]'); if (pick) { liveSelected = pick.dataset.pick; liveDraft = ''; liveWhisperOpen = false; renderLive(); return; } const tab = e.target.closest('[data-ltab]'); if (tab) { liveTab = tab.dataset.ltab; renderLive(); return; } const f = e.target.closest('[data-lfilter]'); if (f) { liveFilter = f.dataset.lfilter; renderLive(); return; } if (e.target.closest('[data-lsearch]')) { liveSearchOpen = !liveSearchOpen; if (!liveSearchOpen) liveSearch = ''; renderLive(); return; } if (e.target.closest('[data-whisper-open]')) { liveWhisperOpen = !liveWhisperOpen; renderLive(); return; }
    const ws = e.target.closest('[data-whisper-send]'); if (ws) { const text = liveDraft.trim(); if (!text) { toast('Type a note for the AI first.'); return; } ws.disabled = true; try { await api('/api/admin/calls/live/' + encodeURIComponent(ws.dataset.sid) + '/whisper', { method: 'POST', json: { text } }); liveDraft = ''; toast('Note sent. The AI will use it on its next reply.'); } catch (err) { toast(err.message || 'Could not send the note'); } renderLive(); return; }
    const btn = e.target.closest('[data-live]'); if (!btn) return; const act = btn.dataset.live; if (act === 'end' && !confirm('End this call for both the customer and your phone?')) return; btn.disabled = true; try { await api('/api/admin/calls/live/' + encodeURIComponent(btn.dataset.sid) + '/' + act, { method: 'POST', json: {} }); toast(LIVE_ACTIONS[act] + ': done'); } catch (err) { toast(err.message || 'Could not do that'); } refreshLiveCalls(); }; }
    if (callsPanelBusy) return;
    callsPanelBusy = true;
    let list = [];
    try { const j = await api('/api/admin/calls/live'); list = j.calls || []; liveStats = j.stats || {}; }
    catch { el.hidden = true; clearInterval(callsPanelTimer); callsPanelTimer = null; return; }
    finally { callsPanelBusy = false; }
    el.hidden = false;
    liveCallRows = list;
    renderLive();
  }
  // ---- Global live-call card: shown on every admin screen except the Calls screen (which already lists them). ----
  // Owner and manager only: the server answers 403 to anyone else, and the card then stops asking.
  // Same data and rules as the Calls screen; awareness only, it never answers or places a call by itself.
  let liveCardTimer = null, liveCardOff = false, liveCardRows = [], liveCardEnded = new Map(), liveCardSeen = new Map(), liveCardDismissed = new Set();
  const LIVE_CARD_MS = 4000, LIVE_CARD_ENDED_MS = 30000;
  const liveCardWho = c => c.company || c.contact_name || fmtNum(c.phone);
  const liveCardKind = c => c.ai_status || c.reason ? 'AI call' : c.direction === 'Inbound' ? 'Incoming call' : c.source === 'Automatic callback' ? 'Automatic callback' : c.source === 'Vendor outreach' ? 'Vendor call' : c.source === 'Click-to-call' ? 'Your call' : 'Call';
  function liveCardButtons(c) {
    const listening = c.monitor_state === 'listening', onLine = c.monitor_state === 'live', waiting = c.handoff_status === 'waiting';
    const sid = esc(c.provider_sid);
    return `<button type="button" class="btn small ghost" data-lcard="open" data-sid="${sid}">Open call</button>` +
      `<button type="button" class="btn small ghost" data-lcard="listen" data-sid="${sid}" ${listening || onLine || waiting || !device ? 'disabled title="' + (waiting ? 'This caller is on hold. Accept the takeover first.' : !device ? 'Turn the browser phone on first (Phone chip).' : 'Already listening or with you.') + '"' : ''}>Listen</button>` +
      `<button type="button" class="btn small" data-lcard="take-over" data-sid="${sid}" ${listening ? '' : 'disabled title="Listen first, then take over"'}>Take over</button>` +
      (waiting && device ? `<button type="button" class="btn small" data-lcard="accept" data-sid="${sid}">Accept takeover</button>` : '');
  }
  function paintLiveCard() {
    let el = document.getElementById('liveCallCard');
    if (!el) {
      el = document.createElement('div'); el.id = 'liveCallCard'; el.setAttribute('role', 'region'); el.setAttribute('aria-label', 'Live calls');
      el.style.cssText = 'position:fixed;right:18px;top:64px;z-index:9990;width:320px;max-height:70vh;overflow:auto;background:#fff;border:1px solid #d6dee8;border-radius:14px;box-shadow:0 10px 30px rgba(15,38,66,.18);padding:10px 12px;font:14px/1.4 inherit;display:none';
      el.onclick = async e => {
        const b = e.target.closest('[data-lcard]'); if (!b) return;
        const act = b.dataset.lcard, sid = b.dataset.sid;
        if (act === 'open') { liveSelected = sid; go('calls'); return; }
        b.disabled = true;
        try { await api('/api/admin/calls/live/' + encodeURIComponent(sid) + '/' + act, { method: 'POST', json: {} }); toast(LIVE_ACTIONS[act] + ': done'); }
        catch (err) { toast(err.message || 'Could not do that'); }
        refreshLiveCard();
      };
      document.body.appendChild(el);
    }
    const now = Date.now();
    liveCardEnded.forEach((v, k) => { if (now - v.at > LIVE_CARD_ENDED_MS) liveCardEnded.delete(k); });
    const shown = liveCardRows.filter(c => !liveCardDismissed.has(c.provider_sid));
    const live = shown.map(c => `<div style="border-top:1px solid #eef2f6;padding:8px 0">
        <div><b>${esc(liveCardWho(c))}</b> <span class="muted">${esc(liveCardKind(c))}</span></div>
        <div class="muted" style="font-size:12px">${esc(c.mode || 'Connecting')}${c.phone ? ' · ' + esc(fmtNum(c.phone)) : ''}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${liveCardButtons(c)}</div></div>`).join('');
    const ended = [...liveCardEnded.values()].map(v => `<div class="muted" style="font-size:12px;border-top:1px solid #eef2f6;padding:6px 0">Call ended: ${esc(v.label)}</div>`).join('');
    el.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><b>${shown.length ? 'Live calls (' + shown.length + ')' : 'Calls'}</b><button type="button" class="btn small ghost" data-lcard-hide aria-label="Hide">×</button></div>${live}${ended}`;
    el.querySelector('[data-lcard-hide]').onclick = () => { liveCardRows.forEach(c => liveCardDismissed.add(c.provider_sid)); liveCardEnded.clear(); paintLiveCard(); };
    el.style.display = (shown.length || liveCardEnded.size) && state.view !== 'calls' && !signedOut ? 'block' : 'none';
  }
  async function refreshLiveCard() {
    if (liveCardOff || signedOut || !token || document.hidden || state.view === 'calls') { paintLiveCard(); return; }
    let j;
    try { j = await api('/api/admin/calls/live'); }
    catch (err) { if (/only the owner or a manager/i.test(err.message || '')) { liveCardOff = true; liveCardRows = []; paintLiveCard(); } return; }
    const rows = j.calls || [], nowIds = new Set(rows.map(c => c.provider_sid));
    liveCardSeen.forEach((v, sid) => { if (!nowIds.has(sid)) liveCardEnded.set(sid, { label: v.label, at: Date.now() }); });
    liveCardSeen = new Map(rows.map(c => [c.provider_sid, { label: liveCardWho(c) }]));
    liveCardRows = rows;
    paintLiveCard();
  }
  function startLiveCard() {
    if (liveCardTimer) return;
    refreshLiveCard();
    liveCardTimer = setInterval(() => { refreshLiveCard(); }, LIVE_CARD_MS);
  }
  // ---- Live monitoring screen: laid out to match the approved markup. Every value comes from the live data; nothing is invented. ----
  let liveCallRows = [], liveStats = {}, liveSelected = null, liveTab = 'tx', liveFilter = 'all', liveSearch = '', liveSearchOpen = false, liveWhisperOpen = false, liveDraft = '', liveAudit = { sid: null, at: 0, events: null };
  const LIVE_AI_MODES = ['AI talking', 'Back with AI', 'AI could not answer'], LIVE_HUMAN_MODES = ['With you', 'With a person', 'Listening', 'Joining', 'In call'];
  const LIVE_CSS = '.lc-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.lc-head h3{margin:0;font-size:20px}.lc-live{background:#e7f6ec;color:#067647;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}.lc-sub{color:#667085;font-size:13px;margin:2px 0 12px}' +
    '.lc-kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin-bottom:12px}@media(max-width:1200px){.lc-kpis{grid-template-columns:repeat(3,minmax(0,1fr))}}' +
    '.lc-kpi{border:1px solid #e3e8ef;border-radius:12px;padding:10px 12px;display:flex;gap:10px;align-items:center;background:#fff;min-width:0}.lc-kpi .lc-ico{width:34px;height:34px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:#eef2f7;color:#344054;flex:none}.lc-kpi b{display:block;font-size:22px;line-height:1.15}.lc-kpi small{color:#667085;display:block}.lc-kpi .lc-note{font-size:11px;color:#98a2b3}' +
    '.lc-kpi.green{background:#ecfdf3;border-color:#abefc6}.lc-kpi.green .lc-ico{background:#d1fadf;color:#067647}.lc-kpi.red{background:#fff4f4;border-color:#fecdca}.lc-kpi.red b,.lc-kpi.red small{color:#b42318}.lc-kpi.red .lc-ico{background:#fee4e2;color:#b42318}' +
    '.lc-grid{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1.35fr) minmax(0,.9fr);gap:12px;align-items:start}@media(max-width:1100px){.lc-grid{grid-template-columns:1fr}}' +
    '.lc-panel{border:1px solid #e3e8ef;border-radius:12px;padding:12px;background:#fff;min-width:0}.lc-listhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}.lc-listhead b{font-size:16px;margin-right:auto}' +
    '.lc-pills{display:flex;gap:4px;flex-wrap:wrap}.lc-pills button,.lc-ibtn{border:1px solid #d0d5dd;background:#fff;border-radius:8px;padding:4px 10px;font-size:12px;cursor:pointer;color:#344054}.lc-pills button.on{background:#1d4ed8;border-color:#1d4ed8;color:#fff}.lc-ibtn{padding:5px 7px;line-height:0}' +
    '.lc-search{width:100%;box-sizing:border-box;margin-bottom:8px;padding:7px 9px;border:1px solid #d0d5dd;border-radius:8px}' +
    '.lc-colhead,.lc-row{display:grid;grid-template-columns:1.15fr 1.05fr 1.3fr .6fr;gap:6px;align-items:center;font-size:13px}.lc-colhead{color:#667085;font-size:12px;padding:6px 8px;background:#f8fafc;border-radius:6px}' +
    '.lc-row{padding:9px 8px;border:1px solid transparent;border-radius:10px;cursor:pointer;margin-top:4px}.lc-row:hover{background:#f5f8fc}.lc-row.sel{background:#eef4ff;border-color:#b2ccff}.lc-row.alert{background:#fff4f4;border-color:#fecdca}.lc-row.alert.sel{background:#fde8e6;border-color:#f04438}.lc-row>div{min-width:0}' +
    '.lc-chip{display:inline-block;font-size:11px;line-height:1.3;border-radius:6px;padding:2px 6px;white-space:normal;text-align:center;border:1px solid transparent}.lc-chip.in{background:#eef4ff;color:#1d4ed8;border-color:#c7d7fe}.lc-chip.out{background:#f4ebff;color:#6941c6;border-color:#d6bbfb}.lc-chip.test{background:#f2f4f7;color:#344054;border-color:#d0d5dd}' +
    '.lc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:middle}.lc-sub2{color:#667085;font-size:12px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.lc-empty{color:#667085;font-size:13px;padding:14px 8px}' +
    '.lc-dark{background:#0f172a;color:#e5e7eb;border-radius:12px;padding:12px 14px}.lc-dhead{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}.lc-badge{background:#d92d20;color:#fff;border-radius:6px;padding:2px 8px;font-size:11px;font-weight:700;letter-spacing:.04em}.lc-name{color:#fff;font-size:16px}.lc-timer{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;color:#fff}' +
    '.lc-audio{background:#0f172a;border:1px solid #1e293b;color:#cbd5e1;border-radius:12px;padding:10px 14px;margin-top:10px;font-size:13px}.lc-audio .lc-ah{display:flex;justify-content:space-between;align-items:center;color:#fff;font-weight:600}' +
    '.lc-ctrls{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:12px 0 8px}.lc-ctrl{border:1px solid #d0d5dd;background:#fff;border-radius:12px;padding:14px 8px;text-align:center;cursor:pointer;color:#1d2433;font:inherit}.lc-ctrl b{display:block;font-size:15px}.lc-ctrl small{color:#667085}.lc-ctrl:disabled{opacity:.55;cursor:not-allowed}' +
    '.lc-ctrl.on{border-color:#abefc6;background:#ecfdf3}.lc-ctrl.takeover{background:#d92d20;border-color:#d92d20;color:#fff}.lc-ctrl.takeover small{color:#ffe4e2}.lc-acts{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}' +
    '.lc-reason{background:#fff4f4;border:1px solid #fecdca;color:#b42318;border-radius:10px;padding:10px 12px;margin:8px 0;font-size:13px}.lc-reason b{display:block}' +
    '.lc-tabs{display:flex;gap:2px;border-bottom:1px solid #e3e8ef;margin:12px 0 8px;flex-wrap:wrap}.lc-tabs button{border:0;background:none;padding:8px 12px;font-size:13px;color:#667085;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}.lc-tabs button.on{color:#1d4ed8;border-bottom-color:#1d4ed8;font-weight:600}' +
    '.lc-tx{max-height:300px;overflow:auto;font-size:13px}.lc-line{display:grid;grid-template-columns:auto auto 1fr;gap:8px;align-items:start;padding:7px 0;border-bottom:1px solid #f2f4f7}.lc-tag{border-radius:6px;padding:2px 8px;font-size:12px;font-weight:600;white-space:nowrap}.lc-tag.ai{background:#e7f6ec;color:#067647}.lc-tag.cust{background:#eef4ff;color:#1d4ed8}.lc-tag.bc{background:#f2f4f7;color:#344054}.lc-tag.sys{background:#fff;color:#b42318;border:1px solid #fecdca}.lc-time{color:#667085;font-size:12px;white-space:nowrap;padding-top:2px}' +
    '.lc-accept{background:#1e8e3e;color:#fff;border:0;border-radius:10px;padding:12px;font-weight:600;cursor:pointer;width:100%;margin-top:12px;display:flex;justify-content:center;gap:8px;align-items:center;font:inherit}.lc-accept:disabled{background:#98a2b3;cursor:not-allowed}' +
    '.lc-fact{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-bottom:1px solid #f2f4f7}.lc-fact small{display:block;color:#667085}.lc-fact .lc-ico{color:#344054;margin-top:2px}.lc-sec{font-weight:600;margin:12px 0 4px;display:flex;gap:6px;align-items:center}' +
    '.lc-checks{list-style:none;margin:0;padding:0;font-size:13px}.lc-checks li{margin:4px 0}.lc-checks li::before{content:"\\2713  ";color:#1e8e3e;font-weight:700}.lc-bul{margin:0;padding-left:18px;font-size:13px}.lc-bul li{margin:3px 0}.lc-whisper{border:1px dashed #98a2b3;border-radius:10px;padding:10px;margin-bottom:8px;background:#f8fafc}.lc-whisper textarea{width:100%;box-sizing:border-box;border:1px solid #d0d5dd;border-radius:8px;padding:7px;font:inherit;font-size:13px}.lc-wlabel{font-size:12px;color:#667085;margin-bottom:6px}.lc-foot{color:#667085;font-size:12px;margin-top:10px}';
  const LIVE_ICON = {
    phone: 'M22 16.9v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z',
    bot: 'M12 8V4H8M5 8h14v11H5zM9 13h.01M15 13h.01',
    user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    alert: 'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
    check: 'M22 11.1V12a10 10 0 1 1-5.9-9.1M22 4L12 14l-3-3',
    bars: 'M18 20V10M12 20V4M6 20v-6',
    headphones: 'M3 18v-6a9 9 0 0 1 18 0v6M21 19a2 2 0 0 1-2 2h-1v-7h3zM3 19a2 2 0 0 0 2 2h1v-7H3z',
    chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    clip: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2M9 2h6v4H9z',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
    chevron: 'M9 18l6-6-6-6',
    pin: 'M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 0 1 18 0z M12 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'
  };
  const liveIco = (n, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:none"><path d="${LIVE_ICON[n]}"/></svg>`;
  const liveIsWaiting = c => c.handoff_status === 'waiting' || c.mode === 'Takeover requested';
  const liveIsAi = c => !liveIsWaiting(c) && LIVE_AI_MODES.includes(c.mode);
  const liveIsHuman = c => !liveIsWaiting(c) && (LIVE_HUMAN_MODES.includes(c.mode) || c.handoff_status === 'accepting' || c.handoff_status === 'accepted');
  const liveSourceLabel = c => ({ 'Twilio': 'Inbound (Phone)', 'Automatic callback': 'Outbound (Callback)', 'Vendor outreach': 'Outbound (Prospect)', 'Click-to-call': 'Outbound (Direct)', 'Browser': 'Outbound (Direct)', 'Test call': 'Test call' })[c.source] || c.source || 'Unknown';
  const liveChip = c => { const cls = c.source === 'Test call' ? 'test' : c.direction === 'Inbound' ? 'in' : 'out'; return `<span class="lc-chip ${cls}">${esc(liveSourceLabel(c))}</span>`; };
  const liveStatus = c => {
    if (liveIsWaiting(c)) return ['Takeover Requested', '#d92d20'];
    switch (c.mode) {
      case 'AI talking': return ['AI Speaking', '#1e8e3e'];
      case 'Back with AI': return ['AI Handling', '#1e8e3e'];
      case 'AI could not answer': return ['AI could not answer', '#d92d20'];
      case 'Listening': return ['Staff Listening', '#b06d00'];
      case 'With you': case 'With a person': return ['Human Connected', '#1d4ed8'];
      case 'Joining': return ['Joining…', '#b06d00'];
      case 'Ringing': return ['Ringing…', '#667085'];
      default: return [c.mode || 'Connecting…', '#667085'];
    }
  };
  const liveClock = iso => { const t = new Date(iso).getTime(); if (!Number.isFinite(t)) return '--:--'; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
  const liveTime = iso => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : ''; };
  const liveName = c => c.company || c.contact_name || 'Unknown caller';
  const liveIntent = c => (c.purpose && c.purpose !== 'Other' ? c.purpose : ((c.collected || {}).intent || '—'));
  const liveLabel = k => { const t = String(k).replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
  const liveActivity = c => { if (liveIsWaiting(c)) return c.handoff || 'Caller asked for a person'; const r = (c.recent || []).slice(-1)[0]; return r ? String(r.text).slice(0, 70) : ''; };
  const liveAudioText = c => {
    if (liveIsWaiting(c)) return { side: 'Caller on hold', text: 'The AI is holding the caller. Accept the takeover to join the call.' };
    switch (c.mode) {
      case 'Listening': return { side: 'Listening only', text: 'You can hear the caller. The caller cannot hear you.' };
      case 'With you': case 'With a person': return { side: 'Both sides', text: 'You are on the call with the caller.' };
      case 'Joining': return { side: 'Joining', text: 'Connecting you to the caller.' };
      case 'Ringing': return { side: 'Ringing', text: 'Audio starts when the call connects.' };
      default: return { side: 'AI handling', text: 'The AI is on the call. Listen to hear it, or take over.' };
    }
  };
  async function liveLogFor(sid) {
    if (liveAudit.sid === sid && Date.now() - liveAudit.at < 8000) return liveAudit.events;
    try { const j = await api('/api/admin/calls/live/' + encodeURIComponent(sid) + '/log'); liveAudit = { sid, at: Date.now(), events: j.events || [] }; }
    catch { liveAudit = { sid, at: Date.now(), events: null }; }
    return liveAudit.events;
  }
  function renderLive() {
    const el = document.getElementById('liveCalls'); if (!el) return;
    // The screen refreshes every few seconds; keep the search box's focus and caret through each refresh.
    const focusId = document.activeElement && (document.activeElement.id === 'lcSearch' || document.activeElement.id === 'lcWhisper') ? document.activeElement.id : null;
    const caret = focusId ? document.activeElement.selectionStart : 0;
    if (!document.getElementById('lcStyle')) { const st = document.createElement('style'); st.id = 'lcStyle'; st.textContent = LIVE_CSS; document.head.appendChild(st); }
    const all = liveCallRows, st = liveStats || {};
    const waitingAll = all.filter(liveIsWaiting);
    if (!all.some(c => c.provider_sid === liveSelected)) liveSelected = ((waitingAll[0] || all[0]) || {}).provider_sid || null;
    const sel = all.find(c => c.provider_sid === liveSelected) || null;
    const q = liveSearch.trim().toLowerCase();
    const shown = all.filter(c => {
      if (liveFilter === 'ai' && !liveIsAi(c)) return false;
      if (liveFilter === 'human' && !liveIsHuman(c)) return false;
      if (liveFilter === 'esc' && !liveIsWaiting(c)) return false;
      return !q || [c.company, c.contact_name, c.phone].some(v => String(v || '').toLowerCase().includes(q));
    }).sort((a, b) => (liveIsWaiting(b) - liveIsWaiting(a)));
    const rate = st.ai_finished_today ? Math.round(100 * st.ai_resolved_today / st.ai_finished_today) + '%' : '—';
    const rateNote = st.ai_finished_today ? `${st.ai_resolved_today} of ${st.ai_finished_today} finished AI calls today` : 'No finished AI calls today';
    const tile = (cls, icon, label, value, note) => `<div class="lc-kpi ${cls || ''}"><span class="lc-ico">${liveIco(icon, 18)}</span><div><small>${esc(label)}</small><b>${esc(String(value))}</b>${note ? `<span class="lc-note">${esc(note)}</span>` : ''}</div></div>`;
    const kpis = `<div class="lc-kpis">${tile('green', 'phone', 'Active Calls', all.length)}${tile('', 'bot', 'AI-Handled', all.filter(liveIsAi).length)}${tile('', 'user', 'Human-Handled', all.filter(liveIsHuman).length)}${tile(waitingAll.length ? 'red' : '', 'alert', 'Takeover Requested', waitingAll.length)}${tile('', 'check', 'Completed (Today)', st.completed_today || 0)}${tile('', 'bars', 'AI Resolution Rate', rate, rateNote)}</div>`;
    const pills = [['all', 'All'], ['ai', 'AI'], ['human', 'Human'], ['esc', 'Escalations']].map(([k, t]) => `<button type="button" data-lfilter="${k}" class="${liveFilter === k ? 'on' : ''}">${t}</button>`).join('');
    const rows = shown.map(c => {
      const [lbl, col] = liveStatus(c);
      return `<div class="lc-row${c.provider_sid === liveSelected ? ' sel' : ''}${liveIsWaiting(c) ? ' alert' : ''}" data-pick="${esc(c.provider_sid)}" role="button" tabindex="0">
        <div><b>${esc(liveName(c))}</b><div class="lc-sub2">${esc(c.phone || '')}</div></div>
        <div>${liveChip(c)}</div>
        <div><div style="color:${col};font-weight:600"><span class="lc-dot" style="background:${col}"></span>${esc(lbl)}</div><div class="lc-sub2">${esc(liveActivity(c))}</div></div>
        <div style="display:flex;justify-content:space-between;align-items:center">${liveClock(c.created_at)}${liveIco('chevron', 14)}</div></div>`;
    }).join('');
    const list = `<div class="lc-panel"><div class="lc-listhead"><b>Live Calls (${all.length})</b><span class="lc-pills">${pills}</span><button type="button" class="lc-ibtn" data-lsearch aria-label="Search calls">${liveIco('search', 15)}</button></div>
      ${liveSearchOpen ? `<input id="lcSearch" class="lc-search" value="${esc(liveSearch)}" placeholder="Search by name, company or number">` : ''}
      <div class="lc-colhead"><span>Caller / Number</span><span>Source</span><span>Status / AI Activity</span><span>Duration</span></div>
      ${rows || `<div class="lc-empty">${all.length ? 'No calls match this filter.' : 'No live calls right now. Calls the AI places or answers show here.'}</div>`}</div>`;
    let detail = '<div class="lc-panel"><p class="lc-empty" style="margin:0">Select a call to see it here.</p></div>', side = '<div class="lc-panel"><p class="lc-empty" style="margin:0">Handoff context appears when a call is selected.</p></div>';
    if (sel) {
      const [sl, scol] = liveStatus(sel), waiting = liveIsWaiting(sel), listening = sel.mode === 'Listening', onLine = listening || sel.mode === 'With you' || sel.mode === 'With a person';
      const recent = sel.recent || [], ai = recent.filter(x => x.who === 'AI'), coll = sel.collected || {}, collKeys = Object.keys(coll);
      const audio = liveAudioText(sel);
      const whisperOk = (sel.mode === 'AI talking' || sel.mode === 'Back with AI') && !waiting;
      const reason = sel.handoff || 'Caller asked for a person';
      const tabs = [['tx', 'Live Transcript'], ['ctx', 'Call Context'], ['sum', 'AI Handoff Summary'], ['log', 'Activity Log']].map(([k, t]) => `<button type="button" data-ltab="${k}" class="${liveTab === k ? 'on' : ''}">${t}</button>`).join('');
      let body = '';
      if (liveTab === 'tx') {
        const lines = recent.map(x => `<div class="lc-line"><span class="lc-tag ${x.who === 'AI' ? 'ai' : x.who === 'Customer' ? 'cust' : 'bc'}">${esc(x.who)}</span><span class="lc-time">${x.at ? esc(liveTime(x.at)) : ''}</span><span>${esc(x.text)}</span></div>`).join('');
        const sys = waiting ? `<div class="lc-line"><span class="lc-tag sys">AI (System)</span><span class="lc-time"></span><span>[Takeover requested: ${esc(reason)}]</span></div>` : '';
        body = `<div class="lc-tx">${lines || sys ? lines + sys : '<i class="lc-empty">Nothing said yet.</i>'}</div>`;
      } else if (liveTab === 'ctx') {
        body = `<div class="lc-fact"><div style="flex:1"><small>Caller</small>${esc(liveName(sel))}</div></div>
          <div class="lc-fact"><div style="flex:1"><small>Number</small>${esc(sel.phone || '—')}</div></div>
          <div class="lc-fact"><div style="flex:1"><small>Source</small>${esc(liveSourceLabel(sel))}</div></div>
          <div class="lc-fact"><div style="flex:1"><small>Intent</small>${esc(liveIntent(sel))}</div></div>
          <div class="lc-fact"><div style="flex:1"><small>Line status</small>${esc(sel.live_status || 'connecting')}</div></div>
          <div class="lc-fact"><div style="flex:1"><small>Call started</small>${esc(liveTime(sel.created_at))}</div></div>
          ${waiting && sel.handoff_at ? `<div class="lc-fact"><div style="flex:1"><small>Takeover requested at</small>${esc(liveTime(sel.handoff_at))}</div></div>` : ''}`;
      } else if (liveTab === 'sum') {
        body = `${waiting ? `<div class="lc-reason"><b>Why takeover was requested</b>${esc(reason)}</div>` : ''}
          <div class="lc-sec">AI discussion so far</div>${ai.length ? `<ul class="lc-checks">${ai.slice(-6).map(x => `<li>${esc(x.text)}</li>`).join('')}</ul>` : '<i class="lc-empty">No AI discussion yet.</i>'}
          <div class="lc-sec">Information collected</div>${collKeys.length ? `<ul class="lc-bul">${collKeys.map(k => `<li>${esc(liveLabel(k))}: ${esc(coll[k])}</li>`).join('')}</ul>` : '<i class="lc-empty">Nothing saved from the caller yet.</i>'}`;
      } else {
        body = `<div id="lcLog"><i class="lc-empty">Loading…</i></div>`;
      }
      detail = `<div class="lc-panel" style="padding:0;border:0;background:none">
          <div class="lc-dark"><div class="lc-dhead"><div><span class="lc-badge">LIVE CALL</span>
              <div style="margin-top:6px"><span class="lc-name"><b>${esc(liveName(sel))}</b></span> ${liveChip(sel)}</div>
              <div style="margin-top:4px;color:#cbd5e1">${liveIco('phone', 13)} ${esc(sel.phone || '')}</div></div>
            <div style="text-align:right"><div class="lc-timer">${liveClock(sel.created_at)}</div><div style="color:${scol};font-weight:600"><span class="lc-dot" style="background:${scol}"></span>${esc(sl)}</div></div></div></div>
          <div class="lc-audio"><div class="lc-ah"><span>${liveIco('headphones', 15)}&nbsp;Live Audio</span><span style="font-weight:400;color:#cbd5e1">${esc(audio.side)}</span></div><div style="margin-top:4px">${esc(audio.text)}</div></div>
          ${waiting ? `<div class="lc-reason"><b>AI has requested a human takeover.</b>Reason: ${esc(reason)}</div>` : ''}
          <div class="lc-ctrls">
            <button type="button" class="lc-ctrl${listening ? ' on' : ''}" data-live="listen" data-sid="${esc(sel.provider_sid)}" ${listening || onLine || waiting || !device ? 'disabled title="' + (waiting ? 'This caller is on hold. Accept the takeover first.' : !device ? 'Turn the browser phone on first (Phone chip), so you can hear the call.' : 'Already listening or on the call') + '"' : ''}>${liveIco('headphones', 22)}<b>Listen</b><small>Monitor Only</small></button>
            <button type="button" class="lc-ctrl${liveWhisperOpen && whisperOk ? ' on' : ''}" data-whisper-open ${whisperOk ? '' : 'disabled title="Available while the AI is talking"'}>${liveIco('chat', 22)}<b>Whisper</b><small>Coach AI Privately</small></button>
            <button type="button" class="lc-ctrl takeover" data-live="take-over" data-sid="${esc(sel.provider_sid)}" ${listening ? '' : 'disabled title="Listen first, then take over"'}>${liveIco('user', 22)}<b>Take Over</b><small>Transfer to Human</small></button>
          </div>
          ${liveWhisperOpen && whisperOk ? `<div class="lc-whisper"><div class="lc-wlabel">Private note for the AI. The caller cannot hear this. The AI reads it on its next reply.</div><textarea id="lcWhisper" rows="2" maxlength="500" placeholder="For example: ask how many properties they manage before quoting">${esc(liveDraft)}</textarea><div style="margin-top:6px"><button type="button" class="btn small" data-whisper-send data-sid="${esc(sel.provider_sid)}">Send to AI</button></div></div>` : ''}
          <div class="lc-acts">${onLine ? `<button type="button" class="btn small" data-live="hand-back" data-sid="${esc(sel.provider_sid)}">Hand back to AI</button>` : ''}<button type="button" class="btn small ghost" data-live="end" data-sid="${esc(sel.provider_sid)}">End call</button></div>
          <div class="lc-tabs">${tabs}</div>${body}</div>`;
      side = `<h4 style="margin:0 0 4px">AI-to-Human Handoff Context</h4>
          <div class="lc-fact">${liveIco('user', 18)}<div><small>Caller</small>${esc(liveName(sel))}</div></div>
          <div class="lc-fact">${liveIco('phone', 18)}<div><small>Phone</small>${esc(sel.phone || '—')}</div></div>
          <div class="lc-fact">${liveIco('chat', 18)}<div><small>Intent</small>${esc(liveIntent(sel))}</div></div>
          <div class="lc-sec">${liveIco('bot', 16)} AI Discussion (So Far)</div>${ai.length ? `<ul class="lc-checks">${ai.slice(-4).map(x => `<li>${esc(x.text)}</li>`).join('')}</ul>` : '<i class="lc-empty">Nothing said yet.</i>'}
          <div class="lc-sec">${liveIco('clip', 16)} Information Collected</div>${collKeys.length ? `<ul class="lc-bul">${collKeys.map(k => `<li>${esc(liveLabel(k))}: ${esc(coll[k])}</li>`).join('')}</ul>` : '<i class="lc-empty">Nothing saved from the caller yet.</i>'}
          ${waiting ? `<div class="lc-reason" style="margin-top:12px"><b>${liveIco('alert', 14)} Why Takeover Was Requested</b>${esc(reason)}</div>` : ''}
          <button type="button" class="lc-accept" data-live="accept" data-sid="${esc(sel.provider_sid)}" ${waiting && device ? '' : !device ? 'disabled title="Turn the browser phone on first (Phone chip), so you can join the call."' : 'disabled title="Only when the AI has asked for a person"'}>${liveIco('phone', 16)} Accept Takeover &amp; Join Call</button>`;
      side = `<div class="lc-panel">${side}</div>`;
    }
    el.innerHTML = `<div class="lc-head"><h3>AI Call Center — Live Monitoring</h3><span class="lc-live">● Live</span></div>
      <div class="lc-sub">Monitor AI conversations, assist in real time, or take over when needed.</div>
      ${kpis}
      <div class="lc-grid">${list}<div>${detail}</div>${side}</div>
      <div class="lc-foot">Listen joins you to the call muted. Take Over works after you listen. Accept joins a caller the AI is holding. Hand back sends the caller to the AI.</div>`;
    const s = document.getElementById('lcSearch');
    if (s) s.oninput = () => { liveSearch = s.value; renderLive(); };
    const w = document.getElementById('lcWhisper');
    if (w) w.oninput = () => { liveDraft = w.value; };
    const f = focusId && document.getElementById(focusId); if (f) { f.focus(); f.setSelectionRange(caret, caret); }
    if (sel && liveTab === 'log') liveLogFor(sel.provider_sid).then(ev => {
      const box = document.getElementById('lcLog'); if (!box || liveSelected !== sel.provider_sid) return;
      box.innerHTML = ev === null ? '<i class="lc-empty">Could not load the activity log.</i>' : ev.length ? ev.map(e => `<div class="lc-line"><span class="lc-time">${esc(liveTime(e.created_at))}</span><span class="lc-tag bc">${esc(e.actor || '')}</span><span>${esc(e.action || '')}</span></div>`).join('') : '<i class="lc-empty">No actions recorded for this call yet.</i>';
    });
  }
  const CC_QUEUES = ['Existing customer', 'New lead', 'Returning lead', 'Unknown caller', 'Missed / callbacks', 'Scheduled', 'Do not call', 'Completed'];
  const outcomeBadge = o => '<span class="badge ' + (o === 'Missed' ? 'red' : o === 'Voicemail' ? 'amber' : o === 'Answered' ? 'green' : '') + '">' + esc(o || '—') + '</span>';
  function callerLabel(c) {
    const m = c.match;
    return m ? (m.type === 'customer' ? custBtn({ customer_id: m.id, company: m.company, customer_name: m.name, email: '' }, m.company || m.name) : '<button type="button" class="linklike" data-cc-lead="' + m.id + '">' + esc(m.company || m.name || 'Lead') + '</button>') : esc(c.contact_name || c.company || 'Unknown caller');
  }
  function renderCalls() {
    const cc = callState.cc || { calls: [], queue_counts: {}, queues: CC_QUEUES, outcomes: [] };
    const q = $('#callSearch').value.trim().toLowerCase(), due = $('#callFollow').checked, vm = !!($('#callVm') && $('#callVm').checked), t = todayISO();
    const sel = callState.queue || 'All';
    const qbtn = (label, n, key) => '<button type="button" class="ccq' + (sel === key ? ' on' : '') + '" data-cq="' + esc(key) + '"><span>' + esc(label) + '</span><b>' + n + '</b></button>';
    $('#ccQueues').innerHTML = qbtn('All calls', cc.calls.length, 'All') + CC_QUEUES.map(name => qbtn(name, cc.queue_counts[name] || 0, name)).join('');
    $$('#ccQueues [data-cq]').forEach(b => b.onclick = () => { callState.queue = b.dataset.cq; renderCalls(); });
    // The Call Queue tab shows open work only; finished calls stay under All Calls and the Completed queue.
    const rows = cc.calls.filter(c => (sel === 'All' ? (callState.tab === 'all' || (c.queue !== 'Completed' && c.queue !== 'Scheduled' && c.queue !== 'Do not call')) : c.queue === sel)
      && (!q || [c.contact_name, c.company, c.phone, c.summary, c.customer_company, c.match && c.match.name].join(' ').toLowerCase().includes(q))
      && (!due || (!c.follow_up_done && c.follow_up_date && c.follow_up_date <= t))
      && (!vm || c.outcome === 'Voicemail'));
    $('#callsRows').innerHTML = rows.length ? rows.map(c => '<tr class="click' + (callState.selId === c.id ? ' on' : '') + '" data-call="' + c.id + '">'
      + '<td>' + esc(fmtWhen(c.created_at)) + '</td>'
      + '<td>' + callerLabel(c) + '<small>' + esc(c.phone || '') + '</small></td>'
      + '<td><span class="pill" style="font-size:11px">' + esc(c.queue) + '</span></td>'
      + '<td>' + esc(c.direction || '') + '</td>'
      + '<td>' + outcomeBadge(c.outcome) + (c.callback_open ? ' <span class="badge amber">Callback due</span>' : '') + '</td>'
      + '<td>' + (c.recording_url ? '<span class="badge blue">Recording</span>' : '—') + '</td>'
      + '<td>' + (c.follow_up_date ? esc(fmtDate(c.follow_up_date)) + (c.follow_up_done ? ' <small class="muted">done</small>' : '') : '—') + '</td></tr>').join('')
      : '<tr><td class="emptyrow" colspan="7">No calls in this queue' + (q || due || vm ? ' match' : ' yet') + '.</td></tr>';
    $$('#callsRows [data-call]').forEach(r => r.onclick = () => { callState.selId = Number(r.dataset.call); openCallPopup(); renderCalls(); });
    $$('#callsRows [data-cc-lead]').forEach(b => b.onclick = () => openLead(Number(b.dataset.ccLead)));
    const picked = cc.calls.find(c => c.id === callState.selId);
    if (picked && callPopupOpen()) renderCallPanel(picked);
  }
  // The call panel opens in a popup over the list, not beside it. Escape or the background closes it.
  const callPopupOpen = () => { const p = document.getElementById('callPopup'); return !!p && !p.hidden; };
  function closeCallPopup() { const p = document.getElementById('callPopup'); if (p) p.hidden = true; }
  function openCallPopup() {
    let p = document.getElementById('callPopup');
    if (!p) {
      p = document.createElement('div'); p.id = 'callPopup'; p.className = 'callPopup'; p.hidden = true;
      p.innerHTML = '<div class="callPopupCard" role="dialog" aria-modal="true" aria-label="Caller"><div class="callPopupHead"><button type="button" class="btn small ghost" id="callPopupClose">Close</button></div><div id="callPanel"></div></div>';
      document.body.appendChild(p);
      p.addEventListener('click', e => { if (e.target === p) closeCallPopup(); });
      p.querySelector('#callPopupClose').onclick = closeCallPopup;
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && callPopupOpen()) closeCallPopup(); });
    }
    p.hidden = false;
  }
  async function renderCallPanel(c) {
    const box = $('#callPanel'); if (!box) return;
    box.innerHTML = '<p class="muted">Loading the caller…</p>';
    let x; try { x = await api('/api/admin/calls/' + c.id + '/context'); } catch (err) { box.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; return; }
    if (callState.selId !== c.id) return; // another call was picked while this loaded
    const cu = x.customer, ld = x.lead, m = x.match;
    const name = m ? m.name : (c.contact_name || 'Unknown caller');
    const outcomes = (callState.cc && callState.cc.outcomes) || ['Answered', 'Missed', 'Voicemail', 'Transferred', 'Completed', 'Callback requested'];
    const tomorrow = localISO(new Date(Date.now() + 864e5));
    const who = m ? (m.type === 'customer' ? 'Existing customer' : 'Lead') : 'Unknown caller';
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start"><div style="min-width:0"><span class="badge blue">${esc(who)}</span><h3 style="margin:6px 0 0;overflow-wrap:anywhere">${esc(name)}</h3><p class="muted" style="margin:2px 0">${esc((m && m.company) || c.company || '')}</p></div></div>
      <p style="margin:8px 0"><b>${esc(c.phone || 'No number recorded')}</b> ${c.phone ? `<button type="button" class="btn small ghost" data-dial="${esc(c.phone)}" data-cust="${m && m.type === 'customer' ? m.id : ''}" data-lead="${m && m.type === 'lead' ? m.id : ''}" data-name="${esc(name)}">Return call</button>` : ''}</p>
      ${cu ? `<dl class="facts"><dt>Active projects</dt><dd>${cu.active_projects}${cu.last_project ? ' · latest: ' + esc(cu.last_project) : ''}</dd><dt>Open invoices</dt><dd>${cu.open_invoices} · $${Number(cu.open_balance).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} owed</dd><dt>Open tasks</dt><dd>${cu.open_tasks} <small class="muted">(${cu.open_issues} issues, ${cu.open_callbacks} callbacks)</small></dd></dl><p>${custBtn(cu, 'Open customer profile', 'btn ghost')}</p>` : ''}
      ${ld ? `<dl class="facts"><dt>Lead status</dt><dd>${esc(ld.status || '—')}</dd><dt>Next follow-up</dt><dd>${ld.follow_up_date ? esc(fmtDate(ld.follow_up_date)) : 'Not set'}</dd><dt>Assigned to</dt><dd>${esc(ld.assigned_to || 'Nobody yet')}</dd></dl><p><button type="button" class="btn ghost" data-open-lead="${ld.id}">Open lead record</button></p>` : ''}
      ${!m ? `<p class="muted">No customer or lead has this number yet.</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn small" id="ccNewLead">Create lead</button><button type="button" class="btn small ghost" id="ccNewCust">Create customer</button></div>` : ''}
      <div class="formsection">Outcome</div>
      <select id="ccOutcome" aria-label="Call outcome">${outcomes.map(o => `<option value="${esc(o)}"${c.outcome === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>
      <div class="formsection">Quick actions</div>
      ${c.phone ? `<label for="ccSms">Text ${esc(c.phone)}</label><textarea id="ccSms" rows="2" placeholder="Short, clear message"></textarea><button type="button" class="btn small" id="ccSend" style="margin:6px 0">Send SMS</button>` : ''}
      <label for="ccNote">Add note</label><textarea id="ccNote" rows="2" placeholder="Internal note"></textarea><button type="button" class="btn small ghost" id="ccNoteSave" style="margin:6px 0">Save note</button>
      <label for="ccTask">Callback task (due)</label><div style="display:flex;gap:8px;flex-wrap:wrap"><input type="date" id="ccTask" value="${esc(c.follow_up_date || tomorrow)}"><button type="button" class="btn small ghost" id="ccTaskSave">Create task</button></div>
      <div class="formsection">Work this call</div><div style="display:flex;gap:8px;flex-wrap:wrap">${c.follow_up_done ? '<button type="button" class="btn small ghost" id="ccReopen">Reopen</button>' : '<button type="button" class="btn small" id="ccComplete">Complete</button><button type="button" class="btn small ghost" id="ccWait">Wait</button><button type="button" class="btn small ghost" id="ccSchedule">Schedule</button><button type="button" class="btn small ghost" id="ccDnc">Do not call</button><button type="button" class="btn small ghost" id="ccCancel">Cancel</button>'}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">${m ? '<button type="button" class="btn small ghost" id="ccEst">New estimate</button>' : ''}<button type="button" class="btn small ghost" id="ccDetails">More</button></div>
      <div class="formsection">${c.recording_url ? '<button type="button" class="btn small ghost" id="ccPlay">Play recording</button> ' : ''}</div>
      <div style="display:flex;gap:4px;flex-wrap:wrap;margin:6px 0" role="tablist">${[['activity', 'Activity'], ['sms', 'SMS'], ['notes', 'Notes'], ['files', 'Files']].map(([k, l]) => '<button type="button" class="btn small' + ((callState.panelTab || 'activity') === k ? '' : ' ghost') + '" data-cctab="' + k + '">' + l + '</button>').join('')}</div>
      <div id="ccTabBody"><p class="muted">Loading…</p></div>`;
    box.querySelectorAll('[data-open-lead]').forEach(b => b.onclick = () => openLead(Number(b.dataset.openLead)));
    const loadCcTab = async () => {
      const body = $('#ccTabBody'); if (!body) return;
      const tab = callState.panelTab || 'activity';
      const q = m && m.type === 'customer' ? { customer_id: m.id } : m && m.type === 'lead' ? { lead_id: m.id } : null;
      if (tab === 'files') {
        if (!q || !q.customer_id) { body.innerHTML = '<p class="muted">Files are kept on the customer record. Link this caller to a customer first.</p>'; return; }
        try { const p = await api('/api/admin/customers/' + q.customer_id + '/profile'); body.innerHTML = (p.documents || []).length ? '<ul class="plain">' + p.documents.map(d => '<li>' + esc(d.title || d.file_name || 'Document') + ' <small class="muted">' + esc(fmtDate(d.created_at)) + '</small></li>').join('') + '</ul>' : '<p class="muted">No files yet.</p>'; }
        catch (err) { body.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; }
        return;
      }
      if (!q) { body.innerHTML = '<p class="muted">Nothing is on file for this number yet.</p>'; return; }
      const kind = tab === 'sms' ? 'sms' : tab === 'notes' ? 'note' : null;
      const holder = document.createElement('div'); body.innerHTML = ''; body.appendChild(holder);
      await loadComms(q, holder.id || (holder.id = 'ccTabList'));
      if (kind) { const items = [...holder.querySelectorAll('li')]; items.forEach(li => { if (!li.textContent.includes(kind === 'sms' ? 'Text' : 'Note')) li.remove(); }); if (!items.some(li => li.isConnected && li.textContent.includes(kind === 'sms' ? 'Text' : 'Note'))) holder.insertAdjacentHTML('afterbegin', '<p class="muted">Nothing here yet.</p>'); }
      else {
        // Activity is only what happened (calls, texts, emails, follow-ups). Notes stay in the Notes tab so the two never mix.
        [...holder.querySelectorAll('li')].forEach(li => { if (li.querySelector('b') && li.querySelector('b').textContent.trim() === 'Note') li.remove(); });
        if (!holder.querySelector('li')) holder.insertAdjacentHTML('afterbegin', '<p class="muted">No calls, texts or emails yet. Notes are in the Notes tab.</p>');
      }
    };
    const workCall = (action, title, sub, defs, done) => openForm({ title, sub, defs, submit: f => api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action, ...f } }), after: () => { toast(done); loadCalls(); } });
    if ($('#ccComplete')) $('#ccComplete').onclick = () => workCall('complete', 'Complete this call', 'The note is kept with the call and in its history.', [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }], 'Call completed');
    if ($('#ccWait')) $('#ccWait').onclick = () => workCall('wait', 'Put this call on hold', 'Say what it is waiting on and when to follow up.', [{ name: 'waiting_on', label: 'What it is waiting on', type: 'text', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }], 'Call on hold');
    if ($('#ccDnc')) $('#ccDnc').onclick = () => workCall('do_not_call', 'Mark do not call', 'Calls from this number will go to the Do not call list and stay out of the queue.', [{ name: 'reason', label: 'Reason (for example: asked us to stop calling)', type: 'textarea', wide: true }], 'Marked do not call');
    if ($('#ccSchedule')) $('#ccSchedule').onclick = () => workCall('schedule', 'Schedule this call', 'It leaves the Call Queue and comes back on the day you choose.', [{ name: 'date', label: 'Show again on', type: 'date' }], 'Call scheduled');
    if ($('#ccCancel')) $('#ccCancel').onclick = () => workCall('cancel', 'Cancel this call', 'Say why. The call stays in its history.', [{ name: 'reason', label: 'Reason', type: 'textarea', wide: true }], 'Call cancelled');
    if ($('#ccReopen')) $('#ccReopen').onclick = () => workCall('reopen', 'Reopen this call', 'Say why. It goes back to the open list.', [{ name: 'reason', label: 'Reason', type: 'textarea', wide: true }], 'Call reopened');
    box.querySelectorAll('[data-cctab]').forEach(b => b.onclick = () => { callState.panelTab = b.dataset.cctab; renderCallPanel(c); });
    if ($('#ccPlay')) $('#ccPlay').onclick = async () => {
      try {
        const r = await fetch('/api/admin/calls/' + c.id + '/recording', { headers: { 'X-BC-CSRF': '1' } });
        if (!r.ok) throw new Error('The recording is not available.');
        const url = URL.createObjectURL(await r.blob());
        const holder = $('#ccTabBody'); if (holder) holder.insertAdjacentHTML('afterbegin', '<audio controls src="' + url + '" style="width:100%;margin-bottom:8px"></audio>');
      } catch (err) { toast(err.message, true); }
    };
    loadCcTab();
    $('#ccOutcome').onchange = async () => { try { await api('/api/admin/calls/' + c.id, { method: 'PATCH', json: { outcome: $('#ccOutcome').value } }); toast('Outcome saved'); await loadCalls(); } catch (err) { toast(err.message, true); } };
    if ($('#ccSend')) $('#ccSend').onclick = async () => {
      const body = $('#ccSms').value.trim(); if (body.length < 2) return toast('Write the text first.', true);
      if (!confirm('Send this text to ' + name + ' now?')) return;
      try { await api('/api/admin/messages/sms', { method: 'POST', json: { customer_id: m && m.type === 'customer' ? m.id : undefined, lead_id: m && m.type === 'lead' ? m.id : undefined, call_id: c.id, to: c.phone, body } }); toast('Text sent'); renderCallPanel(c); }
      catch (err) { toast(err.message, true); }
    };
    $('#ccNoteSave').onclick = async () => {
      const note = $('#ccNote').value.trim(); if (!note) return toast('Write the note first.', true);
      try {
        if (m && m.type === 'customer') await api('/api/admin/customers/' + m.id + '/notes', { method: 'POST', json: { body: note } });
        else if (m && m.type === 'lead') await api('/api/admin/leads/' + m.id + '/activity', { method: 'POST', json: { kind: 'note', summary: note.slice(0, 200), detail: note.length > 200 ? note : undefined } });
        else await api('/api/admin/calls/' + c.id, { method: 'PATCH', json: { summary: (c.summary ? c.summary + '\n' : '') + note } });
        toast('Note saved'); loadCalls();
      } catch (err) { toast(err.message, true); }
    };
    $('#ccTaskSave').onclick = async () => {
      const d = $('#ccTask').value; if (!d) return toast('Pick the callback date.', true);
      try { await api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'schedule', date: d } }); toast('Callback task set for ' + fmtDate(d)); loadCalls(); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#ccEst')) $('#ccEst').onclick = () => { if (ld) openEstimator(null, ld); else openEstimator(null, { contact_name: name, company: cu.company, email: cu.email }); };
    $('#ccDetails').onclick = () => openCall(c);
    if ($('#ccNewLead')) $('#ccNewLead').onclick = async () => {
      const who2 = await askText('Who is calling? (name or company)'); if (!who2 || !who2.trim()) return;
      try {
        const r = await api('/api/admin/leads', { method: 'POST', json: { contact_name: who2.trim(), phone: c.phone, kind: 'inquiry', details: 'Source: phone call #' + c.id } });
        const lid = r.id || (r.lead && r.lead.id);
        await api('/api/admin/calls/' + c.id + '/lead', { method: 'POST', json: { lead_id: lid } });
        toast('Lead created from this call'); loadCalls();
      } catch (err) { toast(err.message, true); }
    };
    if ($('#ccNewCust')) $('#ccNewCust').onclick = () => openForm({ title: 'Create customer from this call', defs: [
      { name: 'name', label: 'Contact name' }, { name: 'company', label: 'Company' }, { name: 'email', label: 'Email', type: 'email' }],
      values: { name: c.contact_name || '' },
      submit: b => api('/api/admin/calls/' + c.id + '/customer', { method: 'POST', json: { name: b.name, company: b.company, email: b.email } }),
      after: () => { toast('Customer created and linked to this call'); loadCalls(); } });
  }
  async function logCall(prefill) {
    if (!callState.options) { try { Object.assign(callState, await api('/api/admin/calls')); } catch { /* */ } }
    const o = callState.options || { direction: ['Inbound'], outcome: ['Answered'], purpose: ['New business'] };
    openForm({ title: 'Log a call', defs: [
      { name: 'direction', label: 'Direction', type: 'select', options: o.direction }, { name: 'outcome', label: 'Outcome', type: 'select', options: o.outcome },
      { name: 'contact_name', label: 'Caller name' }, { name: 'phone', label: 'Phone', type: 'tel' },
      { name: 'company', label: 'Company' }, { name: 'customer_id', label: 'Existing customer', type: 'customer' },
      { name: 'purpose', label: 'Purpose', type: 'select', options: o.purpose }, { name: 'follow_up_date', label: 'Follow up on', type: 'date' },
      { name: 'summary', label: 'What was discussed', type: 'textarea' },
      { name: 'create_lead', label: 'Create a lead from this call (new business, bid request or pricing question)', type: 'checkbox' }],
      values: prefill || {},
      submit: b => api('/api/admin/calls', { method: 'POST', json: b }),
      extraFooter: '<button type="button" class="btn ghost" id="aiCall">Fill from notes (AI)</button>',
      after: res => { toast(res.lead_id ? 'Call logged and lead created' : 'Call logged'); if (state.view === 'calls') loadCalls(); else if (state.view === 'overview') loadOverview(); } });
  }
  document.addEventListener('click', async e => {
    if (!e.target || e.target.id !== 'aiCall') return;
    const f = $('#genForm'); const notes = f.elements.summary.value.trim();
    if (!notes) return toast('Type the call notes in "What was discussed" first.', true);
    e.target.disabled = true; e.target.textContent = 'Reading notes…';
    try {
      const r = (await api('/api/admin/ai/calls/extract', { method: 'POST', json: { notes } })).fields;
      for (const k of ['contact_name', 'company', 'phone']) if (r[k] && !f.elements[k].value) f.elements[k].value = r[k];
      if (r.purpose && [...f.elements.purpose.options].some(o => o.value === r.purpose)) f.elements.purpose.value = r.purpose;
      const extra = [r.service && 'Service: ' + r.service, r.square_footage && 'Size: ' + r.square_footage, r.deadline && 'Deadline: ' + r.deadline, r.follow_up && 'Next: ' + r.follow_up].filter(Boolean).join('\n');
      if (r.summary) f.elements.summary.value = r.summary + (extra ? '\n' + extra : '') + '\n---\n' + notes;
      if (['New business', 'Bid request', 'Pricing question'].includes(r.purpose)) f.elements.create_lead.checked = true;
      toast('Filled from your notes. Check before saving.');
    } catch (err) { toast(err.message, true); }
    e.target.disabled = false; e.target.textContent = 'Fill from notes (AI)';
  });
  async function openCall(c0) {
    let d; try { d = await api(`/api/admin/calls/${c0.id}/detail`); } catch (e) { return toast(e.message, true); }
    const c = d.call, a = c.ai, tone = { Positive: 'green', Neutral: '', Negative: 'red' };
    const aiHtml = a ? `<div class="card" style="margin:10px 0"><h3 class="secth" style="margin-top:0">AI call analysis <small class="muted">suggestion · ${fmtWhen(a.at)}</small></h3>
        <p>${esc(a.summary)}</p><p><span class="badge blue">${esc(a.intent)}</span> <span class="badge ${tone[a.sentiment] || ''}">${esc(a.sentiment)}</span> <span class="badge ${a.urgency === 'High' ? 'red' : ''}">Urgency: ${esc(a.urgency)}</span>${a.lead_score != null ? ` <span class="badge ${a.lead_score >= 70 ? 'green' : a.lead_score >= 40 ? 'amber' : ''}">Lead score ${a.lead_score}</span>` : ''}</p>
        ${a.score_reasons.length ? `<p class="muted">${a.score_reasons.map(esc).join(' · ')}</p>` : ''}
        ${Object.entries(a.details || {}).some(([, v]) => v) ? `<dl class="facts">${Object.entries(a.details).filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k.replace('_', ' '))}</dt><dd>${esc(typeof v === 'number' ? v.toLocaleString() : v)}</dd>`).join('')}</dl>` : ''}
        ${a.action_items.length ? `<p><b>Action items</b></p><ul>${a.action_items.map(x => `<li>${esc(x.task)} <small class="muted">${esc(x.owner || '')}${x.due ? ' · by ' + esc(x.due) : ''}</small></li>`).join('')}</ul>` : ''}
        ${a.risks.length ? `<p class="err" style="display:block">${a.risks.map(esc).join('<br>')}</p>` : ''}
        ${a.follow_up_date ? `<p>Suggested follow-up: <b>${esc(a.follow_up_date)}</b> <button class="btn small ghost" id="callUseFu" type="button">Set as follow-up</button></p>` : ''}
        ${a.reply_draft ? `<p><b>Reply draft</b> <button class="btn small ghost" id="callCopy" type="button">Copy</button></p><div class="pre" style="white-space:pre-wrap;background:#f6f9fc;border-radius:8px;padding:10px">${esc(a.reply_draft)}</div>` : ''}</div>` : '';
    openDrawer({ title: c.company || c.customer_company || c.contact_name || c.phone || 'Call', sub: `${esc(c.direction)} · ${fmtWhen(c.created_at)}${c.source === 'Twilio' ? ' · captured automatically' : c.created_by ? ' · logged by ' + esc(c.created_by) : ''}`,
      body: `<dl class="facts"><dt>Caller</dt><dd>${esc(c.contact_name || '—')}</dd>${c.customer_id || c.company || c.customer_company ? `<dt>Customer</dt><dd>${custBtn(c, c.company || c.customer_company || 'Open profile')}</dd>` : ''}<dt>Handled by</dt><dd>${esc(handlingOf(c))}</dd><dt>Phone</dt><dd>${c.phone ? `<span>${esc(c.phone)}</span> <button type="button" class="btn small ghost" data-dial="${esc(c.phone)}" data-cust="${c.customer_id || ''}" data-name="${esc(c.company || c.contact_name || '')}">📞 Call back</button>` : '—'}</dd><dt>Customer</dt><dd>${esc(c.customer_company || c.customer_name || 'Not linked')}</dd><dt>Purpose</dt><dd>${esc(c.purpose)}</dd><dt>Outcome</dt><dd>${esc(c.outcome)}${c.duration_s ? ` · ${Math.round(c.duration_s / 60 * 10) / 10} min` : ''}</dd>
        <dt>Follow-up</dt><dd>${c.follow_up_date ? esc(c.follow_up_date) + (c.follow_up_done ? ' (done)' : '') : '—'}</dd>${c.issue_id ? `<dt>Issue</dt><dd>Issue #${c.issue_id} created from this call</dd>` : ''}${c.lead_id ? `<dt>Lead</dt><dd><button class="linklike" id="callLead">Open lead #${c.lead_id}</button></dd>` : ''}${c.recording_url ? `<dt>${c.outcome === 'Voicemail' ? 'Voicemail' : 'Recording'}</dt><dd id="recBox"><button type="button" class="btn small" id="recPlay">▶ Play ${c.outcome === 'Voicemail' ? 'voicemail' : 'recording'}</button></dd>` : ''}</dl>
        ${c.summary ? `<p>${esc(c.summary)}</p>` : ''}${aiHtml}
        <label for="callTr"><b>Transcript or detailed notes</b></label><textarea id="callTr" rows="6" style="width:100%" placeholder="Paste the call transcript or write what was said…">${esc(c.transcript || '')}</textarea>
        <h3 class="secth">History</h3><div class="activity">${renderActivity(d.history) || '<p class="muted">No activity.</p>'}</div>`,
      footer: `<button class="btn ghost" data-close>Close</button>${c.recording_url && !c.transcript ? '<button class="btn ghost" id="callTranscribe">Transcribe recording</button>' : ''}${!c.customer_id && c.phone ? '<button class="btn" id="callSaveCust">Save as customer</button>' : ''}${c.customer_id && !c.issue_id ? '<button class="btn ghost" id="callIssue">Create issue</button>' : ''}<button class="btn ghost" id="callAnalyze">${a ? 'Re-analyze' : 'Analyze with AI'}</button>${c.follow_up_done ? '<button class="btn ghost" id="callReopen">Reopen</button>' : '<button class="btn" id="callDone">Complete</button><button class="btn ghost" id="callWait">Wait</button><button class="btn ghost" id="callCancel">Cancel</button>'}` });
    const act = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
    act('#callLead', () => { closeDrawer(); go('leads'); openLead(c.lead_id); });
    act('#callSaveCust', () => openSaveCaller(c));
    api('/api/admin/quality/complaints?call_id=' + c.id).then(r => { const k = (r.complaints || [])[0]; if (!k) return; const dl = document.querySelector('#drawerRoot dl.facts'); if (!dl) return; dl.insertAdjacentHTML('afterbegin', `<dt>Complaint case</dt><dd><a href="#" id="callCmp">${esc(k.number)}</a> <small class="muted">${esc(k.status_label)}</small></dd>`); $('#callCmp').onclick = ev => { ev.preventDefault(); closeDrawer(); go('quality'); setTimeout(() => openComplaint(k.id), 350); }; }).catch(() => {});
    if ($('#recPlay')) $('#recPlay').onclick = async ev => {
      const btn = ev.target; btn.disabled = true; btn.textContent = 'Loading…';
      try {
        const r = await fetch(`/api/admin/calls/${c.id}/recording`, { headers: { 'X-BC-CSRF': '1' } });
        if (!r.ok) { let m = 'Could not load the recording.'; try { m = (await r.json()).error || m; } catch { /* */ } throw new Error(m); }
        const url = URL.createObjectURL(await r.blob());
        $('#recBox').innerHTML = `<audio controls autoplay src="${url}" style="width:100%;max-width:340px;display:block"></audio><a href="${url}" download="call-${c.id}.mp3" class="muted" style="font-size:12px">Download MP3</a>`;
      } catch (e) { btn.disabled = false; btn.textContent = '▶ Try again'; toast(e.message, true); }
    };
    act('#callIssue', async () => { try { const r = await api(`/api/admin/calls/${c.id}/issue`, { method: 'POST', json: {} }); toast(`${r.issue.number} created from this call`); closeDrawer(); go('issues'); openIssue(r.issue); } catch (e) { toast(e.message, true); } });
    act('#callDone', async () => {
      openForm({ title: 'Complete this follow-up', sub: 'The note is kept with the call and in its history.', defs: [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }],
        submit: f => api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'handle', ...f } }),
        after: () => { toast('Follow-up done'); closeDrawer(); loadCalls(); } });
    });
    act('#callWait', () => openForm({ title: 'Wait on this call', sub: 'Say what it is waiting on and when to follow up. It stays on the list until then.', defs: [{ name: 'waiting_on', label: 'What it is waiting on', type: 'text', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }],
      submit: f => api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'wait', ...f } }),
      after: () => { toast('Call on hold'); closeDrawer(); loadCalls(); } }));
    act('#callCancel', () => openForm({ title: 'Cancel this call', sub: 'Say why. The call stays in its history.', defs: [{ name: 'reason', label: 'Reason', type: 'textarea', wide: true }],
      submit: f => api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'cancel', ...f } }),
      after: () => { toast('Call cancelled'); closeDrawer(); loadCalls(); } }));
    act('#callReopen', () => openForm({ title: 'Reopen this call', sub: 'Say why. It goes back to the open list.', defs: [{ name: 'reason', label: 'Reason', type: 'textarea', wide: true }],
      submit: f => api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'reopen', ...f } }),
      after: () => { toast('Call reopened'); closeDrawer(); loadCalls(); } }));
    if ($('#callTranscribe')) $('#callTranscribe').onclick = async () => {
      const b = $('#callTranscribe'); b.disabled = true; b.textContent = 'Transcribing…';
      try {
        await api(`/api/admin/calls/${c.id}/transcribe`, { method: 'POST' });
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 4000));
          const st = await api(`/api/admin/calls/${c.id}/transcribe-status`);
          if (st.status === 'completed') { toast('Transcript ready'); openCall({ id: c.id }); return; }
          if (st.status === 'failed' || st.status === 'absent') { toast('Twilio could not transcribe this recording', true); break; }
        }
        toast('Still transcribing. Open the call again in a minute.');
      } catch (e) { toast(e.message, true); }
      b.disabled = false; b.textContent = 'Transcribe recording';
    };
    act('#callAnalyze', async () => { const b = $('#callAnalyze'); b.disabled = true; b.textContent = 'Analyzing…'; try { await api(`/api/admin/ai/calls/${c.id}/analyze`, { method: 'POST', json: { transcript: $('#callTr').value } }); toast('Call analyzed'); loadCalls(); openCall(c); } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Analyze with AI'; } });
    act('#callUseFu', async () => { try { await api('/api/admin/calls/' + c.id + '/work', { method: 'POST', json: { action: 'schedule', date: a.follow_up_date } }); toast('Follow-up set for ' + a.follow_up_date); loadCalls(); openCall(c); } catch (e) { toast(e.message, true); } });
    act('#callCopy', async () => { try { await navigator.clipboard.writeText(a.reply_draft); toast('Reply copied'); } catch { toast('Select the text to copy', true); } });
    $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
  }

  // ---------- Schedule ----------
  const schedState = { visits: [], options: null };
  $('#scheduleAdd').addEventListener('click', () => scheduleVisit());
  $('#crewMsgBtn').addEventListener('click', () => openCrewMessages());
  $('#schedRange').addEventListener('change', () => loadSchedule());
  $('#schedMode').addEventListener('change', () => { if ($('#schedMode').value === 'week' && $('#schedRange').value === 'past') $('#schedRange').value = '14'; loadSchedule(); });
  // ---------- Units: office view of crew unit work, by building, floor, area, room and unit; sent-back queue via the filter ----------
  async function loadUnits() {
    const box = $('#unitsBody'); if (!box) return;
    const f = box.dataset.status || '';
    const t = new Date(), from = localISO(new Date(+t - 30 * 864e5)), to = localISO(new Date(+t + 30 * 864e5));
    const r = await api(`/api/admin/units?from=${from}&to=${to}${f ? '&status=' + encodeURIComponent(f) : ''}`);
    const all = Object.values(r.counts).reduce((a, b) => a + b, 0);
    const chips = ['', 'Not started', 'In progress', 'With office', 'Sent back', 'Approved'].map(s => `<button class="btn small${f === s ? '' : ' ghost'}" data-unit-filter="${esc(s)}" type="button">${s || 'All'} · ${s ? (r.counts[s] || 0) : all}</button>`).join(' ');
    const reqPh = (u, stage) => ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'].filter(a => (u.progress.photos || []).some(p => p.stage === stage && p.area === a && p.count > 0)).length;
    const units = r.units.slice().sort((a, b) => (a.building || '').localeCompare(b.building || '') || (a.floor || '').localeCompare(b.floor || '', undefined, { numeric: true })
      || (a.area || '').localeCompare(b.area || '') || (a.room || '').localeCompare(b.room || '') || String(a.unit_number).localeCompare(String(b.unit_number), undefined, { numeric: true }));
    let last = null;
    const rows = units.map(u => {
      const floorNo = String(u.floor || '').replace(/^(floor\s*)+/i, '').trim(); // "Floor 2" and "2" both mean floor 2; a bare "Floor" means none
      const grp = [u.building || 'No building', floorNo ? 'Floor ' + floorNo : 'No floor'].join(' · ');
      const head = grp !== last ? `<tr><td colspan="6" style="background:#eef3f9;font-weight:700">${esc(grp)}</td></tr>` : ''; last = grp;
      return head + `<tr data-unit-job="${u.visit_id}" style="cursor:pointer"><td><b>Unit ${esc(u.unit_number)}</b>${u.phase ? ` <small class="muted">${esc(u.phase)}</small>` : ''}</td>
        <td>${esc([u.area, u.room].filter(Boolean).join(' · ') || '—')}</td><td>${esc(u.visit_title || '')}<br><small class="muted">${esc(fmtDate(u.visit_date))}</small></td>
        <td><span class="badge">${esc(u.display_status)}</span></td>
        <td><small class="muted">Before ${reqPh(u, 'Before')}/4 · After ${reqPh(u, 'After')}/4 · ${u.progress.checklist_total ? 'Checklist ' + (u.progress.checklist_total - u.progress.checklist_open) + '/' + u.progress.checklist_total : 'No checklist items on this job'}</small></td>
        <td><small>${esc(u.review_note || '')}</small></td></tr>`;
    }).join('');
    box.innerHTML = `<div class="card"><h2>Units</h2><p class="muted">Crew unit work for the last and next 30 days. Click a unit to open its job.</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0">${chips}</div>
      <div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Unit</th><th>Area · room</th><th>Job</th><th>Status</th><th>Progress</th><th>Office note</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="muted">No units in this range.</td></tr>'}</tbody></table></div></div>`;
    box.querySelectorAll('[data-unit-filter]').forEach(b => b.onclick = () => { box.dataset.status = b.dataset.unitFilter; loadUnits(); });
    box.querySelectorAll('[data-unit-job]').forEach(tr => tr.onclick = () => openJob(Number(tr.dataset.unitJob)));
  }
  async function loadSchedule() {
    const v = $('#schedRange').value, t = new Date();
    const from = v === 'past' ? new Date(t - 30 * 864e5) : t, to = v === 'past' ? t : new Date(+t + Number(v) * 864e5);
    const r = await api(`/api/admin/visits?from=${localISO(from)}&to=${localISO(to)}`); Object.assign(schedState, r);
    const items = [...r.visits.map(x => ({ ...x, kind: 'visit' })), ...r.project_due.map(p => ({ kind: 'due', id: p.id, date: p.due_date, title: `Due: ${p.name || p.customer_name}`, status: p.status, type: 'Project due' }))].sort((a, b) => (a.date + (a.start_time || '')).localeCompare(b.date + (b.start_time || '')));
    const week = r.visits.filter(x => x.status === 'Scheduled' && x.date <= localISO(new Date(+t + 7 * 864e5))).length;
    loadDispatch();
    const mode = $('#schedMode').value; $('#schedWeek').hidden = mode !== 'week'; $('#schedTable').hidden = mode === 'week';
    if (mode === 'week') {
      const start = new Date(); start.setHours(12, 0, 0, 0); start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const days = [...Array(7)].map((_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return localISO(d); });
      $('#schedWeek').innerHTML = days.map(day => `<div class="day${day === todayISO() ? ' today' : ''}"><h3>${new Date(day + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</h3>${items.filter(x => x.date === day).map(x => x.kind === 'due' ? `<button class="ev due" data-due="${x.id}">${esc(x.title)}</button>` : `<button class="ev${x.status === 'Done' ? ' done' : ''}" data-visit="${x.id}"><b>${esc(x.start_time || '')}</b> ${esc(x.title)}</button>`).join('') || '<small class="muted">—</small>'}</div>`).join('');
    }
    $('#scheduleRows').innerHTML = items.length ? items.map(x => x.kind === 'due'
      ? `<tr class="click" data-due="${x.id}"><td>${fmtDate(x.date)}</td><td>—</td><td><b>${esc(x.title)}</b><small>Project due date</small></td><td>—</td><td>—</td><td>${badge(x.status)}</td></tr>`
      : `<tr class="click" data-visit="${x.id}"><td>${fmtDate(x.date)}</td><td>${esc([x.start_time, x.end_time].filter(Boolean).join('–') || 'Any time')}</td><td><b>${esc(x.title)}</b><small>${esc(x.type)}${x.address ? ' · ' + esc(x.address) : ''}</small></td><td>${esc(x.project_name || x.customer_company || x.customer_name || '—')}</td><td>${esc(x.assigned_to || '—')}${x.crew_size ? `<small>crew ${x.crew_size}</small>` : ''}</td><td>${jobBadge(x)}</td></tr>`).join('')
      : '<tr><td class="emptyrow" colspan="6">Nothing scheduled in this range.</td></tr>';
    $$('#v-schedule [data-visit]').forEach(r => r.onclick = () => openJob(Number(r.dataset.visit)));
    $$('#v-schedule [data-due]').forEach(r => r.onclick = () => { go('projects'); openRecord('projects', Number(r.dataset.due)); });
  }
  // ---------- Dispatch center (board, employees, time, job panel) ----------
  const disp = { tab: 'cal', board: null, emps: null };
  $$('#schTabs button').forEach(b => b.onclick = () => { disp.tab = b.dataset.sp; $$('#schTabs button').forEach(x => x.classList.toggle('on', x === b)); ['cal', 'board', 'emp', 'time'].forEach(k => $('#sp-' + k).hidden = k !== disp.tab); drawDispTab(); });
  $('#empAdd').addEventListener('click', () => editEmployee(null));
  async function loadDispatch() {
    try { disp.board = await api('/api/admin/dispatch/board?date=' + todayISO()); } catch (e) { return; }
    const k = disp.board.kpis;
    $('#scheduleKpis').innerHTML = [kt('cal', 'blue', "Today's jobs", k.today, k.in_progress ? `${k.in_progress} in progress` : ''), kt('leads', 'green', 'Crews dispatched', k.dispatched_crews, 'Active today'), kt('issues', 'red', 'Unassigned jobs', k.unassigned, 'This week'), kt('check', 'green', 'Completed today', k.completed_today, ''),
      kt('schedule', 'blue', 'Jobs this week', k.week, ''), kt('clock', 'red', 'Overdue jobs', k.overdue, k.overdue ? 'Action required' : ''), kt('user', 'teal', 'Employee availability', `${k.available} / ${k.staff}`, 'Available today'), kt('issues', 'amber', 'Conflicts', k.conflicts, k.conflicts ? 'Double-booked or off' : 'None')]
      .map((h, n) => (n === 5 && k.overdue) || (n === 7 && k.conflicts) || (n === 2 && k.unassigned) ? h.replace('class="ktile"', 'class="ktile alert"') : h).join('');
    const today = disp.board.visits.filter(v => v.date === todayISO() && !['Cancelled', 'Skipped'].includes(v.status));
    const un = disp.board.visits.filter(v => v.date >= todayISO() && !v.crew.length && !['Cancelled', 'Skipped', 'Done'].includes(v.status)).slice(0, 6);
    $('#schSide').innerHTML = `<div class="card"><h2 style="font-size:17px">Dispatch board – today</h2>${today.length ? today.map(v => `<div class="jobcard" data-job="${v.id}"><span class="chip ${v.dispatched_at ? 'green' : 'amber'}">${ic('leads')}</span><span style="min-width:0;flex:1"><b>${esc(v.title)}</b><small>${esc(v.start_time || '')}${v.end_time ? '–' + esc(v.end_time) : ''} · ${v.crew.length ? esc(v.crew.map(c => c.name).join(', ')) : 'No crew'}</small></span>${v.review_status === 'Submitted' ? '<span class="badge amber">Waiting for review</span>' : ''}${v.status === 'Done' ? badge('Done') : v.dispatched_at ? '<span class="badge green">Dispatched</span>' : '<span class="badge amber">Needs dispatch</span>'}</div>`).join('') : '<p class="muted">Nothing scheduled today.</p>'}</div>
      <div class="card"><h2 style="font-size:17px">Unassigned jobs (${un.length})</h2>${un.length ? un.map(v => `<div class="jobcard"><span style="flex:1;min-width:0"><b>${esc(v.title)}</b><small>${fmtDate(v.date)} · ${esc(v.start_time || 'any time')}${v.crew_needed ? ` · ${v.crew_needed} needed` : ''}</small></span><button class="btn small" data-job="${v.id}">Assign</button></div>`).join('') : '<p class="muted">Every upcoming job has a crew.</p>'}</div>
      <div class="card"><h2 style="font-size:17px">Upcoming deadlines</h2>${disp.board.deadlines.length ? disp.board.deadlines.map(p => `<p style="margin:6px 0"><button class="linklike" data-rec="projects:${p.id}">${esc(p.name || 'Project #' + p.id)}</button><br><small class="muted">Due ${fmtDate(p.due_date)} · ${esc(p.status)}</small></p>`).join('') : '<p class="muted">No project deadlines coming up.</p>'}
      ${disp.board.conflicts.length ? `<h3 class="secth" style="color:#d1382f">Conflicts</h3>${disp.board.conflicts.map(c => `<p class="muted" style="margin:4px 0"><button class="linklike" data-job="${c.visit_id}">${esc(c.title)}</button> ${fmtDate(c.date)}: ${esc(c.problem)}</p>`).join('')}` : ''}</div>`;
    $$('#schSide [data-job]').forEach(el => el.onclick = () => openJob(Number(el.dataset.job)));
    bindOpeners($('#schSide'));
    if (disp.tab !== 'cal') drawDispTab();
  }
  async function drawDispTab() {
    if (disp.tab === 'board' && disp.board) {
      const days = [...new Set(disp.board.visits.filter(v => v.date >= todayISO()).map(v => v.date))].slice(0, 7);
      $('#sp-board').innerHTML = days.length ? days.map(d => `<div class="card"><h2 style="font-size:16px">${new Date(d + 'T12:00').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}${disp.board.holidays.some(h => h.date === d) ? ' <span class="badge amber">Holiday</span>' : ''}</h2>${disp.board.visits.filter(v => v.date === d).map(v => `<div class="jobcard" data-job="${v.id}"><span class="chip ${v.crew.length ? 'blue' : 'red'}">${ic('projects')}</span><span style="flex:1;min-width:0"><b>${esc(v.title)}</b><small>${esc(v.start_time || '')}–${esc(v.end_time || '')} · ${esc(v.address || '')}</small><small>${v.crew.length ? 'Crew: ' + esc(v.crew.map(c => c.name).join(', ')) : 'No crew assigned'}</small></span>${badge(v.status)}${v.dispatched_at ? '<span class="badge green">Dispatched</span>' : ''}</div>`).join('')}</div>`).join('') : '<div class="card"><p class="muted">No upcoming jobs.</p></div>';
      $$('#sp-board [data-job]').forEach(el => el.onclick = () => openJob(Number(el.dataset.job)));
    } else if (disp.tab === 'emp') {
      const r = await api('/api/admin/employees'); disp.emps = r;
      $('#sp-emp').innerHTML = `<div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Employee</th><th>Role / crew</th><th>Skills</th><th>Today</th><th>This week</th><th class="num">Rate</th><th></th></tr></thead><tbody>${r.employees.map(e => `<tr><td><button type="button" class="linklike" data-cmem="${e.id}"><b>${esc(e.name)}</b></button><small>${esc(e.phone || e.email || '')}</small></td><td>${esc(e.role || '')}${e.crew ? ' · Crew ' + esc(e.crew) : ''}</td><td><small>${esc(e.skills || '—')}</small></td><td>${!e.active ? '<span class="badge">Inactive</span>' : e.off ? `<span class="badge amber">Off: ${esc(e.off)}</span>` : e.available ? `<span class="badge green">Available</span> <small>${e.jobs_on_date} job(s)</small>` : '<span class="badge">Not scheduled</span>'}</td><td>${e.week_hours} / ${e.max_week_hours} h</td><td class="num">${money(e.hourly_rate)}</td>
        <td><button class="btn small ghost" data-ee="${e.id}">Edit</button> ${['owner', 'manager', 'supervisor'].includes(state.me && state.me.role) ? `<button class="btn small ghost" data-msg="${e.id}" type="button">Message</button>` : ''} <button class="btn small ghost" data-to="${e.id}">Time off</button> <button class="btn small ghost" data-ob="${e.id}">Onboarding</button> <button class="btn small ghost" data-link="${e.id}">Crew link</button> ${['owner', 'manager'].includes(state.me && state.me.role) ? `<button class="btn small ghost" data-newlink="${e.id}" type="button" title="Replaces the link and signs the phone out of the crew page">New crew link</button>` : ''}<button class="btn small ghost" data-pin="${e.id}" type="button">Crew PIN</button></td></tr>`).join('') || '<tr><td class="emptyrow" colspan="7">No employees yet. Click “Add employee”.</td></tr>'}</tbody></table></div>
        <div class="two"><div class="card"><h2 style="font-size:16px">Time off</h2>${r.timeoff.map(t => `<p style="margin:4px 0">${esc(t.name)}: ${fmtDate(t.start_date)}${t.end_date !== t.start_date ? ' – ' + fmtDate(t.end_date) : ''} <small class="muted">${esc(t.reason || '')}</small></p>`).join('') || '<p class="muted">None recorded.</p>'}</div>
        <div class="card"><h2 style="font-size:16px">Company holidays</h2>${r.holidays.map(h => `<p style="margin:4px 0">${fmtDate(h.date)} · ${esc(h.name)}</p>`).join('') || '<p class="muted">None.</p>'}<button class="btn small ghost" id="holAdd">Add holiday</button></div></div>`;
      $$('#sp-emp [data-ee]').forEach(b => b.onclick = () => editEmployee(r.employees.find(e => e.id === Number(b.dataset.ee))));
      $$('#sp-emp [data-msg]').forEach(b => b.onclick = () => openCrewMessages(b.dataset.msg).catch(err => toast(err.message, true)));
      $$('#sp-emp [data-cmem]').forEach(b => b.onclick = () => openCrewMember(r.employees.find(e => e.id === Number(b.dataset.cmem))));
      // Onboarding checklist: each confirmed item is saved on its own, so a flaky connection loses nothing.
      $$('#sp-emp [data-ob]').forEach(b => b.onclick = async () => {
        const id = b.dataset.ob, emp = r.employees.find(e => e.id === Number(id));
        const draw = x => openDrawer({ title: 'Onboarding: ' + (emp ? emp.name : ''), sub: `${x.done} of ${x.total} done${x.ready ? ' · ready' : ''}`,
          body: `<p class="muted">Tick each item once the paperwork or training is done. This list tracks progress; it does not stop dispatch.</p>${x.items.map(i => `<label style="display:flex;gap:8px;align-items:flex-start;margin:8px 0"><input type="checkbox" data-obk="${esc(i.key)}" ${i.done ? 'checked' : ''} ${i.auto ? 'disabled' : ''}><span>${esc(i.label)}${i.auto ? ' <small class="muted">(set on the employee record)</small>' : ''}${i.done_by ? `<br><small class="muted">confirmed by ${esc(i.done_by)} ${fmtWhen(i.done_at)}</small>` : ''}</span></label>`).join('')}` });
        const bind = () => $$('#drawerRoot [data-obk]').forEach(c => c.onchange = async () => {
          try { const y = await api(`/api/admin/employees/${id}/onboarding/${c.dataset.obk}`, { method: 'POST', json: { done: c.checked } }); draw(y); bind(); }
          catch (e) { toast(e.message, true); c.checked = !c.checked; }
        });
        try { draw(await api(`/api/admin/employees/${id}/onboarding`)); bind(); } catch (e) { toast(e.message, true); }
      });
      $$('#sp-emp [data-to]').forEach(b => b.onclick = () => openForm({ title: 'Record time off', defs: [{ name: 'start_date', label: 'From', type: 'date' }, { name: 'end_date', label: 'To', type: 'date' }, { name: 'reason', label: 'Reason', wide: true }], submit: x => api(`/api/admin/employees/${b.dataset.to}/timeoff`, { method: 'POST', json: x }), after: x => { toast(x.needs_reassignment.length ? `Saved. ${x.needs_reassignment.length} job(s) need a new crew member.` : 'Time off saved'); loadDispatch(); drawDispTab(); } }));
      $$('#sp-emp [data-pin]').forEach(b => b.onclick = async () => { const pin = await askText('Set a 4 to 8 digit PIN for crew sign-in. Give it to them in person; it is not shown again.'); if (!pin) return; try { const x = await api('/api/admin/employees/' + b.dataset.pin + '/crew-pin', { method: 'POST', json: { pin: pin.trim() } }); toast('PIN set. Sign in with ' + (x.login || 'their phone or email') + ' and the PIN at brightclean.net/crew'); } catch (err) { toast(err.message, true); } });
      $$('#sp-emp [data-newlink]').forEach(b => b.onclick = async () => { if (!confirm('Make a new crew link? The old link stops working and this person is signed out of the crew page on every phone.')) return; try { await api(`/api/admin/employees/${b.dataset.newlink}`, { method: 'PATCH', json: { new_link: true } }); const x = await api(`/api/admin/employees/${b.dataset.newlink}/link`); const url = location.origin + x.url; try { await navigator.clipboard.writeText(url); toast('New crew link copied. The old link no longer works.'); } catch { await askText('New crew link (private, send by text):', url); } } catch (e) { toast(e.message, true); } });
      $$('#sp-emp [data-link]').forEach(b => b.onclick = async () => { try { const x = await api(`/api/admin/employees/${b.dataset.link}/link`); const url = location.origin + x.url; try { await navigator.clipboard.writeText(url); toast('Crew link copied. Send it to the employee by text.'); } catch { await askText('Crew link (private, send by text):', url); } } catch (e) { toast(e.message, true); } });
      $('#holAdd').onclick = () => openForm({ title: 'Add company holiday', defs: [{ name: 'date', label: 'Date', type: 'date' }, { name: 'name', label: 'Name' }], submit: x => api('/api/admin/holidays', { method: 'POST', json: x }), after: x => { toast(x.affected.length ? `Holiday saved. ${x.affected.length} scheduled job(s) fall on it.` : 'Holiday saved'); drawDispTab(); } });
    } else if (disp.tab === 'time') {
      const r = await api('/api/admin/time');
      $('#sp-time').innerHTML = `<div class="sumbar card"><div><span>Hours (14 days)</span><b>${(r.totals.minutes / 60).toFixed(1)}</b></div><div><span>Approved labor cost</span><b>${r.totals.cost == null ? '—' : money(r.totals.cost)}</b>${r.totals.cost == null ? '' : `<small>${money(r.totals.pending_cost || 0)} not yet approved</small>`}</div><div><span>Clocked in now</span><b>${r.totals.open}</b></div><div><span>Awaiting approval</span><b>${r.totals.unapproved}</b></div></div>
        <button class="btn" id="timeAdd">Add time entry</button>
        <div class="tablewrap card" style="padding:0;margin-top:10px"><table class="t"><thead><tr><th>Employee</th><th>Job / project</th><th>In</th><th>Out</th><th class="num">Hours</th><th class="num">Cost</th><th>Source</th><th></th></tr></thead><tbody>${r.entries.map(t => `<tr><td>${esc(t.name)}</td><td>${esc(t.visit_title || '')}<small>${esc(t.project_name || '')}</small></td><td>${fmtWhen(t.clock_in)}</td><td>${t.clock_out ? fmtWhen(t.clock_out) : '<span class="badge green">On the clock</span>'}</td><td class="num">${t.minutes ? (t.minutes / 60).toFixed(2) : '—'}</td><td class="num">${money(t.cost)}</td><td>${esc(t.source)}${t.time_flag ? `<br><small class="muted">${esc(t.time_flag)}</small>` : ''}</td><td>${t.approved_by ? `<small class="muted">Approved by ${esc(t.approved_by)}</small>${state.me && ['owner', 'manager'].includes(state.me.role) ? ` <button class="btn small ghost" data-adj="${t.id}">Correct</button>` : ''}` : t.clock_out ? `<button class="btn small" data-ap="${t.id}">Approve</button> <button class="btn small ghost" data-fix="${t.id}">Correct</button>` : `<button class="btn small ghost danger" data-endtime="${t.id}">End clock-in</button>`}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="8">No time recorded yet. Crews check in and out from their crew link.</td></tr>'}</tbody></table></div>`;
      $$('#sp-time [data-endtime]').forEach(b => b.onclick = async () => { if (!confirm('End this clock-in now? The time is recorded up to now.')) return; try { await api(`/api/admin/time/${b.dataset.endtime}/close`, { method: 'POST' }); toast('Clock-in ended'); drawDispTab(); } catch (e) { toast(e.message, true); } });
      if (!['owner', 'manager'].includes(state.me && state.me.role)) $$('#sp-time [data-ap]').forEach(el => { el.style.display = 'none'; });
      // Missed clock-in or wrong times: correct an unapproved entry. The reason is kept on the entry.
      const localInput = iso => { const d = new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
      $$('#sp-time [data-fix]').forEach(b => b.onclick = () => { const t = r.entries.find(x => String(x.id) === b.dataset.fix); if (!t) return; openForm({ title: 'Correct time entry', sub: `${t.name}: for a missed clock-in or wrong times. Approved time cannot be changed here.`, defs: [{ name: 'clock_in', label: 'Start', type: 'datetime-local' }, { name: 'clock_out', label: 'End', type: 'datetime-local' }, { name: 'reason', label: 'Reason (required, e.g. forgot to clock in)', wide: true }], values: { clock_in: localInput(t.clock_in), clock_out: localInput(t.clock_out) }, submit: x => api(`/api/admin/time/${t.id}/correct`, { method: 'POST', json: { clock_in: new Date(x.clock_in).toISOString(), clock_out: new Date(x.clock_out).toISOString(), reason: x.reason } }), after: () => { toast('Time corrected. The reason is kept on the entry.'); drawDispTab(); } }); });
      // Approved time (owner only): the entry is kept, and the cost change is posted to the ledger in today's period.
      $$('#sp-time [data-adj]').forEach(b => b.onclick = () => { const t = r.entries.find(x => String(x.id) === b.dataset.adj); if (!t) return; openForm({ title: 'Correct approved time', sub: `${t.name}: this changes approved time. The cost difference is posted to the ledger in today's period, and the approved entry is kept. Pay already sent through ADP is not changed.`, defs: [{ name: 'clock_in', label: 'Start', type: 'datetime-local' }, { name: 'clock_out', label: 'End', type: 'datetime-local' }, { name: 'reason', label: 'Reason (required)', wide: true }], values: { clock_in: localInput(t.clock_in), clock_out: localInput(t.clock_out) }, submit: x => api(`/api/admin/time/${t.id}/adjust`, { method: 'POST', json: { clock_in: new Date(x.clock_in).toISOString(), clock_out: new Date(x.clock_out).toISOString(), reason: x.reason } }), after: () => { toast('Approved time corrected. The change is posted to the ledger.'); drawDispTab(); } }); });
      $$('#sp-time [data-ap]').forEach(b => b.onclick = async () => { try { const x = await api(`/api/admin/time/${b.dataset.ap}/approve`, { method: 'POST' }); toast(x.posted ? `Approved. ${money(x.cost)} labor posted to the project.` : 'Approved'); drawDispTab(); } catch (e) { toast(e.message, true); } });
      $('#timeAdd').onclick = async () => { const em = disp.emps || await api('/api/admin/employees'); openForm({ title: 'Add time entry', defs: [{ name: 'employee_id', label: 'Employee', type: 'select', options: em.employees.map(e => [e.id, e.name]) }, { name: 'clock_in', label: 'Start', type: 'datetime-local' }, { name: 'clock_out', label: 'End', type: 'datetime-local' }, { name: 'note', label: 'Note', wide: true }], submit: x => api('/api/admin/time', { method: 'POST', json: { ...x, clock_in: new Date(x.clock_in).toISOString(), clock_out: new Date(x.clock_out).toISOString() } }), after: () => { toast('Time entry added'); drawDispTab(); } }); };
    }
  }
  function editEmployee(e) {
    openForm({ title: e ? 'Edit employee' : 'Add employee', defs: [{ name: 'name', label: 'Name' }, { name: 'role', label: 'Role', type: 'select', options: ['Cleaner', 'Lead', 'Supervisor', 'Window tech', 'Driver', 'Inspector'] }, { name: 'phone', label: 'Mobile phone' }, { name: 'email', label: 'Email (for dispatch notices)' }, { name: 'crew', label: 'Crew (e.g. A)' }, { name: 'payroll_id', label: 'Payroll file number (ADP)' }, { name: 'skills', label: 'Skills / certifications (comma separated)', wide: true }, { name: 'hourly_rate', label: 'Hourly rate ($)' }, { name: 'max_week_hours', label: 'Weekly hour limit' }, { name: 'day_start', label: 'Usual start', type: 'time' }, { name: 'day_end', label: 'Usual end', type: 'time' }, { name: 'work_days', label: 'Work days (1=Mon … 7=Sun)' }],
      values: e || { role: 'Cleaner', max_week_hours: 40, day_start: '07:00', day_end: '17:00', work_days: '1,2,3,4,5' }, submit: b => api(e ? '/api/admin/employees/' + e.id : '/api/admin/employees', { method: e ? 'PATCH' : 'POST', json: b }), after: () => { toast('Saved'); loadDispatch(); if (disp.tab === 'emp') drawDispTab(); } });
  }
  // Crew member panel: who they are, how to reach them, their status and this month's time. Message and Edit from here.
  async function openCrewMember(e) {
    if (!e) return;
    const from = todayISO().slice(0, 8) + '01', to = todayISO();
    let entries = [];
    try { entries = ((await api(`/api/admin/time?from=${from}&to=${to}`)).entries || []).filter(t => t.employee_id === e.id); } catch (err) { toast(err.message, true); }
    const mins = entries.reduce((s, t) => s + (t.minutes || 0), 0), cost = entries.reduce((s, t) => s + (t.cost || 0), 0);
    // Upcoming jobs: this week and next, from the dispatch board, where this person is on the crew.
    const today0 = todayISO(), in7 = (() => { const d = new Date(); d.setDate(d.getDate() + 7); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
    const jobs = []; const seen = new Set();
    try {
      const [a, b] = await Promise.all([api('/api/admin/dispatch/board?date=' + today0), api('/api/admin/dispatch/board?date=' + in7)]);
      for (const v of [...(a.visits || []), ...(b.visits || [])]) if (v.date >= today0 && (v.crew || []).some(c => c.id === e.id) && !seen.has(v.id)) { seen.add(v.id); jobs.push(v); }
      jobs.sort((x, y) => (x.date + (x.start_time || '')).localeCompare(y.date + (y.start_time || '')));
    } catch { /* the board is optional here */ }
    const jobsHtml = jobs.length ? `<ul class="plain">${jobs.slice(0, 20).map(v => `<li>${esc(fmtDate(v.date))}${v.start_time ? ' ' + esc(v.start_time) : ''} · <b>${esc(v.title || 'Job')}</b> <small class="muted">${esc(v.customer_company || v.customer_name || v.project_name || '')}</small></li>`).join('')}</ul>` : '<p class="muted">No jobs on the schedule in the next two weeks.</p>';
    const status = !e.active ? 'Inactive' : e.off ? 'Off: ' + e.off : e.available ? 'Available' : 'Busy';
    const tiles = [['Status', esc(status)], ['Role', esc(e.role || '—')], ['Crew', esc(e.crew || '—')],
      ['Phone', e.phone ? `<span>${esc(e.phone)}</span>` : '<span class="muted">None on file</span>'],
      ['Email', e.email ? `<a href="mailto:${esc(e.email)}">${esc(e.email)}</a>` : '<span class="muted">None on file</span>'],
      ['Hours this month', (mins / 60).toFixed(1)], ['Labor cost this month', money(cost)]];
    openDrawer({ title: e.name, sub: `${e.role || 'Crew'}${e.crew ? ' · Crew ' + e.crew : ''}`,
      body: `<div class="snaptiles">${tiles.map(([k, v]) => `<div class="snaptile"><small>${esc(k)}</small><b>${v}</b></div>`).join('')}</div>
        <h3 class="secth">Upcoming jobs</h3>${jobsHtml}
        <h3 class="secth">Time this month</h3>${entries.length ? `<div class="tablewrap" style="padding:0"><table class="t"><thead><tr><th>Date</th><th>Job</th><th class="num">Hours</th></tr></thead><tbody>${entries.slice(0, 50).map(t => `<tr><td>${esc(fmtDate(String(t.clock_in).slice(0, 10)))}</td><td>${esc(t.visit_title || t.project_name || '—')}</td><td class="num">${((t.minutes || 0) / 60).toFixed(2)}</td></tr>`).join('')}</tbody></table></div>${entries.length > 50 ? `<p class="muted">Showing the latest 50 of ${entries.length}.</p>` : ''}` : '<p class="muted">No time recorded this month.</p>'}`,
      footer: '<button class="btn ghost" data-close>Close</button><button class="btn ghost" id="cmemMsg" type="button">Message</button><button class="btn" id="cmemEdit" type="button">Edit</button>' });
    $('#cmemMsg').onclick = () => { closeDrawer(); openCrewMessages(e.id).catch(err => toast(err.message, true)); };
    $('#cmemEdit').onclick = () => { closeDrawer(); editEmployee(e); };
  }
  // Messages with crew members: the list of conversations, one thread, and a reply (email or text to the crew member)
  async function openCrewMessages(eid) {
    if (!eid) {
      const r = await api('/api/admin/crew-messages');
      openDrawer({ title: 'Crew messages', sub: 'Messages from your crew, and your replies', body: r.threads.length ? '<ul class="attn">' + r.threads.map(t => `<li data-cm="${t.id}" style="cursor:pointer"><span><b>${esc(t.name)}</b><small>${esc(t.last_body || '')}</small></span><span class="r">${t.unread ? `<span class="badge red">${t.unread} new</span>` : ''}<small>${esc(ago(t.last_at))}</small></span></li>`).join('') + '</ul>' : '<p class="empty">No crew messages yet.</p>', footer: '<button class="btn ghost" data-close>Close</button>' });
      $$('#drawerRoot [data-cm]').forEach(li => li.onclick = () => openCrewMessages(li.dataset.cm));
      return;
    }
    const r = await api(`/api/admin/crew-messages/${eid}`);
    const bubbles = r.messages.length ? r.messages.map(m => `<div style="max-width:85%;padding:8px 12px;border-radius:12px;margin:6px 0;${m.direction === 'office' ? 'margin-left:auto;background:#e6f0fd' : 'background:#f1f5f9'}"><small class="muted">${m.direction === 'office' ? 'Office' : esc(r.employee.name)} · ${esc(fmtWhen(m.created_at))}</small><div>${esc(m.body)}</div></div>`).join('') : '<p class="empty">No messages yet.</p>';
    openDrawer({ title: r.employee.name, sub: 'Messages with this crew member', body: `<div>${bubbles}</div><form id="cmForm" style="margin-top:10px"><textarea name="body" rows="3" placeholder="Reply to ${esc(r.employee.name)}" style="width:100%"></textarea></form>`, footer: '<button class="btn ghost" id="cmBack">All messages</button><button class="btn" id="cmSend">Send</button>' });
    $('#cmBack').onclick = () => openCrewMessages();
    $('#cmSend').onclick = async () => {
      const body = $('#cmForm textarea').value.trim(); if (!body) return toast('Write a message first', true);
      try { const x = await api(`/api/admin/crew-messages/${eid}`, { method: 'POST', json: { body } }); toast(x.reached ? 'Sent by ' + x.reached : 'Saved. Could not reach them by email or text.', !x.reached); openCrewMessages(eid); }
      catch (e) { toast(e.message, true); }
    };
  }

  async function openJob(id) {
    let c, v;
    try { [c] = await Promise.all([api(`/api/admin/dispatch/visits/${id}/candidates`)]); disp.board = await api('/api/admin/dispatch/board?date=' + todayISO()); v = disp.board.visits.find(x => x.id === id) || (schedState.visits || []).find(x => x.id === id); } catch (e) { return toast(e.message, true); }
    if (!v) { const r = await api('/api/admin/dispatch/board?date=' + (schedState.visits.find(x => x.id === id) || {}).date); v = r.visits.find(x => x.id === id); }
    const crew = c.candidates.filter(x => x.assigned), list = (v.checklist || []);
    // Review: a submitted job waits for the office; a returned one shows what to fix
    const rv = v.review_status || '';
    // A closed job (done, cancelled or skipped) is final: no crew, unit, time or schedule changes; only viewing and Close remain
    const closed = ['Done', 'Cancelled', 'Skipped'].includes(v.status);
    const reviewBlock = rv === 'Submitted' ? `<div style="padding:10px;border:1px solid #f5c26b;border-radius:10px;background:#fff8e6;margin:10px 0"><b>Waiting for your review</b><p class="muted" style="margin:4px 0">Check the Before and After photos and the checklist, then approve or send it back.</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="jApprove" type="button">Approve</button><button class="btn ghost danger" id="jReturn" type="button">Send back</button></div></div>`
      : rv === 'Returned' ? `<p class="muted">Sent back to the crew${v.review_note ? ': ' + esc(v.review_note) : ''}. Waiting for them to fix it and submit again.</p>`
      : rv === 'Approved' ? `<p class="muted">Approved${v.reviewed_by ? ' by ' + esc(v.reviewed_by) : ''}${v.status === 'Done' ? ' and complete.' : '. Not complete yet: the crew must check out, or mark it complete below.'}</p>${v.status !== 'Done' ? `<button class="btn" id="jComplete" type="button">Mark job complete</button>` : ''}` : '';
    // Photos taken on this job, shown above the review buttons so the office can check them
    let photos = [], units = [], notes = [], trackLink = '', clientEmail = null, timeInfo = null, moneyInfo = null, arrivalInfo = null, openEntries = []; try { const pj = await api(`/api/admin/visits/${id}/photos`); photos = pj.photos || []; units = pj.units || []; openEntries = pj.open_entries || []; notes = pj.notes || []; trackLink = pj.track_url || ''; clientEmail = pj.client_email || null; timeInfo = pj.time || null; moneyInfo = pj.money || null; arrivalInfo = pj.arrival || null; } catch { photos = []; notes = []; }
    // Crew still clocked in: the job cannot be completed until they check out, so the office can end the clock-in here
    const openBlock = openEntries.length ? `<div style="padding:10px;border:1px solid #f5c26b;border-radius:10px;background:#fff8e6;margin:10px 0"><b>Still clocked in</b><p class="muted" style="margin:4px 0">The job cannot be marked complete until everyone has checked out.</p>${openEntries.map(x => `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0"><span>${esc(x.name)} since ${esc(fmtWhen(x.clock_in))}</span><button class="btn ghost" type="button" data-open-end="${x.id}">End clock-in now</button></div>`).join('')}</div>` : '';
    const fmtMins = m => { m = Math.max(0, Math.round(m || 0)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
    const money = s => '$' + Number(s || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const timeLine = (timeInfo && timeInfo.on_site_minutes !== undefined ? `<p class="muted" style="margin:4px 0">Time on site: <b>${fmtMins(timeInfo.on_site_minutes)}</b>${timeInfo.on_break_now ? ' · <b>on a break now</b>' : ''}${timeInfo.break_minutes ? ' · breaks ' + fmtMins(timeInfo.break_minutes) : ''}</p>` : '')
      + (arrivalInfo ? `<p class="muted" style="margin:4px 0">Arrival location: <a href="${esc(safeSrc(arrivalInfo.map))}" target="_blank" rel="noopener">${Number(arrivalInfo.lat).toFixed(5)}, ${Number(arrivalInfo.lng).toFixed(5)}</a>${arrivalInfo.accuracy ? ' (within ' + Math.round(arrivalInfo.accuracy) + ' m)' : ''}. Recorded from the phone at check-in; not checked against the address.</p>` : '')
      + (moneyInfo ? `<p class="muted" style="margin:4px 0">Labor on this job: <b>${moneyInfo.hours} h</b> · <b>${money(moneyInfo.labor_cost)}</b> (from payroll hourly rates, before burden)${moneyInfo.has_project ? `<br>Project invoiced so far: <b>${money(moneyInfo.project_invoiced)}</b> (all jobs on this project)` : ''}`
        + (moneyInfo.pending_hours ? `<br>Not yet approved: <b>${moneyInfo.pending_hours} h</b> (about ${money(moneyInfo.pending_labor_cost)}), not in the figures above` : '')
        + `<br>Approved units on this job: <b>${moneyInfo.units_done}</b> worth <b>${money(moneyInfo.unit_value)}</b>${moneyInfo.units_unpriced ? ` · ${moneyInfo.units_unpriced} with no price yet` : ''}`
        + `<br>Job result before burden: <b style="color:${moneyInfo.profit_before_burden < 0 ? '#c0362d' : 'inherit'}">${money(moneyInfo.profit_before_burden)}</b>`
        + (moneyInfo.entries_without_rate ? `<br><span style="color:#c0362d">${moneyInfo.entries_without_rate} time entr${moneyInfo.entries_without_rate === 1 ? 'y has' : 'ies have'} no hourly rate, so their labor counts as $0. Set the rate on the employee.</span>` : '') + `</p>` : '');
    // Units on this job: each one is approved or sent back on its own, before the job as a whole is reviewed
    const unitLabel = s => ({ 'In progress': 'In progress', Submitted: 'Done by crew, check it', Correction: 'Sent back', Done: 'Approved' }[s] || s);
    const unitPhotos = (u, stage) => ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'].filter(a => (u.progress.photos || []).some(p => p.stage === stage && p.area === a && p.count > 0)).length;
    const unitBlock = units.length ? `<h3 class="secth">Units (${units.length})</h3>${units.map(u => `<div style="padding:8px 10px;border-radius:10px;background:#f1f5f9;margin:6px 0"><div><b>Unit ${esc(u.unit_number)}</b> <small class="muted">${esc([u.building, floorTxt(u.floor), u.phase].filter(Boolean).join(' · '))}</small> <span class="badge">${esc(unitLabel(u.status))}</span></div><small class="muted">Before ${unitPhotos(u, 'Before')}/4 · After ${unitPhotos(u, 'After')}/4 · ${u.progress.checklist_total ? 'Checklist ' + (u.progress.checklist_total - u.progress.checklist_open) + '/' + u.progress.checklist_total : 'No checklist items on this job'}${u.submitted_at ? ' · sent ' + fmtWhen(u.submitted_at) : ''}</small>${u.review_note ? `<div class="why wrn">${esc(u.review_note)}</div>` : ''}${u.notes ? `<div class="why">Crew note: ${esc(u.notes)}</div>` : ''}${(u.history || []).length ? `<details style="margin-top:4px"><summary>History (${u.history.length})</summary>${u.history.map(h => `<div><small class="muted">${fmtWhen(h.at)}${h.actor ? ' · ' + esc(h.actor) : ''}</small> ${esc(h.action)}${h.detail ? ': ' + esc(h.detail) : ''}</div>`).join('')}</details>` : ''}${u.status !== 'Done' ? `<div style="margin-top:6px"><button class="btn small ghost danger" data-unit-remove="${u.id}" type="button">Remove unit from job</button></div>` : ''}${u.status === 'Submitted' ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px"><button class="btn small" data-unit-approve="${u.id}" type="button">Approve unit</button><button class="btn small ghost danger" data-unit-return="${u.id}" type="button">Send unit back</button></div>` : ''}</div>`).join('')}` : '';
    // Whole project on this job: one step to put every unit of the project on it, for the crew already on the job
    const canAssignUnits = !!v.project_id && !['Cancelled', 'Skipped', 'Done'].includes(v.status) && ['owner', 'manager', 'supervisor'].includes(state.me && state.me.role);
    // Pick the units for this job's crew from the project's units; the list loads after the drawer opens
    const addAllBlock = canAssignUnits ? `<div id="unitPick" style="margin:8px 0"><h3 class="secth">Add units to this job</h3><p class="muted" style="margin:4px 0">Tick the units the crew on this job will clean. Each ticked unit is given to the crew already on the job.</p><p class="muted">Loading the project's units…</p></div><div id="unitAdd"></div>` : '';
    // Client tracking: a private link for the client to follow this job, no sign-up needed
    const trackBlock = `<h3 class="secth">Client tracking</h3><p class="muted" style="margin:4px 0">The client follows this job at the link below. No sign-up needed.</p><div style="word-break:break-all;font-size:13px">${esc(trackLink)}</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0"><button class="btn small ghost" id="jCopyTrack" type="button">Copy link</button><button class="btn small" id="jSendTrack" type="button">Email link to client</button></div><p class="muted" style="margin:0 0 8px">${clientEmail ? 'Client email: ' + esc(clientEmail) : 'No client email on this job. Copy the link and send it yourself.'}</p>`;
    // Notes the crew wrote on this job: what was done, or anything that happened
    const noteBlock = notes.length ? `<h3 class="secth">Crew notes (${notes.length})</h3>${notes.map(n => `<div style="padding:8px 10px;border-radius:10px;background:#f1f5f9;margin:6px 0"><small class="muted">${esc(n.by || 'Crew')} · ${fmtWhen(n.created_at)}</small><div style="white-space:pre-wrap">${esc(n.body)}</div></div>`).join('')}` : '';
    const photoBlock = photos.length ? `<h3 class="secth">Photos (${photos.length})</h3><div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px">${photos.map(p => `<figure style="margin:0"><button type="button" class="linklike" data-open-photo="${p.id}" style="display:block;width:100%;padding:0;border:0;background:none;cursor:pointer"><img data-photo-src="${esc(p.file_url)}" alt="${esc(p.title)}" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#eef3f9"></button><figcaption class="muted" style="font-size:12px">${esc(p.title)}</figcaption></figure>`).join('')}</div>` : '<p class="muted">No photos on this job yet.</p>';
    openDrawer({ title: v.title, sub: `${fmtDate(v.date)} · ${esc(v.start_time || '')}${v.end_time ? '–' + esc(v.end_time) : ''} · ${esc(v.type)} · ${esc(v.status)}${v.dispatched_at ? ' · dispatched ' + fmtWhen(v.dispatched_at) : ''}`,
      body: `<p>${esc(v.address || '')}${v.address ? ` · <a href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(v.address)}" target="_blank" rel="noopener">Directions</a>` : ''}</p>
        ${v.on_my_way_at ? `<p class="muted">On the way to the client · ${fmtWhen(v.on_my_way_at)}</p>` : ''}${v.arrived_lat != null && v.arrived_lng != null ? `<p class="muted">Arrival location: <a href="https://www.google.com/maps/search/?api=1&query=${Number(v.arrived_lat)},${Number(v.arrived_lng)}" target="_blank" rel="noopener">open map</a>${v.arrived_accuracy ? ' (about ' + Math.round(Number(v.arrived_accuracy)) + ' m)' : ''}</p>` : ''}${v.moved_from ? `<p class="muted">Moved from ${esc(v.moved_from)}</p>` : ''}
        ${v.arrived_at || v.completed_at ? `<p class="muted">${v.arrived_at ? 'Arrived ' + fmtWhen(v.arrived_at) : ''}${v.departed_at ? ' · left ' + fmtWhen(v.departed_at) : ''}${v.completed_at ? ' · completed ' + fmtWhen(v.completed_at) : ''}</p>` : ''}
        <h3 class="secth">Crew (${crew.length}${v.crew_needed ? ' of ' + v.crew_needed : ''})</h3><p class="muted">${esc(c.basis)}</p>
        <ul class="cand">${c.candidates.map(x => `<li><span style="flex:1;min-width:0"><b>${esc(x.name)}</b> <small class="muted">${esc(x.role || '')}${x.crew ? ' · Crew ' + esc(x.crew) : ''} · ${x.week_hours} h that week</small>${c.recommended.includes(x.id) ? ' <span class="badge green">Recommended</span>' : ''}${x.block.length ? `<div class="why blk">${esc(x.block.join('; '))}</div>` : ''}${x.warn.length ? `<div class="why wrn">${esc(x.warn.join('; '))}</div>` : ''}</span>
          ${x.assigned ? (closed ? '' : `<button class="btn small ghost" data-un="${x.id}">Remove</button>`) : (x.block.length || ['Cancelled', 'Skipped', 'Done'].includes(v.status)) ? '' : `<button class="btn small" data-as="${x.id}" data-ot="${x.warn.some(w => /^overtime/.test(w)) ? 1 : 0}">Assign</button>`}</li>`).join('') || '<li class="muted">No employees yet. Add employees under the Employees tab.</li>'}</ul>
        ${timeLine}${reviewBlock}${openBlock}${trackBlock}${photoBlock}${addAllBlock}${unitBlock}${noteBlock}<form class="ig" id="jobForm" style="margin-top:12px"><div class="wide"><label>Instructions for the crew</label><textarea name="instructions" rows="2">${esc(v.instructions || '')}</textarea></div><div class="wide"><label>Equipment &amp; supplies</label><input name="equipment" value="${esc(v.equipment || '')}"></div><div class="wide"><label>Rooms and areas (one per line)</label><textarea name="rooms" rows="2">${esc(v.rooms || '')}</textarea></div><div class="wide"><label>Customer requests</label><textarea name="customer_requests" rows="2">${esc(v.customer_requests || '')}</textarea></div><div><label>Crew needed</label><input name="crew_needed" inputmode="numeric" value="${esc(v.crew_needed || '')}"></div><div><label>Priority</label><select name="priority">${['Low', 'Normal', 'High', 'Urgent'].map(p => `<option${(v.priority || 'Normal') === p ? ' selected' : ''}>${p}</option>`).join('')}</select></div>
          <div class="wide"><label>Checklist (one item per line)</label><textarea name="checklist" rows="3">${esc(list.map(x => x.text || x.title || '').join('\n'))}</textarea></div></form>`,
      footer: closed ? '<button class="btn ghost" data-close>Close</button>' : `<button class="btn ghost" data-close>Close</button><button class="btn ghost" id="jEdit">Edit details</button><button class="btn ghost" id="jMove">Move</button><button class="btn ghost danger" id="jSkip">Skip</button><button class="btn ghost" id="jSave">Save</button>${['Cancelled', 'Skipped', 'Done'].includes(v.status) ? '' : `<button class="btn" id="jDispatch">${v.dispatched_at ? 'Re-send to crew' : 'Confirm dispatch'}</button>`}` });
    // Photo files need the sign-in token, so load each one as a blob and open it in a new tab on click
    const loadJobPhotos = async () => { for (const img of $$('#drawerRoot img[data-photo-src]')) { try { const r = await fetch(img.dataset.photoSrc, { headers: { 'X-BC-CSRF': '1' } }); if (!r.ok) throw new Error('photo'); img.src = URL.createObjectURL(await r.blob()); } catch { img.alt = 'Photo could not load'; } } };
    loadJobPhotos();
    $$('#drawerRoot [data-open-photo]').forEach(b => b.onclick = () => { const img = b.querySelector('img'); if (img && img.src.startsWith('blob:')) window.open(img.src, '_blank'); });
    // Add a unit typed in by the office: saved to the project's units, then given to the crew on this job
    if (canAssignUnits) {
      const addBox = $('#unitAdd');
      if (addBox) {
        addBox.innerHTML = `<h3 class="secth">Add a unit yourself</h3><p class="muted" style="margin:4px 0">For a unit that is not on the project list yet. It is saved to the project's units and given to the crew on this job.</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
            <div><label class="muted" style="font-size:12px">Unit number *</label><input id="uNum" placeholder="e.g. 201"></div>
            <div><label class="muted" style="font-size:12px">Building</label><input id="uBld" placeholder="optional"></div>
            <div><label class="muted" style="font-size:12px">Area or room</label><input id="uArea" placeholder="optional"></div>
            <div><label class="muted" style="font-size:12px">Detail</label><input id="uDet" placeholder="optional"></div>
            <button class="btn small" type="button" id="uAddGo">Add unit to this job</button>
          </div>`;
        $('#uAddGo').onclick = async () => {
          const num = ($('#uNum').value || '').trim();
          if (!num) return toast('Type the unit number first.', true);
          try {
            const made = await api(`/api/admin/pm/projects/${v.project_id}/units`, { method: 'POST', json: { unit_number: num, building: $('#uBld').value.trim(), area: $('#uArea').value.trim(), unit_detail: $('#uDet').value.trim() } });
            const out = await api(`/api/admin/pm/projects/${v.project_id}/units/assign`, { method: 'POST', json: { visit_id: id, employee_ids: crew.map(x => x.id), unit_ids: [made.unit.id], allow_unassigned: !crew.length } });
            toast(`Unit ${num} added to this job${crew.length ? ' and given to the crew' : ' (no crew yet; give it to crew when they are on the job)'}${(out.skipped || []).length ? ' (not added: ' + out.skipped[0].reason + ')' : ''}`); re();
          } catch (e) { toast(e.message, true); }
        };
      }
    }
    if (canAssignUnits) (async () => {
      const box = $('#unitPick'); if (!box) return;
      let r; try { r = await api(`/api/admin/pm/projects/${v.project_id}/units`); } catch (e) { box.innerHTML = `<h3 class="secth">Add units to this job</h3><p class="muted">${esc(e.message)}</p>`; return; }
      const onJob = new Set(units.map(u => u.project_unit_id).filter(Boolean));
      const avail = (r.units || []).filter(u => u.active && !onJob.has(u.id));
      const head = '<h3 class="secth">Add units to this job</h3>';
      if (!(r.units || []).length) { box.innerHTML = head + '<p class="muted">This project has no units yet. Add them on the project Units tab first.</p>'; return; }
      if (!avail.length) { box.innerHTML = head + '<p class="muted">Every unit on this project is already on this job.</p>'; return; }
      box.innerHTML = head + `<p class="muted" style="margin:4px 0">Tick the units the crew on this job will clean. Each ticked unit is given to the crew already on the job.</p>
        <div style="display:flex;gap:8px;margin-bottom:6px"><button class="btn small ghost" type="button" id="upAll">Select all</button><button class="btn small ghost" type="button" id="upNone">Clear</button></div>
        <div style="max-height:260px;overflow:auto;border:1px solid #e2e8f0;border-radius:10px;padding:6px">${avail.map(u => `<label style="display:flex;gap:8px;align-items:center;padding:4px 2px;cursor:pointer"><input type="checkbox" data-pick="${u.id}"><span><b>${esc(u.unit_type || 'Unit')} ${esc(u.unit_number)}</b> <small class="muted">${esc([u.building, floorTxt(u.floor), u.area, u.room].filter(Boolean).join(' · '))}</small></span></label>`).join('')}</div>
        <div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn small" type="button" id="upGo">Add selected units to this job</button><small class="muted" id="upCount">0 selected</small></div>`;
      const boxes = () => [...box.querySelectorAll('[data-pick]')];
      const count = () => { const n = boxes().filter(b => b.checked).length; $('#upCount').textContent = n + ' selected'; };
      boxes().forEach(b => b.onchange = count);
      $('#upAll').onclick = () => { boxes().forEach(b => b.checked = true); count(); };
      $('#upNone').onclick = () => { boxes().forEach(b => b.checked = false); count(); };
      $('#upGo').onclick = async () => {
        const ids = boxes().filter(b => b.checked).map(b => Number(b.dataset.pick));
        if (!ids.length) return toast('Tick at least one unit first.', true);
        try { const out = await api(`/api/admin/pm/projects/${v.project_id}/units/assign`, { method: 'POST', json: { visit_id: id, employee_ids: crew.map(x => x.id), unit_ids: ids, allow_unassigned: !crew.length } }); const n = (out.added || []).length + (out.updated || []).length, s = (out.skipped || []).length; toast(`${n} unit${n === 1 ? '' : 's'} added to this job${crew.length ? ' and given to the crew' : ' (no crew yet)'}${s ? ', ' + s + ' skipped' : ''}`); re(); }
        catch (e) { toast(e.message, true); }
      };
    })();
    if ($('#jCopyTrack')) $('#jCopyTrack').onclick = async () => { try { await navigator.clipboard.writeText(trackLink); toast('Link copied'); } catch { await askText('Client tracking link:', { value: trackLink }); } };
    if ($('#jSendTrack')) $('#jSendTrack').onclick = async () => { try { const r = await api(`/api/admin/visits/${id}/send-tracking`, { method: 'POST' }); toast(r.sent ? 'Link emailed to the client' : 'Could not send the email'); } catch (e) { toast(e.message, true); } };
    const re = () => { loadSchedule(); openJob(id); };
    if (!['owner', 'manager', 'supervisor'].includes(state.me && state.me.role)) $$('#drawerRoot [data-as],#drawerRoot [data-un],#jMove,#jSkip,#jDispatch,#drawerRoot [data-unit-approve],#drawerRoot [data-unit-return],#drawerRoot [data-unit-remove],#jApprove,#jReturn').forEach(el => { el.style.display = 'none'; });
    if (closed) $$('#drawerRoot input, #drawerRoot textarea, #drawerRoot select, #drawerRoot button[data-un], #drawerRoot button[data-as], #drawerRoot button[data-unit-approve], #drawerRoot button[data-unit-return], #drawerRoot button[data-unit-remove], #drawerRoot button[data-unit-delphoto]').forEach(el => { el.disabled = true; if (el.tagName === 'BUTTON') el.style.display = 'none'; });
    $$('#drawerRoot [data-as]').forEach(b => b.onclick = async () => { let reason = ''; if (b.dataset.ot === '1') { reason = await askText('This assignment creates overtime. Reason for approving it:'); if (!reason) return; } try { const r = await api(`/api/admin/dispatch/visits/${id}/crew`, { method: 'POST', json: { employee_id: Number(b.dataset.as), override_reason: reason } }); toast(r.warnings && r.warnings.length ? 'Assigned (note: ' + r.warnings.join('; ') + ')' : 'Assigned'); re(); } catch (e) { toast(e.message, true); } });
    $$('#drawerRoot [data-un]').forEach(b => b.onclick = async () => { if (!confirm('Take this person off the visit?')) return; try { await api(`/api/admin/dispatch/visits/${id}/crew`, { method: 'POST', json: { employee_id: Number(b.dataset.un), remove: true } }); re(); } catch (e) { toast(e.message, true); } });
    const rvDo = async decision => {
      let note = ''; if (decision === 'return') { note = await askText('What needs fixing? The crew will see this.'); if (!note) return; }
      try { const r = await api(`/api/admin/visits/${id}/review`, { method: 'POST', json: { decision, note } }); toast(decision === 'approve' ? (r.completed ? 'Approved and marked complete.' : 'Approved. The crew completes the job once they have checked out.') : 'Sent back to the crew.'); re(); }
      catch (e) { toast(e.message, true); re(); }
    };
    $$('#drawerRoot [data-unit-remove]').forEach(b => b.onclick = async () => { if (!confirm('Remove this unit from the job? Its photos and history are deleted too. This cannot be undone.')) return; try { const r = await api(`/api/admin/visits/${id}/units/${b.dataset.unitRemove}`, { method: 'DELETE' }); toast(`Unit removed${r.photos_removed ? ' with ' + r.photos_removed + ' photo(s)' : ''}`); re(); } catch (e) { toast(e.message, true); } });
    $$('#drawerRoot [data-unit-approve]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/visits/${id}/units/${b.dataset.unitApprove}/review`, { method: 'POST', json: { decision: 'approve' } }); toast('Unit approved'); re(); } catch (e) { toast(e.message, true); } });
    $$('#drawerRoot [data-unit-return]').forEach(b => b.onclick = async () => { const note = await askText('What needs fixing on this unit? The crew will see this.'); if (!note) return; try { await api(`/api/admin/visits/${id}/units/${b.dataset.unitReturn}/review`, { method: 'POST', json: { decision: 'return', note } }); toast('Unit sent back to the crew'); re(); } catch (e) { toast(e.message, true); } });
    if ($('#jApprove')) $('#jApprove').onclick = () => rvDo('approve');
    $$('#drawerRoot [data-open-end]').forEach(b => b.onclick = async () => { if (!confirm('End this clock-in now? The time is recorded up to now.')) return; try { await api(`/api/admin/time/${b.dataset.openEnd}/close`, { method: 'POST' }); toast('Clock-in ended'); re(); } catch (e) { toast(e.message, true); } });
    if ($('#jComplete')) $('#jComplete').onclick = async () => { try { await api(`/api/admin/visits/${id}/complete`, { method: 'POST', json: {} }); toast('Job marked complete.'); re(); } catch (e) { toast(e.message, true); } };
    if ($('#jReturn')) $('#jReturn').onclick = () => rvDo('return');
    if ($('#jSave')) $('#jSave').onclick = async () => { const f = formObj($('#jobForm')); try { await api('/api/admin/visits/' + id, { method: 'PATCH', json: { instructions: f.instructions, equipment: f.equipment, rooms: f.rooms, customer_requests: f.customer_requests, crew_needed: f.crew_needed, priority: f.priority, checklist: JSON.stringify(f.checklist.split('\n').map(t => t.trim()).filter(Boolean).map(t => { const o = list.find(x => (x.text || x.title) === t); return o || { text: t, done: false }; })) } }); toast('Saved'); re(); } catch (e) { toast(e.message, true); } };
    if ($('#jEdit')) $('#jEdit').onclick = () => scheduleVisit((schedState.visits || []).find(x => x.id === id) || v);
    if ($('#jDispatch')) $('#jDispatch').onclick = async () => { try { const r = await api(`/api/admin/dispatch/visits/${id}/dispatch`, { method: 'POST' }); toast(`Dispatched to ${r.crew} crew member(s); ${r.notified} notified${(r.not_reached || []).length ? '. Could not reach: ' + r.not_reached.join(', ') + ' (add an email or phone to their record, or share their crew link)' : ''}`, !!(r.not_reached || []).length); re(); } catch (e) { toast(e.message, true); } };
    if ($('#jSkip')) $('#jSkip').onclick = async () => { const reason = await askText('Why is this visit being skipped?'); if (!reason) return; try { await api(`/api/admin/dispatch/visits/${id}/skip`, { method: 'POST', json: { reason } }); toast('Skipped'); closeDrawer(); loadSchedule(); } catch (e) { toast(e.message, true); } };
    if ($('#jMove')) $('#jMove').onclick = () => openForm({ title: 'Move job', defs: [{ name: 'date', label: 'New date', type: 'date' }, { name: 'start_time', label: 'Start', type: 'time' }, { name: 'end_time', label: 'End', type: 'time' }], values: v, submit: async b => { try { return await api(`/api/admin/dispatch/visits/${id}/move`, { method: 'POST', json: b }); } catch (e) { if (/holiday/.test(e.message) && confirm(e.message)) return api(`/api/admin/dispatch/visits/${id}/move`, { method: 'POST', json: { ...b, allow_holiday: true } }); if (/conflicts/.test(e.message) && confirm(e.message + '\n\nMove anyway and remove the conflicting crew members?')) return api(`/api/admin/dispatch/visits/${id}/move`, { method: 'POST', json: { ...b, drop_conflicting: true } }); throw e; } }, after: r => { toast(r.dropped && r.dropped.length ? `Moved. Removed: ${r.dropped.join(', ')}` : 'Moved'); re(); } });
    $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
  }

  async function scheduleVisit(v) {
    const o = schedState.options || { type: ['Site visit', 'Walkthrough', 'Cleaning phase', 'Inspection', 'Punch list', 'Other'], status: ['Scheduled', 'Done', 'Cancelled'] };
    // Crew on this visit now (employee ids), so the picker starts with them selected.
    let crewNow = []; if (v) { try { crewNow = ((await api(`/api/admin/dispatch/visits/${v.id}/candidates`)).candidates || []).filter(x => x.assigned).map(x => x.id); } catch { crewNow = []; } }
    openForm({ title: v ? v.title : 'Schedule a visit', defs: [
      { name: 'title', label: 'Title', wide: true, placeholder: 'Walkthrough – Ridge Office, Level 2' },
      { name: 'type', label: 'Type', type: 'select', options: o.type }, { name: 'date', label: 'Date', type: 'date' },
      { name: 'start_time', label: 'Start', type: 'time' }, { name: 'end_time', label: 'End', type: 'time' },
      { name: 'customer_id', label: 'Customer', type: 'customer' }, { name: 'project_id', label: 'Project', type: 'project' },
      { name: 'crew', label: 'Crew (hold Ctrl or Cmd to pick several)', type: 'crew', wide: true }, { name: 'crew_size', label: 'Crew size', type: 'number' },
      { name: 'address', label: 'Address', wide: true }, { name: 'notes', label: 'Notes', type: 'textarea' },
      ...(v ? [{ name: 'status', label: 'Status', type: 'select', options: o.status }] : [])],
      values: { ...(v || { date: todayISO(), type: 'Site visit' }), crew: crewNow },
      submit: async b => {
        // Crew go through the dispatch rules (time off, double booking, overtime) one person at a time.
        const picked = (b.crew || []).map(Number); delete b.crew;
        const x = v ? await api('/api/admin/visits/' + v.id, { method: 'PATCH', json: b }) : await api('/api/admin/visits', { method: 'POST', json: b });
        const id = v ? v.id : (x.visit || {}).id, problems = [];
        for (const e of crewNow.filter(i => !picked.includes(i))) { try { await api(`/api/admin/dispatch/visits/${id}/crew`, { method: 'POST', json: { employee_id: e, remove: true } }); } catch (err) { problems.push(err.message); } }
        for (const e of picked.filter(i => !crewNow.includes(i))) { try { await api(`/api/admin/dispatch/visits/${id}/crew`, { method: 'POST', json: { employee_id: e } }); } catch (err) { problems.push(err.message); } }
        if (problems.length) toast('Saved, but some crew were not added: ' + problems.join(' '), true);
        return x;
      },
      after: () => { toast(v ? 'Saved' : 'Scheduled'); if (state.view === 'schedule') loadSchedule(); } });
  }

  // ---------- Reports: P&L, aging, labor, projects, schedules ----------
  const rep2 = { tab: 'overview' };
  { const t = new Date(), f = new Date(t.getFullYear(), t.getMonth() - 2, 1); $('#repFrom').value = localISO(f); $('#repTo').value = localISO(t); }
  $$('#repTabs button').forEach(b => b.onclick = () => { rep2.tab = b.dataset.rt; $$('#repTabs button').forEach(x => x.classList.toggle('on', x === b)); $('#v-reports').classList.toggle('alt', rep2.tab !== 'overview'); $('#repNew').hidden = rep2.tab === 'overview'; if (rep2.tab !== 'overview') drawRep2(); });
  $('#repApply').addEventListener('click', () => drawRep2());
  $('#repPdf').addEventListener('click', () => downloadFile({ name: `bright-clean-report-${$('#repFrom').value}-to-${$('#repTo').value}.pdf`, url: `/api/admin/reports/pdf?from=${$('#repFrom').value}&to=${$('#repTo').value}` }));
  async function drawRep2() {
    const q = `from=${$('#repFrom').value}&to=${$('#repTo').value}`, B = $('#repBody'), t = rep2.tab;
    $('#repFrom').closest('.filt').style.display = t === 'aging' || t === 'sched' || t === 'projects' ? 'none' : '';
    try {
      if (t === 'pl') {
        const pid = rep2.project || '';
        const pq = pid ? '&project_id=' + pid : '';
        const f = await api('/api/admin/reports/finance?' + q + pq);
        const mo = await api('/api/admin/reports/monthly?' + q + pq);
        // Same figures as before. This page only lays them out; the calculations are on the server (reports2.js).
        const pct = v => (v == null || Number.isNaN(v) ? '—' : v + '%');
        const costRows = Object.entries(f.cost_by_category || {}).sort((a, b) => b[1] - a[1]);
        const maxCost = Math.max(1, ...costRows.map(([, v]) => v));
        const projRows = (f.projects || []).filter(p => p.invoiced > 0 || p.cost > 0).sort((a, b) => Math.abs(b.profit || 0) - Math.abs(a.profit || 0)).slice(0, 5);
        const checks = f.checks || [];
        const projPick = `<div class="filt"><label>Project <select id="repPl"><option value="">All projects</option>${(f.projects || []).map(p => `<option value="${p.id}" ${String(p.id) === String(pid) ? 'selected' : ''}>${esc(p.name || '#' + p.id)}</option>`).join('')}</select></label></div>`;
        // Booked gross profit comes from the ledger P&L and is company-wide, so it is shown only when no project is selected.
        const led = pid ? null : await api('/api/admin/ledger/pnl?' + q).catch(() => null);
        B.innerHTML = projPick + `<div class="kpis6">${kt('money', 'blue', 'Invoiced (revenue)', money(f.invoiced), `${f.invoices} invoice(s)`)}${kt('check', 'green', 'Collected on those', money(f.collected), '')}${kt('reports', 'amber', 'Recorded costs', money(f.costs), '')}${kt('money', 'teal', 'Job margin', money(f.gross_profit), '')}${kt('scopes', 'navy', 'Gross margin', pct(f.margin), '')}${kt('cal', 'blue', 'Period', fmtDate(f.from), 'to ' + fmtDate(f.to))}${f.operating_expenses != null ? kt('money', 'amber', 'Operating expenses', money(f.operating_expenses), 'Bills and unassigned payroll') + kt('money', 'navy', 'Net profit', money(f.net_profit), 'After operating expenses') : ''}</div>
          <div class="card" style="margin:12px 0"><h2 style="font-size:16px">Revenue against costs, by month</h2>
            ${mo.months.length ? (() => {
              const W = 640, H = 220, pad = 40, bw = Math.max(12, Math.min(48, (W - pad * 2) / mo.months.length / 2.6));
              const max = Math.max(1, ...mo.months.map(m => Math.max(m.revenue, m.costs)));
              const colW = (W - pad * 2) / mo.months.length;
              const bars = mo.months.map((m, i) => {
                const x = pad + i * colW + colW / 2;
                const hr = Math.round(m.revenue / max * (H - 50)), hc = Math.round(m.costs / max * (H - 50));
                return `<g><rect x="${x - bw - 2}" y="${H - 24 - hr}" width="${bw}" height="${hr}" fill="#17904c"><title>${esc(m.month)} revenue ${money(m.revenue)}</title></rect><rect x="${x + 2}" y="${H - 24 - hc}" width="${bw}" height="${hc}" fill="#1f6fd1"><title>${esc(m.month)} costs ${money(m.costs)}</title></rect><text x="${x}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#5d728a">${esc(m.month.slice(5))}</text></g>`;
              }).join('');
              return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Revenue and costs by month">${bars}</svg><p class="muted" style="margin:6px 0 0"><span style="color:#17904c">■</span> Revenue (invoiced) &nbsp; <span style="color:#1f6fd1">■</span> Costs (recorded and approved labor)</p>`;
            })() : '<p class="muted">No revenue or costs in this period.</p>'}
            ${Math.round(mo.revenue * 100) !== Math.round(f.invoiced * 100) || Math.round(mo.costs * 100) !== Math.round(f.costs * 100) ? '<p style="color:#a46a00;margin:6px 0">⚠ The months do not add up to the period totals above, so do not rely on the chart until the data is checked.</p>' : ''}</div>
          <div class="two">
            <div class="card"><h2 style="font-size:16px">Profit and loss</h2>
              <table class="t"><tbody>
                <tr><td>Revenue (invoiced)</td><td class="num">${money(f.invoiced)}</td><td class="num">100%</td></tr>
                <tr><td>Recorded costs</td><td class="num">${money(f.costs)}</td><td class="num">${f.invoiced > 0 ? Math.round(f.costs / f.invoiced * 1000) / 10 + '%' : '—'}</td></tr>
                <tr><td><b>Job margin</b></td><td class="num"><b>${money(f.gross_profit)}</b></td><td class="num"><b>${pct(f.margin)}</b></td></tr>
                ${led ? `<tr><td><b>Booked gross profit (ledger)</b></td><td class="num"><b>${money(led.gross_profit)}</b></td><td class="num">—</td></tr>` : (pid ? '<tr><td colspan="3" class="muted">Booked gross profit is company-wide. Choose All projects to see it.</td></tr>' : '<tr><td colspan="3" class="muted">Booked gross profit is not available for this period.</td></tr>')}
              </tbody></table>
              <p class="muted">Net profit = job margin less operating expenses (recorded bills and unassigned payroll). Costs that were never entered in this system are not included, so net profit can be overstated.</p></div>
            <div class="card"><h2 style="font-size:16px">Cost breakdown</h2>${costRows.length ? costRows.map(([k, v]) => `<div style="margin:8px 0"><div style="display:flex;justify-content:space-between;gap:12px"><span>${esc(k)}</span><span>${money(v)}</span></div><div style="background:#eef2f6;border-radius:4px;height:8px;margin-top:4px"><div style="background:#1f6fd1;height:8px;border-radius:4px;width:${Math.round(v / maxCost * 100)}%"></div></div></div>`).join('') : '<p class="muted">No costs recorded in this period. Record costs on projects, or approve crew time.</p>'}</div>
          </div>
          <div class="two">
            <div class="card"><h2 style="font-size:16px">Project profitability (largest five)</h2>
              ${projRows.length ? `<table class="t"><thead><tr><th>Project</th><th class="num">Invoiced</th><th class="num">Cost</th><th class="num">Profit</th><th class="num">Margin</th></tr></thead><tbody>${projRows.map(p => `<tr><td><b>${esc(p.name || '')}</b><div class="muted">${esc(p.customer_name || '')}</div></td><td class="num">${money(p.invoiced)}</td><td class="num">${money(p.cost)}</td><td class="num">${p.profit == null ? '—' : money(p.profit)}</td><td class="num">${pct(p.margin)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No project has invoices or costs in this period.</p>'}</div>
            <div class="card"><h2 style="font-size:16px">${checks.length ? 'Data needs review before you rely on these numbers' : 'Data checks'}</h2>
              ${checks.length ? checks.map(c => `<p style="margin:6px 0;color:#a46a00">⚠ ${esc(c)}</p>`).join('') : '<p>✅ Checks run: revenue, costs, drafts, project links and unapproved labor. None of these found a gap. Other data (for example, costs not yet entered) is not checked.</p>'}
              <h3 class="secth">How these numbers are calculated</h3><p class="muted">${esc(f.basis)}</p></div>
          </div>`;
        const plSel = $('#repPl'); if (plSel) plSel.onchange = e => { rep2.project = e.target.value; drawRep2(); };
      } else if (t === 'aging') {
        const a = await api('/api/admin/reports/aging');
        B.innerHTML = `<div class="kpis6">${['Current', '1–30', '31–60', '61–90', '90+'].map((k, i) => kt(i < 2 ? 'clock' : 'issues', i === 0 ? 'green' : i < 3 ? 'amber' : 'red', k === 'Current' ? 'Not yet due' : k + ' days late', money(a.buckets[k]), '')).join('')}${kt('money', 'navy', 'Total open', money(a.total), 'as of ' + fmtDate(a.as_of))}</div>
          <div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Customer</th><th class="num">Not due</th><th class="num">1–30</th><th class="num">31–60</th><th class="num">61–90</th><th class="num">90+</th><th class="num">Total</th></tr></thead><tbody>${a.customers.map(c => `<tr><td><b>${esc(c.customer)}</b></td>${['Current', '1–30', '31–60', '61–90', '90+'].map(k => `<td class="num"${k === '90+' && c[k] ? ' style="color:#c0362d;font-weight:700"' : ''}>${c[k] ? money(c[k]) : '—'}</td>`).join('')}<td class="num"><b>${money(c.total)}</b></td></tr>`).join('') || '<tr><td class="emptyrow" colspan="7">No open invoices. 🎉</td></tr>'}</tbody></table></div>
          ${a.invoices.length ? `<div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Invoice</th><th>Customer</th><th>Project</th><th>Due</th><th class="num">Days late</th><th class="num">Balance</th></tr></thead><tbody>${a.invoices.map(i => `<tr class="click" data-rec="invoices:${i.id}"><td>${esc(i.number || '#' + i.id)}</td><td>${esc(i.customer)}</td><td>${esc(i.project || '—')}</td><td>${i.due_date ? fmtDate(i.due_date) : '—'}</td><td class="num">${i.days_late || '—'}</td><td class="num">${money(i.balance)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
        bindOpeners(B);
      } else if (t === 'labor') {
        const l = await api('/api/admin/reports/labor?' + q);
        B.innerHTML = `<div class="kpis6">${kt('clock', 'blue', 'Hours worked', l.totals.hours, '')}${kt('money', 'navy', 'Labor cost', money(l.totals.cost), '')}${kt('issues', 'red', 'Overtime hours', l.totals.overtime_hours, '')}${kt('clock', 'amber', 'Awaiting approval', l.totals.pending_hours + ' h', '')}${kt('leads', 'teal', 'Employees', l.employees.length, '')}${kt('projects', 'blue', 'Projects', l.projects.length, '')}</div>
          <div class="two"><div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Employee</th><th class="num">Hours</th><th class="num">Overtime</th><th class="num">Pending</th><th class="num">Cost</th></tr></thead><tbody>${l.employees.map(e => `<tr><td>${esc(e.name)}</td><td class="num">${e.hours}</td><td class="num"${e.overtime_hours ? ' style="color:#c0362d"' : ''}>${e.overtime_hours || '—'}</td><td class="num">${e.pending_hours || '—'}</td><td class="num">${money(e.cost)}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="5">No time recorded in this period.</td></tr>'}</tbody></table></div>
          <div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Project</th><th class="num">Hours</th><th class="num">Cost</th></tr></thead><tbody>${l.projects.map(p => `<tr><td>${esc(p.project)}</td><td class="num">${p.hours}</td><td class="num">${money(p.cost)}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="3">—</td></tr>'}</tbody></table></div></div><p class="muted">${esc(l.basis || '')}</p>`;
      } else if (t === 'projects') {
        const f = await api('/api/admin/reports/finance?' + q);
        B.innerHTML = `<div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>Project</th><th>Status</th><th class="num">Contract</th><th class="num">Invoiced</th><th class="num">Collected</th><th class="num">Actual cost</th><th class="num">Profit</th><th class="num">Margin</th></tr></thead><tbody>${f.projects.map(p => `<tr class="click" data-rec="projects:${p.id}"><td><b>${esc(p.name || '#' + p.id)}</b><small>${esc(p.company || p.customer_name || '')}</small></td><td>${badge(p.status)}</td><td class="num">${money(p.contract)}</td><td class="num">${money(p.invoiced)}</td><td class="num">${money(p.collected)}</td><td class="num">${money(p.cost)}</td><td class="num">${p.profit == null ? '<span class="muted">no costs</span>' : money(p.profit)}</td><td class="num"${p.margin != null && p.margin < 20 ? ' style="color:#c0362d;font-weight:700"' : ''}>${p.margin == null ? '—' : p.margin + '%'}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="8">No projects yet.</td></tr>'}</tbody></table></div><p class="muted">All invoices and recorded costs to date for each project. Profit is shown only when actual costs are recorded.</p>`;
        bindOpeners(B);
      } else if (t === 'sched') {
        const r = await api('/api/admin/reports/schedules');
        B.innerHTML = `<div class="card"><h2 style="font-size:16px">Scheduled report emails</h2><p class="muted">Weekly reports go out Monday morning for the previous week; monthly reports on the 1st for the previous month. Each email has P&amp;L, receivables, labor and data checks, with a link to the full report.${r.email_ready ? '' : ' <b style="color:#c0362d">Email is not set up yet, so scheduled reports cannot be sent.</b>'}</p>
          ${r.schedules.map(x => `<p style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:6px 0"><b>${esc(x.frequency)}</b> to ${esc(x.recipients)} <small class="muted">${x.last_sent ? 'last sent ' + fmtWhen(x.last_sent) : 'not sent yet'}</small><button class="btn small ghost" data-rs="${x.id}">Send now</button><button class="btn small ghost danger" data-rd="${x.id}">Remove</button></p>`).join('') || '<p class="muted">No scheduled reports.</p>'}
          <form class="inl" id="rsForm"><div><label>Frequency</label><select name="frequency"><option>Weekly</option><option>Monthly</option></select></div><div class="wide"><label>Send to (comma-separated emails)</label><input name="recipients" placeholder="info@brightclean.net"></div><div class="wide"><button class="btn">Add schedule</button></div></form></div>`;
        $('#rsForm').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/admin/reports/schedules', { method: 'POST', json: formObj(ev.target) }); toast('Report scheduled'); drawRep2(); } catch (e) { toast(e.message, true); } };
        $$('#repBody [data-rs]').forEach(b => b.onclick = async () => { b.disabled = true; try { const x = await api(`/api/admin/reports/schedules/${b.dataset.rs}/send`, { method: 'POST' }); toast(`Sent to ${x.sent.join(', ')}${x.failed.length ? ' — failed: ' + x.failed.join('; ') : ''}`); drawRep2(); } catch (e) { toast(e.message, true); b.disabled = false; } });
        $$('#repBody [data-rd]').forEach(b => b.onclick = async () => { if (!confirm('Remove this scheduled report?')) return; try { await api('/api/admin/reports/schedules/' + b.dataset.rd, { method: 'DELETE' }); drawRep2(); } catch (e) { toast(e.message, true); } });
      }
    } catch (e) { B.innerHTML = `<p class="err" style="display:block">${esc(e.message)}</p>`; }
  }

  // ---------- Quality & inspections (mockup layout) ----------
  const qState = { inspections: [], dash: null, templates: [], tab: 'all', sel: null };
  const QTABS = [['all', 'All inspections'], ['pending', 'Pending'], ['failed', 'Failed'], ['corrective', 'Needs correction'], ['reinspect', 'Reinspections'], ['accept', 'Customer acceptance'], ['templates', 'Templates'], ['reports', 'Performance']];
  $('#qualityAdd').addEventListener('click', () => newInspection());
  $('#qTplBtn').addEventListener('click', () => { qState.tab = 'templates'; drawQ(); });
  ['#qSearch', '#qCust', '#qProj'].forEach(x => $(x).addEventListener(x === '#qSearch' ? 'input' : 'change', () => drawQ()));
  $('#qCsv').addEventListener('click', () => { const q = v => `"${csvText(v)}"`; const rows = [['Number', 'Date', 'Area', 'Customer', 'Project', 'Type', 'Template', 'Inspector', 'Crew', 'Score', 'Result', 'Status', 'Failed items'], ...qState.inspections.map(r => [r.number, r.date, r.area, r.customer_company || r.customer_name, r.project_name, r.itype, r.template, r.signed_name || r.inspector, r.crew, r.score, r.passed == null ? '' : r.passed ? 'Passed' : 'Failed', r.status, r.items.filter(i => i.result === 'Fail').map(i => i.label).join('; ')])]; const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' })); a.download = 'inspections.csv'; a.click(); });
  // ---------------- Quality → Customer complaints ----------------
  const CSTAGE_COLOR = { NEW: '#6b7280', TRIAGE: '#6b7280', ASSIGNED: '#1f6fd1', INVESTIGATING: '#1f6fd1', CORRECTIVE_ACTION: '#c77700', REINSPECTION: '#c77700', CUSTOMER_CONFIRMATION: '#7c3aed', RESOLVED: '#1e8e3e', CLOSED: '#1e8e3e', INFO_NEEDED: '#c0392b', ON_HOLD: '#6b7280', ESCALATED: '#c0392b' };
  let cmpFilter = 'open';
  async function loadComplaints() {
    let box = document.getElementById('qcComplaints');
    if (!box) { box = document.createElement('div'); box.id = 'qcComplaints'; box.className = 'card'; box.style.cssText = 'margin-bottom:16px;padding:14px'; const head = document.querySelector('#v-quality .pagehead'); head.parentNode.insertBefore(box, head.nextSibling); }
    let d; try { d = await api('/api/admin/quality/complaints?status=' + encodeURIComponent(cmpFilter)); } catch (e) { box.innerHTML = `<p class="msg err">Complaints could not load: ${esc(e.message)}</p>`; return; }
    const tabs = [['open', 'Open'], ['INFO_NEEDED', 'Information needed'], ['INVESTIGATING', 'Investigating'], ['CORRECTIVE_ACTION', 'Corrective action'], ['REINSPECTION', 'Reinspection'], ['CUSTOMER_CONFIRMATION', 'Customer confirmation'], ['ESCALATED', 'Escalated'], ['RESOLVED', 'Resolved'], ['CLOSED', 'Closed']];
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px"><h2 style="margin:0;font-size:18px">Customer complaints</h2><small class="muted">Every complaint (phone, AI receptionist, issue or website) becomes one case here.</small></div>
      <div class="segtabs" style="margin:10px 0">${tabs.map(([k, l]) => `<button type="button" data-cf="${k}" class="${cmpFilter === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      ${d.complaints.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Case</th><th>Customer / location</th><th>Complaint</th><th>Stage</th><th>Manager</th><th>Respond by</th></tr></thead><tbody>${d.complaints.map(c => `<tr class="click" data-cmp="${c.id}"><td><b>${esc(c.number)}</b><small>${esc(c.source_type)}</small></td><td>${esc(c.customer_company || c.customer_name || 'Unknown caller')}<small>${esc(c.property || '')}</small></td><td>${esc(String(c.description || '').slice(0, 90))}</td><td><span class="pill" style="background:${CSTAGE_COLOR[c.status]};color:#fff">${esc(c.status_label)}</span></td><td>${esc(c.assigned_manager || '—')}</td><td${c.overdue ? ' style="color:#c0392b;font-weight:600"' : ''}>${c.response_due ? esc(fmtWhen(c.response_due)) : '—'}${c.overdue ? ' · overdue' : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No complaints in this view.</p>'}`;
    $$('#qcComplaints [data-cf]').forEach(b => b.onclick = () => { cmpFilter = b.dataset.cf; loadComplaints(); });
    $$('#qcComplaints [data-cmp]').forEach(r => r.onclick = () => openComplaint(Number(r.dataset.cmp)));
  }
  async function openComplaint(id, keep = null) {
    let d; try { d = await api('/api/admin/quality/complaints/' + id); } catch (e) { return toast(e.message, true); }
    const c = d.complaint, ic = { done: '✅', needs_approval: '⏳', blocked: '⚠️', failed: '❌' };
    let emps = []; try { emps = ((await api('/api/admin/employees')).employees || []).filter(e => e.active !== 0); } catch { /* */ }
    const stageBtn = (to, label, extra = '') => `<button type="button" class="btn small${extra}" data-to="${to}">${label}</button>`;
    openDrawer({ title: `${c.number} · ${c.status_label}`, sub: `${c.category} · ${c.severity} · reported ${fmtWhen(c.reported_at)} via ${c.source_type}`,
      body: `${c.info_needed ? `<p class="msg err" style="margin:0 0 10px">Information needed: ${esc(c.info_needed)}</p>` : ''}
        <dl class="facts"><dt>Customer</dt><dd>${d.customer ? `${esc(d.customer.company || d.customer.name)} <small class="muted">${esc(d.customer.phone || '')}</small>` : 'Not identified'}${d.repeat_complaints ? ` <span class="pill" style="background:#c0392b;color:#fff">${d.repeat_complaints} earlier complaint(s)</span>` : ''}</dd>
        <dt>Location</dt><dd>${esc(c.property || '—')}</dd><dt>Original job</dt><dd>${d.original_visit ? `${esc(d.original_visit.title)} · ${esc(d.original_visit.date)}` : '—'}</dd><dt>Crew</dt><dd>${esc(c.crew || '—')}</dd>
        <dt>Source call</dt><dd>${d.call ? `${state.me && state.me.role === 'inspector' ? `Call #${d.call.id}` : `<a href="#" id="cmpCall">Call #${d.call.id}</a>`} <small class="muted">${esc(d.call.handling || '')} · ${esc(fmtWhen(d.call.created_at))}</small>` : '—'}</dd>
        <dt>Manager</dt><dd>${esc(c.assigned_manager || '—')}</dd><dt>Respond by</dt><dd${c.overdue ? ' style="color:#c0392b"' : ''}>${c.response_due ? esc(fmtWhen(c.response_due)) : '—'}${c.overdue ? ' (overdue)' : ''}</dd></dl>
        <h3 class="secth">Complaint</h3><p style="white-space:pre-wrap">${esc(c.description || '')}</p>${c.transcript ? `<details><summary>Call transcript</summary><pre style="white-space:pre-wrap;font-size:12px">${esc(c.transcript)}</pre></details>` : ''}
        <h3 class="secth">Investigation</h3><p style="white-space:pre-wrap" class="muted">${esc(c.investigation_notes || 'No notes yet.')}</p>
        <div class="f"><label for="cmpNote">Add investigation note</label><textarea id="cmpNote" rows="2"></textarea></div><button class="btn small ghost" id="cmpNoteSave">Save note</button>
        <div class="f" style="margin-top:8px"><label for="cmpRoot">Root cause</label><input id="cmpRoot" value="${esc(c.root_cause || '')}" placeholder="What went wrong"></div>
        <h3 class="secth">Corrective cleaning</h3>${d.actions.filter(a => a.action_type === 'corrective_visit').map(a => `<p>📅 ${esc(a.description)} · visit #${a.ref_id}</p>`).join('') || '<p class="muted">None scheduled.</p>'}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px"><input id="cmpDate" type="date"><input id="cmpTime" type="time" value="18:00"></div>
        <select id="cmpCrew" multiple size="${Math.min(4, Math.max(2, emps.length))}" style="width:100%;margin-top:6px">${emps.map(e => `<option value="${e.id}">${esc(e.name)}${e.role ? ' · ' + esc(e.role) : ''}</option>`).join('')}</select>
        <input id="cmpInstr" placeholder="Instructions for the crew" style="margin-top:6px"><button class="btn small" id="cmpCorr" style="margin-top:6px">Schedule corrective cleaning</button>
        <h3 class="secth">Reinspection</h3>${d.actions.filter(a => a.action_type === 'reinspection').map(a => `<p>${a.status === 'Passed' ? '✅' : '❌'} ${esc(a.description)}</p>`).join('') || '<p class="muted">None yet.</p>'}
        <select id="cmpInsp"><option value="">Link a completed inspection…</option>${d.inspections.map(i => `<option value="${i.id}">#${i.id} ${esc(i.area)} · ${esc(i.date || '')} · ${i.passed === 1 ? 'passed' : i.passed === 0 ? 'failed' : 'unsigned'}</option>`).join('')}</select> <button class="btn small ghost" id="cmpReinsp">Record reinspection</button>
        <h3 class="secth">Customer contact</h3>${d.comms.map(m => `<p>${m.accepted === 1 ? '👍' : m.accepted === 0 ? '👎' : '💬'} ${esc(fmtWhen(m.created_at))} · ${esc(m.channel)}: ${esc(m.message)}</p>`).join('') || '<p class="muted">No contact recorded.</p>'}
        <textarea id="cmpMsg" rows="2" placeholder="What was communicated to the customer"></textarea>
        <div style="display:flex;gap:6px;margin-top:6px"><button class="btn small ghost" data-acc="update">Log update</button><button class="btn small ghost" data-acc="yes">Customer accepted</button><button class="btn small ghost" data-acc="no">Customer rejected</button></div>
        <h3 class="secth">Resolution</h3><textarea id="cmpRes" rows="2" placeholder="Resolution summary">${esc(c.resolution_summary || '')}</textarea>
        <h3 class="secth">Autopilot timeline</h3><div style="font-size:13px">${d.autopilot.map(a => `<div style="margin:3px 0">${ic[a.status] || '•'} ${esc(a.step)} <small class="muted">· ${esc(a.decided_by)} · ${esc(fmtWhen(a.created_at))}${a.evidence ? ' · ' + esc(String(a.evidence).slice(0, 140)) : ''}</small></div>`).join('')}</div>
        <details style="margin-top:8px"><summary>History (${d.history.length})</summary>${d.history.map(h => `<div style="font-size:12px">${esc(fmtWhen(h.created_at))} · ${esc(h.actor || '')} · ${esc(h.action)}${h.next ? ': ' + esc(String(h.prev || '') ? h.prev + ' → ' : '') + esc(h.next) : ''}</div>`).join('')}</details>`,
      footer: `<button class="btn ghost" data-close>Close</button>${state.me && state.me.role === 'inspector' ? '' : `${stageBtn('INVESTIGATING', 'Investigate', ' ghost')}${stageBtn('CORRECTIVE_ACTION', 'Corrective action', ' ghost')}${stageBtn('RESOLVED', 'Resolve')}${stageBtn('CLOSED', 'Close case', ' ghost')}${stageBtn('ESCALATED', 'Escalate', ' ghost')}${stageBtn('ON_HOLD', 'On hold', ' ghost')}`}` });
    // Put back whatever the user had typed before the drawer was rebuilt after an action, so a save never wipes unsaved text.
    if (keep) Object.entries(keep).forEach(([k, v]) => { const el = document.querySelector('#drawerRoot #' + CSS.escape(k)); if (!el) return; if (el.multiple) [...el.options].forEach(o => { o.selected = v.includes(o.value); }); else el.value = v; });
    const reload = () => { const snap = {}; $$('#drawerRoot input[id], #drawerRoot textarea[id], #drawerRoot select[id]').forEach(el => { if (el.type === 'date' || el.type === 'time' || el.type === 'text' || el.type === 'email' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') snap[el.id] = el.multiple ? [...el.selectedOptions].map(o => o.value) : el.value; }); openComplaint(id, snap); if (state.view === 'quality') loadComplaints(); };
    if ($('#cmpCall')) $('#cmpCall').onclick = ev => { ev.preventDefault(); closeDrawer(); go('calls'); setTimeout(() => openCall({ id: d.call.id }), 350); };
    $('#cmpNoteSave').onclick = async () => { try { await api(`/api/admin/quality/complaints/${id}/notes`, { method: 'POST', json: { text: $('#cmpNote').value } }); toast('Note saved'); reload(); } catch (e) { toast(e.message, true); } };
    $('#cmpCorr').onclick = async () => { try { if ($('#cmpRoot').value.trim() !== (c.root_cause || '')) await api(`/api/admin/quality/complaints/${id}/stage`, { method: 'POST', json: { to: c.status === 'CORRECTIVE_ACTION' ? 'CORRECTIVE_ACTION' : 'CORRECTIVE_ACTION', root_cause: $('#cmpRoot').value } });
      const r = await api(`/api/admin/quality/complaints/${id}/corrective`, { method: 'POST', json: { date: $('#cmpDate').value, start_time: $('#cmpTime').value, employee_ids: [...$('#cmpCrew').selectedOptions].map(o => Number(o.value)), instructions: $('#cmpInstr').value } }); toast(`Corrective cleaning scheduled (visit #${r.visit_id})`); reload(); } catch (e) { toast(e.message, true); } };
    $('#cmpReinsp').onclick = async () => { try { const r = await api(`/api/admin/quality/complaints/${id}/reinspection`, { method: 'POST', json: { inspection_id: Number($('#cmpInsp').value) } }); toast(r.passed ? 'Reinspection passed — confirm with the customer' : 'Reinspection failed — corrective action reopened', !r.passed); reload(); } catch (e) { toast(e.message, true); } };
    $$('#drawerRoot [data-acc]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/quality/complaints/${id}/customer-contact`, { method: 'POST', json: { message: $('#cmpMsg').value, accepted: b.dataset.acc === 'yes' ? true : b.dataset.acc === 'no' ? false : undefined } }); toast('Recorded'); reload(); } catch (e) { toast(e.message, true); } });
    $$('#drawerRoot [data-to]').forEach(b => b.onclick = async () => { const to = b.dataset.to; const body = { to, root_cause: $('#cmpRoot').value, resolution_summary: $('#cmpRes').value };
      if (['ESCALATED', 'ON_HOLD'].includes(to)) { const n = await askText('Why?'); if (!n) return; body.note = n; }
      if (to === 'CLOSED' && !confirm(`Close ${c.number}? This ends the case.`)) return;
      try { await api(`/api/admin/quality/complaints/${id}/stage`, { method: 'POST', json: body }); toast('Updated'); reload(); } catch (e) { toast(e.message, true); } });
  }
  async function loadQuality() {
    loadComplaints();
    const [d, t] = await Promise.all([api('/api/admin/qc/dashboard?from=2000-01-01&to=2100-01-01'), api('/api/admin/qc/templates')]);
    qState.dash = d; qState.inspections = d.inspections; qState.templates = t.templates;
    const k = d.kpis;
    $('#qualityKpis').innerHTML = [kt('check', 'blue', 'Inspections completed', k.completed, ''), kt('scopes', 'blue', 'Average quality score', k.avg == null ? '—' : k.avg + '%', ''), kt('issues', 'red', 'Failed inspections', k.failed, ''), kt('clock', 'amber', 'Pending inspections', k.pending, k.acceptance_pending ? `${k.acceptance_pending} awaiting customer` : ''), kt('settings', 'amber', 'Corrective actions open', k.corrective_open, k.corrective_avg_days != null ? `avg ${k.corrective_avg_days} days to fix` : ''), kt('cal', 'teal', 'Reinspections due', k.reinspections_due, '')].join('');
    const tot = k.passed + k.failed, pp = tot ? k.passed / tot * 100 : 0;
    $('#qDonut').innerHTML = `<div class="donut" style="background:conic-gradient(#17904c 0 ${pp}%, #d1382f ${pp}% 100%)"><i>${tot}</i></div><p style="margin:2px 0"><span class="badge green">Passed</span> ${k.passed} (${tot ? Math.round(pp) : 0}%)</p><p style="margin:2px 0"><span class="badge red">Failed</span> ${k.failed} (${tot ? Math.round(100 - pp) : 0}%)</p>`;
    const tr = d.trend.slice(-9);
    $('#qTrend').innerHTML = tr.length ? tr.map(x => `<div><span>${x.avg}%</span><b style="height:${Math.max(4, x.avg)}%"></b>${new Date(x.week + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</div>`).join('') : '<p class="muted">Scores appear once inspections are recorded.</p>';
    $('#qDef').innerHTML = d.deficiencies.length ? d.deficiencies.slice(0, 6).map(x => `<p style="display:flex;justify-content:space-between;margin:6px 0"><span>${esc(x.category)}</span><b>${x.n}</b></p>`).join('') + (d.repeat_failures.length ? `<p class="muted" style="margin-top:8px"><b style="color:#d1382f">Repeat failures:</b> ${d.repeat_failures.slice(0, 3).map(r => `${esc(r.item)} at ${esc(r.where)} (${r.n}×)`).join('; ')}</p>` : '') : '<p class="muted">No deficiencies recorded.</p>';
    const fill = (sel, items, lbl) => { const c = $(sel).value; $(sel).innerHTML = `<option value="">${lbl}</option>` + [...new Map(items.filter(x => x[0]).map(x => [String(x[0]), x[1]])).entries()].map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join(''); $(sel).value = c; };
    fill('#qCust', d.inspections.map(r => [r.customer_id, r.customer_company || r.customer_name]), 'All customers'); fill('#qProj', d.inspections.map(r => [r.project_id, r.project_name]), 'All projects');
    drawQ(); if (qState.sel) showInspection(qState.sel);
  }
  function drawQ() {
    const ins = qState.inspections, q = $('#qSearch').value.trim().toLowerCase(), cu = $('#qCust').value, pr = $('#qProj').value;
    const counts = { all: ins.length, pending: ins.filter(r => r.status === 'In progress').length, failed: ins.filter(r => r.passed === 0).length, corrective: ins.filter(r => r.status === 'Corrective action').length, reinspect: ins.filter(r => r.itype === 'Reinspection' || r.status === 'Reinspection due').length, accept: ins.filter(r => r.itype === 'Customer walkthrough').length };
    $('#qTabs').innerHTML = QTABS.map(([k, l]) => `<button data-q="${k}" class="${qState.tab === k ? 'on' : ''}">${l}${counts[k] != null ? ` (${counts[k]})` : ''}</button>`).join('');
    $$('#qTabs button').forEach(b => b.onclick = () => { qState.tab = b.dataset.q; drawQ(); });
    if (qState.tab === 'templates') return drawTemplates();
    if (qState.tab === 'reports') return drawQReports();
    const match = r => ({ all: true, pending: r.status === 'In progress', failed: r.passed === 0, corrective: r.status === 'Corrective action', reinspect: r.itype === 'Reinspection' || r.status === 'Reinspection due', accept: r.itype === 'Customer walkthrough' })[qState.tab];
    const rows = ins.filter(r => match(r) && (!cu || String(r.customer_id) === cu) && (!pr || String(r.project_id) === pr) && (!q || [r.area, r.number, r.customer_company, r.customer_name, r.project_name, r.template, r.inspector, r.signed_name, r.crew].join(' ').toLowerCase().includes(q)));
    $('#qBody').innerHTML = `<div class="tablewrap card" style="padding:0"><table class="t isst"><thead><tr><th>Date</th><th>Inspection</th><th>Property / location</th><th>Customer</th><th>Service</th><th>Inspector</th><th>Score</th><th>Result</th><th>Status</th></tr></thead><tbody id="qualityRows">${rows.length ? rows.map(r => `<tr class="click" data-insp="${r.id}"><td>${fmtDate(r.date)}</td><td><b style="color:#1f6fd1">${esc(r.number)}</b><small>${esc(r.itype || 'Internal')}</small></td><td><b>${esc(r.area)}</b><small>${esc(r.property_name || r.project_name || '')}</small></td><td>${esc(r.customer_company || r.customer_name || '—')}</td><td>${esc(r.template || '—')}</td><td>${esc(r.signed_name || r.inspector || '—')}</td><td><b>${r.score == null ? '—' : r.score + '%'}</b></td><td>${r.passed == null ? '—' : r.passed ? '<span class="pill s-Resolved">✓ Passed</span>' : '<span class="pill p-High">✗ Failed</span>'}</td><td><span class="pill st-${r.status === 'Completed' || r.status === 'Closed' || /accepted/i.test(r.status || '') ? 'Approved' : r.status === 'In progress' ? 'Draft' : 'Expired'}">${esc(r.status || 'Completed')}</span></td></tr>`).join('') : '<tr><td class="emptyrow" colspan="9">No inspections here yet.</td></tr>'}</tbody></table></div>`;
    $$('#qBody [data-insp]').forEach(r => r.onclick = () => showInspection(Number(r.dataset.insp)));
  }
  async function showInspection(id) {
    qState.sel = id; let d; try { d = await api('/api/admin/qc/inspections/' + id); } catch (e) { return toast(e.message, true); }
    const r = d.inspection, rooms = {}; r.items.forEach((x, n) => (rooms[x.room || 'General'] = rooms[x.room || 'General'] || []).push({ ...x, n }));
    const pct = list => { const rated = list.filter(x => x.result === 'Pass' || x.result === 'Fail'); return rated.length ? Math.round(rated.filter(x => x.result === 'Pass').length / rated.length * 100) : null; };
    const sc = r.score == null ? 0 : r.score, col = r.passed === 0 ? '#d1382f' : '#17904c';
    $('#qSide').innerHTML = `<div class="card"><h2 style="font-size:18px;margin-bottom:2px">${esc(r.number)} ${badge(r.status || 'Completed')}</h2><b>${esc(r.area)}</b> <span class="muted">· ${esc(r.template || r.itype || '')}</span>
      <p class="muted" style="margin:4px 0">${esc(r.customer_company || r.customer_name || '')}${r.project_name ? ' · ' + esc(r.project_name) : ''}<br>${fmtDate(r.date)}${r.crew ? ' · Crew ' + esc(r.crew) : ''} · ${esc(r.signed_name || r.inspector || '')}</p>
      <div style="display:flex;gap:16px;align-items:center;margin:10px 0"><div class="ring" style="background:conic-gradient(${col} 0 ${sc}%, #e6edf5 ${sc}% 100%)"><i>${r.score == null ? '—' : Math.round(r.score) + '%'}</i></div><div><div>Result: ${r.passed == null ? 'Not scored' : r.passed ? '<span class="badge green">Passed</span>' : '<span class="badge red">Failed</span>'}</div><small class="muted">Pass mark ${r.threshold || 85}%</small></div></div>
      ${Object.entries(rooms).map(([room, list]) => `<details class="qroom"${list.some(x => x.result === 'Fail') ? ' open' : ''}><summary><span>${esc(room)} (${list.filter(x => x.result === 'Pass').length}/${list.length})</span><span>${pct(list) == null ? '—' : pct(list) + '%'}</span></summary><ul>${list.map(x => `<li>${x.result === 'Pass' ? '✅' : x.result === 'Fail' ? '❌' : x.result === 'N/A' ? '➖' : '⬜'} ${esc(x.label)} <small class="muted">w${x.weight}</small>${x.note ? `<br><small style="color:#c0362d">${esc(x.note)}</small>` : ''}</li>`).join('')}</ul></details>`).join('')}
      ${d.photos.length ? `<h3 class="secth">Photos (${d.photos.length})</h3><p>${d.photos.map(p => `<button class="linklike" data-ph="${p.id}">${esc(p.file_name || p.title)}</button>`).join(' · ')}</p>` : ''}
      ${r.notes ? `<h3 class="secth">Inspector notes</h3><p>${esc(r.notes)}</p>` : ''}${r.ai_summary ? `<h3 class="secth">AI summary <small class="muted">(suggestion)</small></h3><p style="white-space:pre-wrap;font-size:14px">${esc(r.ai_summary)}</p>` : ''}
      ${r.signed_at ? `<p style="border:1px solid var(--line2);border-radius:10px;padding:10px"><span style="font-family:cursive;font-size:20px">${esc(r.signed_name)}</span><br><small class="muted">${esc(r.signed_by || '')} · ${fmtWhen(r.signed_at)}</small></p>` : '<p class="muted">Not signed yet.</p>'}
      ${r.accepted_at ? `<p>Customer accepted: <b>${esc(r.accepted_by)}</b>${r.accepted_title ? ', ' + esc(r.accepted_title) : ''} · ${fmtWhen(r.accepted_at)}${r.accept_notes ? `<br><small class="muted">${esc(r.accept_notes)}</small>` : ''}</p>` : ''}
      ${d.corrective.length ? `<h3 class="secth">Corrective work orders</h3>${d.corrective.map(c => `<p style="margin:4px 0"><button class="linklike" data-iss="${c.id}">${esc(c.title)}</button> ${badge(c.status)}</p>`).join('')}` : ''}${d.reinspections.length ? `<h3 class="secth">Reinspections</h3>${d.reinspections.map(x => `<p style="margin:4px 0"><button class="linklike" data-ri="${x.id}">${fmtDate(x.date)} · ${x.score == null ? 'in progress' : x.score + '%'}</button> ${badge(x.status)}</p>`).join('')}` : ''}</div>
      <div class="card" style="display:grid;grid-template-columns:1fr 1fr;gap:8px">${!r.signed_at ? '<button class="btn" id="qInspect" style="grid-column:1/-1">Continue inspection</button>' : ''}
        ${r.signed_at && r.items.some(x => x.result === 'Fail') ? '<button class="btn ghost" id="qWo">Create work orders</button><button class="btn ghost" id="qRe">Start reinspection</button>' : ''}${r.signed_at && r.itype === 'Customer walkthrough' && !r.accepted_at ? '<button class="btn" id="qAcc" style="grid-column:1/-1">Record customer acceptance</button>' : ''}
        <details class="lwmore" style="grid-column:1/-1"><summary class="btn ghost">More actions</summary><div class="lwmorelist"><button class="btn ghost" id="qPdf">Download PDF</button><button class="btn ghost" id="qPhotos">Add photos</button><button class="btn ghost" id="qAi">AI summary</button></div></details></div>`;
    const act = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
    act('#qInspect', () => inspectEditor(r));
    act('#qPdf', () => downloadFile({ name: r.number + '.pdf', url: `/api/admin/qc/inspections/${r.id}/pdf` }));
    act('#qPhotos', () => { const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = true; inp.onchange = async () => { const fd = new FormData(); fd.append('inspection_id', r.id); fd.append('kind', 'Photos'); if (r.project_id) fd.append('project_id', r.project_id); if (r.customer_id) fd.append('customer_id', r.customer_id); [...inp.files].forEach(f => fd.append('files', f)); const x = await fetch('/api/admin/documents', { method: 'POST', headers: { 'X-BC-CSRF': '1' }, body: fd }); if (x.ok) { toast('Photos added'); showInspection(r.id); } else toast((await x.json().catch(() => ({}))).error || 'Upload failed', true); }; inp.click(); });
    act('#qAi', async () => { $('#qAi').disabled = true; $('#qAi').textContent = 'Reading…'; try { await api(`/api/admin/ai/qc/${r.id}/summary`, { method: 'POST' }); showInspection(r.id); } catch (e) { toast(e.message, true); $('#qAi').disabled = false; $('#qAi').textContent = 'AI summary'; } });
    act('#qWo', () => openForm({ title: 'Create corrective work orders', sub: `${r.items.filter(x => x.result === 'Fail').length} failed item(s) become tasks in Issues & Tasks.`, defs: [{ name: 'assigned_to', label: 'Assign to (email)' }, { name: 'due_date', label: 'Due date', type: 'date' }, { name: 'required_action', label: 'Required action', wide: true, placeholder: 'Re-clean and take before/after photos' }], submit: b => api(`/api/admin/qc/inspections/${r.id}/corrective`, { method: 'POST', json: b }), after: x => { toast(`${x.created} work order(s) created`); loadQuality(); } }));
    act('#qRe', async () => { try { const x = await api(`/api/admin/qc/inspections/${r.id}/reinspect`, { method: 'POST' }); toast(x.open_corrective ? `Reinspection started (${x.open_corrective} corrective task(s) still open)` : 'Reinspection started'); await loadQuality(); inspectEditor(x.inspection); } catch (e) { toast(e.message, true); } });
    act('#qAcc', () => openForm({ title: 'Customer acceptance', defs: [{ name: 'name', label: 'Customer representative' }, { name: 'title', label: 'Title' }, { name: 'with_exceptions', label: 'Accept with exceptions (open deficiencies listed)', type: 'select', options: [['', 'No'], ['1', 'Yes']] }], submit: b => api(`/api/admin/qc/inspections/${r.id}/accept`, { method: 'POST', json: { ...b, with_exceptions: !!b.with_exceptions } }), after: () => { toast('Customer acceptance recorded'); loadQuality(); } }));
    $$('#qSide [data-iss]').forEach(b => b.onclick = () => openIssue({ id: Number(b.dataset.iss) }, null));
    $$('#qSide [data-ri]').forEach(b => b.onclick = () => showInspection(Number(b.dataset.ri)));
    $$('#qSide [data-ph]').forEach(b => b.onclick = () => { const p = d.photos.find(x => x.id === Number(b.dataset.ph)); downloadFile({ name: p.file_name || p.title, url: p.file_url }); });
  }
  async function newInspection(pre = {}) {
    if (!qState.templates.length) qState.templates = (await api('/api/admin/qc/templates')).templates;
    if (!state.customers || !state.customers.length) { try { state.customers = (await api('/api/admin/customers')).customers; } catch { state.customers = []; } }
    let projects = []; try { projects = (await api(state.me && state.me.role === 'inspector' ? '/api/admin/qc/projects' : '/api/admin/pm/projects')).projects; } catch { /* */ }
    // Started from a customer: the inspector sees only that customer's projects.
    if (state.me && state.me.role === 'inspector' && pre.customer_id) { try { const mine = new Set(((await api(`/api/admin/customers/${pre.customer_id}/links`)).projects || []).map(p => Number(p.id))); projects = projects.filter(p => mine.has(Number(p.id))); } catch { projects = []; } }
    openForm({ title: 'New inspection', defs: [{ name: 'itype', label: 'Type', type: 'select', options: ['Internal', 'Customer walkthrough'] }, { name: 'template_id', label: 'Template', type: 'select', options: qState.templates.filter(t => t.active).map(t => [t.id, t.name]) }, { name: 'area', label: 'Site / area' }, { name: 'date', label: 'Date', type: 'date' },
      { name: 'customer_id', label: 'Customer', type: 'select', options: [['', '—'], ...state.customers.map(c => [c.id, c.company || c.name || c.email])] }, { name: 'project_id', label: 'Project', type: 'select', options: [['', '—'], ...projects.map(p => [p.id, `${p.number || '#' + p.id} ${p.name || ''}`])] }, { name: 'crew', label: 'Crew inspected' }],
      values: { date: todayISO(), itype: 'Internal', ...pre }, submit: b => api('/api/admin/qc/inspections', { method: 'POST', json: b }), after: async x => { await loadQuality(); inspectEditor(x.inspection); } });
  }
  function inspectEditor(r) {
    const items = r.items.map(x => ({ ...x }));
    const rows = () => items.map((x, n) => `<div class="qrow"><div><small class="muted">${esc(x.room)}</small><br><b>${esc(x.label)}</b> <small class="muted">weight ${x.weight}</small></div><div class="seg3">${[['Pass', 'p'], ['Fail', 'f'], ['N/A', 'n']].map(([v, c]) => `<button type="button" class="${c}${x.result === v ? ' on' : ''}" data-i="${n}" data-v="${v}">${v}</button>`).join('')}</div><input id="ci_n${n}" placeholder="${x.result === 'Fail' ? 'Required: what needs fixing' : 'Comment (optional)'}" value="${esc(x.note || '')}" data-n="${n}"></div>`).join('');
    openDrawer({ title: `Inspect: ${r.area}`, sub: `${esc(r.number || '')} · ${esc(r.template || '')} · pass mark ${r.threshold || 85}%`, body: `<p class="err" id="qMsg" hidden></p><div id="qRows">${rows()}</div><div class="ig" style="margin-top:12px"><div class="wide"><label>Inspector notes</label><textarea id="qNotes" rows="2">${esc(r.notes || '')}</textarea></div></div>`,
      footer: '<button class="btn ghost" data-close>Close</button><button class="btn ghost" id="qSave">Save progress</button><button class="btn" id="qSign">Sign inspection</button>' });
    const wire = () => { $$('#qRows [data-v]').forEach(b => b.onclick = () => { items[b.dataset.i].result = b.dataset.v; $('#qRows').innerHTML = rows(); wire(); }); $$('#qRows [data-n]').forEach(inp => inp.oninput = () => { items[inp.dataset.n].note = inp.value; }); };
    wire();
    const msg = t => { $('#qMsg').textContent = t; $('#qMsg').hidden = !t; };
    const save = () => api('/api/admin/qc/inspections/' + r.id, { method: 'PATCH', json: { items, notes: $('#qNotes').value } });
    $('#qSave').onclick = async () => { try { const x = await save(); toast(`Saved · ${x.inspection.score == null ? 'not scored yet' : x.inspection.score + '%'}`); loadQuality(); } catch (e) { msg(e.message); } };
    $('#qSign').onclick = async () => { try { await save(); const name = await askText('Type your full name to sign this inspection:'); if (!name) return; await api(`/api/admin/qc/inspections/${r.id}/sign`, { method: 'POST', json: { name } }); toast('Inspection signed'); closeDrawer(); qState.sel = r.id; loadQuality(); } catch (e) { msg(e.message); } };
    $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
  }
  function drawTemplates() {
    $('#qBody').innerHTML = qState.templates.map(t => `<div class="card"><h2 style="font-size:16px;display:flex;justify-content:space-between">${esc(t.name)} <span><small class="muted">pass mark ${t.threshold}% · ${t.items.length} items</small> <button class="btn small ghost" data-te="${t.id}">Edit</button></span></h2><p class="muted" style="margin:0">${[...new Set(t.items.map(i => i.room))].map(esc).join(' · ')}</p></div>`).join('');
    $$('#qBody [data-te]').forEach(b => b.onclick = () => { const t = qState.templates.find(x => x.id === Number(b.dataset.te)); openForm({ title: 'Edit template: ' + t.name, sub: 'One item per line: Room | Item | weight (1–5) | category', defs: [{ name: 'threshold', label: 'Pass mark %' }, { name: 'items', label: 'Items', type: 'textarea', wide: true }], values: { threshold: t.threshold, items: t.items.map(i => [i.room, i.label, i.weight, i.category].join(' | ')).join('\n') },
      submit: x => api('/api/admin/qc/templates/' + t.id, { method: 'PUT', json: { threshold: x.threshold, items: x.items.split('\n').map(l => l.split('|').map(s => s.trim())).filter(a => a[1]).map(([room, label, weight, category]) => ({ room, label, weight, category })) } }), after: () => { toast('Template saved'); loadQuality(); } }); });
  }
  async function drawQReports() {
    const by = qState.by || 'crew', r = await api(`/api/admin/qc/report?by=${by}&from=2000-01-01&to=2100-01-01`);
    $('#qBody').innerHTML = `<div class="filt"><select id="qBy">${['crew', 'inspector', 'customer', 'property', 'project', 'service', 'category'].map(x => `<option value="${x}"${x === by ? ' selected' : ''}>By ${x}</option>`).join('')}</select></div><div class="tablewrap card" style="padding:0"><table class="t"><thead><tr><th>${esc(by)}</th><th class="num">Inspections</th><th class="num">Average score</th><th class="num">Failed inspections</th><th class="num">Failed items</th></tr></thead><tbody>${r.rows.map(x => `<tr><td>${esc(x.key)}</td><td class="num">${x.inspections}</td><td class="num"><b>${x.avg}%</b></td><td class="num">${x.failed}</td><td class="num">${x.failed_items}</td></tr>`).join('') || '<tr><td class="emptyrow" colspan="5">No scored inspections yet.</td></tr>'}</tbody></table></div>
      ${qState.dash.repeat_failures.length ? `<div class="card"><h2 style="font-size:16px">Repeat failures</h2>${qState.dash.repeat_failures.map(x => `<p style="margin:4px 0">${esc(x.item)} — ${esc(x.where)} <b>${x.n}×</b></p>`).join('')}</div>` : ''}`;
    $('#qBy').onchange = () => { qState.by = $('#qBy').value; drawQReports(); };
  }

  // ---------- Drawings & documents (revision control + blueprint reading) ----------
  const docState = { documents: [], kinds: [], tab: 'all', sel: null, lib: null };
  const DTABS = [['all', 'All current'], ['Drawings', 'Drawings'], ['Specifications', 'Specifications'], ['Addendum', 'Addenda'], ['Finish schedule', 'Finish schedules'], ['Photos', 'Photos'], ['Superseded', 'Superseded'], ['Archived', 'Archived']];
  $('#documentsAdd').addEventListener('click', () => uploadDocs());
  ['#docSearch', '#docProj', '#docKind'].forEach(x => $(x).addEventListener(x === '#docSearch' ? 'input' : 'change', () => renderDocs()));
  async function loadDocuments() {
    const r = await api('/api/admin/docs/library'); docState.lib = r; docState.documents = r.documents; docState.kinds = ['Drawings', 'Specifications', 'Addendum', 'Finish schedule', 'Photos', 'Other'];
    const k = r.kpis;
    $('#documentsKpis').innerHTML = [kt('documents', 'blue', 'Files', k.files, `${k.storage_mb} MB`), kt('documents', 'navy', 'Current drawing sets', k.drawing_sets, ''), kt('scopes', 'blue', 'Sheets indexed', k.sheets, ''), kt('clock', 'amber', 'Superseded revisions', k.superseded, 'kept for history'),
      kt('check', 'green', 'AI-read sets', k.analyzed, ''), kt('issues', 'amber', 'Awaiting reading', k.awaiting, 'PDF drawing sets'), kt('issues', 'red', 'Open drawing questions', k.open_questions, 'for the GC'), kt('settings', r.ai_ready ? 'teal' : 'red', 'AI reading', r.ai_ready ? 'Ready' : 'Off', r.ai_ready ? '' : 'needs API key')].join('');
    const c = $('#docProj').value; $('#docProj').innerHTML = '<option value="">All projects</option>' + [...new Map(r.documents.filter(d => d.project_id).map(d => [d.project_id, d.project_name])).entries()].map(([v, l]) => `<option value="${v}">${esc(l || 'Project #' + v)}</option>`).join(''); $('#docProj').value = c;
    renderDocs(); if (docState.sel) showDoc(docState.sel);
  }
  function renderDocs() {
    const all = docState.documents, t = docState.tab, q = $('#docSearch').value.trim().toLowerCase(), pr = $('#docProj').value;
    const match = d => t === 'Superseded' || t === 'Archived' ? d.status === t : d.status === 'Current' && (t === 'all' || d.kind === t);
    $('#docTabs').innerHTML = DTABS.map(([k, l]) => `<button data-dt="${esc(k)}" class="${t === k ? 'on' : ''}">${l} (${all.filter(d => k === 'Superseded' || k === 'Archived' ? d.status === k : d.status === 'Current' && (k === 'all' || d.kind === k)).length})</button>`).join('');
    $$('#docTabs button').forEach(b => b.onclick = () => { docState.tab = b.dataset.dt; renderDocs(); });
    const rows = all.filter(d => match(d) && (!pr || String(d.project_id) === pr) && (!q || [d.title, d.file_name, d.project_name, d.customer_company, d.customer_name, d.revision, d.tags].join(' ').toLowerCase().includes(q)));
    $('#documentsRows').innerHTML = rows.length ? rows.map(d => `<tr class="click" data-dsel="${d.id}"><td><b>${esc(d.title)}</b><small>${esc(d.file_name || '')}${d.size ? ' · ' + (d.size / 1048576).toFixed(1) + ' MB' : ''}</small></td><td>${esc(d.kind)}</td><td>${esc(d.revision || '—')}<small>v${d.version || 1}</small></td><td>${esc(d.project_name || d.customer_company || d.customer_name || '—')}</td><td>${d.sheet_count || '—'}</td>
      <td>${d.blueprint_status ? badge(d.blueprint_status) : d.analysis_status && d.analysis_status !== 'Not analyzed' ? badge(d.analysis_status) : '<span class="muted">—</span>'}</td><td>${fmtDate(d.created_at)}<small>${esc(String(d.uploaded_by || '').split('@')[0])}</small></td><td><span class="pill st-${d.status === 'Current' ? 'Approved' : d.status === 'Superseded' ? 'Expired' : 'Draft'}">${esc(d.status || 'Current')}</span></td>
      <td>${d.kind === 'Drawings' && d.status === 'Current' ? `<button class="btn small ghost" data-totake="${d.id}">Takeoff</button>` : ''}</td></tr>`).join('') : '<tr><td class="emptyrow" colspan="9">No files here. Upload a drawing set to start.</td></tr>';
    $$('#documentsRows [data-dsel]').forEach(r => r.onclick = e => { if (e.target.closest('[data-totake]')) return; showDoc(Number(r.dataset.dsel)); });
    $$('#documentsRows [data-totake]').forEach(b => b.onclick = () => { const d = docState.documents.find(x => x.id === Number(b.dataset.totake)); openTakeoff(null, d); });
  }
  async function showDoc(id) {
    docState.sel = id; let r; try { r = await api('/api/admin/docs/' + id); } catch (e) { return toast(e.message, true); }
    const d = r.document, bp = d.blueprint, isPdf = /\.(pdf|zip)$/i.test(d.file_name || ''), cur = d.status === 'Current';
    $('#docSide').innerHTML = `<div class="card"><h2 style="font-size:17px;margin-bottom:2px">${esc(d.title)}</h2><p class="muted" style="margin:2px 0 8px">${esc(d.kind)} · ${esc(d.revision || 'no revision label')} · v${d.version || 1} · <span class="pill st-${cur ? 'Approved' : 'Expired'}">${esc(d.status)}</span><br>${esc(d.project_name || d.customer_company || d.customer_name || 'Not linked')} · ${fmtDate(d.created_at)} by ${esc(d.uploaded_by || '')}</p>
      ${r.newer ? `<p class="err" style="display:block">Superseded by <button class="linklike" data-dopen="${r.newer.id}">${esc(r.newer.revision || 'v' + r.newer.version)}</button>. Do not price or clean from this revision.</p>` : ''}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">${/\.pdf$/i.test(d.file_name || '') ? '<button class="btn ghost" id="dPrev">Preview</button>' : ''}<button class="btn ghost" id="dDl">Download</button>${cur ? '<button class="btn ghost" id="dRev">Upload new revision</button>' : ''}${cur && isPdf ? `<button class="btn" id="dAi">${bp ? 'Re-read with AI' : 'Read blueprint with AI'}</button>` : ''}${cur && bp ? '<button class="btn ghost" id="dTk">Create takeoff</button>' : ''}<button class="btn ghost" id="dArch">${d.status === 'Archived' ? 'Restore' : 'Archive'}</button></div></div>
      <div class="card"><h2 style="font-size:16px;display:flex;justify-content:space-between">Sheet index (${d.sheets.length}) <button class="btn small ghost" id="dSheets">Edit</button></h2>${d.sheets.length ? `<div class="tablewrap" style="max-height:220px;overflow:auto"><table class="t"><tbody>${d.sheets.map(s => `<tr><td><b>${esc(s.sheet)}</b></td><td>${esc(s.title || '')}</td><td><small>${esc(s.discipline || '')}</small></td><td><small>${esc(s.revision || '')}${s.source === 'AI' ? ' · AI' : ''}</small></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No sheets listed. Read the blueprint with AI or add sheets manually.</p>'}</div>
      ${bp ? `<div class="card"><h2 style="font-size:16px">Blueprint reading <small class="muted">AI, ${fmtWhen(bp.at)}</small></h2>
        <dl class="stat"><dt>Building area</dt><dd>${bp.building_sf ? Number(bp.building_sf).toLocaleString() + ' SF <small>(' + esc(bp.building_sf_sheet) + ')</small>' : '—'}</dd><dt>Floors</dt><dd>${bp.floors ? bp.floors + ' <small>(' + esc(bp.floors_sheet) + ')</small>' : '—'}</dd><dt>Rooms read</dt><dd>${bp.rooms.length}</dd><dt>Room area total</dt><dd>${Math.round(bp.rooms.reduce((s, x) => s + (x.area_sf || 0), 0)).toLocaleString()} SF</dd></dl>
        ${bp.counts.length ? `<h3 class="secth">Counts</h3>${bp.counts.map(c => `<p style="margin:3px 0">${esc(c.item)}: <b>${c.quantity}</b> <small class="muted">${esc(c.sheet)} · ${esc(c.confidence)}</small></p>`).join('')}` : ''}
        ${bp.rooms.length ? `<h3 class="secth">Rooms</h3><div class="tablewrap" style="max-height:220px;overflow:auto"><table class="t"><tbody>${bp.rooms.slice(0, 200).map(x => `<tr><td>${esc(x.number || '')} ${esc(x.name)}</td><td class="num">${x.area_sf ? x.area_sf.toLocaleString() + ' SF' : '—'}</td><td><small>${esc(x.floor_finish || '')}</small></td><td><small>${esc(x.sheet)} · ${esc(x.confidence)}</small></td></tr>`).join('')}</tbody></table></div>` : ''}
        ${bp.finishes.length ? `<h3 class="secth">Floor finishes</h3>${bp.finishes.map(f => `<p style="margin:3px 0">${esc(f.finish)} — ${esc(f.areas)} <small class="muted">${esc(f.sheet)}</small></p>`).join('')}` : ''}
        ${bp.cleaning_notes.length ? `<h3 class="secth">Cleaning notes</h3>${bp.cleaning_notes.map(n => `<p style="margin:3px 0">• ${esc(n.note)} <small class="muted">${esc(n.sheet)}</small></p>`).join('')}` : ''}
        ${bp.questions.length ? `<h3 class="secth" style="color:#c0362d">Questions for the GC (${bp.questions.length})</h3>${bp.questions.map(q => `<p style="margin:3px 0">? ${esc(q)}</p>`).join('')}` : ''}
        ${bp.dropped_without_sheet ? `<p class="muted"><small>${bp.dropped_without_sheet} AI finding(s) without a sheet reference were discarded.</small></p>` : ''}</div>` : ''}
      ${r.takeoffs.length ? `<div class="card"><h2 style="font-size:16px">Takeoffs</h2>${r.takeoffs.map(t => `<p style="margin:4px 0"><button class="linklike" data-tko="${t.id}">${esc(t.name)}</button> ${badge(t.status)}${t.stale_note ? `<br><small style="color:#c0362d">${esc(t.stale_note)}</small>` : ''}</p>`).join('')}</div>` : ''}
      ${r.history.length ? `<div class="card"><h2 style="font-size:16px">Revision history</h2>${r.history.map(h => `<p style="margin:4px 0"><button class="linklike" data-dopen="${h.id}">${esc(h.revision || 'v' + h.version)}</button> <small class="muted">${fmtDate(h.created_at)} · ${esc(h.uploaded_by || '')}</small></p>`).join('')}</div>` : ''}`;
    const act = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
    act('#dDl', () => downloadFile({ name: d.file_name || d.title, url: d.file_url }));
    act('#dPrev', async () => { try { const x = await fetch(d.file_url, { headers: { 'X-BC-CSRF': '1' } }); if (!x.ok) throw new Error('Could not open the file.'); const u = URL.createObjectURL(await x.blob()); window.open(u, '_blank'); } catch (e) { toast(e.message, true); } });
    act('#dRev', () => openForm({ title: 'Upload new revision', sub: 'The current file becomes Superseded and stays in the history. Takeoffs from it are flagged for a recheck.', defs: [{ name: 'file', label: 'Revised file', type: 'file' }, { name: 'revision', label: 'Revision label', placeholder: 'e.g. Rev 2, Addendum 1, IFC' }, { name: 'notes', label: 'What changed', wide: true }],
      submit: async b => { const fd = new FormData(); const f = b.file && (b.file[0] || b.file); if (f) fd.append('file', f); fd.append('revision', b.revision || ''); fd.append('notes', b.notes || ''); const x = await fetch(`/api/admin/docs/${d.id}/revision`, { method: 'POST', headers: { 'X-BC-CSRF': '1' }, body: fd }); const j = await x.json().catch(() => ({})); if (!x.ok) throw new Error(j.error || 'Upload failed'); return j; },
      after: x => { toast(x.takeoffs_flagged ? `New revision uploaded; ${x.takeoffs_flagged} takeoff(s) flagged for recheck` : 'New revision uploaded'); docState.sel = x.id; loadDocuments(); } }));
    act('#dAi', async () => { const b = $('#dAi'); b.disabled = true; b.textContent = 'Reading the drawings… (up to a few minutes)'; try { const x = await api(`/api/admin/ai/documents/${d.id}/blueprint`, { method: 'POST' }); toast(`Read ${x.blueprint.sheets.length} sheets, ${x.blueprint.rooms.length} rooms, ${x.blueprint.questions.length} questions`); loadDocuments(); } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Read blueprint with AI'; } });
    act('#dTk', async () => { try { const x = await api(`/api/admin/docs/${d.id}/takeoff`, { method: 'POST' }); toast(`Takeoff #${x.takeoff_id} drafted for your review`); go('takeoffs'); } catch (e) { toast(e.message, true); } });
    act('#dArch', async () => { try { await api('/api/admin/docs/' + d.id, { method: 'PATCH', json: { archive: d.status !== 'Archived' } }); toast(d.status === 'Archived' ? 'Restored' : 'Archived'); loadDocuments(); } catch (e) { toast(e.message, true); } });
    act('#dSheets', () => openForm({ title: 'Sheet index', sub: 'One sheet per line: Sheet | Title | Revision. The discipline comes from the sheet letter (A = Architectural, M = Mechanical…).', defs: [{ name: 'sheets', label: 'Sheets', type: 'textarea', wide: true }], values: { sheets: d.sheets.map(s => [s.sheet, s.title, s.revision].join(' | ')).join('\n') },
      submit: b => api(`/api/admin/docs/${d.id}/sheets`, { method: 'PUT', json: { sheets: b.sheets.split('\n').map(l => l.split('|').map(x => x.trim())).filter(a => a[0]).map(([sheet, title, revision]) => ({ sheet, title, revision })) } }), after: () => { toast('Sheet index saved'); loadDocuments(); } }));
    $$('#docSide [data-dopen]').forEach(b => b.onclick = () => showDoc(Number(b.dataset.dopen)));
    $$('#docSide [data-tko]').forEach(b => b.onclick = () => { go('takeoffs'); });
  }
  // Drawings uploaded for a customer: read each PDF, then draft the estimate. Project name, site address and client company come from the title block.
  async function draftFromDrawings(ids, ui) {
    const btn = ui && ui.button, label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Reading the drawings… (up to a few minutes)'; }
    const made = [], notes = [];
    try {
      for (const id of ids) {
        await api('/api/admin/ai/documents/' + id + '/blueprint', { method: 'POST' });
        const tk = await api('/api/admin/ai/documents/' + id + '/takeoff', { method: 'POST' });
        if (tk.estimate_id) made.push(tk.estimate_id); else notes.push(...((tk.analysis && tk.analysis.questions) || []));
      }
      await loadEstimates();
      if (made.length) { toast('Draft estimate created from the drawings. Review it before sending.'); openBid(made[0]); }
      else toast(notes.length ? 'Drawings read, but no draft yet: ' + notes[0] : 'Drawings read, but no draft estimate yet.', true);
    } catch (e) { toast(e.message, true); }
    finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
  }
  function uploadDocs(preset) {
    preset = preset || {};
    openForm({ title: 'Upload drawings & documents', values: preset, defs: [
      { name: 'files', label: 'Files (up to 8, 30 MB each)', type: 'file' }, { name: 'kind', label: 'Type', type: 'select', options: docState.kinds.length ? docState.kinds : ['Drawings', 'Specifications', 'Addendum', 'Finish schedule', 'Photos', 'Other'] },
      { name: 'revision', label: 'Revision', placeholder: 'e.g. IFC, Rev 3, Addendum 2' }, { name: 'title', label: 'Title (single file only)' },
      { name: 'project_id', label: 'Project', type: 'project' }, { name: 'customer_id', label: 'Customer', type: 'customer' }],
      submit: async b => { const fd = new FormData(); [...(b.files || [])].forEach(f => fd.append('files', f)); for (const k of ['kind', 'revision', 'title', 'project_id', 'customer_id']) fd.append(k, b[k] || ''); return api('/api/admin/documents', { method: 'POST', body: fd }); },
      after: res => { if (preset.onUploaded) return preset.onUploaded(res); toast(`${res.ids.length} file(s) uploaded`); if (preset.project_id && state.view === 'projects') openProject(Number(preset.project_id)); else { go('documents'); loadDocuments(); } } });
  }

  // ---------- Email Center ----------
  // ---------- Today's work: one daily queue across emails, calls, leads and tasks ----------
  const WQ_DEPTS = [['emails', 'Emails'], ['messages', 'Client messages'], ['sent', 'Sent'], ['calls', 'Calls'], ['leads', 'Leads'], ['tasks', 'Tasks'], ['inspections', 'Inspections'], ['invoices', 'Invoices'], ['estimates', 'Proposals'], ['maintenance', 'Maintenance']];
  const WQ_BUCKETS = {
    emails: [['new', 'Needs attention'], ['today', 'Today'], ['overdue', 'Overdue'], ['waiting', 'Waiting for reply'], ['scheduled', 'Scheduled'], ['completed', 'Completed'], ['all', 'All mail']],
    messages: [['new', 'Needs reply'], ['today', 'Today'], ['overdue', 'Overdue'], ['waiting', 'Waiting on customer'], ['scheduled', 'Scheduled'], ['completed', 'Done'], ['closed', 'Closed'], ['all', 'All conversations']],
    estimates: [['new', 'Send or finish'], ['waiting', 'Awaiting customer'], ['today', 'Follow up today'], ['overdue', 'Overdue'], ['scheduled', 'Scheduled'], ['all', 'All open proposals']],
    maintenance: [['new', 'No due date'], ['today', 'Due today'], ['overdue', 'Overdue'], ['scheduled', 'Scheduled'], ['all', 'All equipment']],
    invoices: [['ready', 'Ready to bill'], ['new', 'No follow-up date'], ['waiting', 'Promised to pay'], ['today', 'Due today'], ['overdue', 'Overdue'], ['scheduled', 'Scheduled'], ['all', 'All unpaid']],
    inspections: [['new', 'Needs attention'], ['waiting', 'Corrective or customer'], ['today', 'Due today'], ['overdue', 'Overdue'], ['scheduled', 'Scheduled'], ['completed', 'Finished'], ['all', 'All inspections']],
    sent: [['waiting', 'Awaiting reply'], ['new', 'Not delivered'], ['completed', 'Replied'], ['all', 'All sent']],
    calls: [['new', 'New calls'], ['missed', 'Missed calls'], ['today', 'Callbacks today'], ['overdue', 'Overdue'], ['waiting', 'Waiting'], ['scheduled', 'Scheduled'], ['completed', 'Completed'], ['all', 'All calls']],
    leads: [['contact_today', 'Contact today'], ['overdue', 'Overdue'], ['today', 'Follow-ups today'], ['new', 'Needs next step'], ['waiting', 'Waiting on customer'], ['scheduled', 'Scheduled'], ['qualified', 'Qualified'], ['converted', 'Converted'], ['closed', 'Lost / closed'], ['all', 'All leads']],
    tasks: [['new', 'No due date'], ['today', 'Due today'], ['overdue', 'Overdue'], ['scheduled', 'Scheduled'], ['completed', 'Completed'], ['all', 'All tasks']]
  };
  const wq = { dept: 'emails', bucket: 'new', owner: '', counts: null, users: null };
  const wqIsDue = b => b === 'today' || b === 'overdue';

  async function wqLoadUsers() {
    if (wq.users) return wq.users;
    try { const j = await api('/api/admin/users'); wq.users = (j.users || []).map(u => u.email).filter(Boolean); }
    catch { wq.users = []; }
    $('#wqOwners').innerHTML = wq.users.map(e => `<option value="${esc(e)}"></option>`).join('');
    $('#wqOwnerFilter').innerHTML = '<option value="">Everyone</option><option value="unassigned">Unassigned</option>' + wq.users.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
    $('#wqOwnerFilter').value = wq.owner;
    return wq.users;
  }

  function wqTabs() {
    const c = wq.counts || {};
    $('#wqDepts').innerHTML = WQ_DEPTS.map(([k, l]) => `<button type="button" role="tab" aria-selected="${wq.dept === k}" class="wqtab ${wq.dept === k ? 'on' : ''}" data-wq-dept="${k}">${l}${c[k] ? ` <span>${c[k].open || 0}</span>` : ''}</button>`).join('');
    $('#wqBuckets').innerHTML = WQ_BUCKETS[wq.dept].map(([k, l]) => `<button type="button" class="wqchip ${wq.bucket === k ? 'on' : ''}" data-wq-bucket="${k}">${l}${c[wq.dept] && c[wq.dept][k] !== undefined ? ` · ${c[wq.dept][k]}` : ''}</button>`).join('');
    if (wq.dept === 'maintenance') { const ab = document.createElement('button'); ab.type = 'button'; ab.className = 'btn small'; ab.id = 'mtAdd'; ab.textContent = '+ Add equipment'; ab.onclick = addMaintenance; $('#wqBuckets').appendChild(ab); }
  }

  function wqKpis(counts) {
    $('#wqKpis').innerHTML = WQ_DEPTS.map(([k, l]) => {
      const c = counts[k] || {};
      return `<div class="st pt-${['blue', 'red', 'purple', 'green', 'teal', 'amber'][WQ_DEPTS.findIndex(d => d[0] === k)] || 'blue'}"><span>${l}</span><b>${(c.new || 0) + (c.missed || 0) + (c.contact_today || 0)}</b><small>need attention · ${c.today || 0} due today · ${c.overdue || 0} overdue</small></div>`;
    }).join('');
    // Untouched leads sit in the overdue bucket by rule, but they are not overdue follow-ups: keep them out of these totals.
    const sum = b => WQ_DEPTS.reduce((n, [k]) => n + (k === 'leads' && b === 'overdue' ? 0 : (((counts[k] || {})[b]) || 0)), 0);
    const g = $('#wqGlance');
    if (g) g.innerHTML = '<h3 class="secth" style="margin-top:0">Today at a glance</h3>' + [
      ['Follow-ups due', sum('today') + sum('overdue'), ''],
      ['Overdue items', sum('overdue'), sum('overdue') > 0 ? 'red' : ''],
      ['Scheduled later', sum('scheduled'), ''],
      ['Open items', ['new', 'missed', 'contact_today', 'today', 'overdue', 'waiting', 'scheduled'].reduce((n, b) => n + sum(b), 0), '']
    ].map(([l, v, t]) => '<div class="st" style="margin:4px 0"><span>' + esc(l) + '</span><b' + (t === 'red' ? ' style="color:#b42318"' : '') + '>' + v + '</b></div>').join('');
  }

  // Equipment and facility records. The first due date comes from the last service plus the service interval.
  function addMaintenance() {
    return openForm({ title: 'Add equipment or facility item', sub: 'It joins the Maintenance queue. Due dates are worked there.',
      defs: [{ name: 'name', label: 'Name', wide: true }, { name: 'category', label: 'Type', type: 'select', options: ['Van', 'Vacuum', 'Machine', 'Facility', 'Other'] }, { name: 'location', label: 'Location or van number' }, { name: 'interval_days', label: 'Service every (days)', type: 'number' }, { name: 'last_service_date', label: 'Last serviced', type: 'date' }, { name: 'notes', label: 'Notes', type: 'textarea', wide: true }],
      submit: f => api('/api/admin/maintenance', { method: 'POST', json: f }),
      after: () => { toast('Added'); loadWorkQueue(); } });
  }
  function wqRow(it) {
    const id = it.id, d = it.dept;
    const dueText = it.due ? `<small>${wqIsDue(it.bucket) || it.bucket === 'scheduled' ? 'Due' : 'Date'} ${esc(it.due)}</small>` : '';
    const when = `<td>${esc(fmtWhen(it.when))}${dueText ? '<br>' + dueText : ''}<br><small class="muted">${esc(WQ_LABEL_TEXT[it.bucket] || it.bucket)}</small>${it.escalated ? '<br><b style="color:#b42318">Escalated: not returned in time</b>' : ''}</td>`;
    const owner = `<td><div class="wqrow-act"><input list="wqOwners" data-owner-for="${id}" data-dept="${d}" value="${esc(it.assigned_to || '')}" placeholder="Unassigned" aria-label="Owner"><button class="btn ghost" type="button" data-wq-act="assign" data-wq-dept="${d}" data-id="${id}">Save</button></div></td>`;
    const itemCell = `<td>${esc(it.title || '')}${it.note ? `<br><small class="muted">${esc(String(it.note).slice(0, 160))}</small>` : ''}</td>`;
    const typeCell = `<td><span class="pill" style="font-size:11px">${esc((WQ_DEPTS.find(x => x[0] === d) || [d, d])[1])}</span></td>`;
    const relatedCell = `<td>${esc(it.who || '—')}</td>`;
    const prioCell = `<td>${it.priority ? esc(it.priority) : '—'}</td>`;
    const dateIn = `<input type="date" data-date-for="${id}" aria-label="Date">`;
    const btn = (act, label, cls = 'ghost') => `<button class="btn ${cls}" type="button" data-wq-act="${act}" data-wq-dept="${d}" data-id="${id}">${label}</button>`;
    let next = '';
    if (d === 'emails') {
      // A finished email can only be reopened before its date or state changes; the queue refuses those moves on it.
      const finished = it.bucket === 'completed';
      next = `${finished ? btn('reopen', 'Reopen') : `${btn('handle', 'Complete', '')}${btn('waiting', 'Waiting for reply')}${btn('cancel', 'Cancel')}`}${btn('task', 'Create task')}${btn('link', 'Link')}${btn('thread', 'Thread')}`
        + (finished ? '' : `<div class="wqrow-act">${dateIn}${btn('schedule', 'Schedule')}</div>
        <div class="wqrow-act"><input type="datetime-local" data-until-for="${id}" aria-label="Snooze until">${btn('snooze', 'Snooze')}</div>`);
    } else if (d === 'calls') {
      // A finished call can only be reopened; the queue refuses every other move on it.
      next = it.bucket === 'completed' ? btn('reopen', 'Reopen')
        : `${btn('handle', 'Complete', '')}${btn('waiting', 'Waiting')}${btn('cancel', 'Cancel')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Schedule callback')}</div>`;
    } else if (d === 'leads') {
      // A lead's next step is completed or put on hold from here; setting a new date starts a new step.
      next = `${it.due ? btn('complete', 'Complete', '') + btn('no_answer', 'No answer', '') + btn('waiting', 'Waiting') : ''}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set next step', '')}</div>${it.due ? btn('clear', 'Clear next step') : ''}<a class="btn ghost" href="#leads">Open lead</a>`;
    } else if (d === 'messages') {
      // Closing needs a note, reopening needs a reason, waiting needs who and when. The conversation keeps its own record.
      next = it.bucket === 'closed' ? btn('reopen', 'Reopen')
        : `${btn('close', 'Close', '')}${btn('waiting', 'Waiting on customer')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set follow-up', '')}</div>`;
    } else if (d === 'estimates') {
      // The proposal is sent, changed and approved on its own screen. The queue sets the owner, the follow-up date or a wait.
      next = `${btn('waiting', 'Waiting on customer')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set follow-up', '')}</div><a class="btn ghost" href="#proposals">Open proposal</a>`;
    } else if (d === 'invoices') {
      // Money: owner and manager only. The queue sets the owner, the follow-up date, or a promise to pay. Payments stay on the invoice.
      // A draft made at completion is not sent yet: its only action is to open it and send it.
      next = it.bucket === 'ready' ? `<button class="btn" type="button" data-rec="invoices:${id}">Review and send</button>` : `${btn('waiting', 'Promise to pay')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set follow-up', '')}</div><a class="btn ghost" href="#invoices">Open invoice</a>`;
    } else if (d === 'maintenance') {
      // Service is recorded here; the next due date moves on by the service interval.
      next = `${btn('serviced', 'Mark serviced')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set due date', '')}</div>`;
    } else if (d === 'inspections') {
      // Signing, corrective work, reinspection and acceptance are done on the inspection. The queue sets the owner and the date.
      next = `<div class="wqrow-act">${dateIn}${btn('schedule', 'Set due date', '')}</div><a class="btn ghost" href="#quality">Open in Quality</a>`;
    } else if (d === 'sent') {
      next = it.bucket === 'completed' ? btn('reopen', 'Reopen') : btn('handle', 'Mark handled');
    } else {
      // A finished task can only be reopened here. Open tasks are completed, put on hold, cancelled or re-dated.
      next = it.bucket === 'completed' ? btn('reopen', 'Reopen')
        : `${btn('complete', 'Complete', '')}${btn('waiting', 'Waiting')}${btn('cancel', 'Cancel')}<div class="wqrow-act">${dateIn}${btn('schedule', 'Set due date', '')}</div>`;
    }
    const pickCell = d === 'tasks' ? `<td><input type="checkbox" class="wqpick" value="${id}" aria-label="Select this task"></td>` : '<td></td>';
    return `<tr>${pickCell}${itemCell}${typeCell}${relatedCell}${prioCell}${when}${d === 'sent' ? '<td>—</td>' : owner}<td><div class="wqrow-act">${next}</div></td></tr>`;
  }
  const WQ_LABEL_TEXT = { ready: 'Ready to bill', new: 'Needs attention', missed: 'Missed', contact_today: 'Contact today', today: 'Today', overdue: 'Overdue', waiting: 'Waiting', scheduled: 'Scheduled', qualified: 'Qualified', converted: 'Converted', completed: 'Completed', closed: 'Closed' };

  // Bulk actions for tasks: assign an owner and/or set a due date on every selected task.
  function wqBulkSync() {
    const n = document.querySelectorAll('#wqRows .wqpick:checked').length;
    const bar = $('#wqBulk'); if (bar) bar.hidden = !n;
    const c = $('#wqBulkCount'); if (c) c.textContent = n + ' selected';
  }
  if ($('#wqBulkApply')) $('#wqBulkApply').onclick = async () => {
    const ids = [...document.querySelectorAll('#wqRows .wqpick:checked')].map(x => Number(x.value));
    const owner = $('#wqBulkOwner').value.trim(), date = $('#wqBulkDate').value;
    if (!ids.length) return;
    if (!owner && !date) return toast('Choose an owner, a due date, or both.', true);
    let done = 0;
    for (const id of ids) { const json = {}; if (owner) json.assigned_to = owner; if (date) json.due_date = date; try { await api('/api/admin/tasks/' + id + '/work', { method: 'POST', json }); done++; } catch (err) { toast(err.message, true); } }
    toast(done + ' of ' + ids.length + ' tasks updated');
    wqRender().catch(err => toast(err.message, true));
  };
  async function wqRender() {
    // Counts follow the owner filter, so the tabs, the KPIs and the "other departments" links match the list shown.
    const scoped = await api('/api/admin/work-queue/summary?assigned_to=' + encodeURIComponent(wq.owner || ''));
    wq.counts = scoped.counts;
    wqKpis(scoped.counts);
    wqTabs();
    const priority = wq.dept === 'tasks' ? $('#wqPriority').value : '';
    $('#wqPriority').hidden = wq.dept !== 'tasks';
    const qs = `dept=${wq.dept}&bucket=${wq.bucket}` + (wq.owner ? `&assigned_to=${encodeURIComponent(wq.owner)}` : '') + (priority ? `&priority=${encodeURIComponent(priority)}` : '');
    const j = await api('/api/admin/work-queue?' + qs);
    const shown = wqFilterText(j.items);
    // Empty list: say which filter is showing, and point to other departments that have overdue work (the side card counts them).
    const wqEmpty = () => {
      const c = wq.counts || {};
      const deptLabel = (WQ_DEPTS.find(([k]) => k === wq.dept) || [])[1] || wq.dept;
      const bucketLabel = (WQ_BUCKETS[wq.dept].find(([k]) => k === wq.bucket) || [])[1] || wq.bucket;
      const elsewhere = WQ_DEPTS.filter(([k]) => k !== wq.dept && c[k] && Number(c[k].overdue) > 0)
        .map(([k, l]) => `<button type="button" class="btn small ghost" data-wq-jump="${k}">${esc(l)}: ${c[k].overdue} overdue</button>`).join(' ');
      const next = !elsewhere ? `<p class="muted" style="margin:10px 0 6px">Nothing needs attention right now. To get started: <button type="button" class="btn small ghost" data-wq-go="leads">Add or review leads</button> <button type="button" class="btn small ghost" data-wq-go="calls">Check calls and the phone line</button> <button type="button" class="btn small ghost" data-wq-go="customers">Add a customer</button></p>` : '';
      return `<tr><td colspan="8"><p class="muted" style="margin:6px 0">Nothing in ${esc(deptLabel)} · ${esc(bucketLabel)} right now.</p>${elsewhere ? `<p class="muted" style="margin:6px 0">Other departments have overdue work:</p>${elsewhere}` : ''}${next}</td></tr>`;
    };
    $('#wqRows').innerHTML = shown.length ? shown.map(wqRow).join('') : wqEmpty();
    $('#wqRows').querySelectorAll('[data-wq-go]').forEach(b => b.onclick = () => go(b.dataset.wqGo));
    $('#wqRows').querySelectorAll('[data-wq-jump]').forEach(b => b.onclick = () => {
      const k = b.dataset.wqJump, opts = WQ_BUCKETS[k] || [];
      wq.dept = k; wq.bucket = opts.some(([x]) => x === 'overdue') ? 'overdue' : (opts[0] || ['new'])[0];
      wqRender().catch(err => toast(err.message, true));
    });
    bindOpeners($('#wqRows')); // "Review and send" and similar buttons open their record
    $$('#wqRows .wqpick').forEach(x => x.onchange = wqBulkSync); wqBulkSync();
    $('#wqCount').textContent = `${shown.length} item${shown.length === 1 ? '' : 's'}${j.items.length === 500 ? ' (first 500 shown)' : ''}`;
  }

  // Today's Work: the assistant (suggestions only), the day's schedule, and My work / All work.
  function setWqScope(mine) {
    wq.owner = mine ? ((state.me && state.me.email) || '') : '';
    const sel = $('#wqOwnerFilter'); if (sel) sel.value = wq.owner;
    $('#wqScopeMine').classList.toggle('on', !!mine); $('#wqScopeAll').classList.toggle('on', !mine);
    wqRender().catch(err => toast(err.message, true));
  }
  async function loadWqAssist() {
    const box = $('#wqAssist'); if (!box) return;
    let r; try { r = await api('/api/admin/work-queue/assistant'); } catch (err) { box.innerHTML = '<p class="muted">The assistant could not load: ' + esc(err.message) + '</p>'; return; }
    box.innerHTML = '<h3 class="secth" style="margin-top:0">AI work assistant</h3>'
      + (r.suggestions.length ? '<ul class="plain">' + r.suggestions.map((s, i) => '<li style="margin:6px 0">' + esc(s.text) + ' <button type="button" class="btn small ghost" data-wq-go="' + i + '">Open</button></li>').join('') + '</ul>' : '<p class="muted">Nothing needs attention right now.</p>')
      + '<p class="muted" style="margin:6px 0 0;font-size:12px">' + esc(r.note) + '</p>';
    box.querySelectorAll('[data-wq-go]').forEach(b => b.onclick = () => { const s = r.suggestions[Number(b.dataset.wqGo)]; wq.dept = s.dept; wq.bucket = s.bucket; wqRender().catch(err => toast(err.message, true)); });
  }
  async function loadWqSchedule() {
    const box = $('#wqSchedule'); if (!box) return;
    let r; try { r = await api('/api/admin/work-queue/schedule'); } catch (err) { box.innerHTML = '<p class="muted">The schedule could not load: ' + esc(err.message) + '</p>'; return; }
    box.innerHTML = '<h3 class="secth" style="margin-top:0">Today’s schedule · ' + esc(fmtDate(r.date)) + '</h3>'
      + (r.appointments.length ? '<ul class="plain">' + r.appointments.map(v => '<li style="margin:4px 0"><b>' + esc(v.start_time || 'Any time') + '</b> ' + esc(v.title) + ' <small class="muted">' + esc(v.type) + (v.address ? ' · ' + esc(v.address) : '') + ' · ' + esc(v.status) + '</small></li>').join('') + '</ul>' : '<p class="muted">No appointments today.</p>')
      + '<h4 style="margin:10px 0 4px">Follow-ups due</h4>'
      + (r.follow_ups.length ? '<ul class="plain">' + r.follow_ups.map(f => '<li style="margin:4px 0">' + (f.overdue ? '<span class="badge red">Overdue</span> ' : '') + esc(fmtDate(f.date)) + ' · ' + esc(f.who) + ' <small class="muted">' + esc(f.what) + '</small></li>').join('') + '</ul>' : '<p class="muted">No follow-ups due.</p>');
  }

  if ($('#wqAddTask')) $('#wqAddTask').onclick = () => { go('issues'); setTimeout(() => { const b = $('#issAdd'); if (b) b.click(); }, 300); };
  async function loadWorkQueue() {
    await wqLoadUsers();
    // Company-wide count for the nav badge only. The tabs and KPIs come from wqRender, which uses the owner scope shown.
    const s = await api('/api/admin/work-queue/summary');
    const dueNow = WQ_DEPTS.reduce((n, [k]) => n + (s.counts[k].today || 0) + (s.counts[k].overdue || 0), 0);
    const nav = $('#navToday'); if (nav) { nav.hidden = !dueNow; nav.textContent = String(dueNow); }
    $('#wqDate').textContent = `Business day ${s.today} · ${s.timezone}`;
    $('#wqScopeMine').onclick = () => setWqScope(true);
    $('#wqScopeAll').onclick = () => setWqScope(false);
    loadWqAssist(); loadWqSchedule();
    await wqRender();
  }

  async function wqAct(btn) {
    const act = btn.dataset.wqAct, d = btn.dataset.wqDept, id = btn.dataset.id;
    if (act === 'link') return wqLink(id);
    if (act === 'thread') return wqThread(id);
    // Completing, waiting, cancelling and reopening need a note, a follow-up date or a reason. Collect it first, then send it.
    if (d === 'tasks' && ['complete', 'waiting', 'cancel', 'reopen'].includes(act)) {
      const defs = act === 'complete' ? [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }]
        : act === 'waiting' ? [{ name: 'waiting_on', label: 'Waiting on (what, or who)', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }]
        : [{ name: 'reason', label: act === 'cancel' ? 'Reason for cancelling' : 'Reason for reopening', type: 'textarea', wide: true }];
      const title = { complete: 'Complete this task', waiting: 'Waiting on this task', cancel: 'Cancel this task', reopen: 'Reopen this task' }[act];
      return openForm({ title, sub: 'The reason or note is kept with the task and in its history.', defs,
        submit: f => api(`/api/admin/tasks/${id}/work`, { method: 'POST', json: { action: act, ...f } }),
        after: () => { toast(act === 'complete' ? 'Completed' : act === 'cancel' ? 'Cancelled' : act === 'reopen' ? 'Reopened' : 'Waiting'); loadWorkQueue(); } });
    }
    if (d === 'estimates' && act === 'waiting') {
      return openForm({ title: 'Waiting on the customer', sub: 'What they are deciding, and when to follow up. The proposal itself does not change.', defs: [{ name: 'waiting_on', label: 'What they are deciding', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }],
        submit: f => api(`/api/admin/work-queue/estimates/${id}/work`, { method: 'POST', json: { action: 'wait', ...f } }),
        after: () => { toast('Waiting'); loadWorkQueue(); } });
    }
    if (d === 'messages' && ['close', 'waiting', 'reopen'].includes(act)) {
      const defs = act === 'close' ? [{ name: 'note', label: 'How it ended (note)', type: 'textarea', wide: true }]
        : act === 'waiting' ? [{ name: 'waiting_on', label: 'What the customer owes us', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }]
        : [{ name: 'reason', label: 'Reason for reopening', type: 'textarea', wide: true }];
      const title = { close: 'Close this conversation', waiting: 'Waiting on the customer', reopen: 'Reopen this conversation' }[act];
      return openForm({ title, sub: 'The note is kept with the conversation and in the work history.', defs,
        submit: f => api(`/api/admin/work-queue/conversations/${encodeURIComponent(id)}/work`, { method: 'POST', json: { action: act === 'waiting' ? 'wait' : act, ...f } }),
        after: () => { toast(act === 'close' ? 'Closed' : act === 'reopen' ? 'Reopened' : 'Waiting'); loadWorkQueue(); } });
    }
    if (d === 'invoices' && act === 'waiting') {
      return openForm({ title: 'Promise to pay', sub: 'Who promised, and the date the payment is promised for. The invoice itself does not change.', defs: [{ name: 'waiting_on', label: 'Who promised and what', wide: true }, { name: 'date', label: 'Promised for', type: 'date' }],
        submit: f => api(`/api/admin/work-queue/invoices/${id}/work`, { method: 'POST', json: { action: 'wait', ...f } }),
        after: () => { toast('Promise recorded'); loadWorkQueue(); } });
    }
    // No answer: the note says what was tried. The next try is set by the server on the no-answer cadence (lead-sequence.js).
    if (d === 'leads' && act === 'no_answer') {
      return openForm({ title: 'No answer on this lead', sub: 'What was tried (call, text, email). The next try is set automatically; after four tries with no answer, a manager is asked to decide.', defs: [{ name: 'note', label: 'What was tried', type: 'textarea', wide: true }],
        submit: f => api(`/api/admin/leads/${id}/work`, { method: 'POST', json: { action: 'complete', outcome: 'no_answer', ...f } }),
        after: () => { toast('No answer recorded'); loadWorkQueue(); } });
    }
    if (d === 'leads' && (act === 'complete' || act === 'waiting')) {
      const defs = act === 'complete' ? [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }]
        : [{ name: 'waiting_on', label: 'Waiting on (what, or who)', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }];
      return openForm({ title: act === 'complete' ? 'Complete this next step' : 'Waiting on this lead', sub: 'The note is kept with the lead and in the work history.', defs,
        submit: f => api(`/api/admin/leads/${id}/work`, { method: 'POST', json: { action: act, ...f } }),
        after: () => { toast(act === 'complete' ? 'Completed' : 'Waiting'); loadWorkQueue(); } });
    }
    if ((d === 'emails' || d === 'calls') && ['handle', 'waiting', 'cancel', 'reopen'].includes(act)) {
      const noun = d === 'calls' ? 'call' : 'email';
      const defs = act === 'handle' ? [{ name: 'note', label: 'Completion note (what was done)', type: 'textarea', wide: true }]
        : act === 'waiting' ? [{ name: 'waiting_on', label: 'Waiting on (what, or who)', wide: true }, { name: 'date', label: 'Follow up on', type: 'date' }]
        : [{ name: 'reason', label: act === 'cancel' ? 'Reason for cancelling' : 'Reason for reopening', type: 'textarea', wide: true }];
      const title = { handle: `Complete this ${noun}`, waiting: `Waiting on this ${noun}`, cancel: `Cancel this ${noun}`, reopen: `Reopen this ${noun}` }[act];
      const url = d === 'calls' ? `/api/admin/calls/${id}/work` : `/api/admin/inbox/${id}/state`;
      return openForm({ title, sub: 'The reason or note is kept with the item and in its history.', defs,
        submit: f => api(url, { method: 'POST', json: { action: act, ...f } }),
        after: () => { toast(act === 'handle' ? 'Completed' : act === 'cancel' ? 'Cancelled' : act === 'reopen' ? 'Reopened' : 'Waiting'); loadWorkQueue(); } });
    }
    const date = (document.querySelector(`[data-date-for="${id}"]`) || {}).value || '';
    const ownerEl = document.querySelector(`[data-owner-for="${id}"]`);
    const owner = ownerEl ? ownerEl.value.trim() : '';
    const untilRaw = (document.querySelector(`[data-until-for="${id}"]`) || {}).value || '';
    if (act === 'schedule' && !date) return toast('Choose a date first.', true);
    if (act === 'snooze' && !untilRaw) return toast('Choose when to bring it back.', true);
    let method = 'POST', url, json;
    if (d === 'emails' && act === 'task') {
      url = `/api/admin/inbox/${id}/task`;
      json = owner ? { assigned_to: owner } : {};
    } else if (d === 'emails') {
      url = `/api/admin/inbox/${id}/state`;
      json = act === 'schedule' ? { action: 'schedule', date } : act === 'snooze' ? { action: 'snooze', until: new Date(untilRaw).toISOString() } : act === 'assign' ? { action: 'assign', assigned_to: owner } : { action: act };
    } else if (d === 'sent') {
      toast('Sent emails are tracked automatically.');
      return;
    } else if (d === 'calls') {
      url = `/api/admin/calls/${id}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : act === 'assign' ? { action: 'assign', assigned_to: owner } : { action: act };
    } else if (d === 'leads') {
      if (act === 'clear') { method = 'DELETE'; url = `/api/admin/leads/${id}/follow-up`; }
      else if (act === 'schedule') { url = `/api/admin/leads/${id}/follow-up`; json = { date, note: 'Next step from Today’s work' }; }
      else { url = `/api/admin/leads/${id}/assign`; json = { assigned_to: owner }; }
    } else if (d === 'invoices') {
      url = `/api/admin/work-queue/invoices/${id}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : { action: 'assign', assigned_to: owner };
    } else if (d === 'sent') {
      url = `/api/admin/work-queue/sent/${id}/work`;
      json = { action: act };
    } else if (d === 'maintenance') {
      url = `/api/admin/maintenance/${id}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : act === 'serviced' ? { action: 'serviced' } : { action: 'assign', assigned_to: owner };
    } else if (d === 'estimates') {
      url = `/api/admin/work-queue/estimates/${id}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : { action: 'assign', assigned_to: owner };
    } else if (d === 'messages') {
      url = `/api/admin/work-queue/conversations/${encodeURIComponent(id)}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : { action: 'assign', assigned_to: owner };
    } else if (d === 'inspections') {
      url = `/api/admin/qc/inspections/${id}/work`;
      json = act === 'schedule' ? { action: 'schedule', date } : { action: 'assign', assigned_to: owner };
    } else {
      url = `/api/admin/tasks/${id}/work`;
      json = act === 'schedule' ? { due_date: date } : { assigned_to: owner };
    }
    await api(url, { method, json });
    toast(act === 'schedule' ? 'Scheduled' : act === 'assign' ? 'Owner saved' : 'Saved');
    await loadWorkQueue();
  }

  async function openCloseout() {
    const r = await api('/api/admin/closeout');
    const rows = [['New leads received', r.new_leads_received], ['Calls handled', r.calls_handled], ['Emails handled', r.emails_handled], ['Follow-ups completed', r.follow_ups_completed], ['Tasks completed', r.tasks_completed], ['Activities rescheduled', r.activities_rescheduled], ['Overdue now', r.overdue_now], ['Awaiting customer', r.awaiting_customer], ['Unassigned open items', r.unassigned_open], ['Needs attention now', r.needs_attention_now]];
    openDrawer({
      title: 'End-of-day report', sub: `${r.date} · ${r.timezone}`,
      body: `<table class="t"><tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`).join('')}</tbody></table>
        <h3>Needs management attention</h3>${r.exceptions.length ? `<ul>${r.exceptions.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="muted">No exceptions.</p>'}
        <p class="muted">Rescheduled work is reported as rescheduled, not completed.${r.note ? ' ' + esc(r.note) : ''}</p>`,
      footer: ''
    });
  }

  // Round 3: search, priority, email links and thread, Command Center card.
  const wqFilterText = (items) => {
    const q = ($('#wqSearch').value || '').trim().toLowerCase();
    return q ? items.filter(i => `${i.title || ''} ${i.who || ''}`.toLowerCase().includes(q)) : items;
  };
  // Pick the lead, customer or project for an email from lists (no typed record numbers).
  async function wqLink(id) {
    let leads = [], customers = [], projects = [];
    try {
      [leads, customers, projects] = await Promise.all([
        api('/api/admin/leads').then(j => j.leads || []),
        api('/api/admin/customers').then(j => j.customers || []),
        api('/api/admin/pm/projects').then(j => j.projects || [])
      ]);
    } catch (err) { return toast(err.message, true); }
    const opts = (rows, label) => '<option value="">Leave unchanged</option>' +
      rows.slice(0, 300).map(r => `<option value="${r.id}">${esc(label(r))}</option>`).join('');
    openDrawer({
      title: 'Link this email',
      sub: 'Choose the lead, customer or project this email belongs to. Leave a box on "Leave unchanged" to skip it.',
      body: `<label>Lead<select id="lkLead">${opts(leads, l => `#${l.id} ${esc(l.contact_name || l.company || l.email || '')}`)}</select></label>
        <label>Customer<select id="lkCust">${opts(customers, c => `#${c.id} ${esc(c.name || c.company || c.email || '')}`)}</select></label>
        <label>Project<select id="lkProj">${opts(projects, p => `#${p.id} ${esc(p.name || p.number || '')}`)}</select></label>`,
      footer: '<button class="btn" id="lkSave" type="button">Link</button>'
    });
    $('#lkSave').onclick = async () => {
      const json = {};
      if ($('#lkLead').value) json.lead_id = Number($('#lkLead').value);
      if ($('#lkCust').value) json.customer_id = Number($('#lkCust').value);
      if ($('#lkProj').value) json.project_id = Number($('#lkProj').value);
      if (!Object.keys(json).length) return toast('Choose at least one record to link.', true);
      try {
        await api(`/api/admin/inbox/${id}/link`, { method: 'POST', json });
        toast('Linked');
        closeDrawer();
        await loadWorkQueue();
      } catch (err) { toast(err.message, true); }
    };
  }
  async function wqThread(id) {
    const j = await api(`/api/admin/inbox/${id}/thread`);
    const body = j.messages.length
      ? j.messages.map(m => `<div class="thread-msg ${m.kind === 'sent' ? 'sent' : ''}"><small>${esc(fmtWhen(m.at))} · ${m.kind === 'sent' ? 'Sent' : 'Received'}${m.status ? ' · ' + esc(m.status) : ''} · ${esc(m.who || '')}</small><p><b>${esc(m.subject || '')}</b></p><p>${esc(m.text || '')}</p></div>`).join('')
      : '<p class="muted">No messages with this address yet.</p>';
    openDrawer({ title: 'Conversation', sub: j.address, body: body + '<h3>Attachments on this email</h3><div id="wqAtt"><p class="muted">Loading…</p></div>', footer: '' });
    try {
      const att = await api(`/api/admin/inbox/${id}/attachments`);
      $('#wqAtt').innerHTML = att.attachments.length
        ? att.attachments.map(x => `<p><button class="btn ghost" type="button" data-att="${esc(x.id)}" data-att-name="${esc(x.name)}">${esc(x.name)} · ${Math.max(1, Math.round(x.size / 1024))} KB</button></p>`).join('')
        : '<p class="muted">No attachments.</p>';
    } catch (err) { $('#wqAtt').innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
    $('#wqAtt').addEventListener('click', async e => {
      const b = e.target.closest('[data-att]'); if (!b) return;
      try {
        const r = await fetch(`/api/admin/inbox/${id}/attachments/${encodeURIComponent(b.dataset.att)}`, { headers: { 'X-BC-CSRF': '1' } });
        if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || 'Download failed'); }
        const url = URL.createObjectURL(await r.blob());
        const link = document.createElement('a'); link.href = url; link.download = b.dataset.attName || 'attachment'; document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      } catch (err) { toast(err.message, true); }
    });
  }
  async function loadCcWork() {
    const box = $('#ccWorkKpis'); if (!box) return;
    const s = await api('/api/admin/work-queue/summary');
    box.innerHTML = WQ_DEPTS.map(([k, l]) => {
      const c = s.counts[k] || {};
      return `<div class="st"><span>${l}</span><b>${(c.new || 0) + (c.missed || 0) + (c.contact_today || 0)}</b><small>need attention · ${(c.today || 0) + (c.overdue || 0)} due or overdue</small></div>`;
    }).join('');
  }
  const wqRefresh = () => wqRender().catch(err => toast(err.message, true));
  $('#wqSearch').addEventListener('input', wqRefresh);
  $('#wqPriority').addEventListener('change', wqRefresh);

  $('#wqDepts').addEventListener('click', e => {
    const b = e.target.closest('[data-wq-dept]'); if (!b) return;
    wq.dept = b.dataset.wqDept; wq.bucket = WQ_BUCKETS[wq.dept][0][0];
    wqRender().catch(err => toast(err.message, true));
  });
  $('#wqBuckets').addEventListener('click', e => {
    const b = e.target.closest('[data-wq-bucket]'); if (!b) return;
    wq.bucket = b.dataset.wqBucket;
    wqRender().catch(err => toast(err.message, true));
  });
  $('#wqOwnerFilter').addEventListener('change', e => { wq.owner = e.target.value; wqRender().catch(err => toast(err.message, true)); });
  $('#wqRows').addEventListener('click', e => {
    const b = e.target.closest('[data-wq-act]'); if (!b) return;
    wqAct(b).catch(err => toast(err.message, true));
  });
  $('#wqCloseoutBtn').addEventListener('click', () => openCloseout().catch(err => toast(err.message, true)));

  const mailState = { emails: [] };
  $('#emailSearch').addEventListener('input', () => renderEmails()); $('#emailStatus').addEventListener('change', () => renderEmails());
  async function loadEmails() {
    const [r, ms, sup] = await Promise.all([api('/api/admin/emails'), api('/api/admin/m365/status').catch(() => ({})), api('/api/admin/email-suppression').catch(() => ({ addresses: [] }))]); mailState.emails = r.emails; mailState.blocked = new Map((sup.addresses || []).map(a => [a.address, a]));
    const ecc = (mailState.center && mailState.center.counts) || {};
    kpiTiles('#emailsKpis', [{ label: 'Inbox', sub: 'all mail', value: ecc['All'] || 0 }, { label: 'Needs reply', value: ecc['Needs reply'] || 0, alert: (ecc['Needs reply'] || 0) > 0 }, { label: 'Customer emails', value: ecc['Customer'] || 0 }, { label: 'Lead emails', value: ecc['Lead inquiries'] || 0 }, { label: 'Follow-ups', value: ecc['Scheduled'] || 0 }, { label: 'Sent (30 days)', value: r.summary.sent_30d }]);
    $('#emOutlook').innerHTML = '<p class="muted" style="font-size:12px;margin:0 0 4px">Outlook inbox</p><button type="button" class="btn small ghost" id="emOutlookBtn">' + (ms.connected ? 'Connected' : ms.configured ? 'Connect Outlook' : 'Set up Outlook') + '</button>' + (ms.last_error ? '<p class="err" style="display:block;font-size:12px">' + esc(ms.last_error) + '</p>' : '');
    $('#emOutlookBtn').onclick = () => openM365(ms);
    loadReplyDrafts();
    $$('#emTabs [data-emtab]').forEach(b => b.onclick = () => { mailState.box = b.dataset.emtab; $$('#emTabs [data-emtab]').forEach(x => x.classList.toggle('on', x === b)); renderEmails(); });
    $('#emTplBtn').onclick = async () => { let t = []; try { t = (await api('/api/admin/conversations?box=All')).templates || []; } catch { t = []; } openDrawer({ title: 'Email templates', sub: 'Approved wording. Copy into a reply and edit before you send.', body: t.map(x => '<div class="card" style="margin:8px 0"><b>' + esc(x.name) + '</b><div class="pre" style="white-space:pre-wrap;margin-top:6px">' + esc(x.body) + '</div></div>').join('') || '<p class="muted">No templates yet.</p>', footer: '<button class="btn ghost" data-close>Close</button>' }); };
    $('#emSettings').onclick = () => { location.hash = '#settings'; };
    $('#emCompose').onclick = () => openEmailCompose({});
    $('#navEmails').hidden = !r.summary.failed_30d; $('#navEmails').textContent = r.summary.failed_30d;
    { const sf = v => { $('#emailStatus').value = v; renderEmails(); }; wireTiles('#emailsKpis', { 'Sent (30 days)': () => sf('sent'), 'Failed (30 days)': () => sf('failed'), 'Total (30 days)': () => sf('') }); }
    let ib = document.getElementById('inboxCard');
    if (ms.connected) { if (!ib) { ib = document.createElement('div'); ib.id = 'inboxCard'; ib.className = 'card'; ib.style.cssText = 'margin:14px 0;padding:14px'; document.querySelector('.emgrid').after(ib); }
      const m = await api('/api/admin/inbox').catch(() => ({ messages: [] }));
      ib.innerHTML = `<h2 style="margin:0 0 8px;font-size:17px">Inbox (Outlook)</h2>${m.messages.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Received</th><th>From</th><th>Subject</th><th>Linked to</th></tr></thead><tbody>${m.messages.slice(0, 50).map(x => `<tr><td>${esc(fmtWhen(x.received_at))}</td><td>${esc(x.from_name || x.from_addr)}<small>${esc(x.from_addr)}</small></td><td>${x.web_link ? `<a href="${esc(webHref(x.web_link))}" target="_blank" rel="noopener">${esc(x.subject || '(no subject)')}</a>` : esc(x.subject || '')}<small>${esc(String(x.preview || '').slice(0, 120))}</small></td><td>${x.lead_id ? `<a href="#" data-ilead="${x.lead_id}">Lead #${x.lead_id}</a>` : ''}${x.customer_id ? ` <a href="#" data-icust="${x.customer_id}">Customer #${x.customer_id}</a>` : ''}${!x.lead_id && !x.customer_id ? '<span class="muted">—</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No messages synced yet.</p>'}`;
      $$('#inboxCard [data-ilead]').forEach(a => a.onclick = ev => { ev.preventDefault(); go('leads'); setTimeout(() => openLead(Number(a.dataset.ilead)), 350); });
      $$('#inboxCard [data-icust]').forEach(a => a.onclick = ev => { ev.preventDefault(); go('customers'); setTimeout(() => openCustomerPage(Number(a.dataset.icust)), 350); });
    } else if (ib) ib.remove();
    mailState.center = await api('/api/admin/email-center').catch(() => ({ failed: true, counts: {}, mailboxes: [], messages: [] }));
    if (mailState.center.failed) toast('Could not load email. Refresh the page to try again.', true);
    renderEmails();
    renderBlocked();
  }
  function renderBlocked() {
    let bc = document.getElementById('blockedCard');
    if (!bc) { bc = document.createElement('div'); bc.id = 'blockedCard'; bc.className = 'card'; bc.style.cssText = 'margin:14px 0;padding:14px'; document.querySelector('.emgrid').after(bc); }
    const list = [...mailState.blocked.values()];
    bc.innerHTML = `<h2 style="margin:0 0 4px;font-size:17px">Blocked from automated email (${list.length})</h2>` +
      `<p class="muted" style="margin:0 0 10px">Reminders, bid questions and AI follow-ups skip these addresses. Emails you write by hand still go out.</p>` +
      `<form id="blockForm" class="ig" style="margin-bottom:10px"><input id="blockEmail" type="email" placeholder="name@example.com" required>` +
      `<select id="blockReason"><option value="opted_out">Asked not to be emailed</option><option value="declined">Declined</option><option value="replied">Replied (pause automation)</option></select>` +
      `<button class="btn small" type="submit">Block address</button></form>` +
      (list.length ? `<div class="tablewrap"><table class="t"><thead><tr><th>Address</th><th>Reason</th><th>Since</th><th>Source</th><th></th></tr></thead><tbody>${list.map(a => `<tr><td>${esc(a.address)}</td><td>${esc(a.label)}</td><td>${esc(fmtWhen(a.created_at))}</td><td>${esc(a.source || '')}</td><td><button class="btn small ghost" data-unblock="${esc(a.address)}">Remove</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No addresses are blocked.</p>');
    $('#blockForm').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/admin/email-suppression', { method: 'POST', json: { email: $('#blockEmail').value.trim(), reason: $('#blockReason').value, detail: 'Recorded by staff' } }); toast('Address blocked'); loadEmails(); } catch (e) { toast(e.message, true); } };
    $$('#blockedCard [data-unblock]').forEach(b => b.onclick = async () => { if (!confirm('Allow automated email to ' + b.dataset.unblock + ' again?')) return; try { await api('/api/admin/email-suppression/' + encodeURIComponent(b.dataset.unblock), { method: 'DELETE' }); toast('Block removed'); loadEmails(); } catch (e) { toast(e.message, true); } });
  }
  // Replies the AI drafted for customers and leads. Nothing is sent until the owner clicks Send here.
  async function loadReplyDrafts() {
    let box = document.getElementById('emDrafts');
    if (!box) { box = document.createElement('div'); box.id = 'emDrafts'; $('#emOutlook').before(box); }
    const j = await api('/api/admin/reply-drafts').catch(() => ({ drafts: null }));
    const list = j.drafts || [];
    box.innerHTML = j.drafts == null ? '<p class="err" style="font-size:12px">Could not load the reply drafts. Refresh the page to try again.</p>' : list.length ? `<p class="muted" style="font-size:12px;margin:0 0 4px">Replies waiting for your approval (${list.length})</p>` + list.map(d =>
      `<div class="card" style="padding:8px;margin:0 0 8px" data-draft="${d.id}"><div style="font-size:12px"><b>${esc(d.to_addr)}</b> · ${esc(d.subject)}</div>` +
      `<textarea rows="4" style="width:100%;font-size:12px;margin:4px 0" data-body="${d.id}">${esc(d.body)}</textarea>` +
      `<div style="display:flex;gap:6px"><button type="button" class="btn small" data-send="${d.id}">Send</button><button type="button" class="btn small ghost" data-dismiss="${d.id}">Dismiss</button></div></div>`).join('') : '';
    box.querySelectorAll('[data-send]').forEach(b => b.onclick = async () => {
      if (!confirm('Send this reply to the customer now?')) return;
      const text = box.querySelector('[data-body="' + b.dataset.send + '"]').value;
      try { await api('/api/admin/reply-drafts/' + b.dataset.send + '/send', { method: 'POST', json: { body: text } }); toast('Reply sent'); loadReplyDrafts(); } catch (e) { toast(e.message, true); }
    });
    box.querySelectorAll('[data-dismiss]').forEach(b => b.onclick = async () => {
      try { await api('/api/admin/reply-drafts/' + b.dataset.dismiss + '/dismiss', { method: 'POST', json: {} }); toast('Draft dismissed'); loadReplyDrafts(); } catch (e) { toast(e.message, true); }
    });
  }
  function openM365(ms) {
    const steps = `<ol style="padding-left:18px;line-height:1.6"><li>Sign in to <b>portal.azure.com</b> with the Microsoft 365 admin account → <b>Microsoft Entra ID</b> → <b>App registrations</b> → <b>New registration</b>.</li>
      <li>Name: <i>Bright Clean Operations</i>. Supported accounts: <i>this organizational directory only</i>. Redirect URI (Web): <code>${esc(ms.redirect_uri || 'https://brightclean.net/api/m365/callback')}</code></li>
      <li><b>API permissions</b> → Add → Microsoft Graph → <b>Delegated</b>: <code>Mail.Read</code>, <code>User.Read</code>, <code>offline_access</code> → Grant admin consent.</li>
      <li><b>Certificates &amp; secrets</b> → New client secret → copy its <b>Value</b>.</li>
      <li>In Render → brightclean-web → Environment add <code>MS365_CLIENT_ID</code> (Application ID), <code>MS365_TENANT_ID</code> (Directory ID) and <code>MS365_CLIENT_SECRET</code> (the secret value). Save.</li>
      <li>Come back here and click <b>Connect Outlook</b>.</li></ol><p class="muted">Read-only: the system can read the inbox to link replies to leads and customers. It cannot send, move or delete mail.</p>`;
    openDrawer({ title: 'Outlook inbox (Microsoft 365)', sub: ms.connected ? `Connected as ${ms.account}` : ms.configured ? 'Ready to connect' : 'Not set up yet',
      body: `${ms.last_error ? `<p class="msg err">Last problem: ${esc(ms.last_error)}</p>` : ''}${ms.connected ? `<p>Connected as <b>${esc(ms.account || '')}</b>. ${ms.messages} messages synced${ms.last_sync ? `, last sync ${esc(fmtWhen(ms.last_sync))}` : ''}. New mail is checked every 3 minutes.</p>` : ms.configured ? '<p>The app registration is in place. Click Connect Outlook and sign in with the mailbox to read (for example info@brightclean.net).</p>' : steps}`,
      footer: `<button class="btn ghost" data-close>Close</button>${ms.connected ? '<button class="btn ghost" id="m365Sync">Sync now</button><button class="btn ghost" id="m365Disc">Disconnect</button>' : ms.configured ? '<button class="btn" id="m365Conn">Connect Outlook</button>' : ''}` });
    if ($('#m365Conn')) $('#m365Conn').onclick = async () => { try { const r = await api('/api/admin/m365/connect', { method: 'POST', json: {} }); location.href = r.url; } catch (e) { toast(e.message, true); } };
    if ($('#m365Sync')) $('#m365Sync').onclick = async () => { try { const r = await api('/api/admin/m365/sync', { method: 'POST', json: {} }); toast(r.error ? 'Sync problem: ' + r.error : `Synced: ${r.added || 0} new`, !!r.error); closeDrawer(); loadEmails(); } catch (e) { toast(e.message, true); } };
    if ($('#m365Disc')) $('#m365Disc').onclick = async () => { if (!confirm('Disconnect the Outlook inbox? Already-synced messages stay.')) return; try { await api('/api/admin/m365/disconnect', { method: 'POST', json: {} }); toast('Disconnected'); closeDrawer(); loadEmails(); } catch (e) { toast(e.message, true); } };
  }
  // ---- Email Center: mailboxes, the message list, and the whole conversation for one email ----
  function inMailbox(m, box) {
    if (box === 'Archived') return !!m.archived;
    if (m.archived) return false;
    if (box === 'Drafts') return m.source === 'draft';
    if (m.source === 'draft') return false;
    if (box === 'All') return true;
    if (box === 'Sent') return m.direction === 'out' && m.source === 'system';
    if (box === 'Needs reply') return m.reply === 'Needs reply';
    if (box === 'Scheduled') return m.source === 'scheduled';
    if (box === 'Drafts' || box === 'Archived') return false; // not saved yet
    return m.category === box;
  }
  function renderEmailBoxes() {
    const C = mailState.center || { counts: {}, mailboxes: [] }; const box = mailState.box || 'All';
    $('#emBoxes').innerHTML = (C.mailboxes || []).map(name => '<button type="button" class="ccq' + (box === name ? ' on' : '') + '" data-mb="' + esc(name) + '"><span>' + esc(name) + '</span><b>' + (C.counts[name] || 0) + '</b></button>').join('');
    $$('#emBoxes [data-mb]').forEach(b => b.onclick = () => { mailState.box = b.dataset.mb; renderEmails(); });
  }
  function renderEmails() {
    renderEmailBoxes();
    const C = mailState.center || { messages: [] };
    const q = $('#emailSearch').value.trim().toLowerCase(), st = $('#emailStatus').value, box = mailState.box || 'All';
    const rows = C.messages.filter(m => inMailbox(m, box)
      && (!st || (st === 'received' ? m.direction === 'in' : m.status === st))
      && (!q || [m.from, m.to, m.subject, m.preview, m.link && m.link.name].join(' ').toLowerCase().includes(q)));
    $('#emailsRows').innerHTML = rows.length ? rows.map(m => '<tr class="click' + (mailState.selKey === m.key ? ' on' : '') + '" data-mkey="' + esc(m.key) + '"><td>' + esc(fmtWhen(m.at)) + '</td>'
      + '<td>' + esc(m.direction === 'in' ? m.from : m.to) + (m.link ? ' <small class="muted">' + (m.link.type === 'customer' ? custBtn({ customer_id: m.link.id, company: m.link.company, customer_name: m.link.name, email: '' }, m.link.company || m.link.name) : esc(m.link.company || m.link.name || '')) + '</small>' : '') + '</td>'
      + '<td>' + (m.starred ? '<span style="color:#e0a100">★</span> ' : '') + (m.direction === 'in' && !m.read ? '<b>' : '') + esc(m.subject) + (m.direction === 'in' && !m.read ? '</b>' : '') + (m.preview ? '<small class="muted">' + esc(String(m.preview).slice(0, 90)) + '</small>' : '') + '</td>'
      + '<td><span class="pill" style="font-size:11px">' + esc(m.category) + '</span></td>'
      + '<td>' + esc(m.delivery) + (m.reply ? '<small class="muted">' + esc(m.reply) + '</small>' : '') + '</td></tr>').join('')
      : '<tr><td class="emptyrow" colspan="5">' + (box === 'Drafts' ? 'No drafts saved.' : box === 'Archived' ? 'Nothing archived yet.' : 'No emails in this mailbox yet.') + '</td></tr>';
    $$('#emailsRows [data-mkey]').forEach(r => r.onclick = () => { mailState.selKey = r.dataset.mkey; renderEmails(); renderEmailView(r.dataset.mkey); });
    if (!mailState.selKey) $('#emView').innerHTML = '<p class="muted">Select an email to see the whole conversation, the linked record and the next step.</p>';
  }
  // A saved draft: edit, save, send to a customer (after a click), or discard.
  function renderDraftEditor(m, key, d) {
    const box = $('#emView'); if (!box) return;
    const customerId = m.customer_id || (m.link && m.link.type === 'customer' ? m.link.id : null);
    box.innerHTML = `<h3 style="margin:0">Draft</h3><p class="muted" style="margin:4px 0">Saved ${esc(fmtWhen(m.at))}${m.sent_by ? ' · ' + esc(m.sent_by) : ''}. Nothing is sent until you press Send.</p>
      <label for="dfTo">To</label><input id="dfTo" type="email" value="${esc(m.to)}" placeholder="name@example.com">
      <label for="dfSub">Subject</label><input id="dfSub" value="${esc(m.subject === '(no subject)' ? '' : m.subject)}">
      <label for="dfBody">Message</label><textarea id="dfBody" rows="8">${esc(m.body)}</textarea>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button type="button" class="btn small ghost" id="dfSave">Save draft</button>${customerId ? '<button type="button" class="btn small" id="dfSend">Send</button>' : '<span class="muted">Sending from a draft works for customers. Convert the lead first.</span>'}<button type="button" class="btn small ghost" id="dfDiscard">Discard</button></div>`;
    const fields = () => ({ to: $('#dfTo').value, subject: $('#dfSub').value, body: $('#dfBody').value });
    $('#dfSave').onclick = async () => { try { await api('/api/admin/email-center/drafts/' + m.draft_id, { method: 'POST', json: fields() }); toast('Draft saved'); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); renderEmailView(key); } catch (err) { toast(err.message, true); } };
    if ($('#dfSend')) $('#dfSend').onclick = async () => {
      const f = fields(); if (!f.to || !f.body.trim()) return toast('Add the address and the message first.', true);
      if (!confirm('Send this email to ' + f.to + ' now?')) return;
      try { await api('/api/admin/customers/' + customerId + '/email', { method: 'POST', json: { to: f.to, subject: f.subject, body: f.body } }); await api('/api/admin/email-center/drafts/' + m.draft_id, { method: 'DELETE' }).catch(() => toast('Sent, but the draft could not be removed. Discard it so it is not sent again.', true)); toast('Sent'); mailState.selKey = null; mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); }
      catch (err) { toast(err.message, true); }
    };
    $('#dfDiscard').onclick = async () => { if (!confirm('Discard this draft? It cannot be recovered.')) return; try { await api('/api/admin/email-center/drafts/' + m.draft_id, { method: 'DELETE' }); toast('Draft discarded'); mailState.selKey = null; mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); } catch (err) { toast(err.message, true); } };
  }
  // Compose: a new email to a customer on file (sent only when you press Send).
  // A lead can have more than one address. Shows them on the lead, and lets staff add or remove them.
  async function loadLeadEmails(id) {
    const box = document.getElementById('lEmails'); if (!box) return;
    let d; try { d = await api('/api/admin/leads/' + id + '/emails'); } catch (e) { box.innerHTML = '<p class="err">' + esc(e.message) + '</p>'; return; }
    const addrs = [d.primary, ...d.emails.map(x => x.email)].filter(Boolean);
    box.innerHTML = '<label>Email addresses</label>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px">'
      + (d.primary ? '<span class="pill">' + esc(d.primary) + ' <small class="muted">main</small></span>' : '<span class="muted">No main email on this lead.</span>')
      + d.emails.map(x => '<span class="pill">' + esc(x.email) + ' <button type="button" class="linklike" data-rm-email="' + x.id + '">remove</button></span>').join('')
      + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap"><input id="lEmailNew" type="email" placeholder="Add another email" style="flex:1;min-width:180px"><button type="button" class="btn small ghost" id="lEmailAdd">Add address</button>'
      + (addrs.length ? '<button type="button" class="btn small" id="lEmailCompose">Email this lead</button>' : '') + '</div>';
    box.querySelectorAll('[data-rm-email]').forEach(b => b.onclick = async () => { if (!confirm('Remove this email address from the lead?')) return; try { await api('/api/admin/leads/' + id + '/emails/' + b.dataset.rmEmail, { method: 'DELETE' }); loadLeadEmails(id); } catch (e) { toast(e.message, true); } });
    box.querySelector('#lEmailAdd').onclick = async () => { const v = box.querySelector('#lEmailNew').value.trim(); if (!v) return; try { await api('/api/admin/leads/' + id + '/emails', { method: 'POST', json: { email: v } }); loadLeadEmails(id); } catch (e) { toast(e.message, true); } };
    if (box.querySelector('#lEmailCompose')) box.querySelector('#lEmailCompose').onclick = () => openLeadEmail(id, addrs);
  }
  // Email a lead to one or more of its addresses, with optional CC. Nothing is sent until Send is pressed.
  async function openLeadEmail(id, addrs) {
    let angles = []; try { angles = (await api('/api/admin/sales/outcome-reasons')).angles || []; } catch { /* no list: sent as not tagged */ }
    openDrawer({ title: 'Email this lead', sub: 'Tick every address to reach, then add CC if needed. Nothing is sent until you press Send.', body:
      '<div class="f wide"><label>To</label>' + addrs.map((a, i) => '<label style="display:block;font-weight:400"><input type="checkbox" class="leTo" value="' + esc(a) + '"' + (i === 0 ? ' checked' : '') + '> ' + esc(a) + '</label>').join('') + '</div>' +
      '<div class="f wide"><label for="leCc">CC (optional, separate with commas)</label><input id="leCc" placeholder="manager@example.com"></div>' +
      '<div class="f wide"><label for="leAngle">Angle (how this email is written; used to compare replies)</label><select id="leAngle"><option value="">Not tagged</option>' + angles.map(a => '<option' + (a === 'Manual email' ? ' selected' : '') + '>' + esc(a) + '</option>').join('') + '</select></div>' +
      '<div class="f wide"><label for="leSub">Subject</label><input id="leSub"></div>' +
      '<div class="f wide"><label for="leBody">Message</label><textarea id="leBody" rows="8"></textarea></div>',
      footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="leSend">Send</button>' });
    $('#leSend').onclick = async () => {
      const to = [...document.querySelectorAll('.leTo:checked')].map(x => x.value);
      const subject = $('#leSub').value.trim(), body = $('#leBody').value.trim(), cc = $('#leCc').value.trim();
      if (!to.length) return toast('Choose at least one address.', true);
      if (!subject || body.length < 2) return toast('Add a subject and a message.', true);
      if (!confirm('Send this email to ' + to.join(', ') + (cc ? ' with CC to ' + cc : '') + ' now?')) return;
      try { await api('/api/admin/leads/' + id + '/email', { method: 'POST', json: { to: to.join(','), cc, subject, body, angle: $('#leAngle').value || undefined } }); closeDrawer(); toast('Sent'); loadComms({ lead_id: id }, 'leadComms', 'leadCommsSum'); loadLeadHistory(id); }
      catch (e) { toast(e.message, true); }
    };
  }
  // Text a lead from its record. Nothing is sent until Send is pressed; the text is saved to the lead's history.
  function openLeadText(l) {
    if (!l.phone) return toast('No phone number on file for this lead.', true);
    openDrawer({ title: 'Text this lead', sub: 'Sends a text to ' + l.phone + '. Nothing is sent until you press Send.', body:
      '<div class="f wide"><label for="ltBody">Message</label><textarea id="ltBody" rows="6" maxlength="600"></textarea></div>' +
      '<p class="muted" style="margin:0">The text is saved to this lead\'s history.</p>',
      footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="ltSend">Send text</button>' });
    $('#ltSend').onclick = async () => {
      const body = $('#ltBody').value.trim();
      if (body.length < 2) return toast('Write the text message first.', true);
      if (!confirm('Send this text to ' + l.phone + ' now?')) return;
      try { await api('/api/admin/messages/sms', { method: 'POST', json: { lead_id: l.id, body } }); closeDrawer(); toast('Text sent'); loadComms({ lead_id: l.id }, 'leadComms', 'leadCommsSum'); loadLeadHistory(l.id); }
      catch (e) { toast(e.message, true); }
    };
  }
  async function openEmailCompose(pre) {
    let custs = []; try { custs = (await api('/api/admin/customers')).customers || []; } catch { custs = []; }
    const withEmail = custs.filter(c => c.email);
    openDrawer({ title: 'New email', sub: 'Choose a customer. Nothing is sent until you press Send.', body:
      '<div class="f wide"><label for="cpTo">To</label><select id="cpTo"><option value="">Choose a customer…</option>' + withEmail.map(c => '<option value="' + c.id + '"' + (pre.customer_id === c.id ? ' selected' : '') + '>' + esc((c.company || c.name || 'Customer') + ' · ' + c.email) + '</option>').join('') + '</select></div>' +
      '<div class="f wide"><label for="cpCc">CC (optional, separate with commas)</label><input id="cpCc" placeholder="manager@example.com, bookkeeper@example.com"></div>' +
      '<div class="f wide"><label style="font-weight:400"><input type="checkbox" id="cpAll"> Send to every address on this customer</label></div>' +
      '<div class="f wide"><label for="cpSub">Subject</label><input id="cpSub" value="' + esc(pre.subject || '') + '"></div>' +
      '<div class="f wide"><label for="cpBody">Message</label><textarea id="cpBody" rows="8">' + esc(pre.body || '') + '</textarea></div>',
      footer: '<button class="btn ghost" data-close>Cancel</button><button class="btn" id="cpSend">Send</button>' });
    $('#cpSend').onclick = async () => {
      const id = $('#cpTo').value, subject = $('#cpSub').value.trim(), body = $('#cpBody').value.trim();
      if (!id) return toast('Choose a customer.', true); if (!subject || body.length < 2) return toast('Add a subject and a message.', true);
      const c = withEmail.find(x => String(x.id) === id);
      const cc = $('#cpCc').value.trim(), all = $('#cpAll').checked;
      if (!confirm('Send this email to ' + (all ? 'every address on this customer' : c.email) + (cc ? ' with CC to ' + cc : '') + ' now?')) return;
      try { await api('/api/admin/customers/' + id + '/email', { method: 'POST', json: { to: c.email, to_all: all, cc, subject, body } }); closeDrawer(); toast('Sent'); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); }
      catch (err) { toast(err.message, true); }
    };
  }
  // Customer panel for the open email: the customer or lead, their facts, and the history with them.
  async function renderEmPanel(m, L, addr) {
    const p = $('#emPanel'); if (!p) return;
    if (!L) { p.innerHTML = '<p class="muted">This address is not a customer or lead yet.</p><p>' + esc(addr || '') + '</p>'; return; }
    let prof = null; if (L.type === 'customer') { try { prof = await api('/api/admin/customers/' + L.id + '/profile'); } catch { prof = null; } }
    if (mailState.selKey !== m.key) return;
    const cu = prof && prof.customer;
    const open = prof ? (prof.projects || []).filter(x => !['Completed', 'Closed', 'Customer accepted', 'Archived'].includes(x.status)).length : 0;
    const invs = prof ? (prof.invoices || []).filter(x => !['Paid', 'Void'].includes(x.status)).length : 0;
    p.innerHTML = '<div style="display:flex;gap:10px;align-items:center;margin-bottom:8px"><span style="width:44px;height:44px;border-radius:10px;background:#e8f1fd;display:flex;align-items:center;justify-content:center;font-weight:700;color:#1f6fd1">' + esc(String(L.name || '?').split(' ').map(w => w[0] || '').join('').slice(0, 2).toUpperCase()) + '</span><div style="min-width:0"><b style="overflow-wrap:anywhere">' + esc(L.name || L.company || 'Contact') + '</b><div><span class="badge ' + (L.type === 'customer' ? 'green' : 'blue') + '">' + (L.type === 'customer' ? 'Existing Customer' : 'New Lead') + '</span></div></div></div>'
      + '<p style="margin:4px 0">' + esc(addr || '') + '</p>'
      + (cu ? '<dl class="facts"><dt>Account owner</dt><dd>' + esc(cu.account_owner || '—') + '</dd><dt>Customer since</dt><dd>' + esc(fmtDate(cu.created_at)) + '</dd><dt>Active projects</dt><dd>' + open + '</dd><dt>Open invoices</dt><dd>' + invs + '</dd></dl>' : (L.status ? '<p class="muted">Lead status: ' + esc(L.status) + '</p>' : ''))
      + '<div class="formsection">History</div><div id="emPanelHist"></div>';
    loadComms(L.type === 'customer' ? { customer_id: L.id } : { lead_id: L.id }, 'emPanelHist');
  }

  async function renderEmailView(key) {
    const box = $('#emView'); if (!box) return;
    box.innerHTML = '<p class="muted">Loading the conversation…</p>';
    let d; try { d = await api('/api/admin/email-center/' + encodeURIComponent(key)); } catch (err) { box.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; return; }
    if (mailState.selKey !== key) return;
    const m = d.message, L = m.link;
    if (m.draft_id) { renderDraftEditor(m, key, d); return; }
    const addr = m.direction === 'in' ? m.from_addr : m.to;
    const who = m.direction === 'in' ? (m.from || addr) : (m.to || '');
    const delivery = m.status === 'failed' ? 'Failed' : m.status === 'scheduled' ? 'Scheduled' : m.direction === 'in' ? 'Received' : (m.status === 'sent' ? 'Sent' : esc(m.status));
    const linked = L ? (L.type === 'customer'
      ? custBtn({ customer_id: L.id, company: L.company, customer_name: L.name, email: addr }, L.company || L.name)
      : '<button type="button" class="linklike" data-em-lead="' + L.id + '">' + esc(L.company || L.name || 'Lead') + ' (lead)</button>') : '<span class="muted">No customer or lead matches this address yet</span>';
    const proposal = L && L.proposal_id ? ' · <button type="button" class="linklike" data-em-est="' + L.proposal_id + '">' + esc(L.proposal_name || 'Proposal') + '</button>' : '';
    const first = String((L && L.name) || who || '').split(' ')[0] || 'there';
    const draft = m.direction === 'in' ? 'Hi ' + first + ', thanks for your message about ' + (m.subject || 'your request') + '. We have your details and are checking the next steps. We will reply with the details today.\n\nBright Cleaning Sev Inc.' : '';
    box.innerHTML = `
      <h3 style="margin:0;overflow-wrap:anywhere">${esc(m.subject)}</h3>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0"><button type="button" class="btn small ghost" id="emReplyAll">Reply all</button><button type="button" class="btn small ghost" id="emMarkRead">${m.read ? 'Mark unread' : 'Mark read'}</button><button type="button" class="btn small ghost" id="emStar">${m.starred ? '★ Starred' : '☆ Star'}</button></div>
      <p style="margin:4px 0"><span class="pill" style="font-size:11px">${esc(m.category)}</span> <span class="badge ${m.status === 'failed' ? 'red' : ''}">${esc(delivery)}</span>${m.reply ? '<span class="badge' + (m.reply === 'Needs reply' ? ' amber' : '') + '">' + esc(m.reply) + '</span>' : ''}</p>
      <p class="muted" style="margin:4px 0">${m.direction === 'in' ? 'From' : 'To'} ${esc(who)} · ${esc(fmtWhen(m.at))}${m.sent_by ? ' · ' + esc(m.sent_by) : ''}</p>
      <p style="margin:6px 0">Linked: ${linked}${proposal}</p>
      <p><button type="button" class="btn small ghost" id="emArch">${m.archived ? 'Unarchive' : 'Archive'}</button> <small class="muted">Archiving keeps the email; it moves to Archived.</small></p>
      ${m.error ? '<p class="err" style="display:block">' + esc(m.error) + '</p>' : ''}
      <div class="pre" style="white-space:pre-wrap;background:#f6f9fc;border-radius:8px;padding:10px;max-height:240px;overflow:auto">${esc(m.body || '(no text saved for this email)')}</div>
      <div class="formsection">AI Summary</div><div class="card" style="background:#f7f9fc;margin:6px 0"><ul style="margin:0 0 6px">${d.requests.map(x => '<li>Requested: ' + esc(x) + '</li>').join('')}${d.questions.map(x => '<li>Question: ' + esc(x) + '</li>').join('')}</ul><p class="muted" style="margin:0 0 6px;font-size:12px">Built from the message text. Ask AI below for a fuller summary.</p><button type="button" class="btn small ghost" id="emCopySum">Copy summary</button> <button type="button" class="btn small ghost" id="emAsk">Ask AI for a summary</button></div><div id="emAiOut"></div><div class="formsection">Quick actions</div><div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn small ghost" id="emFwdBtn">Forward</button><button type="button" class="btn small ghost" id="emNoteBtn">Add note</button>${L && L.type === 'lead' ? '<button type="button" class="btn small ghost" id="emSchedBtn">Schedule follow-up</button>' : ''}</div>
      <p>${d.requests.length ? 'Requested: ' + esc(d.requests.join(', ')) : 'No specific request found in the message text.'}</p>
      ${d.questions.length ? '<p><b>Questions in this email</b></p><ul>' + d.questions.map(q => '<li>' + esc(q) + '</li>').join('') + '</ul>' : ''}
      <div class="formsection">Conversation history</div>
      <div id="emComms"><p class="muted">Loading…</p></div>
      ${m.direction === 'in' ? `<div class="formsection">Reply</div>
        <p class="muted" style="margin:0 0 6px">Draft for you to edit. Nothing is sent until you press Send.</p>
        <textarea id="emDraft" rows="6" aria-label="Reply draft">${esc(draft)}</textarea>
        ${L && L.type === 'customer' ? '<button type="button" class="btn" id="emSend" style="margin-top:6px">Send reply</button> <button type="button" class="btn ghost" id="emSaveDraft" style="margin-top:6px">Save as draft</button>' : '<p class="muted">Replies to leads are sent from the lead record. Convert the lead to a customer to reply here.</p>'}` : ''}
      <div class="formsection">Next step</div>
      ${L && L.type === 'lead' ? '<label for="emFu">Follow-up date</label><div style="display:flex;gap:8px;flex-wrap:wrap"><input type="date" id="emFu" value="' + localISO(new Date(Date.now() + 864e5)) + '"><button type="button" class="btn small ghost" id="emFuSave">Create follow-up</button></div>' : '<p class="muted">Follow-ups are scheduled on the customer or lead record.</p>'}`;
    if (L && L.type === 'customer') { const cb = box.querySelector('[data-open-cust]'); if (cb) cb.dataset.custMatch = JSON.stringify({ email: addr }); }
    box.querySelectorAll('[data-em-lead]').forEach(b => b.onclick = () => openLead(Number(b.dataset.emLead)));
    box.querySelectorAll('[data-em-est]').forEach(b => b.onclick = () => openEstimate(Number(b.dataset.emEst)));
    loadComms(L && L.type === 'customer' ? { customer_id: L.id } : L && L.type === 'lead' ? { lead_id: L.id } : { email: addr }, 'emComms');
    renderEmPanel(m, L, addr);
    if ($('#emSend')) $('#emSend').onclick = async () => {
      const body = $('#emDraft').value.trim(); if (body.length < 5) return toast('Write the reply first.', true);
      if (!confirm('Send this reply to ' + addr + ' now?')) return;
      try { await api('/api/admin/customers/' + L.id + '/email', { method: 'POST', json: { to: addr, subject: 'Re: ' + (m.subject || ''), body } }); toast('Reply sent'); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); renderEmailView(key); }
      catch (err) { toast(err.message, true); }
    };
    const flagAndRedraw = async body => { try { await api('/api/admin/email-center/' + encodeURIComponent(key) + '/flags', { method: 'POST', json: body }); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); renderEmailView(key); } catch (err) { toast(err.message, true); } };
    if ($('#emMarkRead')) $('#emMarkRead').onclick = () => flagAndRedraw({ read: !m.read });
    if ($('#emStar')) $('#emStar').onclick = () => flagAndRedraw({ starred: !m.starred });
    if ($('#emReplyAll')) $('#emReplyAll').onclick = () => { const f = $('#emDraft'); if (f) { f.scrollIntoView({ block: 'center' }); f.focus(); } else toast('Replies to leads are sent from the lead record.', true); };
    if ($('#emCopySum')) $('#emCopySum').onclick = () => { const t = $('#emView').innerText.split('AI Summary')[1] || ''; if (navigator.clipboard) navigator.clipboard.writeText(t.trim().slice(0, 2000)).then(() => toast('Summary copied'), () => toast('Select the text and copy it', true)); };
    if ($('#emFwdBtn')) $('#emFwdBtn').onclick = () => openEmailCompose({ subject: 'Fwd: ' + (m.subject || ''), body: '\n\n---- Forwarded ----\n' + (m.body || ''), customer_id: L && L.type === 'customer' ? L.id : undefined });
    if ($('#emNoteBtn')) $('#emNoteBtn').onclick = async () => {
      const note = await askText('Add an internal note (the customer cannot see it)'); if (!note || !note.trim()) return;
      try { if (L && L.type === 'customer') await api('/api/admin/conversations/cust:' + L.id + '/note', { method: 'POST', json: { body: note.trim() } }); else if (L && L.type === 'lead') await api('/api/admin/conversations/lead:' + L.id + '/note', { method: 'POST', json: { body: note.trim() } }); else return toast('Link this email to a customer or lead first.', true); toast('Note saved'); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#emSchedBtn')) $('#emSchedBtn').onclick = () => { const f = $('#emFu'); if (f) f.scrollIntoView({ block: 'center' }); };
    if ($('#emArch')) $('#emArch').onclick = async () => {
      try { await api('/api/admin/email-center/' + encodeURIComponent(key) + '/archive', { method: 'POST', json: { archived: !m.archived } }); toast(m.archived ? 'Moved back to the inbox' : 'Archived'); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmails(); renderEmailView(key); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#emSaveDraft')) $('#emSaveDraft').onclick = async () => {
      try { await api('/api/admin/email-center/drafts', { method: 'POST', json: { to: addr, subject: 'Re: ' + (m.subject || ''), body: $('#emDraft').value } }); toast('Saved to Drafts'); mailState.center = await api('/api/admin/email-center').catch(() => null); renderEmailBoxes(); }
      catch (err) { toast(err.message, true); }
    };
    if ($('#emAsk')) $('#emAsk').onclick = async () => {
      const out = $('#emAiOut'); out.innerHTML = '<p class="muted">Reading the email…</p>';
      try {
        const r = await api('/api/admin/email-center/' + encodeURIComponent(key) + '/assist', { method: 'POST', json: {} });
        out.innerHTML = '<div class="card" style="background:#f7f9fc;margin:8px 0"><p class="muted" style="margin:0 0 6px;font-size:12px">' + (r.source === 'ai' ? 'AI' : 'Rules') + ' · ' + esc(r.note) + '</p>'
          + '<p><b>Summary.</b> ' + esc(r.summary) + '</p>'
          + (r.requests.length ? '<p><b>Requests:</b> ' + esc(r.requests.join(', ')) + '</p>' : '')
          + '<p><b>Next step.</b> ' + esc(r.next_action) + '</p>'
          + (r.needs_human ? '<p class="err" style="display:block"><b>Needs a person:</b> ' + esc(r.human_reason || 'Read this email before replying.') + '</p>' : '')
          + (r.suggested_reply ? '<p><button type="button" class="btn small ghost" id="emAiUse">Use suggested reply (not sent)</button></p>' : '') + '</div>';
        if ($('#emAiUse')) $('#emAiUse').onclick = () => { if ($('#emDraft')) { $('#emDraft').value = r.suggested_reply; toast('Placed in the reply box. Edit it, then press Send.'); } };
      } catch (err) { out.innerHTML = '<p class="err">' + esc(err.message) + '</p>'; }
    };
    if ($('#emFuSave')) $('#emFuSave').onclick = async () => {
      const dt = $('#emFu').value; if (!dt) return toast('Pick a date.', true);
      try { await api('/api/admin/leads/' + L.id + '/follow-up', { method: 'POST', json: { date: dt, note: 'Reply to: ' + (m.subject || 'email') } }); toast('Follow-up created for ' + fmtDate(dt)); }
      catch (err) { toast(err.message, true); }
    };
  }

  // ---------- Takeoffs ----------
  const toState = { takeoffs: [], methods: ['Measured', 'From schedule', 'Entered', 'Inferred'] };
  $('#takeoffsAdd').addEventListener('click', () => openTakeoff(null, null));
  const CATN = { construction: 'Construction cleaning', multifamily: 'Multifamily', janitorial: 'Commercial janitorial', specialty: 'Specialty' };
  async function loadTakeoffs() {
    const r = await api('/api/admin/takeoffs'); Object.assign(toState, r);
    const T = r.takeoffs, val = T.reduce((s, t) => s + ((t.priced && JSON.parse(t.priced).total) || 0), 0);
    $('#takeoffKpis').innerHTML = [kt('takeoffs', 'blue', 'Takeoffs', T.length, ''), kt('clock', 'amber', 'Drafts', T.filter(t => t.status === 'Draft').length, ''), kt('check', 'green', 'Estimated', T.filter(t => t.status === 'Estimated').length, ''),
      kt('scopes', 'navy', 'Square feet taken off', Math.round(T.reduce((s, t) => s + (Number(t.building_sf) || 0), 0)).toLocaleString(), ''), kt('money', 'teal', 'Value priced', money(val), 'converted to estimates'), kt('issues', 'red', 'Need recheck', T.filter(t => t.stale_note).length, 'drawings revised')].join('');
    $('#takeoffsRows').innerHTML = T.length ? T.map(t => `<tr class="click" data-to="${t.id}"><td><b>${esc(t.name)}</b><small>${esc(t.customer_company || t.customer_name || '')}${t.version > 1 ? ' · v' + t.version : ''}</small>${t.stale_note ? `<small style="color:#c0362d">${esc(t.stale_note)}</small>` : ''}</td><td>${esc(t.document_title || '—')}<small>${esc(t.document_revision || '')}</small></td><td>${esc(CATN[t.category] || t.category)}</td><td class="num">${t.building_sf ? Number(t.building_sf).toLocaleString() : '—'}</td><td class="num">${t.lines.length}</td>
      <td class="num">${t.priced ? money(JSON.parse(t.priced).total) : '—'}</td><td>${badge(t.status)}${t.estimate_id ? ` <button class="linklike" data-est="${t.estimate_id}">#${t.estimate_id}</button>` : ''}</td><td><button class="btn small ghost" data-price="${t.id}">Price</button></td></tr>`).join('') : '<tr><td class="emptyrow" colspan="8">No takeoffs yet. Start one from a drawing set or click New takeoff.</td></tr>';
    $$('#takeoffsRows [data-to]').forEach(r => r.onclick = e => { if (e.target.closest('[data-est],[data-price]')) return; openTakeoff(toState.takeoffs.find(t => t.id === Number(r.dataset.to)), null); });
    $$('#takeoffsRows [data-price]').forEach(b => b.onclick = () => openPricing(Number(b.dataset.price)));
    bindOpeners($('#takeoffsRows'));
  }
  async function openPricing(id) {
    let d; try { d = await api(`/api/admin/takeoffs/${id}/price`); } catch (e) { return toast(e.message, true); }
    const t = d.takeoff, a = t.adjustments || {};
    const draw = p => `<div class="tablewrap"><table class="t" style="min-width:0;width:100%;table-layout:fixed"><colgroup><col><col style="width:70px"><col style="width:112px"></colgroup><thead><tr><th>Line</th><th>Sheet</th><th class="num">Amount</th></tr></thead><tbody>${p.lines.map(l => `<tr><td>${esc(l.description)}<small>${money(l.unit_price)}/${esc(l.unit)} · ${esc(l.method || '')}${l.hours ? ' · ' + l.hours + ' h' : ''}</small></td><td>${esc(l.sheet || '—')}</td><td class="num">${money(l.amount)}</td></tr>`).join('')}
        <tr><td colspan="2"><b>Price book subtotal</b></td><td class="num"><b>${money(p.base)}</b></td></tr>${p.factors.map(f => `<tr><td colspan="2">${esc(f.label)} (${f.pct > 0 ? '+' : ''}${f.pct}%)</td><td class="num">${money(p.base * f.pct / 100)}</td></tr>`).join('')}
        ${p.mobilization ? `<tr><td colspan="2">Mobilization</td><td class="num">${money(p.mobilization)}</td></tr>` : ''}${p.travel ? `<tr><td colspan="2">Travel</td><td class="num">${money(p.travel)}</td></tr>` : ''}${p.minimum_applied ? `<tr><td colspan="2">Minimum job charge applied</td><td class="num">${money(p.minimum - p.subtotal)}</td></tr>` : ''}
        <tr><td colspan="2"><b>Total</b></td><td class="num"><b style="font-size:18px">${money(p.total)}</b></td></tr></tbody></table></div>
      <dl class="stat"><dt>Labor hours</dt><dd>${p.hours || '—'}</dd><dt>Labor cost</dt><dd>${p.labor_cost != null ? money(p.labor_cost) : '—'}</dd><dt>Estimated margin</dt><dd style="color:${p.margin_pct != null && p.margin_pct < p.margin_target ? '#c0362d' : 'inherit'}">${p.margin_pct != null ? p.margin_pct + '%' : '—'} <small class="muted">target ${p.margin_target}%</small></dd><dt>Price per SF</dt><dd>${p.per_sf != null ? '$' + p.per_sf : '—'}</dd></dl>
      ${p.warnings.length ? `<div class="err" style="display:block">${p.warnings.map(w => '⚠ ' + esc(w)).join('<br>')}</div>` : '<p class="muted">No warnings.</p>'}`;
    openDrawer({ title: `Price: ${t.name}`, sub: `${esc(CATN[t.category] || t.category)}${t.building_sf ? ' · ' + Number(t.building_sf).toLocaleString() + ' SF' : ''} · v${t.version || 1}${t.estimate_id ? ' · estimate #' + t.estimate_id : ''}`,
      body: `<form class="ig" id="prForm"><div class="wide"><label>Difficulty factors</label>${d.factors.map(f => `<label class="chkrow"><input type="checkbox" name="f_${f.key}" ${(a.factors || []).includes(f.key) ? 'checked' : ''}><span>${esc(f.label)}</span><small class="muted">+${f.pct}%</small></label>`).join('')}</div>
        <div><label>Custom adjustment</label><input name="c_label" value="${esc(((a.custom || [])[0] || {}).label || '')}" placeholder="e.g. Repeat customer"></div><div><label>Custom %</label><input name="c_pct" inputmode="decimal" value="${esc(((a.custom || [])[0] || {}).pct || '')}" placeholder="-5"></div>
        <div><label>Mobilization ($)</label><input name="mobilization" inputmode="decimal" value="${esc(a.mobilization || '')}"></div><div><label>Travel ($)</label><input name="travel" inputmode="decimal" value="${esc(a.travel || '')}"></div>
        <div><label>Minimum job charge ($)</label><input name="minimum" inputmode="decimal" value="${esc(a.minimum || '')}"></div><div><label>Loaded labor rate ($/h)</label><input name="labor_rate" inputmode="decimal" value="${esc(a.labor_rate || '')}"></div>
        <div><label>Margin target (%)</label><input name="margin_target" inputmode="decimal" value="${esc(a.margin_target || 30)}"></div></form>
        <div id="prOut" style="margin-top:12px">${d.price ? draw(d.price) : ''}</div>`,
      footer: `<button class="btn ghost" data-close>Close</button>${t.stale_note ? '<button class="btn ghost" id="prVer">New version from current drawings</button>' : ''}<button class="btn ghost" id="prCalc">Recalculate</button><button class="btn" id="prEst">${t.estimate_id ? 'Update draft estimate' : 'Create estimate'}</button>` });
    const save = async () => { const f = formObj($('#prForm')); const body = { factors: d.factors.filter(x => f['f_' + x.key]).map(x => x.key), custom: f.c_label && f.c_pct ? [{ label: f.c_label, pct: f.c_pct }] : [], mobilization: f.mobilization, travel: f.travel, minimum: f.minimum, labor_rate: f.labor_rate, margin_target: f.margin_target };
      const r = await api(`/api/admin/takeoffs/${id}/adjustments`, { method: 'PUT', json: body }); if (r.error) throw new Error(r.error); $('#prOut').innerHTML = draw(r.price); return r.price; };
    $('#prCalc').onclick = async () => { try { await save(); } catch (e) { toast(e.message, true); } };
    $$('#prForm input[type=checkbox]').forEach(c => c.onchange = () => save().catch(e => toast(e.message, true)));
    $('#prEst').onclick = async () => { try { await save(); let cn = ''; if (!t.customer_id) { cn = await askText('This takeoff is not linked to a customer. Customer or company name for the estimate:'); if (!cn) return; } let r; try { r = await api(`/api/admin/takeoffs/${id}/estimate`, { method: 'POST', json: { customer_name: cn } }); } catch (e) { if (/revised|recheck/i.test(e.message) && confirm(e.message + '\n\nConfirm the quantities are still right and continue?')) r = await api(`/api/admin/takeoffs/${id}/estimate`, { method: 'POST', json: { customer_name: cn, acknowledge_stale: true } }); else throw e; }
      toast(r.updated ? `Draft estimate #${r.estimate_id} re-priced: ${money(r.total)}` : `Estimate #${r.estimate_id} created: ${money(r.total)}`); closeDrawer(); go('proposals'); openEstimate(r.estimate_id); } catch (e) { toast(e.message, true); } };
    const v = $('#prVer'); if (v) v.onclick = async () => { try { const r = await api(`/api/admin/takeoffs/${id}/version`, { method: 'POST' }); toast(`Version ${r.version} created on the current drawings. Recheck the quantities.`); closeDrawer(); loadTakeoffs(); openTakeoff((await api('/api/admin/takeoffs')).takeoffs.find(x => x.id === r.id), null); } catch (e) { toast(e.message, true); } };
    $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
  }
  async function openTakeoff(t, doc) {
    if (!scopeState.items.length) { try { Object.assign(scopeState, await api('/api/admin/scopes')); } catch { /* */ } }
    if (!state.customers || !state.customers.length) { try { state.customers = (await api('/api/admin/customers')).customers || []; } catch { state.customers = []; } }
    let lines = t ? t.lines.map(l => ({ ...l })) : [];
    const cur = t || { name: doc ? doc.title : '', category: 'construction', document_id: doc ? doc.id : null, customer_id: doc ? doc.customer_id : null, building_sf: '', questions: '' };
    const priced = cat => scopeState.items.filter(i => i.active && i.category === cat && !i.missing.length);
    openDrawer({ title: t ? t.name : 'New takeoff', sub: doc ? `From ${esc(doc.title)}${doc.revision ? ' · Rev ' + esc(doc.revision) : ''}` : (t && t.document_title ? 'From ' + esc(t.document_title) : 'Quantities with their source'),
      body: `<form id="toForm" class="grid" novalidate>
        <div class="f wide"><label for="to1">Name</label><input id="to1" name="name" value="${esc(cur.name || '')}"></div>
        <div class="f"><label for="to2">Category</label><select id="to2" name="category">${Object.entries(CATN).map(([k, v]) => `<option value="${k}"${k === cur.category ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
        <div class="f"><label for="to3">Customer</label><select id="to3" name="customer_id"><option value="">None</option>${state.customers.map(c => `<option value="${c.id}"${String(c.id) === String(cur.customer_id ?? '') ? ' selected' : ''}>${esc(c.company || c.name || c.email)}</option>`).join('')}</select></div>
        <div class="f"><label for="to4">Building square footage</label><input id="to4" name="building_sf" inputmode="decimal" value="${esc(cur.building_sf ?? '')}"><span class="hint">From the area schedule or code-plan sheet.</span></div>
        <div class="f"><label>&nbsp;</label><button type="button" class="btn ghost" id="toPhases">Add Clean #1–#3 at this SF</button></div>
        <div class="f wide"><label for="to5">Questions for the GC / missing information</label><textarea id="to5" name="questions" placeholder="e.g. Exterior glass quantity not on A-sheets; confirm whether basement is in scope">${esc(cur.questions || '')}</textarea></div>
      </form>
      <div class="formsection">Quantities</div><table class="tolines" id="toLines"></table><button type="button" class="btn ghost" id="toAddLine">Add quantity</button>
      <p class="hint">Every measured or scheduled quantity needs its source sheet (for example A1.1), so anyone can check it against the drawing.</p>
      <div class="totals" id="toTotal"></div><p class="msg" id="toMsg" role="status"></p>`,
      footer: `<button class="btn" id="toSave">Save takeoff</button><button class="btn ghost" id="toEst">Create estimate from takeoff</button>` });
    const f = $('#toForm');
    const draw = () => {
      const opts = priced(f.elements.category.value);
      $('#toLines').innerHTML = lines.length ? `<tr><th>Scope item</th><th>Qty</th><th>Sheet</th><th>Method</th><th></th></tr>` + lines.map((l, i) => `<tr><td><select data-k="scope_id" data-i="${i}"><option value="">Choose…</option>${opts.map(o => `<option value="${o.id}"${o.id === l.scope_id ? ' selected' : ''}>${esc(o.name)} (${money(o.unit_price)}/${esc(o.unit)})</option>`).join('')}</select></td><td><input data-k="quantity" data-i="${i}" inputmode="decimal" value="${esc(l.quantity ?? '')}"></td><td><input data-k="sheet" data-i="${i}" value="${esc(l.sheet || '')}" placeholder="A1.1"></td><td><select data-k="method" data-i="${i}">${toState.methods.map(m => `<option${m === l.method ? ' selected' : ''}>${m}</option>`).join('')}</select></td><td><button type="button" class="btn ghost" data-rm="${i}" aria-label="Remove">✕</button></td></tr>`).join('') : '<tr><td class="muted">No quantities yet.</td></tr>';
      $$('#toLines [data-k]').forEach(el => el.oninput = el.onchange = () => { const l = lines[Number(el.dataset.i)]; l[el.dataset.k] = el.dataset.k === 'scope_id' ? Number(el.value) : el.value; total(); });
      $$('#toLines [data-rm]').forEach(b => b.onclick = () => { lines.splice(Number(b.dataset.rm), 1); draw(); });
      total();
    };
    const total = () => { const sum = lines.reduce((t, l) => { const it = scopeState.items.find(i => i.id === l.scope_id); return t + (it ? Number(String(l.quantity).replace(/,/g, '')) * it.unit_price : 0) || t; }, 0); $('#toTotal').innerHTML = `<div class="row grand"><span>Priced from your price book (before tax, allowances and alternates)</span><b>${money(sum)}</b></div>`; };
    f.elements.category.onchange = () => { if (lines.length && !confirm('Changing the category clears the quantities. Continue?')) { f.elements.category.value = cur.category; return; } lines = []; cur.category = f.elements.category.value; draw(); };
    $('#toAddLine').onclick = () => { lines.push({ scope_id: null, quantity: '', sheet: '', method: 'From schedule' }); draw(); };
    $('#toPhases').onclick = () => {
      const sf = Number(String(f.elements.building_sf.value).replace(/,/g, ''));
      if (f.elements.category.value !== 'construction') return toast('Construction phases apply to the Construction category.', true);
      if (!(sf > 0)) return toast('Enter the building square footage first.', true);
      const ph = ['Clean #1', 'Clean #2', 'Clean #3'].map(p => priced('construction').find(i => i.name.startsWith(p)));
      if (ph.some(x => !x)) return toast('Import the price book first (Cleaning scopes → Import price book).', true);
      lines = lines.filter(l => !ph.some(p => p.id === l.scope_id)); ph.forEach(p => lines.push({ scope_id: p.id, quantity: sf, sheet: '', method: 'From schedule' })); draw();
    };
    const body = () => ({ ...formObj(f), document_id: cur.document_id, lines: lines.map(l => ({ ...l, quantity: String(l.quantity) })) });
    const fail = e => { $('#toMsg').className = 'msg err'; $('#toMsg').textContent = e.message; };
    // Save and estimate share one request in flight, so a double click cannot create the takeoff twice.
    let saving = null;
    const save = () => saving || (saving = doSaveTakeoff().finally(() => { saving = null; }));
    const doSaveTakeoff = async () => { const r = t ? await api('/api/admin/takeoffs/' + t.id, { method: 'PATCH', json: body() }) : await api('/api/admin/takeoffs', { method: 'POST', json: body() }); t = r.takeoff; return t; };
    $('#toSave').onclick = async () => { try { await save(); toast('Takeoff saved'); closeDrawer(); go('takeoffs'); loadTakeoffs(); } catch (e) { fail(e); } };
    $('#toEst').onclick = async () => {
      try {
        if (!lines.length) throw new Error('Add at least one quantity first.');
        const saved = await save();
        let cn = ''; if (!saved.customer_id) { cn = await askText('This takeoff is not linked to a customer. Customer or company name for the estimate:') || ''; if (!cn) throw new Error('Choose the customer on the takeoff (or enter a customer name) to create the estimate.'); }
        let r; try { r = await api(`/api/admin/takeoffs/${saved.id}/estimate`, { method: 'POST', json: { customer_name: cn } }); }
        catch (e) { if (/revised|recheck/i.test(e.message) && confirm(e.message + '\n\nConfirm the quantities are still right and continue?')) r = await api(`/api/admin/takeoffs/${saved.id}/estimate`, { method: 'POST', json: { customer_name: cn, acknowledge_stale: true } }); else throw e; }
        toast(r.updated ? `Draft estimate #${r.estimate_id} re-priced` : `Estimate #${r.estimate_id} created from the takeoff`); closeDrawer(); go('proposals'); openEstimate(r.estimate_id);
      } catch (e) { fail(e); }
    };
    draw();
  }

  // ---------- Reports ----------
  $('#repMonths').addEventListener('change', () => loadReports());
  $('#repCsv').addEventListener('click', () => downloadFile({ name: `bright-clean-report.csv`, url: '/api/admin/reports/export.csv?months=' + $('#repMonths').value }));
  // Accounting and payroll exports use the same period as the report selector.
  const acctRange = () => { const m = Number($('#repMonths').value) || 12, f = new Date(); f.setMonth(f.getMonth() - m); return `from=${f.toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`; };
  $('#acctInv').addEventListener('click', () => downloadFile({ name: 'invoices-quickbooks.csv', url: '/api/admin/exports/accounting/invoices?' + acctRange() }));
  $('#acctPay').addEventListener('click', () => downloadFile({ name: 'payments-quickbooks.csv', url: '/api/admin/exports/accounting/payments?' + acctRange() }));
  $('#acctHrs').addEventListener('click', () => downloadFile({ name: 'payroll-hours.csv', url: '/api/admin/exports/payroll/time?' + acctRange() }));
  $('#acctTot').addEventListener('click', () => downloadFile({ name: 'payroll-totals-adp.csv', url: '/api/admin/exports/payroll/summary?' + acctRange() }));
  const RQ = ['Which customers owe us money?', 'How much work is in the sales pipeline?', 'What are our top services?', 'Which proposals should we follow up on?', 'Show revenue and collections by month.'];
  $('#repAiChips').innerHTML = RQ.map(q => `<button type="button">${esc(q)}</button>`).join('');
  $$('#repAiChips button').forEach(b => b.onclick = () => { $('#repAiQ').value = b.textContent; $('#repAiGo').click(); });
  $('#repAiGo').addEventListener('click', async () => {
    const q = $('#repAiQ').value.trim(); if (!q) return toast('Type a question first.', true);
    const b = $('#repAiGo'); b.disabled = true; b.textContent = 'Reading your records…'; $('#repAiOut').textContent = '';
    try { const r = await api('/api/admin/ai/reports/ask', { method: 'POST', json: { question: q, months: $('#repMonths').value } }); $('#repAiOut').textContent = r.answer; }
    catch (e) { $('#repAiOut').textContent = e.message; }
    b.disabled = false; b.textContent = 'Ask';
  });
  // Insights: suggestions from proposal results and lead sources. Owners and managers only; nothing changes automatically.
  async function loadInsights() {
    let host = $('#repInsights');
    if (!host) { const anchor = $('#repKpis'); if (!anchor) return; anchor.insertAdjacentHTML('beforebegin', '<div class="card" id="repInsights" style="margin-bottom:14px"></div>'); host = $('#repInsights'); }
    try {
      const x = await api('/api/admin/insights?months=' + ($('#repMonths').value || 12));
      const sug = x.suggestions.map(s => `<li class="${s.kind === 'review' ? 'warn' : ''}">${esc(s.text)}</li>`).join('');
      host.innerHTML = `<h2 style="font-size:16px">What the results suggest</h2>
        <p class="muted">${x.decided} decided proposal(s) in this period${x.overall_win_rate != null ? `, ${x.overall_win_rate}% won` : ''}${x.avg_days_to_decision != null ? `, ${x.avg_days_to_decision} day(s) on average to decide` : ''}. ${esc(x.note)}</p>
        <ul class="mini">${sug || '<li class="muted">No suggestions yet.</li>'}</ul>
        ${Array.isArray(x.revenue_by_source) ? `<h2 style="font-size:16px">Paid revenue by lead source</h2>
        <p class="muted">Fully paid invoices on jobs, grouped by where the lead came from. Leads created in this period. Each invoice counts once.</p>
        <table><thead><tr><th>Lead source</th><th class="num">Paid invoices</th><th class="num">Paid revenue</th></tr></thead><tbody>${x.revenue_by_source.map(g => `<tr><td>${esc(g.name)}</td><td class="num">${g.invoices}</td><td class="num">${money(g.paid_revenue)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No paid invoices yet.</td></tr>'}</tbody></table>` : ''}`;
      await loadCapacity(host);
    } catch (err) { host.remove(); }
  }
  // Crew capacity for the next 4 weeks of business days (read-only; capacity-report.js). Shown only to owners and managers.
  async function loadCapacity(host) {
    try {
      const start = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
      const end = new Date(start + 'T12:00:00Z'); end.setUTCDate(end.getUTCDate() + 27);
      const c = await api('/api/admin/capacity?from=' + start + '&to=' + end.toISOString().slice(0, 10));
      const rows = c.days.map(d => `<tr${d.overbooked ? ' class="warn"' : ''}><td>${esc(new Date(d.date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }))}</td><td class="num">${d.headcount}</td><td class="num">${d.available_hours}</td><td class="num">${d.booked_hours}</td><td class="num">${d.utilization_pct == null ? '—' : d.utilization_pct + '%'}</td><td>${d.overbooked ? 'Overbooked' : ''}${d.visits_unassigned ? (d.overbooked ? ' · ' : '') + d.visits_unassigned + ' visit(s) with nobody assigned' : ''}</td></tr>`).join('');
      host.insertAdjacentHTML('beforeend', `<h2 style="font-size:16px">Crew capacity, next 4 weeks</h2>
        <p class="muted">${esc(c.note)} ${esc(c.definitions.available)} ${esc(c.definitions.booked)}</p>
        <table><thead><tr><th>Day</th><th class="num">Crew</th><th class="num">Available h</th><th class="num">Booked h</th><th class="num">Use</th><th>Flags</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="muted">No business days in range.</td></tr>'}</tbody></table>`);
    } catch { /* capacity is optional on this panel */ }
  }
  // Owner-only crew facts (counts and rates; see crew-metrics.js). The server refuses everyone else.
  async function loadCrewFacts() {
    const body = $('#cfRows'), note = $('#cfNote'), defs = $('#cfDefs');
    if (!$('#cfDays').dataset.bound) { $('#cfDays').dataset.bound = '1'; $('#cfDays').addEventListener('change', () => loadCrewFacts().catch(() => {})); }
    if (!state.me || state.me.role !== 'owner') { note.textContent = 'Crew facts are available to the owner only.'; body.innerHTML = ''; defs.textContent = ''; return; }
    const r = await api('/api/admin/crew-metrics?days=' + $('#cfDays').value);
    const pctTxt = v => (v == null ? '—' : v + '%');
    note.textContent = r.note;
    body.innerHTML = r.crew.map(c => `<tr><td>${esc(c.name)}<span class="muted"> · ${esc(c.role || '')}</span></td><td class="num">${c.visits_assigned}</td><td class="num">${c.visits_done}</td><td class="num">${pctTxt(c.completion_rate)}</td><td class="num">${c.clock_ins_measured}</td><td class="num">${c.on_time_clock_ins}</td><td class="num">${pctTxt(c.on_time_rate)}</td><td class="num">${c.quality_complaints_on_visits}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No active crew members.</td></tr>';
    defs.innerHTML = `<b>Definitions</b> (business time ${esc(r.definitions.business_timezone)}, ${esc(r.window.from)} to ${esc(r.window.to)})<ul>${Object.entries(r.definitions).filter(([k]) => k !== 'business_timezone').map(([, v]) => `<li>${esc(v)}</li>`).join('')}</ul>`;
  }
  async function loadReports() {
    loadInsights();
    const r = await api('/api/admin/reports?months=' + $('#repMonths').value);
    const sum = a => a.reduce((t, x) => t + Number(x.v || 0), 0);
    const ex = r.executive, cnt = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    kpiTiles('#repKpis', [{ label: 'Approved proposal value', value: money(ex.approved_proposals.value), sub: cnt(ex.approved_proposals.count, 'proposal') + ' · not revenue' }, { label: 'Signed contract value', value: money(ex.signed_contracts.value), sub: cnt(ex.signed_contracts.count, 'contract') + (ex.unsigned_contracts.count ? ` · ${ex.unsigned_contracts.count} unsigned` : '') }, { label: 'Invoiced', value: money(ex.invoiced.value), sub: cnt(ex.invoiced.count, 'invoice') }, { label: 'Cash collected', value: money(ex.collected.value), sub: cnt(ex.collected.count, 'payment') }]);
    kpiTiles('#repKpis3', [{ label: 'Win rate', value: r.win.rate == null ? '—' : r.win.rate + '%', sub: r.win.sample ? `${r.win.won} won of ${r.win.sample} decided${r.win.small_sample ? ' · small sample' : ''}` : 'no decided proposals yet', alert: r.win.small_sample && r.win.sample > 0 }, { label: 'Active / completed projects', value: `${ex.active_projects} / ${ex.completed_projects}` }, { label: 'Estimated gross profit', value: ex.est_gross_profit.value == null ? '—' : money(ex.est_gross_profit.value), sub: ex.est_gross_profit.of ? `estimate · costed ${ex.est_gross_profit.based_on} of ${ex.est_gross_profit.of}` : 'no approved proposals' }, { label: 'Actual gross profit', value: '—', sub: 'not totalled here · job margin is on Reports > Profit & loss' }]);
    $('#repKpis3 .kpi').title = r.win.definition;
    $('#repIssues').innerHTML = r.data_issues.map(x => `<li class="${esc(x.level)}">${esc(x.text)}${x.ids && x.kind === 'estimate' ? ' ' + x.ids.slice(0, 5).map(id => `<button class="linklike" data-est="${id}">#${id}</button>`).join(' ') : ''}</li>`).join('');
    bindOpeners($('#repIssues'));
    const mName = k => new Date(k + '-15').toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
    $('#repMonthsRows').innerHTML = r.months.slice().reverse().map((m, j) => { const i = r.months.length - 1 - j; return `<tr><td>${mName(m)}</td><td class="num">${r.calls[i].n}</td><td class="num">${r.leads[i].n}</td><td class="num">${r.sent[i].n}</td><td class="num">${r.won[i].n}</td><td class="num">${money(r.won[i].v)}</td><td class="num">${money(r.billed[i].v)}</td><td class="num">${money(r.collected[i].v)}</td><td class="num">${r.quality[i].n && r.quality[i].v != null ? r.quality[i].v + '%' : '—'}</td></tr>`; }).join('');
    const rv = r.receivables, o = r.ops, au = r.automation;
    kpiTiles('#repKpis2', [{ label: 'Outstanding', value: money(rv.outstanding) }, { label: 'Overdue', value: money(rv.overdue), sub: `${rv.overdue_n || 0} invoice(s)`, alert: rv.overdue > 0 }, { label: 'Inspection average', value: o.inspections.avg == null ? '—' : o.inspections.avg + '%', sub: `${o.inspections.n || 0} inspections` }, { label: 'Calls', value: o.calls.n || 0, sub: `${o.calls.missed || 0} missed · ${o.calls.to_leads || 0} became leads` }]);
    const top = Math.max(1, ...r.flow.map(f => f.n));
    $('#repFlowRows').innerHTML = r.flow.map(f => `<tr><td>${esc(f.k)}</td><td class="num">${f.n}</td><td>${f.n ? `<div class="cl-bar" style="width:${Math.max(4, Math.round(f.n / top * 100))}%"></div>` : ''}</td></tr>`).join('');
    const dl = rows => '<dl class="stat">' + rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') + '</dl>';
    $('#repOps').innerHTML = dl([['Active projects', o.projects_active], ['Completed projects', o.projects_completed], ['Visits done (period)', o.visits_done], ['Visits coming up', o.visits_upcoming], ['Inspections failed', o.inspections.failed || 0], ['Complaints (period)', `${o.complaints.n || 0} · ${o.complaints.resolved || 0} resolved`], ['Average days to resolve', o.complaints.days == null ? '—' : o.complaints.days], ['Open tasks', `${o.tasks_open} · ${o.tasks_overdue} overdue`]]);
    $('#repRecv').innerHTML = dl([['Billed (all time)', money(rv.billed)], ['Collected (all time)', money(rv.paid)], ['Outstanding', money(rv.outstanding)], ['Overdue', money(rv.overdue)]]);
    $('#repAuto').innerHTML = dl([['Leads analyzed by AI', au.ai_triaged], ['Questions emailed to customers', au.ai_info_requests], ['Estimates drafted automatically', au.auto_estimates], ['AI drawing takeoffs', au.ai_takeoffs], ['Proposal approvals', au.approvals], ['Reminders sent', au.reminders], ['Emails sent / failed', `${au.emails_sent} / ${au.emails_failed}`], ['AI errors', au.ai_failures]]);
    const SVN = { construction_final: 'Construction final clean', multifamily: 'Multifamily', janitorial: 'Commercial janitorial', windows: 'Window cleaning', power_washing: 'Power washing', parking: 'Parking lot', unit_turnover: 'Unit turnover', inquiry: 'Contact form', 'bid (no form)': 'Bid request (no form)' };
    $('#repLeadSvc').innerHTML = r.lead_services.length ? r.lead_services.map(x => `<tr><td>${esc(SVN[x.k] || x.k)}</td><td class="num">${x.n}</td><td class="num">${x.drafted || 0}</td></tr>`).join('') : '<tr><td class="emptyrow" colspan="3">No data yet.</td></tr>';
    const empty = c => `<tr><td class="emptyrow" colspan="${c}">No data yet.</td></tr>`;
    const svc = { construction: 'Construction cleaning', multifamily: 'Multifamily', janitorial: 'Commercial janitorial', specialty: 'Specialty', unspecified: 'Not categorized' };
    $('#repSvcRows').innerHTML = r.by_service.length ? r.by_service.map(x => `<tr><td>${esc(svc[x.k] || x.k)}</td><td class="num">${x.n}</td><td class="num">${money(x.avg)}</td><td class="num">${money(x.total)}</td></tr>`).join('') : empty(4);
    $('#repPipeRows').innerHTML = r.pipeline.length ? r.pipeline.map(x => `<tr><td>${badge(x.k)}</td><td class="num">${x.n}</td><td class="num">${money(x.v)}</td></tr>`).join('') : empty(3);
    $('#repTopRows').innerHTML = r.top_customers.length ? r.top_customers.map(x => `<tr><td>${esc(x.k || '—')}</td><td class="num">${x.n}</td><td class="num">${money(x.billed)}</td><td class="num">${money(x.paid)}</td></tr>`).join('') : empty(4);
  }

  // ---------- Issues & tasks (mockup layout) ----------
  const issState = { issues: [], options: null, counts: {}, group: '', page: 1 };
  const ITYPE = { complaint: ['issues', 'red', 'Issue'], service_request: ['scopes', 'green', 'Request'], incident: ['issues', 'amber', 'Incident'], task: ['cal', 'blue', 'Task'], follow_up: ['calls', 'blue', 'Follow-up'], note: ['note', 'purple', 'Note'] };
  const initials = e => { const n = String(e || '').split('@')[0].split(/[._-]/).filter(Boolean); return ((n[0] || '?')[0] + ((n[1] || '')[0] || '')).toUpperCase(); };
  // "Name · Role" for an account email, falling back to the email itself.
  const who = e => { const p = state.people && state.people[String(e || '').toLowerCase()]; return p ? `${p.name || p.email}${p.label ? ' · ' + p.label : ''}` : String(e || ''); };
  const personInitials = e => { const p = state.people && state.people[String(e || '').toLowerCase()]; return p && p.name ? initials(p.name.replace(/\s+/g, '.')) : initials(e); };
  const pillCls = s => String(s).replace(/\s+/g, '-');
  ['#issStatus', '#issCat', '#issPri', '#issAssigned', '#issSource', '#issCust', '#issType', '#issMine'].forEach(sel => $(sel).addEventListener('change', () => { issState.page = 1; loadIssues(); }));
  let issT; $('#issSearch').addEventListener('input', () => { clearTimeout(issT); issT = setTimeout(() => { issState.page = 1; loadIssues(); }, 250); });
  $('#issAdd').addEventListener('click', () => openIssue(null, null));
  $('#issCsv').addEventListener('click', () => {
    const q = v => `"${csvText(v)}"`, rows = [['Number', 'Type', 'Title', 'Customer', 'Contact', 'Property', 'Project', 'Category', 'Priority', 'Source', 'Assigned to', 'Due', 'Status', 'Created', 'Resolved'], ...issState.issues.map(i => [i.number, issState.options.types[i.type], i.title, i.customer_company || i.customer_name, i.contact_name, i.property_name || i.property, i.project_name, i.category, i.priority, i.source, i.assigned_to, i.due_date, i.status, i.created_at, i.resolved_at])];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' })); a.download = 'issues-and-tasks.csv'; a.click();
  });
  async function loadIssues() {
    const q = new URLSearchParams({ status: $('#issStatus').value });
    if (issState.group) q.set('group', issState.group);
    for (const [sel, k] of [['#issCat', 'category'], ['#issPri', 'priority'], ['#issSource', 'source'], ['#issCust', 'customer_id'], ['#issType', 'type']]) if ($(sel).value) q.set(k, $(sel).value);
    if ($('#issAssigned').value) q.set('assigned', $('#issAssigned').value); else if ($('#issMine').checked) q.set('assigned', 'me');
    if ($('#issSearch').value.trim()) q.set('q', $('#issSearch').value.trim());
    const r = await api('/api/admin/issues?' + q);
    Object.assign(issState, { issues: r.issues, options: r.options, counts: r.counts });
    const n = r.counts.open_complaints + r.counts.overdue;
    $('#navIssues').hidden = !n; $('#navIssues').textContent = n;
    const fill = (sel, items, label) => { const cur = $(sel).value; $(sel).innerHTML = `<option value="">${label}</option>` + items.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join(''); $(sel).value = cur; };
    fill('#issCat', r.options.categories.map(c => [c, c]), 'Category: All'); fill('#issSource', r.options.sources.map(c => [c, c]), 'Source: All');
    { const cur = $('#issAssigned').value; $('#issAssigned').innerHTML = '<option value="">Assigned: All</option><option value="me">Assigned to me</option><option value="none">Unassigned</option>' + r.options.users.map(u => `<option>${esc(u)}</option>`).join(''); $('#issAssigned').value = cur; }
    if (!state.customers || !state.customers.length) { try { state.customers = (await api('/api/admin/customers')).customers; } catch { state.customers = []; } }
    fill('#issCust', state.customers.map(c => [c.id, c.company || c.name || c.email]), 'Customer: All');
    const k = r.counts;
    $('#issKpis').innerHTML = [['issues', 'red', 'Open issues', k.open, 'Awaiting resolution', ''], ['issues', 'amber', 'High priority', k.high, k.urgent ? `${k.urgent} urgent` : 'Require attention', ''], ['cal', 'blue', 'Due today', k.due_today, 'Tasks and follow-ups', ''], ['clock', 'red', 'Overdue', k.overdue, 'Past due date', k.overdue ? 'alert' : ''], ['check', 'green', 'Resolved (this month)', k.resolved_month, 'Completed records', 'good']]
      .map(([icn, tone, l, v, sub, cls]) => kt(icn, tone, l, v, sub).replace('class="ktile"', `class="ktile ${cls}"`)).join('');
    const issView = (st, pri = '') => { $('#issStatus').value = st; $('#issPri').value = pri; loadIssues(); };
    wireTiles('#issKpis', { 'Open issues': () => issView('open'), 'High priority': () => issView('open', 'High'), 'Due today': () => issView('today'), 'Overdue': () => issView('overdue'), 'Resolved (this month)': () => issView('done') });
    $('#issTabs').innerHTML = [['', 'All items', k.all_n], ['issues', 'Issues', k.n_issues], ['tasks', 'Tasks', k.n_tasks], ['notes', 'Notes', k.n_notes], ['requests', 'Requests', k.n_requests], ['incidents', 'Incidents', k.n_incidents]]
      .map(([g, l, c]) => `<button role="tab" data-g="${g}" class="${issState.group === g ? 'on' : ''}">${l} (${c})</button>`).join('');
    $$('#issTabs button').forEach(b => b.onclick = () => { issState.group = b.dataset.g; issState.page = 1; loadIssues(); });
    renderIssues();
  }
  function renderIssues() {
    const o = issState.options, per = 10, all = issState.issues, pages = Math.max(1, Math.ceil(all.length / per));
    issState.page = Math.min(issState.page, pages);
    const rows = all.slice((issState.page - 1) * per, issState.page * per);
    $('#issRows').innerHTML = rows.length ? rows.map(i => { const [icn, tone] = ITYPE[i.type] || ITYPE.task; return `<tr class="click" data-issue="${i.id}">
      <td><div class="itm"><span class="chip ${tone}">${ic(icn)}</span><span><b>${esc(i.title)}</b><small>${esc(i.number)}${i.escalated ? ' · <span style="color:#d1382f">escalated</span>' : ''}</small></span></div></td>
      <td>${custBtn({ customer_id: i.customer_id, company: i.customer_company, customer_name: i.customer_name }, i.customer_company || i.customer_name || '—')}<small>${esc(i.contact_name || '')}</small></td>
      <td>${esc(i.property_name || i.property || '—')}<small>${esc(i.project_name || i.work_order || '')}</small></td>
      <td><span class="pill t-${i.type}">${esc((ITYPE[i.type] || [])[2] || o.types[i.type])}</span></td><td>${esc(i.category || '—')}</td>
      <td><span class="pill p-${i.priority}">${esc(i.priority)}</span></td>
      <td>${i.assigned_to ? `<span class="avs"><i>${esc(personInitials(i.assigned_to))}</i>${esc(who(i.assigned_to))}</span>` : '<span class="muted">—</span>'}</td>
      <td class="${i.overdue ? 'due-late' : ''}">${i.due_date ? fmtDate(i.due_date) : '—'}${i.overdue ? '<small style="color:#d1382f">overdue</small>' : ''}</td>
      <td><span class="pill s-${pillCls(i.status)}">${esc(i.status)}</span></td></tr>`; }).join('')
      : `<tr><td class="emptyrow" colspan="9">${$('#issStatus').value === 'open' ? 'No open items. Nice.' : 'Nothing matches.'}</td></tr>`;
    $('#issShowing').textContent = all.length ? `Showing ${(issState.page - 1) * per + 1} – ${Math.min(issState.page * per, all.length)} of ${all.length} items` : '';
    $('#issPages').innerHTML = pages > 1 ? Array.from({ length: pages }, (_, n) => `<button class="${n + 1 === issState.page ? 'on' : ''}" data-pg="${n + 1}">${n + 1}</button>`).join('') : '';
    $$('#issPages button').forEach(b => b.onclick = () => { issState.page = Number(b.dataset.pg); renderIssues(); });
    $$('[data-issue]').forEach(r => r.onclick = () => openIssue(issState.issues.find(i => i.id === Number(r.dataset.issue)), null));
  }
  const TYPEPICK = [['complaint', 'issues', 'Issue / Complaint'], ['task', 'cal', 'Task / Follow-up'], ['note', 'note', 'Internal note'], ['service_request', 'scopes', 'Service request'], ['incident', 'quality', 'Incident']];
  const SAVE_LABEL = { complaint: 'Create issue', service_request: 'Create request', incident: 'Log incident', task: 'Create task', follow_up: 'Create follow-up', note: 'Save note' };
  async function openIssue(it, cust) {
    if (!issState.options) { try { const r = await api('/api/admin/issues?status=open'); issState.options = r.options; } catch (e) { return toast(e.message, true); } }
    // Reload the customer list when it is empty or does not yet include the customer this form opens for (a customer added after the list was cached).
    if (!state.customers || !state.customers.length || (cust && cust.id && !state.customers.some(c => String(c.id) === String(cust.id)))) { try { state.customers = (await api('/api/admin/customers')).customers; } catch { state.customers = []; } }
    const o = issState.options, isNew = !it;
    let det = null;
    if (!isNew) { try { det = await api('/api/admin/issues/' + it.id); it = det.issue; } catch (e) { return toast(e.message, true); } }
    it = it || { type: 'complaint', priority: 'Normal', status: 'Open', customer_comms: 'Needs update', customer_id: cust && cust.id ? cust.id : '', project_id: cust && cust.project_id ? cust.project_id : '', source: '' };
    let type = it.type, pri = it.priority;
    const opt = (list, sel, labels) => list.map(v => `<option value="${esc(v)}"${String(v) === String(sel ?? '') ? ' selected' : ''}>${esc(labels ? labels[v] : v)}</option>`).join('');
    const v = k => esc(it[k] == null ? '' : it[k]);
    const isOpenSt = s => !['Resolved', 'Verified', 'Closed'].includes(s);
    const body = () => {
      const t = type, note = t === 'note', taskish = ['task', 'follow_up'].includes(t), cx = ['complaint', 'incident'].includes(t);
      return `${isNew ? `<div class="typepick" role="radiogroup" aria-label="Item type">${TYPEPICK.map(([k, icn, l]) => `<button type="button" role="radio" data-ty="${k}" class="${(k === t || (k === 'task' && t === 'follow_up')) ? 'on' : ''}" aria-checked="${k === t}">${ic(icn)}<span>${l}</span></button>`).join('')}</div>` : `<p class="muted" style="margin-top:0">${esc(it.number)} · ${esc(o.types[t])} · created ${fmtWhen(it.created_at)} by ${esc(it.created_by || '—')}</p>`}
      <p class="err" id="issMsg" role="alert" hidden></p>
      <form id="issForm" class="ig" novalidate><input type="hidden" name="type" value="${esc(t)}">
        ${taskish ? `<div class="wide"><label>Kind</label><div class="segpri" id="tkind"><button type="button" data-k="task" class="${t === 'task' ? 'on' : ''}">Task</button><button type="button" data-k="follow_up" class="${t === 'follow_up' ? 'on' : ''}">Follow-up</button></div></div>` : ''}
        <div><label for="i_cust">Customer${cx || t === 'service_request' ? ' *' : ''}</label><select id="i_cust" name="customer_id"><option value="">${note || taskish ? 'None (internal)' : 'Choose customer'}</option>${state.customers.map(c => `<option value="${c.id}"${String(c.id) === String(it.customer_id ?? '') ? ' selected' : ''}>${esc(c.company || c.name || c.email)}</option>`).join('')}</select></div>
        <div><label for="i_contact">Contact</label><select id="i_contact" name="contact_id"><option value="">—</option></select></div>
        ${note ? '' : `<div><label for="i_prop">Property / location</label><select id="i_prop" name="property_id"><option value="">—</option></select></div>
        <div><label for="i_proj">Project</label><select id="i_proj" name="project_id"><option value="">—</option></select></div>`}
        ${note ? '' : `<div><label for="i_src">Reported through</label><select id="i_src" name="source"><option value="">—</option>${opt(o.sources, it.source)}</select></div>`}
        <div><label for="i_cat">Category${note ? '' : ' *'}</label><select id="i_cat" name="category"><option value="">—</option>${opt(o.categories.includes(it.category) || !it.category ? o.categories : [it.category, ...o.categories], it.category)}</select></div>
        ${note ? '' : `<div class="${cx || t === 'service_request' ? '' : 'wide'}"><label>Priority *</label><div class="segpri" id="i_pri">${o.priorities.map(p => `<button type="button" data-p="${p}" class="${p === pri ? 'on' : ''}">${p}</button>`).join('')}</div></div>`}
        ${t === 'incident' ? '<div><label for="i_rep">Reported by</label><input id="i_rep" name="reported_by" value="' + v('reported_by') + '"></div>' : ''}
        <div class="wide"><label for="i_title">Title *</label><input id="i_title" name="title" maxlength="200" value="${v('title')}" required></div>
        <div class="wide"><label for="i_desc">${note ? 'Note' : 'Details'} *</label><textarea id="i_desc" name="description" rows="3">${v('description')}</textarea></div>
        ${note ? '' : `<div><label for="i_asg">Assigned to</label><select id="i_asg" name="assigned_to"><option value="">Unassigned</option>${opt(o.users, it.assigned_to)}</select></div>
        <div><label for="i_due">Due date</label><input id="i_due" type="date" name="due_date" value="${v('due_date')}"></div>
        <div><label for="i_rem">Reminder</label><input id="i_rem" type="datetime-local" name="reminder_at" value="${it.reminder_at ? new Date(new Date(it.reminder_at).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}"></div>
        <div><label for="i_wo">Work order</label><input id="i_wo" name="work_order" value="${v('work_order')}" placeholder="e.g. WO-1042"></div>
        ${taskish ? `<div><label for="i_rec">Repeat</label><select id="i_rec" name="recurrence">${opt(o.recurrence, it.recurrence, { '': 'Does not repeat', daily: 'Daily', weekly: 'Weekly', biweekly: 'Every 2 weeks', monthly: 'Monthly' })}</select></div>` : ''}
        <div class="wide"><label for="i_req">Required action</label><textarea id="i_req" name="required_action" rows="2">${v('required_action')}</textarea></div>`}
        ${!isNew && !note ? `<div><label for="i_status">Status</label><select id="i_status" name="status">${opt(o.statuses, it.status)}</select></div>
        ${cx || t === 'service_request' ? `<div><label for="i_comms">Customer update</label><select id="i_comms" name="customer_comms">${opt(o.comms, it.customer_comms)}</select></div>` : '<div></div>'}
        <div class="wide"><label for="i_res">Resolution</label><textarea id="i_res" name="resolution" rows="2" placeholder="What was done to resolve it">${v('resolution')}</textarea></div>
        ${cx ? `<div class="wide"><label for="i_ca">Corrective action</label><textarea id="i_ca" name="corrective_action" rows="2" placeholder="What changes so it doesn't happen again">${v('corrective_action')}</textarea></div>
        <div class="wide"><label for="i_vn">Verification</label>${it.verified_by ? `<p class="muted" style="margin:0">Verified by <b>${esc(it.verified_by)}</b> on ${fmtWhen(it.verified_at)}${it.verification_note ? ' — ' + esc(it.verification_note) : ''}</p>` : `<input id="i_vn" name="verification_note" placeholder="How the fix was checked (walkthrough, photo, customer sign-off)">`}</div>` : ''}` : ''}
        <div class="wide"><label>Attachments</label><label class="drop" for="i_files">${ic('documents')}<br>Drag files here or click to upload<br><small>Photos, documents or other evidence (PDF, JPG, PNG)</small><input id="i_files" type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.heic,.doc,.docx" style="display:none"></label><div id="i_flist" class="muted" style="margin-top:6px">${det && det.files.length ? det.files.map(f => `<button type="button" class="linklike" data-dl="${f.id}">${esc(f.title)}</button>`).join(' · ') : ''}</div></div>
        ${note ? '' : `<div class="wide"><label class="switch"><input type="checkbox" id="i_esc" ${it.escalated ? 'checked' : ''}> Escalate to management</label></div>`}
      </form>
      ${det ? `<h3 class="secth">Comments (${det.comments.length})</h3><ul class="thread">${det.comments.map(c => `<li><b>${esc(c.author || '—')}</b> <small class="muted">${fmtWhen(c.created_at)}</small><br>${esc(c.body)}</li>`).join('')}</ul>
        <div style="display:flex;gap:8px"><input id="i_cmt" placeholder="Add a comment…" style="flex:1;padding:10px 12px;border:1px solid #ccd5df;border-radius:9px;font:inherit"><button type="button" class="btn ghost" id="i_cmtBtn">Comment</button></div>
        <h3 class="secth">History</h3><div class="activity">${renderActivity(det.history) || '<p class="empty">No history yet.</p>'}</div>` : ''}`;
    };
    const footer = () => {
      const open = isOpenSt(it.status), cx = ['complaint', 'incident'].includes(type);
      return `<button class="btn ghost" data-close type="button">Cancel</button>${!isNew && type === 'note' ? '<button class="btn ghost danger" id="iDel" type="button">Delete note</button>' : ''}
        ${!isNew && type !== 'note' && open ? '<button class="btn ghost" id="iResolve" type="button">Resolve</button>' : ''}
        ${!isNew && ['complaint', 'service_request', 'incident'].includes(type) && open ? '<button class="btn ghost" id="iCustUpd" type="button">Email customer update</button><button class="btn ghost" id="iVisit" type="button">Schedule corrective visit</button>' : ''}
        ${!isNew && cx && it.status === 'Resolved' && !it.verified_by ? '<button class="btn ghost" id="iVerify" type="button">Verify fix</button>' : ''}
        ${!isNew && !open ? '<button class="btn ghost" id="iReopen" type="button">Reopen</button>' : ''}
        <button class="btn" id="iSave" type="button">${isNew ? SAVE_LABEL[type] : 'Save changes'}</button>`;
    };
    const draw = () => {
      const keep = $('#issForm') ? formObj($('#issForm')) : null;
      openDrawer({ title: isNew ? 'Create new item' : it.title, body: body(), footer: footer() });
      if (keep) { const f = $('#issForm'); Object.entries(keep).forEach(([k, val]) => { if (f.elements[k] && k !== 'type') f.elements[k].value = val; }); }
      wire();
      if ($('#iCustUpd')) $('#iCustUpd').onclick = async () => { const message = await askText('Message to the customer (only this text is sent — internal notes are never included):', { value: `Thank you for letting us know about "${it.title}". ` }); if (!message) return;
        try { const r = await api(`/api/admin/issues/${it.id}/customer-update`, { method: 'POST', json: { message } }); toast('Update emailed to ' + r.to); closeDrawer(); openIssue(r.issue); if (typeof loadIssues === 'function') loadIssues(); } catch (e) { toast(e.message, true); } };
      if ($('#iVisit')) $('#iVisit').onclick = async () => { const date = await askText('Date for the corrective visit (YYYY-MM-DD):', { value: todayISO() }); if (!date) return; const start_time = await askText('Start time (HH:MM, optional):', '08:00') || ''; const end_time = start_time ? (await askText('End time (HH:MM, optional):', '10:00') || '') : '';
        try { const r = await api(`/api/admin/issues/${it.id}/schedule-visit`, { method: 'POST', json: { date, start_time, end_time } }); toast(`Corrective visit #${r.visit_id} scheduled for ${date} — assign the crew on the Schedule page`); closeDrawer(); openIssue(r.issue); } catch (e) { toast(e.message, true); } };
    };
    async function loadLinks() {
      const f = $('#issForm'), cid = f.elements.customer_id.value;
      const set = (name, items, label, sel) => { if (!f.elements[name]) return; f.elements[name].innerHTML = `<option value="">${label}</option>` + items.map(x => `<option value="${x.id}"${String(x.id) === String(sel ?? '') ? ' selected' : ''}>${esc(x.name)}${x.address ? ' – ' + esc(x.address) : ''}</option>`).join(''); };
      if (!cid) { set('contact_id', [], '—'); set('property_id', [], '—'); set('project_id', [], '—'); return; }
      try { const l = await api(`/api/admin/customers/${cid}/links`); set('contact_id', l.contacts, '—', it.contact_id || (isNew && (l.contacts.find(c => c.is_primary) || {}).id)); set('property_id', l.properties, '—', it.property_id); set('project_id', l.projects, '—', it.project_id); } catch { /* optional */ }
    }
    const msg = t => { const m = $('#issMsg'); m.textContent = t; m.hidden = !t; if (t && m.scrollIntoView) m.scrollIntoView({ block: 'nearest' }); };
    const payload = () => {
      const b = formObj($('#issForm')); b.type = type; if ($('#i_pri')) b.priority = pri;
      if (b.reminder_at) b.reminder_at = new Date(b.reminder_at).toISOString();
      if ($('#i_esc')) b.escalate = $('#i_esc').checked;
      delete b.verification_note; if ($('#i_vn') && $('#i_vn').value.trim()) b.verification_note = $('#i_vn').value.trim();
      return b;
    };
    async function uploadFiles(id) {
      const inp = $('#i_files'); if (!inp || !inp.files.length) return;
      const fd = new FormData(); fd.append('issue_id', id); fd.append('kind', 'Photos'); if (it.customer_id) fd.append('customer_id', it.customer_id);
      [...inp.files].forEach(f => fd.append('files', f));
      const r = await fetch('/api/admin/documents', { method: 'POST', headers: { 'X-BC-CSRF': '1' }, body: fd });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Upload failed');
    }
    // A second click while a save is in flight does nothing, so a double click cannot create the issue twice.
    let saving = false;
    async function save(extra) { if (saving) return; saving = true; try { await doSave(extra); } finally { saving = false; } }
    async function doSave(extra) {
      const b = { ...payload(), ...(extra || {}) };
      if (!b.title || !b.title.trim()) return msg('Add a short title.');
      if (!isNew || type === 'note') { /* ok */ } else if (!b.description || !b.description.trim()) return msg('Add the details.');
      if (['complaint', 'service_request'].includes(type) && !b.customer_id) return msg('Choose the customer.');
      if (type !== 'note' && !b.category) return msg('Choose a category.');
      try {
        const r = await api(isNew ? '/api/admin/issues' : '/api/admin/issues/' + it.id, { method: isNew ? 'POST' : 'PATCH', json: b });
        await uploadFiles(r.issue.id);
        toast(isNew ? `${r.issue.number} created` : (extra && extra.verify ? 'Verified' : extra && extra.status ? `Marked ${extra.status.toLowerCase()}` : 'Saved'));
        closeDrawer(); loadIssues();
        if (state.view === 'customers' && cp.id) loadCustomerPage();
      } catch (e) { msg(e.message); }
    }
    function wire() {
      $$('#drawerRoot [data-ty]').forEach(b => b.onclick = () => { type = b.dataset.ty; draw(); });
      $$('#tkind button').forEach(b => b.onclick = () => { type = b.dataset.k; draw(); });
      $$('#i_pri button').forEach(b => b.onclick = () => { pri = b.dataset.p; $$('#i_pri button').forEach(x => x.classList.toggle('on', x === b)); });
      $('#i_cust').onchange = () => { it.contact_id = it.property_id = it.project_id = null; loadLinks(); };
      $('#i_files') && ($('#i_files').onchange = () => { $('#i_flist').textContent = [...$('#i_files').files].map(f => f.name).join(', '); });
      $$('#drawerRoot [data-dl]').forEach(b => b.onclick = () => { const f = det.files.find(x => x.id === Number(b.dataset.dl)); downloadFile({ name: f.file_name || f.title, url: f.file_url }); });
      $('#iSave').onclick = () => save();
      $('#iResolve') && ($('#iResolve').onclick = () => save({ status: 'Resolved' }));
      $('#iVerify') && ($('#iVerify').onclick = () => save({ verify: true }));
      $('#iReopen') && ($('#iReopen').onclick = () => save({ status: 'Open' }));
      $('#iDel') && ($('#iDel').onclick = async () => { if (!confirm('Delete this note?')) return; try { await api('/api/admin/issues/' + it.id, { method: 'DELETE' }); toast('Note deleted'); closeDrawer(); loadIssues(); } catch (e) { msg(e.message); } });
      $('#i_cmtBtn') && ($('#i_cmtBtn').onclick = async () => { const t = $('#i_cmt').value.trim(); if (!t) { toast('Write a comment first.', true); $('#i_cmt').focus(); return; } try { await api(`/api/admin/issues/${it.id}/comments`, { method: 'POST', json: { body: t } }); toast('Comment added'); openIssue(it, null); } catch (e) { msg(e.message); } });
      $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
      loadLinks();
    }
    draw();
  }

  // ---------- Project Management Center (mockup layout + workspace) ----------
  const pj = { tab: 'all', page: 1, list: [], kpis: {}, services: {}, sel: null, wtab: 'overview', d: null };
  const PJ_TABS = [['all', 'All projects'], ['Planning', 'Planning'], ['Contracted', 'Contracted'], ['awaiting', 'Awaiting approval'], ['Ready to mobilize', 'Ready to mobilize'], ['In Progress', 'Active'], ['On Hold', 'On hold'], ['Completed', 'Completed'], ['Archived', 'Archived']];
  const pjMatch = (p, t) => t === 'all' ? p.status !== 'Archived' : t === 'awaiting' ? p.awaiting_approval : t === 'In Progress' ? ['In Progress', 'Quality Review', 'Mobilization'].includes(p.status) : p.status === t;
  ['#pjSearch', '#pjSvc', '#pjMgr'].forEach(x => $(x).addEventListener(x === '#pjSearch' ? 'input' : 'change', () => { pj.page = 1; renderProjects(); }));
  async function loadProjects() {
    const r = await api('/api/admin/pm/projects'); Object.assign(pj, { list: r.projects, kpis: r.kpis, services: r.services, costCats: r.cost_categories });
    state.projects = r.projects;
    const k = r.kpis;
    $('#pjKpis').innerHTML = [kt('overview', 'blue', 'Active projects', k.active, ''), kt('cal', 'purple', 'Awaiting kickoff', k.kickoff, k.awaiting_approval ? `${k.awaiting_approval} awaiting approval` : 'In planning'), kt('issues', 'red', 'Behind schedule', k.behind, k.on_hold ? `${k.on_hold} on hold` : ''), kt('check', 'green', 'Completed (this month)', k.completed_month, ''),
      kt('money', 'navy', 'Contracted value', money(k.contracted), 'Signed contracts'), kt('reports', 'blue', 'Actual cost', money(k.actual_cost), k.budget ? `Budget ${money(k.budget)}` : 'Recorded expenses only'), kt('check', 'teal', 'Contract margin', k.actual_cost ? money(k.gross_profit) : '—', k.actual_cost ? 'Projects with recorded costs' : 'No costs recorded yet')]
      .map((h, i) => i >= 4 ? h.replace('class="ktile"', 'class="ktile money"') : h).join('');
    $('#pjTabs').innerHTML = PJ_TABS.map(([v, l]) => `<button data-t="${esc(v)}" class="${pj.tab === v ? 'on' : ''}">${l} (${r.projects.filter(p => pjMatch(p, v)).length})</button>`).join('');
    $$('#pjTabs button').forEach(b => b.onclick = () => { pj.tab = b.dataset.t; pj.page = 1; loadProjects(); });
    { const c = $('#pjSvc').value; $('#pjSvc').innerHTML = '<option value="">Service: All</option>' + Object.entries(r.services).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join(''); $('#pjSvc').value = c; }
    { const c = $('#pjMgr').value, ms = [...new Set(r.projects.map(p => p.manager).filter(Boolean))]; $('#pjMgr').innerHTML = '<option value="">Manager: All</option>' + ms.map(m => `<option>${esc(m)}</option>`).join(''); $('#pjMgr').value = c; }
    const steps = [['contracts', 'Contract executed'], ['proposals', 'Project planning'], ['leads', 'Staffing & resources'], ['cal', 'Scheduling & work orders'], ['projects', 'Execution'], ['quality', 'Quality inspections'], ['check', 'Customer acceptance'], ['check', 'Completed']];
    $('#pjFlow').innerHTML = steps.map(([i, l], n) => `${n ? '<b>→</b>' : ''}<span><i>${ic(i)}</i>${l}</span>`).join('');
    $('#pjWork').hidden = true; $('#pjList').hidden = false;
    renderProjects();
    if (pj.sel && r.projects.find(p => p.id === pj.sel)) drawPjSide(r.projects.find(p => p.id === pj.sel));
  }
  function renderProjects() {
    const q = $('#pjSearch').value.trim().toLowerCase(), sv = $('#pjSvc').value, mg = $('#pjMgr').value;
    const all = pj.list.filter(p => pjMatch(p, pj.tab) && (!sv || p.service === sv) && (!mg || p.manager === mg) && (!q || [p.name, p.company, p.customer_name, p.site_address, p.number].join(' ').toLowerCase().includes(q)));
    const per = 10, pages = Math.max(1, Math.ceil(all.length / per)); pj.page = Math.min(pj.page, pages);
    $('#rows-projects').innerHTML = all.length ? all.slice((pj.page - 1) * per, pj.page * per).map(p => `<tr class="click" data-pj="${p.id}"><td><b style="color:#1f6fd1">${esc(p.number)}</b></td><td><b>${esc(p.name || '—')}</b><small>${esc(p.site_address || '')}</small></td><td>${esc(p.company || p.customer_name || '—')}</td>
      <td>${p.service_label ? `<span class="pill t-task">${esc(p.service_label.split(' ')[0])}</span>` : '<span class="muted">Not set</span>'}</td><td>${p.manager ? `<span class="avs"><i>${initials(p.manager)}</i>${esc(String(p.manager).split('@')[0])}</span>` : '—'}</td>
      <td class="num">${money(p.contract_value)}</td><td>${p.start_date ? fmtDate(p.start_date) : '<span class="badge red">Set start date</span>'}<small>${p.due_date ? fmtDate(p.due_date) : ''}</small></td>
      <td><b>${p.progress || 0}%</b><div class="bar2 ${p.progress >= 100 ? 'done' : ''}"><i style="width:${p.progress || 0}%"></i></div></td><td><span class="pill st-${p.status === 'Completed' ? 'Approved' : p.status === 'On Hold' ? 'Expired' : p.status === 'Planning' ? 'Draft' : 'Sent'}">${esc(p.awaiting_approval ? 'Awaiting approval' : p.status === 'In Progress' ? 'Active' : p.status)}</span>${p.behind ? '<small style="color:#d1382f">behind</small>' : ''}</td></tr>`).join('')
      : `<tr><td class="emptyrow" colspan="9">${q || sv || mg ? 'No projects match.' : 'No projects here yet. Approved proposals create a planning project automatically.'}</td></tr>`;
    $('#pjShowing').textContent = all.length ? `Showing ${(pj.page - 1) * per + 1} – ${Math.min(pj.page * per, all.length)} of ${all.length} projects` : '';
    $('#pjPages').innerHTML = pages > 1 ? Array.from({ length: pages }, (_, n) => `<button class="${n + 1 === pj.page ? 'on' : ''}" data-pg="${n + 1}">${n + 1}</button>`).join('') : '';
    $$('#pjPages button').forEach(b => b.onclick = () => { pj.page = Number(b.dataset.pg); renderProjects(); });
    $$('#rows-projects [data-pj]').forEach(r => r.onclick = () => { pj.sel = Number(r.dataset.pj); drawPjSide(pj.list.find(p => p.id === pj.sel)); });
  }
  async function drawPjSide(p) {
    let d; try { d = await api('/api/admin/pm/projects/' + p.id); } catch (e) { return toast(e.message, true); }
    const up = d.tasks.filter(t => t.status === 'Open' && t.approved).slice(0, 4);
    $('#pjSide').innerHTML = `<div class="card"><h2 style="font-size:18px;margin-bottom:2px">${esc(p.number)} ${badge(p.status === 'In Progress' ? 'Active' : p.status)}</h2><b>${esc(p.name || '')}</b><p class="muted" style="margin:4px 0 10px">${esc(p.site_address || '')}</p>
      <div style="display:flex;justify-content:space-between"><b>Project progress</b><b>${p.progress || 0}%</b></div><div class="bar2" style="height:10px;margin:6px 0 12px"><i style="width:${p.progress || 0}%"></i></div>
      <dl class="stat"><dt>Contract value</dt><dd>${money(p.contract_value)}</dd><dt>Actual cost</dt><dd>${money(p.actual_cost)}</dd><dt>Start</dt><dd>${p.start_date ? fmtDate(p.start_date) : '—'}</dd><dt>End</dt><dd>${p.due_date ? fmtDate(p.due_date) : '—'}</dd><dt>Manager</dt><dd>${esc(p.manager || '—')}</dd><dt>Gross margin</dt><dd>${p.actual_cost && p.contract_value ? ((p.contract_value - p.actual_cost) / p.contract_value * 100).toFixed(1) + '%' : '—'}</dd></dl></div>
      <div class="card"><h2 style="font-size:16px">Services &amp; scope</h2><p>${esc(p.service_label || 'Service not set')}</p>${d.estimate ? `<p class="muted" style="white-space:pre-wrap;max-height:110px;overflow:auto">${esc(String(d.estimate.scope || '').slice(0, 400))}</p>` : ''}</div>
      <div class="card"><h2 style="font-size:16px">Upcoming tasks</h2>${up.length ? '<ul class="mini">' + up.map(t => `<li>${esc(t.title)} <small class="${t.due_date && t.due_date < todayISO() ? 'due-late' : 'muted'}">${t.due_date ? fmtDate(t.due_date) : t.phase || ''}</small></li>`).join('') + '</ul>' : '<p class="muted">No open tasks.</p>'}${!p.readiness_complete && p.status === 'Planning' ? `<p class="muted"><b>Before dispatch:</b> ${esc(p.readiness_missing.join(', '))}</p>` : ''}</div>
      <div class="card" style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><button class="btn" id="pjOpen" style="grid-column:1/-1">Open project workspace</button><button class="btn ghost" data-w="schedule">Schedule work</button><button class="btn ghost" data-w="tasks">Add task</button><button class="btn ghost" data-w="comms">Log update</button><button class="btn ghost" data-w="documents">Upload file</button></div>`;
    $('#pjOpen').onclick = () => openProject(p.id);
    $$('#pjSide [data-w]').forEach(b => b.onclick = () => openProject(p.id, b.dataset.w));
  }
  $('#pjCsv').addEventListener('click', () => {
    const q = v => `"${csvText(v)}"`, rows = [['Project', 'Name', 'Customer', 'Service', 'Manager', 'Status', 'Progress %', 'Contract value', 'Budget', 'Actual cost', 'Start', 'Due', 'Actual start', 'Actual end'], ...pj.list.map(p => [p.number, p.name, p.company || p.customer_name, p.service_label, p.manager, p.status, p.progress, p.contract_value, p.budget, p.actual_cost, p.start_date, p.due_date, p.actual_start, p.actual_end])];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' })); a.download = 'projects.csv'; a.click();
  });
  const WTABS = [['overview', 'Overview', 'overview'], ['scope', 'Scope of work', 'proposals'], ['schedule', 'Schedule', 'cal'], ['crew', 'Crew & staffing', 'leads'], ['tasks', 'Tasks & milestones', 'check'], ['documents', 'Documents & drawings', 'documents'], ['site', 'Site information', 'pin'], ['units', 'Units', 'projects'], ['photos', 'Photos & evidence', 'documents'], ['quality', 'Quality inspections', 'quality'], ['issues', 'Issues & risks', 'issues'], ['costs', 'Costs & budget', 'money'], ['comms', 'Customer communications', 'emails'], ['messages', 'Messages', 'emails'], ['contract', 'Contract', 'contracts'], ['activity', 'Activity history', 'activity']];
  async function openProject(id, tab) {
    if (state.view !== 'projects') { go('projects'); await new Promise(r => setTimeout(r, 400)); }
    try { pj.d = await api('/api/admin/pm/projects/' + id); } catch (e) { return toast(e.message, true); }
    pj.sel = id; if (tab) pj.wtab = tab; else if (!pj.d || pj.d.project.id !== id) pj.wtab = 'overview';
    $('#pjList').hidden = true; $('#pjWork').hidden = false; drawWork();
  }
  // Units tab on a project: the project's register of apartments, offices, rooms and areas. Crew pick units from it on each job.
  // The units on a job with the crew working each one, for the schedule table.
  const UNIT_STATUS_WORD = { Submitted: 'With office', Correction: 'Sent back', Done: 'Approved' };
  function unitsNowCell(units) {
    if (!units || !units.length) return '<span class="muted">No units</span>';
    return units.map(u => `<div>${esc(u.unit_number)} · ${esc(u.crew || 'no crew')} · <small>${esc(UNIT_STATUS_WORD[u.status] || 'In progress')}</small></div>`).join('');
  }
  async function loadProjectUnits(p, B) {
    let r; try { r = await api(`/api/admin/pm/projects/${p.id}/units`); } catch (e) { B.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const types = r.unit_types || ['Apartment', 'Office', 'Room', 'Area', 'Other'];
    // Put the ticked units on one of the project's jobs. The crew on that job then see the units on their phone.
    const jobs = r.jobs || [], crewList = r.crew || [], canAssign = !!state.me && ['owner', 'manager', 'supervisor'].includes(state.me.role);
    const canBill = !!state.me && ['owner', 'manager'].includes(state.me.role);
    const assignBar = !canAssign ? '' : crewList.length
      ? `<div style="margin-top:12px"><p style="margin:0 0 6px"><b>Give the ticked units to</b> <small class="muted">Tick everyone who works them. Several crew can share a unit.</small></p><div class="inl" style="align-items:end"><div class="wide" id="uaCrewBox">${crewList.map(c => `<label style="display:inline-flex;gap:6px;align-items:center;margin-right:14px"><input type="checkbox" class="uacrew" value="${c.id}"> ${esc(c.name)}</label>`).join('')}</div><div class="wide"><label for="uaJob">On this job</label><select id="uaJob"></select></div><div><button class="btn" id="uaGo" type="button">Assign ticked units</button></div></div></div><p class="muted">Tick units in the list above, tick the crew, pick a job they are all on, then press Assign. They see these units on their phone and can start them.</p>`
      : '<p class="muted" style="margin-top:12px">No crew member is on a job at this project yet. Put crew on a job in Schedule, then give them units here.</p>';
    const rowsU = r.units.map(u => `<tr class="click" data-unit="${u.id}"><td><input type="checkbox" class="upick" value="${u.id}" aria-label="Select unit ${esc(u.unit_number)}"></td><td><b>${esc(u.unit_type)} ${esc(u.unit_number)}</b></td><td>${esc([u.building, floorTxt(u.floor), u.area, u.room].filter(Boolean).join(' · ') || '—')}</td><td>${esc(u.unit_detail || '')}</td><td class="num">${u.jobs}</td><td class="num">${u.approved}</td><td>${u.active ? `<button class="btn small ghost danger" data-uoff="${u.id}" type="button">Remove</button>` : '<span class="badge">Removed</span>'}</td></tr>`).join('');
    B.innerHTML = `<div class="card"><h2>Units</h2><p class="muted">Every apartment, office, room or area on this project. Crew pick units from this list on each job, so a unit stays the same unit on every visit.</p>
      <div style="overflow-x:auto"><table class="tbl"><thead><tr><th></th><th>Unit</th><th>Location</th><th>Detail</th><th>Jobs</th><th>Approved</th><th></th></tr></thead><tbody>${rowsU || '<tr><td colspan="7" class="muted">No units yet. Add them below or paste a list.</td></tr>'}</tbody></table></div>${assignBar}<div id="unitDetail"></div></div>
      ${canBill ? '<div class="card" id="unitBilling"><p class="muted">Loading finished units…</p></div>' : ''}
      <div class="card" id="unitReqCard"><p class="muted">Loading unit requests…</p></div>
      <div class="card"><h2>Add a unit</h2><form class="inl" id="puForm"><div><label>Type</label><select name="unit_type">${types.map(x => `<option>${esc(x)}</option>`).join('')}</select></div><div><label>Unit number *</label><input name="unit_number" required></div><div><label>Building</label><input name="building"></div><div><label>Floor</label><input name="floor"></div><div><label>Area (commercial)</label><input name="area"></div><div><label>Room (commercial)</label><input name="room"></div><div><label>Detail</label><input name="unit_detail" placeholder="2 Bed / 2 Bath"></div><div class="wide"><button class="btn">Add unit</button></div></form></div>
      <div class="card"><h2>Paste a list</h2><p class="muted">One unit per line: Building | Floor | Unit | Type | Area | Room | Detail. Example: Building A | 2 | 201 | Apartment | | | 2 Bed / 2 Bath. Units already on the list are skipped.</p><textarea id="puBulk" rows="6" style="width:100%"></textarea><p><button class="btn" id="puBulkGo" type="button">Import</button></p></div>`;
    $('#puForm').onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/pm/projects/${p.id}/units`, { method: 'POST', json: formObj($('#puForm')) }); toast('Unit added'); openProject(p.id, 'units'); } catch (e) { toast(e.message, true); } };
    // The job list narrows to the jobs that every ticked crew member is on.
    const fillJobs = () => {
      const jsel = B.querySelector('#uaJob'), go = B.querySelector('#uaGo');
      if (!jsel) return;
      const picked = [...B.querySelectorAll('.uacrew:checked')].map(c => Number(c.value));
      const mine = picked.length ? jobs.filter(j => picked.every(id => j.crew.some(c => c.id === id))) : [];
      jsel.innerHTML = mine.map(j => `<option value="${j.id}">${esc(fmtDate(j.date))} · ${esc(j.title || 'Job')}</option>`).join('')
        || `<option value="">${picked.length ? 'No job that all of them are on' : 'Tick the crew first'}</option>`;
      go.disabled = !mine.length;
    };
    B.querySelectorAll('.uacrew').forEach(c => c.onchange = fillJobs);
    fillJobs();
    const uaGo = B.querySelector('#uaGo');
    if (uaGo) uaGo.onclick = async () => {
      const ids = [...B.querySelectorAll('.upick:checked')].map(c => Number(c.value));
      const crewIds = [...B.querySelectorAll('.uacrew:checked')].map(c => Number(c.value));
      if (!ids.length) return toast('Tick at least one unit in the list first.', true);
      if (!crewIds.length) return toast('Tick at least one crew member.', true);
      try {
        const out = await api(`/api/admin/pm/projects/${p.id}/units/assign`, { method: 'POST', json: { visit_id: Number(B.querySelector('#uaJob').value), employee_ids: crewIds, unit_ids: ids } });
        const done = out.added.length + out.updated.length, notDone = out.skipped.length;
        toast(`${done} unit${done === 1 ? '' : 's'} given to ${out.crew}${notDone ? `. ${notDone} not changed: ${out.skipped[0].reason}${notDone > 1 ? ' (and others)' : ''}` : ''}`, !done);
        openProject(p.id, 'units');
      } catch (e) { toast(e.message, true); }
    };
    if (canBill) renderUnitBilling(p, B);
    $('#puBulkGo').onclick = async () => { try { const x = await api(`/api/admin/pm/projects/${p.id}/units/bulk`, { method: 'POST', json: { text: $('#puBulk').value } }); toast(`${x.added} added, ${x.skipped.length + x.errors.length} not added`); openProject(p.id, 'units'); } catch (e) { toast(e.message, true); } };
    B.querySelectorAll('[data-uoff]').forEach(b => b.onclick = async () => { if (!confirm('Remove this unit from the list? Past job history keeps it.')) return; try { await api(`/api/admin/pm/project-units/${b.dataset.uoff}`, { method: 'PATCH', json: { active: false } }); openProject(p.id, 'units'); } catch (e) { toast(e.message, true); } });
    // One unit in full: who worked it, what was done, what is left, its photos, history and inspections.
    const showUnit = async uid => {
      const box = $('#unitDetail'); if (!box) return;
      box.innerHTML = '<p class="muted" style="margin-top:14px">Loading the unit…</p>';
      let ud; try { ud = await api(`/api/admin/pm/project-units/${uid}/detail`); } catch (err) { box.innerHTML = `<p class="msg err">${esc(err.message)}</p>`; return; }
      const u = ud.unit;
      const jobHtml = ud.jobs.length ? ud.jobs.map(j => `<div class="card" style="margin:8px 0;padding:12px">
          <b>${esc(j.job.title || 'Job')}</b> ${badge(j.display_status)} <small class="muted">${fmtDate(j.job.date)} · ${esc(j.job.review_status || 'not sent to the office')}</small>
          <p><b>Who did the work:</b> ${j.crew.length ? esc(j.crew.join(', ')) : 'No crew assigned'}${j.submitted_at ? ` · sent ${esc(fmtWhen(j.submitted_at))}` : ''}${j.reviewed_by ? ` · reviewed by ${esc(j.reviewed_by)}` : ''}</p>
          <p><b>What was done:</b> ${(j.checklist || []).filter(x => x.done).map(x => esc(x.text || x.title || '')).join(' · ') || 'Nothing ticked yet'}${j.progress.photo_total ? ` · ${j.progress.photo_total} photo${j.progress.photo_total === 1 ? '' : 's'}` : ''}</p>
          <p><b>What still needs doing:</b> ${j.left_to_do.length ? j.left_to_do.map(x => esc(x)).join(' · ') : 'Nothing. Every step is done.'}</p>
          ${j.photos.length ? `<p><b>Photos:</b> ${j.photos.map(ph => `<button class="linklike" data-uph="${ph.id}" data-url="${esc(ph.file_url || '')}" data-name="${esc(ph.file_name || ph.title || 'photo')}">${esc(ph.unit_stage || '')} ${esc(ph.unit_area || '')}</button>`).join(' · ')}</p>` : '<p class="muted">No photos yet.</p>'}
          ${j.history.length ? `<details><summary>History (${j.history.length})</summary>${j.history.map(h => `<div style="font-size:12px">${esc(fmtWhen(h.at))} · ${esc(h.actor || '')} · ${esc(h.action)}${h.detail ? ': ' + esc(h.detail) : ''}</div>`).join('')}</details>` : ''}
        </div>`).join('') : '<p class="muted">This unit has not been on a job yet.</p>';
      const insHtml = ud.inspections.length ? `<table class="tbl"><tbody>${ud.inspections.map(i => `<tr><td>${fmtDate(i.date)}</td><td>${esc(i.area)}</td><td>${i.passed == null ? 'Not recorded' : i.passed ? 'Passed' : 'Failed'}</td><td>${i.score == null ? '—' : esc(i.score) + '%'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No inspection names this unit yet.</p>';
      box.innerHTML = `<div class="card" style="margin-top:14px"><h2>${esc(u.unit_type || 'Unit')} ${esc(u.unit_number)}</h2>
        <p class="muted">${esc([u.building, floorTxt(u.floor), u.area, u.room].filter(Boolean).join(' · ') || 'No location set')}${u.unit_detail ? ' · ' + esc(u.unit_detail) : ''}${ud.project ? ' · ' + esc(ud.project.name) : ''}</p>
        ${u.notes ? `<p><b>Notes:</b> ${esc(u.notes)}</p>` : ''}
        <h3 class="secth">Jobs on this unit (${ud.jobs.length})</h3>${jobHtml}
        <h3 class="secth">Inspections (${ud.inspections.length})</h3>${insHtml}
      </div>`;
      box.querySelectorAll('[data-uph]').forEach(b => b.onclick = () => downloadFile({ name: b.dataset.name, url: b.dataset.url }));
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    B.querySelectorAll('[data-unit]').forEach(r => r.onclick = e => { if (e.target.closest('button,input')) return; showUnit(Number(r.dataset.unit)); });
    renderUnitRequests(p, B);
  }
  // Bill finished units: the units the office has approved and not yet billed. Enter each price, tick them, create a draft invoice.
  async function renderUnitBilling(p, B) {
    const box = B.querySelector('#unitBilling'); if (!box) return;
    let bl; try { bl = await api(`/api/admin/pm/projects/${p.id}/unit-billing`); } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const money = v => '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const draftUnits = bl.billed.filter(x => x.invoice_status === 'Draft');
    const otherBilled = bl.billed.filter(x => x.invoice_status !== 'Draft');
    const draftNo = [...new Set(draftUnits.map(x => x.invoice_number).filter(Boolean))];
    const draftTotal = draftUnits.reduce((t, x) => t + Number(x.price || 0), 0);
    const priceCell = (u, label) => `<input type="number" min="0" step="0.01" class="bprice" data-id="${u.id}" value="${u.price == null ? '' : Number(u.price).toFixed(2)}" style="width:110px" aria-label="Price for ${esc(label)}">`;
    const draftRows = draftUnits.map(u => `<tr><td><b>${esc(u.unit_type)} ${esc(u.unit_number)}</b></td><td class="num">${priceCell(u, 'unit ' + u.unit_number)}</td></tr>`).join('');
    const readyRows = bl.ready.map(u => `<tr><td><b>${esc(u.unit_type)} ${esc(u.unit_number)}</b>${u.location ? `<br><small class="muted">${esc(u.location)}</small>` : ''}</td>
        <td>${esc(u.job_title || 'Job')}${u.job_date ? `<br><small class="muted">${esc(fmtDate(u.job_date))}</small>` : ''}</td>
        <td>${esc(u.assigned_to || '—')}</td><td class="num">${priceCell(u, 'unit ' + u.unit_number)}</td></tr>`).join('');
    box.innerHTML = `<h2>Bill finished units</h2>
      <p class="muted">Each approved unit goes on the project's draft invoice once it has a price. Change a price and the draft updates. Nothing is sent until you send it from Invoices.</p>
      ${draftUnits.length ? `<h3>Draft invoice ${esc(draftNo.join(', '))} · ${money(draftTotal)} (not sent)</h3><div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Unit</th><th>Price</th></tr></thead><tbody>${draftRows}</tbody></table></div><p class="muted">Change any price here until the invoice is sent.</p>` : '<p class="muted">No draft invoice yet. One is created when an approved unit has a price.</p>'}
      ${bl.ready.length ? `<h3>Approved, waiting for a price</h3><div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Unit</th><th>Job</th><th>Crew</th><th>Price</th></tr></thead><tbody>${readyRows}</tbody></table></div><p class="muted">Enter a price and the unit goes on the draft.</p>` : ''}
      ${otherBilled.length ? `<p class="muted">Already on invoice: ${[...new Set(otherBilled.map(x => x.invoice_number).filter(Boolean))].map(esc).join(', ')}</p>` : ''}`;
    box.querySelectorAll('.bprice').forEach(inp => inp.onchange = async () => {
      const v = inp.value.trim();
      try { await api(`/api/admin/pm/projects/${p.id}/units/${inp.dataset.id}/price`, { method: 'PATCH', json: { price: v === '' ? null : Number(v) } }); toast('Price saved'); openProject(p.id, 'units'); }
      catch (e) { toast(e.message, true); inp.value = inp.defaultValue; }
    });
  }
  // Unit requests on a project. Tick units in the list, pick the service and conditions, check each price, then create the request.
  // Each request becomes its own project; its approved units become that project's invoice. Prices come from the rate card.
  async function renderUnitRequests(p, B) {
    const box = B.querySelector('#unitReqCard'); if (!box) return;
    let rc, rq; try { rc = await api('/api/admin/unit-rates'); rq = await api(`/api/admin/unit-requests?source_project_id=${p.id}`); } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const rate = Object.fromEntries(rc.rates.map(x => [x.service, x]));
    const sur = (c, m, h) => (c === 'Heavy' ? h : c === 'Moderate' ? m : 0);
    const priceFor = (svc, uc, bc) => { const x = rate[svc]; if (!x) return 0; return Math.round((x.base + sur(uc, x.unit_moderate, x.unit_heavy) + sur(bc, x.build_moderate, x.build_heavy)) * 100) / 100; };
    const money = v => '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const canRun = !!state.me && ['owner', 'manager', 'supervisor'].includes(state.me.role);
    const opts = list => list.map(x => `<option>${esc(x)}</option>`).join('');
    const rowsR = rq.requests.map(x => `<tr><td><b>${esc(x.unit_label || 'Unit')}</b></td><td>${esc(x.service)}<br><small class="muted">Unit ${esc(x.unit_condition)} · Building ${esc(x.build_condition)}</small></td><td class="num">${money(x.amount)}${x.amount_reason ? `<br><small class="muted">${esc(x.amount_reason)}</small>` : ''}</td><td><span class="badge${x.status === 'Approved' ? ' green' : ''}">${x.status === 'Approved' ? 'Approved' : 'Waiting for approval'}</span>${x.approval_method ? `<br><small class="muted">${esc(x.approval_method)}: ${esc(x.approved_by || '')}</small>` : ''}</td><td>${x.request_project_id ? `<button class="btn small ghost" data-rproj="${x.request_project_id}" type="button">Open project #${x.request_project_id}</button>` : ''}</td><td>${x.status === 'Quoted' && canRun ? `<button class="btn small ghost" data-rlink="${esc(x.approve_url || '')}" type="button">Copy approval link</button> <button class="btn small ghost" data-rprice="${x.id}" data-amt="${x.amount}" type="button">Change price</button> <button class="btn small" data-rappr="${x.id}" type="button">Record approval</button>` : ''}</td></tr>`).join('');
    box.innerHTML = `<h2>Unit requests</h2>
      <p class="muted">Touch-up, move-in or move-out work on units from this project. Each request becomes its own project. Its approved units become its invoice.</p>
      <div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Unit</th><th>Service</th><th>Price</th><th>Approval</th><th>Project</th><th></th></tr></thead><tbody>${rowsR || '<tr><td colspan="6" class="muted">No unit requests yet.</td></tr>'}</tbody></table></div>
      ${canRun ? `<h3 class="secth">New request</h3>
      <p class="muted">Tick units in the list above, then choose the work and the conditions.</p>
      <form class="inl" id="urForm">
        <div><label>Service</label><select name="service">${opts(rc.services)}</select></div>
        <div><label>Unit condition</label><select name="unit_condition">${opts(rc.conditions)}</select></div>
        <div><label>Building condition</label><select name="build_condition">${opts(rc.conditions)}</select></div>
        <div><label>Project name (optional)</label><input name="name" placeholder="Touch-up: Building A"></div>
        <div class="wide"><button class="btn ghost" id="urPrice" type="button">Price the selected units</button></div>
      </form>
      <div id="urQuote"></div>` : ''}`;
    const picked = () => [...B.querySelectorAll('.upick:checked')].map(c => Number(c.value));
    const unitName = id => { const row = B.querySelector(`tr[data-unit="${id}"]`); const b = row && row.querySelector('b'); return b ? b.textContent.trim() : `Unit ${id}`; };
    const formVals = () => { const f = B.querySelector('#urForm'); return { service: f.service.value, unit_condition: f.unit_condition.value, build_condition: f.build_condition.value, name: f.name.value.trim() }; };
    const urPrice = B.querySelector('#urPrice');
    if (urPrice) urPrice.onclick = () => {
      const ids = picked(); if (!ids.length) return toast('Tick at least one unit in the list first.', true);
      const v = formVals(), rateNow = priceFor(v.service, v.unit_condition, v.build_condition);
      B.querySelector('#urQuote').innerHTML = `<div style="overflow-x:auto;margin-top:10px"><table class="tbl"><thead><tr><th>Unit</th><th>Price per unit</th><th>Reason for a different price</th></tr></thead><tbody>${ids.map(id => `<tr data-qu="${id}"><td><b>${esc(unitName(id))}</b><br><small class="muted">Rate card ${money(rateNow)}</small></td><td><input type="number" step="0.01" min="0" class="qamt" value="${rateNow.toFixed(2)}" data-rate="${rateNow}" style="width:110px"></td><td><input class="qreason" placeholder="Needed only if the price changes" style="width:100%"></td></tr>`).join('')}</tbody></table></div>
        <p><b>Total: <span id="urTotal">${money(rateNow * ids.length)}</span></b> for ${ids.length} unit${ids.length === 1 ? '' : 's'} · <button class="btn" id="urCreate" type="button">Create request project</button></p>`;
      const recalc = () => { let t = 0; B.querySelectorAll('.qamt').forEach(i => t += Number(i.value) || 0); B.querySelector('#urTotal').textContent = money(t); };
      B.querySelectorAll('.qamt').forEach(i => i.oninput = recalc);
      B.querySelector('#urCreate').onclick = async () => {
        const amounts = []; let bad = '';
        B.querySelectorAll('[data-qu]').forEach(tr => {
          const amt = Number(tr.querySelector('.qamt').value), rr = Number(tr.querySelector('.qamt').dataset.rate), reason = tr.querySelector('.qreason').value.trim();
          if (!(amt >= 0) || !Number.isFinite(amt)) bad = bad || `Enter a price for ${unitName(Number(tr.dataset.qu))}.`;
          else if (Math.round(amt * 100) !== Math.round(rr * 100) && !reason) bad = bad || `Give a reason for the new price of ${unitName(Number(tr.dataset.qu))}.`;
          amounts.push({ project_unit_id: Number(tr.dataset.qu), amount: amt, reason });
        });
        if (bad) return toast(bad, true);
        try {
          const out = await api('/api/admin/unit-requests', { method: 'POST', json: { source_project_id: p.id, project_unit_ids: ids, ...v, amounts } });
          toast(`Request created with ${ids.length} unit${ids.length === 1 ? '' : 's'}: ${money(out.total)}. Send the approval link to the client.`);
          openProject(p.id, 'units');
        } catch (e) { toast(e.message, true); }
      };
    };
    box.querySelectorAll('[data-rproj]').forEach(b => b.onclick = () => openProject(Number(b.dataset.rproj), 'overview'));
    box.querySelectorAll('[data-rlink]').forEach(b => b.onclick = async () => {
      const url = location.origin + b.dataset.rlink;
      try { await navigator.clipboard.writeText(url); toast('Approval link copied. Send it to the client.'); } catch { await askText('Copy this approval link and send it to the client:', { value: url }); }
    });
    box.querySelectorAll('[data-rprice]').forEach(b => b.onclick = async () => {
      const amt = await askText('New price for this unit ($). The rate card price is kept if you leave it the same.', { value: b.dataset.amt }); if (amt === null) return;
      const reason = Number(amt) === Number(b.dataset.amt) ? '' : (await askText('Why is the price different? The client sees this.') || '').trim();
      if (Number(amt) !== Number(b.dataset.amt) && !reason) return toast('Give a reason for a different price.', true);
      try { await api(`/api/admin/unit-requests/${b.dataset.rprice}`, { method: 'PATCH', json: { amount: Number(amt), reason } }); toast('Price changed'); openProject(p.id, 'units'); } catch (e) { toast(e.message, true); }
    });
    box.querySelectorAll('[data-rappr]').forEach(b => b.onclick = async () => {
      const method = (await askText('How was the approval given? Type: phone, email, or owner') || '').trim().toLowerCase();
      if (!['phone', 'email', 'owner'].includes(method)) return toast('Choose phone, email, or owner.', true);
      const by = (await askText(method === 'owner' ? 'Which owner approved it?' : 'Who gave the approval (name)?') || '').trim();
      if (!by) return toast('Say who approved it.', true);
      const note = (await askText('Anything to note? (optional)') || '').trim();
      try { const out = await api(`/api/admin/unit-requests/${b.dataset.rappr}/approve`, { method: 'POST', json: { method, by, note } }); toast(out.invoice_id ? 'Approval recorded. The invoice is updated.' : 'Approval recorded.'); openProject(p.id, 'units'); } catch (e) { toast(e.message, true); }
    });
  }
  // Change orders: a price change on the contract. It takes effect only when approved (by the client's link, or a phone, email or owner approval recorded here).
  // Sent invoices are not changed; invoices from then on bill the new price. Owners and managers only.
  async function loadChangeOrders(p, B) {
    const box = B.querySelector('#coBox'); if (!box || !p.contract) return;
    let r; try { r = await api(`/api/admin/contracts/${p.contract.id}/change-orders`); } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const canMoneyRole = !!state.me && ['owner', 'manager'].includes(state.me.role);
    const money2 = v => '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const rows = r.change_orders.map(x => `<tr><td>${fmtWhen(x.created_at)}<br><small class="muted">${esc(x.created_by || '')}</small></td><td class="num">${money2(x.previous_value)} → <b>${money2(x.new_value)}</b></td><td>${esc(x.reason)}</td><td><span class="badge${x.status === 'Approved' ? ' green' : ''}">${esc(x.status)}</span>${x.approval_method ? `<br><small class="muted">${esc(x.approval_method)}: ${esc(x.approved_by || '')}</small>` : ''}</td><td>${x.status === 'Pending' && canMoneyRole ? `<button class="btn small ghost" data-cocopy="${esc(x.approve_url || '')}" type="button">Copy approval link</button> <button class="btn small" data-coappr="${x.id}" type="button">Record approval</button> <button class="btn small ghost danger" data-cocancel="${x.id}" type="button">Cancel</button>` : ''}</td></tr>`).join('');
    box.innerHTML = `<h3 class="secth">Change orders</h3>
      <p class="muted">Changing the price after signing needs the client's approval. Until it is approved, the contract keeps its current price. Invoices already sent are not changed.</p>
      ${r.change_orders.length ? `<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Requested</th><th>Price</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No change orders yet.</p>'}
      ${canMoneyRole ? `<form class="inl" id="coForm" style="margin-top:10px"><div><label>New contract price ($)</label><input name="new_value" type="number" step="0.01" min="0" required></div><div class="wide"><label>Reason (the client sees this)</label><input name="reason" required maxlength="500" placeholder="Added windows; extra floor cleaned"></div><div class="wide"><button class="btn">Create change order</button></div></form>` : ''}`;
    const coForm = box.querySelector('#coForm');
    if (coForm) coForm.onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/contracts/${p.contract.id}/change-orders`, { method: 'POST', json: formObj(coForm) }); toast('Change order created. Send the approval link to the client.'); openProject(p.id, 'contract'); } catch (e) { toast(e.message, true); } };
    box.querySelectorAll('[data-cocopy]').forEach(b => b.onclick = async () => {
      const url = location.origin + b.dataset.cocopy;
      try { await navigator.clipboard.writeText(url); toast('Approval link copied.'); } catch { await askText('Copy this approval link and send it to the client:', { value: url }); }
    });
    box.querySelectorAll('[data-coappr]').forEach(b => b.onclick = async () => {
      const method = (await askText('How was the approval given? Type: phone, email, or owner') || '').trim().toLowerCase();
      if (!['phone', 'email', 'owner'].includes(method)) return toast('Choose phone, email, or owner.', true);
      const by = (await askText(method === 'owner' ? 'Which owner approved it?' : 'Who gave the approval (name)?') || '').trim();
      if (!by) return toast('Say who approved it.', true);
      try { await api(`/api/admin/change-orders/${b.dataset.coappr}/approve`, { method: 'POST', json: { method, by, note: '' } }); toast('Approved. The contract price is updated.'); openProject(p.id, 'contract'); } catch (e) { toast(e.message, true); }
    });
    box.querySelectorAll('[data-cocancel]').forEach(b => b.onclick = async () => {
      if (!confirm('Cancel this change order? The contract keeps its current price.')) return;
      try { await api(`/api/admin/change-orders/${b.dataset.cocancel}/cancel`, { method: 'POST', json: {} }); toast('Change order cancelled.'); openProject(p.id, 'contract'); } catch (e) { toast(e.message, true); }
    });
  }
  // Milestone billing card on the project's Tasks & milestones tab. Billing is for owners and managers; the server enforces it too.
  async function loadMilestones(p, B) {
    let j; try { j = await api(`/api/admin/pm/projects/${p.id}/milestones`); } catch { return; }
    const money = v => '$' + Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const canBill = !!state.me && ['owner', 'manager'].includes(state.me.role);
    const rows = j.milestones.map(m => `<tr><td><b>${esc(m.name)}</b></td><td class="num">${m.percent}%</td><td class="num">${money(m.amount)}</td><td>${m.billed_invoice_id ? '<span class="badge green">Billed (draft)</span>' : m.done_at ? '<span class="badge amber">Done, not billed</span>' : '<span class="badge">Open</span>'}</td><td>${m.billed_invoice_id ? '' : `${m.done_at ? '' : `<button class="btn small ghost" data-mdone="${m.id}">Mark done</button> `}${m.done_at && canBill ? `<button class="btn small" data-mbill="${m.id}">Bill</button> ` : ''}${canBill ? `<button class="btn small ghost" data-mdel="${m.id}">Remove</button>` : ''}`}</td></tr>`).join('');
    const card = document.createElement('div'); card.className = 'card';
    card.innerHTML = `<h2>Milestone billing</h2><p class="muted">Bill a share of the contract when each milestone is done. Planned so far: ${Math.round(j.planned_percent * 100) / 100}% of ${money(j.contract_value)}.</p>${rows ? `<div class="tablewrap"><table class="t"><thead><tr><th>Milestone</th><th class="num">Share</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">No milestones yet.</p>'}<button class="btn small" id="msAdd">Add milestone</button>`;
    B.appendChild(card);
    card.querySelector('#msAdd').onclick = () => openForm({ title: 'Add milestone', sub: 'The share of the contract billed when this milestone is done. Shares must add up to 100% or less.', defs: [{ name: 'name', label: 'Milestone', wide: true }, { name: 'percent', label: 'Share of contract (%)' }], submit: b => api(`/api/admin/pm/projects/${p.id}/milestones`, { method: 'POST', json: b }), after: () => { toast('Milestone added'); openProject(p.id, 'tasks'); } });
    card.querySelectorAll('[data-mdone]').forEach(b => b.onclick = async () => { try { await api(`/api/admin/pm/milestones/${b.dataset.mdone}/done`, { method: 'POST', json: {} }); toast('Marked done'); openProject(p.id, 'tasks'); } catch (e) { toast(e.message, true); } });
    card.querySelectorAll('[data-mdel]').forEach(b => b.onclick = async () => { if (!confirm('Remove this milestone? Its share goes back to the unplanned part of the contract.')) return; try { await api(`/api/admin/pm/milestones/${b.dataset.mdel}`, { method: 'DELETE' }); toast('Milestone removed'); openProject(p.id, 'tasks'); } catch (e) { toast(e.message, true); } });
    card.querySelectorAll('[data-mbill]').forEach(b => b.onclick = async () => { if (!confirm('Create a draft invoice for this milestone? It is not sent until you send it.')) return; try { const r = await api(`/api/admin/pm/milestones/${b.dataset.mbill}/bill`, { method: 'POST', json: {} }); toast(`Draft invoice for ${money(r.amount)} created`); openProject(p.id, 'tasks'); } catch (e) { toast(e.message, true); } });
  }
  function drawWork() {
    const d = pj.d, p = d.project, W = $('#pjWork');
    const svcOpts = Object.entries(d.services).map(([v, l]) => `<option value="${v}"${p.service === v ? ' selected' : ''}>${esc(l)}</option>`).join('');
    W.innerHTML = `<p><button class="linklike" id="pjBack">← All projects</button></p>
      <div class="card cphero"><div class="bimg">${ic('projects')}</div><div style="min-width:0;flex:1"><h1>${esc(p.name || p.number)} ${badge(p.status === 'In Progress' ? 'Active' : p.status)}</h1><div class="sub">${esc(p.number)} · ${custBtn(p, p.company || p.customer_name || '')} · ${esc(p.service_label || 'Service not set')}</div>
        <div class="cpmeta2"><div><span class="chip blue">${ic('pin')}</span><div><span>Site</span><b>${esc(p.site_address || '—')}</b></div></div><div><span class="chip blue">${ic('user')}</span><div><span>Project manager</span><b>${esc(p.manager || '—')}</b></div></div><div><span class="chip blue">${ic('cal')}</span><div><span>Planned</span><b>${p.start_date ? fmtDate(p.start_date) : '—'} – ${p.due_date ? fmtDate(p.due_date) : '—'}</b></div></div><div><span class="chip blue">${ic('clock')}</span><div><span>Actual</span><b>${p.actual_start ? fmtDate(p.actual_start) : 'not started'}${p.actual_end ? ' – ' + fmtDate(p.actual_end) : ''}</b></div></div></div></div>
        <div class="cpbtns">${custBtn(p, 'Customer profile', 'btn ghost')}<button class="btn" id="pjStatus">Status &amp; next steps</button><button class="btn ghost" id="pjEdit">Edit project</button>${['owner', 'manager'].includes(state.me && state.me.role) && !p.merged_into_id ? '<button class="btn ghost" id="pjMerge">Merge a duplicate here</button>' : ''}</div></div>
      <div class="fin2">${kt('check', 'blue', 'Progress', (p.progress || 0) + '%', 'from verified tasks')}${kt('contracts', 'purple', 'Contract value', money(p.contract_value), p.contract ? p.contract.signature_status || 'Not sent' : 'No contract')}${kt('reports', 'navy', 'Budget', money(p.budget), '')}${kt('money', 'teal', 'Actual cost', money(p.actual_cost), 'recorded')}${kt('check', 'green', 'Gross profit', p.actual_cost ? money(p.contract_value - p.actual_cost) : '—', p.actual_cost ? 'contract less costs, before billing' : 'no costs yet')}${kt('cal', 'amber', 'Open tasks', p.tasks_open, p.tasks_review ? `${p.tasks_review} to review` : '')}${kt('issues', 'red', 'Open issues', d.issues.filter(i => !['Resolved', 'Verified', 'Closed'].includes(i.status)).length, '')}</div>
      ${p.customer_id ? '' : `<div class="card" style="border-left:4px solid #d1382f"><b>No customer record is linked to this project yet.</b> Issues, inspections and documents attach to the customer record. <button class="btn small" id="pjLinkCust">Link customer</button></div>`}
      <div class="card" id="pjNextCard" style="margin:12px 0"><h2>Next action</h2>
        ${p.next_action_date ? `<p style="margin:4px 0"><b>Due ${esc(fmtDate(p.next_action_date))}</b> · ${esc(p.next_action_type || 'Other')}${p.next_action_owner ? ' · ' + esc(p.next_action_owner) : ' · nobody assigned'}${p.next_action_note ? '<br><span class="muted">' + esc(p.next_action_note) + '</span>' : ''}</p>
          <p style="margin:6px 0 0"><button class="btn small" id="pjNaDone" type="button">Complete</button> <button class="btn small ghost" id="pjNaClear" type="button">Clear</button></p>` : '<p class="muted" style="margin:0 0 8px">Nothing is set. Set a date and what to do, so the project is picked up.</p>'}
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px"><input type="date" id="pjNaDate" value="${esc(p.next_action_date || '')}" aria-label="Next action date"><select id="pjNaType" aria-label="Next action type">${['Call', 'Email', 'Visit', 'Site walk', 'Send proposal', 'Other'].map(t => `<option${(p.next_action_type || 'Other') === t ? ' selected' : ''}>${t}</option>`).join('')}</select><input id="pjNaOwner" value="${esc(p.next_action_owner || '')}" placeholder="Who (name or email)" aria-label="Next action owner" list="pjNaOwners"><datalist id="pjNaOwners"></datalist><input id="pjNaNote" value="${esc(p.next_action_note || '')}" placeholder="What to do" aria-label="Next action note" style="flex:1;min-width:180px"><button class="btn" id="pjNaSave" type="button">Save next action</button></div>
      </div>
      <div class="ctabs2 ctabs" role="tablist">${WTABS.map(([k, l, i]) => `<button role="tab" data-wt="${k}" class="${pj.wtab === k ? 'on' : ''}">${ic(i)}<span>${l}</span></button>`).join('')}</div><div id="pjBody"></div>`;
    $('#pjBack').onclick = () => { $('#pjWork').hidden = true; $('#pjList').hidden = false; loadProjects(); };
    // Next action: one date, one type, an owner and a note. Completing it asks what was done and keeps that in the log.
    api('/api/admin/users').then(j => { const dl = $('#pjNaOwners'); if (dl) dl.innerHTML = (j.users || []).map(u => `<option value="${esc(u.email)}"></option>`).join(''); }).catch(() => {});
    if ($('#pjNaSave')) $('#pjNaSave').onclick = async () => {
      const date = $('#pjNaDate').value;
      if (!date) return toast('Choose a date for the next action.', true);
      try { await api(`/api/admin/pm/projects/${p.id}/next-action`, { method: 'POST', json: { date, type: $('#pjNaType').value, owner: $('#pjNaOwner').value.trim(), note: $('#pjNaNote').value.trim() } }); toast('Next action saved'); openProject(p.id, pj.wtab); }
      catch (e) { toast(e.message, true); }
    };
    if ($('#pjNaDone')) $('#pjNaDone').onclick = () => openForm({ title: 'Complete this next action', sub: 'The note is kept in the project log.', defs: [{ name: 'note', label: 'What was done', type: 'textarea', wide: true }],
      submit: f => api(`/api/admin/pm/projects/${p.id}/next-action/complete`, { method: 'POST', json: { note: f.note } }),
      after: () => { toast('Next action completed'); openProject(p.id, pj.wtab); } });
    if ($('#pjNaClear')) $('#pjNaClear').onclick = async () => {
      if (!confirm('Clear the next action?')) return;
      try { await api(`/api/admin/pm/projects/${p.id}/next-action`, { method: 'DELETE' }); toast('Next action cleared'); openProject(p.id, pj.wtab); }
      catch (e) { toast(e.message, true); }
    };
    // Links the project to a customer record, created once from the project's own details. A link only, after the owner clicks.
    if ($('#pjLinkCust')) $('#pjLinkCust').onclick = () => openForm({ title: 'Link a customer to this project', sub: 'Creates the customer record once, from this project. After that, its issues, inspections and documents attach to the customer.',
      defs: [{ name: 'name', label: 'Contact name' }, { name: 'company', label: 'Company' }, { name: 'email', label: 'Email' }, { name: 'phone', label: 'Phone' }, { name: 'address', label: 'Address', wide: true }],
      values: { name: p.customer_name || '', company: p.company || '', address: p.site_address || '' },
      submit: async b => { const c = await api('/api/admin/customers', { method: 'POST', json: b }); await api('/api/admin/pm/projects/' + p.id, { method: 'PATCH', json: { customer_id: c.id } }); },
      after: () => { toast('Customer linked'); state.customers = []; openProject(p.id); } });
    $$('#pjWork [data-wt]').forEach(b => b.onclick = () => { pj.wtab = b.dataset.wt; drawWork(); });
    // Merge: this project is the one that keeps the history. Pick the duplicate, see what would move, then confirm.
    if ($('#pjMerge')) $('#pjMerge').onclick = async () => {
      const num = (await askText('Which duplicate project should merge into this one? Enter its project number, for example PJT-2026-1010.') || '').trim();
      if (!num) return;
      let all; try { all = (await api('/api/admin/pm/projects')).projects || []; } catch (e) { return toast(e.message, true); }
      const dup = all.find(x => String(x.number || '').toLowerCase() === num.toLowerCase());
      if (!dup) return toast('No project has that number.', true);
      if (dup.id === p.id) return toast('That is this project. Choose the duplicate.', true);
      let pv; try { pv = await api('/api/admin/pm/projects/' + dup.id + '/merge', { method: 'POST', json: { target_id: p.id, dry_run: true } }); } catch (e) { return toast(e.message, true); }
      const lines = pv.moves.length ? pv.moves.map(m => m.table + ': ' + m.rows).join('\n') : 'Nothing else is attached to it.';
      if (!confirm('Merge ' + dup.number + ' into ' + p.number + '?\n\nRecords that move:\n' + lines + '\n\n' + dup.number + ' will be archived and linked to ' + p.number + '. Its history shows on this project.')) return;
      try { await api('/api/admin/pm/projects/' + dup.id + '/merge', { method: 'POST', json: { target_id: p.id } }); toast(dup.number + ' merged into ' + p.number); openProject(p.id, pj.wtab); } catch (e) { toast(e.message, true); }
    };
    $('#pjEdit').onclick = () => openForm({ title: 'Edit project', defs: [{ name: 'name', label: 'Project name', wide: true }, { name: 'service', label: 'Cleaning service', type: 'select', options: [['', 'Not set'], ...Object.entries(d.services)] }, { name: 'manager', label: 'Project manager' }, { name: 'site_address', label: 'Site address', wide: true }, { name: 'start_date', label: 'Planned start', type: 'date' }, { name: 'due_date', label: 'Planned completion', type: 'date' }, { name: 'budget', label: 'Budget ($)' }, { name: 'frequency', label: 'Service frequency', type: 'select', options: [['', '—'], 'once', 'daily', 'weekly', 'biweekly', 'monthly'] }],
      values: p, submit: b => api('/api/admin/pm/projects/' + p.id, { method: 'PATCH', json: b }), after: () => { toast('Saved'); openProject(p.id); } });
    // Status moves by itself as the work is done. A person only puts the project on hold, resumes it, or archives it.
    $('#pjStatus').onclick = () => openForm({ title: 'Project status', sub: `Now: ${p.status}. It changes by itself as the work moves.${(p.status_next || []).length ? ' Next: ' + p.status_next.join('; ') + '.' : ''}`,
      defs: [{ name: 'status', label: 'Set by hand (optional)', type: 'select', options: [['', 'Nothing: let the work set the status'], ['On Hold', 'Put on hold'], ['Resume', 'Resume (the work sets the status again)'], ['Archived', 'Archive']] }, { name: 'reason', label: 'Reason (required for On Hold)', wide: true }],
      values: { status: '' }, submit: b => (b.status ? api(`/api/admin/pm/projects/${p.id}/status`, { method: 'POST', json: b }) : Promise.resolve({})), after: () => { toast('Status updated'); openProject(p.id); } });
    const B = $('#pjBody'), t = pj.wtab, act = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
    const reload = () => openProject(p.id);
    if (t === 'overview') {
      B.innerHTML = `<div class="ov3"><div><div class="card"><h2>${ic('check')} Readiness before dispatch</h2><ul class="rdy">${d.readiness.items.map(r => `<li><input type="checkbox" data-rk="${r.key}" ${r.by ? 'checked' : ''} aria-label="${esc(r.label)}"><span><b>${esc(r.label)}</b>${r.by ? `<small> · ${esc(r.by)} ${fmtWhen(r.at)}</small>` : ''}</span></li>`).join('')}</ul>
          <p class="muted">${p.contract ? `Contract: ${esc(p.contract.signature_status || 'Not sent')}` : 'No contract linked'}${p.contract_waiver ? ` · <b>Started without a signed contract:</b> ${esc(p.contract_waiver)}` : ''}</p>
          ${p.dispatch_approved_by ? `<p>✅ Dispatch approved by <b>${esc(p.dispatch_approved_by)}</b> ${fmtWhen(p.dispatch_approved_at)}</p>` : `<button class="btn" id="pjApprove">Approve dispatch</button>`}</div></div>
        <div><div class="card"><h2>${ic('cal')} Upcoming work</h2>${d.visits.filter(v => v.date >= todayISO()).slice(0, 5).map(v => `<p>${fmtDate(v.date)} · ${esc(v.title)} ${jobBadge(v)}</p>`).join('') || '<p class="muted">Nothing scheduled.</p>'}</div>
          <div class="card"><h2>${ic('home')} Property at the time of the bid</h2>${d.estimate && (d.estimate.property_type || d.estimate.dwelling_units || d.estimate.offices || d.estimate.office_rooms || d.estimate.rooms || d.estimate.bathrooms) ? `<dl class="stat"><dt>Type</dt><dd>${esc(d.estimate.property_type || 'Not stated')}</dd><dt>Dwelling units</dt><dd>${Number(d.estimate.dwelling_units || 0)}</dd><dt>Offices</dt><dd>${Number(d.estimate.offices || 0)}</dd><dt>Office rooms</dt><dd>${Number(d.estimate.office_rooms || 0)}</dd><dt>Rooms</dt><dd>${Number(d.estimate.rooms || 0)}</dd><dt>Bathrooms</dt><dd>${Number(d.estimate.bathrooms || 0)}</dd></dl>` : '<p class="muted">No property details on the bid.</p>'}</div>
          <div class="card"><h2>${ic('activity')} Latest updates</h2>${d.updates.slice(0, 4).map(u => `<p><b>${esc(u.kind)}</b> <small class="muted">${esc(u.author || '')} ${fmtWhen(u.created_at)}</small><br>${esc(u.body.slice(0, 200))}</p>`).join('') || '<p class="muted">No updates yet.</p>'}</div></div>
        <div><div class="card"><h2>${ic('check')} Completion</h2>${p.signoff_name ? `<p>Customer sign-off: <b>${esc(p.signoff_name)}</b>${p.signoff_title ? ', ' + esc(p.signoff_title) : ''} · ${fmtWhen(p.signoff_at)}</p>` : '<button class="btn ghost" id="pjSign">Record customer sign-off</button>'}
          ${p.status === 'Completed' ? `<p><button class="btn ghost" id="pjCert">Completion certificate (PDF)</button></p>${p.billing_invoice_id ? `<p>Billing draft: <button class="linklike" data-rec="invoices:${p.billing_invoice_id}">invoice #${p.billing_invoice_id}</button></p>` : '<p><button class="btn" id="pjBill">Hand off to billing</button></p>'}` : '<p class="muted">Complete all tasks and record sign-off to finish the project.</p>'}</div></div></div>`;
      $$('#pjBody [data-rk]').forEach(c => c.onchange = async () => { try { await api(`/api/admin/pm/projects/${p.id}/readiness`, { method: 'POST', json: { key: c.dataset.rk, confirmed: c.checked } }); reload(); } catch (e) { toast(e.message, true); c.checked = !c.checked; } });
      act('#pjApprove', async () => { try { await api(`/api/admin/pm/projects/${p.id}/approve-dispatch`, { method: 'POST' }); toast('Dispatch approved'); reload(); } catch (e) { toast(e.message, true); } });
      act('#pjSign', () => openForm({ title: 'Customer sign-off', defs: [{ name: 'name', label: 'Customer representative' }, { name: 'title', label: 'Title' }], submit: b => api(`/api/admin/pm/projects/${p.id}/signoff`, { method: 'POST', json: b }), after: () => { toast('Sign-off recorded'); reload(); } }));
      act('#pjCert', () => downloadFile({ name: `${p.number}-completion.pdf`, url: `/api/admin/pm/projects/${p.id}/certificate` }));
      act('#pjBill', async () => { try { const r = await api(`/api/admin/pm/projects/${p.id}/billing-handoff`, { method: 'POST' }); toast(`Draft invoice created for ${money(r.amount)} (not sent)`); reload(); } catch (e) { toast(e.message, true); } });
      bindOpeners(B);
    } else if (t === 'scope') {
      const e = d.estimate;
      B.innerHTML = `<div class="card"><h2>Contracted scope</h2>${e ? `<p class="muted">From approved proposal #${e.id} v${e.version || 1}${e.signer_name ? ` · accepted by ${esc(e.signer_name)}` : ''}</p><p style="white-space:pre-wrap">${esc(e.scope || '')}</p>${e.assumptions ? `<h3 class="secth">Assumptions</h3><p style="white-space:pre-wrap">${esc(e.assumptions)}</p>` : ''}${e.exclusions ? `<h3 class="secth">Exclusions</h3><p style="white-space:pre-wrap">${esc(e.exclusions)}</p>` : ''}<p><button class="linklike" data-est="${e.id}">Open the proposal</button></p>` : '<p class="muted">No approved proposal is linked to this project.</p>'}</div>`;
      bindOpeners(B);
    } else if (t === 'schedule') {
      B.innerHTML = `<div class="card"><h2>Schedule &amp; work orders</h2><form class="inl" id="woForm"><div><label>Frequency</label><select name="frequency">${['once', 'daily', 'weekly', 'biweekly', 'monthly'].map(f => `<option${(p.frequency || 'once') === f ? ' selected' : ''}>${f}</option>`).join('')}</select></div><div><label>First date</label><input type="date" name="start" value="${esc(p.start_date || todayISO())}"></div><div><label>How many</label><input name="count" value="4" inputmode="numeric"></div><div><label>Start time</label><input type="time" name="start_time" value="08:00"></div><div><label>End time</label><input type="time" name="end_time" value="16:00"></div><div><label>Crew / lead</label><input name="assigned_to" value="${esc(p.manager || '')}"></div><div class="wide"><button class="btn">Generate work orders</button> <small class="muted">${p.dispatch_approved_by ? 'They will be Scheduled.' : 'They stay Tentative until dispatch is approved.'}</small></div></form>
        ${rowsOr(d.visits.map(v => `<tr data-visit-row="${v.id}" style="cursor:pointer" title="Open this job to pick its units"><td>${fmtDate(v.date)}</td><td>${esc(v.start_time || '')}–${esc(v.end_time || '')}</td><td>${esc(v.title)}</td><td>${esc(v.type)}</td><td>${v.crew_now && v.crew_now.length ? esc(v.crew_now.join(', ')) : '<span class="muted">No crew on this job yet</span>'}</td><td>${badge(v.status)}</td><td>${unitsNowCell(v.units_now)}<small class="muted">Open the job to add units</small></td></tr>`), ['Date', 'Time', 'Work', 'Type', 'Crew on the job', 'Status', 'Units (who is on each)'], 'Nothing scheduled yet.')}</div>`;
      B.querySelectorAll('[data-visit-row]').forEach(tr => tr.onclick = () => openJob(Number(tr.dataset.visitRow)));
      $('#woForm').onsubmit = async ev => { ev.preventDefault(); if (ev.target.dataset.busy) return; ev.target.dataset.busy = '1'; try { const r = await api(`/api/admin/pm/projects/${p.id}/work-orders`, { method: 'POST', json: formObj(ev.target) }); toast(`${r.created} work order(s) created (${r.status})`); reload(); } catch (e) { toast(e.message, true); } finally { delete ev.target.dataset.busy; } };
    } else if (t === 'crew') {
      const crew = [...new Set([p.manager, ...d.tasks.map(x => x.assigned_to), ...d.visits.map(v => v.assigned_to)].filter(Boolean))];
      B.innerHTML = `<div class="card"><h2>Crew &amp; staffing</h2>${crew.length ? '<ul class="mini">' + crew.map(c => `<li><span class="avs"><i>${initials(c)}</i>${esc(c)}</span></li>`).join('') + '</ul>' : '<p class="muted">No one assigned yet. Assign a manager, task owners or work-order crews.</p>'}<p class="muted">Employee availability, shifts and time tracking are part of Scheduling &amp; Dispatch.</p></div>`;
    } else if (t === 'units') {
      loadProjectUnits(p, B);
    } else if (t === 'tasks') {
      const by = {}; d.tasks.forEach(x => (by[x.phase || 'Other'] = by[x.phase || 'Other'] || []).push(x));
      B.innerHTML = `<div class="card"><h2>Tasks &amp; milestones</h2><p class="muted">Progress = verified tasks (full weight) + done tasks (half weight). Someone other than the person who did the work verifies it.</p>
        ${!d.tasks.length ? `<form class="inl" id="planForm"><div><label>Work plan for</label><select name="service">${svcOpts}</select></div><div class="wide"><button class="btn">Create work plan</button></div></form>` : ''}
        ${Object.entries(by).map(([ph, ts]) => `<h3 class="secth">${esc(ph)}</h3>${ts.map(x => `<div class="tk ${x.approved ? '' : 'review'}"><span style="flex:1"><b>${esc(x.title)}</b> <span class="w">weight ${x.weight}${x.assigned_to ? ' · ' + esc(x.assigned_to) : ''}${x.due_date ? ' · due ' + fmtDate(x.due_date) : ''}${x.source === 'ai' ? ' · AI suggestion' : ''}</span>${x.verified_by ? `<small class="muted"><br>verified by ${esc(x.verified_by)} ${fmtWhen(x.verified_at)}</small>` : x.done_by ? `<small class="muted"><br>done by ${esc(x.done_by)} ${fmtWhen(x.done_at)}</small>` : ''}</span>
          ${!x.approved ? `<button class="btn small" data-ta="${x.id}">Accept</button>` : x.status === 'Open' ? `<button class="btn small" data-ts="${x.id}" data-to="Done">Mark done</button>` : x.status === 'Done' ? `<button class="btn small" data-ts="${x.id}" data-to="Verified">Verify</button> <button class="btn small ghost" data-ts="${x.id}" data-to="Open">Reopen</button>` : '<span class="badge green">Verified</span>'}</div>`).join('')}`).join('')}
        <form class="inl" id="tkForm"><div class="wide"><label>New task</label><input name="title" required></div><div><label>Phase</label><select name="phase">${['Planning', 'Execution', 'Quality', 'Acceptance'].map(x => `<option>${x}</option>`).join('')}</select></div><div><label>Weight</label><input name="weight" value="5" inputmode="numeric"></div><div><label>Due</label><input type="date" name="due_date"></div><div><label>Assigned to</label><input name="assigned_to"></div><div class="wide"><button class="btn">Add task</button></div></form></div>`;
      loadMilestones(p, B); act('#planForm', null); if ($('#planForm')) $('#planForm').onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/pm/projects/${p.id}/plan`, { method: 'POST', json: formObj(ev.target) }); toast('Work plan created'); reload(); } catch (e) { toast(e.message, true); } };
      $('#tkForm').onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/pm/projects/${p.id}/tasks`, { method: 'POST', json: formObj(ev.target) }); toast('Task added'); reload(); } catch (e) { toast(e.message, true); } };
      $$('#pjBody [data-ts]').forEach(b => b.onclick = async () => { try { await api('/api/admin/pm/tasks/' + b.dataset.ts, { method: 'PATCH', json: { status: b.dataset.to } }); reload(); } catch (e) { toast(e.message, true); } });
      $$('#pjBody [data-ta]').forEach(b => b.onclick = async () => { try { await api('/api/admin/pm/tasks/' + b.dataset.ta, { method: 'PATCH', json: { approved: true } }); reload(); } catch (e) { toast(e.message, true); } });
    } else if (t === 'documents' || t === 'photos') {
      const docs = d.documents.filter(x => t === 'photos' ? x.kind === 'Photos' : x.kind !== 'Photos');
      B.innerHTML = `<div class="card"><h2>${t === 'photos' ? 'Photos &amp; evidence' : 'Documents &amp; drawings'}</h2><button class="btn" id="pjUp">Upload</button>${rowsOr(docs.map(x => `<tr><td><button class="linklike" data-dl="${x.id}">${esc(x.title)}</button></td><td>${esc(x.kind)}</td><td>${esc(x.revision || '—')}</td><td>${fmtDate(x.created_at)}</td></tr>`), ['File', 'Type', 'Rev', 'Uploaded'], t === 'photos' ? 'No photos yet. Upload before-and-after photos as evidence.' : 'No documents yet.')}</div>`;
      $('#pjUp').onclick = () => uploadDocs({ project_id: p.id, customer_id: p.customer_id || '', kind: t === 'photos' ? 'Photos' : 'Drawings' });
      $$('#pjBody [data-dl]').forEach(b => b.onclick = () => { const x = d.documents.find(y => y.id === Number(b.dataset.dl)); downloadFile({ name: x.file_name || x.title, url: x.file_url }); });
    } else if (t === 'site') {
      const si = d.site, F = [['contact', 'Site contact (name / phone)'], ['hours', 'Working hours'], ['access', 'Access instructions (gate, keys, codes)'], ['parking', 'Parking & staging'], ['safety', 'Safety requirements (PPE, orientation)'], ['utilities', 'Water / power / disposal']];
      B.innerHTML = `<div class="card"><h2>Site information</h2><p class="muted">Internal only. Crews see this on their work orders.</p><form class="ig" id="siteForm">${F.map(([k, l]) => `<div class="wide"><label>${l}</label><textarea name="${k}" rows="2">${esc(si[k] || '')}</textarea></div>`).join('')}<div class="wide"><button class="btn">Save site information</button></div></form></div>`;
      $('#siteForm').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/admin/pm/projects/' + p.id, { method: 'PATCH', json: { site_info: formObj(ev.target) } }); toast('Site information saved'); reload(); } catch (e) { toast(e.message, true); } };
    } else if (t === 'quality') {
      B.innerHTML = `<div class="card"><h2>Quality inspections</h2>${rowsOr(d.inspections.map(x => `<tr class="click" data-pinsp="${x.id}"><td>${fmtDate(x.date)}</td><td>${esc(x.area)}</td><td>${esc(x.inspector || '—')}</td><td>${x.score == null ? '—' : x.score + '%'}</td><td>${x.passed == null ? '<span class="badge">Not recorded</span>' : x.passed ? '<span class="badge green">Passed</span>' : '<span class="badge red">Failed</span>'}</td></tr>`), ['Date', 'Area', 'Inspector', 'Score', 'Result'], 'No inspections yet.')}<button class="btn" id="pjNewInsp">New inspection</button> <button class="btn ghost" id="pjInsp">All inspections</button></div>`;
      $('#pjInsp').onclick = () => go('quality');
      // A row opens the inspection in Quality, where its checklist is marked and signed.
      $$('#pjBody [data-pinsp]').forEach(row => row.onclick = async () => { const id = Number(row.dataset.pinsp); go('quality'); await new Promise(r => setTimeout(r, 400)); try { await showInspection(id); } catch (e) { toast(e.message, true); } });
      // The inspection opens on this project and its customer; the checklist is the only thing to choose.
      $('#pjNewInsp').onclick = async () => {
        let tpls = []; try { tpls = (await api('/api/admin/qc/templates')).templates || []; } catch (e) { return toast(e.message, true); }
        openForm({ title: 'New quality inspection', sub: `For ${p.name || p.number}${p.customer_id ? '' : '. Link a customer to this project first so the inspection is on their record.'}`,
          defs: [{ name: 'template_id', label: 'Checklist', type: 'select', options: [['', 'Choose a checklist'], ...tpls.map(x => [x.id, x.name])] }, { name: 'area', label: 'Area inspected', wide: true }, { name: 'date', label: 'Date', type: 'date' }, { name: 'inspector', label: 'Inspector' }],
          values: { area: p.name || p.number, date: new Date().toISOString().slice(0, 10) },
          submit: b => api('/api/admin/qc/inspections', { method: 'POST', json: { ...b, project_id: p.id, customer_id: p.customer_id || null } }),
          after: () => { toast('Inspection started'); reload(); } });
      };
    } else if (t === 'issues') {
      B.innerHTML = `<div class="card"><h2>Issues &amp; risks</h2>${rowsOr(d.issues.map(i => `<tr class="click" data-iss="${i.id}"><td>${esc(i.title)}</td><td>${esc(i.type)}</td><td>${badge(i.priority)}</td><td>${badge(i.status)}</td><td>${i.due_date ? fmtDate(i.due_date) : '—'}</td></tr>`), ['Item', 'Type', 'Priority', 'Status', 'Due'], 'No issues linked to this project.')}<button class="btn" id="pjIss">Create issue</button></div>`;
      $('#pjIss').onclick = () => openIssue(null, { id: p.customer_id || '', project_id: p.id });
      $$('#pjBody [data-iss]').forEach(r => r.onclick = () => openIssue({ id: Number(r.dataset.iss) }, null));
    } else if (t === 'costs') {
      B.innerHTML = `<div class="card"><h2>Costs &amp; budget</h2><dl class="stat"><dt>Budget</dt><dd>${money(p.budget)}</dd><dt>Actual cost (recorded)</dt><dd>${money(p.actual_cost)}</dd><dt>Variance</dt><dd style="color:${p.budget && p.actual_cost > p.budget ? '#d1382f' : 'inherit'}">${p.budget ? money(p.budget - p.actual_cost) : '—'}</dd>${Object.entries(p.cost_by).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${money(v)}</dd>`).join('')}</dl>
        <form class="inl" id="costForm"><div><label>Category</label><select name="category">${(d.cost_categories || []).map(c => `<option>${c}</option>`).join('')}</select></div><div><label>Amount ($)</label><input name="amount" inputmode="decimal" required></div><div><label>Date</label><input type="date" name="cost_date" value="${todayISO()}"></div><div><label>Vendor</label><input name="vendor" placeholder="Who you bought it from"></div><div><label>Task</label><select name="task_id"><option value="">Whole project</option>${(d.tasks || []).map(x => `<option value="${x.id}">${esc(x.title)}</option>`).join('')}</select></div><div class="wide"><label>Description</label><input name="description"></div><div class="wide"><button class="btn">Record cost</button></div></form>
        ${rowsOr(d.costs.map(c => `<tr><td>${fmtDate(c.cost_date)}</td><td>${esc(c.category)}</td><td>${esc(c.description || '')}</td><td class="num">${money(c.amount)}</td><td>${esc(c.entered_by || '')}</td></tr>`), ['Date', 'Category', 'Description', 'Amount', 'Entered by'], 'No costs recorded yet. Actual profit appears once real costs are entered.')}</div>`;
      $('#costForm').onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/pm/projects/${p.id}/costs`, { method: 'POST', json: formObj(ev.target) }); toast('Cost recorded'); reload(); } catch (e) { toast(e.message, true); } };
    } else if (t === 'comms') {
      B.innerHTML = `<div class="card"><h2>Updates &amp; customer communications</h2><form class="inl" id="upForm"><div><label>Type</label><select name="kind"><option>Update</option><option>Customer communication</option><option>Site note</option><option>Risk</option></select></div><div class="wide"><label>Note</label><textarea name="body" rows="3" required></textarea></div><div class="wide"><button class="btn">Log update</button></div></form>
        <ul class="tl">${d.updates.map(u => `<li><span class="ty">${esc(u.kind)}</span> <small class="muted">${esc(u.author || '')} · ${fmtWhen(u.created_at)}</small><br>${esc(u.body)}</li>`).join('') || '<p class="muted">No updates yet.</p>'}</ul></div>`;
      $('#upForm').onsubmit = async ev => { ev.preventDefault(); try { await api(`/api/admin/pm/projects/${p.id}/updates`, { method: 'POST', json: formObj(ev.target) }); toast('Logged'); reload(); } catch (e) { toast(e.message, true); } };
    } else if (t === 'messages') {
      // Every crew and office message tied to this project's jobs, so the project history shows what was said and when.
      const msgs = d.messages || [];
      B.innerHTML = `<div class="card"><h2>Messages on this project</h2><p class="muted">Messages between the crew and the office about this project's jobs, oldest first. Crew send them from a job in their Messages screen; the office replies from Crew messages.</p>
        <ul class="tl">${msgs.map(m => `<li><span class="ty">${m.sender_role === 'crew' ? 'Crew' : m.sender_role === 'customer' ? 'Customer' : 'Office'}</span> <small class="muted">${esc(m.employee_name || '')}${m.visit_title ? ' · Job: ' + esc(m.visit_title) : ''} · ${fmtWhen(m.created_at)}</small><br>${esc(m.body)}</li>`).join('') || '<p class="muted">No messages on this project yet.</p>'}</ul></div>
        <div class="card"><h2>Message the crew</h2>${(d.project_crew || []).length ? `<form class="inl" id="pjMsgForm"><div><label>Crew member</label><select name="employee_id">${d.project_crew.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div><div><label>About job</label><select name="visit_id"><option value="">Project (no job)</option>${(d.visits || []).map(v => `<option value="${v.id}">${esc(fmtDate(v.date))} · ${esc(v.title)}</option>`).join('')}</select></div><div class="wide"><label>Message</label><textarea name="body" rows="3" required></textarea></div><div class="wide"><button class="btn">Send</button></div></form>` : '<p class="muted">Assign crew to a job on this project to message them here.</p>'}</div>`;
      const pmf = B.querySelector('#pjMsgForm');
      if (pmf) pmf.onsubmit = async ev => {
        ev.preventDefault(); const f = formObj(ev.target);
        try { const x = await api(`/api/admin/crew-messages/${f.employee_id}`, { method: 'POST', json: { body: f.body, visit_id: f.visit_id || null, project_id: p.id } }); toast(x.reached ? 'Sent by ' + x.reached : 'Saved. Could not reach them by email or text.', !x.reached); reload(); }
        catch (e) { toast(e.message, true); }
      };
    } else if (t === 'contract') {
      B.innerHTML = `<div class="card"><h2>Contract</h2>${p.contract ? `<dl class="stat"><dt>Contract</dt><dd><button class="linklike" data-rec="contracts:${p.contract.id}">${esc(p.contract.title || 'Contract #' + p.contract.id)}</button></dd><dt>Value</dt><dd>${money(p.contract.value)}</dd><dt>Signature</dt><dd>${badge(p.contract.signature_status || 'Not sent')}</dd><dt>Status</dt><dd>${badge(p.contract.status)}</dd></dl>` : '<p class="muted">No contract linked.</p>'}
        <h3 class="secth">Invoices</h3>${d.invoices.some(i => i.status === 'Draft') ? '<p class="muted">Draft invoices are not counted in billed, collected or outstanding totals until they are sent.</p>' : ''}${rowsOr(d.invoices.map(i => `<tr class="click" data-rec="invoices:${i.id}"><td>${esc(i.invoice_number || '#' + i.id)}</td><td class="num">${money(i.amount)}</td><td class="num">${money(i.paid_amount)}</td><td>${badge(i.status)}</td></tr>`), ['Invoice', 'Amount', 'Paid', 'Status'], 'No invoices yet.')}</div><div id="coBox"></div>`;
      bindOpeners(B);
      if (p.contract) loadChangeOrders(p, B);
    } else if (t === 'activity') {
      B.innerHTML = `<div class="card"><h2>Activity history</h2><div class="activity">${renderActivity(d.activity) || '<p class="empty">No activity yet.</p>'}</div></div>`;
    }
  }

  // ---------- Cleaning scopes ----------
  const scopeState = { items: [], categories: {}, pricing: {} };
  ['#scopeSearch', '#scopeCat', '#scopeShow'].forEach(sel => $(sel).addEventListener('input', () => renderScopes()));
  // ---------- Website photos & video (Website view) ----------
  const webState = { items: [] };
  const WEB_ACCEPT = '.jpg,.jpeg,.png,.webp,.mp4,.mov,.webm,.m4v';
  const webMedia = i => i.kind === 'video'
    ? `<video src="${esc(safeSrc(i.url))}" muted preload="metadata" style="width:110px;height:70px;object-fit:cover;border-radius:8px;background:#10263e"></video>`
    : `<img src="${esc(safeSrc(i.url))}" alt="" loading="lazy" style="width:110px;height:70px;object-fit:cover;border-radius:8px">`;
  // Sends a form as multipart (a file is optional on edits). Empty values are left out.
  async function webSend(method, url, body) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(body || {})) {
      if (k === 'file') { if (v && v.length) fd.append('file', v[0]); }
      else if (v !== undefined && v !== null) fd.append(k, typeof v === 'boolean' ? String(v) : v);
    }
    return api(url, { method, body: fd });
  }
  async function loadWebsite() {
    const r = await api('/api/admin/site-media'); webState.items = r.items || [];
    const gallery = webState.items.filter(i => i.slot === 'gallery'), hero = webState.items.find(i => i.slot === 'hero_video');
    $('#webKpis').innerHTML = kt('documents', 'navy', 'Photos & videos', gallery.length, 'in the gallery')
      + kt('check', 'green', 'Shown on the website', gallery.filter(i => i.visible).length, 'visible to visitors')
      + kt('documents', 'blue', 'Page video', hero ? (hero.visible ? 'Shown' : 'Hidden') : 'Built-in', hero ? hero.title : 'the default video');
    renderWebsite();
  }
  function renderWebsite() {
    const hero = webState.items.find(i => i.slot === 'hero_video');
    $('#webHero').innerHTML = `<div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">${hero ? webMedia(hero) : ''}<div style="flex:1;min-width:200px"><h2 style="margin:0 0 4px">Page video</h2><p class="hint" style="margin:0">${hero ? esc(hero.title) + (hero.visible ? '' : ' · hidden') : 'The built-in video is showing on the Projects page.'}</p></div><div class="headact"><button class="btn ghost" id="webHeroReplace">${hero ? 'Replace video' : 'Upload a video'}</button>${hero && hero.file ? '<button class="btn ghost" id="webHeroReset">Use built-in video</button>' : ''}</div></div>`;
    const rows = webState.items.filter(i => i.slot === 'gallery');
    $('#webRows').innerHTML = rows.map((i, n) => `<tr>
      <td>${webMedia(i)}</td>
      <td><b>${esc(i.title)}</b>${i.alt ? `<br><small class="muted">${esc(i.alt)}</small>` : ''}</td>
      <td>${esc(i.location || '—')}</td>
      <td>${i.kind === 'video' ? 'Video' : 'Photo'}</td>
      <td>${i.visible ? '<span class="chip green">Shown</span>' : '<span class="chip">Hidden</span>'}</td>
      <td style="white-space:nowrap"><button class="btn ghost small" data-wmove="-1" data-id="${i.id}" ${n === 0 ? 'disabled' : ''} aria-label="Move up">↑</button> <button class="btn ghost small" data-wmove="1" data-id="${i.id}" ${n === rows.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button></td>
      <td style="white-space:nowrap"><button class="btn ghost small" data-wedit="${i.id}">Edit</button> <button class="btn ghost small" data-wvis="${i.id}">${i.visible ? 'Hide' : 'Show'}</button> <button class="btn small danger" data-wdel="${i.id}">Delete</button></td>
    </tr>`).join('') || '<tr><td colspan="7" class="muted">No photos yet. Use “Add photo or video”.</td></tr>';
    $('#webAdd').onclick = () => openForm({
      title: 'Add a photo or video', sub: 'It appears on the Projects page once saved.',
      defs: [
        { name: 'file', label: 'Photo or video', type: 'file', single: true, accept: WEB_ACCEPT, wide: true, hint: 'JPG, PNG or WEBP photo, or MP4, MOV or WEBM video, up to 200 MB. Choose one file.' },
        { name: 'title', label: 'Title', type: 'text', hint: 'Short name shown under the photo.' },
        { name: 'location', label: 'Location (optional)', type: 'text', hint: 'Only if you want it shown, for example “Des Moines, Iowa”.' },
        { name: 'alt', label: 'Description for screen readers', type: 'text', hint: 'What is in the picture, in a few words.' }
      ],
      submit: body => webSend('POST', '/api/admin/site-media', body),
      after: () => { toast('Added to the website'); loadWebsite(); }
    });
    $('#webHeroReplace').onclick = () => openForm({
      title: hero ? 'Replace the page video' : 'Upload the page video', sub: 'Plays at the top of the Projects page.',
      defs: [
        { name: 'file', label: 'Video', type: 'file', single: true, accept: '.mp4,.mov,.webm,.m4v', wide: true, hint: 'MP4, MOV or WEBM, up to 200 MB. Choose one file.' },
        { name: 'title', label: 'Title', type: 'text', value: hero ? hero.title : 'Page video' }
      ],
      submit: body => webSend('POST', '/api/admin/site-media', { ...body, slot: 'hero_video' }),
      after: () => { toast('Page video updated'); loadWebsite(); }
    });
    if ($('#webHeroReset')) $('#webHeroReset').onclick = async () => {
      if (!confirm('Remove the uploaded video and show the built-in video again?')) return;
      try { await api(`/api/admin/site-media/${hero.id}`, { method: 'DELETE' }); toast('Built-in video restored'); loadWebsite(); } catch (e) { toast(e.message, true); }
    };
    $$('#webRows [data-wedit]').forEach(b => b.onclick = () => {
      const i = webState.items.find(x => x.id === Number(b.dataset.wedit));
      openForm({
        title: 'Edit photo or video', sub: i.title,
        defs: [
          { name: 'title', label: 'Title', type: 'text' },
          { name: 'location', label: 'Location (optional)', type: 'text' },
          { name: 'alt', label: 'Description for screen readers', type: 'text' },
          { name: 'file', label: 'Replace the photo or video (optional)', type: 'file', single: true, accept: WEB_ACCEPT, wide: true, hint: 'Leave empty to keep the current file.' }
        ],
        values: { title: i.title, location: i.location, alt: i.alt },
        submit: body => webSend('PATCH', `/api/admin/site-media/${i.id}`, body),
        after: () => { toast('Saved'); loadWebsite(); }
      });
    });
    $$('#webRows [data-wvis]').forEach(b => b.onclick = async () => {
      const i = webState.items.find(x => x.id === Number(b.dataset.wvis));
      try { await webSend('PATCH', `/api/admin/site-media/${i.id}`, { visible: !i.visible }); toast(i.visible ? 'Hidden from the website' : 'Shown on the website'); loadWebsite(); } catch (e) { toast(e.message, true); }
    });
    $$('#webRows [data-wmove]').forEach(b => b.onclick = async () => {
      const ids = rows.map(x => x.id), at = ids.indexOf(Number(b.dataset.id)), to = at + Number(b.dataset.wmove);
      if (to < 0 || to >= ids.length) return;
      [ids[at], ids[to]] = [ids[to], ids[at]];
      try { await api('/api/admin/site-media/reorder', { method: 'POST', json: { ids } }); loadWebsite(); } catch (e) { toast(e.message, true); }
    });
    $$('#webRows [data-wdel]').forEach(b => b.onclick = async () => {
      const i = webState.items.find(x => x.id === Number(b.dataset.wdel));
      if (!confirm(`Remove “${i.title}” from the website?`)) return;
      try { await api(`/api/admin/site-media/${i.id}`, { method: 'DELETE' }); toast('Removed'); loadWebsite(); } catch (e) { toast(e.message, true); }
    });
  }

  async function loadScopes() {
    const r = await api('/api/admin/scopes');
    Object.assign(scopeState, { items: r.items || [], categories: r.categories || {}, pricing: r.pricing || {} });
    const cur = $('#scopeCat').value;
    $('#scopeCat').innerHTML = '<option value="">All categories</option>' + Object.entries(scopeState.categories).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('');
    $('#scopeCat').value = cur;
    const n = r.summary ? r.summary.needs_rates : 0;
    { const act = scopeState.items.filter(i => !i.archived && i.active !== 0), byCat = k => act.filter(i => i.category === k).length, ic4 = { construction: ['projects', 'blue'], multifamily: ['customers', 'purple'], janitorial: ['check', 'green'], specialty: ['scopes', 'teal'] };
      $('#scopeKpis').innerHTML = kt('scopes', 'navy', 'Active scope items', act.length, `${Object.keys(scopeState.categories).length} categories`) + Object.entries(scopeState.categories).slice(0, 4).map(([k, v]) => kt(...(ic4[k] || ['scopes', 'blue']), v, byCat(k), '')).join('') + kt('issues', n ? 'red' : 'green', 'Need a price', n, n ? 'estimates skip these' : 'all priced'); }
    $('#navScopes').hidden = !n; $('#navScopes').textContent = n;
    $('#scopeNote').className = n ? 'msg err' : 'msg';
    $('#scopeNote').textContent = n ? `${n} of ${r.summary.total} active items have no price yet. Estimates can only use items that have a price.` : '';
    renderScopes();
  }
  const qty = v => v == null ? '—' : Number(v).toLocaleString();
  function renderScopes() {
    const q = $('#scopeSearch').value.trim().toLowerCase(), cat = $('#scopeCat').value, show = $('#scopeShow').value;
    const rows = scopeState.items.filter(i => (!cat || i.category === cat)
      && (show === 'archived' ? !i.active : i.active && (show !== 'missing' || i.missing.length))
      && (!q || [i.name, i.description, i.unit, i.included, i.exclusions].join(' ').toLowerCase().includes(q)));
    $('#scopeRows').innerHTML = rows.length ? rows.map(i => `<tr class="click" data-scope="${i.id}"><td><b>${esc(i.name)}</b><small>${esc(i.frequency || '')}</small></td><td>${esc(scopeState.categories[i.category] || i.category)}</td><td>${esc(i.unit)}</td><td class="num">${qty(i.production_rate)}</td><td class="num">${qty(i.crew_size)}</td><td class="num">${i.pricing_method === 'hourly' ? 'Hourly' : i.unit_price == null ? '—' : money(i.unit_price) + ' / ' + esc(i.unit)}</td><td>${!i.active ? badge('Archived') : i.missing.length ? `<span class="badge amber" title="Missing: ${esc(i.missing.join(', '))}">Needs rates</span>` : badge('Ready')}</td></tr>`).join('')
      : `<tr><td class="emptyrow" colspan="7">No scope items match.</td></tr>`;
    $$('[data-scope]').forEach(r => r.onclick = () => openScope(scopeState.items.find(i => i.id === Number(r.dataset.scope))));
  }
  $('#scopeAdd').addEventListener('click', () => openScope(null));
  $('#scopeImport').addEventListener('click', async () => {
    if (!confirm('Load the Bright Clean price book (construction per-SF phases, hourly extra work, apartment units, hallways and add-ons)? Items you already priced keep your price.')) return;
    try { const r = await api('/api/admin/scopes/import-pricebook', { method: 'POST' }); toast(`Price book: ${r.created} added, ${r.filled} prices filled, ${r.kept} kept`); loadScopes(); }
    catch (err) { toast(err.message, true); }
  });
  function openScope(it) {
    const isNew = !it;
    it = it || { category: $('#scopeCat').value || 'construction', name: '', unit: '', pricing_method: 'per_unit', active: 1 };
    const v = k => esc(it[k] == null ? '' : it[k]);
    const opts = (obj, sel) => Object.entries(obj).map(([k, l]) => `<option value="${esc(k)}"${k === sel ? ' selected' : ''}>${esc(l)}</option>`).join('');
    const ta = (id, name, label, ph) => `<div class="f wide"><label for="${id}">${label}</label><textarea id="${id}" name="${name}" placeholder="${ph || ''}">${v(name)}</textarea></div>`;
    openDrawer({
      title: isNew ? 'New scope item' : it.name,
      sub: isNew ? '' : `${scopeState.categories[it.category] || ''} · updated ${fmtDate(it.updated_at)}`,
      body: `<form id="scopeForm" class="grid" novalidate>
          <div class="f"><label for="sc1">Category</label><select id="sc1" name="category">${opts(scopeState.categories, it.category)}</select></div>
          <div class="f"><label for="sc2">Name</label><input id="sc2" name="name" value="${v('name')}" required></div>
          <div class="f"><label for="sc3">Measurement unit</label><input id="sc3" name="unit" value="${v('unit')}" placeholder="SF, Each, Unit, Fixture, Hour" required></div>
          <div class="f"><label for="sc4">Frequency</label><input id="sc4" name="frequency" value="${v('frequency')}" placeholder="Once, Daily, Per turn"></div>
          <div class="f"><label for="sc5">Production rate (units per labor hour, optional)</label><input id="sc5" name="production_rate" inputmode="decimal" value="${v('production_rate')}" placeholder="Your rate"></div>
          <div class="f"><label for="sc6">Typical crew size (optional)</label><input id="sc6" name="crew_size" inputmode="decimal" value="${v('crew_size')}"></div>
          <div class="f"><label for="sc7">Pricing method</label><select id="sc7" name="pricing_method">${opts(scopeState.pricing, it.pricing_method)}</select></div>
          <div class="f"><label for="sc8">Price per unit ($)</label><input id="sc8" name="unit_price" inputmode="decimal" value="${v('unit_price')}" placeholder="Leave blank for hourly"></div>
          ${ta('sc9', 'description', 'Description')}
          ${ta('sc10', 'included', 'Included work')}
          ${ta('sc11', 'exclusions', 'Exclusions')}
          ${ta('sc12', 'quality_standard', 'Quality standard')}
          ${ta('sc13', 'labor_notes', 'Labor requirements', 'Skills, supervision, shift')}
          <div class="f"><label for="sc14">Equipment</label><input id="sc14" name="equipment" value="${v('equipment')}"></div>
          <div class="f"><label for="sc15">Materials</label><input id="sc15" name="materials" value="${v('materials')}"></div>
        </form><p class="msg" id="scopeMsg" role="status"></p>`,
      footer: `<button class="btn" id="sSave">${isNew ? 'Add item' : 'Save'}</button>${isNew ? '' : `<span class="grow"></span>${it.active ? '<button class="btn danger" id="sArch">Archive</button>' : '<button class="btn ghost" id="sRestore">Restore</button>'}`}`
    });
    const fail = err => { $('#scopeMsg').className = 'msg err'; $('#scopeMsg').textContent = err.message; };
    $('#sSave').onclick = async () => {
      const body = formObj($('#scopeForm'));
      try {
        if (isNew) await api('/api/admin/scopes', { method: 'POST', json: body });
        else await api('/api/admin/scopes/' + it.id, { method: 'PATCH', json: body });
        toast(isNew ? 'Scope item added' : 'Saved'); closeDrawer(); loadScopes();
      } catch (err) { fail(err); }
    };
    if (!isNew && it.active) $('#sArch').onclick = async () => {
      if (!confirm('Archive this scope item? It will no longer be offered on new estimates. Past estimates are not changed.')) return;
      try { await api('/api/admin/scopes/' + it.id, { method: 'DELETE' }); toast('Archived'); closeDrawer(); loadScopes(); } catch (err) { fail(err); }
    };
    if (!isNew && !it.active) $('#sRestore').onclick = async () => {
      try { await api('/api/admin/scopes/' + it.id, { method: 'PATCH', json: { active: true } }); toast('Restored'); closeDrawer(); loadScopes(); } catch (err) { fail(err); }
    };
  }

  // ---------- Drawer ----------
  let lastFocus = null;
  // An invoice's history: who did what, its send status, and whether the company W-9 goes with it.
  async function showInvoiceHistory(id) {
    let d, w9;
    try { d = await api(`/api/admin/invoices/${id}/activity`); } catch (e) { return toast(e.message, true); }
    try { w9 = await api('/api/admin/company/w9'); } catch { w9 = { on_file: false }; }
    const inv = d.invoice;
    const canOverride = !!state.me && ['owner', 'manager'].includes(state.me.role);
    const sent = inv.sent_at ? `Sent ${esc(fmtWhen(inv.sent_at))} to ${esc(inv.sent_to || '—')}${inv.send_count > 1 ? ` (${inv.send_count} times)` : ''}` : 'Not sent yet';
    const review = inv.reviewed_by ? `Reviewed by ${esc(inv.reviewed_by)}${inv.reviewed_at ? ' · ' + esc(fmtWhen(inv.reviewed_at)) : ''}` : 'Not reviewed yet';
    const others = inv.recipients ? inv.recipients.split(/\n|,/).map(x => x.trim()).filter(Boolean).map(esc).join(', ') : '';
    openDrawer({
      title: inv.number,
      sub: esc(inv.status),
      body: `<p><b>Send status:</b> ${sent}</p>
        <p><b>Review:</b> ${review}</p>
        <p><b>Also copied to:</b> ${others || 'No other billing emails'}</p>
        <p><b>W-9:</b> ${w9.on_file ? 'On file. It goes out with every invoice email.' : '<span class="badge red">Not on file. Sending is blocked until it is uploaded in Settings.</span>'}</p>
        ${canOverride && inv.status === 'Draft' && !inv.sent_at ? `<h3 class="secth">Owner override</h3>
        <p class="muted">Change this draft's figures. A reason is required and is kept in the history. The review is cleared, so it must be reviewed again before it is sent.</p>
        <form id="ovForm" class="inl">
          <div><label>Amount before tax ($)</label><input name="amount" type="number" step="0.01" min="0" value="${Number(inv.amount).toFixed(2)}"></div>
          <div><label>Sales tax ($)</label><input name="tax_amount" type="number" step="0.01" min="0" value="${Number(inv.tax_amount).toFixed(2)}"></div>
          <div><label>Due date</label><input name="due_date" type="date" value="${esc(inv.due_date)}"></div>
          <div class="wide"><label>Lines (one per line: service | amount)</label><textarea name="lines" rows="5">${esc(inv.lines.map(l => `${l.service} | ${Number(l.amount).toFixed(2)}`).join('\n'))}</textarea></div>
          <div class="wide"><label>Reason (required)</label><input name="reason" required maxlength="500" placeholder="Why the figures change"></div>
          <div class="wide"><button class="btn" type="submit">Save override</button></div>
        </form>` : ''}
        ${canOverride && inv.status !== 'Void' ? `<div style="margin:10px 0"><button class="btn ghost danger" id="voidInv" type="button">Void this invoice</button> <small class="muted">Owner or manager. The reason is kept on the history.</small></div>` : ''}
        <h3 class="secth">Activity (${d.activity.length})</h3>
        ${d.activity.length ? '<ul class="tl">' + d.activity.map(a => `<li><small class="muted">${esc(fmtWhen(a.created_at))} · ${esc(a.actor || '')}</small><br><b>${esc(a.action)}</b>${a.details ? ' — ' + esc(a.details) : ''}</li>`).join('') + '</ul>' : '<p class="muted">Nothing recorded yet.</p>'}`,
      footer: '<button class="btn ghost" data-close>Close</button>',
    });
    const vb = document.querySelector('#drawerRoot #voidInv');
    if (vb) vb.onclick = async () => {
      const reason = (await askText('Why is this invoice being voided? The reason is kept on the history.') || '').trim();
      if (!reason) return toast('Give a reason to void the invoice.', true);
      if (!confirm('Void ' + inv.number + '? Customers keep the record, but the invoice no longer counts as owed. This cannot be undone from here.')) return;
      try {
        await api(`/api/admin/invoices/${id}`, { method: 'PATCH', json: { status: 'void', void_reason: reason } });
        toast(inv.number + ' voided');
        showInvoiceHistory(id);
      } catch (e) { toast(e.message, true); }
    };
    const ov = document.querySelector('#drawerRoot #ovForm');
    if (ov) ov.onsubmit = async ev => {
      ev.preventDefault();
      const f = ov.elements;
      const lines = f.lines.value.split('\n').map(x => x.trim()).filter(Boolean).map(x => { const [service, amt] = x.split('|').map(s => (s || '').trim()); return { service: service || 'Service', amount: Number(amt) }; });
      if (lines.some(l => !Number.isFinite(l.amount))) return toast('Every line needs an amount after the | sign.', true);
      try {
        const out = await api(`/api/admin/invoices/${id}/override`, { method: 'POST', json: { amount: f.amount.value, tax_amount: f.tax_amount.value, due_date: f.due_date.value, line_items: lines, reason: f.reason.value.trim() } });
        toast(out.changed && out.changed.length ? 'Override saved: ' + out.changed.join('; ') : 'Override saved');
        showInvoiceHistory(id);
      } catch (e) { toast(e.message, true); }
    };
  }
  function openDrawer({ title, sub, body, footer }) {
    lastFocus = document.activeElement;
    $('#drawerRoot').innerHTML = `<div class="scrim" data-close></div>
      <div class="drawer" role="dialog" aria-modal="true" aria-labelledby="dTitle">
        <header><div><h2 id="dTitle">${esc(title)}</h2>${sub ? `<p>${esc(sub)}</p>` : ''}</div><button class="x" data-close aria-label="Close">×</button></header>
        <div class="body">${body}</div>
        ${footer ? `<footer>${footer}</footer>` : ''}
      </div>`;
    $$('#drawerRoot [data-close]').forEach(el => el.onclick = closeDrawer);
    const first = $('#drawerRoot .body input, #drawerRoot .body select, #drawerRoot .body textarea, #drawerRoot .x');
    if (first) first.focus();
  }
  function closeDrawer() {
    $('#drawerRoot').innerHTML = '';
    if (lastFocus && document.body.contains(lastFocus)) lastFocus.focus();
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#drawerRoot').innerHTML) closeDrawer(); });

  // ---------- Boot ----------
  // ---- Sortable, paginated tables (every list table: table.t). Applied automatically, re-applied after re-renders. ----
  const PAGE = 50;
  const cellVal = td => { const t = (td ? td.textContent : '').trim(); const n = t.replace(/[$,%\s]/g, ''); if (/^-?\d+(\.\d+)?$/.test(n)) return { k: 0, v: Number(n) }; const d = Date.parse(t.replace(/·.*$/, '')); if (!isNaN(d) && /\d{4}|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(t)) return { k: 1, v: d }; return { k: 2, v: t.toLowerCase() }; };
  function sortBody(tb, col, dir) { const rows = [...tb.rows]; rows.sort((a, b) => { const x = cellVal(a.cells[col]), y = cellVal(b.cells[col]); const r = x.k !== y.k ? x.k - y.k : (x.v < y.v ? -1 : x.v > y.v ? 1 : 0); return r * dir; }); if (rows.some((r, i) => tb.rows[i] !== r)) rows.forEach(r => tb.appendChild(r)); }
  function pageBody(tbl) {
    const tb = tbl.tBodies[0]; if (!tb) return; const rows = [...tb.rows].filter(r => r.cells.length > 1), limit = Number(tbl.dataset.limit || PAGE);
    rows.forEach((r, i) => { r.hidden = i >= limit; });
    let f = tbl.parentElement.querySelector(':scope > .tblmore'); if (rows.length <= limit) { if (f) f.remove(); return; }
    if (!f) { f = document.createElement('div'); f.className = 'tblmore'; f.style.cssText = 'padding:8px 4px;font-size:13px;color:#5b6b7d'; tbl.after(f); }
    f.innerHTML = `Showing ${limit} of ${rows.length} · <a href="#" data-more>Show ${Math.min(PAGE, rows.length - limit)} more</a> · <a href="#" data-all>Show all</a>`;
    f.querySelector('[data-more]').onclick = ev => { ev.preventDefault(); tbl.dataset.limit = limit + PAGE; pageBody(tbl); };
    f.querySelector('[data-all]').onclick = ev => { ev.preventDefault(); tbl.dataset.limit = rows.length; pageBody(tbl); };
  }
  function enhanceTable(tbl) {
    try { if (!tbl.tHead || !tbl.tHead.rows[0] || !tbl.tBodies[0]) return; enhanceTable2(tbl); } catch (e) { console.warn('table enhance skipped:', e.message); }
  }
  function enhanceTable2(tbl) {
    if (!tbl.dataset.enh) { tbl.dataset.enh = '1';
      // One delegated listener: keeps working when the page rebuilds its header row.
      tbl.addEventListener('click', ev => { const th = ev.target.closest && ev.target.closest('thead th'); if (!th || !tbl.contains(th) || !th.textContent.trim()) return;
        const cells = [...th.parentElement.cells], i = cells.indexOf(th), dir = tbl.dataset.scol === String(i) && tbl.dataset.sdir === '1' ? -1 : 1; tbl.dataset.scol = i; tbl.dataset.sdir = dir;
        cells.forEach(h => { h.setAttribute('aria-sort', 'none'); const m = h.querySelector('.sortm'); if (m) m.remove(); });
        th.setAttribute('aria-sort', dir === 1 ? 'ascending' : 'descending'); th.insertAdjacentHTML('beforeend', `<span class="sortm" style="font-size:10px"> ${dir === 1 ? '▲' : '▼'}</span>`);
        sortBody(tbl.tBodies[0], i, dir); pageBody(tbl); if (tbl.__obs) tbl.__obs.takeRecords(); });
      tbl.__obs = new MutationObserver(() => { if (tbl.dataset.scol) sortBody(tbl.tBodies[0], Number(tbl.dataset.scol), Number(tbl.dataset.sdir)); delete tbl.dataset.limit; pageBody(tbl); tbl.__obs.takeRecords(); });
      tbl.__obs.observe(tbl.tBodies[0], { childList: true });
    }
    pageBody(tbl);
  }
  const enhanceAll = root => (root || document).querySelectorAll('table.t').forEach(enhanceTable);
  new MutationObserver(muts => { const seen = new Set(); for (const m of muts) { const host = m.target && m.target.closest ? m.target.closest('table.t') : null; if (host) seen.add(host); for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches && n.matches('table.t')) seen.add(n); else if (n.querySelectorAll) n.querySelectorAll('table.t').forEach(t => seen.add(t)); } } seen.forEach(t => { if (!t.dataset.enh) enhanceTable(t); }); }).observe(document.body, { childList: true, subtree: true });
  enhanceAll();
  probeSession().then(ok => { if (ok) { initPhone(); startLiveCard(); loadPrefs().then(() => { const cc = prefs.command_center || {}, cf = prefs.calls_filters || {}; if (cc.days && $('#ccDays') && [...$('#ccDays').options].some(o => o.value === String(cc.days))) $('#ccDays').value = String(cc.days); if ($('#callFollow')) $('#callFollow').checked = !!cf.follow; if ($('#callVm')) $('#callVm').checked = !!cf.vm; }).finally(() => { start(); setTimeout(connectLive, 800); }); } else signOut(); });
})();

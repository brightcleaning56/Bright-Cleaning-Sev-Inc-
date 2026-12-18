(() => {
  // /crew/<token> is the personal link; /crew is the sign-in page. A signed-in crew member uses the token 'me'.
  const rawToken = location.pathname.split('/').pop(), $ = s => document.querySelector(s);
  // /crew.html (the bare page) opens the same phone and PIN sign-in as /crew, instead of reading "crew.html" as a token.
  const SIGNIN = rawToken === 'crew' || rawToken === 'crew.html' || rawToken === '';
  const token = SIGNIN ? 'me' : rawToken;
  const SESSION_KEY = 'bc_crew_session';
  const session = () => { try { return localStorage.getItem(SESSION_KEY) || ''; } catch { return ''; } };
  // The sign-in is an HttpOnly cookie the server sets, so this page never holds the session token; requests send it by themselves.
  const authHdr = () => ({});
  // A token an older version stored in this browser is removed; only a marker is kept now.
  if (session() && session() !== '1') { try { localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ } }
  const KEY_DAY = 'bc_crew_day_' + token, KEY_Q = 'bc_crew_queue_' + token, KEY_OV = 'bc_crew_overlay_' + token;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const say = (t, good) => { $('#msg').innerHTML = t ? `<div class="msg ${good ? 'good' : 'err'}">${esc(t)}</div>` : ''; if (t) scrollTo(0, 0); };
  const fmt = d => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const hm = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const todayStr = () => { const t = new Date(); return [t.getFullYear(), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0')].join('-'); };
  const addDaysStr = (s, n) => { const t = new Date(s + 'T12:00:00'); t.setDate(t.getDate() + n); return [t.getFullYear(), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0')].join('-'); };
  const greet = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };

  // Phone storage: today's jobs, the queue of changes waiting to send, and what the phone has already changed locally.
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked or full: the page still works online */ } },
  };
  const queue = () => store.get(KEY_Q, []);
  const overlay = () => store.get(KEY_OV, {});
  const newId = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2));

  // Network failures are TypeError in browsers; a server answer (even an error) is never treated as offline.
  const isOffline = e => e instanceof TypeError;
  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { ...authHdr(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(j.error || 'Something went wrong'); err.status = r.status; throw err; }
    return j;
  }
  async function get(url) { const r = await fetch(url, { cache: 'no-store', headers: authHdr() }); const j = await r.json().catch(() => ({})); if (!r.ok) { const err = new Error(j.error || 'Something went wrong'); err.status = r.status; throw err; } return j; }

  // Sign-in page: phone or email and a PIN. A session lasts until the crew member signs out.
  function showSignIn() {
    $('#who').textContent = 'Sign in';
    $('#sub').textContent = '';
    document.querySelector('nav.tabs').hidden = true;
    $('#v-jobs').innerHTML = '<form id="crewLogin" class="card" style="padding:16px"><p class="muted">Sign in with the phone number or email your supervisor has on file, and your PIN.</p>' +
      '<label style="display:block;margin:8px 0">Phone or email<input id="crewUser" autocomplete="username" required style="display:block;width:100%;font-size:16px;padding:10px;margin-top:4px"></label>' +
      '<label style="display:block;margin:8px 0">PIN<input id="crewPin" inputmode="numeric" autocomplete="current-password" required style="display:block;width:100%;font-size:16px;padding:10px;margin-top:4px"></label>' +
      '<button type="submit" class="btn" style="width:100%;padding:12px;margin-top:8px">Sign in</button></form>';
    $('#crewLogin').onsubmit = async ev => {
      ev.preventDefault();
      const login = $('#crewUser').value.trim(), pin = $('#crewPin').value.trim();
      try {
        const r = await fetch('/api/crew/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login, pin }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'Sign-in failed');
        try { localStorage.setItem(SESSION_KEY, '1'); } catch { /* storage blocked: the cookie still signs in */ }
        location.reload();
      } catch (e) { say(e.message); }
    };
  }
  if (token === 'me' && !session()) { showSignIn(); return; }
  if (token === 'me') {
    const out = document.createElement('button');
    out.type = 'button'; out.className = 'btn ghost'; out.textContent = 'Sign out'; out.style.cssText = 'margin-left:12px;flex:0 0 auto;min-height:40px';
    // Unsent changes stay with the person who made them: sign out only once they are sent. Then nothing is left for the next person on this phone.
    out.onclick = () => { if (queue().length) { say('Some changes are not sent yet. Connect to send them, then sign out.'); return; } try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(KEY_DAY); localStorage.removeItem(KEY_OV); } catch { /* storage blocked */ } fetch('/api/crew/logout', { method: 'POST' }).catch(() => {}).finally(() => location.reload()); };
    document.querySelector('header .who').appendChild(out);
  }

  let d = null, offlineAt = null, flushing = false;
  let view = 'jobs', sub = 'today';

  // Photos taken with no signal are kept on the phone (IndexedDB) and sent when it is back
  let photosWaiting = 0;
  function openPhotos() {
    return new Promise((res, rej) => {
      if (!window.indexedDB) return rej(new Error('This phone cannot keep photos offline.'));
      const r = indexedDB.open('bc-crew-photos', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('photos', { autoIncrement: true });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  function queuePhotos(items) {
    return openPhotos().then(db => new Promise((res, rej) => {
      const tx = db.transaction('photos', 'readwrite'); items.forEach(x => tx.objectStore('photos').add(x));
      tx.oncomplete = () => { db.close(); res(); }; tx.onerror = () => { db.close(); rej(tx.error); };
    }));
  }
  function pendingPhotos() {
    return openPhotos().then(db => new Promise((res, rej) => {
      const tx = db.transaction('photos', 'readonly'), items = [];
      tx.objectStore('photos').openCursor().onsuccess = e => { const c = e.target.result; if (c) { items.push({ key: c.key, ...c.value }); c.continue(); } };
      tx.oncomplete = () => { db.close(); res(items); }; tx.onerror = () => { db.close(); rej(tx.error); };
    }));
  }
  function removePhoto(key) {
    return openPhotos().then(db => new Promise((res, rej) => {
      const tx = db.transaction('photos', 'readwrite'); tx.objectStore('photos').delete(key);
      tx.oncomplete = () => { db.close(); res(); }; tx.onerror = () => { db.close(); rej(tx.error); };
    }));
  }
  let flushingPhotos = false;
  async function flushPhotos() {
    if (flushingPhotos || !navigator.onLine) return;
    flushingPhotos = true; let sent = 0;
    try {
      const items = await pendingPhotos().catch(() => []);
      for (const it of items) {
        try {
          const fd = new FormData(); fd.append('stage', it.stage); if (it.unit_id) { fd.append('unit_id', String(it.unit_id)); fd.append('area', it.area || ''); } fd.append('photos', it.blob, it.name || 'photo.jpg');
          const r = await fetch(`/api/crew/${it.token}/jobs/${it.visitId}/photos`, { method: 'POST', headers: authHdr(), body: fd });
          if (!r.ok) {
            // A server or sign-in problem: keep the photo and try again later. A refusal (closed job, unit already sent, job not yours): drop it and say why.
            if (r.status === 401 || r.status >= 500) continue;
            const j = await r.json().catch(() => ({}));
            await removePhoto(it.key); say(`A photo could not be uploaded: ${j.error || 'the office refused it'}`);
            continue;
          }
          await removePhoto(it.key); sent++;
        } catch { break; } // still no signal: stop and try later
      }
    } finally { flushingPhotos = false; }
    photosWaiting = (await pendingPhotos().catch(() => [])).length;
    if (sent) say(`${sent} photo(s) from this phone uploaded.`, true);
    banner();
  }

  function banner() {
    const el = $('#net'); if (!el) return;
    const waiting = queue().length;
    const parts = [];
    if (offlineAt) parts.push(`Offline: showing jobs as of ${hm(offlineAt)}.`);
    if (waiting) parts.push(`${waiting} change${waiting === 1 ? '' : 's'} waiting to send.`);
    if (photosWaiting) parts.push(`${photosWaiting} photo${photosWaiting === 1 ? '' : 's'} waiting to upload.`);
    el.hidden = !parts.length; el.textContent = parts.join(' ');
  }

  // Sends queued changes in the order they were made. A change the server refuses is dropped and the reason is shown.
  async function flush() {
    let lastRefusal = '';
    if (flushing) return lastRefusal; flushing = true;
    try {
      while (queue().length) {
        const item = queue()[0];
        try { await post(item.url, item.body); }
        catch (e) {
          // No signal, a server error, or a sign-in or link that is not valid right now: keep the change and try again later.
          // Only no signal, a server error or an expired sign-in are retried. A refusal (for example the job was unassigned) is dropped, so it cannot block the changes behind it.
          if (isOffline(e) || !e.status || e.status >= 500 || e.status === 401) { say('Some changes are waiting to be sent. They will send when the connection is back.'); break; }
          lastRefusal = e.message;
          say(`Could not send one change: ${e.message}`);
        }
        store.set(KEY_Q, queue().slice(1));
      }
    } finally { flushing = false; }
    if (!queue().length) store.set(KEY_OV, {});
    banner();
    return lastRefusal;
  }

  function queueChange(visitId, action, body) {
    // device_at is when the crew member acted on this phone; the server uses it as the time of the action, even if the change syncs later.
    const at = Date.now();
    const item = { id: newId(), url: `/api/crew/${token}/jobs/${visitId}/${action}`, body: { ...(body || {}), client_id: newId(), device_at: new Date(at).toISOString() }, action, visitId, at };
    const q = queue(); q.push(item); store.set(KEY_Q, q);
    const ov = overlay(), o = ov[visitId] || {};
    if (action === 'checklist') o.checklist = { ...(o.checklist || {}), [body.index]: !!body.done };
    else if (action === 'onmyway') o.onmyway = true; // only a flag: it must not change the job's status
    else o.status = action === 'checkin' ? 'checkin' : action === 'checkout' ? 'checkout' : 'complete';
    ov[visitId] = o; store.set(KEY_OV, ov);
    return item;
  }

  // What the phone should show for one job: finished, in progress, or waiting to send.
  function currentSpot() {
    return new Promise(res => {
      if (!navigator.geolocation) return res({});
      navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }), () => res({}), { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 });
    });
  }
  function fmtMins(m) { m = Math.max(0, Math.round(m || 0)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; }
  function jobState(j, ov, q) {
    const o = ov[j.id] || {};
    const pending = q.some(x => x.visitId === j.id);
    const serverIn = !!(d.clocked_in && d.clocked_in.visit_id === j.id);
    const inHere = o.status === 'checkin' ? true : o.status === 'checkout' || o.status === 'complete' ? false : serverIn;
    const done = o.status === 'complete' || j.status === 'Done';
    return { o, pending, inHere, done };
  }

  // One job: the big actions first, then photos, then the details (scope, access, checklist) tucked under "Job details".
  // The unfinished jobs in the order the crew should reach them: today and later first (earliest first), then the overdue ones (most recent first).
  // So an old job from weeks back never takes the home screen ahead of today's work.
  function nextUpList(all, today) {
    const open = all.filter(x => !x.done && x.j.status !== 'Cancelled');
    const when = x => x.j.date + (x.j.start_time || '');
    const ahead = open.filter(x => x.j.date >= today).sort((a, b) => when(a).localeCompare(when(b)));
    const behind = open.filter(x => x.j.date < today).sort((a, b) => when(b).localeCompare(when(a)));
    return [...ahead, ...behind];
  }

  function jobCard(j, st, featured) {
    const { o, pending, inHere, done } = st;
    const rv = j.review_status || null; // null, Submitted, Approved or Returned
    const checked = i => (o.checklist && o.checklist[i] !== undefined) ? o.checklist[i] : !!j.checklist[i].done;
    const label = done ? 'Completed' : inHere ? 'In progress' : j.status;
    const stripe = done ? 'done' : inHere ? 'live' : '';
    const uc = j.unit_counts || {}, total = uc.total || 0, pctU = uc.percent || 0, pctW = uc.work_percent != null ? uc.work_percent : pctU;
    const detailOpen = !!featured || openJobId === j.id;
    const elsewhere = !!(d.clocked_in && d.clocked_in.visit_id !== j.id); // checked in to a different job
    return `<div class="card job ${stripe}" data-id="${j.id}">
      <div class="hero-job"><div class="hero-img"><b>${total}</b><span>${total === 1 ? 'unit' : 'units'}</span></div><div class="hero-body">
      <div class="jtop"><h2>${esc(j.title)}</h2><span class="pill ${done ? 'done' : ''}">${esc(label)}</span></div>
      <div class="chips"><span class="chip">${esc(fmt(j.date))} · ${esc(j.start_time || '')}${j.end_time ? '–' + esc(j.end_time) : ''}</span><span class="chip">Crew ${(j.crew || []).length}</span>${total ? `<span class="chip">Approved ${uc.approved || 0} of ${total}</span>` : ''}</div>
      <div class="meta">${esc(j.address || 'Address not set yet')}</div>
      ${(j.units || []).length ? `<div class="meta" style="font-size:15px;color:#0f172a"><b>Units to clean:</b> ${j.units.map(u => esc(u.unit_number) + (u.area || u.room ? ' (' + esc([u.area, u.room].filter(Boolean).join(', ')) + ')' : '')).join(', ')}</div>` : ''}
      ${total ? `<div class="pbar"><span>Job progress</span><div class="track"><i style="width:${pctW}%"></i></div><b>${pctW}%</b></div>` : ''}
      </div></div>
      ${j.on_site_minutes || inHere ? `<div class="meta">Time on site: ${esc(fmtMins(j.on_site_minutes || 0))}${j.break_minutes ? ' · breaks ' + esc(fmtMins(j.break_minutes)) : ''}${j.on_break ? ' · on break' : ''}</div>` : ''}
      ${j.unit_counts && j.unit_counts.total ? `<div class="meta">Units ${j.unit_counts.total} · Not started ${j.unit_counts.not_started} · In progress ${j.unit_counts.in_progress} · With office ${j.unit_counts.with_office} · Sent back ${j.unit_counts.sent_back} · Approved ${j.unit_counts.approved} (${j.unit_counts.percent}%)</div>` : ''}
      ${detailOpen ? '' : `<div class="links"><button class="primary" type="button" data-open-job="${j.id}">Open job</button></div>`}
      <div class="tags">${pending ? '<span class="pill">Waiting to send</span>' : ''}${j.dispatched ? '' : '<span class="pill">Upcoming · office confirms</span>'}</div>
      ${done ? '' : `${rv === 'Returned' ? `<div class="msg err">Sent back by the office: ${esc(j.review_note || 'see the office')}. Fix it, then submit again.</div>` : ''}
      <div class="actions">
        ${inHere ? '<button class="ghost big" data-a="checkout">Check out<small>End job</small></button>' : (elsewhere ? '<button class="ghost big" disabled>Check in<small>Check out of your other job first</small></button>' : '<button class="ok big" data-a="checkin">Check in<small>Start job</small></button>')}
        ${inHere ? `<button class="ghost big" data-a="break">${j.on_break ? 'End break' : 'Start break'}<small>${j.on_break ? 'Back to work' : 'Pause the clock'}</small></button>` : ''}
        <button class="ghost big" type="button" data-contact-office>Contact office<small>Message the office</small></button>${inHere ? '' : (j.on_my_way_at || o.onmyway) ? '<button class="ghost big" disabled>On the way<small>Client told</small></button>' : '<button class="ghost big" data-a="onmyway">On my way<small>Tell the client</small></button>'}
        ${rv === 'Submitted' ? '<button class="ghost big" disabled>Waiting for approval<small>Office is reviewing</small></button>'
          : rv === 'Approved' ? '<button class="ok big" data-a="complete">Mark complete<small>Job approved</small></button>'
          : '<button class="ok big" data-a="submit">Submit for review<small>Checklist and photos</small></button>'}
      </div>`}
      <div class="photos" ${(j.units || []).length ? 'hidden' : ''}><b>Photos</b>
        <label class="btn ghost ph-up">Before<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-ph="Before"></label>
        <label class="btn ghost ph-up">During<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-ph="During"></label>
        <label class="btn ghost ph-up">After<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-ph="After"></label>
      </div>
      ${unitsSection(j, done)}
      <div class="photos"><b>Job notes</b><span class="muted">Saved on this job for the office to read at review</span></div>
      ${(j.notes || []).length ? (j.notes || []).slice(-5).map(n => `<div class="bubble me"><small>${esc(new Date(n.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</small>${esc(n.body)}</div>`).join('') : '<p class="muted">No notes yet. Say what was done here, or anything that happened.</p>'}
      <textarea rows="2" placeholder="What was done, or anything that happened here" data-note-text aria-label="Job note"></textarea>
      <div class="links"><button class="ghost" type="button" data-note-send>Add note to job</button></div>
            <div class="links">${j.address ? `<a class="btn ghost" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(j.address)}">Directions</a>` : ''}</div>
      <details><summary>Job details</summary>
        ${j.instructions ? `<div class="sec">Instructions</div><div>${esc(j.instructions)}</div>` : ''}${j.rooms ? `<div class="sec">Rooms and areas</div><div style="white-space:pre-wrap">${esc(j.rooms)}</div>` : ''}${j.customer_requests ? `<div class="sec">Customer requests</div><div style="white-space:pre-wrap">${esc(j.customer_requests)}</div>` : ''}${j.equipment ? `<div class="sec">Equipment &amp; supplies</div><div>${esc(j.equipment)}</div>` : ''}
        <div class="sec">Site access</div><div>${esc(j.access || '—')}${j.site_contact ? '<br>Contact: ' + esc(j.site_contact) : ''}</div>${j.safety ? `<div class="sec">Safety</div><div>${esc(j.safety)}</div>` : ''}
        <div class="muted" style="margin-top:6px">Crew: ${esc(j.crew.join(', '))}</div>
        ${j.checklist.length && !(j.units || []).length ? `<div class="sec">Checklist</div><ul class="check">${j.checklist.map((c, i) => `<li><input type="checkbox" data-ck="${i}" ${checked(i) ? 'checked' : ''} ${done ? 'disabled' : ''} aria-label="${esc(c.text || c.title || '')}"><span>${esc(c.text || c.title || '')}</span></li>`).join('')}</ul>` : ''}
        <div class="row"><label style="display:block;width:100%"><span class="muted">What kind of incident?</span><select data-inc-cat><option>Safety</option><option>Damage / incident</option><option>Equipment</option><option>Customer request</option><option>Other</option></select></label><button class="danger" data-a="incident">Report an incident</button></div>
      </details>
    </div>`;
  }

  function render() {
    const ov = overlay(), q = queue(), today = todayStr();
    $('#who').textContent = d.employee.name;
    $('#av').textContent = String(d.employee.name || '').split(' ').map(w => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
    const clockedIn = d.clocked_in ? hm(d.clocked_in.since) : null;
    $('#sub').textContent = d.employee.role || '';
    document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === view));
    ['jobs', 'schedule', 'units', 'checklist', 'photos', 'notes', 'team', 'history', 'incidents', 'messages', 'profile'].forEach(v => { const el = $('#v-' + v); if (el) el.hidden = v !== view; });

    const all = d.jobs.map(j => ({ j, ...jobState(j, ov, q) }));
    const sameDay = all.filter(x => x.j.date === today);
    const todays = all.filter(x => x.j.date === today || (x.j.date < today && !x.done));
    const upcoming = all.filter(x => x.j.date > today && !x.done);
    const completed = all.filter(x => x.done);
    const doneToday = sameDay.filter(x => x.done).length;
    const pct = sameDay.length ? Math.round(doneToday / sameDay.length * 100) : 0;
    const remaining = todays.filter(x => !x.done).length;
    const inNow = all.filter(x => x.inHere).length;
    const first = String(d.employee.name || '').split(' ')[0];
    const list = openJobId ? all.filter(x => x.j.id === openJobId) : ({ today: todays, upcoming, completed }[sub] || todays);
    const emptyText = { today: 'No jobs for today.', upcoming: 'No upcoming jobs yet.', completed: 'No completed jobs yet.' }[sub];
    // Next stop: the next job that is not finished, with the time the client expects the crew
    const nextOne = nextUpList(all, today)[0];
    const nextStop = nextOne ? `<div class="card job live"><small class="muted">Next stop</small><h2>${esc(nextOne.j.title)}</h2><div class="meta">${esc(fmt(nextOne.j.date))}${nextOne.j.start_time ? ' · ' + esc(nextOne.j.start_time) : ''} · ${esc(nextOne.j.address || 'Address not set yet')}</div>${nextOne.j.start_time ? `<div class="muted">The client expects the crew at ${esc(nextOne.j.start_time)}. They can follow your arrival on their tracking page.</div>` : ''}${(nextOne.j.on_my_way_at || (nextOne.o && nextOne.o.onmyway)) ? '<div class="msg good">You have told the client you are on the way.</div>' : ''}${nextOne.j.address ? `<div class="links"><a class="btn ghost" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(nextOne.j.address)}">Directions</a></div>` : ''}</div>` : '';

    if (view === 'jobs') {
      // Home opens on today's job, full screen (as in the markup). Other jobs are listed below it.
      const nextUp = nextUpList(all, today);
      const todayFeatured = nextUp[0] || null;
      const featured = openJobId ? (all.find(x => x.j.id === openJobId) || null) : todayFeatured;
      const clockedRow = d.clocked_in ? (all.find(x => x.j.id === d.clocked_in.visit_id) || null) : null;
      const showClocked = !!clockedRow && (!featured || featured.j.id !== clockedRow.j.id);
      if (openJobId && !featured) openJobId = null; // the job is no longer on the list: back to the list
      const others = all.filter(x => (!featured || x.j.id !== featured.j.id) && (!clockedRow || x.j.id !== clockedRow.j.id));
      $('#v-jobs').innerHTML = `
        ${showClocked ? `<h3 class="day">You are checked in here</h3><div class="jobscreen">${jobCard(clockedRow.j, clockedRow, true)}</div>` : ''}
        ${openJobId ? '<button type="button" class="ghost backlink" data-back-jobs>&larr; All jobs</button>' : ''}
        ${featured ? `<div class="jobscreen">${jobCard(featured.j, featured, true)}</div>` : ''}
        ${!featured && !d.jobs.length ? '<div class="card"><b>No dispatched jobs this week.</b><p class="muted">Your supervisor will send jobs here once they are dispatched.</p></div>' : ''}
        ${!featured && d.jobs.length && !openJobId ? '<div class="card"><b>No job left for today.</b><p class="muted">Jobs you open from the list below.</p></div>' : ''}
        ${others.length ? '<h3 class="day">All your jobs</h3>' + others.map(x => `<div class="card otherjob"><div class="jtop"><div><b>${esc(x.j.title)}</b><div class="meta">${esc(fmt(x.j.date))} · ${esc(x.j.start_time || '')}${x.j.address ? ' · ' + esc(x.j.address) : ''}</div></div><span class="pill${x.done ? ' done' : ''}">${esc(x.done ? 'Done' : x.j.status === 'Cancelled' ? 'Cancelled' : x.j.dispatched ? x.j.status : 'Upcoming')}</span></div><div class="links"><button class="primary" type="button" data-open-job="${x.j.id}">Open job</button></div></div>`).join('') : ''}
      `;
      $('#v-jobs').querySelectorAll('[data-open-job]').forEach(b => b.onclick = () => { openJobId = Number(b.dataset.openJob); render(); scrollTo(0, 0); });
      const back = $('#v-jobs').querySelector('[data-back-jobs]');
      if (back) back.onclick = () => { openJobId = null; render(); scrollTo(0, 0); };
    }

    if (view === 'schedule') {
      const days = [0, 1, 2, 3, 4, 5, 6].map(n => addDaysStr(today, n));
      $('#v-schedule').innerHTML = `<h1 style="font-size:22px;margin:4px 0 10px">Next 7 days</h1>` + days.map(day => {
        const rows = all.filter(x => x.j.date === day);
        return `<h3 class="day">${esc(fmt(day))}${day === today ? ' · Today' : ''}</h3>` + (rows.length ? rows.map(x => `<div class="card row-job"><b>${esc(x.j.start_time || 'Any time')}${x.j.end_time ? '–' + esc(x.j.end_time) : ''}</b> · ${esc(x.j.title)}<div class="meta">${esc(x.j.address || 'Address not set yet')}</div><div class="meta">Crew: ${esc(x.j.crew.join(', '))}</div></div>`).join('') : '<p class="muted" style="margin:0 0 6px">No jobs</p>');
      }).join('');
    }

    if (view === 'units') { $('#v-units').innerHTML = unitsTabHtml(all); bindUnitsTab(); }

    // Checklist, Notes and Team tabs: about the next unfinished job (read-only here; work is done on the job screen)
    const nextJobRow = () => all.filter(x => !x.done && x.j.status !== 'Cancelled').sort((a, b) => (a.j.date + (a.j.start_time || '')).localeCompare(b.j.date + (b.j.start_time || '')))[0] || null;
    const sectionHead = t => `<h1 style="font-size:22px;margin:4px 0 10px">${t}</h1>`;
    if (view === 'checklist') {
      const j = (nextJobRow() || {}).j;
      $('#v-checklist').innerHTML = sectionHead('Checklist') + (!j ? '<div class="card"><b>No job to check.</b></div>' : `
        <div class="card"><b>${esc(j.title)}</b><div class="meta">${esc(j.address || '')}</div></div>
        ${(j.units || []).length
          ? j.units.map(u => `<div class="card"><div class="jtop"><div><b>Unit ${esc(u.unit_number)}</b><div class="meta">Checklist ${u.progress.checklist_total - u.progress.checklist_open}/${u.progress.checklist_total} · Before ${reqDone(u, 'Before')}/4 · After ${reqDone(u, 'After')}/4</div></div><span class="pill">${esc(u.display_status || unitStatus(u.status))}</span></div></div>`).join('') + '<p class="muted">To work on a unit, open it from Units.</p>'
          : ((j.checklist || []).length ? `<div class="card"><ul class="check">${j.checklist.map(c => `<li><input type="checkbox" disabled ${c.done ? 'checked' : ''}><span>${esc(c.text || c.title || '')}</span></li>`).join('')}</ul><p class="muted">Tick items under Job details on the job screen.</p></div>` : '<div class="card"><b>No checklist on this job.</b></div>')}`);
    }
    if (view === 'notes') {
      const j = (nextJobRow() || {}).j;
      $('#v-notes').innerHTML = sectionHead('Notes') + (!j ? '<div class="card"><b>No job to note.</b></div>' : `<div class="card"><b>${esc(j.title)}</b><p class="muted">Notes saved on this job for the office to read at review.</p>${(j.notes || []).length ? j.notes.slice(-10).map(n => `<div class="bubble me"><small>${esc(new Date(n.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</small>${esc(n.body)}</div>`).join('') : '<p class="muted">No notes yet.</p>'}<p class="muted">To add a note, use Job notes on the job screen.</p></div>`);
    }
    if (view === 'team') {
      const j = (nextJobRow() || {}).j;
      $('#v-team').innerHTML = sectionHead('Team') + (!j ? '<div class="card"><b>No job to show.</b></div>' : `<div class="card"><b>Crew on this job</b>${(j.crew || []).map(n => `<div class="meta">${esc(n)}</div>`).join('') || '<p class="muted">No crew listed.</p>'}</div><div class="card"><b>Site contact</b><div class="meta">${esc(j.site_contact || 'Not set')}</div><div class="links"><button class="primary" type="button" data-view-go="messages">Contact office</button></div></div>`);
    }

    if (view === 'photos') {
      $('#v-photos').innerHTML = `<h1 style="font-size:22px;margin:4px 0 4px">Photos</h1><p class="muted">Add before and after photos to a job. You can add more at any time.</p>` +
        (todays.length ? todays.map(x => `<div class="card job" data-id="${x.j.id}"><h2>${esc(x.j.title)}</h2><div class="meta">${esc(x.j.address || '')}</div><div class="pickunits" ${(x.j.units || []).length ? '' : 'hidden'}><p class="muted">Unit photos are taken unit by unit. Tap a unit to add its before, during and after photos.</p>${(x.j.units || []).map(u => `<button type="button" class="ghost" data-photo-unit="${x.j.id}:${u.id}">Unit ${esc(u.unit_number)} · ${esc(u.display_status || unitStatus(u.status))} · add photos</button>`).join('')}</div><div class="photos" ${(x.j.units || []).length ? 'hidden' : ''}><label class="btn ghost ph-up">Before<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-ph="Before"></label><label class="btn ghost ph-up">After<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-ph="After"></label></div></div>`).join('') : '<div class="card"><b>No jobs for today.</b></div>');
    }

    if (view === 'history') {
      const hist = d.history || [];
      $('#v-history').innerHTML = sectionHead('History') + (hist.length ? hist.map(j => `<div class="card"><div class="jtop"><div><b>${esc(j.title)}</b><div class="meta">${esc(fmt(j.date))}${j.start_time ? ' · ' + esc(j.start_time) : ''}${j.address ? ' · ' + esc(j.address) : ''}</div></div><span class="pill${j.status === 'Done' ? ' done' : ''}">${esc(j.status)}</span></div><div class="chips"><span class="chip">My time ${esc(fmtMins(j.time.total_minutes))}</span><span class="chip">Breaks ${esc(fmtMins(j.time.break_minutes))}</span>${j.units && j.units.total ? `<span class="chip">Units approved ${j.units.approved} of ${j.units.total}</span>` : ''}</div>${j.time.entries.length ? `<ul class="check">${j.time.entries.map(t => `<li><span>${esc(hm(t.clock_in))} to ${t.clock_out ? esc(hm(t.clock_out)) : 'still on the clock'}</span><span class="muted">${t.clock_out ? esc(fmtMins(t.minutes)) : ''}${t.time_flag ? ' · ' + esc(t.time_flag) : ''}</span></li>`).join('')}</ul>` : '<p class="muted">No time recorded on this job.</p>'}${j.completed_at ? `<p class="muted">Completed ${esc(new Date(j.completed_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</p>` : ''}</div>`).join('') : '<div class="card"><b>No jobs with time in the last 90 days.</b></div>');
    }
    if (view === 'photos') {
      // A unit's photos are added in its workstation on the job screen
      $('#v-photos').querySelectorAll('[data-photo-unit]').forEach(b => b.onclick = () => { const [jid, uid] = b.dataset.photoUnit.split(':').map(Number); openJobId = jid; openUnitId = uid; view = 'jobs'; scrollUnitNext = true; render(); scrollTo(0, 0); });
    }
    if (view === 'photos') {
      // Receipts go on any job assigned to this crew member from the last 30 days, not only today's: a purchase is often made after the job.
      const cutoff = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), rj = new Map();
      for (const j of [...d.jobs, ...(d.history || [])]) if (j.project_id && !['Cancelled', 'Skipped'].includes(j.status) && String(j.date || '') >= cutoff) rj.set(j.id, { j });
      const rjobs = [...rj.values()].sort((x, y) => String(y.j.date).localeCompare(String(x.j.date)));
      $('#v-photos').insertAdjacentHTML('beforeend', receiptCardHtml(rjobs)); wireReceipt();
    }
    if (view === 'incidents') {
      $('#v-incidents').innerHTML = `<h1 style="font-size:22px;margin:4px 0 4px">Report an incident</h1><p class="muted">Use this for damage, access problems, missing supplies, complaints or safety issues. Reporting needs signal.</p>` +
        (todays.length ? todays.map(x => `<div class="card job" data-id="${x.j.id}"><h2>${esc(x.j.title)}</h2><div class="meta">${esc(x.j.address || '')}</div><div class="actions" style="grid-template-columns:1fr"><button class="danger big" data-a="incident">Report an incident for this job</button></div></div>`).join('') : '<div class="card"><b>No jobs for today.</b><p class="muted">Pick the job from My jobs when you have one.</p></div>');
    }

    if (view === 'profile') {
      $('#v-profile').innerHTML = `<h1 style="font-size:22px;margin:4px 0 10px">Profile</h1><div class="card"><b>${esc(d.employee.name)}</b><p class="muted" style="margin:4px 0 0">${esc(d.employee.role || '')}${d.employee.crew ? ' · Crew ' + esc(d.employee.crew) : ''}</p>${clockedIn ? `<p class="muted">Checked in since ${esc(clockedIn)}</p>` : '<p class="muted">Not checked in.</p>'}</div>`;
    }
    if (view === 'profile') { $('#v-profile').insertAdjacentHTML('beforeend', '<div class="card"><b>More</b><p class="muted">Schedule and incidents are here.</p><div class="qa" style="margin-top:10px"><button type="button" class="ghost" data-view-go="history">History</button><button type="button" class="ghost" data-view-go="schedule">Schedule</button><button type="button" class="danger" data-view-go="incidents">Incidents</button></div></div>'); }
    if (view === 'profile') { $('#v-profile').insertAdjacentHTML('beforeend', '<p class="muted" style="margin:12px 0">' + esc($('#ver').textContent) + '</p>'); }
    wire();
    banner();
    if (scrollUnitNext) { scrollUnitNext = false; const w = document.querySelector('[data-unit-work] .nextphoto') || document.querySelector('[data-unit-work] .utiles'); if (w && w.scrollIntoView) w.scrollIntoView({ block: 'start' }); }
  }

  // Crew receipt (Phase 2): a photo or PDF of a purchase, sent with the job. The office reviews it before it posts.
  function receiptCardHtml(list) {
    // A receipt goes on a job. With no job assigned today there is nothing to attach it to, so the form is not shown.
    if (!list.length) return `<div class="card" id="rc-card" style="margin-top:12px"><b>Add a receipt</b><p class="muted" style="margin:4px 0 0">No job from the last 30 days is assigned to you, so there is nothing to attach a receipt to.</p></div>`;
    const opts = list.map(x => `<option value="${x.j.id}">${esc(x.j.title)} · ${esc(x.j.date)}</option>`).join('');
    return `<div class="card" id="rc-card" style="margin-top:12px"><b>Add a receipt</b><p class="muted" style="margin:4px 0 10px">A photo or PDF of a purchase for the job you are working on. The office reviews it before it is posted.</p>
      <form id="rc-form" style="display:grid;gap:10px"><style>#rc-form label{display:grid;gap:4px;min-width:0}#rc-form input,#rc-form select{width:100%;box-sizing:border-box;min-width:0}</style>
        <label>Job<select name="visit_id" required>${opts}</select></label>
        <label>Vendor<input name="vendor" required maxlength="120" placeholder="Store or supplier"></label>
        <label>Amount<input name="amount" inputmode="decimal" required placeholder="0.00"></label>
        <label>Type<select name="category"><option value="materials">Materials</option><option value="equipment">Equipment</option><option value="travel">Travel or fuel</option><option value="other">Other</option></select></label>
        <label>Note<input name="description" maxlength="300"></label>
        <label>Receipt photo or PDF<input type="file" name="receipt" accept="image/*,application/pdf" capture="environment" required></label>
        <button class="ok big" type="submit">Send receipt</button>
        <div id="rc-msg" class="muted" role="status"></div>
      </form></div>`;
  }
  function wireReceipt() {
    const rc = $('#rc-form'); if (!rc) return;
    rc.onsubmit = async ev => {
      ev.preventDefault();
      const msg = $('#rc-msg'), fd = new FormData(rc), file = fd.get('receipt');
      if (!file || !file.size) { msg.textContent = 'Choose a photo or PDF first.'; return; }
      if (!navigator.onLine) { msg.textContent = 'Receipts need signal. Send it when you have it.'; return; }
      msg.textContent = 'Sending…';
      try {
        const r = await fetch(`/api/crew/${token}/receipts`, { method: 'POST', headers: authHdr(), body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'The receipt did not send.');
        rc.reset(); msg.textContent = 'Receipt sent. The office will review it.';
      } catch (e) { msg.textContent = e.message; }
    };
  }

  // ---- Units tab: every unit on the project list for the jobs on this phone, grouped by building and floor ----
  function unitsTabHtml(all) {
    const jobs = all.map(x => x.j).filter(j => (j.project_units || []).length || (j.units || []).length);
    const head = '<h1 style="font-size:22px;margin:4px 0 10px">Units</h1>';
    if (!jobs.length) return head + '<div class="card"><p class="muted">No units on your jobs yet. The office sets up each project\'s units, and they show here once a job at that project is on your list.</p></div>';
    return head + '<p class="muted">Tap a unit to open its work on that job. Units not started yet can be started from here.</p>' + jobs.map(j => {
      const byReg = new Map((j.units || []).filter(u => u.project_unit_id).map(u => [u.project_unit_id, u]));
      const rows = (j.project_units || []).length
        ? j.project_units.map(p => ({ p, vu: byReg.get(p.id) || null }))
        : (j.units || []).map(u => ({ p: { id: null, unit_type: u.unit_type, building: u.building, floor: u.floor, area: u.area, room: u.room, unit_number: u.unit_number }, vu: u }));
      const groups = {};
      rows.forEach(r => { const g = [r.p.building || 'No building', ((String(r.p.floor||"").replace(/^(floor\s*)+/i,"").trim()?"Floor "+String(r.p.floor).replace(/^(floor\s*)+/i,"").trim():"") || 'No floor')].join(' · '); (groups[g] = groups[g] || []).push(r); });
      return `<div class="card"><b>${esc(j.title)}</b><div class="meta">${esc(j.address || '')}</div>` + Object.entries(groups).map(([g, list]) =>
        `<h3 class="day">${esc(g)}</h3>` + list.map(({ p, vu }) => `<div class="urow"><div><b>${esc(p.unit_type || 'Unit')} ${esc(p.unit_number)}</b>${(p.area || p.room) ? `<div class="meta">${esc([p.area, p.room].filter(Boolean).join(' · '))}</div>` : ''}<span class="pill">${esc(vu ? vu.display_status : 'Not started')}</span></div>
          <button class="ghost" type="button" data-units-open="${j.id}" data-pu="${p.id || ''}" data-vu="${vu ? vu.id : ''}" ${j.status === 'Done' && !vu ? 'disabled' : ''}>${vu ? 'Open' : 'Start'}</button></div>`).join('')).join('') + '</div>';
    }).join('');
  }
  function bindUnitsTab() {
    $('#v-units').querySelectorAll('[data-units-open]').forEach(b => b.onclick = async () => {
      const jid = Number(b.dataset.unitsOpen), vu = Number(b.dataset.vu) || null, pu = Number(b.dataset.pu) || null;
      if (vu) { openUnitId = vu; view = 'jobs'; scrollUnitNext = true; render(); scrollTo(0, 0); return; }
      if (!navigator.onLine) return say('Starting a unit needs signal. Connect and try again.');
      b.disabled = true;
      try {
        const r = await post(`/api/crew/${token}/jobs/${jid}/units`, { project_unit_id: pu });
        openUnitId = r.unit.id; view = 'jobs'; say(`Unit ${r.unit.unit_number} started.`, true); await refresh(); scrollTo(0, 0);
      } catch (e) { say(isOffline(e) ? 'Starting a unit needs signal. Connect and try again.' : e.message); b.disabled = false; }
    });
  }

  // ---- Unit workstation: one unit at a time. The server enforces the order; the page shows what is still missing. ----
  const UNIT_REQ = ['Living room', 'Kitchen', 'Bathrooms', 'Bedrooms'], UNIT_OPT = ['Floors', 'Other'];
  let openUnitId = null;
  let scrollUnitNext = false; // after a unit opens, the page moves to its photo boxes // the unit open on screen; kept across refreshes so the crew resumes where they were
  let openJobId = null; // the job opened full screen from its card; null shows the job list
  let pendingMsgJob = null; // set by Contact office: the messages screen opens with this job selected
  const unitStatus = s => ({ 'In progress': 'In progress', Submitted: 'Done, waiting for check', Correction: 'Sent back', Done: 'Approved' }[s] || s);
  // Your units on this job, in unit-number order, and the next one still to do after the unit just marked done.
  const byUnitNumber = (a, b) => String(a.unit_number).localeCompare(String(b.unit_number), undefined, { numeric: true });
  const mineOpen = units => units.filter(u => u.is_mine !== false && !['Submitted', 'Done'].includes(u.status)).sort(byUnitNumber);
  let advanceAfterSubmit = false; // set when a unit is marked done: the page opens the next unit still to do
  const photoCount = (u, stage, area) => { const r = (u.progress.photos || []).find(p => p.stage === stage && p.area === area); return r ? r.count : 0; };
  const reqDone = (u, stage) => UNIT_REQ.filter(a => photoCount(u, stage, a) > 0).length;
  function unitTile(u, stage, area, req, locked) {
    const n = photoCount(u, stage, area);
    return `<label class="utile${n ? ' done' : ''}${req && !n ? ' req' : ''}"><b>${esc(area)}</b><small>${n ? '✓ ' + n + (n === 1 ? ' photo' : ' photos') : req ? 'Required' : 'Optional'}</small>${locked ? '' : `<input type="file" accept="image/*" capture="environment" style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-unit-photo="${u.id}" data-stage="${stage}" data-area="${esc(area)}">`}</label>`;
  }
  function unitWork(u, done) {
    const p = u.progress, ro = done || u.status === 'Done' || u.status === 'Submitted';
    const beforeOk = !p.before_missing.length;
    const ready = beforeOk && !p.checklist_open && !p.after_missing.length && !ro;
    const why = [beforeOk ? '' : 'the required before photos', p.checklist_open ? `${p.checklist_open} checklist item(s)` : '', p.after_missing.length ? 'the required after photos' : ''].filter(Boolean);
    const flags = [true, beforeOk, !p.checklist_open, !p.after_missing.length, ro]; // unit info, before, checklist, after, send
    const active = flags.findIndex(f => !f);
    const tiles = stage => UNIT_REQ.map(a => unitTile(u, stage, a, true, ro)).concat(UNIT_OPT.map(a => unitTile(u, stage, a, false, ro))).join('');
    const stageNow = !beforeOk ? 'Before' : p.after_missing.length ? 'After' : '';
    const missingNow = stageNow && !ro ? UNIT_REQ.find(a => photoCount(u, stageNow, a) === 0) : null; // the next area that still needs its photo, in order
    return `<div class="uwork" data-unit-work="${u.id}">
      <ol class="stepper" aria-label="Unit steps">${['Unit Info', 'Before Photos', 'Cleaning Checklist', 'After Photos', 'Complete'].map((s, i) => `<li class="${flags[i] ? 'done' : i === active ? 'on' : ''}"><span class="dot">${flags[i] ? '&#10003;' : i + 1}</span>${s}</li>`).join('')}</ol>
      <div class="ugrid"><b>Unit ${esc(u.unit_number)}</b><span class="pill">${esc(u.display_status || unitStatus(u.status))}</span></div>
      ${(() => { const hint = !beforeOk ? 'Next: take the before photos. Tap a box below; the camera opens.' : p.checklist_open ? 'Next: finish the checklist.' : p.after_missing.length ? 'Next: take the after photos. Tap a box below.' : ro ? '' : 'Everything is in. Send the unit to the office.'; return hint ? `<p class="nexthint">${hint}</p>` : ''; })()}
      ${missingNow ? `<div class="nextrow"><label class="btn ok nextphoto">Take ${esc(stageNow.toLowerCase())} photo: ${esc(missingNow)}<input type="file" accept="image/*" capture="environment" style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-unit-photo="${u.id}" data-stage="${stageNow}" data-area="${esc(missingNow)}"></label><label class="btn ghost nextlib">Pick from phone<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-unit-photo="${u.id}" data-stage="${stageNow}" data-area="${esc(missingNow)}"></label></div>` : ''}
      ${u.status === 'Correction' ? `<div class="msg err">Sent back by the office: ${esc(u.review_note || 'see the office')}. Fix it, then send again.</div>` : ''}
      ${u.status === 'Submitted' ? '<div class="msg good">Sent to the office. It stays locked until they review it.</div><button class="ghost big" type="button" data-unit-takeback="' + u.id + '">Take it back to fix<small>The office has not reviewed it yet</small></button>' : ''}
      ${u.status === 'Done' ? '<div class="msg good">Approved by the office.</div>' : ''}
      <div class="sec">1. Before photos</div><div class="utiles">${tiles('Before')}</div>
      <div class="sec">2. Checklist${beforeOk ? '' : ' (opens when the required before photos are done)'}</div>
      <ul class="check">${u.checklist.length ? u.checklist.map((c, i) => `<li><input type="checkbox" data-unit-ck="${i}" data-unit="${u.id}" ${c.done ? 'checked' : ''} ${ro || !beforeOk ? 'disabled' : ''} aria-label="${esc(c.text)}"><span>${esc(c.text)}</span></li>`).join('') : '<li class="muted">No checklist items for this job.</li>'}</ul>
      <div class="sec">3. During photos (as needed)</div>
      ${ro ? '' : `<div class="ugrid"><select data-unit-during-area aria-label="Area">${UNIT_REQ.concat(UNIT_OPT).map(a => `<option>${esc(a)}</option>`).join('')}</select><label class="btn ghost ph-up">Add during photo<input type="file" accept="image/*" multiple style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden" data-unit-photo="${u.id}" data-stage="During" data-area-from="select"></label></div>`}
      <div class="sec">4. After photos</div><div class="utiles">${tiles('After')}</div>
      <div class="sec">Notes and issues</div>
      ${ro ? '' : `<form data-unit-note="${u.id}" class="uform"><label>Note on this unit<textarea name="body" rows="2" maxlength="1000" placeholder="What was found or left">${esc(u.notes)}</textarea></label><button class="ghost" type="submit">Save note</button></form>
        <form data-unit-issue="${u.id}" class="uform"><div class="ugrid"><label>Type<select name="category"><option>Safety</option><option>Damage / incident</option><option>Equipment</option><option>Customer request</option><option>Other</option></select></label><label>Priority<select name="priority"><option>High</option><option>Normal</option><option>Urgent</option><option>Low</option></select></label></div>
        <label>What was found<input name="title" required maxlength="200" placeholder="e.g. Cracked tile in kitchen"></label><label>Details (optional)<textarea name="description" rows="2" maxlength="3000"></textarea></label><button class="danger" type="submit">Report issue to office</button></form>`}
      <details class="udetails"><summary>Unit details</summary><div class="udet"><b>Unit details</b><div class="muted">${esc([u.building, (String(u.floor||"").replace(/^(floor\s*)+/i,"").trim()?"Floor "+String(u.floor).replace(/^(floor\s*)+/i,"").trim():""), u.phase ? 'Phase ' + u.phase : '', u.unit_type].filter(Boolean).join(' · ') || 'No details recorded')}</div></div></details>
      ${(!ro && u.status === 'In progress' && !(u.progress.photos || []).some(x => x.count > 0) && (u.progress.checklist_total - u.progress.checklist_open) === 0 && !(u.notes || '').trim()) ? `<button class="ghost" type="button" data-unit-delete="${u.id}">Remove this unit (added by mistake)</button>` : ''}
      <details class="uphotos"><summary>Photos on this unit (${(u.photos || []).length})</summary>${(u.photos || []).length ? u.photos.map(p => `<div class="urow"><div class="ucell">${esc(p.unit_stage || '')} · ${esc(p.unit_area || '')}<div class="meta">${esc(String(p.created_at || '').slice(0, 16).replace('T', ' '))}</div></div>${ro ? '' : `<button class="ghost" type="button" data-unit-delphoto="${u.id}:${p.id}">Remove</button>`}</div>`).join('') : '<p class="muted">No photos yet.</p>'}</details>
      <div class="sec">5. Send to office</div>
      ${u.status === 'Submitted' ? `<div class="msg ok">Done. The office checks it next. You will see it as Approved when it passes.</div>` : ''}
      ${u.status === 'Done' ? `<div class="msg ok">Approved by the office.</div>` : ''}
      ${ro ? '' : `<p class="muted">${ready ? 'Everything is in. Mark this unit done when you have finished it.' : 'Still needed: ' + esc(why.join(', ')) + '.'}</p><button class="ok big" type="button" data-unit-submit="${u.id}" ${ready ? '' : 'disabled'}>Mark unit done<small>Sends it to the office to check</small></button>`}
    </div>`;
  }
  function unitsSection(j, done) {
    const units = j.units || [], uc = j.unit_counts || {};
    if (advanceAfterSubmit) { advanceAfterSubmit = false; const nxt = mineOpen(units)[0]; openUnitId = nxt ? nxt.id : null; scrollUnitNext = !!nxt; }
    const open = units.find(u => u.id === openUnitId && u.is_mine !== false) || null;
    const mine = units.filter(u => u.is_mine !== false), mineDone = mine.filter(u => ['Submitted', 'Done'].includes(u.status)).length;
    const nextLeft = mineOpen(units).filter(u => !open || u.id !== open.id);
    const mineBanner = mine.length > 1 ? `<div class="msg ${mineDone === mine.length ? 'ok' : ''}" style="margin:8px 0"><b>Your units: ${mineDone} of ${mine.length} done.</b>${nextLeft.length && !open ? ` Next: Unit ${esc(nextLeft[0].unit_number)}.` : ''}${mineDone === mine.length ? ' All your units are done.' : ''}</div>` : '';
    const tile = (n, label) => `<div class="stile"><b>${n}</b><small>${label}</small></div>`;
    const stats = units.length ? `<div class="ustats">${tile(uc.total || units.length, 'Total units')}${tile(uc.approved || 0, 'Completed')}${tile(uc.in_progress || 0, 'In progress')}${tile(uc.not_started || 0, 'Not started')}</div>` : '';
    const phases = [...new Set(units.map(u => u.phase).filter(Boolean))], areas = [...new Set(units.map(u => u.area).filter(Boolean))];
    const tools = units.length ? `<div class="utools"><input class="usearch" type="search" placeholder="Search unit (e.g. 102)" aria-label="Search units" data-unit-search><select class="ufilter" aria-label="Show units" data-unit-filter><option value="needs">Needs work</option><option value="">All statuses</option><option>In progress</option><option>With office</option><option>Sent back</option><option>Approved</option></select>${phases.length ? `<select class="ufilter" aria-label="Filter by phase" data-unit-phase><option value="">All phases</option>${phases.map(p => `<option>${esc(p)}</option>`).join('')}</select>` : ''}${areas.length ? `<select class="ufilter" aria-label="Filter by area" data-unit-area><option value="">All areas</option>${areas.map(a => `<option>${esc(a)}</option>`).join('')}</select>` : ''}</div>` : '';
    const head = units.length ? '<div class="utable-h"><span>Unit</span><span>Status</span><span>Checklist</span><span>Before / After</span><span></span></div>' : '';
    const list = units.map(u => {
      const st = u.display_status || unitStatus(u.status);
      const where = [u.building, (String(u.floor||"").replace(/^(floor\s*)+/i,"").trim()?"Floor "+String(u.floor).replace(/^(floor\s*)+/i,"").trim():""), u.phase].filter(Boolean).join(' · ') || 'No location details';
      return `<div class="urow${open && open.id === u.id ? ' on' : ''}" data-uid="${u.id}" data-status="${esc(st)}" data-phase="${esc(u.phase || '')}" data-area="${esc(u.area || '')}"><div class="ucell"><b>Unit ${esc(u.unit_number)}</b><div class="meta">${esc(where)}</div></div><div class="ucell"><span class="pill${u.status === 'Done' ? ' done' : ''}">${esc(st)}</span></div><div class="ucell">Checklist ${u.progress.checklist_total - u.progress.checklist_open}/${u.progress.checklist_total}</div><div class="ucell">Before ${reqDone(u, 'Before')}/4 · After ${reqDone(u, 'After')}/4</div>${u.is_mine === false ? `<div class="ucell meta">${u.assignees && u.assignees.length ? 'Given to ' + esc(u.assignees.map(a => a.name).join(', ')) : 'Not given to a crew member yet'}</div>` : `<button class="ghost" type="button" data-unit-open="${u.id}">${open && open.id === u.id ? 'Close' : 'Open'}</button>`}</div>`;
    }).join('');
    const addForm = done ? '' : `<details class="uadd"><summary>Add a unit</summary><form data-unit-add class="uform">
        <div class="ugrid"><label>Unit number<input name="unit_number" required maxlength="20" placeholder="e.g. 102"></label><label>Building<input name="building" maxlength="60" placeholder="Optional"></label>
        <label>Floor<input name="floor" maxlength="20" placeholder="Optional"></label><label>Phase<input name="phase" maxlength="40" placeholder="Optional"></label>
        <label>Area (commercial)<input name="area" maxlength="60" placeholder="e.g. Lobby"></label><label>Room (commercial)<input name="room" maxlength="60" placeholder="e.g. Restroom 2"></label></div>
        <label>Unit type<select name="unit_type">${['Apartment', 'Office', 'Room', 'Area', 'Other'].map(t => `<option>${t}</option>`).join('')}</select></label>
        <label>Details<input name="unit_detail" maxlength="120" placeholder="e.g. 2 bed / 2 bath"></label>
        <label>Notes<input name="notes" maxlength="1000" placeholder="Optional"></label>
        <button class="primary" type="submit">Add unit</button></form></details>`;
    const working = open ? `<div class="workingon"><span>Working on <b>Unit ${esc(open.unit_number)}</b> · ${esc(open.display_status || unitStatus(open.status))}</span><button class="ghost" type="button" data-unit-open="${open.id}">Close unit</button></div>` : '';
    // While a unit is open, the list folds away so its photo boxes are right under the bar
    return `<details class="uwrap" open data-open-uid="${open ? open.id : ''}"><summary>Units${units.length ? ' (' + units.length + ')' : ''}</summary>
      ${mineBanner}${working}${stats}
      <details class="ulist"${open ? '' : ' open'}><summary>${open ? 'All units (tap to show)' : 'Units to work on'}</summary>${tools}${head}${list || (done ? '<p class="muted">This job is complete. No units were recorded on it.</p>' : '<p class="muted">No units yet. Add the first unit to start.</p>')}</details>
      ${addForm}${open ? unitWork(open, done) : ''}</details>`;
  }
  function wireUnits(card, id) {
    const applyUnitFilter = () => { const val = sel => ((card.querySelector(sel) || {}).value || ''); const q = val('[data-unit-search]').trim().toLowerCase(), fv = val('[data-unit-filter]'), pv = val('[data-unit-phase]'), av = val('[data-unit-area]'); const ou = String(((card.querySelector('[data-open-uid]') || { dataset: {} }).dataset || {}).openUid || ''); card.querySelectorAll('.urow').forEach(r => { const statusOk = !fv || (fv === 'needs' ? ['In progress', 'Sent back'].includes(r.dataset.status) : r.dataset.status === fv); r.hidden = r.dataset.uid !== ou && ((!!q && !r.textContent.toLowerCase().includes(q)) || !statusOk || (!!pv && r.dataset.phase !== pv) || (!!av && r.dataset.area !== av)); });
      // When the filter hides every unit, say why, instead of showing an empty list.
      const rows = card.querySelectorAll('.urow'), shown = [...rows].filter(r => !r.hidden).length;
      let note = card.querySelector('.unit-empty');
      if (!note) { note = document.createElement('p'); note.className = 'unit-empty muted'; note.textContent = 'Nothing matches this filter. Choose All statuses to see every unit.'; const bar = card.querySelector('.utools'); if (bar) bar.after(note); }
      note.hidden = !rows.length || shown > 0; };
    card.querySelectorAll('[data-unit-takeback]').forEach(b => b.onclick = async () => {
      if (!navigator.onLine) return say('Taking a unit back needs signal. Connect and try again.');
      b.disabled = true;
      try { const r = await post(`/api/crew/${token}/jobs/${id}/units/${b.dataset.unitTakeback}/withdraw`, {}); openUnitId = r.unit.id; say('Unit taken back. You can fix it now.', true); await refresh(); }
      catch (e) { say(isOffline(e) ? 'Taking a unit back needs signal. Connect and try again.' : e.message); b.disabled = false; }
    });
    card.querySelectorAll('[data-unit-delete]').forEach(b => b.onclick = async () => {
      if (!confirm('Remove this unit from the job? It has no work on it.')) return;
      if (!navigator.onLine) return say('Removing a unit needs signal. Connect and try again.');
      b.disabled = true;
      try { const r = await fetch(`/api/crew/${token}/jobs/${id}/units/${b.dataset.unitDelete}`, { method: 'DELETE', headers: authHdr() }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'The unit was not removed.'); openUnitId = null; say('Unit removed.', true); await refresh(); }
      catch (e) { say(e.message); b.disabled = false; }
    });
    card.querySelectorAll('[data-unit-delphoto]').forEach(b => b.onclick = async () => {
      const [uid, pid] = b.dataset.unitDelphoto.split(':');
      if (!confirm('Remove this photo from the unit?')) return;
      if (!navigator.onLine) return say('Removing a photo needs signal. Connect and try again.');
      b.disabled = true;
      try { const r = await fetch(`/api/crew/${token}/jobs/${id}/units/${uid}/photos/${pid}`, { method: 'DELETE', headers: authHdr() }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'The photo was not removed.'); say('Photo removed.', true); await refresh(); }
      catch (e) { say(e.message); b.disabled = false; }
    });
    card.querySelectorAll('[data-unit-search], [data-unit-filter], [data-unit-phase], [data-unit-area]').forEach(i => { i.oninput = applyUnitFilter; i.onchange = applyUnitFilter; });
    applyUnitFilter();
    card.querySelectorAll('[data-unit-open]').forEach(b => b.onclick = () => { const uid = Number(b.dataset.unitOpen); openUnitId = openUnitId === uid ? null : uid; scrollUnitNext = !!openUnitId; render(); });
    const addForm = card.querySelector('[data-unit-add]');
    if (addForm) addForm.onsubmit = async ev => {
      ev.preventDefault();
      if (!navigator.onLine) return say('Adding a unit needs signal. Connect and try again.');
      const btn = addForm.querySelector('button'); btn.disabled = true;
      try { const r = await post(`/api/crew/${token}/jobs/${id}/units`, Object.fromEntries(new FormData(addForm).entries())); openUnitId = r.unit.id; say(`Unit ${r.unit.unit_number} added.`, true); await refresh(); }
      catch (e) { say(isOffline(e) ? 'Adding a unit needs signal. Connect and try again.' : e.message); btn.disabled = false; }
    };
    card.querySelectorAll('[data-unit-ck]').forEach(c => c.onchange = async () => {
      const uid = Number(c.dataset.unit);
      if (!navigator.onLine) { c.checked = !c.checked; return say('Checklist changes need signal. Connect and try again.'); }
      try { await post(`/api/crew/${token}/jobs/${id}/units/${uid}/checklist`, { index: Number(c.dataset.unitCk), done: c.checked }); await refresh(); }
      catch (e) { c.checked = !c.checked; say(isOffline(e) ? 'Checklist changes need signal. Connect and try again.' : e.message); }
    });
    card.querySelectorAll('[data-unit-note]').forEach(f => f.onsubmit = async ev => {
      ev.preventDefault();
      const body = (f.elements.body.value || '').trim();
      if (!body) return say('Write the note first.');
      if (!navigator.onLine) return say('Notes need signal. Save it when you are connected.');
      try { await post(`/api/crew/${token}/jobs/${id}/units/${f.dataset.unitNote}/notes`, { body }); say('Note saved to the unit.', true); await refresh(); }
      catch (e) { say(isOffline(e) ? 'Notes need signal. Save it when you are connected.' : e.message); }
    });
    card.querySelectorAll('[data-unit-issue]').forEach(f => f.onsubmit = async ev => {
      ev.preventDefault();
      if (!navigator.onLine) return say('Issues need signal. Report it when you are connected.');
      try { await post(`/api/crew/${token}/jobs/${id}/units/${f.dataset.unitIssue}/issues`, Object.fromEntries(new FormData(f).entries())); f.reset(); say('Issue reported to the office.', true); await refresh(); }
      catch (e) { say(isOffline(e) ? 'Issues need signal. Report it when you are connected.' : e.message); }
    });
    card.querySelectorAll('[data-unit-submit]').forEach(b => b.onclick = async () => {
      if (!navigator.onLine) return say('Sending a unit needs signal. Try again when you are connected.');
      b.disabled = true;
      try { await post(`/api/crew/${token}/jobs/${id}/units/${b.dataset.unitSubmit}/submit`, {}); openUnitId = null; advanceAfterSubmit = true; say('Unit marked done. Office checks it next.', true); await refresh(); }
      catch (e) { say(isOffline(e) ? 'Sending a unit needs signal. Try again when you are connected.' : e.message); b.disabled = false; }
    });
    card.querySelectorAll('[data-unit-photo]').forEach(inp => inp.onchange = async () => {
      if (!inp.files.length) return;
      const uid = Number(inp.dataset.unitPhoto), stage = inp.dataset.stage;
      const area = inp.dataset.areaFrom === 'select' ? ((card.querySelector('[data-unit-during-area]') || {}).value || 'Other') : inp.dataset.area;
      const files = [...inp.files]; let sent = 0;
      // No signal: keep the photos on the phone, tied to the unit and area; they upload when it is back
      const keepOffline = async list => {
        try { await queuePhotos(list.map(f => ({ token, visitId: id, stage, unit_id: uid, area, blob: f, name: f.name, type: f.type, at: Date.now() }))); inp.value = ''; await flushPhotos(); say(`${list.length} photo(s) saved on this phone for the unit. They upload when you have signal.`, true); }
        catch { say('This phone cannot keep photos offline. Connect to upload them.'); }
      };
      if (!navigator.onLine) return keepOffline(files);
      try {
        for (let i = 0; i < files.length; i += 6) {
          const fd = new FormData(); fd.append('stage', stage); fd.append('unit_id', String(uid)); fd.append('area', area); files.slice(i, i + 6).forEach(f => fd.append('photos', f));
          const r = await fetch(`/api/crew/${token}/jobs/${id}/photos`, { method: 'POST', headers: authHdr(), body: fd }).then(x => x.json().then(j => ({ ok: x.ok, j }))); if (!r.ok) throw new Error(r.j.error || 'Upload failed'); sent += r.j.ids.length;
        }
        inp.value = ''; say(`${sent} ${stage.toLowerCase()} photo(s) saved to the unit (${area}).`, true); scrollUnitNext = true; await refresh();
      } catch (e) { if (isOffline(e)) return keepOffline(files.slice(sent)); say(e.message); }
    });
  }

  function wire() {
    document.querySelectorAll('.job').forEach(card => {
      const id = Number(card.dataset.id);
      card.querySelectorAll('[data-a]').forEach(b => b.onclick = async () => {
        const a = b.dataset.a;
        if (a === 'complete' && !confirm('Mark this job complete?')) return;
        if (a === 'incident') {
          if (!navigator.onLine) return say('Incidents need signal. Report it when you are connected.');
          const t = prompt('What happened? (short)'); if (!t) return;
          const body = { title: t, description: prompt('Details (optional)') || '', priority: 'High', category: (card.querySelector('[data-inc-cat]') || {}).value || 'Other' };
          b.disabled = true;
          try { await post(`/api/crew/${token}/jobs/${id}/incident`, body); say('Incident reported to the office.', true); }
          catch (e) { say(isOffline(e) ? 'Incidents need signal. Report it when you are connected.' : e.message); }
          b.disabled = false; return;
        }
        if (a === 'submit') {
          // Sending for review needs the server to see the checklist and photos, so it is not queued offline
          if (!navigator.onLine) return say('Sending for review needs signal. Try again when you are connected.');
          b.disabled = true;
          try { await post(`/api/crew/${token}/jobs/${id}/submit`, {}); say('Sent to the office for review.', true); await refresh(); }
          catch (e) { say(isOffline(e) ? 'Sending for review needs signal. Try again when you are connected.' : e.message); b.disabled = false; }
          return;
        }
        if (a === 'break') {
          // A break is sent straight to the server, like submit, so the clock is right at once
          if (!navigator.onLine) return say('Breaks need signal. Try again when you are connected.');
          b.disabled = true;
          try { await post(`/api/crew/${token}/jobs/${id}/break`, {}); say('Break updated.', true); await refresh(); }
          catch (e) { say(isOffline(e) ? 'Breaks need signal. Try again when you are connected.' : e.message); b.disabled = false; }
          return;
        }
        // Check-in records where the phone was, if the crew allows location. Without it, check-in still works.
        const geo = a === 'checkin' ? await currentSpot() : {};
        queueChange(id, a, geo);
        const refusal = await flush();
        const done = { checkin: 'Checked in.', checkout: 'Checked out.', complete: 'Job marked complete. Thank you!', onmyway: 'On my way. The client has been told.' }[a];
        const saved = { checkin: 'Check-in', checkout: 'Check-out', complete: 'Job completion', onmyway: 'On my way' }[a];
        if (refusal) { if (!queue().length) await refresh(); else render(); return; } // keep the refusal message on screen
        say(queue().length ? `${saved} saved on this phone. It will send when you have signal.` : done, true);
        if (!queue().length) await refresh(); else render();
      });
      card.querySelectorAll('[data-contact-office]').forEach(b => b.onclick = () => { pendingMsgJob = id; const t = document.querySelector('[data-view="messages"]'); if (t) t.click(); });
      const noteBtn = card.querySelector('[data-note-send]');
      if (noteBtn) noteBtn.onclick = async () => {
        const body = ((card.querySelector('[data-note-text]') || {}).value || '').trim();
        if (!body) return say('Write a note first.');
        if (!navigator.onLine) return say('Notes need signal. Send it when you are connected.');
        noteBtn.disabled = true;
        try { await post(`/api/crew/${token}/jobs/${id}/notes`, { body }); say('Note added to the job.', true); await refresh(); }
        catch (e) { say(isOffline(e) ? 'Notes need signal. Send it when you are connected.' : e.message); noteBtn.disabled = false; }
      };
      wireUnits(card, id);
      card.querySelectorAll('[data-ck]').forEach(c => c.onchange = async () => {
        queueChange(id, 'checklist', { index: Number(c.dataset.ck), done: c.checked });
        await flush();
        if (queue().length) render(); else await refresh();
      });
      card.querySelectorAll('[data-ph]').forEach(inp => inp.onchange = async () => {
        if (!inp.files.length) return;
        const files = [...inp.files]; let sent = 0;
        // No signal: keep the photos on the phone; they upload when it is back
        const keepOffline = async list => {
          try { await queuePhotos(list.map(f => ({ token, visitId: id, stage: inp.dataset.ph, blob: f, name: f.name, type: f.type, at: Date.now() }))); inp.value = ''; await flushPhotos(); say(`${list.length} photo(s) saved on this phone. They upload when you have signal.`, true); }
          catch { say('This phone cannot keep photos offline. Connect to upload them.'); }
        };
        if (!navigator.onLine) return keepOffline(files);
        try {
          // The server takes up to 6 files per request, so send larger picks in batches
          for (let i = 0; i < files.length; i += 6) {
            const fd = new FormData(); fd.append('stage', inp.dataset.ph); files.slice(i, i + 6).forEach(f => fd.append('photos', f));
            const r = await fetch(`/api/crew/${token}/jobs/${id}/photos`, { method: 'POST', headers: authHdr(), body: fd }).then(x => x.json().then(j => ({ ok: x.ok, j }))); if (!r.ok) throw new Error(r.j.error || 'Upload failed'); sent += r.j.ids.length;
          }
          inp.value = ''; say(`${sent} ${inp.dataset.ph.toLowerCase()} photo(s) uploaded. Add more any time.`, true);
        }
        catch (e) { if (isOffline(e)) return keepOffline(files.slice(sent)); say(e.message); }
      });
    });
  }

  // Messages with the office: one conversation, optionally tied to a job. Needs signal.
  async function loadMessages() {
    const box = $('#v-messages'); if (!box) return;
    let list = [];
    try { list = (await get(`/api/crew/${token}/messages`)).messages || []; }
    catch (e) { box.innerHTML = `<h1 style="font-size:22px;margin:4px 0 10px">Messages</h1><div class="msg err">${esc(isOffline(e) ? 'Messages need signal. Connect to read and send messages.' : e.message)}</div>`; return; }
    lastUnread = 0; showUnread(0); // opening the thread marks the office messages read on the server
    const jobs = d ? d.jobs : [];
    box.innerHTML = `<h1 style="font-size:22px;margin:4px 0 4px">Messages</h1><p class="muted">Messages go straight to the office. Pick a job if your message is about one.</p>
      <div class="card">${list.length ? list.map(m => `<div class="bubble ${m.direction === 'crew' ? 'me' : 'office'}"><small>${m.direction === 'crew' ? 'You' : 'Office'} · ${esc(hm(m.created_at))}</small><div>${esc(m.body)}</div></div>`).join('') : '<p class="muted">No messages yet.</p>'}</div>
      <form id="msgForm" class="card"><select id="msgJob" aria-label="About which job"><option value="">General (no job)</option>${jobs.map(j => `<option value="${j.id}"${j.id === pendingMsgJob ? ' selected' : ''}>${esc(fmt(j.date))} · ${esc(j.title)}</option>`).join('')}</select>
        <textarea id="msgBody" rows="3" maxlength="1000" placeholder="Write a message to the office" style="margin-top:8px"></textarea>
        <button type="submit" class="primary big" style="margin-top:8px;width:100%">Send to office</button></form>`;
    box.querySelector('#msgForm').onsubmit = async ev => {
      ev.preventDefault();
      const body = box.querySelector('#msgBody').value.trim(); if (!body) return say('Write a message first.');
      const vid = box.querySelector('#msgJob').value;
      try { await post(`/api/crew/${token}/messages`, { body, visit_id: vid ? Number(vid) : null }); say('Message sent to the office.', true); loadMessages(); }
      catch (e) { say(isOffline(e) ? 'Messages need signal. Try again when you are connected.' : e.message); }
    };
  }

  // New office messages: a count on the Messages tab, and a notice when one arrives while the crew member is on another screen.
  let lastUnread = 0;
  function showUnread(n) {
    const tab = document.querySelector('[data-view="messages"]'); if (!tab) return;
    let dot = tab.querySelector('.unread-dot');
    if (!n) { if (dot) dot.remove(); return; }
    if (!dot) {
      dot = document.createElement('span'); dot.className = 'unread-dot'; dot.setAttribute('aria-label', 'unread messages');
      dot.style.cssText = 'display:inline-block;min-width:18px;padding:0 5px;margin-left:4px;border-radius:9px;background:#b3261e;color:#fff;font-size:12px;line-height:18px;text-align:center';
      tab.appendChild(dot);
    }
    dot.textContent = String(n);
  }
  async function checkMessages() {
    if (document.hidden || !navigator.onLine) return;
    let n = 0;
    try { n = Number((await get(`/api/crew/${token}/messages/unread`)).unread) || 0; } catch { return; } // quietly skip if signed out or offline
    if (n > lastUnread && view !== 'messages') say(`${n === 1 ? 'A new message' : n + ' new messages'} from the office. Tap Messages to read ${n === 1 ? 'it' : 'them'}.`, true);
    lastUnread = n; showUnread(n);
  }

  // Navigation: the tab bar, the quick actions and the Today / Upcoming / Completed switch
  document.addEventListener('click', e => {
    const v = e.target.closest('[data-view], [data-view-go]');
    if (v) { view = v.dataset.view || v.dataset.viewGo; say(''); render(); if (view === 'messages') loadMessages(); scrollTo(0, 0); return; }
    const s = e.target.closest('[data-sub]');
    if (s) { sub = s.dataset.sub; render(); }
  });

  // Loads today's jobs from the server; if the phone is offline, shows the copy saved on this phone.
  async function refresh() {
    try {
      d = await get('/api/crew/' + token);
      offlineAt = null; store.set(KEY_DAY, { at: Date.now(), data: d });
    } catch (e) {
      if (e.status === 401 && token === 'me') { try { localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ } return showSignIn(); }
      if (!isOffline(e)) { $('#sub').textContent = ''; return say(e.message); }
      const saved = store.get(KEY_DAY, null);
      if (!saved) { $('#sub').textContent = ''; return say('You are offline and this phone has no saved jobs yet. Connect once to load them.'); }
      d = saved.data; offlineAt = saved.at;
    }
    render();
  }

  // Keeps the jobs current on its own: when the phone comes back to the page, and every two minutes. Skipped while anything is being typed.
  const typing = () => { const el = document.activeElement; if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true; return [...document.querySelectorAll('textarea, input')].some(x => !['file', 'checkbox', 'search'].includes(x.type) && String(x.value || '').trim() !== ''); };
  const quietRefresh = () => { if (!document.hidden && navigator.onLine && !typing() && !flushing) refresh().catch(() => {}); };
  document.addEventListener('visibilitychange', quietRefresh);
  setInterval(quietRefresh, 120000);
  setInterval(checkMessages, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkMessages(); });
  checkMessages();
  window.addEventListener('online', async () => { await flush(); await refresh(); flushPhotos(); });
  setInterval(() => { if (queue().length) flush().then(banner); flushPhotos(); }, 30000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/crew-sw.js').catch(() => { /* the page works without it */ });
  refresh().then(() => flush()).then(() => { if (!queue().length && d) refresh(); }).then(() => flushPhotos());
})();

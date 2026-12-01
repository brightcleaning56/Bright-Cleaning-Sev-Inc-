// Client approval page for a unit request. The token in the link is the only key; the page shows only that request.
(function () {
  var box = document.getElementById('box');
  var token = decodeURIComponent(location.pathname.split('/').pop() || '');
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(v) { return '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function show(r) {
    var approved = r.status === 'Approved';
    var when = r.approved_at ? new Date(r.approved_at).toLocaleDateString() : '';
    box.innerHTML =
      '<dl>' +
      '<dt>Service</dt><dd>' + esc(r.service) + '</dd>' +
      '<dt>Unit</dt><dd>' + esc(r.unit || 'Unit') + '</dd>' +
      '<dt>Conditions</dt><dd>Unit: ' + esc(r.unit_condition) + ' · Building: ' + esc(r.build_condition) + '</dd>' +
      '<dt>Price</dt><dd class="amount">' + money(r.amount) + '</dd>' +
      '</dl>' +
      (approved
        ? '<p class="msg ok">Approved' + (when ? ' on ' + esc(when) : '') + '. Thank you. We will schedule the work and send the invoice.</p>'
        : '<form id="f"><label for="nm">Type your full name to approve this price<input type="text" id="nm" name="name" autocomplete="name" maxlength="200" required></label>' +
          '<button type="submit" id="go">Approve</button>' +
          '<p class="note">By approving, you agree to the price shown for this unit. If something is wrong, call the office before you approve.</p>' +
          '<p class="msg err hidden" id="em"></p></form>');
    var f = document.getElementById('f');
    if (f) f.onsubmit = function (ev) {
      ev.preventDefault();
      var name = document.getElementById('nm').value.trim(), btn = document.getElementById('go'), em = document.getElementById('em');
      if (name.length < 2) { em.textContent = 'Please type your name.'; em.classList.remove('hidden'); return; }
      btn.disabled = true; btn.textContent = 'Approving…';
      fetch('/api/unit-requests/' + encodeURIComponent(token) + '/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) })
        .then(function (res) { return res.json().then(function (j) { return { ok: res.ok, j: j }; }); })
        .then(function (x) {
          if (!x.ok) throw new Error(x.j.error || 'Could not record your approval. Please call the office.');
          return load();
        })
        .catch(function (e) { btn.disabled = false; btn.textContent = 'Approve'; em.textContent = e.message; em.classList.remove('hidden'); });
    };
  }
  function load() {
    return fetch('/api/unit-requests/' + encodeURIComponent(token)).then(function (res) {
      if (res.status === 404) { box.innerHTML = '<p class="msg err">This link is not valid. Please call the office at +1 (515) 303-3024.</p>'; return null; }
      return res.json().then(function (j) { show(j.request); return j.request; });
    }).catch(function () { box.innerHTML = '<p class="msg err">We could not load this request. Please try again or call the office at +1 (515) 303-3024.</p>'; });
  }
  if (!token) box.innerHTML = '<p class="msg err">This link is not valid.</p>'; else load();
})();

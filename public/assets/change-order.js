// Client approval page for a contract change order. The token in the link is the only key; the page shows only that change.
(function () {
  var box = document.getElementById('box');
  var token = decodeURIComponent(location.pathname.split('/').pop() || '');
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(v) { return '$' + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function show(r) {
    var approved = r.status === 'Approved';
    if (r.status === 'Cancelled') { box.innerHTML = '<p class="msg err">This change was cancelled. The contract keeps its current price. Please call the office at +1 (515) 303-3024 with any questions.</p>'; return; }
    var when = r.approved_at ? new Date(r.approved_at).toLocaleDateString() : '';
    var change = Number(r.delta);
    var word = change > 0 ? 'increase' : 'decrease';
    box.innerHTML =
      '<dl>' +
      '<dt>Contract</dt><dd>' + esc(r.contract_title) + '</dd>' +
      '<dt>Current price</dt><dd>' + money(r.previous_value) + '</dd>' +
      '<dt>New price</dt><dd class="amount">' + money(r.new_value) + '</dd>' +
      '<dt>Change</dt><dd>' + money(Math.abs(change)) + ' ' + word + '</dd>' +
      '<dt>Reason</dt><dd>' + esc(r.reason) + '</dd>' +
      '</dl>' +
      (approved
        ? '<p class="msg ok">Approved' + (when ? ' on ' + esc(when) : '') + '. Thank you. Invoices from now on use the new price.</p>'
        : '<form id="f"><label for="nm">Type your full name to approve this change<input type="text" id="nm" name="name" autocomplete="name" maxlength="200" required></label>' +
          '<button type="submit" id="go">Approve the change</button>' +
          '<p class="note">By approving, you agree to the new contract price. Work already invoiced is not changed. If something is wrong, call the office before you approve.</p>' +
          '<p class="msg err hidden" id="em"></p></form>');
    var f = document.getElementById('f');
    if (f) f.onsubmit = function (ev) {
      ev.preventDefault();
      var name = document.getElementById('nm').value.trim(), btn = document.getElementById('go'), em = document.getElementById('em');
      if (name.length < 2) { em.textContent = 'Please type your name.'; em.classList.remove('hidden'); return; }
      btn.disabled = true; btn.textContent = 'Approving…';
      fetch('/api/change-orders/' + encodeURIComponent(token) + '/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) })
        .then(function (res) { return res.json().then(function (j) { return { ok: res.ok, j: j }; }); })
        .then(function (x) {
          if (!x.ok) throw new Error(x.j.error || 'Could not record your approval. Please call the office.');
          return load();
        })
        .catch(function (e) { btn.disabled = false; btn.textContent = 'Approve the change'; em.textContent = e.message; em.classList.remove('hidden'); });
    };
  }
  function load() {
    return fetch('/api/change-orders/' + encodeURIComponent(token)).then(function (res) {
      if (res.status === 404) { box.innerHTML = '<p class="msg err">This link is not valid. Please call the office at +1 (515) 303-3024.</p>'; return null; }
      return res.json().then(function (j) { show(j.change_order); return j.change_order; });
    }).catch(function () { box.innerHTML = '<p class="msg err">We could not load this change. Please try again or call the office at +1 (515) 303-3024.</p>'; });
  }
  if (!token) box.innerHTML = '<p class="msg err">This link is not valid.</p>'; else load();
})();

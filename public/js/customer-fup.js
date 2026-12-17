'use strict';
/* Customer 360 per-customer FUP override card + modal.
   Reads effective config from usage-records (single getEffectiveFupConfig
   helper server-side); writes via admin-only /api/customers/:id/fup*. */
(function () {
  var app = document.getElementById('app');
  var card = document.getElementById('fup360Card');
  if (!app || !card) return;
  var id = app.dataset.id;
  var $ = function (x) { return document.getElementById(x); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var tr = function (k, f) {
    try {
      var lang = localStorage.getItem('faz_preferred_lang') || 'en';
      var d = (window.FazI18n && window.FazI18n.dictionaries) || {};
      return (d[lang] && d[lang][k]) || (d.en && d.en[k]) || f;
    } catch (e) { return f; }
  };
  var fmtBytes = function (b) {
    var n = Number(b || 0);
    if (n >= 1024 ** 3) return (n / (1024 ** 3)).toFixed(1) + ' GB';
    if (n >= 1024 ** 2) return (n / (1024 ** 2)).toFixed(1) + ' MB';
    return n + ' B';
  };
  var api = function (url, opts) {
    return fetch(url, Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/json' } }, opts || {}))
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok || d.success === false) throw new Error(d.message || 'Request failed'); return d; }); });
  };
  var current = null;
  function status(msg, ok) {
    var el = $('fup360Status');
    if (el) { el.textContent = msg || ''; el.className = 'small mt-2 ' + (ok ? 'text-success' : 'text-danger'); }
  }
  function render(fup) {
    current = fup || {};
    var body = $('fup360Body');
    if (!body) return;
    var mode = current.mode || 'inherit';
    var modeLabel = mode === 'exempt' ? tr('fup_mode_exempt', 'Exempt (no FUP)')
      : mode === 'custom' ? tr('fup_mode_custom', 'Custom for this customer')
      : tr('fup_mode_inherit', 'Package default');
    var badge = current.throttled
      ? '<span class="badge text-bg-danger">' + esc(tr('fup_throttled_badge', 'Throttled (FUP)')) + '</span>'
      : current.exempt
        ? '<span class="badge text-bg-secondary">' + esc(tr('fup_mode_exempt', 'Exempt (no FUP)')) + '</span>'
        : current.enabled && current.actionMode === 'warn_only'
          ? '<span class="badge text-bg-info">' + esc(tr('fup_warn_only_badge', 'Warn only')) + '</span>'
          : current.enabled
          ? '<span class="badge text-bg-light border">' + esc(tr('fup_on', 'FUP on')) + '</span>'
          : '<span class="badge text-bg-light border">' + esc(tr('fup_off_label', 'FUP off')) + '</span>';
    var html = '<div class="d-flex align-items-center gap-2 flex-wrap">' + badge +
      '<span class="small text-muted">' + esc(modeLabel) + (current.manualForced ? ' · ' + esc(tr('fup_manual_forced', 'Applied manually')) : '') + '</span></div>';
    if (current.enabled && current.capBytes) {
      var pct = Math.min(100, Number(current.percentUsed || 0));
      html += '<div class="progress mt-3" style="height:8px"><div class="progress-bar ' + (current.throttled ? 'bg-danger' : pct >= Number(current.warnPercent || 80) ? 'bg-warning' : 'bg-success') + '" style="width:' + pct + '%"></div></div>' +
        '<div class="small text-muted mt-1">' + esc(fmtBytes(current.usedBytes)) + ' / ' + esc(fmtBytes(current.capBytes)) + ' (' + esc(String(current.percentUsed == null ? 0 : current.percentUsed)) + '%)' +
        (current.rateLimit ? ' · ' + esc(current.rateLimit) : '') + '</div>';
    }
    body.innerHTML = html;
    var applyBtn = $('fup360ApplyBtn'), restoreBtn = $('fup360RestoreBtn');
    if (applyBtn) applyBtn.disabled = !current.enabled || current.throttled || current.actionMode === 'warn_only';
    if (restoreBtn) restoreBtn.disabled = !current.throttled && !current.manualForced;
  }
  function load() {
    return api('/api/customers/' + encodeURIComponent(id) + '/usage-records')
      .then(function (d) { render(d.fup); })
      .catch(function (e) { status(e.message, false); });
  }
  var fupDirtyApi = null;
  function modalError(msg) {
    var modalEl = $('fup360Modal');
    if (!modalEl) return;
    var errEl = $('fup360ModalError');
    if (!errEl) {
      var body = modalEl.querySelector('.modal-body');
      if (!body) return;
      errEl = document.createElement('div');
      errEl.id = 'fup360ModalError';
      errEl.className = 'alert alert-danger small mt-3 mb-0 d-none';
      errEl.setAttribute('role', 'alert');
      body.appendChild(errEl);
    }
    if (msg) {
      errEl.textContent = msg;
      errEl.classList.remove('d-none');
    } else {
      errEl.textContent = '';
      errEl.classList.add('d-none');
    }
  }
  function fillModal() {
    var o = (current && current.override) || {};
    $('fup360Mode').value = o.mode || 'inherit';
    $('fup360CapGb').value = o.customCapGb == null ? '' : o.customCapGb;
    $('fup360Rate').value = o.customRateLimit || '';
    $('fup360Profile').value = o.customThrottleProfile || '';
    $('fup360Reset').value = o.customResetMode || 'cycle';
    $('fup360ActionMode').value = o.customActionMode === 'warn_only' ? 'warn_only' : 'throttle';
    toggleCustom();
    modalError('');
    if (fupDirtyApi) fupDirtyApi.refreshBaseline();
  }
  function toggleCustom() {
    var show = $('fup360Mode').value === 'custom';
    document.querySelectorAll('.fup360-custom').forEach(function (el) { el.classList.toggle('d-none', !show); });
  }
  document.addEventListener('DOMContentLoaded', function () {
    load();
    var editBtn = $('fup360EditBtn');
    if (editBtn) editBtn.addEventListener('click', function () {
      fillModal();
      var modal = window.bootstrap && bootstrap.Modal.getOrCreateInstance($('fup360Modal'));
      if (modal) modal.show();
    });
    var modeSel = $('fup360Mode');
    if (modeSel) modeSel.addEventListener('change', toggleCustom);
    var saveBtn = $('fup360SaveBtn');
    var modalEl = $('fup360Modal');
    var saveFup = async function () {
      modalError('');
      var d = await api('/api/customers/' + encodeURIComponent(id) + '/fup', {
        method: 'PUT',
        body: JSON.stringify({
          mode: $('fup360Mode').value,
          customCapGb: $('fup360CapGb').value || null,
          customRateLimit: $('fup360Rate').value.trim() || null,
          customThrottleProfile: $('fup360Profile').value.trim() || null,
          customResetMode: $('fup360Reset').value,
          customActionMode: $('fup360ActionMode').value,
        }),
      });
      var modal = window.bootstrap && bootstrap.Modal.getInstance($('fup360Modal'));
      if (modal) modal.hide();
      status(d.message || 'Saved.', true);
      await load();
    };
    if (saveBtn && modalEl && window.FazDirtySave) {
      modalError('');
      fupDirtyApi = window.FazDirtySave.attach({
        container: modalEl,
        button: saveBtn,
        mode: 'edit',
        errorElement: '#fup360ModalError',
        onSave: saveFup
      });
    } else if (saveBtn) {
      saveBtn.addEventListener('click', function () {
        saveBtn.disabled = true;
        saveFup()
          .catch(function (e) { modalError(e.message || 'Save failed'); status(e.message, false); })
          .finally(function () { saveBtn.disabled = false; });
      });
    }
    var applyBtn = $('fup360ApplyBtn');
    if (applyBtn) applyBtn.addEventListener('click', function () {
      if (!window.confirm(tr('fup_apply_confirm', 'Apply FUP now? The customer will be moved to the throttle profile and reconnected.'))) return;
      var run = async function () {
        status('Applying FUP…', true);
        try {
          var d = await api('/api/customers/' + encodeURIComponent(id) + '/fup/apply', { method: 'POST', body: '{}' });
          status(d.message || 'FUP applied.', true);
          await load();
        } catch (e) { status(e.message || 'Failed to apply FUP.', false); }
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) {
        return window.FazDirtySave.runAction(applyBtn, run, {
          busyLabel: 'Applying…',
          restoreDisabled: function () { return !current || !current.enabled || current.throttled || current.actionMode === 'warn_only'; }
        });
      }
      applyBtn.disabled = true;
      run().finally(function () { applyBtn.disabled = !current || !current.enabled || current.throttled || current.actionMode === 'warn_only'; });
    });
    var restoreBtn = $('fup360RestoreBtn');
    if (restoreBtn) restoreBtn.addEventListener('click', function () {
      if (!window.confirm(tr('fup_restore_confirm', 'Restore full speed now? The customer will be reconnected and given a fresh FUP quota cycle.'))) return;
      var run = async function () {
        status('Restoring full speed…', true);
        try {
          var d = await api('/api/customers/' + encodeURIComponent(id) + '/fup/restore', { method: 'POST', body: '{}' });
          status(d.message || 'Full speed restored.', true);
          await load();
        } catch (e) { status(e.message || 'Failed to restore full speed.', false); }
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) {
        return window.FazDirtySave.runAction(restoreBtn, run, {
          busyLabel: 'Restoring…',
          restoreDisabled: function () { return !current || (!current.throttled && !current.manualForced); }
        });
      }
      restoreBtn.disabled = true;
      run().finally(function () { restoreBtn.disabled = !current || (!current.throttled && !current.manualForced); });
    });
  });
})();

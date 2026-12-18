(function () {
  'use strict';
  const { api, escapeHtml, money, date, getJson, showError, clearError } = window.ResellerWorkspace;

  async function loadWalletSection() {
    const ledgerBody = document.getElementById('resellerWalletLedgerRows');
    const reqWrap = document.getElementById('resellerTopupRequestsWrap');
    if (!ledgerBody) return;
    try {
      const data = await getJson(api + '/wallet');
      const requests = Array.isArray(data.topupRequests) ? data.topupRequests : [];
      if (reqWrap) {
        if (requests.length) {
          reqWrap.innerHTML = '<div class="small fw-semibold text-uppercase text-secondary mb-2">Recent Top-Up Requests</div>' +
            '<div class="d-flex flex-wrap gap-2">' +
            requests.slice(0, 6).map(r => {
              const cls = r.status === 'approved' ? 'text-bg-success' : (r.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning');
              return '<span class="badge rounded-pill ' + cls + ' px-3 py-2">' + escapeHtml(money(r.amount)) + ' · ' + escapeHtml(r.payment_method) + ' · ' + escapeHtml(r.status) + '</span>';
            }).join('') + '</div>';
        } else {
          reqWrap.innerHTML = '';
        }
      }
      const entries = Array.isArray(data.ledgerEntries) ? data.ledgerEntries : [];
      if (!entries.length) {
        ledgerBody.innerHTML = '<tr><td colspan="4" class="text-center text-secondary py-3">No wallet ledger transactions recorded yet.</td></tr>';
        return;
      }
      ledgerBody.innerHTML = entries.slice(0, 20).map(e => {
        const isCredit = ['wallet_topup', 'receivable_settlement'].includes(String(e.entry_type || ''));
        return '<tr><td class="small text-nowrap">' + escapeHtml(date(e.created_at)) + '</td>' +
          '<td><span class="badge rounded-pill ' + (isCredit ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(e.entry_type || '') + '</span></td>' +
          '<td class="fw-semibold ' + (isCredit ? 'text-success' : 'text-danger') + '">' + (isCredit ? '+' : '-') + money(e.amount) + '</td>' +
          '<td class="small">' + escapeHtml(e.description || '—') + '</td></tr>';
      }).join('');
    } catch (_) {
      ledgerBody.innerHTML = '<tr><td colspan="4" class="text-center text-secondary py-3">Wallet ledger is temporarily unavailable.</td></tr>';
    }
  }

  async function loadDashboard() {
    clearError();
    const grid = document.getElementById('popGrid');
    try {
      const overview = await getJson(api + '/overview');
      const metrics = overview.metrics || {};
      document.getElementById('metricPops').textContent = metrics.assignedPopCount ?? 0;
      document.getElementById('metricActive').textContent = metrics.activeCustomerCount ?? 0;
      document.getElementById('metricInactive').textContent = metrics.inactiveExpiredCustomerCount ?? 0;
      document.getElementById('metricRenewals').textContent = metrics.monthlyRenewalCount ?? 0;
      document.getElementById('metricCollection').textContent = 'Collection: ' + money(metrics.monthlyCollectionAmount);
      const account = overview.billingAccount || {};
      const prepaid = account.billing_mode === 'prepaid';
      const amount = prepaid ? account.wallet_balance : account.availableCredit;
      document.getElementById('metricAccountBalance').textContent = amount == null ? 'Unavailable' : money(amount);
      document.getElementById('metricAccountFoot').textContent = prepaid
        ? 'Status: ' + (account.account_status || 'Unknown')
        : 'Credit Limit: ' + money(account.credit_limit) + ' · Due: ' + money(account.receivable_balance);
      const pops = overview.pops || [];
      document.getElementById('popCount').textContent = pops.length + ' POP' + (pops.length === 1 ? '' : 's');
      if (!pops.length) {
        grid.innerHTML = '<div class="empty-state"><i class="bi bi-diagram-3 d-block mb-2"></i>No POPs are currently assigned to this account.</div>';
      } else {
        grid.innerHTML = pops.map(pop => {
          const status = String(pop.status || 'active').toLowerCase();
          const statusClass = status === 'active' ? 'is-active' : 'is-inactive';
          const services = [pop.pppoe_enabled ? 'PPPoE' : '', pop.hotspot_enabled ? 'Hotspot' : ''].filter(Boolean).join(' · ') || 'Configured';
          return '<article class="pop-card"><div class="pop-card-content">' +
            '<div class="pop-card-heading"><div class="pop-name">' + escapeHtml(pop.name) + '</div>' +
            '<span class="pop-status-badge ' + statusClass + '">' + escapeHtml(status) + '</span></div>' +
            '<div class="pop-meta"><span><i class="bi bi-geo-alt me-1"></i>' + escapeHtml(pop.area_zone || 'Coverage area') + '</span>' +
            '<span><i class="bi bi-broadcast me-1"></i>' + escapeHtml(services) + '</span></div></div></article>';
        }).join('');
      }
      await loadWalletSection();
    } catch (error) {
      showError(error.message);
      grid.innerHTML = '<div class="col-12 text-danger small">Assigned POPs and network metrics could not be loaded.</div>';
    }
  }

  function openTopupRequestModal(billingMode) {
    const form = document.getElementById('resellerTopupRequestForm');
    if (form) form.reset();
    const err = document.getElementById('resellerTopupReqError');
    const ok = document.getElementById('resellerTopupReqSuccess');
    if (err) { err.textContent = ''; err.classList.add('d-none'); }
    if (ok) { ok.textContent = ''; ok.classList.add('d-none'); }
    const message = document.getElementById('resellerBalanceGuidanceText');
    if (message) {
      message.textContent = billingMode === 'postpaid'
        ? 'Submit your postpaid receivable settlement details below. Your administrator will verify and credit your account.'
        : 'Submit your wallet top-up payment details below. Your administrator will verify and credit your wallet in 1 click.';
    }
    const modal = document.getElementById('resellerBalanceGuidanceModal');
    if (!modal || !window.bootstrap || !window.bootstrap.Modal) {
      showError('Top-up request dialog is unavailable. Please refresh the page and try again.');
      return;
    }
    window.bootstrap.Modal.getOrCreateInstance(modal).show();
  }

  document.addEventListener('click', function (event) {
    const trigger = event.target.closest('#resellerBalanceGuidance, #openTopupRequestBtn');
    if (!trigger) return;
    openTopupRequestModal(trigger.dataset.billingMode || 'prepaid');
  });

  document.addEventListener('submit', async function (event) {
    const form = event.target;
    if (!form || form.id !== 'resellerTopupRequestForm') return;
    event.preventDefault();
    const btn = document.getElementById('resellerTopupSubmitBtn');
    const err = document.getElementById('resellerTopupReqError');
    const ok = document.getElementById('resellerTopupReqSuccess');
    if (err) err.classList.add('d-none');
    if (ok) ok.classList.add('d-none');
    if (!form.reportValidity()) return;
    const payload = {
      amount: String(form.elements.amount.value || '').trim(),
      payment_method: form.elements.payment_method.value,
      reference_code: String(form.elements.reference_code.value || '').trim(),
      notes: String(form.elements.notes.value || '').trim()
    };
    if (btn) btn.disabled = true;
    try {
      const resp = await fetch(api + '/topup-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.success) throw new Error(data.message || 'Unable to submit top-up request.');
      if (ok) { ok.textContent = data.message || 'Top-up request submitted.'; ok.classList.remove('d-none'); }
      form.reset();
      await loadWalletSection();
    } catch (error) {
      if (err) { err.textContent = error.message || 'Unable to submit top-up request.'; err.classList.remove('d-none'); }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.addEventListener('DOMContentLoaded', () => { if (document.getElementById('popGrid')) loadDashboard(); });
})();

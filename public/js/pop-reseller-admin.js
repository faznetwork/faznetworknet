console.log('>>> RUNNING DUAL-SERVICE POP ADMIN BUILD V11 <<<');
(function () {
  'use strict';

  const API = '/api';
  const state = { pops: [], resellers: [], ipPools: [], activeView: null, busy: false };

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  async function apiRequest(path, options) {
    const opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {});
    opts.headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const response = await fetch(API + path, opts);
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      const parseError = new Error('The server returned an unreadable response (' + response.status + ').');
      parseError.status = response.status;
      parseError.cause = error;
      throw parseError;
    }
    if (!response.ok || payload.success === false) {
      const requestError = new Error(payload.message || payload.error || ('Request failed with HTTP ' + response.status + '.'));
      requestError.status = response.status;
      requestError.payload = payload;
      throw requestError;
    }
    return payload;
  }

  function formatMoney(value, type) {
    const amount = Number(value || 0);
    return (type === 'fixed' ? '৳' : '') + amount.toLocaleString('en-BD', { maximumFractionDigits: 2 }) + (type === 'percentage' ? '%' : '');
  }

  function statusPill(status) {
    const key = String(status || 'inactive').toLowerCase();
    const map = {
      pending: ['warning', 'Pending'],
      active: ['success', 'Active'],
      expired: ['danger', 'Expired'],
      inactive: ['secondary', 'Inactive']
    };
    const item = map[key] || map.inactive;
    return '<span class="badge rounded-pill text-bg-' + item[0] + '">' + item[1] + '</span>';
  }

  function statusButton(status, id, kind, activationLocked) {
    const active = String(status).toLowerCase() === 'active';
    const locked = !active && Boolean(activationLocked);
    return '<button type="button" class="btn btn-sm ' + (active ? 'btn-outline-warning' : 'btn-outline-success') +
      '" data-action="toggle-' + kind + '" data-id="' + escapeHtml(id) + '" data-status="' + (active ? 'inactive' : 'active') + '"' +
      (locked ? ' disabled title="This invitation must be accepted and a password set before activation."' : '') + '>' +
      (active ? 'Set Inactive' : 'Set Active') + '</button>';
  }

  function rootView(id, title) {
    const host = document.getElementById('dynamicPageContent');
    if (!host) throw new Error('Admin content container #dynamicPageContent is unavailable.');
    let section = document.getElementById(id);
    if (!section) {
      section = document.createElement('section');
      section.id = id;
      section.className = 'admin-view faz-pop-reseller-view';
      host.appendChild(section);
    }
    state.activeView = id;
    if (typeof window.switchView === 'function') window.switchView(id.replace(/^view-/, ''));
    if (typeof window.setPageTitleSafe === 'function') window.setPageTitleSafe(title);
    return section;
  }

  function errorBanner(message) {
    return '<div class="alert alert-danger d-flex align-items-start gap-2" role="alert"><i class="bi bi-exclamation-triangle-fill mt-1"></i><div>' +
      escapeHtml(message) + '</div></div>';
  }

  function showToast(message, type) {
    const tone = type === 'success' ? 'success' : (type === 'warning' ? 'warning' : 'danger');
    let host = document.getElementById('fprToastContainer');
    if (!host) {
      host = document.createElement('div');
      host.id = 'fprToastContainer';
      host.className = 'toast-container position-fixed top-0 end-0 p-3';
      host.style.zIndex = '1090';
      document.body.appendChild(host);
    }
    const toast = document.createElement('div');
    toast.className = 'toast align-items-center text-bg-' + tone + ' border-0';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.setAttribute('aria-atomic', 'true');
    const row = document.createElement('div');
    row.className = 'd-flex';
    const body = document.createElement('div');
    body.className = 'toast-body';
    body.textContent = message;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn-close btn-close-white me-2 m-auto';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', function () { toast.remove(); });
    row.appendChild(body);
    row.appendChild(close);
    toast.appendChild(row);
    host.appendChild(toast);
    if (window.bootstrap && window.bootstrap.Toast) {
      window.bootstrap.Toast.getOrCreateInstance(toast, { delay: 5000 }).show();
    } else {
      toast.classList.add('show');
      window.setTimeout(function () { toast.remove(); }, 5000);
    }
  }

  function clearFieldErrors(form) {
    form.querySelectorAll('.is-invalid').forEach(function (field) {
      field.classList.remove('is-invalid');
      field.removeAttribute('aria-invalid');
    });
    form.querySelectorAll('[data-fpr-field-error="1"]').forEach(function (node) { node.remove(); });
  }

  function mapPopFieldErrors(error, container) {
    const payload = error && error.payload ? error.payload : {};
    const supplied = payload.errors || payload.validationErrors || payload.details;
    const mapped = {};
    if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) {
      Object.keys(supplied).forEach(function (key) {
        const item = supplied[key];
        mapped[key] = Array.isArray(item) ? item.join(' ') : String(item && item.message ? item.message : item);
      });
    }
    const message = String(error && error.message || '');
    if (!Object.keys(mapped).length) {
      const rules = [
        ['name', /pop name|name is required|name.*100 characters/i],
        ['area_zone', /area.?zone/i],
        ['reseller_id', /reseller/i],
        ['vlan_id', /vlan/i],
        ['pppoe_ip_pool', /pppoe.*pool|ip pool/i],
        ['pppoe_server', /pppoe server/i],
        ['pppoe_interface', /pppoe interface/i],
        ['hotspot_ip_pool', /hotspot.*pool/i],
        ['hotspot_server', /hotspot server/i],
        ['commission_type', /commission_type|commission type/i],
        ['commission_rate', /commission_rate|commission rate|commission.*rate/i]
      ];
      const match = rules.find(function (rule) { return rule[1].test(message); });
      if (match) mapped[match[0]] = message;
    }
    Object.keys(mapped).forEach(function (name) {
      const field = container.querySelector('[name="' + name + '"]');
      if (!field || !field.classList) return;
      field.classList.add('is-invalid');
      field.setAttribute('aria-invalid', 'true');
      const feedback = document.createElement('div');
      feedback.className = 'invalid-feedback d-block';
      feedback.dataset.fprFieldError = '1';
      feedback.textContent = mapped[name];
      field.insertAdjacentElement('afterend', feedback);
    });
    return Object.keys(mapped).length > 0;
  }

  function sharedStyles() {
    return '<style id="fazPopResellerStyles">' +
      '.faz-pop-reseller-view{min-width:0;width:100%;max-width:100%;overflow-x:clip;color:#0f172a;font-family:var(--reseller-font,Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif);font-size:var(--reseller-body-size,14px);font-weight:var(--reseller-body-weight,400);line-height:var(--reseller-body-line-height,1.55)}' +
      '.faz-pop-reseller-view .fpr-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px}' +
      '.faz-pop-reseller-view .fpr-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:18px}' +
      '.faz-pop-reseller-view .fpr-metric{background:#28476a;border:1px solid rgba(255,255,255,.18);border-radius:14px;padding:16px;min-width:0;color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 3px 10px rgba(15,23,42,.12)}.faz-pop-reseller-view .fpr-metric--pops{background:#397568}.faz-pop-reseller-view .fpr-metric--customers{background:#4f7953}.faz-pop-reseller-view .fpr-metric--resellers{background:#317c7a}.faz-pop-reseller-view .fpr-metric--issued{background:#665c7e}.faz-pop-reseller-view .fpr-metric--active{background:#80545d}.faz-pop-reseller-view .fpr-metric--inactive{background:#6f6a58}.faz-pop-reseller-view .fpr-metric--gross{background:#707845}.faz-pop-reseller-view .fpr-metric--commission{background:#866042}.faz-pop-reseller-view .fpr-metric--owner{background:#77586e}.faz-pop-reseller-view .fpr-metric--monthly{background:#486e63}.faz-pop-reseller-view .fpr-metric--weekly{background:#6f6260}.faz-pop-reseller-view .fpr-metric:hover{background:#64748b}' +
      '.faz-pop-reseller-view .fpr-metric-head{display:flex;align-items:center;justify-content:space-between;gap:8px}.faz-pop-reseller-view .fpr-metric-label{font-size:12px;color:#fff;font-weight:500;text-transform:uppercase;letter-spacing:.04em}.faz-pop-reseller-view .fpr-metric-icon{font-size:18px;color:#fff}' +
      '.faz-pop-reseller-view .fpr-metric-value{font-size:clamp(22px,3vw,30px);font-weight:500;color:#fff;overflow-wrap:anywhere;margin-top:5px}.faz-pop-reseller-view .fpr-metric .fpr-muted{color:#fff!important;opacity:1}' +
      '.faz-pop-reseller-view .fpr-card{border:1px solid #e2e8f0;border-radius:14px;background:#fff;overflow:hidden}' +
      '.faz-pop-reseller-view .fpr-card-head{padding:14px 16px;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-weight:500}' +
      '.faz-pop-reseller-view .fpr-heading p,.faz-pop-reseller-view .fpr-muted{font-weight:400}' +
      '.faz-pop-reseller-view .fpr-heading h1,.faz-pop-reseller-view .modal-title{font-size:var(--reseller-heading-size,1.125rem);line-height:var(--reseller-heading-line-height,1.35);font-weight:var(--reseller-heading-weight,600);letter-spacing:var(--reseller-heading-letter-spacing,-.02em)}' +
      '.faz-pop-reseller-view .badge{font-weight:600}' +
      '.faz-pop-reseller-view .fpr-table{margin:0;min-width:1440px;font-size:13px}' +
      '.faz-pop-reseller-view .fpr-table th{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.035em;color:#64748b;white-space:nowrap;background:#f8fafc}' +
      '.faz-pop-reseller-view .fpr-table td{vertical-align:middle;font-weight:400}' +
      '.faz-pop-reseller-view .fpr-actions{display:flex;gap:6px;flex-wrap:wrap;min-width:145px}' +
      '.faz-pop-reseller-view .fpr-badges{display:flex;gap:5px;flex-wrap:wrap;max-width:260px}' +
      '.faz-pop-reseller-view .fpr-badge{display:inline-flex;padding:4px 8px;border-radius:999px;background:#ecfdf5;color:#065f46;font-size:11px;font-weight:600;max-width:100%;overflow-wrap:anywhere}' +
      '.faz-pop-reseller-view .fpr-muted{color:#64748b}' +
      '.faz-pop-reseller-view .modal-content{border:0;border-radius:16px;overflow:hidden}' +
      '.faz-pop-reseller-view .modal-header{background:#f8fafc}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body{padding:1.5rem}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body .row.g-3{--bs-gutter-x:1rem;--bs-gutter-y:1rem;min-width:0}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body [class*="col-"]{min-width:0}' +
      '.faz-pop-reseller-view #fprPopModal .form-label{display:block;width:100%;margin:0 0 .5rem;padding:0;line-height:1.45}' +
      '.faz-pop-reseller-view #fprPopModal .form-control,.faz-pop-reseller-view #fprPopModal .form-select{display:block;width:100%;min-width:0;box-sizing:border-box}' +
      '.faz-pop-reseller-view #fprPopModal .input-group{display:flex;flex-wrap:nowrap;width:100%;min-width:0}' +
      '.faz-pop-reseller-view #fprPopModal .border.rounded-3{min-width:0}' +
      '.faz-pop-reseller-view .form-label{font-size:13px;font-weight:500;color:#334155}' +
      '.faz-pop-reseller-view .form-control,.faz-pop-reseller-view .form-select{min-height:42px;font-weight:400}' +
      '.faz-pop-reseller-view .fpr-loading{padding:40px 16px;text-align:center;color:#64748b}' +
      '@media(max-width:1199.98px){.faz-pop-reseller-view .fpr-metrics{grid-template-columns:repeat(3,minmax(0,1fr))}}' +
      '@media(max-width:767.98px){.faz-pop-reseller-view .fpr-metrics{grid-template-columns:1fr;gap:9px}.faz-pop-reseller-view .fpr-metric{padding:12px}.faz-pop-reseller-view .fpr-heading .btn{width:100%}.faz-pop-reseller-view .modal-dialog{margin:10px auto;max-width:calc(100% - 20px)}.faz-pop-reseller-view .modal-footer .btn{flex:1;min-height:42px}}' +
      '</style>';
  }

  function renderPopManagement(section, error) {
    document.querySelectorAll('#fprPopModal').forEach(function (element) {
      const instance = window.bootstrap && window.bootstrap.Modal && window.bootstrap.Modal.getInstance(element);
      if (instance) instance.dispose();
      element.remove();
    });
    const totalCustomers = state.pops.reduce(function (sum, pop) { return sum + Number(pop.customer_count || 0); }, 0);
    const sum = (key) => state.pops.reduce(function (total, pop) { return total + Number(pop[key] || 0); }, 0);
    const rows = state.pops.map(function (pop, index) {
      const owner = pop.reseller_name || (pop.reseller_id == null ? 'Direct' : '—');
      const commission = formatMoney(pop.commission_rate, pop.commission_type);
      return '<tr>' +
        '<td class="text-secondary">' + (index + 1) + '</td>' +
        '<td><strong>' + escapeHtml(pop.name) + '</strong></td>' +
        '<td>' + escapeHtml(pop.area_zone || '—') + '</td>' +
        '<td>' + escapeHtml(owner) + '</td>' +
        '<td>' + escapeHtml(pop.pppoe_ip_pool || '—') + (pop.pppoe_server ? '<div class="small fpr-muted">' + escapeHtml(pop.pppoe_server) + '</div>' : '') + '</td>' +
        '<td>' + escapeHtml(pop.hotspot_ip_pool || '—') + '</td>' +
        '<td><div class="fpr-badges">' + (pop.pppoe_enabled ? '<span class="fpr-badge">PPPoE</span>' : '') + (pop.hotspot_enabled ? '<span class="fpr-badge">Hotspot</span>' : '') + ((!pop.pppoe_enabled && !pop.hotspot_enabled) ? '<span class="small fpr-muted">No service enabled</span>' : '') + '</div></td>' +
        '<td>' + escapeHtml(commission) + '</td>' +
        '<td>' + Number(pop.customer_count || 0).toLocaleString('en-BD') + '</td>' +
        '<td>' + Number(pop.voucher_issued_count || 0).toLocaleString('en-BD') + '</td>' +
        '<td>' + Number(pop.voucher_active_count || 0).toLocaleString('en-BD') + ' / ' + Number(pop.voucher_inactive_count || 0).toLocaleString('en-BD') + '</td>' +
        '<td>' + formatMoney(pop.voucher_gross_value, 'fixed') + '</td>' +
        '<td>' + formatMoney(pop.voucher_reseller_commission, 'fixed') + '</td>' +
        '<td>' + formatMoney(pop.voucher_owner_income, 'fixed') + '</td>' +
        '<td>' + statusPill(pop.status) + '</td>' +
        '<td><div class="fpr-actions"><button class="btn btn-sm btn-outline-primary" type="button" data-action="edit-pop" data-id="' + escapeHtml(pop.id) + '"><i class="bi bi-pencil me-1"></i>Edit</button>' +
        '<button class="btn btn-sm btn-outline-danger" type="button" data-action="delete-pop" data-id="' + escapeHtml(pop.id) + '" data-name="' + escapeHtml(pop.name) + '"><i class="bi bi-trash3 me-1"></i>Delete</button>' +
        statusButton(pop.status, pop.id, 'pop') + '</div></td></tr>';
    }).join('');
    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success text-uppercase">Network Structure</div><h1 class="h4 fw-bold mb-1">POP Management</h1><p class="text-muted small mb-0">Manage POP ownership and service pools. Voucher finance uses issued reseller batches: owner share is charged to the wallet and the configured commission becomes reseller margin.</p></div>' +
      '<button class="btn btn-success" type="button" data-action="new-pop"><i class="bi bi-plus-lg me-2"></i>Create POP</button></div>' +
      (error ? errorBanner(error) : '') +
      '<div class="fpr-metrics">' +
      '<article class="fpr-metric fpr-metric--pops"><div class="fpr-metric-head"><div class="fpr-metric-label">Total POPs</div><i class="bi bi-diagram-3 fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + state.pops.length.toLocaleString('en-BD') + '</div></article>' +
      '<article class="fpr-metric fpr-metric--customers"><div class="fpr-metric-head"><div class="fpr-metric-label">Total POP Customers</div><i class="bi bi-person-lines-fill fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + totalCustomers.toLocaleString('en-BD') + '</div><div class="small fpr-muted">Customer records assigned to POPs</div></article>' +
      '<article class="fpr-metric fpr-metric--resellers"><div class="fpr-metric-head"><div class="fpr-metric-label">Total Resellers</div><i class="bi bi-people fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + state.resellers.length.toLocaleString('en-BD') + '</div></article>' +
      '<article class="fpr-metric fpr-metric--issued"><div class="fpr-metric-head"><div class="fpr-metric-label">Vouchers Issued</div><i class="bi bi-ticket-perforated fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + sum('voucher_issued_count').toLocaleString('en-BD') + '</div><div class="small fpr-muted">Reseller voucher batches</div></article>' +
      '<article class="fpr-metric fpr-metric--active"><div class="fpr-metric-head"><div class="fpr-metric-label">Active Vouchers</div><i class="bi bi-wifi fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + sum('voucher_active_count').toLocaleString('en-BD') + '</div></article>' +
      '<article class="fpr-metric fpr-metric--inactive"><div class="fpr-metric-head"><div class="fpr-metric-label">Inactive Vouchers</div><i class="bi bi-wifi-off fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">' + sum('voucher_inactive_count').toLocaleString('en-BD') + '</div><div class="small fpr-muted">Unused, expired or archived</div></article>' +
      '<article class="fpr-metric fpr-metric--gross"><div class="fpr-metric-head"><div class="fpr-metric-label">Gross Voucher Value</div><i class="bi bi-cash-stack fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">৳' + sum('voucher_gross_value').toLocaleString('en-BD',{maximumFractionDigits:2}) + '</div></article>' +
      '<article class="fpr-metric fpr-metric--commission"><div class="fpr-metric-head"><div class="fpr-metric-label">Reseller Commission</div><i class="bi bi-percent fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">৳' + sum('voucher_reseller_commission').toLocaleString('en-BD',{maximumFractionDigits:2}) + '</div><div class="small fpr-muted">Issued batch commission / margin</div></article>' +
      '<article class="fpr-metric fpr-metric--owner"><div class="fpr-metric-head"><div class="fpr-metric-label">Owner Income</div><i class="bi bi-wallet2 fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">৳' + sum('voucher_owner_income').toLocaleString('en-BD',{maximumFractionDigits:2}) + '</div><div class="small fpr-muted">Charged to reseller wallet</div></article>' +
      '<article class="fpr-metric fpr-metric--monthly"><div class="fpr-metric-head"><div class="fpr-metric-label">Monthly Owner Income</div><i class="bi bi-calendar3 fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">৳' + sum('voucher_owner_income_month').toLocaleString('en-BD',{maximumFractionDigits:2}) + '</div></article>' +
      '<article class="fpr-metric fpr-metric--weekly"><div class="fpr-metric-head"><div class="fpr-metric-label">Weekly Owner Income</div><i class="bi bi-calendar-week fpr-metric-icon" aria-hidden="true"></i></div><div class="fpr-metric-value">৳' + sum('voucher_owner_income_week').toLocaleString('en-BD',{maximumFractionDigits:2}) + '</div><div class="small fpr-muted">Last 7 days</div></article></div>' +
      '<section class="fpr-card"><div class="fpr-card-head"><div>POP Directory</div><button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-pops"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button></div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr><th>#</th><th>Name</th><th>Area / Zone</th><th>Reseller Owner</th><th>PPPoE IP Pool</th><th>Hotspot IP Pool</th><th>Services</th><th>Commission</th><th>Customers</th><th>Vouchers Issued</th><th>Active / Inactive</th><th>Gross Voucher Value</th><th>Reseller Commission</th><th>Owner Income</th><th>Status</th><th>Actions</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="16" class="text-center text-muted py-4">No POP records found.</td></tr>') +
      '</tbody></table></div></section>' +
      popModalHtml();
    bindSection(section, 'pop');
  }

  function popModalHtml() {
    return '<div class="modal fade" id="fprPopModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">' +
      '<form id="fprPopForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold" id="fprPopModalTitle">Create POP</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprPopFormError"></div><input type="hidden" name="id">' +
      '<div class="row g-3"><div class="col-12 col-md-6"><label class="form-label">POP Name *</label><input class="form-control" name="name" maxlength="100" required></div>' +
      '<div class="col-12 col-md-6"><label class="form-label">Area / Zone</label><input class="form-control" name="area_zone" maxlength="150"></div>' +
      '<div class="col-12 col-md-6"><label class="form-label">Assign Reseller</label><select class="form-select" name="reseller_id" id="fprPopReseller"><option value="">FAZ Direct / Unassigned</option>' +
      state.resellers.filter(function (r) { return r.status === 'active'; }).map(function (r) { return '<option value="' + escapeHtml(r.id) + '">' + escapeHtml(r.name) + ' — ' + escapeHtml(r.email || r.username || '') + '</option>'; }).join('') +
      '</select><div class="form-text" id="fprPopOwnerHelp">Only reseller-owned POPs are managed in this workspace.</div></div>' +
      '<div class="col-12"><div class="border rounded-3 p-3"><div class="form-check form-switch mb-2"><input class="form-check-input" type="checkbox" name="pppoe_enabled" id="fprPppoeEnabled" checked><label class="form-check-label" for="fprPppoeEnabled">Enable PPPoE Broadband</label></div><label class="form-label" for="fprPppoeIpPool">PPPoE IP Pool</label><select class="form-select" name="pppoe_ip_pool" id="fprPppoeIpPool"><option value="">None / Unassigned</option></select><div class="form-text">Optional. When None / Unassigned, the POP inherits the IP pool from each Package MikroTik Profile, so package upgrades and Expired profiles keep working.</div><div class="row g-3 mt-1"><div class="col-12 col-md-6"><label class="form-label" for="fprPppoeServer">PPPoE Server</label><select class="form-select" name="pppoe_server" id="fprPppoeServer"><option value="">Shared server (none)</option></select><div class="form-text">Optional. Populated from the active MikroTik router when available; leave empty to share the ISP Owner main PPPoE server.</div></div><div class="col-12 col-md-6"><label class="form-label" for="fprPppoeInterface">PPPoE Interface</label><input class="form-control" name="pppoe_interface" id="fprPppoeInterface" maxlength="100" placeholder="e.g. ether1"></div></div><label class="form-label mt-3" for="fprPopVlan">PPPoE VLAN ID</label><input class="form-control" type="number" name="vlan_id" id="fprPopVlan" min="1" max="4094"></div></div>' +
      '<div class="col-12"><div class="border rounded-3 p-3"><div class="form-check form-switch mb-2"><input class="form-check-input" type="checkbox" name="hotspot_enabled" id="fprHotspotEnabled"><label class="form-check-label" for="fprHotspotEnabled">Enable Hotspot Wireless / Vouchers</label></div><div class="row g-3"><div class="col-12 col-md-6"><label class="form-label" for="fprHotspotServer">Hotspot Server *</label><input class="form-control" name="hotspot_server" id="fprHotspotServer" maxlength="100" placeholder="hotspot1"></div><div class="col-12 col-md-6"><label class="form-label" for="fprHotspotInterface">Hotspot Interface</label><input class="form-control" name="hotspot_interface" id="fprHotspotInterface" maxlength="100" placeholder="bridge-hotspot"></div><div class="col-12 col-md-6"><label class="form-label" for="fprHotspotIpPool">Hotspot IP Pool *</label><select class="form-select" name="hotspot_ip_pool" id="fprHotspotIpPool"><option value="">None / Unassigned</option></select></div><div class="col-12 col-md-6"><label class="form-label" for="fprHotspotVlan">Hotspot VLAN ID</label><input class="form-control" type="number" name="hotspot_vlan_id" id="fprHotspotVlan" min="1" max="4094"></div></div><div class="form-text mt-2">Hotspot pool is stored on the existing POP Hotspot binding and is never reused for PPPoE.</div></div></div>' +
      '<div class="col-6 col-md-3"><label class="form-label">Commission Type</label><select class="form-select" name="commission_type"><option value="percentage">Percentage</option><option value="fixed">Fixed (৳)</option></select></div>' +
      '<div class="col-6 col-md-3"><label class="form-label">Commission Rate</label><input class="form-control" type="number" name="commission_rate" min="0" step="0.01" value="0" required></div>' +
      '<div class="col-12"><div class="form-text">For reseller voucher batches, a commission above 0 sets the reseller share per voucher (percentage of retail price or fixed taka). The remaining amount is the owner share and is charged to the reseller wallet. At 0, the package wholesale price remains in effect.</div></div></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="button" class="btn btn-success" id="fprPopSave" data-action="save-pop">Save POP</button></div></form></div></div></div>';
  }

  function renderResellerAccess(section, error) {
    const rows = state.resellers.map(function (reseller) {
      const pops = Array.isArray(reseller.assigned_pops) ? reseller.assigned_pops : [];
      const badges = pops.length ? pops.map(function (pop) { return '<span class="fpr-badge">' + escapeHtml(pop.name) + '</span>'; }).join('') : '<span class="small fpr-muted">No POP assigned</span>';
      const status = String(reseller.invite_status || 'inactive').toLowerCase();
      const resend = reseller.status !== 'active' ? '<button type="button" class="btn btn-sm btn-outline-primary" data-action="resend-invite" data-id="' + escapeHtml(reseller.id) + '">Resend Invite</button>' : '';
      const cancel = (status === 'pending' || status === 'expired') ? '<button type="button" class="btn btn-sm btn-outline-danger" data-action="cancel-invite" data-id="' + escapeHtml(reseller.id) + '">Cancel Invite</button>' : '';
      const resetPwdBtn = '<button type="button" class="btn btn-sm btn-outline-secondary" data-action="reset-reseller-password" data-id="' + escapeHtml(reseller.id) + '" data-name="' + escapeHtml(reseller.name) + '" data-email="' + escapeHtml(reseller.email || '') + '"><i class="bi bi-key me-1"></i>Reset Password</button>';
      const deleteBtn = '<button type="button" class="btn btn-sm btn-outline-danger" data-action="delete-reseller" data-id="' + escapeHtml(reseller.id) + '" data-name="' + escapeHtml(reseller.name) + '"><i class="bi bi-trash3 me-1"></i>Delete</button>';
      return '<tr><td><span>' + escapeHtml(reseller.name) + '</span><div class="small fpr-muted">#' + escapeHtml(reseller.id) + '</div></td>' +
        '<td><div>' + escapeHtml(reseller.email || reseller.username || '—') + '</div><div class="small fpr-muted">' + escapeHtml(reseller.phone || '') + '</div></td>' +
        '<td><div class="fpr-badges">' + badges + '</div></td><td>' + statusPill(status) + '</td>' +
        '<td><div class="fpr-actions"><button type="button" class="btn btn-sm btn-outline-success" data-action="wallet-topup" data-id="' + escapeHtml(reseller.id) + '"><i class="bi bi-wallet2 me-1"></i>Top-up Wallet</button>' + resetPwdBtn + resend + cancel + statusButton(reseller.status, reseller.id, 'reseller', status === 'pending' || status === 'expired') + deleteBtn + '</div></td></tr>';
    }).join('');
    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success text-uppercase">Access & Invitations</div><h1 class="h4 fw-bold mb-1">Reseller Accounts &amp; Access</h1><p class="text-muted small mb-0">Review reseller access, assigned POPs and invitation lifecycle.</p></div>' +
      '<button class="btn btn-success" type="button" data-action="new-reseller"><i class="bi bi-person-plus me-2"></i>Invite Reseller</button></div>' +
      (error ? errorBanner(error) : '') +
      '<section class="fpr-card"><div class="fpr-card-head"><div>Reseller Directory</div><button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-resellers"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button></div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr><th>Name</th><th>Email / Login ID &amp; Phone</th><th>Assigned POPs</th><th>Invite Status</th><th>Actions</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="5" class="text-center text-muted py-4">No reseller accounts found.</td></tr>') +
      '</tbody></table></div></section>' + resellerModalHtml() + walletTopupModalHtml();
    bindSection(section, 'reseller');
  }

  function resellerModalHtml() {
    const eligible = state.pops.filter(function (pop) {
      return pop.status === 'active' && pop.reseller_id == null && Number(pop.customer_count || 0) === 0;
    });
    return '<div class="modal fade" id="fprResellerModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprResellerForm"><div class="modal-header"><h5 class="modal-title fw-bold">Invite Reseller</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprResellerFormError"></div><div class="mb-3"><label class="form-label">Name *</label><input class="form-control" name="name" maxlength="100" required></div>' +
      '<div class="mb-3"><label class="form-label">Email *</label><input class="form-control" type="email" name="email" maxlength="254" required></div>' +
      '<div class="mb-3"><label class="form-label">Phone *</label><input class="form-control" name="phone" maxlength="40" required></div>' +
      '<div class="mb-2"><label class="form-label">Assign POP(s)</label><select class="form-select" name="assigned_pop_ids" id="fprInvitePops" multiple size="5">' +
      eligible.map(function (pop) { return '<option value="' + escapeHtml(pop.id) + '">' + escapeHtml(pop.name) + (pop.area_zone ? ' — ' + escapeHtml(pop.area_zone) : '') + '</option>'; }).join('') +
      '</select><div class="form-text">Only eligible unassigned POPs can be attached to an invitation. If none are available, leave this empty and assign a reseller-owned POP after the account is created.</div></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-success" id="fprResellerSave">Queue Invitation</button></div></form></div></div></div>';
  }


  function walletTopupModalHtml() {
    return '<div class="modal fade" id="fprWalletTopupModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprWalletTopupForm" novalidate><div class="modal-header"><h5 class="modal-title">Prepaid Wallet Top-up</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprWalletTopupError" aria-live="polite"></div><div id="fprWalletTopupAccount" class="small text-secondary mb-3"></div><input type="hidden" name="resellerId"><input type="hidden" name="idempotencyKey">' +
      '<div class="mb-3"><label class="form-label" for="fprWalletTopupAmount">Amount (BDT) *</label><input class="form-control" id="fprWalletTopupAmount" name="amount" type="number" min="0.01" max="999999999999.99" step="0.01" required></div>' +
      '<div class="mb-3"><label class="form-label" for="fprWalletTopupProvider">Payment method *</label><select class="form-select" id="fprWalletTopupProvider" name="paymentProvider" required><option value="bKash">bKash</option><option value="Nagad">Nagad</option><option value="Bank">Bank</option><option value="Cash">Cash</option></select></div>' +
      '<div class="mb-3"><label class="form-label" for="fprWalletTopupReference">TxID / Reference</label><input class="form-control" id="fprWalletTopupReference" name="externalReference" maxlength="120"></div>' +
      '<div class="mb-2"><label class="form-label" for="fprWalletTopupNotes">Notes</label><textarea class="form-control" id="fprWalletTopupNotes" name="notes" rows="3" maxlength="2000"></textarea></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-success" id="fprWalletTopupSubmit">Post Wallet Credit</button></div></form></div></div></div>';
  }

  function newIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'wallet-topup-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 18);
  }

  async function openWalletTopupModal(resellerId) {
    const section = document.getElementById('view-reseller-accounts');
    const form = section && section.querySelector('#fprWalletTopupForm');
    if (!form) throw new Error('Wallet top-up form is unavailable. Refresh the reseller directory.');
    form.reset();
    form.elements.resellerId.value = String(resellerId);
    form.elements.idempotencyKey.value = newIdempotencyKey();
    form.querySelector('#fprWalletTopupError').innerHTML = '';
    form.querySelector('#fprWalletTopupAccount').textContent = 'Checking billing account…';
    const result = await apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(resellerId), { method: 'GET' });
    const account = result.account || null;
    if (!account) throw new Error('Billing account details were not returned. No top-up was posted.');
    if (account.account_status !== 'active') throw new Error('This reseller billing account is not active. No top-up was posted.');
    if (account.billing_mode !== 'prepaid') throw new Error('This reseller uses postpaid billing. Use receivable settlement; wallet top-up is not permitted.');
    form.querySelector('#fprWalletTopupAccount').textContent = 'Prepaid account · Current wallet: ' + formatMoney(account.wallet_balance, 'fixed') + ' · ' + (account.currency || 'BDT');
    modalInstance('fprWalletTopupModal').show();
  }

  document.addEventListener('input', function (event) {
    const form = event.target && event.target.closest ? event.target.closest('#fprWalletTopupForm') : null;
    if (!form || !['amount','paymentProvider','externalReference','notes'].includes(event.target.name)) return;
    form.elements.idempotencyKey.value = newIdempotencyKey();
  });

  document.addEventListener('submit', async function (event) {
    const form = event.target;
    if (!form || form.id !== 'fprWalletTopupForm') return;
    event.preventDefault();
    if (form.dataset.submitting === '1') return;
    const submit = form.querySelector('#fprWalletTopupSubmit');
    const errorHost = form.querySelector('#fprWalletTopupError');
    const originalLabel = submit.textContent;
    errorHost.innerHTML = '';
    if (!form.reportValidity()) return;
    const payload = {
      amount: String(form.elements.amount.value).trim(),
      paymentProvider: form.elements.paymentProvider.value,
      externalReference: String(form.elements.externalReference.value || '').trim(),
      notes: String(form.elements.notes.value || '').trim()
    };
    form.dataset.submitting = '1';
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    submit.textContent = 'Posting…';
    try {
      const response = await apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(form.elements.resellerId.value) + '/wallet-topups', {
        method: 'POST',
        headers: { 'Idempotency-Key': form.elements.idempotencyKey.value },
        body: payload
      });
      const modalElement = document.getElementById('fprWalletTopupModal');
      if (modalElement && modalElement.classList.contains('show')) {
        const modalHidden = new Promise(function (resolve) {
          modalElement.addEventListener('hidden.bs.modal', resolve, { once: true });
        });
        closeModal('fprWalletTopupModal');
        await modalHidden;
      }
      showToast(response.message || 'Wallet top-up posted successfully. Ledger and balance were updated.', 'success');
      await window.loadResellerAccess();
    } catch (error) {
      errorHost.innerHTML = errorBanner(error.message || 'Wallet top-up failed. No success was reported.');
      showToast(error.message || 'Wallet top-up failed.', 'danger');
      console.error('[Reseller Finance UI] Wallet top-up failed:', {
        resellerId: form.elements.resellerId.value,
        status: error.status || null,
        message: error.message || String(error)
      });
    } finally {
      delete form.dataset.submitting;
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
      submit.textContent = originalLabel;
    }
  });

  function bindSection(section, kind) {
    if (section.dataset.fprBound === '1') return;
    section.dataset.fprBound = '1';
    section.addEventListener('click', async function (event) {
      const button = event.target.closest('[data-action]');
      if (!button || !section.contains(button)) return;
      const action = button.dataset.action;
      const id = button.dataset.id;
      try {
        if (action === 'new-pop') return await openPopModal(null);
        if (action === 'edit-pop') return await openPopModal(state.pops.find(function (item) { return String(item.id) === String(id); }));
        if (action === 'delete-pop') {
          const pop = state.pops.find(function (item) { return String(item.id) === String(id); });
          const pName = button.dataset.name || (pop && pop.name) || ('POP #' + id);
          const count = pop ? Number(pop.customer_count || 0) : 0;
          if (!window.confirm('Permanently delete POP "' + pName + '"?\n\n' + count + ' customer(s) will be unassigned (NOT deleted) and preserved. Hotspot bindings and packages for this POP will be removed. This cannot be undone.')) return;
          const run = async function () {
            const resp = await apiRequest('/pops/' + encodeURIComponent(id), { method: 'DELETE' });
            showToast(resp.message || 'POP deleted.', 'success');
            await window.loadPopManagement();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' })
            : await run();
        }
        if (action === 'new-reseller') return openResellerModal();
        if (action === 'wallet-topup') return await openWalletTopupModal(id);
        if (action === 'refresh-pops') return window.loadPopManagement();
        if (action === 'refresh-resellers') return window.loadResellerAccess();
        if (action === 'toggle-pop') return await toggleRecord('pop', id, button.dataset.status);
        if (action === 'toggle-reseller') return await toggleRecord('reseller', id, button.dataset.status);
        if (action === 'resend-invite') {
          if (!window.confirm('Send a replacement invitation? The previous invitation link will be invalidated.')) return;
          const run = async function () {
            await apiRequest('/resellers/' + encodeURIComponent(id) + '/resend-invite', { method: 'POST', body: {} });
            await window.loadResellerAccess();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' })
            : await run();
        }
        if (action === 'cancel-invite') {
          if (!window.confirm('Cancel this reseller invitation? Its link will no longer work.')) return;
          const run = async function () {
            await apiRequest('/resellers/' + encodeURIComponent(id) + '/cancel-invite', { method: 'POST', body: {} });
            await window.loadResellerAccess();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Cancelling…' })
            : await run();
        }
        if (action === 'reset-reseller-password') {
          const rName = button.dataset.name || ('Reseller #' + id);
          const rEmail = button.dataset.email || '';
          const typed = window.prompt(
            'Reset password for "' + rName + '":\n\n• Leave BLANK and click OK to email a 30-minute reset link & username' + (rEmail ? (' to ' + rEmail) : '') + '.\n• Or type a new temporary password (min 8 chars) to set it directly:',
            ''
          );
          if (typed === null) return;
          const payload = typed.trim() ? { mode: 'direct', password: typed.trim() } : { mode: 'email' };
          const run = async function () {
            const resp = await apiRequest('/resellers/' + encodeURIComponent(id) + '/reset-password', { method: 'POST', body: payload });
            showToast(resp.message || 'Reseller password reset completed.', 'success');
            if (resp.resetUrl) {
              window.prompt('Email delivery failed. Copy & share this one-time reset link manually:', resp.resetUrl);
            }
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Resetting…' })
            : await run();
        }
        if (action === 'delete-reseller') {
          const rName = button.dataset.name || ('Reseller #' + id);
          if (!window.confirm('Permanently delete reseller "' + rName + '"?\n\nAny assigned POPs will be unassigned (NOT deleted) and all customer records will be preserved. Active sessions for this reseller will be terminated.')) return;
          const run = async function () {
            const resp = await apiRequest('/resellers/' + encodeURIComponent(id), { method: 'DELETE' });
            showToast(resp.message || 'Reseller deleted.', 'success');
            await window.loadResellerAccess();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' })
            : await run();
        }
      } catch (error) {
        const alertHost = section.querySelector('.fpr-heading');
        if (alertHost) alertHost.insertAdjacentHTML('afterend', errorBanner(error.message || 'The requested action failed.'));
        showToast(error.message || 'The requested action failed.', 'danger');
        console.error('[POP/Reseller Admin UI] Action failed:', error);
      }
    });


  }



  async function savePopForm(form, saveBtn, container) {
    container = container || form || (saveBtn && saveBtn.closest('.modal') ? saveBtn.closest('.modal').querySelector('.modal-body') : null) || document.querySelector('.modal.show .modal-body') || document.querySelector('#fprPopModal .modal-body');
    const lockTarget = form || container;
    if (!container) {
      console.error('[POP UI] POP editor container not found from Save button or open modal.');
      showToast('POP editor fields are unavailable. Close and reopen the POP editor.', 'danger');
      return;
    }
    if (lockTarget.dataset.submitting === '1') return;

    const nameInput = container.querySelector('[name="name"]');
    const name = nameInput ? nameInput.value.trim() : '';
    const errorHost = container.querySelector('#fprPopFormError') || document.querySelector('#fprPopFormError');
    if (errorHost) errorHost.innerHTML = '';
    clearFieldErrors(container);
    if (!name) {
      if (nameInput) {
        nameInput.classList.add('is-invalid');
        nameInput.setAttribute('aria-invalid', 'true');
        nameInput.focus();
      }
      showToast('POP Name is required', 'danger');
      if (errorHost) errorHost.innerHTML = errorBanner('POP Name is required. Please enter a name before saving.');
      return;
    }

    const areaInput = container.querySelector('[name="area_zone"]');
    const resellerSelect = container.querySelector('[name="reseller_id"]');
    const vlanInput = container.querySelector('[name="vlan_id"]');
    const pppoeEnabledInput = container.querySelector('[name="pppoe_enabled"]');
    const pppoePoolInput = container.querySelector('[name="pppoe_ip_pool"]');
    const pppoeServerInput = container.querySelector('[name="pppoe_server"]');
    const pppoeInterfaceInput = container.querySelector('[name="pppoe_interface"]');
    const hotspotEnabledInput = container.querySelector('[name="hotspot_enabled"]');
    const hotspotServerInput = container.querySelector('[name="hotspot_server"]');
    const hotspotInterfaceInput = container.querySelector('[name="hotspot_interface"]');
    const hotspotVlanInput = container.querySelector('[name="hotspot_vlan_id"]');
    const hotspotPoolInput = container.querySelector('[name="hotspot_ip_pool"]');
    const commTypeSelect = container.querySelector('[name="commission_type"]');
    const commRateInput = container.querySelector('[name="commission_rate"]');
    const idInput = container.querySelector('[name="id"]');
    const popId = idInput ? idInput.value : '';
    const current = popId ? state.pops.find(function (item) { return String(item.id) === String(popId); }) : null;
    const resellerId = resellerSelect && resellerSelect.value ? resellerSelect.value : null;

    if (current && Number(current.customer_count || 0) > 0 && String(current.reseller_id || '') !== String(resellerId || '')) {
      const message = 'Ownership cannot be changed while this POP has customer records.';
      if (resellerSelect) {
        resellerSelect.classList.add('is-invalid');
        resellerSelect.setAttribute('aria-invalid', 'true');
      }
      if (errorHost) errorHost.innerHTML = errorBanner(message);
      showToast(message, 'danger');
      return;
    }

    const payload = {
      name: name,
      area_zone: areaInput ? areaInput.value.trim() : '',
      reseller_id: resellerId,
      vlan_id: vlanInput && vlanInput.value ? Number(vlanInput.value) : null,
      pppoe_enabled: Boolean(pppoeEnabledInput && pppoeEnabledInput.checked),
      pppoe_ip_pool: pppoePoolInput && pppoePoolInput.value ? pppoePoolInput.value : null,
      pppoe_server: pppoeServerInput && pppoeServerInput.value ? pppoeServerInput.value : null,
      pppoe_interface: pppoeInterfaceInput && pppoeInterfaceInput.value ? pppoeInterfaceInput.value.trim() : null,
      commission_type: commTypeSelect ? commTypeSelect.value : 'percentage',
      commission_rate: commRateInput ? Number(commRateInput.value || 0) : 0
    };
    const currentHotspot = {
      enabled: Boolean(hotspotEnabledInput && hotspotEnabledInput.checked),
      server: hotspotServerInput ? hotspotServerInput.value.trim() : '',
      interface: hotspotInterfaceInput ? hotspotInterfaceInput.value.trim() : '',
      vlanId: hotspotVlanInput && hotspotVlanInput.value ? Number(hotspotVlanInput.value) : null,
      pool: hotspotPoolInput && hotspotPoolInput.value ? hotspotPoolInput.value : null
    };
    if (!popId) {
      payload.hotspot_enabled = currentHotspot.enabled;
      payload.hotspot_server = currentHotspot.server;
      payload.hotspot_interface = currentHotspot.interface;
      payload.hotspot_vlan_id = currentHotspot.vlanId;
      payload.hotspot_ip_pool = currentHotspot.pool;
    } else {
      const initialHotspot = form && form.dataset.hotspotInitial
        ? JSON.parse(form.dataset.hotspotInitial)
        : {
            enabled: Boolean(current && current.hotspot_enabled),
            server: current ? current.hotspot_server || '' : '',
            interface: current ? current.hotspot_interface || '' : '',
            vlanId: current && current.hotspot_vlan_id ? Number(current.hotspot_vlan_id) : null,
            pool: current ? current.hotspot_ip_pool || null : null
          };
      if (currentHotspot.enabled !== initialHotspot.enabled) {
        payload.hotspot_enabled = currentHotspot.enabled;
        if (currentHotspot.enabled) {
          payload.hotspot_server = currentHotspot.server;
          payload.hotspot_interface = currentHotspot.interface;
          payload.hotspot_vlan_id = currentHotspot.vlanId;
          payload.hotspot_ip_pool = currentHotspot.pool;
        }
      } else if (currentHotspot.enabled) {
        if (currentHotspot.server !== initialHotspot.server) payload.hotspot_server = currentHotspot.server;
        if (currentHotspot.interface !== initialHotspot.interface) payload.hotspot_interface = currentHotspot.interface;
        if (currentHotspot.vlanId !== initialHotspot.vlanId) payload.hotspot_vlan_id = currentHotspot.vlanId;
        if (currentHotspot.pool !== initialHotspot.pool) payload.hotspot_ip_pool = currentHotspot.pool;
      }
    }
    const endpoint = '/pops' + (popId ? '/' + encodeURIComponent(popId) : '');
    const method = popId ? 'PUT' : 'POST';
    const helperOwned = Boolean(saveBtn && saveBtn.dataset && saveBtn.dataset.fazDirtySave);
    const originalText = saveBtn ? saveBtn.textContent : 'Save POP';

    lockTarget.dataset.submitting = '1';
    if (saveBtn && !helperOwned) {
      saveBtn.disabled = true;
      saveBtn.setAttribute('aria-busy', 'true');
      saveBtn.textContent = 'Saving...';
    }

    try {
      console.log('[POP UI] Dispatching save request:', { endpoint: '/api' + endpoint, method: method, payload: payload });
      const response = await apiRequest(endpoint, { method: method, body: payload });
      console.log('[POP UI] Save response received:', response);
      if (!response || response.success !== true || !response.pop || typeof response.pop !== 'object' || !response.pop.id || !response.pop.name) {
        throw new Error('The server did not confirm a valid POP save. The form remains open; verify the POP directory before retrying.');
      }

      closeModal('fprPopModal');
      if (response.hotspot_persisted === false) {
        showToast('POP saved, but Hotspot settings were not saved. Review the Hotspot Server and IP Pool, then retry.', 'warning');
      } else {
        showToast(popId ? 'POP and Hotspot settings updated successfully.' : 'POP created successfully.', 'success');
      }
      const refreshed = await window.loadPopManagement();
      if (refreshed === false) {
        showToast('POP was saved, but the POP table could not be refreshed. Use Refresh to reload the latest records.', 'warning');
      }
      return true;
    } catch (error) {
      if (error.field) {
        const field = container.querySelector('[name="' + error.field + '"]');
        if (field) {
          field.classList.add('is-invalid');
          field.setAttribute('aria-invalid', 'true');
        }
      } else {
        mapPopFieldErrors(error, container);
      }
      if (errorHost) errorHost.innerHTML = errorBanner(error.message || 'Unable to save POP. Please try again.');
      showToast(error.message || 'Unable to save POP. Please try again.', 'danger');
      console.error('[POP UI] Save failed:', error);
      if (helperOwned) throw error;
      return false;
    } finally {
      delete lockTarget.dataset.submitting;
      if (saveBtn && !helperOwned) {
        saveBtn.disabled = false;
        saveBtn.removeAttribute('aria-busy');
        saveBtn.textContent = originalText;
      }
    }
  }

  // Enter-key submission is converted into the same direct async save path; native navigation is never allowed.
  document.addEventListener('submit', function (event) {
    const form = event.target;
    if (!form || (form.id !== 'fprPopForm' && form.id !== 'fprResellerForm')) return;
    event.preventDefault();
    if (form.id === 'fprPopForm') {
      event.stopImmediatePropagation();
      const saveBtn = form.querySelector('#fprPopSave');
      if (saveBtn && saveBtn._fazDirtySaveApi) saveBtn._fazDirtySaveApi.save();
      else savePopForm(form, saveBtn);
    }
  }, true);

  document.addEventListener('click', function (event) {
    const target = event.target && event.target.nodeType === 1 ? event.target : event.target && event.target.parentElement;
    const saveBtn = target && target.closest ? target.closest('#fprPopSave') : null;
    if (!saveBtn) return;
    event.preventDefault();
    event.stopPropagation();
    if (saveBtn._fazDirtySaveApi) {
      saveBtn._fazDirtySaveApi.save();
      return;
    }
    const form = saveBtn.closest('form')
      || saveBtn.form
      || document.getElementById('fprPopForm')
      || document.querySelector('.modal.show form')
      || document.querySelector('#fprPopModal form');
    const container = form
      || document.querySelector('.modal.show .modal-body')
      || document.querySelector('#fprPopModal .modal-body');
    if (!container) {
      console.error('[POP UI] POP editor container not found from Save button or open modal.');
      showToast('POP editor fields are unavailable. Close and reopen the POP editor.', 'danger');
      return;
    }
    savePopForm(form, saveBtn, container);
  });

  document.addEventListener('submit', async function (event) {
    const form = event.target;
    if (!form || form.id !== 'fprResellerForm') return;
    event.preventDefault();
    if (form.dataset.submitting === '1') return;

    const submit = form.querySelector('[type="submit"]');
    const errorHost = form.querySelector('#fprResellerFormError');
    const originalLabel = submit ? submit.textContent : 'Queue Invitation';
    if (errorHost) errorHost.innerHTML = '';
    form.dataset.submitting = '1';
    if (submit) {
      submit.disabled = true;
      submit.setAttribute('aria-busy', 'true');
      submit.innerHTML = '<span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Saving…';
    }

    try {
      const data = new FormData(form);
      const payload = {
        name: String(data.get('name') || '').trim(),
        email: String(data.get('email') || '').trim(),
        phone: String(data.get('phone') || '').trim(),
        assigned_pop_ids: Array.from(form.querySelector('#fprInvitePops').selectedOptions).map(function (option) { return Number(option.value); })
      };
      await apiRequest('/resellers/invite', { method: 'POST', body: payload });
      closeModal('fprResellerModal');
      await window.loadResellerAccess();
    } catch (error) {
      if (errorHost) errorHost.innerHTML = errorBanner(error.message || 'Unable to save changes.');
      showToast(error.message || 'Unable to save changes.', 'danger');
      console.error('[POP/Reseller Admin UI] Form submission failed:', error);
    } finally {
      delete form.dataset.submitting;
      if (submit) {
        submit.disabled = false;
        submit.removeAttribute('aria-busy');
        submit.textContent = originalLabel;
      }
    }
  });
  function modalInstance(id) {
    const element = document.getElementById(id);
    if (!element || !window.bootstrap || !window.bootstrap.Modal) throw new Error('Bootstrap modal support is unavailable.');
    return window.bootstrap.Modal.getOrCreateInstance(element);
  }

  function closeModal(id) {
    const element = document.getElementById(id);
    if (element && window.bootstrap && window.bootstrap.Modal) window.bootstrap.Modal.getOrCreateInstance(element).hide();
  }

  async function openPopModal(pop) {
    const section = document.getElementById('view-pop-management');
    const form = section && section.querySelector('#fprPopForm');
    if (!form) throw new Error('POP editor is not ready. Refresh the view and try again.');
    form.reset();
    form.elements.id.value = pop ? pop.id : '';
    form.elements.name.value = pop ? pop.name || '' : '';
    form.elements.area_zone.value = pop ? pop.area_zone || '' : '';
    const owner = form.querySelector('#fprPopReseller');
    if (pop && pop.reseller_id && !Array.from(owner.options).some(function (option) { return option.value === String(pop.reseller_id); })) {
      const currentOwner = state.resellers.find(function (item) { return String(item.id) === String(pop.reseller_id); });
      const option = document.createElement('option');
      option.value = String(pop.reseller_id);
      option.textContent = (currentOwner ? currentOwner.name : (pop.reseller_name || 'Current reseller')) + ' — current owner';
      owner.appendChild(option);
    }
    owner.value = pop && pop.reseller_id ? String(pop.reseller_id) : '';
    form.elements.vlan_id.value = pop && pop.vlan_id ? pop.vlan_id : '';
    form.elements.pppoe_enabled.checked = pop ? pop.pppoe_enabled !== false : true;
    form.elements.pppoe_ip_pool.value = pop ? pop.pppoe_ip_pool || '' : '';
    form.elements.pppoe_server.value = pop ? pop.pppoe_server || '' : '';
    form.elements.pppoe_interface.value = pop ? pop.pppoe_interface || '' : '';
    form.elements.hotspot_enabled.checked = Boolean(pop && pop.hotspot_enabled);
    form.elements.hotspot_server.value = pop ? pop.hotspot_server || '' : '';
    form.elements.hotspot_interface.value = pop ? pop.hotspot_interface || '' : '';
    form.elements.hotspot_vlan_id.value = pop && pop.hotspot_vlan_id ? pop.hotspot_vlan_id : '';
    form.elements.hotspot_ip_pool.value = pop ? pop.hotspot_ip_pool || '' : '';
    form.elements.commission_type.value = pop ? pop.commission_type || 'percentage' : 'percentage';
    form.elements.commission_rate.value = pop ? pop.commission_rate || 0 : 0;
    owner.disabled = Boolean(pop && Number(pop.customer_count || 0) > 0);
    form.querySelector('#fprPopOwnerHelp').textContent = owner.disabled
      ? 'Ownership is locked because this POP already has customer records.'
      : 'Only reseller-owned POPs appear in this workspace. Unassigned and core POPs are managed separately.';
    form.querySelector('#fprPopFormError').innerHTML = '';
    await loadPopIpPools(form, pop);
    await loadPppoeServers(form, pop);
    form.dataset.hotspotInitial = JSON.stringify({
      enabled: Boolean(pop && pop.hotspot_enabled),
      server: pop ? pop.hotspot_server || '' : '',
      interface: pop ? pop.hotspot_interface || '' : '',
      vlanId: pop && pop.hotspot_vlan_id ? Number(pop.hotspot_vlan_id) : null,
      pool: pop ? pop.hotspot_ip_pool || null : null
    });
    const syncServiceFields = function () {
      form.elements.pppoe_ip_pool.disabled = !form.elements.pppoe_enabled.checked;
      form.elements.pppoe_server.disabled = !form.elements.pppoe_enabled.checked;
      form.elements.pppoe_interface.disabled = !form.elements.pppoe_enabled.checked;
      ['hotspot_server','hotspot_interface','hotspot_vlan_id','hotspot_ip_pool'].forEach(function (name) { form.elements[name].disabled = !form.elements.hotspot_enabled.checked; });
    };
    form.elements.pppoe_enabled.onchange = syncServiceFields;
    form.elements.hotspot_enabled.onchange = syncServiceFields;
    syncServiceFields();
    section.querySelector('#fprPopModalTitle').textContent = pop ? 'Edit POP' : 'Create POP';
    const saveBtn = form.querySelector('#fprPopSave');
    if (window.FazDirtySave && saveBtn) {
      const api = window.FazDirtySave.attach({
        container: form,
        button: saveBtn,
        mode: pop ? 'edit' : 'create',
        createLabel: 'Save POP',
        onSave: function () { return savePopForm(form, saveBtn, form); }
      });
      if (api) {
        api.setMode(pop ? 'edit' : 'create', 'Save POP');
        api.refreshBaseline();
      }
    }
    modalInstance('fprPopModal').show();
  }

  async function loadPppoeServers(form, pop) {
    const select = form && form.querySelector('#fprPppoeServer');
    const iface = form && form.querySelector('#fprPppoeInterface');
    if (!select) return;
    const currentServer = String(pop && pop.pppoe_server || '').trim();
    select.disabled = true;
    select.innerHTML = '<option value="">Shared server (none)</option>';
    try {
      const result = await apiRequest('/pops/pppoe-servers').catch(function (error) {
        console.warn('[POP Admin UI] Optional PPPoE server lookup failed.', {
          event: 'pop_pppoe_server_lookup_failed',
          endpoint: '/api/pops/pppoe-servers',
          message: error && error.message ? error.message : String(error)
        });
        return null;
      });
      const servers = result && Array.isArray(result.servers) ? result.servers : [];
      servers.forEach(function (server) {
        const option = document.createElement('option');
        option.value = String(server.serviceName);
        option.textContent = String(server.serviceName) + (server.interface ? ' - ' + String(server.interface) : '');
        option.dataset.interface = String(server.interface || '');
        select.appendChild(option);
      });
      if (currentServer && !servers.some(function (s) { return String(s.serviceName).toLowerCase() === currentServer.toLowerCase(); })) {
        const existing = document.createElement('option');
        existing.value = currentServer;
        existing.textContent = currentServer + ' - current assignment (not in active server list)';
        select.appendChild(existing);
      }
      select.value = currentServer;
    } finally {
      select.disabled = false;
    }
    // Auto-fill the interface from the chosen server, but keep it editable.
    select.onchange = function () {
      const chosen = select.options[select.selectedIndex];
      if (chosen && chosen.dataset && chosen.dataset.interface && iface && !iface.value) iface.value = chosen.dataset.interface;
    };
  }

  async function loadPopIpPools(form, pop) {
    const selectors = [
      { element: form && form.querySelector('#fprPppoeIpPool'), value: String(pop && pop.pppoe_ip_pool || '').trim() },
      { element: form && form.querySelector('#fprHotspotIpPool'), value: String(pop && pop.hotspot_ip_pool || '').trim() }
    ];
    if (selectors.some(function (item) { return !item.element; })) throw new Error('Service-specific POP IP Pool selectors are unavailable.');
    selectors.forEach(function (item) { item.element.disabled = true; item.element.innerHTML = '<option value="">None / Unassigned</option>'; });
    try {
      state.ipPools = [];
      let poolLookupAvailable = true;
      const pools = await apiRequest('/ip-pools').catch(function (error) {
        poolLookupAvailable = false;
        console.warn('[POP Admin UI] Optional MikroTik IP Pool lookup failed.', {
          event: 'pop_ip_pool_lookup_failed',
          endpoint: '/api/ip-pools',
          popId: pop && pop.id != null ? String(pop.id) : null,
          status: error && error.status != null ? error.status : null,
          errorName: error && error.name ? error.name : 'Error',
          message: error && error.message ? error.message : String(error)
        });
        return [];
      });
      if (!Array.isArray(pools)) {
        poolLookupAvailable = false;
        console.warn('[POP Admin UI] Optional MikroTik IP Pool lookup returned an invalid response.', {
          event: 'pop_ip_pool_lookup_invalid_response',
          endpoint: '/api/ip-pools',
          popId: pop && pop.id != null ? String(pop.id) : null,
          errorName: 'InvalidResponse',
          message: 'Expected an array of configured IP Pools.'
        });
      } else {
        state.ipPools = pools.filter(function (pool) {
          return pool && String(pool.name || '').trim() && !/^default(?:[-_].*)?$/i.test(String(pool.name).trim());
        }).sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
      }
      selectors.forEach(function (item) {
        state.ipPools.forEach(function (pool) {
          const option = document.createElement('option');
          option.value = String(pool.name);
          option.textContent = String(pool.name) + (pool.ranges ? ' — ' + String(pool.ranges) : '');
          item.element.appendChild(option);
        });
        if (item.value && !state.ipPools.some(function (pool) { return String(pool.name).toLowerCase() === item.value.toLowerCase(); })) {
          const existing = document.createElement('option');
          existing.value = item.value;
          existing.textContent = item.value + (poolLookupAvailable ? ' — current assignment (not in active pool list)' : ' — current assignment (pool list unavailable)');
          existing.dataset.currentAssignment = 'true';
          item.element.appendChild(existing);
        }
        item.element.value = item.value;
      });
    } finally {
      selectors.forEach(function (item) { item.element.disabled = false; });
    }
  }

  function openResellerModal() {
    const section = document.getElementById('view-reseller-accounts');
    const form = section && section.querySelector('#fprResellerForm');
    if (!form) throw new Error('Reseller invitation form is not ready. Refresh the view and try again.');
    form.reset();
    form.querySelector('#fprResellerFormError').innerHTML = '';
    modalInstance('fprResellerModal').show();
  }

  async function toggleRecord(kind, id, nextStatus) {
    const label = kind === 'pop' ? 'POP' : 'reseller account';
    if (!window.confirm('Set this ' + label + ' to ' + nextStatus + '? Existing customer, POP and transaction records will be preserved.')) return;
    try {
      await apiRequest('/' + (kind === 'pop' ? 'pops' : 'resellers') + '/' + encodeURIComponent(id) + '/status', {
        method: 'PATCH', body: { status: nextStatus }
      });
      if (kind === 'pop') await window.loadPopManagement();
      else await window.loadResellerAccess();
    } catch (error) {
      showToast(error.message || 'Unable to update status. Please try again.', 'danger');
      console.error('[POP/Reseller Admin UI] Status toggle failed:', error);
    }
  }

  async function loadPopManagement() {
    const section = rootView('view-pop-management', 'POP Management');
    section.innerHTML = sharedStyles() + '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2" role="status"></span>Loading POP and reseller data…</div>';
    try {
      const results = await Promise.all([apiRequest('/pops'), apiRequest('/resellers')]);
      state.pops = Array.isArray(results[0].pops) ? results[0].pops : [];
      state.resellers = Array.isArray(results[1].resellers) ? results[1].resellers : [];
      renderPopManagement(section, '');
    } catch (error) {
      renderPopManagement(section, error.message || 'Unable to load POP data.');
      console.error('[POP Admin UI] Initial data load failed:', error);
      return false;
    }
    return true;
  }

  async function loadResellerAccess() {
    const section = rootView('view-reseller-accounts', 'Reseller Accounts & Access');
    section.innerHTML = sharedStyles() + '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2" role="status"></span>Loading reseller and POP data…</div>';
    try {
      const results = await Promise.all([apiRequest('/resellers'), apiRequest('/pops')]);
      state.resellers = Array.isArray(results[0].resellers) ? results[0].resellers : [];
      state.pops = Array.isArray(results[1].pops) ? results[1].pops : [];
      renderResellerAccess(section, '');
    } catch (error) {
      renderResellerAccess(section, error.message || 'Unable to load reseller data.');
      console.error('[Reseller Admin UI] Initial data load failed:', error);
    }
    return true;
  }

  window.loadPopManagement = loadPopManagement;
  window.loadResellerAccess = loadResellerAccess;
})();

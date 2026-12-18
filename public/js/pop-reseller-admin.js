(function () {
  'use strict';

  const API = '/api';
  const state = {
    pops: [],
    zones: [],
    resellers: [],
    ipPools: [],
    pppoeServers: [],
    oltDevices: [],
    routers: [],
    activeView: null,
    activeTab: 'pops',
    popFilterType: 'all',
    popSearch: '',
    zoneSearch: '',
    zoneFilterPop: '',
    busy: false
  };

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
      inactive: ['secondary', 'Inactive'],
      archived: ['secondary', 'Archived']
    };
    const item = map[key] || map.inactive;
    return '<span class="badge rounded-pill text-bg-' + item[0] + '">' + item[1] + '</span>';
  }

  function popTypePill(pop) {
    const isReseller = String(pop && pop.pop_type || '').toLowerCase() === 'reseller' || Boolean(pop && pop.reseller_id);
    if (isReseller) {
      return '<span class="fpr-pill fpr-pill--reseller"><i class="bi bi-people-fill me-1"></i>Reseller POP</span>';
    }
    return '<span class="fpr-pill fpr-pill--own"><i class="bi bi-building-check me-1"></i>Own POP</span>';
  }

  function statusButton(status, id, kind, activationLocked) {
    const active = String(status).toLowerCase() === 'active';
    const locked = !active && Boolean(activationLocked);
    return '<button type="button" class="btn btn-sm ' + (active ? 'btn-outline-warning' : 'btn-outline-success') +
      '" data-action="toggle-' + kind + '" data-id="' + escapeHtml(id) + '" data-status="' + (active ? 'inactive' : 'active') + '"' +
      (locked ? ' disabled title="This invitation must be accepted and a password set before activation."' : '') + '>' +
      (active ? 'Deactivate' : 'Activate') + '</button>';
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
    return '<div class="alert alert-danger d-flex align-items-start gap-2 rounded-3" role="alert"><i class="bi bi-exclamation-triangle-fill mt-1"></i><div>' +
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
      '.faz-pop-reseller-view{min-width:0;width:100%;max-width:100%;overflow-x:clip;color:#0f172a;font-family:var(--reseller-font,Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif);font-size:var(--reseller-body-size,14px);font-weight:400;line-height:1.55}' +
      '.faz-pop-reseller-view .fpr-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:20px}' +
      '.faz-pop-reseller-view .fpr-heading h1,.faz-pop-reseller-view .modal-title{font-size:1.25rem;line-height:1.35;font-weight:700;letter-spacing:-.02em;color:#0f172a}' +
      '.faz-pop-reseller-view .fpr-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:20px}' +
      '.faz-pop-reseller-view .fpr-kpi{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:16px 18px;display:flex;align-items:center;justify-content:space-between;gap:12px;box-shadow:0 1px 2px rgba(15,23,42,.04);transition:border-color .15s ease,box-shadow .15s ease}' +
      '.faz-pop-reseller-view .fpr-kpi:hover{border-color:#cbd5e1;box-shadow:0 4px 12px rgba(15,23,42,.06)}' +
      '.faz-pop-reseller-view .fpr-kpi-label{font-size:12px;font-weight:500;color:#64748b;text-transform:uppercase;letter-spacing:.04em}' +
      '.faz-pop-reseller-view .fpr-kpi-value{font-size:1.65rem;font-weight:700;color:#0f172a;line-height:1.2;margin-top:4px}' +
      '.faz-pop-reseller-view .fpr-kpi-icon{width:42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:19px;flex-shrink:0}' +
      '.faz-pop-reseller-view .fpr-kpi-icon--emerald{background:#ecfdf5;color:#059669}' +
      '.faz-pop-reseller-view .fpr-kpi-icon--teal{background:#f0fdfa;color:#0d9488}' +
      '.faz-pop-reseller-view .fpr-kpi-icon--indigo{background:#eef2ff;color:#4f46e5}' +
      '.faz-pop-reseller-view .fpr-kpi-icon--amber{background:#fffbeb;color:#d97706}' +
      '.faz-pop-reseller-view .fpr-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;border-bottom:1px solid #e2e8f0;padding-bottom:10px}' +
      '.faz-pop-reseller-view .fpr-tab{border:1px solid transparent;background:transparent;color:#475569;font-weight:600;font-size:13.5px;padding:8px 14px;border-radius:10px;display:inline-flex;align-items:center;gap:8px;cursor:pointer;transition:all .15s ease}' +
      '.faz-pop-reseller-view .fpr-tab:hover{background:#f1f5f9;color:#0f172a}' +
      '.faz-pop-reseller-view .fpr-tab.active{background:#ecfdf5;color:#047857;border-color:#a7f3d0}' +
      '.faz-pop-reseller-view .fpr-card{border:1px solid #e2e8f0;border-radius:14px;background:#fff;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,.04)}' +
      '.faz-pop-reseller-view .fpr-card-head{padding:14px 18px;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:#fff}' +
      '.faz-pop-reseller-view .fpr-filter-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}' +
      '.faz-pop-reseller-view .fpr-table{margin:0;width:100%;font-size:13.5px}' +
      '.faz-pop-reseller-view .fpr-table th{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#64748b;white-space:nowrap;background:#f8fafc;padding:11px 14px;border-bottom:1px solid #e2e8f0}' +
      '.faz-pop-reseller-view .fpr-table td{vertical-align:middle;font-weight:400;padding:12px 14px;border-color:#f1f5f9}' +
      '.faz-pop-reseller-view .fpr-pop-link{background:none;border:0;padding:0;text-align:left;font-weight:600;color:#0f172a;cursor:pointer;text-decoration:none}' +
      '.faz-pop-reseller-view .fpr-pop-link:hover{color:#059669;text-decoration:underline}' +
      '.faz-pop-reseller-view .fpr-pill{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap}' +
      '.faz-pop-reseller-view .fpr-pill--own{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}' +
      '.faz-pop-reseller-view .fpr-pill--reseller{background:#eef2ff;color:#4338ca;border:1px solid #c7d2fe}' +
      '.faz-pop-reseller-view .fpr-pill--svc{background:#f1f5f9;color:#334155;border:1px solid #e2e8f0;font-size:11px;padding:2px 8px}' +
      '.faz-pop-reseller-view .fpr-pill--zone{background:#fffbeb;color:#b45309;border:1px solid #fde68a;font-size:11.5px;padding:2px 9px}' +
      '.faz-pop-reseller-view .fpr-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}' +
      '.faz-pop-reseller-view .fpr-badges{display:flex;gap:5px;flex-wrap:wrap}' +
      '.faz-pop-reseller-view .fpr-badge{display:inline-flex;padding:3px 9px;border-radius:999px;background:#ecfdf5;color:#065f46;font-size:11.5px;font-weight:600}' +
      '.faz-pop-reseller-view .fpr-muted{color:#64748b}' +
      '.faz-pop-reseller-view .modal-content,.faz-pop-reseller-view .offcanvas{border:0;border-radius:16px;overflow:hidden}' +
      '.faz-pop-reseller-view .modal-header{background:#f8fafc;border-bottom:1px solid #e2e8f0}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body{padding:1.5rem}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body .row.g-3{--bs-gutter-x:1rem;--bs-gutter-y:1rem;min-width:0}' +
      '.faz-pop-reseller-view #fprPopModal .modal-body [class*="col-"]{min-width:0}' +
      '.faz-pop-reseller-view #fprPopModal .form-label{display:block;width:100%;margin:0 0 .45rem;padding:0;line-height:1.45}' +
      '.faz-pop-reseller-view #fprPopModal .form-control,.faz-pop-reseller-view #fprPopModal .form-select{display:block;width:100%;min-width:0;box-sizing:border-box}' +
      '.faz-pop-reseller-view .form-label{font-size:13px;font-weight:500;color:#334155}' +
      '.faz-pop-reseller-view .form-control,.faz-pop-reseller-view .form-select{min-height:40px;font-weight:400}' +
      '.faz-pop-reseller-view .fpr-adv-toggle{width:100%;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:11px 14px;display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:13px;color:#334155;cursor:pointer}' +
      '.faz-pop-reseller-view .fpr-adv-toggle:hover{background:#f1f5f9}' +
      '.faz-pop-reseller-view .fpr-loading{padding:40px 16px;text-align:center;color:#64748b}' +
      '.faz-pop-reseller-view .fpr-stat-mini{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;text-align:center}' +
      '.faz-pop-reseller-view .fpr-stat-mini small{display:block;font-size:11px;color:#64748b;text-transform:uppercase;font-weight:600}' +
      '.faz-pop-reseller-view .fpr-stat-mini strong{display:block;font-size:1.25rem;color:#0f172a;margin-top:2px}' +
      '@media(max-width:1199.98px){.faz-pop-reseller-view .fpr-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}' +
      '@media(max-width:767.98px){.faz-pop-reseller-view .fpr-kpis{grid-template-columns:1fr;gap:10px}.faz-pop-reseller-view .fpr-heading .btn{width:100%}.faz-pop-reseller-view .modal-dialog{margin:10px auto;max-width:calc(100% - 20px)}.faz-pop-reseller-view .modal-footer .btn{flex:1;min-height:42px}}' +
      '</style>';
  }

  function filteredPops() {
    const q = String(state.popSearch || '').trim().toLowerCase();
    const type = state.popFilterType || 'all';
    return state.pops.filter(function (pop) {
      const isReseller = String(pop.pop_type || '').toLowerCase() === 'reseller' || Boolean(pop.reseller_id);
      if (type === 'own' && isReseller) return false;
      if (type === 'reseller' && !isReseller) return false;
      if (!q) return true;
      const hay = [pop.name, pop.area_zone, pop.reseller_name, pop.olt_name, pop.router_name].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function filteredZones() {
    const q = String(state.zoneSearch || '').trim().toLowerCase();
    const popId = String(state.zoneFilterPop || '');
    return state.zones.filter(function (z) {
      if (popId && String(z.pop_id || '') !== popId) return false;
      if (!q) return true;
      const hay = [z.name, z.code, z.pop_name, z.notes].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function renderPopsTabHtml() {
    const list = filteredPops();
    const rows = list.map(function (pop, index) {
      const isReseller = String(pop.pop_type || '').toLowerCase() === 'reseller' || Boolean(pop.reseller_id);
      const ownerSub = isReseller
        ? '<div class="small fpr-muted mt-1">' + escapeHtml(pop.reseller_name || 'Unassigned reseller') + (Number(pop.commission_rate || 0) > 0 ? ' · ' + escapeHtml(formatMoney(pop.commission_rate, pop.commission_type)) : '') + '</div>'
        : '<div class="small fpr-muted mt-1">Direct Company Network</div>';
      const hwBadges = [];
      if (pop.olt_name) hwBadges.push('<span class="small fpr-muted"><i class="bi bi-hdd-network me-1"></i>' + escapeHtml(pop.olt_name) + '</span>');
      if (pop.router_name) hwBadges.push('<span class="small fpr-muted"><i class="bi bi-router me-1"></i>' + escapeHtml(pop.router_name) + '</span>');
      const totalC = Number(pop.customer_count || 0);
      const onlineC = Number(pop.online_count || 0);
      const expiredC = Number(pop.expired_count || 0);
      const zoneC = Number(pop.zone_count || 0);
      return '<tr>' +
        '<td class="text-secondary">' + (index + 1) + '</td>' +
        '<td><button type="button" class="fpr-pop-link" data-action="view-pop" data-id="' + escapeHtml(pop.id) + '">' + escapeHtml(pop.name) + '</button>' +
          (pop.area_zone ? '<div class="small fpr-muted"><i class="bi bi-geo-alt me-1"></i>' + escapeHtml(pop.area_zone) + '</div>' : '') +
          (hwBadges.length ? '<div class="d-flex gap-2 flex-wrap mt-1">' + hwBadges.join('') + '</div>' : '') +
        '</td>' +
        '<td>' + popTypePill(pop) + ownerSub + '</td>' +
        '<td><div class="fpr-badges">' +
          (pop.pppoe_enabled ? '<span class="fpr-pill fpr-pill--svc">PPPoE</span>' : '') +
          (pop.hotspot_enabled ? '<span class="fpr-pill fpr-pill--svc">Hotspot</span>' : '') +
          (!pop.pppoe_enabled && !pop.hotspot_enabled ? '<span class="small fpr-muted">None</span>' : '') +
        '</div></td>' +
        '<td><span class="fpr-pill fpr-pill--zone">' + zoneC.toLocaleString('en-BD') + ' Zone' + (zoneC === 1 ? '' : 's') + '</span></td>' +
        '<td><div class="fw-semibold">' + totalC.toLocaleString('en-BD') + ' <span class="small fw-normal fpr-muted">total</span></div>' +
          '<div class="small"><span class="text-success me-2"><i class="bi bi-circle-fill" style="font-size:7px"></i> ' + onlineC + ' online</span>' +
          (expiredC > 0 ? '<span class="text-danger">' + expiredC + ' expired</span>' : '<span class="fpr-muted">0 expired</span>') + '</div></td>' +
        '<td>' + statusPill(pop.status) + '</td>' +
        '<td><div class="fpr-actions">' +
          '<button class="btn btn-sm btn-outline-success" type="button" data-action="view-pop" data-id="' + escapeHtml(pop.id) + '" title="View POP customers & zones"><i class="bi bi-eye me-1"></i>View</button>' +
          '<button class="btn btn-sm btn-outline-primary" type="button" data-action="edit-pop" data-id="' + escapeHtml(pop.id) + '"><i class="bi bi-pencil me-1"></i>Edit</button>' +
          statusButton(pop.status, pop.id, 'pop') +
          '<button class="btn btn-sm btn-outline-danger" type="button" data-action="delete-pop" data-id="' + escapeHtml(pop.id) + '" data-name="' + escapeHtml(pop.name) + '" title="Delete POP"><i class="bi bi-trash3"></i></button>' +
        '</div></td></tr>';
    }).join('');

    return '<section class="fpr-card">' +
      '<div class="fpr-card-head">' +
        '<div class="fpr-filter-group">' +
          '<input type="search" id="fprPopSearchInput" class="form-control form-control-sm" style="min-height:34px;width:230px" placeholder="Search POPs, areas, OLTs…" value="' + escapeHtml(state.popSearch) + '">' +
          '<div class="btn-group btn-group-sm" role="group" aria-label="Filter POP ownership">' +
            '<button type="button" class="btn ' + (state.popFilterType === 'all' ? 'btn-success' : 'btn-outline-secondary') + '" data-action="filter-pop-type" data-type="all">All (' + state.pops.length + ')</button>' +
            '<button type="button" class="btn ' + (state.popFilterType === 'own' ? 'btn-success' : 'btn-outline-secondary') + '" data-action="filter-pop-type" data-type="own">Own POP</button>' +
            '<button type="button" class="btn ' + (state.popFilterType === 'reseller' ? 'btn-success' : 'btn-outline-secondary') + '" data-action="filter-pop-type" data-type="reseller">Reseller POP</button>' +
          '</div>' +
        '</div>' +
        '<button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-pops"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
      '</div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr>' +
        '<th>#</th><th>POP Name &amp; Area</th><th>Ownership</th><th>Services</th><th>Zones</th><th>Customers</th><th>Status</th><th class="text-end">Actions</th>' +
      '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="8" class="text-center text-muted py-5">No POP sub-stations match your filter. Click <strong>Create POP</strong> to add one.</td></tr>') +
      '</tbody></table></div></section>';
  }

  function renderZonesTabHtml() {
    const list = filteredZones();
    const popOptions = state.pops.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '"' + (String(state.zoneFilterPop) === String(p.id) ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>';
    }).join('');

    const rows = list.map(function (z, index) {
      const active = z.is_active !== false;
      const count = Number(z.customer_count || 0);
      return '<tr>' +
        '<td class="text-secondary">' + (index + 1) + '</td>' +
        '<td><strong>' + escapeHtml(z.name) + '</strong>' + (z.notes ? '<div class="small fpr-muted">' + escapeHtml(z.notes) + '</div>' : '') + '</td>' +
        '<td>' + (z.code ? '<span class="badge text-bg-light border text-dark font-monospace">' + escapeHtml(z.code) + '</span>' : '<span class="fpr-muted">—</span>') + '</td>' +
        '<td>' + (z.pop_name ? '<span class="fpr-pill ' + (z.pop_type === 'reseller' ? 'fpr-pill--reseller' : 'fpr-pill--own') + '">' + escapeHtml(z.pop_name) + '</span>' : '<span class="small fpr-muted">Unassigned / Global</span>') + '</td>' +
        '<td><span class="badge rounded-pill text-bg-light border text-dark">' + count.toLocaleString('en-BD') + ' customer' + (count === 1 ? '' : 's') + '</span></td>' +
        '<td>' + statusPill(active ? 'active' : 'archived') + '</td>' +
        '<td><div class="fpr-actions">' +
          '<button class="btn btn-sm btn-outline-primary" type="button" data-action="edit-zone" data-id="' + escapeHtml(z.id) + '"><i class="bi bi-pencil me-1"></i>Edit</button>' +
          '<button class="btn btn-sm ' + (active ? 'btn-outline-warning' : 'btn-outline-success') + '" type="button" data-action="toggle-zone" data-id="' + escapeHtml(z.id) + '" data-active="' + (active ? 'false' : 'true') + '">' + (active ? 'Archive' : 'Restore') + '</button>' +
          '<button class="btn btn-sm btn-outline-danger" type="button" data-action="delete-zone" data-id="' + escapeHtml(z.id) + '" data-name="' + escapeHtml(z.name) + '" data-count="' + count + '" title="Delete Zone"><i class="bi bi-trash3"></i></button>' +
        '</div></td></tr>';
    }).join('');

    return '<section class="fpr-card">' +
      '<div class="fpr-card-head">' +
        '<div class="fpr-filter-group">' +
          '<input type="search" id="fprZoneSearchInput" class="form-control form-control-sm" style="min-height:34px;width:220px" placeholder="Search zone name or code…" value="' + escapeHtml(state.zoneSearch) + '">' +
          '<select id="fprZonePopFilter" class="form-select form-select-sm" style="min-height:34px;width:200px"><option value="">All POPs</option>' + popOptions + '</select>' +
        '</div>' +
        '<div class="d-flex gap-2">' +
          '<button class="btn btn-sm btn-success" type="button" data-action="new-zone"><i class="bi bi-plus-lg me-1"></i>Add Zone</button>' +
          '<button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-pops"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
        '</div>' +
      '</div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr>' +
        '<th>#</th><th>Zone / Area Name</th><th>Code</th><th>Parent POP</th><th>Customers</th><th>Status</th><th class="text-end">Actions</th>' +
      '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="7" class="text-center text-muted py-5">No zones configured yet. Click <strong>Add Zone</strong> to organize your coverage areas.</td></tr>') +
      '</tbody></table></div></section>';
  }

  function renderPopManagement(section, error) {
    ['#fprPopModal', '#fprZoneModal', '#fprPopDetailDrawer'].forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (element) {
        const Modal = window.bootstrap && window.bootstrap.Modal;
        const Offcanvas = window.bootstrap && window.bootstrap.Offcanvas;
        const mInst = Modal && Modal.getInstance(element);
        if (mInst) mInst.dispose();
        const oInst = Offcanvas && Offcanvas.getInstance(element);
        if (oInst) oInst.dispose();
        element.remove();
      });
    });

    const ownCount = state.pops.filter(function (p) { return !(String(p.pop_type || '').toLowerCase() === 'reseller' || Boolean(p.reseller_id)); }).length;
    const resellerCount = state.pops.length - ownCount;
    const activeZoneCount = state.zones.filter(function (z) { return z.is_active !== false; }).length;

    const primaryAction = state.activeTab === 'zones'
      ? '<button class="btn btn-success" type="button" data-action="new-zone"><i class="bi bi-plus-lg me-2"></i>Add Zone</button>'
      : '<button class="btn btn-success" type="button" data-action="new-pop"><i class="bi bi-plus-lg me-2"></i>Create POP</button>';

    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success fw-semibold text-uppercase">Network &amp; Coverage</div><h1 class="h4 fw-bold mb-1">POP &amp; Zone Management</h1><p class="text-muted small mb-0">Organize company sub-stations, reseller POPs, and service coverage zones in one clean workspace.</p></div>' +
      '<div class="d-flex gap-2">' + primaryAction + '</div></div>' +
      (error ? errorBanner(error) : '') +
      '<div class="fpr-kpis">' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total POPs</div><div class="fpr-kpi-value">' + state.pops.length.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--emerald"><i class="bi bi-diagram-3"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Own POPs</div><div class="fpr-kpi-value">' + ownCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--teal"><i class="bi bi-building-check"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Reseller POPs</div><div class="fpr-kpi-value">' + resellerCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--indigo"><i class="bi bi-people"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total Zones</div><div class="fpr-kpi-value">' + activeZoneCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--amber"><i class="bi bi-geo-alt"></i></div></article>' +
      '</div>' +
      '<div class="fpr-tabs" role="tablist">' +
        '<button type="button" class="fpr-tab' + (state.activeTab === 'pops' ? ' active' : '') + '" data-action="switch-tab" data-tab="pops"><i class="bi bi-diagram-3"></i><span>POPs (Sub-Stations)</span><span class="badge rounded-pill text-bg-light border text-dark">' + state.pops.length + '</span></button>' +
        '<button type="button" class="fpr-tab' + (state.activeTab === 'zones' ? ' active' : '') + '" data-action="switch-tab" data-tab="zones"><i class="bi bi-geo-alt"></i><span>Zones / Areas</span><span class="badge rounded-pill text-bg-light border text-dark">' + state.zones.length + '</span></button>' +
      '</div>' +
      '<div id="fprTabContent">' + (state.activeTab === 'zones' ? renderZonesTabHtml() : renderPopsTabHtml()) + '</div>' +
      popModalHtml() +
      zoneModalHtml() +
      popDetailDrawerHtml();

    bindPopControls(section);
    bindSection(section, 'pop');
  }

  function bindPopControls(section) {
    const popSearch = section.querySelector('#fprPopSearchInput');
    if (popSearch) {
      popSearch.addEventListener('input', function () {
        state.popSearch = popSearch.value;
        const host = section.querySelector('#fprTabContent');
        if (host && state.activeTab === 'pops') {
          host.innerHTML = renderPopsTabHtml();
          bindPopControls(section);
          const nextInput = section.querySelector('#fprPopSearchInput');
          if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length); }
        }
      });
    }
    const zoneSearch = section.querySelector('#fprZoneSearchInput');
    if (zoneSearch) {
      zoneSearch.addEventListener('input', function () {
        state.zoneSearch = zoneSearch.value;
        const host = section.querySelector('#fprTabContent');
        if (host && state.activeTab === 'zones') {
          host.innerHTML = renderZonesTabHtml();
          bindPopControls(section);
          const nextInput = section.querySelector('#fprZoneSearchInput');
          if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length); }
        }
      });
    }
    const zonePopFilter = section.querySelector('#fprZonePopFilter');
    if (zonePopFilter) {
      zonePopFilter.addEventListener('change', function () {
        state.zoneFilterPop = zonePopFilter.value;
        const host = section.querySelector('#fprTabContent');
        if (host && state.activeTab === 'zones') {
          host.innerHTML = renderZonesTabHtml();
          bindPopControls(section);
        }
      });
    }
  }

  function popModalHtml() {
    const resellerOptions = state.resellers
      .filter(function (r) { return r.status === 'active'; })
      .map(function (r) { return '<option value="' + escapeHtml(r.id) + '">' + escapeHtml(r.name) + ' — ' + escapeHtml(r.email || r.username || '') + '</option>'; })
      .join('');

    return '<div class="modal fade" id="fprPopModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">' +
      '<form id="fprPopForm" novalidate>' +
      '<div class="modal-header"><h5 class="modal-title fw-bold" id="fprPopModalTitle">Create POP</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprPopFormError"></div><input type="hidden" name="id">' +
        '<div class="row g-3">' +
          '<div class="col-12 col-md-6"><label class="form-label" for="fprPopName">POP Name <span class="text-danger">*</span></label><input class="form-control" id="fprPopName" name="name" maxlength="100" placeholder="e.g. Uttara Sector 10 POP" required></div>' +
          '<div class="col-12 col-md-6"><label class="form-label" for="fprPopAreaZone">Default Area / Zone</label><input class="form-control" id="fprPopAreaZone" name="area_zone" maxlength="150" placeholder="e.g. Uttara, Sector 10"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label" for="fprPopType">Ownership</label><select class="form-select" id="fprPopType" name="pop_type"><option value="own">Own Company POP</option><option value="reseller">Reseller POP</option></select></div>' +
          '<div class="col-12 col-md-6 d-none" id="fprPopResellerWrap"><label class="form-label" for="fprPopReseller">Assign Reseller</label><select class="form-select" name="reseller_id" id="fprPopReseller"><option value="">Select reseller (optional)</option>' + resellerOptions + '</select><div class="form-text" id="fprPopOwnerHelp">Assign this POP to an active reseller account.</div></div>' +
          '<div class="col-12"><div class="border rounded-3 p-3 bg-light-subtle"><div class="small fw-semibold text-muted text-uppercase mb-2">Enabled Services</div><div class="d-flex flex-wrap gap-4">' +
            '<div class="form-check form-switch"><input class="form-check-input" type="checkbox" name="pppoe_enabled" id="fprPppoeEnabled" checked><label class="form-check-label fw-medium" for="fprPppoeEnabled">PPPoE Broadband</label></div>' +
            '<div class="form-check form-switch"><input class="form-check-input" type="checkbox" name="hotspot_enabled" id="fprHotspotEnabled"><label class="form-check-label fw-medium" for="fprHotspotEnabled">Hotspot Wireless / Vouchers</label></div>' +
          '</div></div></div>' +
          '<div class="col-12 d-none" id="fprPopCommissionWrap"><div class="row g-3">' +
            '<div class="col-6"><label class="form-label" for="fprPopCommType">Commission Type</label><select class="form-select" id="fprPopCommType" name="commission_type"><option value="percentage">Percentage (%)</option><option value="fixed">Fixed (৳)</option></select></div>' +
            '<div class="col-6"><label class="form-label" for="fprPopCommRate">Commission Rate</label><input class="form-control" id="fprPopCommRate" type="number" name="commission_rate" min="0" step="0.01" value="0"></div>' +
            '<div class="col-12"><div class="form-text mt-0">For reseller voucher batches, rate &gt; 0 sets reseller margin per voucher; at 0, package wholesale pricing applies.</div></div>' +
          '</div></div>' +
          '<div class="col-12">' +
            '<button type="button" class="fpr-adv-toggle" id="fprPopAdvancedToggle" data-bs-toggle="collapse" data-bs-target="#fprPopAdvancedCollapse" aria-expanded="false" aria-controls="fprPopAdvancedCollapse">' +
              '<span><i class="bi bi-sliders2 me-2 text-success"></i>Advanced Network &amp; Hardware <span class="text-muted fw-normal">(Optional)</span></span>' +
              '<i class="bi bi-chevron-down" id="fprPopAdvancedChevron"></i>' +
            '</button>' +
            '<div class="collapse mt-2" id="fprPopAdvancedCollapse"><div class="border rounded-3 p-3 bg-white">' +
              '<div id="fprPopAdvancedStatus" class="small text-muted mb-2 d-none"></div>' +
              '<div class="row g-3 mb-3">' +
                '<div class="col-12 col-md-6"><label class="form-label" for="fprPopOlt">OLT Device <span class="text-muted fw-normal">(Optional)</span></label><select class="form-select" name="olt_id" id="fprPopOlt"><option value="">None / Unassigned</option></select></div>' +
                '<div class="col-12 col-md-6"><label class="form-label" for="fprPopRouter">MikroTik Router <span class="text-muted fw-normal">(Optional)</span></label><select class="form-select" name="router_id" id="fprPopRouter"><option value="">Default active router</option></select></div>' +
              '</div>' +
              '<div class="border rounded-3 p-3 mb-3"><div class="small fw-semibold text-uppercase text-muted mb-2">PPPoE Overrides (Optional)</div>' +
                '<div class="row g-3">' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprPppoeIpPool">PPPoE IP Pool</label><select class="form-select" name="pppoe_ip_pool" id="fprPppoeIpPool"><option value="">None / Unassigned</option></select><div class="form-text">Optional. When None / Unassigned, the POP inherits the IP pool from each Package MikroTik Profile.</div></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprPppoeServer">PPPoE Server</label><select class="form-select" name="pppoe_server" id="fprPppoeServer"><option value="">Shared server (none)</option></select></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprPppoeInterface">PPPoE Interface</label><input class="form-control" name="pppoe_interface" id="fprPppoeInterface" maxlength="100" placeholder="e.g. ether1"></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprPopVlan">PPPoE VLAN ID</label><input class="form-control" type="number" name="vlan_id" id="fprPopVlan" min="1" max="4094" placeholder="1–4094 (optional)"></div>' +
                '</div></div>' +
              '<div class="border rounded-3 p-3"><div class="small fw-semibold text-uppercase text-muted mb-2">Hotspot Overrides (Optional)</div>' +
                '<div class="row g-3">' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprHotspotServer">Hotspot Server</label><input class="form-control" name="hotspot_server" id="fprHotspotServer" maxlength="100" placeholder="all (default)"></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprHotspotIpPool">Hotspot IP Pool</label><select class="form-select" name="hotspot_ip_pool" id="fprHotspotIpPool"><option value="">None / Inherit from Profile</option></select></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprHotspotInterface">Hotspot Interface</label><input class="form-control" name="hotspot_interface" id="fprHotspotInterface" maxlength="100" placeholder="e.g. bridge-hotspot"></div>' +
                  '<div class="col-12 col-md-6"><label class="form-label" for="fprHotspotVlan">Hotspot VLAN ID</label><input class="form-control" type="number" name="hotspot_vlan_id" id="fprHotspotVlan" min="1" max="4094" placeholder="1–4094 (optional)"></div>' +
                '</div><div class="form-text mt-2">Hotspot pool is stored on the POP Hotspot binding and is never reused for PPPoE.</div></div>' +
            '</div></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="button" class="btn btn-success" id="fprPopSave" data-action="save-pop">Save POP</button></div>' +
      '</form></div></div></div>';
  }

  function zoneModalHtml() {
    const popOptions = state.pops.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + '</option>';
    }).join('');
    return '<div class="modal fade" id="fprZoneModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprZoneForm" novalidate>' +
      '<div class="modal-header"><h5 class="modal-title fw-bold" id="fprZoneModalTitle">Add Zone / Area</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprZoneFormError"></div><input type="hidden" name="id">' +
        '<div class="mb-3"><label class="form-label" for="fprZoneName">Zone / Area Name <span class="text-danger">*</span></label><input class="form-control" id="fprZoneName" name="name" maxlength="100" placeholder="e.g. Sector 10, Road 5" required></div>' +
        '<div class="mb-3"><label class="form-label" for="fprZonePop">Parent POP <span class="text-muted fw-normal">(Optional)</span></label><select class="form-select" id="fprZonePop" name="pop_id"><option value="">No Parent POP / Global</option>' + popOptions + '</select></div>' +
        '<div class="mb-3"><label class="form-label" for="fprZoneCode">Short Code <span class="text-muted fw-normal">(Optional)</span></label><input class="form-control" id="fprZoneCode" name="code" maxlength="32" placeholder="e.g. SEC-10"></div>' +
        '<div class="mb-3"><label class="form-label" for="fprZoneNotes">Notes <span class="text-muted fw-normal">(Optional)</span></label><textarea class="form-control" id="fprZoneNotes" name="notes" rows="2" maxlength="500" placeholder="Coverage landmarks, TJ box info…"></textarea></div>' +
        '<div class="form-check form-switch"><input class="form-check-input" type="checkbox" id="fprZoneActive" name="is_active" checked><label class="form-check-label" for="fprZoneActive">Active zone (visible in dropdowns)</label></div>' +
      '</div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="button" class="btn btn-success" id="fprZoneSave">Save Zone</button></div>' +
      '</form></div></div></div>';
  }

  function popDetailDrawerHtml() {
    return '<div class="offcanvas offcanvas-end" tabindex="-1" id="fprPopDetailDrawer" style="width:min(720px,96vw)" aria-labelledby="fprPopDetailTitle">' +
      '<div class="offcanvas-header border-bottom bg-light-subtle">' +
        '<div><div class="small text-success fw-semibold text-uppercase">POP Overview</div><h5 class="offcanvas-title fw-bold mb-0" id="fprPopDetailTitle">POP Details</h5></div>' +
        '<button type="button" class="btn-close" data-bs-dismiss="offcanvas" aria-label="Close"></button>' +
      '</div>' +
      '<div class="offcanvas-body" id="fprPopDetailBody"><div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2"></span>Loading POP details…</div></div>' +
    '</div>';
  }

  async function openPopDetail(popId) {
    const drawerEl = document.getElementById('fprPopDetailDrawer');
    const titleEl = document.getElementById('fprPopDetailTitle');
    const bodyEl = document.getElementById('fprPopDetailBody');
    if (!drawerEl || !bodyEl) return;
    titleEl.textContent = 'Loading POP…';
    bodyEl.innerHTML = '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2"></span>Loading strictly scoped POP customers &amp; zones…</div>';
    if (window.bootstrap && window.bootstrap.Offcanvas) {
      window.bootstrap.Offcanvas.getOrCreateInstance(drawerEl).show();
    }
    try {
      const data = await apiRequest('/pops/' + encodeURIComponent(popId) + '/overview');
      const pop = data.pop || {};
      const zones = Array.isArray(data.zones) ? data.zones : [];
      const customers = Array.isArray(data.customers) ? data.customers : [];
      const stats = data.stats || {};
      titleEl.textContent = pop.name || ('POP #' + popId);

      const hwLine = [
        pop.olt_name ? '<span class="badge text-bg-light border text-dark"><i class="bi bi-hdd-network me-1 text-success"></i>OLT: ' + escapeHtml(pop.olt_name) + '</span>' : '',
        pop.router_name ? '<span class="badge text-bg-light border text-dark"><i class="bi bi-router me-1 text-primary"></i>Router: ' + escapeHtml(pop.router_name) + '</span>' : '',
        pop.pppoe_ip_pool ? '<span class="badge text-bg-light border text-dark">Pool: ' + escapeHtml(pop.pppoe_ip_pool) + '</span>' : ''
      ].filter(Boolean).join(' ');

      const zoneChips = zones.length
        ? zones.map(function (z) {
            return '<span class="fpr-pill fpr-pill--zone">' + escapeHtml(z.name) + ' (' + Number(z.customer_count || 0) + ')</span>';
          }).join(' ')
        : '<span class="small text-muted">No zones linked to this POP yet.</span>';

      const customerRows = customers.length
        ? customers.map(function (c) {
            const onlineDot = c.is_online
              ? '<span class="badge rounded-pill text-bg-success">Online</span>'
              : '<span class="badge rounded-pill text-bg-light border text-secondary">Offline</span>';
            const billClass = String(c.billing_status || '').toLowerCase() === 'paid' ? 'text-bg-success' : 'text-bg-warning';
            return '<tr>' +
              '<td><a class="fw-semibold text-decoration-none" href="/admin/customers/' + encodeURIComponent(c.id) + '">' + escapeHtml(c.full_name || c.username) + '</a><div class="small text-muted font-monospace">' + escapeHtml(c.username) + (c.phone ? ' · ' + escapeHtml(c.phone) : '') + '</div></td>' +
              '<td>' + (c.zone_name ? '<span class="fpr-pill fpr-pill--zone">' + escapeHtml(c.zone_name) + '</span>' : '<span class="small text-muted">' + escapeHtml(c.area_zone || '—') + '</span>') + '</td>' +
              '<td><div>' + escapeHtml(c.package_name || '—') + '</div><div class="small text-muted">' + escapeHtml(c.expiration_date || '—') + '</div></td>' +
              '<td>' + onlineDot + (c.session_ip ? '<div class="small text-muted font-monospace">' + escapeHtml(c.session_ip) + '</div>' : '') + '</td>' +
              '<td><span class="badge rounded-pill ' + billClass + '">' + escapeHtml(c.billing_status || 'unpaid') + '</span></td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="5" class="text-center text-muted py-4">No customers are assigned to this POP yet.</td></tr>';

      bodyEl.innerHTML =
        '<div class="d-flex flex-wrap align-items-center gap-2 mb-3">' +
          popTypePill(pop) + statusPill(pop.status) +
          (pop.reseller_name ? '<span class="small text-muted">Reseller: <strong>' + escapeHtml(pop.reseller_name) + '</strong></span>' : '') +
        '</div>' +
        (hwLine ? '<div class="d-flex flex-wrap gap-2 mb-3">' + hwLine + '</div>' : '') +
        '<div class="row g-2 mb-4">' +
          '<div class="col-3"><div class="fpr-stat-mini"><small>Total</small><strong>' + Number(stats.total_customers || 0) + '</strong></div></div>' +
          '<div class="col-3"><div class="fpr-stat-mini"><small>Online</small><strong class="text-success">' + Number(stats.online_count || 0) + '</strong></div></div>' +
          '<div class="col-3"><div class="fpr-stat-mini"><small>Active</small><strong class="text-primary">' + Number(stats.active_count || 0) + '</strong></div></div>' +
          '<div class="col-3"><div class="fpr-stat-mini"><small>Expired</small><strong class="text-danger">' + Number(stats.expired_count || 0) + '</strong></div></div>' +
        '</div>' +
        '<div class="mb-4"><div class="d-flex align-items-center justify-content-between mb-2"><h6 class="fw-bold mb-0">Zones in this POP (' + zones.length + ')</h6><button type="button" class="btn btn-sm btn-outline-success" data-action="new-zone-for-pop" data-pop-id="' + escapeHtml(pop.id) + '"><i class="bi bi-plus-lg me-1"></i>Add Zone</button></div><div class="d-flex flex-wrap gap-2">' + zoneChips + '</div></div>' +
        '<div><div class="d-flex align-items-center justify-content-between mb-2"><h6 class="fw-bold mb-0">POP Customers (' + customers.length + ')</h6><a class="btn btn-sm btn-outline-secondary" href="/admin/customers?pop=' + encodeURIComponent(pop.id) + '">Open in All Customers</a></div>' +
        '<div class="table-responsive border rounded-3"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Customer</th><th>Zone</th><th>Package / Expiry</th><th>Live</th><th>Billing</th></tr></thead><tbody>' + customerRows + '</tbody></table></div></div>';
    } catch (error) {
      bodyEl.innerHTML = errorBanner(error.message || 'Unable to load POP overview.');
    }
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
      return '<tr><td><span class="fw-semibold">' + escapeHtml(reseller.name) + '</span><div class="small fpr-muted">#' + escapeHtml(reseller.id) + '</div></td>' +
        '<td><div>' + escapeHtml(reseller.email || reseller.username || '—') + '</div><div class="small fpr-muted">' + escapeHtml(reseller.phone || '') + '</div></td>' +
        '<td><div class="fpr-badges">' + badges + '</div></td><td>' + statusPill(status) + '</td>' +
        '<td><div class="fpr-actions"><button type="button" class="btn btn-sm btn-outline-success" data-action="wallet-topup" data-id="' + escapeHtml(reseller.id) + '"><i class="bi bi-wallet2 me-1"></i>Top-up Wallet</button>' + resetPwdBtn + resend + cancel + statusButton(reseller.status, reseller.id, 'reseller', status === 'pending' || status === 'expired') + deleteBtn + '</div></td></tr>';
    }).join('');
    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success fw-semibold text-uppercase">Access &amp; Invitations</div><h1 class="h4 fw-bold mb-1">Reseller Accounts &amp; Access</h1><p class="text-muted small mb-0">Review reseller access, assigned POPs and invitation lifecycle.</p></div>' +
      '<button class="btn btn-success" type="button" data-action="new-reseller"><i class="bi bi-person-plus me-2"></i>Invite Reseller</button></div>' +
      (error ? errorBanner(error) : '') +
      '<section class="fpr-card"><div class="fpr-card-head"><div class="fw-semibold">Reseller Directory</div><button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-resellers"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button></div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr><th>Name</th><th>Email / Login ID &amp; Phone</th><th>Assigned POPs</th><th>Invite Status</th><th class="text-end">Actions</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="5" class="text-center text-muted py-4">No reseller accounts found.</td></tr>') +
      '</tbody></table></div></section>' + resellerModalHtml() + walletTopupModalHtml() + resetResellerPasswordModalHtml();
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

  function resetResellerPasswordModalHtml() {
    return '<div class="modal fade" id="fprResetPwdModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprResetPwdForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold">Reset Reseller Password</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprResetPwdError"></div><div id="fprResetPwdInfo" class="small text-muted mb-3"></div><input type="hidden" name="resellerId">' +
      '<div class="mb-3"><label class="form-label" for="fprResetPwdMode">Reset Method</label><select class="form-select" id="fprResetPwdMode" name="mode"><option value="email">Email 30-minute reset link</option><option value="direct">Set temporary password directly</option></select></div>' +
      '<div class="mb-3 d-none" id="fprResetPwdDirectWrap"><label class="form-label" for="fprResetPwdInput">Temporary Password (min 8 chars)</label><input class="form-control" id="fprResetPwdInput" name="password" type="text" minlength="8" maxlength="128" autocomplete="new-password" placeholder="Enter temporary password"></div>' +
      '<div class="d-none border rounded-3 p-3 bg-light" id="fprResetPwdLinkWrap"><div class="small fw-semibold mb-1">One-time Reset Link (copy &amp; share)</div><div class="input-group input-group-sm"><input class="form-control font-monospace" id="fprResetPwdLinkOutput" readonly><button class="btn btn-outline-success" type="button" id="fprResetPwdCopyBtn"><i class="bi bi-clipboard me-1"></i>Copy</button></div></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Close</button><button type="submit" class="btn btn-success" id="fprResetPwdSubmit">Reset Password</button></div></form></div></div></div>';
  }

  function openResetPasswordModal(resellerId, name, email) {
    const form = document.getElementById('fprResetPwdForm');
    if (!form) return;
    form.reset();
    form.elements.resellerId.value = String(resellerId);
    const info = form.querySelector('#fprResetPwdInfo');
    if (info) info.textContent = 'Reseller: ' + name + (email ? ' (' + email + ')' : '');
    form.querySelector('#fprResetPwdError').innerHTML = '';
    form.querySelector('#fprResetPwdDirectWrap').classList.add('d-none');
    form.querySelector('#fprResetPwdLinkWrap').classList.add('d-none');
    const modeSelect = form.querySelector('#fprResetPwdMode');
    modeSelect.onchange = function () {
      form.querySelector('#fprResetPwdDirectWrap').classList.toggle('d-none', modeSelect.value !== 'direct');
    };
    const copyBtn = form.querySelector('#fprResetPwdCopyBtn');
    if (copyBtn) {
      copyBtn.onclick = function () {
        const out = form.querySelector('#fprResetPwdLinkOutput');
        if (out && out.value && navigator.clipboard) {
          navigator.clipboard.writeText(out.value).then(function () { showToast('Reset link copied.', 'success'); }).catch(function () {});
        }
      };
    }
    modalInstance('fprResetPwdModal').show();
  }

  document.addEventListener('submit', async function (event) {
    const form = event.target;
    if (!form || form.id !== 'fprResetPwdForm') return;
    event.preventDefault();
    const submitBtn = form.querySelector('#fprResetPwdSubmit');
    const errorHost = form.querySelector('#fprResetPwdError');
    if (errorHost) errorHost.innerHTML = '';
    const resellerId = form.elements.resellerId.value;
    const mode = form.elements.mode.value;
    const password = String(form.elements.password.value || '').trim();
    if (mode === 'direct' && password.length < 8) {
      if (errorHost) errorHost.innerHTML = errorBanner('Temporary password must be at least 8 characters.');
      return;
    }
    const payload = mode === 'direct' ? { mode: 'direct', password: password } : { mode: 'email' };
    const run = async function () {
      const resp = await apiRequest('/resellers/' + encodeURIComponent(resellerId) + '/reset-password', { method: 'POST', body: payload });
      showToast(resp.message || 'Reseller password reset completed.', 'success');
      if (resp.resetUrl) {
        const wrap = form.querySelector('#fprResetPwdLinkWrap');
        const out = form.querySelector('#fprResetPwdLinkOutput');
        if (wrap && out) { out.value = resp.resetUrl; wrap.classList.remove('d-none'); }
      } else {
        closeModal('fprResetPwdModal');
      }
    };
    try {
      if (window.FazDirtySave && window.FazDirtySave.runAction) {
        await window.FazDirtySave.runAction(submitBtn, run, { busyLabel: 'Resetting…' });
      } else {
        await run();
      }
    } catch (error) {
      if (errorHost) errorHost.innerHTML = errorBanner(error.message || 'Unable to reset password.');
      showToast(error.message || 'Unable to reset password.', 'danger');
    }
  });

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
    if (!form || !['amount', 'paymentProvider', 'externalReference', 'notes'].includes(event.target.name)) return;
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
        if (action === 'switch-tab') {
          state.activeTab = button.dataset.tab === 'zones' ? 'zones' : 'pops';
          renderPopManagement(section, '');
          return;
        }
        if (action === 'filter-pop-type') {
          state.popFilterType = button.dataset.type || 'all';
          const host = section.querySelector('#fprTabContent');
          if (host) { host.innerHTML = renderPopsTabHtml(); bindPopControls(section); }
          return;
        }
        if (action === 'new-pop') return await openPopModal(null);
        if (action === 'edit-pop') return await openPopModal(state.pops.find(function (item) { return String(item.id) === String(id); }));
        if (action === 'view-pop') return await openPopDetail(id);
        if (action === 'new-zone') return openZoneModal(null, null);
        if (action === 'new-zone-for-pop') return openZoneModal(null, button.dataset.popId || null);
        if (action === 'edit-zone') return openZoneModal(state.zones.find(function (item) { return String(item.id) === String(id); }), null);
        if (action === 'toggle-zone') {
          const nextActive = button.dataset.active === 'true';
          const run = async function () {
            await apiRequest('/zones/' + encodeURIComponent(id) + '/status', { method: 'PATCH', body: { is_active: nextActive } });
            showToast(nextActive ? 'Zone restored.' : 'Zone archived.', 'success');
            await window.loadPopManagement();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: nextActive ? 'Restoring…' : 'Archiving…' })
            : await run();
        }
        if (action === 'delete-zone') {
          const zName = button.dataset.name || ('Zone #' + id);
          const count = Number(button.dataset.count || 0);
          if (count > 0) {
            if (!window.confirm('Zone "' + zName + '" has ' + count + ' assigned customer(s) and cannot be hard-deleted. Archive it instead?')) return;
          } else {
            if (!window.confirm('Permanently delete zone "' + zName + '"?')) return;
          }
          const run = async function () {
            const resp = await apiRequest('/zones/' + encodeURIComponent(id) + (count > 0 ? '?archive=1' : ''), { method: 'DELETE' });
            showToast(resp.message || 'Zone updated.', 'success');
            await window.loadPopManagement();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: count > 0 ? 'Archiving…' : 'Deleting…' })
            : await run();
        }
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
        if (action === 'toggle-pop') return await toggleRecord('pop', id, button.dataset.status, button);
        if (action === 'toggle-reseller') return await toggleRecord('reseller', id, button.dataset.status, button);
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
          return openResetPasswordModal(id, button.dataset.name || ('Reseller #' + id), button.dataset.email || '');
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
      }
    });
  }

  async function savePopForm(form, saveBtn, container) {
    container = container || form || (saveBtn && saveBtn.closest('.modal') ? saveBtn.closest('.modal').querySelector('.modal-body') : null) || document.querySelector('.modal.show .modal-body') || document.querySelector('#fprPopModal .modal-body');
    const lockTarget = form || container;
    if (!container) {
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
    const popTypeSelect = container.querySelector('[name="pop_type"]');
    const resellerSelect = container.querySelector('[name="reseller_id"]');
    const oltSelect = container.querySelector('[name="olt_id"]');
    const routerSelect = container.querySelector('[name="router_id"]');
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
    const popType = popTypeSelect && popTypeSelect.value === 'reseller' ? 'reseller' : 'own';
    const resellerId = popType === 'reseller' && resellerSelect && resellerSelect.value ? resellerSelect.value : null;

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
      pop_type: popType,
      reseller_id: resellerId,
      olt_id: oltSelect && oltSelect.value ? Number(oltSelect.value) : null,
      router_id: routerSelect && routerSelect.value ? Number(routerSelect.value) : null,
      vlan_id: vlanInput && vlanInput.value ? Number(vlanInput.value) : null,
      pppoe_enabled: Boolean(pppoeEnabledInput && pppoeEnabledInput.checked),
      pppoe_ip_pool: pppoePoolInput && pppoePoolInput.value ? pppoePoolInput.value : null,
      pppoe_server: pppoeServerInput && pppoeServerInput.value ? pppoeServerInput.value : null,
      pppoe_interface: pppoeInterfaceInput && pppoeInterfaceInput.value ? pppoeInterfaceInput.value.trim() : null,
      commission_type: popType === 'reseller' && commTypeSelect ? commTypeSelect.value : 'percentage',
      commission_rate: popType === 'reseller' && commRateInput ? Number(commRateInput.value || 0) : 0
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
      saveBtn.textContent = 'Saving…';
    }

    try {
      const response = await apiRequest(endpoint, { method: method, body: payload });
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
        if (field) { field.classList.add('is-invalid'); field.setAttribute('aria-invalid', 'true'); }
      } else {
        mapPopFieldErrors(error, container);
      }
      if (errorHost) errorHost.innerHTML = errorBanner(error.message || 'Unable to save POP. Please try again.');
      showToast(error.message || 'Unable to save POP. Please try again.', 'danger');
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

  async function saveZoneForm(form, saveBtn) {
    const errorHost = form.querySelector('#fprZoneFormError');
    if (errorHost) errorHost.innerHTML = '';
    clearFieldErrors(form);
    const nameInput = form.querySelector('[name="name"]');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) {
      if (nameInput) { nameInput.classList.add('is-invalid'); nameInput.focus(); }
      if (errorHost) errorHost.innerHTML = errorBanner('Zone name is required.');
      return false;
    }
    const id = form.elements.id.value;
    const payload = {
      name: name,
      pop_id: form.elements.pop_id.value ? Number(form.elements.pop_id.value) : null,
      code: String(form.elements.code.value || '').trim() || null,
      notes: String(form.elements.notes.value || '').trim() || null,
      is_active: Boolean(form.elements.is_active.checked)
    };
    try {
      const resp = await apiRequest('/zones' + (id ? '/' + encodeURIComponent(id) : ''), {
        method: id ? 'PUT' : 'POST',
        body: payload
      });
      if (!resp || resp.success !== true || !resp.zone) throw new Error('Unable to save zone.');
      closeModal('fprZoneModal');
      showToast(id ? 'Zone updated successfully.' : 'Zone created successfully.', 'success');
      if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
      await window.loadPopManagement();
      return true;
    } catch (error) {
      if (errorHost) errorHost.innerHTML = errorBanner(error.message || 'Unable to save zone.');
      showToast(error.message || 'Unable to save zone.', 'danger');
      throw error;
    }
  }

  function openZoneModal(zone, defaultPopId) {
    const form = document.getElementById('fprZoneForm');
    if (!form) return;
    form.reset();
    clearFieldErrors(form);
    form.querySelector('#fprZoneFormError').innerHTML = '';
    form.elements.id.value = zone ? String(zone.id) : '';
    form.elements.name.value = zone ? (zone.name || '') : '';
    form.elements.pop_id.value = zone && zone.pop_id ? String(zone.pop_id) : (defaultPopId ? String(defaultPopId) : '');
    form.elements.code.value = zone ? (zone.code || '') : '';
    form.elements.notes.value = zone ? (zone.notes || '') : '';
    form.elements.is_active.checked = zone ? zone.is_active !== false : true;
    const titleEl = document.getElementById('fprZoneModalTitle');
    if (titleEl) titleEl.textContent = zone ? 'Edit Zone / Area' : 'Add Zone / Area';
    const saveBtn = form.querySelector('#fprZoneSave');
    if (window.FazDirtySave && saveBtn) {
      const api = window.FazDirtySave.attach({
        container: form,
        button: saveBtn,
        mode: zone ? 'edit' : 'create',
        createLabel: 'Save Zone',
        onSave: function () { return saveZoneForm(form, saveBtn); }
      });
      if (api) {
        api.setMode(zone ? 'edit' : 'create', 'Save Zone');
        api.refreshBaseline();
      }
    }
    modalInstance('fprZoneModal').show();
  }

  document.addEventListener('submit', function (event) {
    const form = event.target;
    if (!form || (form.id !== 'fprPopForm' && form.id !== 'fprResellerForm' && form.id !== 'fprZoneForm')) return;
    event.preventDefault();
    if (form.id === 'fprPopForm') {
      event.stopImmediatePropagation();
      const saveBtn = form.querySelector('#fprPopSave');
      if (saveBtn && saveBtn._fazDirtySaveApi) saveBtn._fazDirtySaveApi.save();
      else savePopForm(form, saveBtn);
    } else if (form.id === 'fprZoneForm') {
      event.stopImmediatePropagation();
      const saveBtn = form.querySelector('#fprZoneSave');
      if (saveBtn && saveBtn._fazDirtySaveApi) saveBtn._fazDirtySaveApi.save();
      else saveZoneForm(form, saveBtn).catch(function () {});
    }
  }, true);

  document.addEventListener('click', function (event) {
    const target = event.target && event.target.nodeType === 1 ? event.target : event.target && event.target.parentElement;
    const saveZoneBtn = target && target.closest ? target.closest('#fprZoneSave') : null;
    if (saveZoneBtn) {
      event.preventDefault();
      if (saveZoneBtn._fazDirtySaveApi) saveZoneBtn._fazDirtySaveApi.save();
      else {
        const zForm = saveZoneBtn.closest('form') || document.getElementById('fprZoneForm');
        if (zForm) saveZoneForm(zForm, saveZoneBtn).catch(function () {});
      }
      return;
    }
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

  function ensureSelectOption(select, value, label) {
    if (!select) return;
    const val = String(value == null ? '' : value);
    if (val && !Array.from(select.options).some(function (o) { return o.value === val; })) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label || val;
      select.appendChild(opt);
    }
    select.value = val;
  }

  async function loadAdvancedHardwareAndPools(form, pop) {
    const statusEl = form && form.querySelector('#fprPopAdvancedStatus');
    if (statusEl) {
      statusEl.classList.remove('d-none');
      statusEl.textContent = 'Loading optional OLT, Router, and MikroTik pool options…';
    }
    await Promise.all([
      loadPopIpPools(form, pop),
      loadPppoeServers(form, pop),
      loadPopOltAndRouters(form, pop)
    ]);
    if (statusEl) statusEl.classList.add('d-none');
    const saveBtn = form && form.querySelector('#fprPopSave');
    if (saveBtn && saveBtn._fazDirtySaveApi && form.dataset.advFirstLoad !== 'done') {
      form.dataset.advFirstLoad = 'done';
      saveBtn._fazDirtySaveApi.refreshBaseline();
    }
  }

  async function loadPopOltAndRouters(form, pop) {
    const oltSelect = form && form.querySelector('#fprPopOlt');
    const routerSelect = form && form.querySelector('#fprPopRouter');
    if (oltSelect) {
      const curOlt = pop && pop.olt_id ? String(pop.olt_id) : '';
      const res = await apiRequest('/devices?type=olt').catch(function () { return null; });
      const list = Array.isArray(res && res.devices) ? res.devices : (Array.isArray(res) ? res : []);
      const olts = list.filter(function (d) { return d && (!d.device_type || String(d.device_type).toLowerCase() === 'olt'); });
      oltSelect.innerHTML = '<option value="">None / Unassigned</option>';
      olts.forEach(function (d) {
        const opt = document.createElement('option');
        opt.value = String(d.id);
        opt.textContent = String(d.name || ('OLT #' + d.id)) + (d.ip_address ? ' (' + d.ip_address + ')' : '');
        oltSelect.appendChild(opt);
      });
      ensureSelectOption(oltSelect, curOlt, pop && pop.olt_name ? (pop.olt_name + ' (current)') : ('OLT #' + curOlt));
    }
    if (routerSelect) {
      const curRouter = pop && pop.router_id ? String(pop.router_id) : '';
      const res = await apiRequest('/mikrotik').catch(function () { return null; });
      const routers = Array.isArray(res && res.routers) ? res.routers : (Array.isArray(res && res.devices) ? res.devices : (Array.isArray(res) ? res : []));
      routerSelect.innerHTML = '<option value="">Default active router</option>';
      routers.forEach(function (r) {
        const opt = document.createElement('option');
        opt.value = String(r.id);
        opt.textContent = String(r.router_name || r.name || ('Router #' + r.id)) + (r.host ? ' (' + r.host + ')' : '');
        routerSelect.appendChild(opt);
      });
      ensureSelectOption(routerSelect, curRouter, pop && pop.router_name ? (pop.router_name + ' (current)') : ('Router #' + curRouter));
    }
  }

  async function openPopModal(pop) {
    const section = document.getElementById('view-pop-management');
    const form = section && section.querySelector('#fprPopForm');
    if (!form) throw new Error('POP editor is not ready. Refresh the view and try again.');
    form.reset();
    clearFieldErrors(form);
    delete form.dataset.advLoaded;
    delete form.dataset.advFirstLoad;

    const isReseller = Boolean(pop && (String(pop.pop_type || '').toLowerCase() === 'reseller' || pop.reseller_id));
    form.elements.id.value = pop ? pop.id : '';
    form.elements.name.value = pop ? pop.name || '' : '';
    form.elements.area_zone.value = pop ? pop.area_zone || '' : '';
    form.elements.pop_type.value = isReseller ? 'reseller' : 'own';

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
    form.elements.hotspot_enabled.checked = Boolean(pop && pop.hotspot_enabled);
    form.elements.hotspot_server.value = pop ? pop.hotspot_server || '' : '';
    form.elements.hotspot_interface.value = pop ? pop.hotspot_interface || '' : '';
    form.elements.hotspot_vlan_id.value = pop && pop.hotspot_vlan_id ? pop.hotspot_vlan_id : '';
    form.elements.pppoe_interface.value = pop ? pop.pppoe_interface || '' : '';
    form.elements.commission_type.value = pop ? pop.commission_type || 'percentage' : 'percentage';
    form.elements.commission_rate.value = pop ? pop.commission_rate || 0 : 0;

    // Seed stored values into optional advanced selects without firing live MikroTik calls on modal open.
    ensureSelectOption(form.querySelector('#fprPppoeIpPool'), pop ? pop.pppoe_ip_pool || '' : '', pop && pop.pppoe_ip_pool ? pop.pppoe_ip_pool : '');
    ensureSelectOption(form.querySelector('#fprHotspotIpPool'), pop ? pop.hotspot_ip_pool || '' : '', pop && pop.hotspot_ip_pool ? pop.hotspot_ip_pool : '');
    ensureSelectOption(form.querySelector('#fprPppoeServer'), pop ? pop.pppoe_server || '' : '', pop && pop.pppoe_server ? pop.pppoe_server : '');
    ensureSelectOption(form.querySelector('#fprPopOlt'), pop && pop.olt_id ? String(pop.olt_id) : '', pop && pop.olt_name ? pop.olt_name : (pop && pop.olt_id ? 'OLT #' + pop.olt_id : ''));
    ensureSelectOption(form.querySelector('#fprPopRouter'), pop && pop.router_id ? String(pop.router_id) : '', pop && pop.router_name ? pop.router_name : (pop && pop.router_id ? 'Router #' + pop.router_id : ''));

    const hasCustomers = Boolean(pop && Number(pop.customer_count || 0) > 0);
    owner.disabled = hasCustomers;
    form.elements.pop_type.disabled = hasCustomers;
    form.querySelector('#fprPopOwnerHelp').textContent = hasCustomers
      ? 'Ownership is locked because this POP already has customer records.'
      : 'Assign this POP to an active reseller account.';
    form.querySelector('#fprPopFormError').innerHTML = '';

    form.dataset.hotspotInitial = JSON.stringify({
      enabled: Boolean(pop && pop.hotspot_enabled),
      server: pop ? pop.hotspot_server || '' : '',
      interface: pop ? pop.hotspot_interface || '' : '',
      vlanId: pop && pop.hotspot_vlan_id ? Number(pop.hotspot_vlan_id) : null,
      pool: pop ? pop.hotspot_ip_pool || null : null
    });

    const syncOwnershipVisibility = function () {
      const showReseller = form.elements.pop_type.value === 'reseller';
      form.querySelector('#fprPopResellerWrap').classList.toggle('d-none', !showReseller);
      form.querySelector('#fprPopCommissionWrap').classList.toggle('d-none', !showReseller);
    };
    const syncServiceFields = function () {
      form.elements.pppoe_ip_pool.disabled = !form.elements.pppoe_enabled.checked;
      form.elements.pppoe_server.disabled = !form.elements.pppoe_enabled.checked;
      form.elements.pppoe_interface.disabled = !form.elements.pppoe_enabled.checked;
      ['hotspot_server', 'hotspot_interface', 'hotspot_vlan_id', 'hotspot_ip_pool'].forEach(function (name) {
        form.elements[name].disabled = !form.elements.hotspot_enabled.checked;
      });
    };
    form.elements.pop_type.onchange = syncOwnershipVisibility;
    form.elements.pppoe_enabled.onchange = syncServiceFields;
    form.elements.hotspot_enabled.onchange = syncServiceFields;
    syncOwnershipVisibility();
    syncServiceFields();

    // Collapse Advanced section by default and lazily load router/hardware options ONLY when expanded.
    const advEl = form.querySelector('#fprPopAdvancedCollapse');
    if (advEl) {
      advEl.classList.remove('show');
      const toggleBtn = form.querySelector('#fprPopAdvancedToggle');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
      advEl.onshowLazy = function () {
        if (form.dataset.advLoaded === '1') return;
        form.dataset.advLoaded = '1';
        loadAdvancedHardwareAndPools(form, pop).catch(function () {});
      };
      if (!advEl.dataset.lazyBound) {
        advEl.dataset.lazyBound = '1';
        advEl.addEventListener('show.bs.collapse', function () {
          if (typeof advEl.onshowLazy === 'function') advEl.onshowLazy();
        });
      }
    }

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
    const currentServer = String(select.value || (pop && pop.pppoe_server) || '').trim();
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
      select.disabled = !form.elements.pppoe_enabled.checked;
    }
    select.onchange = function () {
      const chosen = select.options[select.selectedIndex];
      if (chosen && chosen.dataset && chosen.dataset.interface && iface && !iface.value) iface.value = chosen.dataset.interface;
    };
  }

  async function loadPopIpPools(form, pop) {
    const selectors = [
      { element: form && form.querySelector('#fprPppoeIpPool'), value: String((form && form.elements.pppoe_ip_pool && form.elements.pppoe_ip_pool.value) || (pop && pop.pppoe_ip_pool) || '').trim(), emptyLabel: 'None / Unassigned', disabledCheck: function () { return !form.elements.pppoe_enabled.checked; } },
      { element: form && form.querySelector('#fprHotspotIpPool'), value: String((form && form.elements.hotspot_ip_pool && form.elements.hotspot_ip_pool.value) || (pop && pop.hotspot_ip_pool) || '').trim(), emptyLabel: 'None / Inherit from Profile', disabledCheck: function () { return !form.elements.hotspot_enabled.checked; } }
    ];
    if (selectors.some(function (item) { return !item.element; })) return;
    selectors.forEach(function (item) { item.element.disabled = true; item.element.innerHTML = '<option value="">' + item.emptyLabel + '</option>'; });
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
      selectors.forEach(function (item) { item.element.disabled = item.disabledCheck(); });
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

  async function toggleRecord(kind, id, nextStatus, button) {
    const label = kind === 'pop' ? 'POP' : 'reseller account';
    if (!window.confirm('Set this ' + label + ' to ' + nextStatus + '? Existing customer, POP and transaction records will be preserved.')) return;
    const run = async function () {
      await apiRequest('/' + (kind === 'pop' ? 'pops' : 'resellers') + '/' + encodeURIComponent(id) + '/status', {
        method: 'PATCH', body: { status: nextStatus }
      });
      if (kind === 'pop') await window.loadPopManagement();
      else await window.loadResellerAccess();
    };
    try {
      if (button && window.FazDirtySave && window.FazDirtySave.runAction) {
        await window.FazDirtySave.runAction(button, run, { busyLabel: 'Updating…' });
      } else {
        await run();
      }
    } catch (error) {
      showToast(error.message || 'Unable to update status. Please try again.', 'danger');
    }
  }

  async function loadPopManagement() {
    const section = rootView('view-pop-management', 'POP & Zone Management');
    section.innerHTML = sharedStyles() + '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2" role="status"></span>Loading POPs and coverage zones…</div>';
    try {
      const results = await Promise.all([
        apiRequest('/pops'),
        apiRequest('/resellers'),
        apiRequest('/zones').catch(function () { return { zones: [] }; })
      ]);
      state.pops = Array.isArray(results[0].pops) ? results[0].pops : [];
      state.resellers = Array.isArray(results[1].resellers) ? results[1].resellers : [];
      state.zones = Array.isArray(results[2].zones) ? results[2].zones : [];
      renderPopManagement(section, '');
    } catch (error) {
      renderPopManagement(section, error.message || 'Unable to load POP data.');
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
    }
    return true;
  }

  window.loadPopManagement = loadPopManagement;
  window.loadResellerAccess = loadResellerAccess;
})();

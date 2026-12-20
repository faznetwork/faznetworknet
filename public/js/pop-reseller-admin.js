(function () {
  'use strict';

  const API = '/api';
  const state = {
    pops: [],
    zones: [],
    resellers: [],
    topupRequests: [],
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

  function isDirectPop(pop) {
    if (!pop || pop.reseller_id != null) return false;
    if (pop.is_direct === true || pop.is_default === true) return true;
    const name = String(pop.name || '').trim().toLowerCase();
    return /\bmain\s*\(direct\)$/i.test(name);
  }

  function popTypePill(pop) {
    const isReseller = Boolean(pop && pop.reseller_id);
    if (isReseller) {
      return '<span class="fpr-pill fpr-pill--reseller"><i class="bi bi-people-fill me-1"></i>Reseller POP</span>';
    }
    return '<span class="badge text-bg-light border text-secondary">Unassigned</span>';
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
      '.faz-pop-reseller-view{min-width:0;width:100%;max-width:100%;overflow-x:clip;padding:20px;box-sizing:border-box;color:#0f172a;font-family:var(--reseller-font,Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif);font-size:var(--reseller-body-size,14px);font-weight:400;line-height:1.55}' +
      '.faz-pop-reseller-view .fpr-select-label{pointer-events:none}' +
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
      if (popId === 'direct') { if (z.pop_id && z.pop_name !== 'Direct') return false; }
      else if (popId && String(z.pop_id || '') !== popId) return false;
      if (!q) return true;
      const hay = [z.name, z.code, z.pop_name, z.notes].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function renderPopsTabHtml() {
    const list = filteredPops();
    const rows = list.map(function (pop, index) {
      const isReseller = Boolean(pop.reseller_id);
      const ownerSub = isReseller
        ? '<div class="small fpr-muted mt-1">' + escapeHtml(pop.reseller_name || 'Unassigned reseller') + (Number(pop.commission_rate || 0) > 0 ? ' · ' + escapeHtml(formatMoney(pop.commission_rate, pop.commission_type)) : '') + '</div>'
        : '<div class="small fpr-muted mt-1">No reseller assigned</div>';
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
          (!isReseller ? '<button class="btn btn-sm btn-outline-success" type="button" data-action="invite-reseller-for-pop" data-id="' + escapeHtml(pop.id) + '" title="Invite Reseller for this POP"><i class="bi bi-person-plus me-1"></i>Invite Reseller</button>' : '') +
          '<button class="btn btn-sm btn-outline-success" type="button" data-action="view-pop" data-id="' + escapeHtml(pop.id) + '" title="View POP customers & zones" aria-label="View POP"><i class="bi bi-eye"></i></button>' +
          '<button class="btn btn-sm btn-outline-primary" type="button" data-action="edit-pop" data-id="' + escapeHtml(pop.id) + '" title="Edit POP" aria-label="Edit POP"><i class="bi bi-pencil"></i></button>' +
          statusButton(pop.status, pop.id, 'pop') +
          '<button class="btn btn-sm btn-outline-danger" type="button" data-action="delete-pop" data-id="' + escapeHtml(pop.id) + '" data-name="' + escapeHtml(pop.name) + '" title="Delete POP"><i class="bi bi-trash3"></i></button>' +
        '</div></td></tr>';
    }).join('');

    return '<section class="fpr-card">' +
      '<div class="fpr-card-head">' +
        '<div class="fpr-filter-group">' +
          '<input type="search" id="fprPopSearchInput" class="form-control form-control-sm" style="min-height:34px;width:230px" placeholder="Search POPs, resellers, OLTs…" value="' + escapeHtml(state.popSearch) + '">' +
        '</div>' +
        '<button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-pops"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
      '</div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr>' +
        '<th>#</th><th>POP Name &amp; Hardware</th><th>Ownership</th><th>Services</th><th>Zones</th><th>Customers</th><th>Status</th><th class="text-end">Actions</th>' +
      '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="8" class="text-center text-muted py-5">No POP sub-stations match your filter. Click <strong>Create POP</strong> to add one.</td></tr>') +
      '</tbody></table></div></section>';
  }

  function canManageSubZoneCustomers() {
    return ['super_admin', 'tenant_admin', 'admin'].includes(String(document.body?.dataset.userRole || '').trim().toLowerCase().replace(/[\s-]+/g, '_'));
  }

  function renderZonesTabHtml() {
    const list = filteredZones();
    const popOptions = state.pops.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '"' + (String(state.zoneFilterPop) === String(p.id) ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>';
    }).join('');

    const rows = list.map(function (z, index) {
      const active = z.is_active !== false;
      const count = Number(z.customer_count || 0);
      const subZones = Array.isArray(z.sub_zones) ? z.sub_zones : [];
      const subZoneChipsHtml = subZones.length
        ? subZones.map(function (sz) {
            const scope = '?zone_id=' + encodeURIComponent(z.id) + '&amp;sub_zone_id=' + encodeURIComponent(sz.id);
            const canAssign = active && sz.is_active !== false && canManageSubZoneCustomers();
            return '<div class="fpr-subzone-item"><div class="d-flex align-items-center gap-2">' +
              '<strong class="small">' + escapeHtml(sz.name) + '</strong>' +
              ' <span class="small text-muted">' + Number(sz.customer_count || 0) + ' customers</span>' +
              '<button type="button" class="btn-close ms-auto" style="font-size:.5rem" aria-label="Delete sub-zone ' + escapeHtml(sz.name) + '" data-action="delete-sub-zone" data-zone-id="' + escapeHtml(z.id) + '" data-id="' + escapeHtml(sz.id) + '" data-name="' + escapeHtml(sz.name) + '" data-count="' + Number(sz.customer_count || 0) + '"></button></div>' +
              '<div class="fpr-subzone-actions">' +
              (canAssign ? '<button type="button" class="btn btn-sm btn-outline-success" data-action="assign-sub-zone-customers" data-zone-id="' + escapeHtml(z.id) + '" data-id="' + escapeHtml(sz.id) + '"><i class="bi bi-person-check me-1"></i>Assign Customers</button>' +
              '<a class="btn btn-sm btn-outline-secondary" href="/admin/customers/add' + scope + '"><i class="bi bi-person-plus me-1"></i>Add New Customer</a>' : '') +
              '<a class="btn btn-sm btn-outline-secondary" href="/admin/customers/all' + scope + '"><i class="bi bi-people me-1"></i>View Customers</a></div></div>';
          }).join('')
        : (z.sub_zone ? '<span class="small fpr-muted">' + escapeHtml(z.sub_zone) + '</span>' : '');
      return '<tr>' +
        '<td class="text-secondary">' + (index + 1) + '</td>' +
        '<td><strong>' + escapeHtml(z.name) + '</strong>' +
          '<div class="d-flex flex-column align-items-start gap-2 mt-2">' + subZoneChipsHtml +
            ' <button type="button" class="btn btn-sm btn-link text-success p-0 text-decoration-none fw-semibold" style="font-size:.78rem" data-action="toggle-add-sub-zone" data-id="' + escapeHtml(z.id) + '" data-name="' + escapeHtml(z.name) + '"><i class="bi bi-plus-circle me-1"></i>Add Sub-Zone</button>' +
          '</div>' +
          '<div class="input-group input-group-sm mt-1 d-none" data-subzone-box="' + escapeHtml(z.id) + '" style="max-width:290px">' +
            '<input type="text" class="form-control" maxlength="150" placeholder="Sub-zone name…" data-subzone-input="' + escapeHtml(z.id) + '">' +
            '<button type="button" class="btn btn-success" data-action="save-sub-zone" data-id="' + escapeHtml(z.id) + '" data-name="' + escapeHtml(z.name) + '">Add</button>' +
            '<button type="button" class="btn btn-outline-secondary" data-action="cancel-sub-zone" data-id="' + escapeHtml(z.id) + '">Cancel</button>' +
          '</div>' +
          (z.fiber_box ? '<div class="small fpr-muted">TJ / Splitter: ' + escapeHtml(z.fiber_box) + '</div>' : '') + (z.notes ? '<div class="small fpr-muted">' + escapeHtml(z.notes) + '</div>' : '') + '</td>' +
        '<td>' + (z.code ? '<span class="badge text-bg-light border text-dark font-monospace">' + escapeHtml(z.code) + '</span>' : '<span class="fpr-muted">—</span>') + '</td>' +
        '<td>' + (z.pop_name ? '<span class="fpr-pill ' + (z.pop_type === 'reseller' ? 'fpr-pill--reseller' : 'fpr-pill--own') + '">' + escapeHtml(z.pop_name) + '</span>' : '<span class="small fpr-muted">Direct</span>') + '</td>' +
        '<td><a class="badge rounded-pill text-bg-light border text-dark text-decoration-none" href="/admin/customers/all?zone_id=' + escapeHtml(z.id) + '" title="View customers in this zone">' + count.toLocaleString('en-BD') + ' total</a>' +
          '<div class="small mt-1"><span class="text-success me-2">' + Number(z.online_count || 0) + ' online</span><span class="text-danger">' + Number(z.expired_count || 0) + ' expired</span></div>' +
          '<div class="small fpr-muted">Due ৳' + Number(z.total_due || 0).toLocaleString('en-BD') + '</div></td>' +
        '<td>' + statusPill(active ? 'active' : 'archived') + '</td>' +
        '<td><div class="fpr-actions">' +
          '<button class="btn btn-sm btn-outline-primary" type="button" data-action="edit-zone" data-id="' + escapeHtml(z.id) + '"><i class="bi bi-pencil me-1"></i>Edit</button>' +
          '<button class="btn btn-sm ' + (active ? 'btn-outline-warning' : 'btn-outline-success') + '" type="button" data-action="toggle-zone" data-id="' + escapeHtml(z.id) + '" data-active="' + (active ? 'false' : 'true') + '">' + (active ? 'Archive' : 'Restore') + '</button>' +
          '<a class="btn btn-sm btn-outline-success" href="/admin/settings/sms-alerts?zone_id=' + escapeHtml(z.id) + '" title="Broadcast to this zone" aria-label="Broadcast to zone"><i class="bi bi-megaphone"></i></a>' +
          '<button class="btn btn-sm btn-outline-danger" type="button" data-action="delete-zone" data-id="' + escapeHtml(z.id) + '" data-name="' + escapeHtml(z.name) + '" data-count="' + Number(z.total_customer_count ?? count) + '" title="Delete Zone"><i class="bi bi-trash3"></i></button>' +
        '</div></td></tr>';
    }).join('');

    return '<section class="fpr-card">' +
      '<div class="fpr-card-head">' +
        '<div class="fpr-filter-group">' +
          '<input type="search" id="fprZoneSearchInput" class="form-control form-control-sm" style="min-height:34px;width:220px" placeholder="Search zone name or code…" value="' + escapeHtml(state.zoneSearch) + '">' +
          '<select id="fprZonePopFilter" class="form-select form-select-sm" style="min-height:34px;width:200px"><option value="">All POPs</option><option value="direct">Direct Only</option>' + popOptions + '</select>' +
        '</div>' +
        '<div class="d-flex gap-2">' +
          '<button class="btn btn-sm btn-success" type="button" data-action="new-zone"><i class="bi bi-plus-lg me-1"></i>Add Zone</button>' +
          '<button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-pops"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
        '</div>' +
      '</div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr>' +
        '<th>#</th><th>Zone / Area Name</th><th>Code</th><th>Parent POP</th><th>Customers / Due</th><th>Status</th><th class="text-end">Actions</th>' +
      '</tr></thead><tbody>' +
        (rows || '<tr><td colspan="7" class="text-center text-muted py-5">No zones configured yet. Click <strong>Add Zone</strong> to organize your coverage areas.</td></tr>') +
      '</tbody></table></div></section>';
  }

  function renderPopManagement(section, error) {
    ['#fprPopModal', '#fprZoneModal', '#fprPopDetailDrawer', '#fprResellerModal', '#fprInviteLinkModal'].forEach(function (sel) {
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

    const activePopCount = state.pops.filter(function (p) { return String(p.status || 'active').toLowerCase() === 'active'; }).length;
    const resellerCount = state.pops.filter(function (p) { return String(p.pop_type || '').toLowerCase() === 'reseller' || Boolean(p.reseller_id); }).length;
    const activeZoneCount = state.zones.filter(function (z) { return z.is_active !== false; }).length;

    const primaryAction = '<button class="btn btn-success" type="button" data-action="new-pop"><i class="bi bi-plus-lg me-2"></i>Create POP</button>';

    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success fw-semibold text-uppercase">Network &amp; Coverage</div><h1 class="h4 fw-bold mb-1">POP Management</h1><p class="text-muted small mb-0">Reseller POP sub-stations and hardware bindings. Direct company areas live under Zones &amp; Areas.</p></div>' +
      '<div class="d-flex gap-2">' + primaryAction + '</div></div>' +
      (error ? errorBanner(error) : '') +
      '<div class="fpr-kpis">' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total POPs</div><div class="fpr-kpi-value">' + state.pops.length.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--emerald"><i class="bi bi-diagram-3"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Active POPs</div><div class="fpr-kpi-value">' + activePopCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--teal"><i class="bi bi-check-circle"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Reseller POPs</div><div class="fpr-kpi-value">' + resellerCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--indigo"><i class="bi bi-people"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total Zones</div><div class="fpr-kpi-value">' + activeZoneCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--amber"><i class="bi bi-geo-alt"></i></div></article>' +
      '</div>' +
      '<div id="fprTabContent">' + renderPopsTabHtml() + '</div>' +
      popModalHtml() +
      zoneModalHtml() +
      resellerModalHtml() +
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
        if (host && (state.activeTab === 'zones' || state.activeView === 'view-zones-areas')) {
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
        if (host && (state.activeTab === 'zones' || state.activeView === 'view-zones-areas')) {
          host.innerHTML = renderZonesTabHtml();
          bindPopControls(section);
        }
      });
    }
  }

  function popModalHtml() {
    const resellerOptions = state.resellers
      .filter(function (r) { return r.status === 'active' || String(r.invite_status || '').toLowerCase() === 'pending'; })
      .map(function (r) {
        const suffix = r.status !== 'active' ? ' (Pending Invite)' : '';
        return '<option value="' + escapeHtml(r.id) + '">' + escapeHtml(r.name) + ' — ' + escapeHtml(r.email || r.username || '') + suffix + '</option>';
      })
      .join('');

    return '<div class="modal fade" id="fprPopModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">' +
      '<form id="fprPopForm" novalidate>' +
      '<div class="modal-header"><h5 class="modal-title fw-bold" id="fprPopModalTitle">Create POP</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprPopFormError"></div><input type="hidden" name="id">' +
        '<div class="row g-3">' +
          '<div class="col-12 col-md-6" id="fprPopNameWrap"><label class="form-label fpr-select-label">POP Name <span class="text-danger">*</span></label><input class="form-control" id="fprPopName" name="name" maxlength="100" placeholder="e.g. Uttara Sector 10 POP" required></div>' +
          '<div class="col-12 col-md-6 d-none" id="fprPopResellerWrap"><label class="form-label fpr-select-label">Assigned Reseller</label><input type="hidden" name="reseller_id" id="fprPopReseller"><div class="form-control bg-light text-secondary" id="fprPopResellerReadonly">Unassigned</div><div class="form-text" id="fprPopOwnerHelp">Assigned reseller is read-only here.</div></div>' +
          '<div class="col-12">' +
            '<button type="button" class="fpr-adv-toggle" id="fprPopAdvancedToggle" data-bs-toggle="collapse" data-bs-target="#fprPopAdvancedCollapse" aria-expanded="true" aria-controls="fprPopAdvancedCollapse">' +
              '<span><i class="bi bi-sliders2 me-2 text-success"></i>Network &amp; Hardware</span>' +
              '<i class="bi bi-chevron-down" id="fprPopAdvancedChevron"></i>' +
            '</button>' +
            '<div class="collapse show mt-2" id="fprPopAdvancedCollapse"><div class="border rounded-3 p-3 bg-white">' +
              '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">' +
                '<div id="fprPopAdvancedStatus" class="small text-muted">Options load from DB cache — works even when router is offline.</div>' +
                '<button type="button" class="btn btn-sm btn-outline-success" id="fprPopRouterSyncBtn" title="Refresh PPPoE &amp; Hotspot servers live from the selected MikroTik router"><i class="bi bi-arrow-repeat me-1"></i>Sync from Router</button>' +
              '</div>' +
              '<input type="hidden" name="pppoe_interface" id="fprPppoeInterface">' +
              '<input type="hidden" name="hotspot_interface" id="fprHotspotInterface">' +
              '<input type="hidden" name="hotspot_vlan_id" id="fprHotspotVlan">' +
              '<div class="row g-3">' +
                '<div class="col-12 col-md-6"><label class="form-label fpr-select-label">MikroTik Device <span class="text-danger">*</span></label><select class="form-select" name="router_id" id="fprPopRouter" aria-label="MikroTik Device" required><option value="">Select MikroTik Device</option></select></div>' +
                '<div class="col-12 col-md-6"><label class="form-label fpr-select-label">OLT Device <span class="text-danger">*</span></label><select class="form-select" name="olt_id" id="fprPopOlt" aria-label="OLT Device" required><option value="">Select OLT Device</option></select></div>' +
              '</div>' +
            '</div></div>' +
          '</div>' +
          '<div class="col-12 col-md-6">' +
            '<div class="border rounded-3 p-3 bg-light-subtle h-100" id="fprPppoeServiceCard">' +
              '<div class="d-flex align-items-center justify-content-between">' +
                '<div class="fw-semibold"><i class="bi bi-ethernet text-success me-2"></i>PPPoE Broadband</div>' +
                '<div class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" name="pppoe_enabled" id="fprPppoeEnabled" checked aria-label="Enable PPPoE Broadband"></div>' +
              '</div>' +
              '<div id="fprPppoeServiceBody" class="mt-3">' +
                '<label class="form-label fpr-select-label" for="fprPppoeServer">PPPoE Server <span class="text-danger">*</span></label>' +
                '<select class="form-select" name="pppoe_server" id="fprPppoeServer" required><option value="">Select PPPoE Server</option></select>' +
                '<div class="form-text d-none" id="fprPppoeIfaceHint"></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="col-12 col-md-6">' +
            '<div class="border rounded-3 p-3 bg-light-subtle h-100" id="fprHotspotServiceCard">' +
              '<div class="d-flex align-items-center justify-content-between">' +
                '<div class="fw-semibold"><i class="bi bi-wifi text-success me-2"></i>Hotspot Wireless / Vouchers</div>' +
                '<div class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" name="hotspot_enabled" id="fprHotspotEnabled" aria-label="Enable Hotspot Wireless / Vouchers"></div>' +
              '</div>' +
              '<div id="fprHotspotServiceBody" class="mt-3 d-none">' +
                '<label class="form-label fpr-select-label" for="fprHotspotServer">Hotspot Server <span class="text-danger">*</span></label>' +
                '<select class="form-select" name="hotspot_server" id="fprHotspotServer"><option value="">Select Hotspot Server</option></select>' +
                '<div class="form-text d-none" id="fprHotspotIfaceHint"></div>' +
              '</div>' +
            '</div>' +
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
    return '<div class="modal fade" id="fprZoneModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable"><div class="modal-content">' +
      '<form id="fprZoneForm" novalidate>' +
      '<div class="modal-header"><h5 class="modal-title fw-bold" id="fprZoneModalTitle">Add Zone / Area</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprZoneFormError"></div><input type="hidden" name="id">' +
        '<div class="row g-3">' +
          '<div class="col-md-6"><label class="form-label fpr-select-label">Zone / Area Name <span class="text-danger">*</span></label><input class="form-control" id="fprZoneName" name="name" maxlength="100" placeholder="e.g. Sector 10, Road 5" required></div>' +
          '<div class="col-md-6"><label class="form-label fpr-select-label">Parent POP</label><select class="form-select" id="fprZonePop" name="pop_id" aria-label="Parent POP"><option value="">Direct (No POP)</option>' + popOptions + '</select></div>' +
          '<div class="col-md-4"><label class="form-label" for="fprZoneSubZone">Sub-Zones <span class="text-muted fw-normal">(Comma-separated)</span></label><input class="form-control" id="fprZoneSubZone" name="sub_zone" maxlength="500" placeholder="e.g. Uttarpara, Collegepara, Bazarpara"></div>' +
          '<div class="col-md-4"><label class="form-label" for="fprZoneFiberBox">Fiber TJ / Splitter Box <span class="text-muted fw-normal">(Optional)</span></label><input class="form-control" id="fprZoneFiberBox" name="fiber_box" maxlength="150" placeholder="e.g. TJ-01 / 1:8 Splitter"></div>' +
          '<div class="col-md-4"><label class="form-label fpr-select-label">Short Code <span class="text-muted fw-normal">(Optional)</span></label><input class="form-control" id="fprZoneCode" name="code" maxlength="32" placeholder="e.g. SEC-10"></div>' +
          '<div class="col-12"><label class="form-label fpr-select-label">Notes <span class="text-muted fw-normal">(Optional)</span></label><textarea class="form-control" id="fprZoneNotes" name="notes" rows="2" maxlength="500" placeholder="Coverage landmarks, TJ box info…"></textarea></div>' +
          '<div class="col-12" id="fprZoneCustomersSection">' +
            '<div class="border rounded-3 p-3 bg-light-subtle">' +
              '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">' +
                '<div class="fw-semibold">Select Customers <span class="text-muted fw-normal">(Optional)</span></div>' +
                '<span id="fprZoneCustomerCountBadge" class="badge rounded-pill text-bg-success">0 selected</span>' +
              '</div>' +
              '<div class="d-flex flex-wrap align-items-center gap-2 mb-2">' +
                '<input type="search" id="fprZoneCustomerSearch" class="form-control form-control-sm flex-grow-1" style="min-width:180px" placeholder="Search by name, username, or phone…" autocomplete="off">' +
                '<div class="btn-group btn-group-sm" role="group" aria-label="Filter assignable customers">' +
                  '<button type="button" class="btn btn-outline-secondary active" data-zone-cust-filter="all">All</button>' +
                  '<button type="button" class="btn btn-outline-secondary" data-zone-cust-filter="unassigned">Unassigned Only</button>' +
                  '<button type="button" class="btn btn-outline-secondary" data-zone-cust-filter="selected">Selected (<span id="fprZoneCustomerSelectedTabCount">0</span>)</button>' +
                '</div>' +
              '</div>' +
              '<div class="d-flex align-items-center justify-content-between gap-2 mb-2 small">' +
                '<span class="text-muted" id="fprZoneCustomerVisibleHint">Loading customers…</span>' +
                '<div class="d-flex gap-2">' +
                  '<button type="button" id="fprZoneCustomerSelectAllBtn" class="btn btn-link btn-sm p-0 text-decoration-none fw-semibold text-success">Select all visible</button>' +
                  '<span class="text-muted">·</span>' +
                  '<button type="button" id="fprZoneCustomerClearBtn" class="btn btn-link btn-sm p-0 text-decoration-none fw-semibold text-secondary">Clear</button>' +
                '</div>' +
              '</div>' +
              '<div id="fprZoneCustomerList" class="border rounded-2 bg-white p-2" style="max-height:220px;overflow-y:auto"></div>' +
            '</div>' +
          '</div>' +
          '<div class="col-12"><div class="form-check form-switch"><input class="form-check-input" type="checkbox" id="fprZoneActive" name="is_active" checked><label class="form-check-label" for="fprZoneActive">Active zone (visible in dropdowns)</label></div></div>' +
        '</div>' +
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

  function showInviteLinkModal(inviteUrl, resellerName, whatsappSent, whatsappReason, inviteChannel, emailQueued) {
    let modal = document.getElementById('fprInviteLinkModal');
    if (!modal) {
      const wrap = document.createElement('div');
      wrap.innerHTML = '<div class="modal fade" id="fprInviteLinkModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
        '<div class="modal-header"><h5 class="modal-title fw-bold"><i class="bi bi-link-45deg text-success me-1"></i>Reseller Invitation Ready</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
        '<div class="modal-body">' +
          '<p class="small text-muted mb-2" id="fprInviteLinkSub"></p>' +
          '<div class="input-group"><input type="text" class="form-control font-monospace small" id="fprInviteLinkInput" readonly><button type="button" class="btn btn-success" id="fprInviteLinkCopyBtn"><i class="bi bi-clipboard me-1"></i>Copy Link</button></div>' +
          '<div class="small text-muted mt-2">Share this one-time link with the reseller so they can set their password and activate immediately.</div>' +
        '</div>' +
        '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Done</button></div>' +
      '</div></div></div>';
      document.body.appendChild(wrap.firstChild);
      modal = document.getElementById('fprInviteLinkModal');
    }
    const input = modal.querySelector('#fprInviteLinkInput');
    const sub = modal.querySelector('#fprInviteLinkSub');
    const copyBtn = modal.querySelector('#fprInviteLinkCopyBtn');
    if (input) input.value = String(inviteUrl || '');
    if (sub) {
      sub.textContent = 'Invitation link for ' + (resellerName || 'reseller') + (whatsappSent ? ' (sent via WhatsApp' + (emailQueued ? ' & email queued' : '') + ').' : (inviteChannel === 'email' ? ' (email only — WhatsApp not requested).' : ' (WhatsApp not sent' + (whatsappReason ? ': ' + whatsappReason : '') + ' — copy & share directly).'));
    }
    if (copyBtn) {
      copyBtn.onclick = function () {
        const val = input ? input.value : '';
        if (!val) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(val).then(function () { showToast('Invite link copied to clipboard.', 'success'); }).catch(function () { input.select(); });
        } else {
          input.select();
        }
      };
    }
    modalInstance('fprInviteLinkModal').show();
  }

  function renderPendingTopupRequestsHtml() {
    const pending = (state.topupRequests || []).filter(function (req) { return String(req.status || '').toLowerCase() === 'pending'; });
    if (!pending.length) return '';
    const rows = pending.map(function (r) {
      const typePill = r.request_type === 'receivable_settlement'
        ? '<span class="fpr-pill fpr-pill--reseller">Postpaid Settlement</span>'
        : '<span class="fpr-pill fpr-pill--own">Wallet Top-Up</span>';
      return '<tr>' +
        '<td><strong>' + escapeHtml(r.reseller_name || ('Reseller #' + r.reseller_id)) + '</strong><div class="small fpr-muted">' + escapeHtml(r.reseller_phone || r.reseller_email || '') + '</div></td>' +
        '<td>' + typePill + '</td>' +
        '<td class="fw-bold text-success">' + formatMoney(r.amount, 'fixed') + '</td>' +
        '<td><div>' + escapeHtml(r.payment_method || '—') + '</div><div class="small font-monospace fpr-muted">' + escapeHtml(r.reference_code || 'No TxID') + '</div></td>' +
        '<td class="small fpr-muted">' + escapeHtml(r.notes || '—') + '</td>' +
        '<td><div class="fpr-actions">' +
          '<button type="button" class="btn btn-sm btn-success" data-action="approve-topup-req" data-id="' + escapeHtml(r.id) + '"><i class="bi bi-check2 me-1"></i>Approve &amp; Credit</button>' +
          '<button type="button" class="btn btn-sm btn-outline-danger" data-action="reject-topup-req" data-id="' + escapeHtml(r.id) + '"><i class="bi bi-x-lg me-1"></i>Reject</button>' +
        '</div></td></tr>';
    }).join('');
    return '<section class="fpr-card mb-4 border-warning-subtle"><div class="fpr-card-head bg-warning-subtle">' +
      '<div class="fw-semibold text-warning-emphasis"><i class="bi bi-bell-fill me-2"></i>Pending Reseller Top-Up Requests (' + pending.length + ')</div>' +
      '<span class="small text-warning-emphasis">Approve to immediately credit wallet / settle receivable &amp; post GL</span>' +
    '</div><div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr><th>Reseller</th><th>Type</th><th>Amount</th><th>Method &amp; Ref</th><th>Notes</th><th class="text-end">Action</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
  }

  function renderResellerAccess(section, error) {
    ['#fprResellerModal', '#fprDirectResellerModal', '#fprWalletTopupModal', '#fprSettlementModal', '#fprResetPwdModal', '#fprResellerDetailDrawer'].forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (el) {
        const m = window.bootstrap && window.bootstrap.Modal && window.bootstrap.Modal.getInstance(el);
        if (m) m.dispose();
        const o = window.bootstrap && window.bootstrap.Offcanvas && window.bootstrap.Offcanvas.getInstance(el);
        if (o) o.dispose();
        el.remove();
      });
    });

    const activeCount = state.resellers.filter(function (r) { return String(r.status || '').toLowerCase() === 'active'; }).length;
    const pendingInvites = state.resellers.filter(function (r) { return String(r.invite_status || '').toLowerCase() === 'pending'; }).length;
    const pendingTopups = (state.topupRequests || []).filter(function (r) { return String(r.status || '').toLowerCase() === 'pending'; }).length;

    const rows = state.resellers.map(function (reseller) {
      const pops = Array.isArray(reseller.assigned_pops) ? reseller.assigned_pops : [];
      const badges = pops.length ? pops.map(function (pop) { return '<span class="fpr-badge">' + escapeHtml(pop.name) + '</span>'; }).join('') : '<span class="small fpr-muted">No POP assigned</span>';
      const status = String(reseller.invite_status || 'inactive').toLowerCase();
      const isPostpaid = String(reseller.billing_mode || 'prepaid').toLowerCase() === 'postpaid';
      const billingCell = isPostpaid
        ? '<div><span class="fpr-pill fpr-pill--reseller">Postpaid</span></div><div class="small mt-1">Due: <strong>' + formatMoney(reseller.receivable_balance, 'fixed') + '</strong></div><div class="small fpr-muted">Limit: ' + formatMoney(reseller.credit_limit, 'fixed') + '</div>'
        : '<div><span class="fpr-pill fpr-pill--own">Prepaid</span></div><div class="small mt-1">Wallet: <strong class="text-success">' + formatMoney(reseller.wallet_balance, 'fixed') + '</strong></div>';
      const financeBtn = isPostpaid
        ? '<button type="button" class="btn btn-sm btn-outline-primary" data-action="receivable-settlement" data-id="' + escapeHtml(reseller.id) + '"><i class="bi bi-cash-coin me-1"></i>Settle</button>'
        : '<button type="button" class="btn btn-sm btn-outline-success" data-action="wallet-topup" data-id="' + escapeHtml(reseller.id) + '"><i class="bi bi-wallet2 me-1"></i>Top-up</button>';
      const resend = reseller.status !== 'active' ? '<button type="button" class="btn btn-sm btn-outline-primary" data-action="resend-invite" data-id="' + escapeHtml(reseller.id) + '" data-name="' + escapeHtml(reseller.name) + '"><i class="bi bi-link-45deg me-1"></i>Resend / Link</button>' : '';
      const cancel = (status === 'pending' || status === 'expired') ? '<button type="button" class="btn btn-sm btn-outline-danger" data-action="cancel-invite" data-id="' + escapeHtml(reseller.id) + '">Cancel Invite</button>' : '';
      const deleteBtn = '<button type="button" class="btn btn-sm btn-outline-danger" data-action="delete-reseller" data-id="' + escapeHtml(reseller.id) + '" data-name="' + escapeHtml(reseller.name) + '" title="Delete reseller"><i class="bi bi-trash3"></i></button>';
      const topupBadge = Number(reseller.pending_topup_count || 0) > 0 ? ' <span class="badge rounded-pill text-bg-warning">' + Number(reseller.pending_topup_count) + ' req</span>' : '';
      return '<tr>' +
        '<td><button type="button" class="fpr-pop-link" data-action="manage-reseller" data-id="' + escapeHtml(reseller.id) + '">' + escapeHtml(reseller.name) + '</button>' + topupBadge +
          '<div class="small fpr-muted">' + escapeHtml(reseller.email || reseller.username || '—') + (reseller.phone ? ' · ' + escapeHtml(reseller.phone) : '') + '</div></td>' +
        '<td>' + billingCell + '</td>' +
        '<td><div class="fpr-badges">' + badges + '</div></td>' +
        '<td><span class="badge rounded-pill text-bg-light border text-dark">' + Number(reseller.customer_count || 0).toLocaleString('en-BD') + '</span></td>' +
        '<td>' + statusPill(status) + '</td>' +
        '<td><div class="fpr-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-action="manage-reseller" data-id="' + escapeHtml(reseller.id) + '"><i class="bi bi-sliders me-1"></i>Manage</button>' +
          financeBtn + resend + cancel +
          statusButton(reseller.status, reseller.id, 'reseller', status === 'pending' || status === 'expired') +
          deleteBtn +
        '</div></td></tr>';
    }).join('');

    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><div class="small text-success fw-semibold text-uppercase">Partner Management</div><h1 class="h4 fw-bold mb-1">Reseller Accounts &amp; Access</h1><p class="text-muted small mb-0">Create or invite resellers, manage prepaid/postpaid billing, approve top-up requests, and configure per-reseller wholesale rates.</p></div>' +
      '<div class="d-flex flex-wrap gap-2">' +
        '<button class="btn btn-success" type="button" data-action="direct-create-reseller"><i class="bi bi-person-check-fill me-2"></i>Add Reseller (Direct)</button>' +
        '<button class="btn btn-outline-success" type="button" data-action="new-reseller"><i class="bi bi-envelope-paper me-2"></i>Invite via Link</button>' +
      '</div></div>' +
      (error ? errorBanner(error) : '') +
      '<div class="fpr-kpis">' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total Resellers</div><div class="fpr-kpi-value">' + state.resellers.length.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--indigo"><i class="bi bi-people"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Active Partners</div><div class="fpr-kpi-value">' + activeCount.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--emerald"><i class="bi bi-person-check"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Pending Invites</div><div class="fpr-kpi-value">' + pendingInvites.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--teal"><i class="bi bi-hourglass-split"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Top-Up Requests</div><div class="fpr-kpi-value">' + pendingTopups.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--amber"><i class="bi bi-wallet2"></i></div></article>' +
      '</div>' +
      renderPendingTopupRequestsHtml() +
      '<section class="fpr-card"><div class="fpr-card-head"><div class="fw-semibold">Reseller Directory</div><button class="btn btn-sm btn-outline-secondary" type="button" data-action="refresh-resellers"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button></div>' +
      '<div class="table-responsive"><table class="table table-hover fpr-table"><thead><tr><th>Reseller</th><th>Billing &amp; Balance</th><th>Assigned POPs</th><th>Customers</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="6" class="text-center text-muted py-5">No reseller accounts yet. Click <strong>Add Reseller (Direct)</strong> or <strong>Invite via Link</strong> to get started.</td></tr>') +
      '</tbody></table></div></section>' +
      resellerModalHtml() +
      directCreateResellerModalHtml() +
      walletTopupModalHtml() +
      settlementModalHtml() +
      resetResellerPasswordModalHtml() +
      resellerDetailDrawerHtml();
    bindSection(section, 'reseller');
  }

  function directCreateResellerModalHtml() {
    const eligible = state.pops.filter(function (pop) {
      return pop.status === 'active' && pop.reseller_id == null && !isDirectPop(pop) && Number(pop.customer_count || 0) === 0;
    });
    return '<div class="modal fade" id="fprDirectResellerModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">' +
      '<form id="fprDirectResellerForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold">Add Reseller (Direct Active Account)</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprDirectResellerError"></div>' +
        '<div class="row g-3">' +
          '<div class="col-12 col-md-6"><label class="form-label">Full Name <span class="text-danger">*</span></label><input class="form-control" name="name" maxlength="100" required placeholder="e.g. Rahim Telecom"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label">Phone Number <span class="text-danger">*</span></label><input class="form-control" name="phone" maxlength="40" required placeholder="017XXXXXXXX"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label">Email <span class="text-muted fw-normal">(Optional if username set)</span></label><input class="form-control" type="email" name="email" maxlength="254" placeholder="partner@example.com"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label">Login Username <span class="text-muted fw-normal">(Optional if email set)</span></label><input class="form-control" name="username" maxlength="50" placeholder="e.g. rahim_pop"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label">Password (8+ chars) <span class="text-danger">*</span></label><input class="form-control" type="password" name="password" minlength="8" maxlength="128" autocomplete="new-password" required placeholder="Min 8 characters"></div>' +
          '<div class="col-12 col-md-6"><label class="form-label">Billing Mode</label><select class="form-select" name="billing_mode" id="fprDirectBillingMode"><option value="prepaid">Prepaid Wallet</option><option value="postpaid">Postpaid (Credit Limit)</option></select></div>' +
          '<div class="col-12 col-md-6 d-none" id="fprDirectCreditLimitWrap"><label class="form-label">Postpaid Credit Limit (৳)</label><input class="form-control" type="number" name="credit_limit" min="0" step="0.01" value="0"></div>' +
          '<div class="col-12"><label class="form-label">Assigned POP <span class="text-danger">*</span></label><select class="form-select" name="assigned_pop_ids" id="fprDirectPops" required><option value="">Select a POP</option>' +
            eligible.map(function (pop) { return '<option value="' + escapeHtml(pop.id) + '">' + escapeHtml(pop.name) + (pop.area_zone ? ' — ' + escapeHtml(pop.area_zone) : '') + '</option>'; }).join('') +
          '</select><div class="form-text">Create a POP with MikroTik &amp; OLT first if none are listed.</div></div>' +
        '</div>' +
      '</div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-success" id="fprDirectResellerSave">Create Active Reseller</button></div>' +
      '</form></div></div></div>';
  }

  function settlementModalHtml() {
    return '<div class="modal fade" id="fprSettlementModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprSettlementForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold">Record Postpaid Receivable Settlement</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprSettlementError" aria-live="polite"></div><div id="fprSettlementAccount" class="small text-secondary mb-3"></div><input type="hidden" name="resellerId"><input type="hidden" name="idempotencyKey">' +
        '<div class="mb-3"><label class="form-label">Settlement Amount (BDT) *</label><input class="form-control" name="amount" type="number" min="0.01" step="0.01" required></div>' +
        '<div class="mb-3"><label class="form-label">Payment Method *</label><select class="form-select" name="paymentProvider" required><option value="Bank">Bank</option><option value="bKash">bKash</option><option value="Nagad">Nagad</option><option value="Cash">Cash</option></select></div>' +
        '<div class="mb-3"><label class="form-label">TxID / Reference</label><input class="form-control" name="externalReference" maxlength="120"></div>' +
        '<div class="mb-2"><label class="form-label">Notes</label><textarea class="form-control" name="notes" rows="2" maxlength="2000"></textarea></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-primary" id="fprSettlementSubmit">Post Settlement (CR 1100)</button></div>' +
      '</form></div></div></div>';
  }

  function resellerDetailDrawerHtml() {
    return '<div class="offcanvas offcanvas-end" tabindex="-1" id="fprResellerDetailDrawer" style="width:min(780px,96vw)" aria-labelledby="fprResellerDetailTitle">' +
      '<div class="offcanvas-header border-bottom bg-light-subtle">' +
        '<div><div class="small text-success fw-semibold text-uppercase">Reseller Workspace</div><h5 class="offcanvas-title fw-bold mb-0" id="fprResellerDetailTitle">Manage Reseller</h5></div>' +
        '<button type="button" class="btn-close" data-bs-dismiss="offcanvas" aria-label="Close"></button>' +
      '</div>' +
      '<div class="offcanvas-body" id="fprResellerDetailBody"><div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2"></span>Loading reseller details…</div></div>' +
    '</div>';
  }

  async function openResellerDetail(resellerId, activeTab) {
    const drawerEl = document.getElementById('fprResellerDetailDrawer');
    const titleEl = document.getElementById('fprResellerDetailTitle');
    const bodyEl = document.getElementById('fprResellerDetailBody');
    if (!drawerEl || !bodyEl) return;
    const reseller = state.resellers.find(function (r) { return String(r.id) === String(resellerId); });
    if (!reseller) return;
    const tab = activeTab || 'profile';
    titleEl.textContent = reseller.name || ('Reseller #' + resellerId);
    bodyEl.innerHTML = '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2"></span>Loading profile, wallet ledger &amp; allowed packages…</div>';
    if (window.bootstrap && window.bootstrap.Offcanvas) {
      window.bootstrap.Offcanvas.getOrCreateInstance(drawerEl).show();
    }
    try {
      const results = await Promise.all([
        apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(resellerId)).catch(function () { return null; }),
        apiRequest('/resellers/' + encodeURIComponent(resellerId) + '/allowed-packages').catch(function () { return null; }),
        apiRequest('/admin/reseller-finance/topup-requests?resellerId=' + encodeURIComponent(resellerId)).catch(function () { return { requests: [] }; })
      ]);
      const finance = results[0] || {};
      const account = finance.account || {};
      const ledger = Array.isArray(finance.ledgerEntries) ? finance.ledgerEntries : [];
      const pkgData = results[1] || { pppoe: [], hotspot: [] };
      const topups = Array.isArray(results[2] && results[2].requests) ? results[2].requests : [];
      renderResellerDetailBody(bodyEl, reseller, account, ledger, pkgData, topups, tab);
    } catch (error) {
      bodyEl.innerHTML = errorBanner(error.message || 'Unable to load reseller details.');
    }
  }

  function renderResellerDetailBody(bodyEl, reseller, account, ledger, pkgData, topups, tab) {
    const isPostpaid = String(account.billing_mode || reseller.billing_mode || 'prepaid').toLowerCase() === 'postpaid';
    const pops = Array.isArray(reseller.assigned_pops) ? reseller.assigned_pops : [];
    const tabsHtml =
      '<div class="fpr-tabs mb-3" role="tablist">' +
        '<button type="button" class="fpr-tab' + (tab === 'profile' ? ' active' : '') + '" data-rd-tab="profile"><i class="bi bi-person-vcard"></i>Profile &amp; Access</button>' +
        '<button type="button" class="fpr-tab' + (tab === 'billing' ? ' active' : '') + '" data-rd-tab="billing"><i class="bi bi-wallet2"></i>Wallet &amp; Billing</button>' +
        '<button type="button" class="fpr-tab' + (tab === 'packages' ? ' active' : '') + '" data-rd-tab="packages"><i class="bi bi-box-seam"></i>Allowed Packages &amp; Rates</button>' +
      '</div>';

    const profilePane =
      '<div class="fpr-rd-pane' + (tab === 'profile' ? '' : ' d-none') + '" data-rd-pane="profile">' +
        '<form id="fprEditResellerForm" novalidate>' +
          '<input type="hidden" name="id" value="' + escapeHtml(reseller.id) + '">' +
          '<div id="fprEditResellerError"></div>' +
          '<div class="row g-3">' +
            '<div class="col-md-6"><label class="form-label">Name *</label><input class="form-control" name="name" value="' + escapeHtml(reseller.name || '') + '" maxlength="100" required></div>' +
            '<div class="col-md-6"><label class="form-label">Phone *</label><input class="form-control" name="phone" value="' + escapeHtml(reseller.phone || '') + '" maxlength="40" required></div>' +
            '<div class="col-md-6"><label class="form-label">Email</label><input class="form-control" type="email" name="email" value="' + escapeHtml(reseller.email || '') + '" maxlength="254"></div>' +
            '<div class="col-md-6"><label class="form-label">Username</label><input class="form-control" name="username" value="' + escapeHtml(reseller.username || '') + '" maxlength="50"></div>' +
          '</div>' +
          '<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mt-3">' +
            '<button type="button" class="btn btn-sm btn-outline-secondary" id="fprDrawerResetPwdBtn"><i class="bi bi-key me-1"></i>Reset Password</button>' +
            '<button type="button" class="btn btn-success" id="fprEditResellerSaveBtn">Save Profile</button>' +
          '</div>' +
        '</form>' +
        '<hr class="my-4">' +
        '<div><div class="small fw-semibold text-uppercase text-muted mb-2">Assigned POPs (' + pops.length + ')</div>' +
          '<div class="d-flex flex-wrap gap-2">' + (pops.length ? pops.map(function (p) { return '<span class="fpr-badge">' + escapeHtml(p.name) + '</span>'; }).join('') : '<span class="small text-muted">No POP assigned yet. Assign a POP from POP &amp; Zone Management.</span>') + '</div></div>' +
      '</div>';

    const ledgerRows = ledger.length
      ? ledger.slice(0, 40).map(function (entry) {
          const isCredit = ['wallet_topup', 'receivable_settlement'].includes(String(entry.entry_type || ''));
          return '<tr><td class="small text-nowrap">' + escapeHtml(entry.created_at ? new Date(entry.created_at).toLocaleString() : '—') + '</td>' +
            '<td><span class="badge rounded-pill ' + (isCredit ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(entry.entry_type || '') + '</span></td>' +
            '<td class="fw-semibold ' + (isCredit ? 'text-success' : 'text-danger') + '">' + (isCredit ? '+' : '-') + formatMoney(entry.amount, 'fixed') + '</td>' +
            '<td class="small">' + escapeHtml(entry.description || '—') + '</td></tr>';
        }).join('')
      : '<tr><td colspan="4" class="text-center text-muted py-3">No ledger entries recorded yet.</td></tr>';

    const billingPane =
      '<div class="fpr-rd-pane' + (tab === 'billing' ? '' : ' d-none') + '" data-rd-pane="billing">' +
        '<div class="row g-2 mb-3">' +
          '<div class="col-4"><div class="fpr-stat-mini"><small>Mode</small><strong class="text-capitalize">' + escapeHtml(account.billing_mode || 'prepaid') + '</strong></div></div>' +
          '<div class="col-4"><div class="fpr-stat-mini"><small>' + (isPostpaid ? 'Receivable Due' : 'Wallet Balance') + '</small><strong class="' + (isPostpaid ? 'text-danger' : 'text-success') + '">' + formatMoney(isPostpaid ? account.receivable_balance : account.wallet_balance, 'fixed') + '</strong></div></div>' +
          '<div class="col-4"><div class="fpr-stat-mini"><small>Credit Limit</small><strong>' + formatMoney(account.credit_limit, 'fixed') + '</strong></div></div>' +
        '</div>' +
        '<div class="d-flex flex-wrap gap-2 mb-3">' +
          (isPostpaid
            ? '<button type="button" class="btn btn-sm btn-primary" id="fprDrawerSettleBtn"><i class="bi bi-cash-coin me-1"></i>Record Receivable Settlement</button>'
            : '<button type="button" class="btn btn-sm btn-success" id="fprDrawerTopupBtn"><i class="bi bi-wallet2 me-1"></i>Top-up Wallet</button>') +
        '</div>' +
        '<div class="border rounded-3 p-3 bg-light-subtle mb-3">' +
          '<div class="small fw-semibold text-uppercase text-muted mb-2">Billing Mode &amp; Credit Limit</div>' +
          '<div id="fprBillingModeError"></div>' +
          '<form id="fprBillingModeForm" class="row g-2 align-items-end" novalidate>' +
            '<div class="col-md-4"><label class="form-label small mb-1">Billing Mode</label><select class="form-select form-select-sm" name="billing_mode" id="fprDrawerBillingMode">' +
              '<option value="prepaid"' + (!isPostpaid ? ' selected' : '') + '>Prepaid Wallet</option>' +
              '<option value="postpaid"' + (isPostpaid ? ' selected' : '') + '>Postpaid Credit</option>' +
            '</select></div>' +
            '<div class="col-md-4"><label class="form-label small mb-1">Postpaid Credit Limit (৳)</label><input class="form-control form-control-sm" type="number" name="credit_limit" min="0" step="0.01" value="' + escapeHtml(account.credit_limit || 0) + '"></div>' +
            '<div class="col-md-4"><button type="button" class="btn btn-sm btn-success w-100" id="fprBillingModeSaveBtn">Save Billing Mode</button></div>' +
          '</form>' +
        '</div>' +
        '<h6 class="fw-bold mb-2">Wallet Ledger &amp; History</h6>' +
        '<div class="table-responsive border rounded-3"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Date</th><th>Type</th><th>Amount</th><th>Description</th></tr></thead><tbody>' + ledgerRows + '</tbody></table></div>' +
      '</div>';

    const pppoeRows = (pkgData.pppoe || []).map(function (p) {
      return '<tr data-pkg-row="pppoe" data-pkg-key="' + escapeHtml(p.package_key) + '">' +
        '<td><input type="checkbox" class="form-check-input fpr-pkg-enabled"' + (p.is_enabled ? ' checked' : '') + '></td>' +
        '<td><strong>' + escapeHtml(p.display_name) + '</strong><div class="small fpr-muted font-monospace">' + escapeHtml(p.package_key) + '</div></td>' +
        '<td>' + formatMoney(p.retail_price, 'fixed') + '</td>' +
        '<td><input type="number" min="0" step="0.01" class="form-control form-control-sm fpr-pkg-wholesale" placeholder="Auto (' + escapeHtml(p.effective_wholesale_price) + ')" value="' + (p.wholesale_price != null ? escapeHtml(p.wholesale_price) : '') + '"></td>' +
      '</tr>';
    }).join('');

    const hotspotRows = (pkgData.hotspot || []).map(function (p) {
      return '<tr data-pkg-row="hotspot" data-pkg-key="' + escapeHtml(p.package_key) + '">' +
        '<td><input type="checkbox" class="form-check-input fpr-pkg-enabled"' + (p.is_enabled ? ' checked' : '') + '></td>' +
        '<td><strong>' + escapeHtml(p.display_name) + '</strong></td>' +
        '<td>' + formatMoney(p.retail_price, 'fixed') + '</td>' +
        '<td><input type="number" min="0" step="0.01" class="form-control form-control-sm fpr-pkg-wholesale" placeholder="Auto (' + escapeHtml(p.effective_wholesale_price) + ')" value="' + (p.wholesale_price != null ? escapeHtml(p.wholesale_price) : '') + '"></td>' +
      '</tr>';
    }).join('');

    const packagesPane =
      '<div class="fpr-rd-pane' + (tab === 'packages' ? '' : ' d-none') + '" data-rd-pane="packages">' +
        '<form id="fprAllowedPackagesForm" novalidate>' +
          '<div id="fprAllowedPkgError"></div>' +
          '<p class="small text-muted mb-3">Toggle which packages this reseller can sell and optionally set a custom wholesale price (leave blank to inherit POP commission % / retail price).</p>' +
          '<h6 class="fw-bold mb-2">PPPoE Broadband Packages</h6>' +
          '<div class="table-responsive border rounded-3 mb-3"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th style="width:46px">Allow</th><th>Package</th><th>Retail</th><th style="width:165px">Wholesale Rate (৳)</th></tr></thead><tbody>' +
            (pppoeRows || '<tr><td colspan="4" class="text-center text-muted py-3">No PPPoE packages configured.</td></tr>') +
          '</tbody></table></div>' +
          '<h6 class="fw-bold mb-2">Hotspot Profiles</h6>' +
          '<div class="table-responsive border rounded-3 mb-3"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th style="width:46px">Allow</th><th>Profile</th><th>Retail</th><th style="width:165px">Wholesale Rate (৳)</th></tr></thead><tbody>' +
            (hotspotRows || '<tr><td colspan="4" class="text-center text-muted py-3">No Hotspot profiles configured.</td></tr>') +
          '</tbody></table></div>' +
          '<div class="d-flex justify-content-end"><button type="button" class="btn btn-success" id="fprAllowedPkgSaveBtn">Save Package Rates</button></div>' +
        '</form>' +
      '</div>';

    bodyEl.innerHTML = tabsHtml + profilePane + billingPane + packagesPane;

    bodyEl.querySelectorAll('[data-rd-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const next = btn.dataset.rdTab;
        bodyEl.querySelectorAll('[data-rd-tab]').forEach(function (b) { b.classList.toggle('active', b.dataset.rdTab === next); });
        bodyEl.querySelectorAll('[data-rd-pane]').forEach(function (p) { p.classList.toggle('d-none', p.dataset.rdPane !== next); });
      });
    });

    // Wire Profile Edit with FazDirtySave.attach
    const editForm = bodyEl.querySelector('#fprEditResellerForm');
    const editBtn = bodyEl.querySelector('#fprEditResellerSaveBtn');
    const saveProfile = async function () {
      const err = bodyEl.querySelector('#fprEditResellerError');
      if (err) err.innerHTML = '';
      const payload = {
        name: String(editForm.elements.name.value || '').trim(),
        phone: String(editForm.elements.phone.value || '').trim(),
        email: String(editForm.elements.email.value || '').trim(),
        username: String(editForm.elements.username.value || '').trim()
      };
      try {
        await apiRequest('/resellers/' + encodeURIComponent(reseller.id), { method: 'PUT', body: payload });
        showToast('Reseller profile updated.', 'success');
        await window.loadResellerAccess();
      } catch (e) {
        if (err) err.innerHTML = errorBanner(e.message || 'Unable to update reseller.');
        showToast(e.message || 'Unable to update reseller.', 'danger');
        throw e;
      }
    };
    if (window.FazDirtySave && editForm && editBtn) {
      const api = window.FazDirtySave.attach({ container: editForm, button: editBtn, mode: 'edit', onSave: saveProfile });
      if (api) api.refreshBaseline();
    } else if (editBtn) {
      editBtn.onclick = function () { saveProfile().catch(function () {}); };
    }

    const resetBtn = bodyEl.querySelector('#fprDrawerResetPwdBtn');
    if (resetBtn) resetBtn.onclick = function () { openResetPasswordModal(reseller.id, reseller.name, reseller.email || ''); };
    const topupBtn = bodyEl.querySelector('#fprDrawerTopupBtn');
    if (topupBtn) topupBtn.onclick = function () { openWalletTopupModal(reseller.id).catch(function (e) { showToast(e.message, 'danger'); }); };
    const settleBtn = bodyEl.querySelector('#fprDrawerSettleBtn');
    if (settleBtn) settleBtn.onclick = function () { openSettlementModal(reseller.id).catch(function (e) { showToast(e.message, 'danger'); }); };

    // Wire Billing Mode & Credit Limit with FazDirtySave.attach
    const modeForm = bodyEl.querySelector('#fprBillingModeForm');
    const modeBtn = bodyEl.querySelector('#fprBillingModeSaveBtn');
    const saveBillingMode = async function () {
      const err = bodyEl.querySelector('#fprBillingModeError');
      if (err) err.innerHTML = '';
      const billingMode = modeForm.elements.billing_mode.value;
      const creditLimit = modeForm.elements.credit_limit.value;
      try {
        const resp = await apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(reseller.id) + '/billing-mode', {
          method: 'PATCH',
          body: { billingMode: billingMode, creditLimit: creditLimit }
        });
        showToast(resp.message || 'Billing mode updated.', 'success');
        await window.loadResellerAccess();
        await openResellerDetail(reseller.id, 'billing');
      } catch (e) {
        if (err) err.innerHTML = errorBanner(e.message || 'Unable to update billing mode.');
        showToast(e.message || 'Unable to update billing mode.', 'danger');
        throw e;
      }
    };
    if (window.FazDirtySave && modeForm && modeBtn) {
      const api = window.FazDirtySave.attach({ container: modeForm, button: modeBtn, mode: 'edit', onSave: saveBillingMode });
      if (api) api.refreshBaseline();
    } else if (modeBtn) {
      modeBtn.onclick = function () { saveBillingMode().catch(function () {}); };
    }

    // Wire Allowed Packages & Wholesale Rates with FazDirtySave.attach
    const pkgForm = bodyEl.querySelector('#fprAllowedPackagesForm');
    const pkgBtn = bodyEl.querySelector('#fprAllowedPkgSaveBtn');
    const savePackages = async function () {
      const err = bodyEl.querySelector('#fprAllowedPkgError');
      if (err) err.innerHTML = '';
      const items = Array.from(pkgForm.querySelectorAll('tr[data-pkg-row]')).map(function (tr) {
        const wp = tr.querySelector('.fpr-pkg-wholesale')?.value;
        return {
          service_type: tr.dataset.pkgRow,
          package_key: tr.dataset.pkgKey,
          is_enabled: Boolean(tr.querySelector('.fpr-pkg-enabled')?.checked),
          wholesale_price: wp !== '' && wp != null ? wp : null
        };
      });
      try {
        const resp = await apiRequest('/resellers/' + encodeURIComponent(reseller.id) + '/allowed-packages', {
          method: 'PUT',
          body: { items: items }
        });
        showToast(resp.message || 'Allowed packages & wholesale rates saved.', 'success');
      } catch (e) {
        if (err) err.innerHTML = errorBanner(e.message || 'Unable to save allowed packages.');
        showToast(e.message || 'Unable to save allowed packages.', 'danger');
        throw e;
      }
    };
    if (window.FazDirtySave && pkgForm && pkgBtn) {
      const api = window.FazDirtySave.attach({ container: pkgForm, button: pkgBtn, mode: 'edit', onSave: savePackages });
      if (api) api.refreshBaseline();
    } else if (pkgBtn) {
      pkgBtn.onclick = function () { savePackages().catch(function () {}); };
    }
  }

  async function openSettlementModal(resellerId) {
    const form = document.getElementById('fprSettlementForm');
    if (!form) throw new Error('Settlement form is unavailable.');
    form.reset();
    form.elements.resellerId.value = String(resellerId);
    form.elements.idempotencyKey.value = newIdempotencyKey();
    form.querySelector('#fprSettlementError').innerHTML = '';
    const result = await apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(resellerId), { method: 'GET' });
    const account = result.account || null;
    if (!account || account.billing_mode !== 'postpaid') throw new Error('Receivable settlement applies only to postpaid reseller accounts.');
    form.querySelector('#fprSettlementAccount').textContent = 'Postpaid account · Outstanding due: ' + formatMoney(account.receivable_balance, 'fixed') + ' · Credit limit: ' + formatMoney(account.credit_limit, 'fixed');
    modalInstance('fprSettlementModal').show();
  }

  document.addEventListener('submit', async function (event) {
    const form = event.target;
    if (!form) return;
    if (form.id === 'fprDirectResellerForm') {
      event.preventDefault();
      const submitBtn = form.querySelector('#fprDirectResellerSave');
      const errHost = form.querySelector('#fprDirectResellerError');
      if (errHost) errHost.innerHTML = '';
      const directPopSelect = form.querySelector('#fprDirectPops');
      const directPopVal = directPopSelect && directPopSelect.value ? Number(directPopSelect.value) : 0;
      if (!Number.isSafeInteger(directPopVal) || directPopVal <= 0) {
        const msg = 'Assigned POP is required.';
        if (directPopSelect) {
          directPopSelect.classList.add('is-invalid');
          directPopSelect.focus();
        }
        if (errHost) errHost.innerHTML = errorBanner(msg);
        showToast(msg, 'danger');
        return;
      }
      const payload = {
        name: String(form.elements.name.value || '').trim(),
        phone: String(form.elements.phone.value || '').trim(),
        email: String(form.elements.email.value || '').trim(),
        username: String(form.elements.username.value || '').trim(),
        password: String(form.elements.password.value || ''),
        billing_mode: form.elements.billing_mode.value,
        credit_limit: form.elements.credit_limit ? form.elements.credit_limit.value : 0,
        assigned_pop_ids: [directPopVal]
      };
      const run = async function () {
        const resp = await apiRequest('/resellers/direct-create', { method: 'POST', body: payload });
        closeModal('fprDirectResellerModal');
        showToast(resp.message || 'Active reseller created.', 'success');
        await window.loadResellerAccess();
      };
      try {
        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(submitBtn, run, { busyLabel: 'Creating…' });
        else await run();
      } catch (e) {
        if (errHost) errHost.innerHTML = errorBanner(e.message || 'Unable to create reseller.');
        showToast(e.message || 'Unable to create reseller.', 'danger');
      }
      return;
    }
    if (form.id === 'fprSettlementForm') {
      event.preventDefault();
      const submitBtn = form.querySelector('#fprSettlementSubmit');
      const errHost = form.querySelector('#fprSettlementError');
      if (errHost) errHost.innerHTML = '';
      const payload = {
        amount: String(form.elements.amount.value || '').trim(),
        paymentProvider: form.elements.paymentProvider.value,
        externalReference: String(form.elements.externalReference.value || '').trim(),
        notes: String(form.elements.notes.value || '').trim()
      };
      const run = async function () {
        const resp = await apiRequest('/admin/reseller-finance/accounts/' + encodeURIComponent(form.elements.resellerId.value) + '/receivable-settlements', {
          method: 'POST',
          headers: { 'Idempotency-Key': form.elements.idempotencyKey.value },
          body: payload
        });
        closeModal('fprSettlementModal');
        showToast(resp.message || 'Postpaid receivable settlement posted.', 'success');
        await window.loadResellerAccess();
      };
      try {
        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(submitBtn, run, { busyLabel: 'Posting…' });
        else await run();
      } catch (e) {
        if (errHost) errHost.innerHTML = errorBanner(e.message || 'Settlement failed.');
        showToast(e.message || 'Settlement failed.', 'danger');
      }
    }
  });

  function resellerModalHtml() {
    const eligible = state.pops.filter(function (pop) {
      return pop.status === 'active' && pop.reseller_id == null && !isDirectPop(pop) && Number(pop.customer_count || 0) === 0;
    });
    return '<div class="modal fade" id="fprResellerModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="fprResellerForm"><div class="modal-header"><h5 class="modal-title fw-bold">Invite Reseller via Link</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><div id="fprResellerFormError"></div><div class="mb-3"><label class="form-label">Name *</label><input class="form-control" name="name" maxlength="100" required></div>' +
      '<div class="mb-3"><label class="form-label">Email *</label><input class="form-control" type="email" name="email" maxlength="254" required></div>' +
      '<div class="mb-3"><label class="form-label">Phone *</label><input class="form-control" name="phone" maxlength="40" required></div>' +
      '<div class="mb-3"><label class="form-label" for="fprInviteChannel">Send Invite Via</label><select class="form-select" name="invite_channel" id="fprInviteChannel"><option value="both" selected>Both (Email &amp; WhatsApp)</option><option value="email">Email Only</option><option value="whatsapp">WhatsApp Only</option></select></div>' +
      '<div class="mb-2"><label class="form-label">Assigned POP <span class="text-danger">*</span></label><select class="form-select" name="assigned_pop_ids" id="fprInvitePops" required><option value="">Select a POP</option>' +
      eligible.map(function (pop) { return '<option value="' + escapeHtml(pop.id) + '">' + escapeHtml(pop.name) + (pop.area_zone ? ' — ' + escapeHtml(pop.area_zone) : '') + '</option>'; }).join('') +
      '</select><div class="form-text">A 1-click copyable invite link is always returned immediately after saving.</div></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-success" id="fprResellerSave">Create &amp; Copy Invite Link</button></div></form></div></div></div>';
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

  async function addCanvasSubZone(section, tenant, zoneId, name) {
    if (!tenant || window.zoneCanvasTenantKey(state.zones) !== tenant || !state.zones.some(z => String(z.id) === String(zoneId))) throw new Error('Valid tenant and zone context is required.');
    await apiRequest('/zones/' + encodeURIComponent(zoneId) + '/sub-zones', { method: 'POST', body: { name: name } });
    showToast('Sub-zone added successfully.', 'success');
    if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
    if (state.activeView === 'view-zones-areas' && section.isConnected && !section.hidden && section.style.display !== 'none') await window.loadZonesAreas();
  }

  async function openSubZoneCustomerPicker(section, zoneId, subZoneId) {
    const zone = state.zones.find(z => String(z.id) === String(zoneId));
    const sub = zone && (zone.sub_zones || []).find(sz => String(sz.id) === String(subZoneId));
    const tenant = zone && String(zone.tenant_id || '');
    if (!zone || !sub || zone.is_active === false || sub.is_active === false ||
        !/^[1-9]\d*$/.test(tenant)) throw new Error('Valid active sub-zone and tenant context required.');
    if (document.getElementById('fprSubZoneCustomerModal')) return;
    const modal = document.createElement('div');
    modal.className = 'modal fade';
    modal.id = 'fprSubZoneCustomerModal';
    modal.tabIndex = -1;
    modal.setAttribute('aria-labelledby', 'fprSubZoneCustomerTitle');
    modal.innerHTML = '<div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable"><form class="modal-content">' +
      '<div class="modal-header"><div><h2 class="modal-title fs-5" id="fprSubZoneCustomerTitle">Assign Customers</h2>' +
      '<div class="small text-muted">' + escapeHtml(zone.name) + ' / ' + escapeHtml(sub.name) + '</div></div>' +
      '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
      '<div class="modal-body"><p class="small text-muted">Select customers in this zone without a sub-zone, or unassigned customers with the same POP. Customers already assigned elsewhere will not be moved.</p>' +
      '<label class="form-label" for="fprSubZoneCustomerSearch">Search customers</label>' +
      '<input type="search" id="fprSubZoneCustomerSearch" class="form-control mb-3" placeholder="Name, username or phone" autocomplete="off" disabled>' +
      '<div class="d-flex align-items-center justify-content-between gap-2 flex-wrap mb-2"><span data-selection-count class="badge text-bg-success">0 selected</span>' +
      '<div class="d-flex gap-2"><button class="btn btn-sm btn-outline-secondary" type="button" data-select-visible disabled>Select visible</button>' +
      '<button class="btn btn-sm btn-outline-secondary" type="button" data-clear-selection disabled>Clear</button></div></div>' +
      '<div data-picker-list class="fpr-subzone-picker-list border rounded-3" aria-live="polite">Loading customers…</div>' +
      '<div data-picker-error class="small text-danger mt-2" role="alert"></div></div>' +
      '<div class="modal-footer"><button class="btn btn-outline-secondary" type="button" data-bs-dismiss="modal">Cancel</button>' +
      '<button class="btn btn-success" type="submit" disabled>Assign Customers</button></div></form></div>';
    document.body.appendChild(modal);
    const instance = modalInstance(modal.id);
    const form = modal.querySelector('form'), search = modal.querySelector('input[type="search"]');
    const list = modal.querySelector('[data-picker-list]'), errorHost = modal.querySelector('[data-picker-error]');
    const count = modal.querySelector('[data-selection-count]'), submit = modal.querySelector('[type="submit"]');
    const selectVisible = modal.querySelector('[data-select-visible]'), clear = modal.querySelector('[data-clear-selection]');
    const selected = new Set();
    let customers = [], loaded = false, saving = false, assigned = false;
    const base = '/zones/' + encodeURIComponent(zoneId) + '/sub-zones/' + encodeURIComponent(subZoneId);
    const visible = () => customers.filter(c => [c.name, c.username, c.phone].join(' ').toLowerCase().includes(search.value.trim().toLowerCase()));
    function render() {
      const matches = visible();
      count.textContent = selected.size + ' selected';
      search.disabled = !loaded || saving;
      selectVisible.disabled = !loaded || saving || !matches.length;
      clear.disabled = saving || !selected.size;
      submit.disabled = !loaded || saving || !selected.size;
      list.innerHTML = matches.length ? matches.map(c =>
        '<label class="d-flex align-items-center gap-3 px-3 py-2 border-bottom"><input type="checkbox" class="form-check-input mt-0" data-customer-id="' + escapeHtml(c.id) + '"' + (selected.has(String(c.id)) ? ' checked' : '') + (saving ? ' disabled' : '') + '>' +
        '<span class="flex-grow-1"><strong class="d-block small">' + escapeHtml(c.name || c.username || ('Customer #' + c.id)) + '</strong><span class="small text-muted">' + escapeHtml([c.username, c.phone].filter(Boolean).join(' · ')) + '</span></span>' +
        '<span class="small text-muted">' + (c.zone_id == null ? 'No zone' : 'In this zone') + '</span></label>').join('') :
        '<div class="p-3 text-center small text-muted">' + (loaded ? (customers.length ? 'No matching customers.' : 'No eligible customers found.') : 'Customer list unavailable.') + '</div>';
    }
    search.addEventListener('input', render);
    list.addEventListener('change', event => {
      const checkbox = event.target.closest('[data-customer-id]');
      if (!checkbox || saving) return;
      const id = checkbox.dataset.customerId;
      if (checkbox.checked && selected.size >= 500) { checkbox.checked = false; errorHost.textContent = 'Select up to 500 customers at a time.'; return; }
      if (checkbox.checked) selected.add(id); else selected.delete(id);
      errorHost.textContent = '';
      count.textContent = selected.size + ' selected';
      clear.disabled = !selected.size;
      submit.disabled = !selected.size;
    });
    selectVisible.addEventListener('click', () => {
      visible().forEach(c => { if (selected.size < 500) selected.add(String(c.id)); });
      errorHost.textContent = selected.size === 500 ? 'Maximum 500 customers per assignment.' : '';
      render();
    });
    clear.addEventListener('click', () => { selected.clear(); errorHost.textContent = ''; render(); });
    modal.addEventListener('hide.bs.modal', event => { if (saving) event.preventDefault(); });
    modal.addEventListener('hidden.bs.modal', async () => {
      instance.dispose(); modal.remove();
      if (assigned && section.isConnected && !section.hidden && section.style.display !== 'none') {
        if (state.activeView === 'view-zones-areas') await window.loadZonesAreas();
        else if (state.activeView === 'view-pop-management') await window.loadPopManagement();
      }
    }, { once: true });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!loaded || saving || !selected.size) return;
      if (!state.zones.some(z => String(z.tenant_id) === tenant && String(z.id) === String(zoneId))) {
        errorHost.textContent = 'Tenant or zone changed. Close and reopen this dialog.'; return;
      }
      saving = true; errorHost.textContent = ''; submit.textContent = 'Assigning…'; render();
      try {
        const result = await apiRequest(base + '/customers', { method: 'POST', body: { customer_ids: Array.from(selected) } });
        assigned = true;
        showToast(result.assigned_count + ' customer(s) assigned to ' + sub.name + '.', 'success');
        if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
      } catch (err) {
        errorHost.textContent = err.message || 'Assignment failed.';
      } finally {
        saving = false; submit.textContent = 'Assign Customers'; render();
        if (assigned) instance.hide();
      }
    });
    instance.show();
    try {
      const result = await apiRequest(base + '/assignable-customers');
      if (!modal.isConnected) return;
      customers = Array.isArray(result.customers) ? result.customers : [];
      loaded = true;
    } catch (err) {
      errorHost.textContent = err.message || 'Unable to load customers.';
    }
    if (modal.isConnected) render();
  }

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
        if (action === 'assign-sub-zone-customers') return await openSubZoneCustomerPicker(section, button.dataset.zoneId, id);
        if (action === 'toggle-add-sub-zone') {
          const box = document.querySelector('[data-subzone-box="' + String(id) + '"]');
          if (box) {
            box.classList.toggle('d-none');
            const inp = box.querySelector('[data-subzone-input="' + String(id) + '"]');
            if (!box.classList.contains('d-none') && inp) inp.focus();
          }
          return;
        }
        if (action === 'cancel-sub-zone') {
          const box = document.querySelector('[data-subzone-box="' + String(id) + '"]');
          if (box) {
            box.classList.add('d-none');
            const inp = box.querySelector('[data-subzone-input="' + String(id) + '"]');
            if (inp) inp.value = '';
          }
          return;
        }
        if (action === 'save-sub-zone') {
          const zName = button.dataset.name || ('Zone #' + id);
          const inp = document.querySelector('[data-subzone-input="' + String(id) + '"]');
          const szName = String(inp?.value || '').trim();
          if (!szName) { if (inp) inp.focus(); return; }
          await apiRequest('/zones/' + encodeURIComponent(id) + '/sub-zones', { method: 'POST', body: { name: szName } });
          showToast('Sub-zone added to ' + zName + '.', 'success');
          if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
          if (state.activeView === 'view-zones-areas') await window.loadZonesAreas(); else await window.loadPopManagement();
          return;
        }
        if (action === 'delete-sub-zone') {
          const zoneId = button.dataset.zoneId;
          const szName = button.dataset.name || ('Sub-Zone #' + id);
          const szCount = Number(button.dataset.count || 0);
          const msg = szCount > 0
            ? 'Delete sub-zone "' + szName + '"? ' + szCount + ' customer(s) will be unlinked from this sub-zone.'
            : 'Delete sub-zone "' + szName + '"?';
          if (!window.confirm(msg)) return;
          await apiRequest('/zones/' + encodeURIComponent(zoneId) + '/sub-zones/' + encodeURIComponent(id), { method: 'DELETE' });
          showToast('Sub-zone "' + szName + '" deleted.', 'success');
          if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
          if (state.activeView === 'view-zones-areas') await window.loadZonesAreas(); else await window.loadPopManagement();
          return;
        }
        if (action === 'toggle-zone') {
          const nextActive = button.dataset.active === 'true';
          const run = async function () {
            await apiRequest('/zones/' + encodeURIComponent(id) + '/status', { method: 'PATCH', body: { is_active: nextActive } });
            showToast(nextActive ? 'Zone restored.' : 'Zone archived.', 'success');
            if (state.activeView === 'view-zones-areas') await window.loadZonesAreas(); else await window.loadPopManagement();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: nextActive ? 'Restoring…' : 'Archiving…' })
            : await run();
        }
        if (action === 'delete-zone') {
          const zName = button.dataset.name || ('Zone #' + id);
          const count = Number(button.dataset.count || 0);
          let query = '';
          if (count > 0) {
            if (window.confirm('Zone "' + zName + '" has ' + count + ' active customer(s).\n\nClick OK to Archive (keep customers), or Cancel to choose Unlink & Delete.')) {
              query = '?archive=1';
            } else if (window.confirm('Unlink ' + count + ' customer(s) and permanently delete zone "' + zName + '"?')) {
              query = '?unlink=1';
            } else {
              return;
            }
          } else {
            if (!window.confirm('Permanently delete zone "' + zName + '"?')) return;
          }
          const run = async function () {
            try {
              const resp = await apiRequest('/zones/' + encodeURIComponent(id) + query, { method: 'DELETE' });
              showToast(resp.message || 'Zone updated.', 'success');
            } catch (err) {
              if (err && err.code === 'ZONE_IN_USE') {
                const activeCnt = Number(err.customerCount || count || 0);
                if (window.confirm('Zone "' + zName + '" has ' + activeCnt + ' active customer(s). Archive it instead?')) {
                  const resp = await apiRequest('/zones/' + encodeURIComponent(id) + '?archive=1', { method: 'DELETE' });
                  showToast(resp.message || 'Zone archived.', 'success');
                } else if (window.confirm('Unlink ' + activeCnt + ' customer(s) and permanently delete zone "' + zName + '"?')) {
                  const resp = await apiRequest('/zones/' + encodeURIComponent(id) + '?unlink=1', { method: 'DELETE' });
                  showToast(resp.message || 'Zone deleted.', 'success');
                } else {
                  return;
                }
              } else {
                throw err;
              }
            }
            if (state.activeView === 'view-zones-areas') await window.loadZonesAreas(); else await window.loadPopManagement();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: count > 0 ? 'Updating…' : 'Deleting…' })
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
        if (action === 'invite-reseller-for-pop') return openResellerModal(id);
        if (action === 'direct-create-reseller') {
          const dForm = document.getElementById('fprDirectResellerForm');
          if (dForm) {
            dForm.reset();
            dForm.querySelector('#fprDirectResellerError').innerHTML = '';
            const directPopSel = dForm.querySelector('#fprDirectPops');
            if (directPopSel) directPopSel.value = '';
            const modeSel = dForm.querySelector('#fprDirectBillingMode');
            const limitWrap = dForm.querySelector('#fprDirectCreditLimitWrap');
            if (modeSel && limitWrap) {
              limitWrap.classList.toggle('d-none', modeSel.value !== 'postpaid');
              modeSel.onchange = function () { limitWrap.classList.toggle('d-none', modeSel.value !== 'postpaid'); };
            }
            modalInstance('fprDirectResellerModal').show();
          }
          return;
        }
        if (action === 'manage-reseller') return await openResellerDetail(id, 'profile');
        if (action === 'wallet-topup') return await openWalletTopupModal(id);
        if (action === 'receivable-settlement') return await openSettlementModal(id);
        if (action === 'approve-topup-req') {
          if (!window.confirm('Approve this top-up request and immediately credit the reseller account & GL?')) return;
          const run = async function () {
            const resp = await apiRequest('/admin/reseller-finance/topup-requests/' + encodeURIComponent(id) + '/approve', { method: 'POST', body: {} });
            showToast(resp.message || 'Top-up request approved.', 'success');
            await window.loadResellerAccess();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Approving…' })
            : await run();
        }
        if (action === 'reject-topup-req') {
          if (!window.confirm('Reject this top-up request?')) return;
          const run = async function () {
            const resp = await apiRequest('/admin/reseller-finance/topup-requests/' + encodeURIComponent(id) + '/reject', { method: 'POST', body: {} });
            showToast(resp.message || 'Top-up request rejected.', 'success');
            await window.loadResellerAccess();
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? await window.FazDirtySave.runAction(button, run, { busyLabel: 'Rejecting…' })
            : await run();
        }
        if (action === 'refresh-pops') return state.activeView === 'view-zones-areas' ? window.loadZonesAreas() : window.loadPopManagement();
        if (action === 'refresh-resellers') return window.loadResellerAccess();
        if (action === 'toggle-pop') return await toggleRecord('pop', id, button.dataset.status, button);
        if (action === 'toggle-reseller') return await toggleRecord('reseller', id, button.dataset.status, button);
        if (action === 'resend-invite') {
          if (!window.confirm('Generate a fresh invitation link? The previous invitation link will be invalidated.')) return;
          const run = async function () {
            const resp = await apiRequest('/resellers/' + encodeURIComponent(id) + '/resend-invite', { method: 'POST', body: {} });
            await window.loadResellerAccess();
            if (resp && resp.inviteUrl) showInviteLinkModal(resp.inviteUrl, button.dataset.name || ('Reseller #' + id), resp.whatsapp_sent, resp.whatsapp_reason, null, true);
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
        section.querySelectorAll('[data-fpr-action-alert]').forEach(function (el) { el.remove(); });
        if (alertHost) alertHost.insertAdjacentHTML('afterend', '<div data-fpr-action-alert="1">' + errorBanner(error.message || 'The requested action failed.') + '</div>');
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

    const routerReq = container.querySelector('[name="router_id"]');
    const oltReq = container.querySelector('[name="olt_id"]');
    if (!routerReq || !routerReq.value || !oltReq || !oltReq.value) {
      const missing = !routerReq || !routerReq.value ? 'MikroTik Device' : 'OLT Device';
      const advToggle = container.querySelector('#fprPopAdvancedToggle');
      const advEl = container.querySelector('#fprPopAdvancedCollapse');
      if (advEl && !advEl.classList.contains('show') && advToggle) advToggle.click();
      if (errorHost) errorHost.innerHTML = errorBanner(missing + ' is required. Select it under Advanced Network & Hardware.');
      showToast(missing + ' is required', 'danger');
      return;
    }
    const resellerSelect = container.querySelector('[name="reseller_id"]');
    const oltSelect = container.querySelector('[name="olt_id"]');
    const routerSelect = container.querySelector('[name="router_id"]');
    const pppoeEnabledInput = container.querySelector('[name="pppoe_enabled"]');
    const pppoeServerInput = container.querySelector('[name="pppoe_server"]');
    const pppoeInterfaceInput = container.querySelector('[name="pppoe_interface"]');
    const hotspotEnabledInput = container.querySelector('[name="hotspot_enabled"]');
    const hotspotServerInput = container.querySelector('[name="hotspot_server"]');
    const hotspotInterfaceInput = container.querySelector('[name="hotspot_interface"]');
    const hotspotVlanInput = container.querySelector('[name="hotspot_vlan_id"]');
    const idInput = container.querySelector('[name="id"]');
    const popId = idInput ? idInput.value : '';
    const current = popId ? state.pops.find(function (item) { return String(item.id) === String(popId); }) : null;
    const resellerId = resellerSelect && resellerSelect.value ? resellerSelect.value : null;
    const popType = resellerId ? 'reseller' : 'own';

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

    const pppoeEnabled = Boolean(pppoeEnabledInput && pppoeEnabledInput.checked);
    const pppoeServerVal = pppoeEnabled && pppoeServerInput ? String(pppoeServerInput.value || '').trim() : '';
    if (pppoeEnabled && !pppoeServerVal) {
      const msg = 'PPPoE Server is required when PPPoE Broadband is enabled.';
      if (pppoeServerInput) {
        pppoeServerInput.classList.add('is-invalid');
        pppoeServerInput.setAttribute('aria-invalid', 'true');
        pppoeServerInput.focus();
      }
      if (errorHost) errorHost.innerHTML = errorBanner(msg);
      showToast(msg, 'danger');
      return;
    }
    const hotspotEnabled = Boolean(hotspotEnabledInput && hotspotEnabledInput.checked);
    const hotspotServerVal = hotspotEnabled && hotspotServerInput ? String(hotspotServerInput.value || '').trim() : '';
    if (hotspotEnabled && !hotspotServerVal) {
      const msg = 'Hotspot Server is required when Hotspot Wireless / Vouchers is enabled.';
      if (hotspotServerInput) {
        hotspotServerInput.classList.add('is-invalid');
        hotspotServerInput.setAttribute('aria-invalid', 'true');
        hotspotServerInput.focus();
      }
      if (errorHost) errorHost.innerHTML = errorBanner(msg);
      showToast(msg, 'danger');
      return;
    }

    const payload = {
      name: name,
      area_zone: current ? (current.area_zone || '') : '',
      pop_type: popType,
      reseller_id: resellerId,
      olt_id: oltSelect && oltSelect.value ? Number(oltSelect.value) : null,
      router_id: routerSelect && routerSelect.value ? Number(routerSelect.value) : null,
      vlan_id: null,
      pppoe_enabled: pppoeEnabled,
      pppoe_ip_pool: null,
      pppoe_server: pppoeEnabled && pppoeServerVal ? pppoeServerVal : null,
      pppoe_interface: pppoeEnabled && pppoeInterfaceInput && pppoeInterfaceInput.value ? pppoeInterfaceInput.value.trim() : null,
      commission_type: 'percentage',
      commission_rate: 0
    };
    const currentHotspot = {
      enabled: hotspotEnabled,
      server: hotspotEnabled && hotspotServerVal ? hotspotServerVal : null,
      interface: hotspotEnabled && hotspotInterfaceInput ? hotspotInterfaceInput.value.trim() : null,
      vlanId: hotspotEnabled && hotspotVlanInput && hotspotVlanInput.value ? Number(hotspotVlanInput.value) : null,
      pool: null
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

  const zoneCustomerPicker = {
    customers: [],
    selectedIds: new Set(),
    filter: 'all',
    search: '',
    currentZoneId: '',
    loaded: false,
    loading: false,
    error: ''
  };
  let zoneDirtyApi = null;

  function getFilteredZoneCustomers() {
    const q = String(zoneCustomerPicker.search || '').trim().toLowerCase();
    return zoneCustomerPicker.customers.filter(function (c) {
      const idStr = String(c.id);
      if (zoneCustomerPicker.filter === 'unassigned' && c.zone_id != null) return false;
      if (zoneCustomerPicker.filter === 'selected' && !zoneCustomerPicker.selectedIds.has(idStr)) return false;
      if (!q) return true;
      const hay = [c.name, c.username, c.phone, c.zone_name].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderZoneCustomerPicker() {
    const listEl = document.getElementById('fprZoneCustomerList');
    const badgeEl = document.getElementById('fprZoneCustomerCountBadge');
    const tabCountEl = document.getElementById('fprZoneCustomerSelectedTabCount');
    const hintEl = document.getElementById('fprZoneCustomerVisibleHint');
    if (badgeEl) badgeEl.textContent = zoneCustomerPicker.selectedIds.size + ' selected';
    if (tabCountEl) tabCountEl.textContent = String(zoneCustomerPicker.selectedIds.size);
    document.querySelectorAll('[data-zone-cust-filter]').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.zoneCustFilter === zoneCustomerPicker.filter);
    });
    if (!listEl) return;
    if (zoneCustomerPicker.loading) {
      if (hintEl) hintEl.textContent = 'Loading customers…';
      listEl.innerHTML = '<div class="text-center text-muted small py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading customers…</div>';
      return;
    }
    if (zoneCustomerPicker.error) {
      if (hintEl) hintEl.textContent = 'Customer list unavailable';
      listEl.innerHTML = '<div class="text-danger small py-2 px-1">' + escapeHtml(zoneCustomerPicker.error) + '</div>';
      return;
    }
    const visible = getFilteredZoneCustomers();
    if (hintEl) hintEl.textContent = 'Showing ' + visible.length + ' of ' + zoneCustomerPicker.customers.length + ' active customer(s)';
    if (!visible.length) {
      listEl.innerHTML = '<div class="text-center text-muted small py-3">No matching customers found.</div>';
      return;
    }
    listEl.innerHTML = visible.map(function (c) {
      const idStr = String(c.id);
      const checked = zoneCustomerPicker.selectedIds.has(idStr) ? ' checked' : '';
      const otherZone = c.zone_id != null && String(c.zone_id) !== String(zoneCustomerPicker.currentZoneId || '');
      const zonePill = otherZone && c.zone_name
        ? '<span class="badge text-bg-light border text-muted ms-auto">In: ' + escapeHtml(c.zone_name) + '</span>'
        : '';
      const sub = [c.username, c.phone].filter(Boolean).join(' · ');
      return '<label class="d-flex align-items-center gap-2 py-1 px-2 rounded hover-bg-light" style="cursor:pointer">' +
        '<input type="checkbox" class="form-check-input mt-0 flex-shrink-0" data-zone-customer-id="' + escapeHtml(idStr) + '"' + checked + '>' +
        '<div class="min-w-0 flex-grow-1">' +
          '<div class="fw-semibold small text-truncate">' + escapeHtml(c.name || c.username || ('Customer #' + idStr)) + '</div>' +
          (sub ? '<div class="text-muted" style="font-size:11.5px">' + escapeHtml(sub) + '</div>' : '') +
        '</div>' +
        zonePill +
      '</label>';
    }).join('');
  }

  function bindZoneCustomerPickerEvents() {
    const form = document.getElementById('fprZoneForm');
    if (!form || form.dataset.zoneCustBound) return;
    form.dataset.zoneCustBound = '1';
    const searchInput = document.getElementById('fprZoneCustomerSearch');
    if (searchInput) {
      searchInput.addEventListener('input', function () {
        zoneCustomerPicker.search = searchInput.value || '';
        renderZoneCustomerPicker();
      });
    }
    form.addEventListener('click', function (event) {
      const filterBtn = event.target.closest('[data-zone-cust-filter]');
      if (filterBtn) {
        zoneCustomerPicker.filter = filterBtn.dataset.zoneCustFilter || 'all';
        renderZoneCustomerPicker();
        return;
      }
      if (event.target.closest('#fprZoneCustomerSelectAllBtn')) {
        getFilteredZoneCustomers().forEach(function (c) { zoneCustomerPicker.selectedIds.add(String(c.id)); });
        renderZoneCustomerPicker();
        form.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      if (event.target.closest('#fprZoneCustomerClearBtn')) {
        zoneCustomerPicker.selectedIds.clear();
        renderZoneCustomerPicker();
        form.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    form.addEventListener('change', function (event) {
      const cb = event.target.closest('[data-zone-customer-id]');
      if (!cb) return;
      const cid = String(cb.dataset.zoneCustomerId || '');
      if (!cid) return;
      if (cb.checked) zoneCustomerPicker.selectedIds.add(cid);
      else zoneCustomerPicker.selectedIds.delete(cid);
      renderZoneCustomerPicker();
    });
  }

  async function loadZoneAssignableCustomers(zoneId) {
    zoneCustomerPicker.customers = [];
    zoneCustomerPicker.selectedIds = new Set();
    zoneCustomerPicker.filter = 'all';
    zoneCustomerPicker.search = '';
    zoneCustomerPicker.currentZoneId = zoneId ? String(zoneId) : '';
    zoneCustomerPicker.loaded = false;
    zoneCustomerPicker.loading = true;
    zoneCustomerPicker.error = '';
    const searchInput = document.getElementById('fprZoneCustomerSearch');
    if (searchInput) searchInput.value = '';
    renderZoneCustomerPicker();
    try {
      const resp = await apiRequest('/zones/assignable-customers' + (zoneId ? '?zone_id=' + encodeURIComponent(zoneId) : ''));
      zoneCustomerPicker.customers = Array.isArray(resp.customers) ? resp.customers : [];
      if (zoneId) {
        zoneCustomerPicker.customers.forEach(function (c) {
          if (c.zone_id != null && String(c.zone_id) === String(zoneId)) {
            zoneCustomerPicker.selectedIds.add(String(c.id));
          }
        });
      }
      zoneCustomerPicker.loaded = true;
    } catch (error) {
      zoneCustomerPicker.error = error.message || 'Could not load assignable customers.';
    } finally {
      zoneCustomerPicker.loading = false;
      renderZoneCustomerPicker();
      if (zoneDirtyApi) zoneDirtyApi.refreshBaseline();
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
    const subZoneNames = String(form.elements.sub_zone.value || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    const payload = {
      name: name,
      pop_id: form.elements.pop_id.value ? Number(form.elements.pop_id.value) : null,
      sub_zone: subZoneNames[0] || null,
      sub_zones: subZoneNames,
      fiber_box: String(form.elements.fiber_box.value || '').trim() || null,
      code: String(form.elements.code.value || '').trim() || null,
      notes: String(form.elements.notes.value || '').trim() || null,
      is_active: Boolean(form.elements.is_active.checked)
    };
    if (zoneCustomerPicker.loaded) {
      payload.customer_ids = Array.from(zoneCustomerPicker.selectedIds).map(function (v) { return Number(v); }).filter(Boolean);
    }
    try {
      const resp = await apiRequest('/zones' + (id ? '/' + encodeURIComponent(id) : ''), {
        method: id ? 'PUT' : 'POST',
        body: payload
      });
      if (!resp || resp.success !== true || !resp.zone) throw new Error('Unable to save zone.');
      closeModal('fprZoneModal');
      showToast(id ? 'Zone updated successfully.' : 'Zone created successfully.', 'success');
      if (typeof window.invalidateCustomerZonesCache === 'function') window.invalidateCustomerZonesCache();
      if (state.activeView === 'view-zones-areas') await window.loadZonesAreas();
      else await window.loadPopManagement();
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
    bindZoneCustomerPickerEvents();
    form.querySelector('#fprZoneFormError').innerHTML = '';
    form.elements.id.value = zone ? String(zone.id) : '';
    form.elements.name.value = zone ? (zone.name || '') : '';
    form.elements.pop_id.value = zone && zone.pop_id ? String(zone.pop_id) : (defaultPopId ? String(defaultPopId) : '');
    form.elements.code.value = zone ? (zone.code || '') : '';
    const existingSubZones = zone && Array.isArray(zone.sub_zones) && zone.sub_zones.length
      ? zone.sub_zones.map(function (s) { return s.name; }).join(', ')
      : (zone ? (zone.sub_zone || '') : '');
    form.elements.sub_zone.value = existingSubZones;
    form.elements.fiber_box.value = zone ? (zone.fiber_box || '') : '';
    form.elements.notes.value = zone ? (zone.notes || '') : '';
    form.elements.is_active.checked = zone ? zone.is_active !== false : true;
    const titleEl = document.getElementById('fprZoneModalTitle');
    if (titleEl) titleEl.textContent = zone ? 'Edit Zone / Area' : 'Add Zone / Area';
    const saveBtn = form.querySelector('#fprZoneSave');
    if (window.FazDirtySave && saveBtn) {
      zoneDirtyApi = window.FazDirtySave.attach({
        container: form,
        button: saveBtn,
        mode: zone ? 'edit' : 'create',
        createLabel: 'Save Zone',
        excludeIds: ['fprZoneCustomerSearch'],
        onSave: function () { return saveZoneForm(form, saveBtn); }
      });
      if (zoneDirtyApi) {
        zoneDirtyApi.setMode(zone ? 'edit' : 'create', 'Save Zone');
        zoneDirtyApi.refreshBaseline();
      }
    }
    modalInstance('fprZoneModal').show();
    void loadZoneAssignableCustomers(zone ? zone.id : null);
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
      const invitePopEl = form.querySelector('#fprInvitePops');
      const invitePopVal = invitePopEl && invitePopEl.value ? Number(invitePopEl.value) : 0;
      if (!Number.isSafeInteger(invitePopVal) || invitePopVal <= 0) {
        const msg = 'Assigned POP is required.';
        if (invitePopEl) {
          invitePopEl.classList.add('is-invalid');
          invitePopEl.focus();
        }
        if (errorHost) errorHost.innerHTML = errorBanner(msg);
        showToast(msg, 'danger');
        throw Object.assign(new Error(msg), { silentToast: true });
      }
      const inviteChannelEl = form.querySelector('#fprInviteChannel');
      const inviteChannel = inviteChannelEl && inviteChannelEl.value ? String(inviteChannelEl.value) : 'both';
      const payload = {
        name: String(data.get('name') || '').trim(),
        email: String(data.get('email') || '').trim(),
        phone: String(data.get('phone') || '').trim(),
        invite_channel: inviteChannel,
        send_whatsapp: inviteChannel === 'both' || inviteChannel === 'whatsapp',
        assigned_pop_ids: [invitePopVal]
      };
      const resp = await apiRequest('/resellers/invite', { method: 'POST', body: payload });
      closeModal('fprResellerModal');
      if (document.getElementById('view-reseller-accounts')) await window.loadResellerAccess().catch(function () {});
      if (document.getElementById('view-pop-management')) await window.loadPopManagement().catch(function () {});
      if (resp && resp.inviteUrl) showInviteLinkModal(resp.inviteUrl, payload.name, resp.whatsapp_sent, resp.whatsapp_reason, resp.invite_channel, resp.email_queued); showToast(resp.message || 'Invitation created.', resp.whatsapp_sent || resp.invite_channel === 'email' ? 'success' : 'warning');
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

  async function loadAdvancedHardwareAndPools(form, pop, forceRefresh) {
    const statusEl = form && form.querySelector('#fprPopAdvancedStatus');
    if (statusEl) {
      statusEl.classList.remove('d-none');
      statusEl.textContent = forceRefresh ? 'Syncing live PPPoE, Hotspot, VLAN & pool options from MikroTik…' : 'Loading MikroTik, OLT & cached router options…';
    }
    await loadPopOltAndRouters(form, pop);
    const routerSelect = form && form.querySelector('#fprPopRouter');
    const selectedRouterId = (routerSelect && routerSelect.value) || (pop && pop.router_id ? String(pop.router_id) : '');
    await loadPopRouterResources(form, pop, selectedRouterId, Boolean(forceRefresh));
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
      const curOlt = String(oltSelect.value || (pop && pop.olt_id ? String(pop.olt_id) : ''));
      const res = await apiRequest('/devices?type=olt').catch(function () { return null; });
      const list = Array.isArray(res && res.devices) ? res.devices : (Array.isArray(res) ? res : []);
      const olts = list.filter(function (d) { return d && String(d.deviceType || d.device_type || '').toLowerCase() === 'olt'; });
      oltSelect.innerHTML = '<option value="">Select OLT Device</option>';
      olts.forEach(function (d) {
        const opt = document.createElement('option');
        opt.value = String(d.id);
        const oltIp = d.managementIp || d.ip_address || ''; opt.textContent = String(d.name || ('OLT #' + d.id)) + (oltIp ? ' (' + oltIp + ')' : '');
        oltSelect.appendChild(opt);
      });
      ensureSelectOption(oltSelect, curOlt, pop && pop.olt_name ? (pop.olt_name + ' (current)') : (curOlt ? 'OLT #' + curOlt : ''));
    }
    if (routerSelect) {
      const curRouter = String(routerSelect.value || (pop && pop.router_id ? String(pop.router_id) : ''));
      const res = await apiRequest('/mikrotik/devices').catch(function () { return null; });
      const routers = Array.isArray(res && res.devices) ? res.devices : (Array.isArray(res && res.routers) ? res.routers : (Array.isArray(res) ? res : []));
      routerSelect.innerHTML = '<option value="">Select MikroTik Device</option>';
      routers.forEach(function (r) {
        const opt = document.createElement('option');
        opt.value = String(r.id);
        opt.textContent = String(r.router_name || r.name || ('Router #' + r.id)) + (r.host ? ' (' + r.host + ')' : '') + (r.is_active ? ' ★ Primary' : '');
        routerSelect.appendChild(opt);
      });
      ensureSelectOption(routerSelect, curRouter, pop && pop.router_name ? (pop.router_name + ' (current)') : (curRouter ? 'Router #' + curRouter : ''));
    }
  }

  async function loadPopRouterResources(form, pop, routerId, forceRefresh) {
    const statusEl = form && form.querySelector('#fprPopAdvancedStatus');
    const pppoeSelect = form && form.querySelector('#fprPppoeServer');
    const pppoeIface = form && form.querySelector('#fprPppoeInterface');
    const pppoeIfaceHint = form && form.querySelector('#fprPppoeIfaceHint');
    const hsSelect = form && form.querySelector('#fprHotspotServer');
    const hsIface = form && form.querySelector('#fprHotspotInterface');
    const hsIfaceHint = form && form.querySelector('#fprHotspotIfaceHint');

    const curPppoe = String((pppoeSelect && pppoeSelect.value) || (pop && pop.pppoe_server) || '').trim();
    const curHs = String((hsSelect && hsSelect.value) || (pop && pop.hotspot_server) || '').trim();

    const qs = [];
    if (routerId) qs.push('routerId=' + encodeURIComponent(routerId));
    if (forceRefresh) qs.push('refresh=1');
    const endpoint = '/pops/router-resources' + (qs.length ? '?' + qs.join('&') : '');

    let data = null;
    try {
      data = await apiRequest(endpoint);
    } catch (error) {
      console.warn('[POP Admin UI] Optional router resources lookup failed.', {
        event: 'pop_router_resources_lookup_failed',
        endpoint: '/api' + endpoint,
        message: error && error.message ? error.message : String(error)
      });
      data = { offline: true, cached: true, pppoeServers: [], hotspotServers: [], vlans: [], ipPools: [], warning: error && error.message ? error.message : 'Router resources unavailable.' };
    }

    const pppoeServers = Array.isArray(data && data.pppoeServers) ? data.pppoeServers : [];
    const hotspotServers = Array.isArray(data && data.hotspotServers) ? data.hotspotServers : [];
    const vlans = Array.isArray(data && data.vlans) ? data.vlans : [];
    const ipPools = Array.isArray(data && data.ipPools) ? data.ipPools : [];
    const topology = (data && data.topology && typeof data.topology === 'object') ? data.topology : null;
    state.ipPools = ipPools;
    state.routerTopology = topology;

    let topoWarnEl = form && form.querySelector('#fprPopTopologyWarn');
    if (!topoWarnEl && statusEl && statusEl.parentNode) {
      topoWarnEl = document.createElement('div');
      topoWarnEl.id = 'fprPopTopologyWarn';
      topoWarnEl.className = 'alert alert-warning py-2 px-3 small mt-2 d-none';
      statusEl.parentNode.insertBefore(topoWarnEl, statusEl.nextSibling);
    }

    const evaluatePopTopologyGuard = function () {
      if (topoWarnEl) { topoWarnEl.classList.add('d-none'); topoWarnEl.innerHTML = ''; }
    };

    const resolveVlanForInterface = function (ifaceName, fallbackVlanId) {
      if (fallbackVlanId != null && String(fallbackVlanId).trim() !== '' && Number(fallbackVlanId) > 0) {
        return Number(fallbackVlanId);
      }
      const cleanIface = String(ifaceName || '').trim();
      if (!cleanIface || !data) return null;
      const vlans = Array.isArray(data.vlans) ? data.vlans : [];
      const found = vlans.find(function (v) {
        return String(v.name || '').trim().toLowerCase() === cleanIface.toLowerCase();
      });
      if (found && (found.vlanId || found.vlan_id)) return Number(found.vlanId || found.vlan_id);
      return null;
    };

    const updateIfaceChip = function (hintEl, ifaceName, vlanId) {
      if (!hintEl) return;
      const cleanIface = String(ifaceName || '').trim();
      const cleanVlan = vlanId != null && String(vlanId).trim() !== '' && Number(vlanId) > 0 ? Number(vlanId) : null;
      if (!cleanIface && !cleanVlan) {
        hintEl.classList.add('d-none');
        hintEl.textContent = '';
        return;
      }
      const parts = [];
      if (cleanIface) parts.push('Interface: ' + cleanIface);
      if (cleanVlan) parts.push('VLAN ' + cleanVlan);
      hintEl.textContent = parts.join(' · ');
      hintEl.classList.remove('d-none');
    };

    if (pppoeSelect) {
      pppoeSelect.innerHTML = '<option value="">Select PPPoE Server</option>';
      pppoeServers.forEach(function (s) {
        const opt = document.createElement('option');
        opt.value = String(s.serviceName);
        opt.textContent = String(s.serviceName) + (s.interface ? ' — ' + String(s.interface) : '') + (s.disabled ? ' (disabled)' : '');
        opt.dataset.interface = String(s.interface || '');
        const resolvedVlan = resolveVlanForInterface(s.interface, s.vlanId || s.vlan_id);
        if (resolvedVlan) opt.dataset.vlanId = String(resolvedVlan);
        pppoeSelect.appendChild(opt);
      });
      if (curPppoe) {
        ensureSelectOption(pppoeSelect, curPppoe, curPppoe + ' (current assignment)');
      } else {
        pppoeSelect.value = '';
      }
      pppoeSelect.disabled = !form.elements.pppoe_enabled.checked;
      pppoeSelect.onchange = function () {
        const chosen = pppoeSelect.options[pppoeSelect.selectedIndex];
        const derived = pppoeSelect.value && chosen && chosen.dataset && chosen.dataset.interface ? chosen.dataset.interface : '';
        const derivedVlan = pppoeSelect.value && chosen && chosen.dataset && chosen.dataset.vlanId ? chosen.dataset.vlanId : resolveVlanForInterface(derived, null);
        if (pppoeIface) pppoeIface.value = derived;
        updateIfaceChip(pppoeIfaceHint, pppoeSelect.value ? derived : '', pppoeSelect.value ? derivedVlan : null);
        evaluatePopTopologyGuard();
      };
    }

    if (hsSelect) {
      hsSelect.innerHTML = '<option value="">Select Hotspot Server</option>';
      hotspotServers.forEach(function (h) {
        const opt = document.createElement('option');
        opt.value = String(h.name);
        opt.textContent = String(h.name) + (h.interface ? ' — ' + String(h.interface) : '') + (h.disabled ? ' (disabled)' : '');
        opt.dataset.interface = String(h.interface || '');
        const resolvedVlan = resolveVlanForInterface(h.interface, h.vlanId || h.vlan_id);
        if (resolvedVlan) opt.dataset.vlanId = String(resolvedVlan);
        hsSelect.appendChild(opt);
      });
      if (curHs) {
        ensureSelectOption(hsSelect, curHs, curHs + ' (current assignment)');
      } else {
        hsSelect.value = '';
      }
      hsSelect.disabled = !form.elements.hotspot_enabled.checked;
      hsSelect.onchange = function () {
        const chosen = hsSelect.options[hsSelect.selectedIndex];
        const derived = hsSelect.value && chosen && chosen.dataset && chosen.dataset.interface ? chosen.dataset.interface : '';
        const derivedVlan = hsSelect.value && chosen && chosen.dataset && chosen.dataset.vlanId ? chosen.dataset.vlanId : resolveVlanForInterface(derived, null);
        if (hsIface) hsIface.value = derived;
        updateIfaceChip(hsIfaceHint, hsSelect.value ? derived : '', hsSelect.value ? derivedVlan : null);
        evaluatePopTopologyGuard();
      };
    }

    evaluatePopTopologyGuard();
    if (hsIfaceHint) {
      const chosenHsOpt = hsSelect && hsSelect.options[hsSelect.selectedIndex];
      const boundHsIface = hsSelect && hsSelect.value
        ? ((chosenHsOpt && chosenHsOpt.dataset && chosenHsOpt.dataset.interface) || (pop && pop.hotspot_interface) || '')
        : '';
      const boundHsVlan = hsSelect && hsSelect.value
        ? ((chosenHsOpt && chosenHsOpt.dataset && chosenHsOpt.dataset.vlanId) || resolveVlanForInterface(boundHsIface, pop && pop.hotspot_vlan_id))
        : null;
      updateIfaceChip(hsIfaceHint, boundHsIface, boundHsVlan);
    }
    if (pppoeIfaceHint) {
      const chosenOpt = pppoeSelect && pppoeSelect.options[pppoeSelect.selectedIndex];
      const boundIface = pppoeSelect && pppoeSelect.value
        ? ((chosenOpt && chosenOpt.dataset && chosenOpt.dataset.interface) || (pop && pop.pppoe_interface) || '')
        : '';
      const boundVlan = pppoeSelect && pppoeSelect.value
        ? ((chosenOpt && chosenOpt.dataset && chosenOpt.dataset.vlanId) || resolveVlanForInterface(boundIface, null))
        : null;
      updateIfaceChip(pppoeIfaceHint, boundIface, boundVlan);
    }

    if (statusEl) {
      if (data && data.offline) {
        statusEl.innerHTML = '<span class="badge text-bg-warning me-1">Cached / Offline</span>' + escapeHtml(data.warning || 'Router unreachable; showing saved/cached options.');
      } else if (data && data.cached) {
        statusEl.innerHTML = '<span class="badge text-bg-light border text-secondary me-1">DB Cached</span>Loaded instantly without hitting MikroTik. Click <strong>Sync from Router</strong> to refresh live.';
      } else {
        statusEl.innerHTML = '<span class="badge text-bg-success me-1">Live Synced</span>Loaded fresh PPPoE, Hotspot, VLAN &amp; pool options from MikroTik.';
      }
    }
  }

  async function openPopModal(pop) {
    const section = document.getElementById('view-pop-management');
    const form = section && section.querySelector('#fprPopForm');
    if (!form) throw new Error('POP editor is not ready. Refresh the view and try again.');
    form.reset();
    clearFieldErrors(form);
    const ifaceHintReset = form.querySelector('#fprPppoeIfaceHint');
    if (ifaceHintReset) {
      if (pop && pop.pppoe_server && pop.pppoe_interface) {
        ifaceHintReset.textContent = 'Interface: ' + pop.pppoe_interface;
        ifaceHintReset.classList.remove('d-none');
      } else {
        ifaceHintReset.textContent = '';
        ifaceHintReset.classList.add('d-none');
      }
    }
    delete form.dataset.advLoaded;
    delete form.dataset.advFirstLoad;

    form.elements.id.value = pop ? pop.id : '';
    form.elements.name.value = pop ? pop.name || '' : '';

    const owner = form.querySelector('#fprPopReseller');
    const ownerWrap = form.querySelector('#fprPopResellerWrap');
    const ownerReadonly = form.querySelector('#fprPopResellerReadonly');
    const nameWrap = form.querySelector('#fprPopNameWrap');
    if (owner) owner.value = pop && pop.reseller_id ? String(pop.reseller_id) : '';
    if (pop && pop.reseller_id) {
      const currentOwner = state.resellers.find(function (item) { return String(item.id) === String(pop.reseller_id); });
      if (ownerReadonly) ownerReadonly.textContent = currentOwner ? currentOwner.name : (pop.reseller_name || ('Reseller #' + pop.reseller_id));
      if (ownerWrap) ownerWrap.classList.remove('d-none');
      if (nameWrap) { nameWrap.classList.remove('col-md-12'); nameWrap.classList.add('col-md-6'); }
    } else {
      if (ownerReadonly) ownerReadonly.textContent = 'Unassigned';
      if (ownerWrap) ownerWrap.classList.add('d-none');
      if (nameWrap) { nameWrap.classList.remove('col-md-6'); nameWrap.classList.add('col-md-12'); }
    }
    form.elements.pppoe_enabled.checked = pop ? pop.pppoe_enabled !== false : true;
    form.elements.hotspot_enabled.checked = Boolean(pop && pop.hotspot_enabled);
    form.elements.hotspot_interface.value = pop ? pop.hotspot_interface || '' : '';
    form.elements.hotspot_vlan_id.value = pop && pop.hotspot_vlan_id ? pop.hotspot_vlan_id : '';
    form.elements.pppoe_interface.value = pop ? pop.pppoe_interface || '' : '';

    // Seed stored values into network selects without firing live MikroTik calls on modal open.
    const pppoeSelectInit = form.querySelector('#fprPppoeServer');
    if (pppoeSelectInit) {
      if (pop && pop.pppoe_server) {
        ensureSelectOption(pppoeSelectInit, pop.pppoe_server, pop.pppoe_server);
      } else {
        pppoeSelectInit.value = '';
      }
    }
    const hsSelectInit = form.querySelector('#fprHotspotServer');
    if (hsSelectInit) {
      if (pop && pop.hotspot_server) {
        ensureSelectOption(hsSelectInit, pop.hotspot_server, pop.hotspot_server);
      } else {
        hsSelectInit.value = '';
      }
    }
    const hsIfaceHintReset = form.querySelector('#fprHotspotIfaceHint');
    if (hsIfaceHintReset) {
      if (pop && pop.hotspot_server && pop.hotspot_interface) {
        hsIfaceHintReset.textContent = 'Interface: ' + pop.hotspot_interface + (pop.hotspot_vlan_id ? ' · VLAN ' + pop.hotspot_vlan_id : '');
        hsIfaceHintReset.classList.remove('d-none');
      } else {
        hsIfaceHintReset.textContent = '';
        hsIfaceHintReset.classList.add('d-none');
      }
    }
    ensureSelectOption(form.querySelector('#fprPopOlt'), pop && pop.olt_id ? String(pop.olt_id) : '', pop && pop.olt_name ? pop.olt_name : (pop && pop.olt_id ? 'OLT #' + pop.olt_id : ''));
    ensureSelectOption(form.querySelector('#fprPopRouter'), pop && pop.router_id ? String(pop.router_id) : '', pop && pop.router_name ? pop.router_name : (pop && pop.router_id ? 'Router #' + pop.router_id : ''));

    const hasCustomers = Boolean(pop && Number(pop.customer_count || 0) > 0);
    owner.disabled = hasCustomers;
    form.querySelector('#fprPopOwnerHelp').textContent = hasCustomers
      ? 'Ownership is locked because this POP already has customer records.'
      : 'Optional. Leave unassigned now and invite or assign a reseller later.';
    form.querySelector('#fprPopFormError').innerHTML = '';

    form.dataset.hotspotInitial = JSON.stringify({
      enabled: Boolean(pop && pop.hotspot_enabled),
      server: pop ? pop.hotspot_server || '' : '',
      interface: pop ? pop.hotspot_interface || '' : '',
      vlanId: pop && pop.hotspot_vlan_id ? Number(pop.hotspot_vlan_id) : null,
      pool: pop ? pop.hotspot_ip_pool || null : null
    });

    const syncPppoeServiceCard = function () {
      const enabled = Boolean(form.elements.pppoe_enabled.checked);
      const body = form.querySelector('#fprPppoeServiceBody');
      if (body) body.classList.toggle('d-none', !enabled);
      if (form.elements.pppoe_server) {
        form.elements.pppoe_server.disabled = !enabled;
        form.elements.pppoe_server.required = enabled;
      }
    };
    const syncHotspotServiceCard = function () {
      const enabled = Boolean(form.elements.hotspot_enabled.checked);
      const body = form.querySelector('#fprHotspotServiceBody');
      if (body) body.classList.toggle('d-none', !enabled);
      if (form.elements.hotspot_server) {
        form.elements.hotspot_server.disabled = !enabled;
        form.elements.hotspot_server.required = enabled;
      }
    };
    form.elements.pppoe_enabled.onchange = syncPppoeServiceCard;
    form.elements.hotspot_enabled.onchange = syncHotspotServiceCard;
    syncPppoeServiceCard();
    syncHotspotServiceCard();

    // Dynamic router change reactivity + 1-click Sync from Router button
    const routerSelectEl = form.querySelector('#fprPopRouter');
    if (routerSelectEl) {
      routerSelectEl.onchange = function () {
        loadPopRouterResources(form, pop, routerSelectEl.value, false).catch(function () {});
      };
    }
    const syncRouterBtn = form.querySelector('#fprPopRouterSyncBtn');
    if (syncRouterBtn) {
      syncRouterBtn.onclick = function () {
        const exec = function () {
          return loadPopRouterResources(form, pop, routerSelectEl ? routerSelectEl.value : '', true);
        };
        if (window.FazDirtySave && window.FazDirtySave.runAction) {
          window.FazDirtySave.runAction(syncRouterBtn, exec, { busyLabel: 'Syncing…' }).catch(function () {});
        } else {
          exec().catch(function () {});
        }
      };
    }

    // Keep Network & Hardware always expanded and load MikroTik/OLT options immediately.
    const advEl = form.querySelector('#fprPopAdvancedCollapse');
    if (advEl) {
      advEl.classList.add('show');
      const toggleBtn = form.querySelector('#fprPopAdvancedToggle');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
      form.dataset.advLoaded = '1';
      loadAdvancedHardwareAndPools(form, pop).catch(function () {});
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
    select.innerHTML = '<option value="">Select PPPoE Server</option>';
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

  function openResellerModal(preselectPopId) {
    const section = document.getElementById('view-reseller-accounts') || document.getElementById('view-pop-management');
    const form = (section && section.querySelector('#fprResellerForm')) || document.getElementById('fprResellerForm');
    if (!form) throw new Error('Reseller invitation form is not ready. Refresh the view and try again.');
    form.reset();
    form.querySelector('#fprResellerFormError').innerHTML = '';
    const invitePops = form.querySelector('#fprInvitePops');
    if (invitePops) {
      if (preselectPopId) {
        const popIdStr = String(preselectPopId);
        if (!Array.from(invitePops.options).some(function (opt) { return opt.value === popIdStr; })) {
          const pop = (state.pops || []).find(function (item) { return String(item.id) === popIdStr; });
          const opt = document.createElement('option');
          opt.value = popIdStr;
          opt.textContent = pop ? pop.name : ('POP #' + popIdStr);
          invitePops.appendChild(opt);
        }
        invitePops.value = popIdStr;
      } else {
        invitePops.value = '';
      }
    }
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
    const section = rootView('view-pop-management', 'POP Management');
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
    section.innerHTML = sharedStyles() + '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2" role="status"></span>Loading reseller accounts, balances &amp; top-up requests…</div>';
    try {
      const results = await Promise.all([
        apiRequest('/resellers'),
        apiRequest('/pops'),
        apiRequest('/admin/reseller-finance/topup-requests?status=pending').catch(function () { return { requests: [] }; })
      ]);
      state.resellers = Array.isArray(results[0].resellers) ? results[0].resellers : [];
      state.pops = Array.isArray(results[1].pops) ? results[1].pops : [];
      state.topupRequests = Array.isArray(results[2] && results[2].requests) ? results[2].requests : [];
      renderResellerAccess(section, '');
    } catch (error) {
      renderResellerAccess(section, error.message || 'Unable to load reseller data.');
    }
    return true;
  }

  function renderZonesAreas(section, error) {
    ['#fprZoneModal'].forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (element) {
        const Modal = window.bootstrap && window.bootstrap.Modal;
        const mInst = Modal && Modal.getInstance(element);
        if (mInst) mInst.dispose();
        element.remove();
      });
    });
    const totalCustomers = state.zones.reduce(function (sum, z) { return sum + Number(z.customer_count || 0); }, 0);
    const totalOnline = state.zones.reduce(function (sum, z) { return sum + Number(z.online_count || 0); }, 0);
    const totalDue = state.zones.reduce(function (sum, z) { return sum + Number(z.total_due || 0); }, 0);
    const totalSubZones = state.zones.reduce(function (sum, z) { return sum + (Array.isArray(z.sub_zones) ? z.sub_zones.length : 0); }, 0);
    const tenant = typeof window.zoneCanvasTenantKey === 'function' ? window.zoneCanvasTenantKey(state.zones) : null;
    const viewKey = tenant ? 'zoneViewPref:' + tenant : null;
    const priorView = tenant && section.dataset.zoneViewTenant === tenant ? section.dataset.zoneViewMode : null;
    let pref = 'list';
    if (!error && priorView) pref = priorView;
    else if (!error && window.innerWidth >= 768 && viewKey) {
      try { pref = localStorage.getItem(viewKey) || localStorage.getItem('zoneViewPref') || 'list'; } catch (_) {}
    }
    if (typeof window.disposeZoneCanvas === 'function') window.disposeZoneCanvas(section.querySelector('#fprTabContent'));
    section.innerHTML = sharedStyles() +
      '<div class="fpr-heading"><div><h1 class="h4 fw-bold mb-1">Zones &amp; Areas</h1><p class="text-muted small mb-0">Manage network coverage and customer areas.</p></div>' +
      '<div class="zc-heading-actions"><button class="btn btn-success" type="button" data-action="new-zone"><i class="bi bi-plus-lg me-2"></i>Add Zone</button></div></div>' +
      (error ? errorBanner(error) : '') +
      '<div class="fpr-kpis">' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total Zones</div><div class="fpr-kpi-value">' + state.zones.length.toLocaleString('en-BD') + '</div><div class="zc-subzone-summary">' + totalSubZones.toLocaleString('en-BD') + ' sub-zones</div></div><div class="fpr-kpi-icon fpr-kpi-icon--amber"><i class="bi bi-map"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Zone Customers</div><div class="fpr-kpi-value">' + totalCustomers.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--emerald"><i class="bi bi-people"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Online Now</div><div class="fpr-kpi-value">' + totalOnline.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--teal"><i class="bi bi-wifi"></i></div></article>' +
        '<article class="fpr-kpi"><div><div class="fpr-kpi-label">Total Due</div><div class="fpr-kpi-value">৳' + totalDue.toLocaleString('en-BD') + '</div></div><div class="fpr-kpi-icon fpr-kpi-icon--indigo"><i class="bi bi-cash-stack"></i></div></article>' +
      '</div>' +
      '<div class="zc-view-toggle mb-3" role="group" aria-label="Zones and areas view"><button type="button" data-zone-view="list" aria-pressed="true"><i class="bi bi-list-ul" aria-hidden="true"></i>List View</button><button type="button" data-zone-view="canvas" aria-pressed="false"><i class="bi bi-diagram-3" aria-hidden="true"></i>Canvas View</button></div>' +
      '<div id="fprTabContent">' + renderZonesTabHtml() + '</div>' +
      zoneModalHtml();
    bindPopControls(section);
    bindSection(section, 'pop');
    function applyView(v, remember) {
      const host = section.querySelector('#fprTabContent');
      const mode = v === 'canvas' && typeof window.renderZoneCanvas === 'function' ? 'canvas' : 'list';
      if (typeof window.disposeZoneCanvas === 'function') window.disposeZoneCanvas(host);
      section.dataset.zoneViewMode = mode;
      section.dataset.zoneViewTenant = tenant || '';
      section.querySelectorAll('[data-zone-view]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.zoneView === mode)); });
      if (remember && window.innerWidth >= 768 && viewKey) {
        try { localStorage.setItem(viewKey, mode); } catch (_) {}
      }
      if (mode === 'canvas') {
        window.renderZoneCanvas(host, state.zones, state.pops, {
          canManageCustomers: canManageSubZoneCustomers(),
          onAddSubZone: function (zoneId, name) { return addCanvasSubZone(section, tenant, zoneId, name); }
        });
      } else {
        host.innerHTML = renderZonesTabHtml();
        bindPopControls(section);
      }
    }
    section.querySelectorAll('[data-zone-view]').forEach(function (b) { b.onclick = function () { if (section.dataset.zoneViewMode !== b.dataset.zoneView) applyView(b.dataset.zoneView, true); }; });
    applyView(pref, false);
  }

  async function loadZonesAreas() {
    const section = rootView('view-zones-areas', 'Zones & Areas');
    if (typeof window.disposeZoneCanvas === 'function') window.disposeZoneCanvas(section.querySelector('#fprTabContent'));
    section.innerHTML = sharedStyles() + '<div class="fpr-loading"><span class="spinner-border spinner-border-sm me-2" role="status"></span>Loading zones and areas…</div>';
    try {
      const results = await Promise.all([apiRequest('/zones'), apiRequest('/pops')]);
      state.zones = Array.isArray(results[0].zones) ? results[0].zones : [];
      state.pops = Array.isArray(results[1].pops) ? results[1].pops : [];
      renderZonesAreas(section, '');
    } catch (error) {
      state.zones = [];
      state.pops = [];
      renderZonesAreas(section, error.message || 'Unable to load zones.');
      return false;
    }
    return true;
  }

  window.loadZonesAreas = loadZonesAreas;
  window.loadPopManagement = loadPopManagement;
  window.loadResellerAccess = loadResellerAccess;
})();

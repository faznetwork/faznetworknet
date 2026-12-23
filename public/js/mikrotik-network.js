(function () {
  'use strict';

  const state = {
    routers: [],
    selectedRouterId: '',
    currentView: 'servers', // 'servers' | 'vlans-bridges' | 'firewall'
    activeTab: {
      servers: 'pppoe', // 'pppoe' | 'hotspot'
      'vlans-bridges': 'vlans', // 'vlans' | 'bridges' | 'ports'
      firewall: 'filter' // 'filter' | 'nat' | 'mangle'
    },
    routerMeta: null,
    resources: null,
    topology: null,
    cached: true,
    offline: false,
    cachedAt: null,
    warning: null
  };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function fmtTime(iso) {
    if (!iso) return 'Never synced';
    try {
      return new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    } catch (_) {
      return String(iso);
    }
  }

  async function api(url, opts) {
    const options = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, opts || {});
    options.headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
    if (options.body && typeof options.body !== 'string') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const resp = await fetch(url, options);
    const data = await resp.json().catch(function () { return {}; });
    if (!resp.ok || data.success === false) {
      const err = new Error(data.message || data.error || ('Request failed (HTTP ' + resp.status + ')'));
      err.status = resp.status;
      err.code = data.code || null;
      err.payload = data;
      throw err;
    }
    return data;
  }

  function showToast(message, tone) {
    const cls = tone === 'success' ? 'success' : (tone === 'warning' ? 'warning' : 'danger');
    let host = document.getElementById('mkNetToastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'mkNetToastHost';
      host.className = 'toast-container position-fixed top-0 end-0 p-3';
      host.style.zIndex = '1095';
      document.body.appendChild(host);
    }
    const toast = document.createElement('div');
    toast.className = 'toast align-items-center text-bg-' + cls + ' border-0';
    toast.setAttribute('role', 'status');
    toast.innerHTML = '<div class="d-flex"><div class="toast-body">' + esc(message) + '</div><button type="button" class="btn-close btn-close-white me-2 m-auto" aria-label="Close"></button></div>';
    toast.querySelector('.btn-close').addEventListener('click', function () { toast.remove(); });
    host.appendChild(toast);
    if (window.bootstrap && window.bootstrap.Toast) {
      window.bootstrap.Toast.getOrCreateInstance(toast, { delay: 4500 }).show();
    } else {
      toast.classList.add('show');
      setTimeout(function () { toast.remove(); }, 4500);
    }
  }

  function showModal(id) {
    const el = document.getElementById(id);
    if (el && window.bootstrap && window.bootstrap.Modal) {
      window.bootstrap.Modal.getOrCreateInstance(el).show();
    }
  }
  function hideModal(id) {
    const el = document.getElementById(id);
    if (el && window.bootstrap && window.bootstrap.Modal) {
      window.bootstrap.Modal.getOrCreateInstance(el).hide();
    }
  }

  function ensureStyles() {
    if (document.getElementById('mkNetStyles')) return;
    const style = document.createElement('style');
    style.id = 'mkNetStyles';
    style.textContent =
      '.mk-net-wrap{padding:20px;color:#1c1917}' +
      '.mk-net-bar{background:#fff;border:1px solid #e7e5e4;border-radius:14px;padding:14px 18px;display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-bottom:18px;box-shadow:0 1px 3px rgba(15,23,42,.04)}' +
      '.mk-net-card{background:#fff;border:1px solid #e7e5e4;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,.04)}' +
      '.mk-net-head{padding:14px 18px;border-bottom:1px solid #e7e5e4;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;background:#fafaf9}' +
      '.mk-net-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}' +
      '.mk-net-tab{border:1px solid #e7e5e4;background:#fff;color:#57534e;border-radius:10px;padding:7px 14px;font-size:13px;font-weight:600;cursor:pointer;transition:.15s}' +
      '.mk-net-tab.active{background:#1c1917;color:#fff;border-color:#1c1917}' +
      '.mk-net-table{margin:0;font-size:13px}' +
      '.mk-net-table th{font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:#78716c;background:#fafaf9;white-space:nowrap}' +
      '.mk-net-table td{vertical-align:middle}' +
      '.mk-pill-lock{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#fef3c7;color:#92400e;border:1px solid #fde68a}' +
      '.mk-pill-dyn{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#f5f5f4;color:#57534e;border:1px solid #d6d3d1}';
    document.head.appendChild(style);
  }

  async function ensureRoutersLoaded(preferredRouterId) {
    const resp = await api('/api/mikrotik/devices');
    state.routers = Array.isArray(resp.devices) ? resp.devices : [];
    const urlRouterId = new URLSearchParams(window.location.search).get('routerId');
    const wanted = String(preferredRouterId || urlRouterId || state.selectedRouterId || '').trim();
    if (wanted && state.routers.some(function (r) { return String(r.id) === wanted; })) {
      state.selectedRouterId = wanted;
    } else {
      const primary = state.routers.find(function (r) { return r.is_active === true; }) || state.routers[0];
      state.selectedRouterId = primary ? String(primary.id) : '';
    }
  }

  async function loadRouterResources(refresh) {
    if (!state.selectedRouterId) {
      state.resources = null;
      return;
    }
    const url = '/api/mikrotik/network/devices/' + encodeURIComponent(state.selectedRouterId) + '/resources' + (refresh ? '?refresh=1' : '');
    const data = await api(url);
    state.routerMeta = data.router || null;
    state.resources = data.resources || null;
    state.topology = data.topology || null;
    state.cached = Boolean(data.cached);
    state.offline = Boolean(data.offline);
    state.cachedAt = data.lastSuccessfulSync || data.cachedAt || null;
    state.stale = Boolean(data.stale);
    state.warning = data.warning || null;
  }

  function routerBarHtml(title, subtitle) {
    const opts = state.routers.map(function (r) {
      const sel = String(r.id) === String(state.selectedRouterId) ? ' selected' : '';
      return '<option value="' + esc(r.id) + '"' + sel + '>' + esc(r.router_name) + ' (' + esc(r.host) + ':' + esc(r.api_port) + ')' + (r.is_active ? ' ★ Primary' : '') + '</option>';
    }).join('');
    const badge = state.offline
      ? '<span class="badge rounded-pill text-bg-warning"><i class="bi bi-wifi-off me-1"></i>Cached / Offline</span>'
      : (state.cached
        ? '<span class="badge rounded-pill text-bg-light border text-secondary"><i class="bi bi-database-check me-1 text-success"></i>' + (state.stale ? 'Stale cache' : 'DB Cached') + ' · ' + esc(fmtTime(state.cachedAt)) + '</span>'
        : '<span class="badge rounded-pill text-bg-success"><i class="bi bi-broadcast me-1"></i>Live Synced · ' + esc(fmtTime(state.cachedAt)) + '</span>');
    return '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">' +
        '<div><div class="small fw-bold text-success text-uppercase">MIKROTIK ROUTEROS MANAGEMENT</div>' +
        '<h3 class="h4 fw-bold mb-0">' + esc(title) + '</h3>' +
        '<div class="small text-muted">' + esc(subtitle) + '</div></div>' +
        '<div class="d-flex flex-wrap gap-2">' +
          '<a href="/admin/network/mikrotik-devices" class="btn btn-sm btn-outline-secondary"><i class="bi bi-hdd-network me-1"></i>Devices</a>' +
          '<a href="/admin/network/servers' + (state.selectedRouterId ? '?routerId=' + encodeURIComponent(state.selectedRouterId) : '') + '" class="btn btn-sm ' + (state.currentView === 'servers' ? 'btn-dark' : 'btn-outline-secondary') + '">Servers</a>' +
          '<a href="/admin/network/vlans-bridges' + (state.selectedRouterId ? '?routerId=' + encodeURIComponent(state.selectedRouterId) : '') + '" class="btn btn-sm ' + (state.currentView === 'vlans-bridges' ? 'btn-dark' : 'btn-outline-secondary') + '">VLANs &amp; Bridges</a>' +
          '<a href="/admin/network/firewall' + (state.selectedRouterId ? '?routerId=' + encodeURIComponent(state.selectedRouterId) : '') + '" class="btn btn-sm ' + (state.currentView === 'firewall' ? 'btn-dark' : 'btn-outline-secondary') + '">Firewall &amp; Mangle</a>' +
        '</div>' +
      '</div>' +
      '<div class="mk-net-bar">' +
        '<div class="d-flex align-items-center gap-2 flex-grow-1" style="min-width:240px">' +
          '<label class="small fw-semibold text-muted text-nowrap mb-0" for="mkNetRouterSelect"><i class="bi bi-router me-1 text-success"></i>Router:</label>' +
          '<select id="mkNetRouterSelect" class="form-select form-select-sm" style="max-width:380px">' +
            (opts || '<option value="">No saved MikroTik routers</option>') +
          '</select>' +
        '</div>' +
        badge +
        '<button type="button" class="btn btn-sm btn-outline-success" id="mkNetSyncBtn"' + (!state.selectedRouterId ? ' disabled' : '') + '><i class="bi bi-arrow-repeat me-1"></i>Sync from Router</button>' +
      '</div>' +
      (state.warning ? '<div class="alert alert-warning py-2 small d-flex align-items-center gap-2 mb-3"><i class="bi bi-exclamation-triangle-fill"></i><span>' + esc(state.warning) + '</span></div>' : '');
  }

  function ifaceOptionsHtml(selected, filterFn) {
    const list = (state.resources && Array.isArray(state.resources.interfaces) ? state.resources.interfaces : [])
      .filter(function (i) { return !i.dynamic && (!filterFn || filterFn(i)); });
    let html = '<option value="">Select interface…</option>';
    const seen = new Set();
    list.forEach(function (i) {
      seen.add(i.name);
      html += '<option value="' + esc(i.name) + '"' + (selected === i.name ? ' selected' : '') + '>' + esc(i.name) + ' (' + esc(i.type) + ')</option>';
    });
    if (selected && !seen.has(selected)) {
      html += '<option value="' + esc(selected) + '" selected>' + esc(selected) + ' (current)</option>';
    }
    return html;
  }

  function listOptionsHtml(items, valueKey, labelFn, selected, emptyLabel) {
    let html = '<option value="">' + esc(emptyLabel || 'Default / None') + '</option>';
    const seen = new Set();
    (items || []).forEach(function (item) {
      const val = String(item[valueKey] || '');
      if (!val || seen.has(val)) return;
      seen.add(val);
      html += '<option value="' + esc(val) + '"' + (selected === val ? ' selected' : '') + '>' + esc(labelFn ? labelFn(item) : val) + '</option>';
    });
    if (selected && !seen.has(selected)) {
      html += '<option value="' + esc(selected) + '" selected>' + esc(selected) + ' (current)</option>';
    }
    return html;
  }

  // =========================================================================
  // VIEW 1: PPPoE & Hotspot Servers
  // =========================================================================
  function renderServersContent() {
    const r = state.resources || {};
    const pppoe = Array.isArray(r.pppoeServers) ? r.pppoeServers : [];
    const hotspot = Array.isArray(r.hotspotServers) ? r.hotspotServers : [];
    const tab = state.activeTab.servers || 'pppoe';

    const pppoeRows = pppoe.map(function (s) {
      return '<tr>' +
        '<td class="fw-semibold">' + esc(s.serviceName) + (s.comment ? '<div class="small text-muted">' + esc(s.comment) + '</div>' : '') + '</td>' +
        '<td><code>' + esc(s.interface) + '</code></td>' +
        '<td>' + esc(s.defaultProfile || 'default') + '</td>' +
        '<td>' + (s.oneSessionPerHost ? '<span class="badge text-bg-info">Yes</span>' : '<span class="text-muted small">No</span>') + '</td>' +
        '<td class="small text-muted">' + esc((s.maxMtu || 'auto') + ' / ' + (s.maxMru || 'auto')) + '</td>' +
        '<td>' + (s.disabled ? '<span class="badge rounded-pill text-bg-secondary">Disabled</span>' : '<span class="badge rounded-pill text-bg-success">Enabled</span>') + '</td>' +
        '<td class="text-end text-nowrap">' +
          '<button type="button" class="btn btn-sm btn-outline-secondary me-1" data-mk-action="edit-pppoe" data-id="' + esc(s.id) + '">Edit</button>' +
          '<button type="button" class="btn btn-sm ' + (s.disabled ? 'btn-outline-success' : 'btn-outline-warning') + ' me-1" data-mk-action="toggle-pppoe" data-id="' + esc(s.id) + '" data-disabled="' + (!s.disabled) + '">' + (s.disabled ? 'Enable' : 'Disable') + '</button>' +
          '<button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-pppoe" data-id="' + esc(s.id) + '" data-label="' + esc(s.serviceName) + '">Delete</button>' +
        '</td></tr>';
    }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">No PPPoE servers cached for this router. Click <strong>Sync from Router</strong> or <strong>Add PPPoE Server</strong>.</td></tr>';

    const hsRows = hotspot.map(function (h) {
      return '<tr>' +
        '<td class="fw-semibold">' + esc(h.name) + (h.comment ? '<div class="small text-muted">' + esc(h.comment) + '</div>' : '') + '</td>' +
        '<td><code>' + esc(h.interface) + '</code></td>' +
        '<td>' + esc(h.addressPool || 'none') + '</td>' +
        '<td>' + esc(h.profile || 'default') + '</td>' +
        '<td class="small text-muted">' + esc(h.idleTimeout || '—') + '</td>' +
        '<td>' + (h.disabled ? '<span class="badge rounded-pill text-bg-secondary">Disabled</span>' : '<span class="badge rounded-pill text-bg-success">Enabled</span>') + '</td>' +
        '<td class="text-end text-nowrap">' +
          '<button type="button" class="btn btn-sm btn-outline-secondary me-1" data-mk-action="edit-hotspot" data-id="' + esc(h.id) + '">Edit</button>' +
          '<button type="button" class="btn btn-sm ' + (h.disabled ? 'btn-outline-success' : 'btn-outline-warning') + ' me-1" data-mk-action="toggle-hotspot" data-id="' + esc(h.id) + '" data-disabled="' + (!h.disabled) + '">' + (h.disabled ? 'Enable' : 'Disable') + '</button>' +
          '<button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-hotspot" data-id="' + esc(h.id) + '" data-label="' + esc(h.name) + '">Delete</button>' +
        '</td></tr>';
    }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">No Hotspot servers cached for this router. Click <strong>Sync from Router</strong> or <strong>Add Hotspot Server</strong>.</td></tr>';

    return '<div class="mk-net-tabs">' +
        '<button type="button" class="mk-net-tab ' + (tab === 'pppoe' ? 'active' : '') + '" data-mk-subtab="pppoe"><i class="bi bi-ethernet me-1"></i>PPPoE Servers (' + pppoe.length + ')</button>' +
        '<button type="button" class="mk-net-tab ' + (tab === 'hotspot' ? 'active' : '') + '" data-mk-subtab="hotspot"><i class="bi bi-wifi me-1"></i>Hotspot Servers (' + hotspot.length + ')</button>' +
      '</div>' +
      (tab === 'pppoe'
        ? '<div class="mk-net-card"><div class="mk-net-head"><strong>PPPoE Servers (/interface/pppoe-server/server)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-pppoe"><i class="bi bi-plus-lg me-1"></i>Add PPPoE Server</button></div>' +
          '<div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>Service Name</th><th>Interface</th><th>Default Profile</th><th>One Session / Host</th><th>MTU / MRU</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>' + pppoeRows + '</tbody></table></div></div>'
        : '<div class="mk-net-card"><div class="mk-net-head"><strong>Hotspot Servers (/ip/hotspot)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-hotspot"><i class="bi bi-plus-lg me-1"></i>Add Hotspot Server</button></div>' +
          '<div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>Server Name</th><th>Interface</th><th>Address Pool</th><th>Server Profile</th><th>Idle Timeout</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>' + hsRows + '</tbody></table></div></div>') +
      serversModalsHtml();
  }

  function serversModalsHtml() {
    const r = state.resources || {};
    return '<div class="modal fade" id="mkPppoeServerModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="mkPppoeServerForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold" id="mkPppoeModalTitle">Add PPPoE Server</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkPppoeFormErr"></div><input type="hidden" name="id">' +
        '<div class="mb-3"><label class="form-label">Service Name *</label><input class="form-control" name="serviceName" required placeholder="e.g. pppoe-main"></div>' +
        '<div class="mb-3"><label class="form-label">Interface *</label><select class="form-select" name="interface" id="mkPppoeIface" required>' + ifaceOptionsHtml('') + '</select></div>' +
        '<div class="mb-3"><label class="form-label">Default Profile</label><select class="form-select" name="defaultProfile" id="mkPppoeProfile">' + listOptionsHtml(r.pppProfiles, 'name', function (p) { return p.name; }, 'default', 'default') + '</select></div>' +
        '<div class="row g-2 mb-3"><div class="col-6"><label class="form-label">Max MTU</label><input class="form-control" name="maxMtu" placeholder="1480"></div><div class="col-6"><label class="form-label">Max MRU</label><input class="form-control" name="maxMru" placeholder="1480"></div></div>' +
        '<div class="mb-3"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160"></div>' +
        '<div class="form-check form-switch"><input class="form-check-input" type="checkbox" name="oneSessionPerHost" id="mkPppoeOneSess"><label class="form-check-label" for="mkPppoeOneSess">One Session Per Host</label></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkPppoeSaveBtn">Save PPPoE Server</button></div></form></div></div></div>' +

      '<div class="modal fade" id="mkHotspotServerModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="mkHotspotServerForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold" id="mkHotspotModalTitle">Add Hotspot Server</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkHotspotFormErr"></div><input type="hidden" name="id">' +
        '<div class="mb-3"><label class="form-label">Server Name *</label><input class="form-control" name="name" required placeholder="e.g. hotspot1"></div>' +
        '<div class="mb-3"><label class="form-label">Interface *</label><select class="form-select" name="interface" id="mkHsIface" required>' + ifaceOptionsHtml('') + '</select></div>' +
        '<div class="mb-3"><label class="form-label">Address Pool</label><select class="form-select" name="addressPool" id="mkHsPool">' + listOptionsHtml(r.ipPools, 'name', function (p) { return p.name + (p.ranges ? ' (' + p.ranges + ')' : ''); }, '', 'none') + '</select></div>' +
        '<div class="mb-3"><label class="form-label">Server Profile</label><select class="form-select" name="profile" id="mkHsProfile">' + listOptionsHtml(r.hotspotServerProfiles, 'name', function (p) { return p.name; }, 'default', 'default') + '</select></div>' +
        '<div class="row g-2 mb-3"><div class="col-6"><label class="form-label">Idle Timeout</label><input class="form-control" name="idleTimeout" placeholder="5m"></div><div class="col-6"><label class="form-label">Addresses / MAC</label><input class="form-control" name="addressesPerMac" placeholder="2"></div></div>' +
        '<div class="mb-2"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160"></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkHotspotSaveBtn">Save Hotspot Server</button></div></form></div></div></div>';
  }

  // =========================================================================
  // VIEW 2: VLANs & Bridges
  // =========================================================================
  function renderVlansBridgesContent() {
    const r = state.resources || {};
    const topo = state.topology || null;
    const vlans = Array.isArray(r.vlans) ? r.vlans : [];
    const bridges = Array.isArray(r.bridges) ? r.bridges : [];
    const ports = Array.isArray(r.bridgePorts) ? r.bridgePorts : [];
    const tab = state.activeTab['vlans-bridges'] || 'vlans';
    const topoVlanByName = new Map(((topo && Array.isArray(topo.vlans)) ? topo.vlans : []).map(function (tv) { return [String(tv.name || '').toLowerCase(), tv]; }));
    const conflicts = (topo && Array.isArray(topo.conflicts)) ? topo.conflicts : [];
    const conflictBanner = conflicts.length
      ? '<div class="alert alert-warning py-2 px-3 mb-3 small"><div class="fw-semibold mb-1"><i class="bi bi-exclamation-triangle-fill me-1"></i>Topology Conflicts Detected (' + conflicts.length + ')</div>' +
          conflicts.slice(0, 4).map(function (c) { return '<div>• <strong>' + esc(c.title) + ':</strong> ' + esc(c.message) + '</div>'; }).join('') +
        '</div>'
      : '';

    const vlanRows = vlans.map(function (v) {
      const tv = topoVlanByName.get(String(v.name || '').toLowerCase());
      const chipHtml = tv && tv.summaryChip
        ? '<span class="badge text-bg-light border text-dark fw-normal text-wrap text-start"><i class="bi bi-diagram-3 text-success me-1"></i>' + esc(tv.summaryChip) + '</span>'
        : '<span class="small text-muted">—</span>';
      return '<tr>' +
        '<td><span class="badge text-bg-primary">VLAN ' + esc(v.vlanId) + '</span></td>' +
        '<td class="fw-semibold">' + esc(v.name) + (v.comment ? '<div class="small text-muted">' + esc(v.comment) + '</div>' : '') + '</td>' +
        '<td><code>' + esc(v.interface) + '</code></td>' +
        '<td>' + chipHtml + '</td>' +
        '<td>' + (v.disabled ? '<span class="badge rounded-pill text-bg-secondary">Disabled</span>' : (v.running ? '<span class="badge rounded-pill text-bg-success">Running</span>' : '<span class="badge rounded-pill text-bg-warning">Down</span>')) + '</td>' +
        '<td class="text-end text-nowrap">' +
          '<button type="button" class="btn btn-sm btn-outline-secondary me-1" data-mk-action="edit-vlan" data-id="' + esc(v.id) + '">Edit</button>' +
          '<button type="button" class="btn btn-sm ' + (v.disabled ? 'btn-outline-success' : 'btn-outline-warning') + ' me-1" data-mk-action="toggle-vlan" data-id="' + esc(v.id) + '" data-disabled="' + (!v.disabled) + '">' + (v.disabled ? 'Enable' : 'Disable') + '</button>' +
          '<button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-vlan" data-id="' + esc(v.id) + '" data-label="' + esc(v.name) + '">Delete</button>' +
        '</td></tr>';
    }).join('') || '<tr><td colspan="6" class="text-center text-muted py-4">No VLAN interfaces cached for this router.</td></tr>';

    const bridgeRows = bridges.map(function (b) {
      const bPorts = ports.filter(function (p) { return p.bridge === b.name; });
      return '<tr>' +
        '<td class="fw-semibold">' + esc(b.name) + (b.comment ? '<div class="small text-muted">' + esc(b.comment) + '</div>' : '') + '</td>' +
        '<td class="text-uppercase small">' + esc(b.protocolMode) + '</td>' +
        '<td>' + (b.vlanFiltering ? '<span class="badge text-bg-warning">VLAN Filtering ON</span>' : '<span class="badge text-bg-light border text-secondary">Off</span>') + '</td>' +
        '<td>' + (bPorts.length ? bPorts.map(function (p) { return '<span class="badge text-bg-light border me-1">' + esc(p.interface) + (p.pvid > 1 ? ' (PVID ' + p.pvid + ')' : '') + '</span>'; }).join('') : '<span class="small text-muted">No member ports</span>') + '</td>' +
        '<td class="text-end text-nowrap">' +
          '<button type="button" class="btn btn-sm btn-outline-secondary me-1" data-mk-action="edit-bridge" data-id="' + esc(b.id) + '">Edit</button>' +
          '<button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-bridge" data-id="' + esc(b.id) + '" data-label="' + esc(b.name) + '">Delete</button>' +
        '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="text-center text-muted py-4">No bridges cached for this router.</td></tr>';

    const portRows = ports.map(function (p) {
      return '<tr>' +
        '<td class="fw-semibold">' + esc(p.bridge) + '</td>' +
        '<td><code>' + esc(p.interface) + '</code></td>' +
        '<td>' + esc(p.pvid) + '</td>' +
        '<td>' + (p.disabled ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success">Active</span>') + '</td>' +
        '<td class="text-end text-nowrap">' +
          (p.dynamic ? '<span class="mk-pill-dyn">Dynamic</span>' : '<button type="button" class="btn btn-sm btn-outline-secondary" data-mk-action="edit-bridge-port" data-id="' + esc(p.id) + '">Edit</button> <button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-bridge-port" data-id="' + esc(p.id) + '" data-label="' + esc(p.interface + ' from ' + p.bridge) + '">Remove</button>') +
        '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="text-center text-muted py-4">No bridge ports cached for this router.</td></tr>';

    return conflictBanner + '<div class="mk-net-tabs">' +
        '<button type="button" class="mk-net-tab ' + (tab === 'vlans' ? 'active' : '') + '" data-mk-subtab="vlans"><i class="bi bi-tags me-1"></i>VLANs (' + vlans.length + ')</button>' +
        '<button type="button" class="mk-net-tab ' + (tab === 'bridges' ? 'active' : '') + '" data-mk-subtab="bridges"><i class="bi bi-diagram-2 me-1"></i>Bridges (' + bridges.length + ')</button>' +
        '<button type="button" class="mk-net-tab ' + (tab === 'ports' ? 'active' : '') + '" data-mk-subtab="ports"><i class="bi bi-plug me-1"></i>Bridge Ports (' + ports.length + ')</button>' +
      '</div>' +
      (tab === 'vlans'
        ? '<div class="mk-net-card"><div class="mk-net-head"><strong>VLAN Interfaces (/interface/vlan)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-vlan"><i class="bi bi-plus-lg me-1"></i>Add VLAN</button></div><div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>VLAN ID</th><th>Name</th><th>Parent Interface</th><th>Topology Mapping</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>' + vlanRows + '</tbody></table></div></div>'
        : tab === 'bridges'
          ? '<div class="mk-net-card"><div class="mk-net-head"><strong>Bridges (/interface/bridge)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-bridge"><i class="bi bi-plus-lg me-1"></i>Add Bridge</button></div><div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>Bridge Name</th><th>Protocol</th><th>VLAN Filtering</th><th>Member Ports</th><th class="text-end">Actions</th></tr></thead><tbody>' + bridgeRows + '</tbody></table></div></div>'
          : '<div class="mk-net-card"><div class="mk-net-head"><strong>Bridge Ports (/interface/bridge/port)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-bridge-port"><i class="bi bi-plus-lg me-1"></i>Add Bridge Port</button></div><div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>Bridge</th><th>Interface</th><th>PVID</th><th>Status</th><th class="text-end">Actions</th></tr></thead><tbody>' + portRows + '</tbody></table></div></div>') +
      vlansBridgesModalsHtml();
  }

  function vlansBridgesModalsHtml() {
    const r = state.resources || {};
    return '<div class="modal fade" id="mkVlanModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="mkVlanForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold" id="mkVlanModalTitle">Add VLAN</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkVlanFormErr"></div><input type="hidden" name="id">' +
        '<div class="mb-3"><label class="form-label">VLAN Name *</label><input class="form-control" name="name" required placeholder="e.g. vlan100-olt1"></div>' +
        '<div class="mb-3"><label class="form-label">VLAN ID (1–4094) *</label><input class="form-control" type="number" name="vlanId" min="1" max="4094" required placeholder="100"></div>' +
        '<div class="mb-3"><label class="form-label">Parent Interface *</label><select class="form-select" name="interface" id="mkVlanIface" required>' + ifaceOptionsHtml('') + '</select></div>' +
        '<div class="mb-2"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160"></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkVlanSaveBtn">Save VLAN</button></div></form></div></div></div>' +

      '<div class="modal fade" id="mkBridgeModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="mkBridgeForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold" id="mkBridgeModalTitle">Add Bridge</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkBridgeFormErr"></div><input type="hidden" name="id">' +
        '<div class="mb-3"><label class="form-label">Bridge Name *</label><input class="form-control" name="name" required placeholder="e.g. bridge-lan"></div>' +
        '<div class="row g-2 mb-3"><div class="col-6"><label class="form-label">Protocol Mode</label><select class="form-select" name="protocolMode"><option value="rstp">RSTP</option><option value="stp">STP</option><option value="mstp">MSTP</option><option value="none">None</option></select></div><div class="col-6"><label class="form-label">PVID</label><input class="form-control" type="number" name="pvid" min="1" max="4094" value="1"></div></div>' +
        '<div class="form-check form-switch mb-2"><input class="form-check-input" type="checkbox" name="vlanFiltering" id="mkBridgeVlanFilter"><label class="form-check-label fw-semibold" for="mkBridgeVlanFilter">Enable VLAN Filtering</label></div>' +
        '<div class="alert alert-warning py-2 small d-none" id="mkBridgeVlanWarn"><div class="fw-semibold mb-1"><i class="bi bi-exclamation-triangle-fill me-1"></i>Management Connectivity Warning</div>Enabling VLAN Filtering on a bridge carrying RouterOS API traffic can disconnect this router if the bridge CPU port is not tagged.<div class="form-check mt-2"><input class="form-check-input" type="checkbox" id="mkBridgeVlanConfirm" name="confirmVlanFiltering"><label class="form-check-label" for="mkBridgeVlanConfirm">I understand and have verified bridge VLAN tagging</label></div></div>' +
        '<div class="mb-2"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160"></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkBridgeSaveBtn">Save Bridge</button></div></form></div></div></div>' +

      '<div class="modal fade" id="mkBridgePortModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered"><div class="modal-content">' +
      '<form id="mkBridgePortForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold">Add Bridge Port</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkBridgePortFormErr"></div>' +
        '<div class="mb-3"><label class="form-label">Bridge *</label><select class="form-select" name="bridge" required>' + listOptionsHtml(r.bridges, 'name', function (b) { return b.name; }, '', 'Select bridge…') + '</select></div>' +
        '<div class="mb-3"><label class="form-label">Interface *</label><select class="form-select" name="interface" required>' + ifaceOptionsHtml('') + '</select></div>' +
        '<div class="mb-3"><label class="form-label">PVID</label><input class="form-control" type="number" name="pvid" min="1" max="4094" value="1"></div>' +
        '<div class="mb-2"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160"></div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkBridgePortSaveBtn">Add Port</button></div></form></div></div></div>';
  }

  // =========================================================================
  // VIEW 3: Firewall Filter, NAT & Mangle
  // =========================================================================
  function renderFirewallContent() {
    const fw = (state.resources && state.resources.firewall) ? state.resources.firewall : { filter: [], nat: [], mangle: [] };
    const tab = state.activeTab.firewall || 'filter';
    const rules = Array.isArray(fw[tab]) ? fw[tab] : [];

    const rows = rules.map(function (rule, idx) {
      const matchParts = [];
      if (rule.protocol) matchParts.push('proto=' + rule.protocol);
      if (rule.srcAddress) matchParts.push('src=' + rule.srcAddress);
      if (rule.dstAddress) matchParts.push('dst=' + rule.dstAddress);
      if (rule.dstPort) matchParts.push('dst-port=' + rule.dstPort);
      if (rule.srcPort) matchParts.push('src-port=' + rule.srcPort);
      if (rule.inInterface) matchParts.push('in=' + rule.inInterface);
      if (rule.outInterface) matchParts.push('out=' + rule.outInterface);
      if (rule.inInterfaceList) matchParts.push('in-list=' + rule.inInterfaceList);
      if (rule.outInterfaceList) matchParts.push('out-list=' + rule.outInterfaceList);
      if (rule.connectionState) matchParts.push('state=' + rule.connectionState);
      if (rule.toAddresses) matchParts.push('to=' + rule.toAddresses + (rule.toPorts ? ':' + rule.toPorts : ''));
      if (rule.newPacketMark) matchParts.push('pkt-mark=' + rule.newPacketMark);
      if (rule.newConnectionMark) matchParts.push('conn-mark=' + rule.newConnectionMark);
      if (rule.newRoutingMark) matchParts.push('route-mark=' + rule.newRoutingMark);

      const lockReasons = Array.isArray(rule.protectionReasons) ? rule.protectionReasons.join('; ') : '';
      const lockBadge = rule.dynamic
        ? '<span class="mk-pill-dyn" title="Dynamic RouterOS rule is read-only"><i class="bi bi-cpu"></i>Dynamic</span>'
        : (rule.protected
          ? '<span class="mk-pill-lock" title="' + esc(lockReasons || 'Protected management/VPN rule') + '"><i class="bi bi-shield-lock-fill"></i>Protected</span>'
          : '');

      const canMutate = !rule.dynamic && !rule.protected;
      const actionTone = /drop|reject/i.test(rule.action) ? 'text-bg-danger' : (/accept|masquerade|dst-nat|src-nat/i.test(rule.action) ? 'text-bg-success' : 'text-bg-primary');
      return '<tr class="' + (rule.disabled ? 'opacity-50' : '') + '">' +
        '<td class="text-muted small">#' + idx + '</td>' +
        '<td><span class="badge text-bg-light border text-dark">' + esc(rule.chain) + '</span></td>' +
        '<td><span class="badge ' + actionTone + '">' + esc(rule.action) + '</span> ' + lockBadge + '</td>' +
        '<td class="small"><code>' + esc(matchParts.join(' · ') || 'any') + '</code>' + (rule.comment ? '<div class="text-muted mt-1">' + esc(rule.comment) + '</div>' : '') + '</td>' +
        '<td class="small text-nowrap text-muted">' + esc(fmtBytes(rule.bytes)) + '<div style="font-size:11px">' + Number(rule.packets || 0).toLocaleString() + ' pkts</div></td>' +
        '<td>' + (rule.disabled ? '<span class="badge rounded-pill text-bg-secondary">Disabled</span>' : '<span class="badge rounded-pill text-bg-success">Active</span>') + '</td>' +
        '<td class="text-end text-nowrap">' +
          (canMutate
            ? '<button type="button" class="btn btn-sm btn-outline-secondary me-1" data-mk-action="edit-fw" data-id="' + esc(rule.id) + '">Edit</button>' +
              '<button type="button" class="btn btn-sm ' + (rule.disabled ? 'btn-outline-success' : 'btn-outline-warning') + ' me-1" data-mk-action="toggle-fw" data-table="' + esc(tab) + '" data-id="' + esc(rule.id) + '" data-disabled="' + (!rule.disabled) + '">' + (rule.disabled ? 'Enable' : 'Disable') + '</button>' +
              '<button type="button" class="btn btn-sm btn-outline-danger" data-mk-action="delete-fw" data-table="' + esc(tab) + '" data-id="' + esc(rule.id) + '" data-label="' + esc(rule.chain + ' / ' + rule.action) + '">Delete</button>'
            : '<span class="small text-muted" title="' + esc(lockReasons || 'Read-only rule') + '"><i class="bi bi-lock-fill me-1"></i>Locked</span>') +
        '</td></tr>';
    }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">No firewall ' + esc(tab) + ' rules cached for this router.</td></tr>';

    return '<div class="alert alert-light border py-2 small d-flex align-items-center gap-2 mb-3"><i class="bi bi-shield-lock-fill text-warning fs-6"></i><span><strong>Lockout Guard Active:</strong> Dynamic rules and rules protecting RouterOS API, Winbox (8291), SSH (22), VPN (443/1723/13231), <code>established,related</code>, or primary masquerade NAT are strictly locked against accidental disable/delete.</span></div>' +
      '<div class="mk-net-tabs">' +
        '<button type="button" class="mk-net-tab ' + (tab === 'filter' ? 'active' : '') + '" data-mk-subtab="filter"><i class="bi bi-shield-check me-1"></i>Filter Rules (' + (fw.filter || []).length + ')</button>' +
        '<button type="button" class="mk-net-tab ' + (tab === 'nat' ? 'active' : '') + '" data-mk-subtab="nat"><i class="bi bi-arrow-left-right me-1"></i>NAT Rules (' + (fw.nat || []).length + ')</button>' +
        '<button type="button" class="mk-net-tab ' + (tab === 'mangle' ? 'active' : '') + '" data-mk-subtab="mangle"><i class="bi bi-tags me-1"></i>Mangle Rules (' + (fw.mangle || []).length + ')</button>' +
      '</div>' +
      '<div class="mk-net-card"><div class="mk-net-head"><strong>/ip/firewall/' + esc(tab) + ' (Evaluation Order)</strong><button type="button" class="btn btn-sm btn-dark" data-mk-action="new-fw" data-table="' + esc(tab) + '"><i class="bi bi-plus-lg me-1"></i>Add ' + esc(tab.toUpperCase()) + ' Rule</button></div>' +
      '<div class="table-responsive"><table class="table table-hover mk-net-table"><thead><tr><th>#</th><th>Chain</th><th>Action</th><th>Matchers &amp; Comment</th><th>Counters</th><th>State</th><th class="text-end">Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>' +
      firewallModalHtml(tab, rules);
  }

  function firewallModalHtml(tab, rules) {
    const chainOpts = tab === 'nat'
      ? '<option value="srcnat">srcnat</option><option value="dstnat">dstnat</option>'
      : (tab === 'mangle'
        ? '<option value="prerouting">prerouting</option><option value="forward">forward</option><option value="postrouting">postrouting</option><option value="input">input</option><option value="output">output</option>'
        : '<option value="forward">forward</option><option value="input">input</option><option value="output">output</option>');
    const actionOpts = tab === 'nat'
      ? '<option value="masquerade">masquerade</option><option value="dst-nat">dst-nat</option><option value="src-nat">src-nat</option><option value="accept">accept</option>'
      : (tab === 'mangle'
        ? '<option value="mark-connection">mark-connection</option><option value="mark-packet">mark-packet</option><option value="mark-routing">mark-routing</option><option value="change-mss">change-mss</option><option value="accept">accept</option>'
        : '<option value="accept">accept</option><option value="drop">drop</option><option value="reject">reject</option><option value="fasttrack-connection">fasttrack-connection</option>');
    const placeBeforeOpts = '<option value="">Append at bottom (default)</option>' +
      (rules || []).filter(function (r) { return !r.dynamic; }).map(function (r, i) {
        return '<option value="' + esc(r.id) + '">Before #' + i + ': ' + esc(r.chain + ' ' + r.action + (r.comment ? ' — ' + r.comment.slice(0, 35) : '')) + '</option>';
      }).join('');

    return '<div class="modal fade" id="mkFirewallModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">' +
      '<form id="mkFirewallForm" novalidate><div class="modal-header"><h5 class="modal-title fw-bold">Add Firewall ' + esc(tab.toUpperCase()) + ' Rule</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
      '<div class="modal-body"><div id="mkFwFormErr"></div><input type="hidden" name="table" value="' + esc(tab) + '">' +
        '<div class="row g-3">' +
          '<div class="col-md-4"><label class="form-label">Chain *</label><select class="form-select" name="chain" required>' + chainOpts + '</select></div>' +
          '<div class="col-md-4"><label class="form-label">Action *</label><select class="form-select" name="action" required>' + actionOpts + '</select></div>' +
          '<div class="col-md-4"><label class="form-label">Protocol</label><select class="form-select" name="protocol"><option value="">Any</option><option value="tcp">TCP</option><option value="udp">UDP</option><option value="icmp">ICMP</option></select></div>' +
          '<div class="col-md-6"><label class="form-label">Src Address / CIDR</label><input class="form-control" name="srcAddress" placeholder="e.g. 10.10.0.0/24"></div>' +
          '<div class="col-md-6"><label class="form-label">Dst Address / CIDR</label><input class="form-control" name="dstAddress" placeholder="e.g. 192.168.1.10"></div>' +
          '<div class="col-md-4"><label class="form-label">Dst Port</label><input class="form-control" name="dstPort" placeholder="e.g. 80,443"></div>' +
          '<div class="col-md-4"><label class="form-label">In Interface</label><select class="form-select" name="inInterface">' + ifaceOptionsHtml('') + '</select></div>' +
          '<div class="col-md-4"><label class="form-label">Out Interface</label><select class="form-select" name="outInterface">' + ifaceOptionsHtml('') + '</select></div>' +
          (tab === 'nat' ? '<div class="col-md-6"><label class="form-label">To Addresses (NAT)</label><input class="form-control" name="toAddresses" placeholder="e.g. 10.20.0.50"></div><div class="col-md-6"><label class="form-label">To Ports (NAT)</label><input class="form-control" name="toPorts" placeholder="e.g. 8080"></div>' : '') +
          (tab === 'mangle' ? '<div class="col-md-4"><label class="form-label">New Connection Mark</label><input class="form-control" name="newConnectionMark"></div><div class="col-md-4"><label class="form-label">New Packet Mark</label><input class="form-control" name="newPacketMark"></div><div class="col-md-4"><label class="form-label">New Routing Mark</label><input class="form-control" name="newRoutingMark"></div>' : '') +
          '<div class="col-md-6"><label class="form-label">Place Before (Rule Order)</label><select class="form-select" name="placeBefore">' + placeBeforeOpts + '</select></div>' +
          '<div class="col-md-6"><label class="form-label">Comment</label><input class="form-control" name="comment" maxlength="160" placeholder="Purpose of this rule"></div>' +
        '</div>' +
      '</div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-dark" id="mkFwSaveBtn">Save Rule</button></div></form></div></div></div>';
  }

  // =========================================================================
  // RENDER & EVENT BINDING
  // =========================================================================
  function renderCurrentView() {
    ensureStyles();
    const dynamic = document.getElementById('dynamicPageContent');
    if (!dynamic) return;
    dynamic.style.display = 'block';

    const meta = state.currentView === 'servers'
      ? { title: 'PPPoE & Hotspot Servers', subtitle: 'Manage RouterOS PPPoE and Hotspot servers directly from the panel (DB-cached with live sync).' }
      : state.currentView === 'vlans-bridges'
        ? { title: 'VLANs & Bridges', subtitle: 'Manage RouterOS VLAN interfaces, bridges, and bridge member ports without opening Winbox.' }
        : { title: 'Firewall & Mangle Rules', subtitle: 'Inspect and manage Filter, NAT, and Mangle rules in evaluation order with lockout protection.' };

    const bodyHtml = !state.selectedRouterId
      ? '<div class="alert alert-info">No MikroTik router is configured yet. Add a router under <a href="/admin/network/mikrotik-devices">MikroTik Devices</a> first.</div>'
      : (state.currentView === 'servers' ? renderServersContent() : state.currentView === 'vlans-bridges' ? renderVlansBridgesContent() : renderFirewallContent());

    dynamic.innerHTML = '<section class="admin-view mk-net-wrap" id="view-mikrotik-network">' + routerBarHtml(meta.title, meta.subtitle) + bodyHtml + '</section>';
    dynamic.querySelectorAll('.mk-net-table').forEach(table => {
      const headings = Array.from(table.tHead.rows[0].cells, cell=>cell.textContent);
      table.querySelectorAll('tbody tr').forEach(row=>Array.from(row.cells).forEach((cell,i)=>{
        if (cell.colSpan===1) cell.dataset.label=headings[i];
      }));
    });
    // Scope delegated mutations to this render so switching tabs cannot multiply submissions.
    bindViewEvents(dynamic.firstElementChild || dynamic);
  }

  function bindViewEvents(root) {
    const routerSelect = root.querySelector('#mkNetRouterSelect');
    if (routerSelect) {
      routerSelect.addEventListener('change', async function () {
        state.selectedRouterId = routerSelect.value;
        await loadRouterResources(false);
        renderCurrentView();
      });
    }

    const syncBtn = root.querySelector('#mkNetSyncBtn');
    if (syncBtn) {
      syncBtn.addEventListener('click', function () {
        const run = async function () {
          const data = await api('/api/mikrotik/devices/' + encodeURIComponent(state.selectedRouterId) + '/sync-resources', { method: 'POST' });
          state.resources = data.resources || state.resources;
          state.cached = false;
          state.offline = false;
          state.cachedAt = data.cachedAt || new Date().toISOString();
          state.warning = null;
          showToast(data.message || 'Synced router resources.', 'success');
          renderCurrentView();
        };
        if (window.FazDirtySave && window.FazDirtySave.runAction) {
          window.FazDirtySave.runAction(syncBtn, run, { busyLabel: 'Syncing…' }).catch(function (e) { showToast(e.message, 'danger'); });
        } else {
          run().catch(function (e) { showToast(e.message, 'danger'); });
        }
      });
    }

    root.querySelectorAll('[data-mk-subtab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.activeTab[state.currentView] = btn.dataset.mkSubtab;
        renderCurrentView();
      });
    });

    const vlanFilterChk = root.querySelector('#mkBridgeVlanFilter');
    if (vlanFilterChk) {
      vlanFilterChk.addEventListener('change', function () {
        const warn = root.querySelector('#mkBridgeVlanWarn');
        if (warn) warn.classList.toggle('d-none', !vlanFilterChk.checked);
      });
    }

    root.addEventListener('click', async function (ev) {
      const btn = ev.target.closest('[data-mk-action]');
      if (!btn) return;
      const action = btn.dataset.mkAction;
      const id = btn.dataset.id || '';
      const r = state.resources || {};
      const rid = encodeURIComponent(state.selectedRouterId);

      if (action === 'new-pppoe' || action === 'edit-pppoe') {
        const form = root.querySelector('#mkPppoeServerForm');
        if (!form) return;
        form.reset();
        const item = action === 'edit-pppoe' ? (r.pppoeServers || []).find(function (x) { return String(x.id) === id; }) : null;
        form.elements.id.value = item ? item.id : '';
        form.elements.serviceName.value = item ? item.serviceName : '';
        form.elements.interface.innerHTML = ifaceOptionsHtml(item ? item.interface : '');
        form.elements.defaultProfile.innerHTML = listOptionsHtml(r.pppProfiles, 'name', function (p) { return p.name; }, item ? item.defaultProfile : 'default', 'default');
        form.elements.maxMtu.value = item ? (item.maxMtu || '') : '';
        form.elements.maxMru.value = item ? (item.maxMru || '') : '';
        form.elements.comment.value = item ? (item.comment || '') : '';
        form.elements.oneSessionPerHost.checked = Boolean(item && item.oneSessionPerHost);
        root.querySelector('#mkPppoeModalTitle').textContent = item ? 'Edit PPPoE Server' : 'Add PPPoE Server';
        if (window.FazDirtySave) window.FazDirtySave.attach({ container: form, button: root.querySelector('#mkPppoeSaveBtn'), mode: item ? 'edit' : 'create', createLabel: 'Save PPPoE Server' });
        showModal('mkPppoeServerModal');
        return;
      }

      if (action === 'new-hotspot' || action === 'edit-hotspot') {
        const form = root.querySelector('#mkHotspotServerForm');
        if (!form) return;
        form.reset();
        const item = action === 'edit-hotspot' ? (r.hotspotServers || []).find(function (x) { return String(x.id) === id; }) : null;
        form.elements.id.value = item ? item.id : '';
        form.elements.name.value = item ? item.name : '';
        form.elements.interface.innerHTML = ifaceOptionsHtml(item ? item.interface : '');
        form.elements.addressPool.innerHTML = listOptionsHtml(r.ipPools, 'name', function (p) { return p.name; }, item ? item.addressPool : '', 'none');
        form.elements.profile.innerHTML = listOptionsHtml(r.hotspotServerProfiles, 'name', function (p) { return p.name; }, item ? item.profile : 'default', 'default');
        form.elements.idleTimeout.value = item ? (item.idleTimeout || '') : '';
        form.elements.addressesPerMac.value = item ? (item.addressesPerMac || '') : '';
        form.elements.comment.value = item ? (item.comment || '') : '';
        root.querySelector('#mkHotspotModalTitle').textContent = item ? 'Edit Hotspot Server' : 'Add Hotspot Server';
        if (window.FazDirtySave) window.FazDirtySave.attach({ container: form, button: root.querySelector('#mkHotspotSaveBtn'), mode: item ? 'edit' : 'create', createLabel: 'Save Hotspot Server' });
        showModal('mkHotspotServerModal');
        return;
      }

      if (action === 'new-vlan' || action === 'edit-vlan') {
        const form = root.querySelector('#mkVlanForm');
        if (!form) return;
        form.reset();
        const item = action === 'edit-vlan' ? (r.vlans || []).find(function (x) { return String(x.id) === id; }) : null;
        form.elements.id.value = item ? item.id : '';
        form.elements.name.value = item ? item.name : '';
        form.elements.vlanId.value = item ? item.vlanId : '';
        form.elements.interface.innerHTML = ifaceOptionsHtml(item ? item.interface : '');
        form.elements.comment.value = item ? (item.comment || '') : '';
        root.querySelector('#mkVlanModalTitle').textContent = item ? 'Edit VLAN' : 'Add VLAN';
        if (window.FazDirtySave) window.FazDirtySave.attach({ container: form, button: root.querySelector('#mkVlanSaveBtn'), mode: item ? 'edit' : 'create', createLabel: 'Save VLAN' });
        showModal('mkVlanModal');
        return;
      }

      if (action === 'new-bridge' || action === 'edit-bridge') {
        const form = root.querySelector('#mkBridgeForm');
        if (!form) return;
        form.reset();
        const item = action === 'edit-bridge' ? (r.bridges || []).find(function (x) { return String(x.id) === id; }) : null;
        form.elements.id.value = item ? item.id : '';
        form.elements.name.value = item ? item.name : '';
        form.elements.protocolMode.value = item ? (item.protocolMode || 'rstp') : 'rstp';
        form.elements.pvid.value = item ? (item.pvid || 1) : 1;
        form.elements.vlanFiltering.checked = Boolean(item && item.vlanFiltering);
        form.elements.comment.value = item ? (item.comment || '') : '';
        const warn = root.querySelector('#mkBridgeVlanWarn');
        if (warn) warn.classList.toggle('d-none', !form.elements.vlanFiltering.checked);
        root.querySelector('#mkBridgeModalTitle').textContent = item ? 'Edit Bridge' : 'Add Bridge';
        if (window.FazDirtySave) window.FazDirtySave.attach({ container: form, button: root.querySelector('#mkBridgeSaveBtn'), mode: item ? 'edit' : 'create', createLabel: 'Save Bridge' });
        showModal('mkBridgeModal');
        return;
      }

      if (['new-bridge-port','edit-bridge-port','new-fw','edit-fw'].includes(action)) {
        const fw = action.endsWith('-fw');
        const table = state.activeTab.firewall;
        const form = root.querySelector(fw ? '#mkFirewallForm' : '#mkBridgePortForm');
        const items = fw ? r.firewall?.[table] : r.bridgePorts;
        const editing = action.startsWith('edit-');
        const item = editing && items?.find(row => String(row.id) === id);
        if (editing && (!item || item.dynamic || item.protected || !id)) return;
        form.reset();
        form.dataset.itemId = editing ? id : '';
        form.querySelector('[id$="FormErr"]').textContent = '';
        form.querySelector('.modal-title').textContent = (editing?'Edit ':'Add ') + (fw?'Firewall '+table.toUpperCase()+' Rule':'Bridge Port');
        form.querySelector('[type="submit"]').textContent = editing?'Save changes':fw?'Add rule':'Add port';
        if (fw) form.elements.placeBefore.parentElement.hidden = editing;
        form.querySelectorAll('option[data-current]').forEach(option => option.remove());
        for (const field of form.elements) {
          if (!field.name || ['table','placeBefore'].includes(field.name)) continue;
          if (editing) {
            const value = String(item[field.name] ?? '');
            if (field.options && !Array.from(field.options).some(opt=>opt.value===value)) {
              const option = new Option(value || 'Any', value);
              option.dataset.current = '1';
              field.add(option);
            }
            field.value = value;
          }
          field.dataset.original = field.value;
        }
        showModal(fw?'mkFirewallModal':'mkBridgePortModal');
        return;
      }

      // Toggle / Delete actions with FazDirtySave.runAction
      const runMutation = async function (method, path, body, confirmText) {
        if (confirmText && !window.confirm(confirmText)) return;
        const exec = async function () {
          const data = await api('/api/mikrotik/network/devices/' + rid + path, { method: method, body: body });
          if (data.resources) { state.resources = data.resources; state.cachedAt = data.cachedAt || new Date().toISOString(); state.cached = false; state.offline = false; }
          showToast(data.message || 'Updated successfully.', 'success');
          renderCurrentView();
        };
        try {
          if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, exec, { busyLabel: '…' });
          else await exec();
        } catch (err) {
          showToast(err.message || 'Operation failed.', 'danger');
        }
      };

      if (action === 'toggle-pppoe') return runMutation('PATCH', '/pppoe-servers/' + encodeURIComponent(id) + '/toggle', { disabled: btn.dataset.disabled === 'true' });
      if (action === 'delete-pppoe') return runMutation('DELETE', '/pppoe-servers/' + encodeURIComponent(id), null, 'Delete PPPoE server "' + (btn.dataset.label || id) + '" from MikroTik?');
      if (action === 'toggle-hotspot') return runMutation('PATCH', '/hotspot-servers/' + encodeURIComponent(id) + '/toggle', { disabled: btn.dataset.disabled === 'true' });
      if (action === 'delete-hotspot') return runMutation('DELETE', '/hotspot-servers/' + encodeURIComponent(id), null, 'Delete Hotspot server "' + (btn.dataset.label || id) + '" from MikroTik?');
      if (action === 'toggle-vlan') return runMutation('PATCH', '/vlans/' + encodeURIComponent(id) + '/toggle', { disabled: btn.dataset.disabled === 'true' });
      if (action === 'delete-vlan') return runMutation('DELETE', '/vlans/' + encodeURIComponent(id), null, 'Delete VLAN "' + (btn.dataset.label || id) + '" from MikroTik?');
      if (action === 'delete-bridge') return runMutation('DELETE', '/bridges/' + encodeURIComponent(id), null, 'Delete Bridge "' + (btn.dataset.label || id) + '" from MikroTik?');
      if (action === 'delete-bridge-port') return runMutation('DELETE', '/bridge-ports/' + encodeURIComponent(id), null, 'Remove bridge port ' + (btn.dataset.label || id) + '?');
      if (action === 'toggle-fw') return runMutation('PATCH', '/firewall/' + encodeURIComponent(btn.dataset.table) + '/' + encodeURIComponent(id) + '/toggle', { disabled: btn.dataset.disabled === 'true' });
      if (action === 'delete-fw') return runMutation('DELETE', '/firewall/' + encodeURIComponent(btn.dataset.table) + '/' + encodeURIComponent(id), null, 'Delete firewall rule (' + (btn.dataset.label || id) + ')?');
    });

    root.addEventListener('submit', async function (ev) {
      const form = ev.target;
      if (!form || !form.id) return;
      const rid = encodeURIComponent(state.selectedRouterId);
      const handleForm = async function (modalId, errSel, btnSel, fn) {
        ev.preventDefault();
        const errHost = form.querySelector(errSel);
        if (errHost) errHost.innerHTML = '';
        if (!form.reportValidity()) return;
        const btn = form.querySelector(btnSel);
        const exec = async function () {
          const data = await fn();
          if (data && data.resources) { state.resources = data.resources; state.cachedAt = data.cachedAt || new Date().toISOString(); state.cached = false; state.offline = false; }
          hideModal(modalId);
          showToast((data && data.message) || 'Saved on MikroTik.', 'success');
          renderCurrentView();
        };
        try {
          if (window.FazDirtySave && window.FazDirtySave.runAction && btn) await window.FazDirtySave.runAction(btn, exec, { busyLabel: 'Saving…' });
          else await exec();
        } catch (err) {
          if (errHost) errHost.innerHTML = '<div class="alert alert-danger py-2 small">' + esc(err.message || 'Save failed.') + '</div>';
          showToast(err.message || 'Save failed.', 'danger');
        }
      };

      if (form.id === 'mkPppoeServerForm') {
        const id = form.elements.id.value.trim();
        return handleForm('mkPppoeServerModal', '#mkPppoeFormErr', '#mkPppoeSaveBtn', function () {
          return api('/api/mikrotik/network/devices/' + rid + '/pppoe-servers' + (id ? '/' + encodeURIComponent(id) : ''), {
            method: id ? 'PUT' : 'POST',
            body: {
              serviceName: form.elements.serviceName.value.trim(),
              interface: form.elements.interface.value.trim(),
              defaultProfile: form.elements.defaultProfile.value.trim(),
              maxMtu: form.elements.maxMtu.value.trim(),
              maxMru: form.elements.maxMru.value.trim(),
              comment: form.elements.comment.value.trim(),
              oneSessionPerHost: form.elements.oneSessionPerHost.checked
            }
          });
        });
      }
      if (form.id === 'mkHotspotServerForm') {
        const id = form.elements.id.value.trim();
        return handleForm('mkHotspotServerModal', '#mkHotspotFormErr', '#mkHotspotSaveBtn', function () {
          return api('/api/mikrotik/network/devices/' + rid + '/hotspot-servers' + (id ? '/' + encodeURIComponent(id) : ''), {
            method: id ? 'PUT' : 'POST',
            body: {
              name: form.elements.name.value.trim(),
              interface: form.elements.interface.value.trim(),
              addressPool: form.elements.addressPool.value.trim() || 'none',
              profile: form.elements.profile.value.trim() || 'default',
              idleTimeout: form.elements.idleTimeout.value.trim(),
              addressesPerMac: form.elements.addressesPerMac.value.trim(),
              comment: form.elements.comment.value.trim()
            }
          });
        });
      }
      if (form.id === 'mkVlanForm') {
        const id = form.elements.id.value.trim();
        return handleForm('mkVlanModal', '#mkVlanFormErr', '#mkVlanSaveBtn', function () {
          return api('/api/mikrotik/network/devices/' + rid + '/vlans' + (id ? '/' + encodeURIComponent(id) : ''), {
            method: id ? 'PUT' : 'POST',
            body: {
              name: form.elements.name.value.trim(),
              vlanId: Number(form.elements.vlanId.value),
              interface: form.elements.interface.value.trim(),
              comment: form.elements.comment.value.trim()
            }
          });
        });
      }
      if (form.id === 'mkBridgeForm') {
        const id = form.elements.id.value.trim();
        return handleForm('mkBridgeModal', '#mkBridgeFormErr', '#mkBridgeSaveBtn', function () {
          return api('/api/mikrotik/network/devices/' + rid + '/bridges' + (id ? '/' + encodeURIComponent(id) : ''), {
            method: id ? 'PUT' : 'POST',
            body: {
              name: form.elements.name.value.trim(),
              protocolMode: form.elements.protocolMode.value,
              pvid: Number(form.elements.pvid.value || 1),
              vlanFiltering: form.elements.vlanFiltering.checked,
              confirmVlanFiltering: Boolean(form.elements.confirmVlanFiltering && form.elements.confirmVlanFiltering.checked),
              comment: form.elements.comment.value.trim()
            }
          });
        });
      }
      function saveNetworkItem(path, payload) {
        const itemId = form.dataset.itemId;
        if (itemId) {
          for (const key of Object.keys(payload)) {
            const field = form.elements.namedItem(key);
            if (key === 'placeBefore' || field.value === field.dataset.original) delete payload[key];
          }
          if (!Object.keys(payload).length) throw new Error('No changes to save.');
          path += '/' + encodeURIComponent(itemId);
        }
        return api('/api/mikrotik/network/devices/' + rid + path, {method:itemId?'PUT':'POST', body:payload});
      }
      if (form.id === 'mkBridgePortForm') {
        return handleForm('mkBridgePortModal', '#mkBridgePortFormErr', '#mkBridgePortSaveBtn', function () {
          return saveNetworkItem('/bridge-ports', {
            bridge: form.elements.bridge.value, interface: form.elements.interface.value,
            pvid: Number(form.elements.pvid.value || 1), comment: form.elements.comment.value.trim()
          });
        });
      }
      if (form.id === 'mkFirewallForm') {
        const table = form.elements.table.value;
        return handleForm('mkFirewallModal', '#mkFwFormErr', '#mkFwSaveBtn', function () {
          const payload = {
            chain: form.elements.chain.value,
            action: form.elements.action.value,
            protocol: form.elements.protocol.value,
            srcAddress: form.elements.srcAddress.value.trim(),
            dstAddress: form.elements.dstAddress.value.trim(),
            dstPort: form.elements.dstPort.value.trim(),
            inInterface: form.elements.inInterface.value.trim(),
            outInterface: form.elements.outInterface.value.trim(),
            placeBefore: form.elements.placeBefore.value.trim(),
            comment: form.elements.comment.value.trim()
          };
          if (form.elements.toAddresses) payload.toAddresses = form.elements.toAddresses.value.trim();
          if (form.elements.toPorts) payload.toPorts = form.elements.toPorts.value.trim();
          if (form.elements.newConnectionMark) payload.newConnectionMark = form.elements.newConnectionMark.value.trim();
          if (form.elements.newPacketMark) payload.newPacketMark = form.elements.newPacketMark.value.trim();
          if (form.elements.newRoutingMark) payload.newRoutingMark = form.elements.newRoutingMark.value.trim();
          return saveNetworkItem('/firewall/' + encodeURIComponent(table), payload);
        });
      }
    });
  }

  async function openView(viewName, preferredRouterId) {
    state.currentView = viewName;
    if (typeof window.hideAdminViews === 'function') window.hideAdminViews();
    if (typeof window.removeHotspotView === 'function') window.removeHotspotView();
    if (typeof window.setPageTitleSafe === 'function') {
      window.setPageTitleSafe(viewName === 'servers' ? 'PPPoE & Hotspot Servers' : viewName === 'vlans-bridges' ? 'VLANs & Bridges' : 'Firewall & Mangle');
    }
    const dynamic = document.getElementById('dynamicPageContent');
    if (dynamic) {
      dynamic.style.display = 'block';
      dynamic.innerHTML = '<section class="admin-view p-4 text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading router configuration from DB cache…</section>';
    }
    try {
      await ensureRoutersLoaded(preferredRouterId);
      await loadRouterResources(false);
      renderCurrentView();
    } catch (err) {
      if (dynamic) dynamic.innerHTML = '<section class="admin-view p-4"><div class="alert alert-danger">' + esc(err.message || 'Unable to load MikroTik network module.') + '</div></section>';
    }
  }

  window.loadNetworkServers = function (routerId) { return openView('servers', routerId); };
  window.loadNetworkVlansBridges = function (routerId) { return openView('vlans-bridges', routerId); };
  window.loadNetworkFirewall = function (routerId) { return openView('firewall', routerId); };
})();

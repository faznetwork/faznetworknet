(function (root) {
  'use strict';

  const DEFAULT_BUCKETS = [
    { key: 'best_rx', label: 'Best RX', color: '#10b981' },
    { key: 'good_rx', label: 'Good RX', color: '#3b82f6' },
    { key: 'low_rx', label: 'Low RX', color: '#f59e0b' },
    { key: 'offline', label: 'Offline', color: '#ef4444' },
    { key: 'high_rx', label: 'High RX', color: '#8b5cf6' },
    { key: 'unknown', label: 'Unknown', color: '#94a3b8' }
  ];

  const chartInstances = new Map();
  let autoRefreshTimer = null;

  function clearAutoRefresh() {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function bucketsMeta() {
    return (root.OltSignalHealth && Array.isArray(root.OltSignalHealth.RX_BUCKETS))
      ? root.OltSignalHealth.RX_BUCKETS
      : DEFAULT_BUCKETS;
  }

  function formatRelativeTime(iso) {
    if (!iso) return 'Never fetched';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return d.toLocaleString();
  }

  function destroyCharts() {
    clearAutoRefresh();
    for (const chart of chartInstances.values()) {
      try { chart.destroy(); } catch (_) {}
    }
    chartInstances.clear();
  }

  function renderDonut(oltId, dev) {
    const canvas = document.getElementById(`oltDonut-${oltId}`);
    if (!canvas || typeof root.Chart !== 'function') return;
    const prev = chartInstances.get(String(oltId));
    if (prev) {
      try { prev.destroy(); } catch (_) {}
      chartInstances.delete(String(oltId));
    }

    const meta = bucketsMeta();
    const b = dev.buckets || {};
    const counts = meta.map((m) => Number(b[m.key] || 0));
    const total = Number(dev.total_onus || counts.reduce((s, n) => s + n, 0));
    const hasData = total > 0;

    const centerTextPlugin = {
      id: `oltCenterText-${oltId}`,
      afterDraw(chart) {
        const { ctx, chartArea } = chart;
        if (!chartArea) return;
        const cx = (chartArea.left + chartArea.right) / 2;
        const cy = (chartArea.top + chartArea.bottom) / 2;
        ctx.save();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#0f172a';
        ctx.font = '700 18px Inter, system-ui, sans-serif';
        ctx.fillText(String(total), cx, cy - 7);
        ctx.fillStyle = '#64748b';
        ctx.font = '600 10px Inter, system-ui, sans-serif';
        ctx.fillText('ONUs', cx, cy + 10);
        ctx.restore();
      }
    };

    const chart = new root.Chart(canvas.getContext('2d'), {
      type: 'doughnut',
      data: {
        labels: hasData ? meta.map((m) => m.label) : ['No ONUs'],
        datasets: [{
          data: hasData ? counts : [1],
          backgroundColor: hasData ? meta.map((m) => m.color) : ['#e2e8f0'],
          borderWidth: 2,
          borderColor: '#ffffff',
          hoverOffset: 3
        }]
      },
      options: {
        responsive: false,
        maintainAspectRatio: true,
        cutout: '68%',
        plugins: {
          legend: { display: false },
          tooltip: { enabled: hasData }
        }
      },
      plugins: [centerTextPlugin]
    });
    chartInstances.set(String(oltId), chart);
  }

  function renderCardHtml(dev) {
    const meta = bucketsMeta();
    const b = dev.buckets || {};
    const statusBadge = dev.connected
      ? '<span class="badge rounded-pill bg-success-subtle text-success border border-success-subtle"><i class="bi bi-circle-fill me-1" style="font-size:7px"></i>Connected</span>'
      : '<span class="badge rounded-pill bg-danger-subtle text-danger border border-danger-subtle"><i class="bi bi-circle-fill me-1" style="font-size:7px"></i>Offline</span>';
    const vendorBadge = dev.vendor
      ? `<span class="badge text-bg-light border text-dark">${esc(dev.vendor)}</span>`
      : '';
    const legendHtml = meta.map((m) => `
      <div class="d-flex align-items-center justify-content-between gap-2" style="font-size:12px;line-height:1.45">
        <span class="d-inline-flex align-items-center gap-1.5 text-secondary">
          <span class="rounded-circle d-inline-block" style="width:8px;height:8px;background:${m.color}"></span>
          <span>${esc(m.label)}</span>
        </span>
        <strong class="text-dark">${Number(b[m.key] || 0)}</strong>
      </div>`).join('');

    const lowCount = Number(b.low_rx || 0);
    const offCount = Number(b.offline || 0);
    const highCount = Number(b.high_rx || 0);
    const totalOnus = Number(dev.total_onus || 0);
    const issueParts = [];
    if (lowCount > 0) issueParts.push(`${lowCount} Low RX`);
    if (offCount > 0) issueParts.push(`${offCount} Offline`);
    if (highCount > 0) issueParts.push(`${highCount} High RX`);
    const verdictBadge = totalOnus === 0
      ? '<span class="badge bg-light text-muted border">Awaiting ONUs</span>'
      : issueParts.length
        ? `<span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle"><i class="bi bi-exclamation-triangle me-1"></i>${esc(issueParts.join(' · '))}</span>`
        : '<span class="badge bg-success-subtle text-success border border-success-subtle"><i class="bi bi-check-circle me-1"></i>All Healthy</span>';

    return `
      <div class="col-12 col-md-6 col-xl-4 olt-monitor-col" data-olt-card-id="${esc(dev.id)}" data-olt-search-text="${esc([dev.name, dev.ip_address, dev.vendor, dev.model, dev.router_name, dev.zone_name].filter(Boolean).join(' ').toLowerCase())}">
        <div class="card bg-white border rounded-3 shadow-sm h-100" data-olt-open-detail="${esc(dev.id)}" style="cursor:pointer">
          <div class="card-header bg-white border-bottom py-2.5 px-3 d-flex align-items-start justify-content-between gap-2">
            <div class="min-w-0">
              <div class="fw-bold text-dark text-truncate">${esc(dev.name || 'Unnamed OLT')}</div>
              <div class="small text-muted font-monospace">${esc(dev.ip_address || 'IP not set')}</div>
            </div>
            <div class="d-flex flex-wrap align-items-center justify-content-end gap-1 flex-shrink-0">
              ${vendorBadge}
              ${statusBadge}
            </div>
          </div>
          <div class="card-body py-3 px-3">
            <div class="d-flex flex-wrap gap-2 mb-3">
              <span class="badge bg-primary-subtle text-primary text-wrap"><i class="bi bi-router me-1"></i>MikroTik Router · ${esc(dev.router_name || 'Unassigned')}</span>
              ${dev.pop_name ? `<span class="badge bg-light border text-dark text-wrap"><i class="bi bi-geo-alt me-1"></i>POP · ${esc(dev.pop_name)}</span>` : ''}
              ${verdictBadge}
            </div>
            <div class="d-flex align-items-center gap-3">
              <div class="flex-shrink-0" style="width:120px;height:120px">
                <canvas id="oltDonut-${esc(dev.id)}" width="120" height="120"></canvas>
              </div>
              <div class="flex-grow-1 d-flex flex-column gap-1">
                ${legendHtml}
              </div>
            </div>
          </div>
          <div class="card-footer bg-white border-top py-2 px-3 d-flex flex-wrap align-items-center justify-content-between gap-2 small">
            <div class="text-muted">
              <span class="fw-semibold text-dark">${Number(dev.pppoe_count || 0)}</span> PPPoE
              · <span title="${esc(dev.last_fetched_at || '')}">${esc(formatRelativeTime(dev.last_fetched_at))}</span>
            </div>
            <div class="d-flex flex-wrap gap-2">
            <button type="button" class="btn btn-sm btn-outline-secondary" data-olt-open-detail="${esc(dev.id)}">System Info</button>
            <button type="button" class="btn btn-sm btn-outline-primary" data-olt-fetch="${esc(dev.id)}">
              <i class="bi bi-arrow-repeat me-1"></i>Fetch data
            </button>
            </div>
          </div>
        </div>
      </div>`;
  }

  async function renderOverview(dynamic, opts = {}) {
    const jsonFetch = opts.jsonFetch || root.jsonFetch;
    const onOpenDetail = typeof opts.onOpenDetail === 'function' ? opts.onOpenDetail : () => {};
    const onAddOlt = typeof opts.onAddOlt === 'function' ? opts.onAddOlt : () => {};
    const onOpenMikrotik = typeof opts.onOpenMikrotik === 'function' ? opts.onOpenMikrotik : () => {};
    const onAfterRender = typeof opts.onAfterRender === 'function' ? opts.onAfterRender : () => {};

    destroyCharts();
    dynamic.innerHTML = '<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading OLT overview…</div></section>';

    const loading = dynamic.firstElementChild;
    const list = async (path, key) => {
      try {
        const response = await jsonFetch(path, { timeout: 12000 });
        if (response?.success !== false && Array.isArray(response?.[key])) return response[key];
      } catch { /* Keep monitoring available when a selector cannot be loaded. */ }
      return null;
    };
    const [overviewRes, devicesRes, routers, pops, zones] = await Promise.all([
      jsonFetch('/api/olt/overview', { timeout: 12000 }),
      jsonFetch('/api/devices?type=olt', { timeout: 12000 }),
      list('/api/mikrotik/devices', 'devices'),
      list('/api/pops', 'pops'),
      list('/api/zones', 'zones')
    ]);
    if (dynamic.firstElementChild !== loading) return;
    if (devicesRes?.success === false) throw new Error(devicesRes.message || 'Unable to load OLT inventory.');
    if (overviewRes?.success === false) throw new Error(overviewRes.message || 'Unable to load OLT overview.');

    const devices = Array.isArray(overviewRes?.devices) ? overviewRes.devices : [];
    const allDevices = Array.isArray(devicesRes) ? devicesRes : (Array.isArray(devicesRes?.devices) ? devicesRes.devices : []);
    const rawOlts = allDevices.filter((d) => String(d.deviceType || '').toLowerCase() === 'olt');
    if (typeof opts.onCacheOlts === 'function') opts.onCacheOlts(rawOlts);

    function filterHtml(id, label, items, key, name) {
      const choices = new Map((items || []).map(item => [String(item.id), item[name]]));
      for (const dev of devices) {
        if (dev[key + '_id'] != null) choices.set(String(dev[key + '_id']), dev[key + '_name']);
      }
      if (choices.size < 2) return '';
      return `<select class="form-select form-select-sm w-auto mw-100" id="${id}" aria-label="Filter by ${label}">
        <option value="">All ${label}s</option>
        ${Array.from(choices, ([value, text]) => `<option value="${esc(value)}">${esc(text || value)}</option>`).join('')}
      </select>`;
    }

    dynamic.innerHTML = `
      <section class="admin-view p-3" id="oltDashboardSection">
        <div class="d-flex flex-wrap gap-2 align-items-center mb-3">
          <div class="me-auto">
            <div class="small text-primary fw-bold">FIBER OPERATIONS</div>
            <h3 class="mb-0">OLT Dashboard</h3>
          </div>
          <select id="oltAutoRefreshSelect" class="form-select form-select-sm w-auto" aria-label="Auto refresh">
            <option value="0">Auto: Off</option>
            <option value="30">Auto: 30s</option>
            <option value="60">Auto: 60s</option>
          </select>
          <button class="btn btn-outline-secondary btn-sm" id="oltRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
          <button class="btn btn-primary btn-sm" id="oltAddBtn"><i class="bi bi-plus-lg me-1"></i>Add OLT</button>
          <button class="btn btn-outline-secondary btn-sm" id="oltMikrotikBtn"><i class="bi bi-router me-1"></i>MikroTik Management</button>
        </div>
        <div id="oltOutageBannerHost" class="mb-3"></div>
        <div class="card bg-white border rounded-3 shadow-sm mb-3">
          <div class="card-body py-2.5 px-3">
            <div class="d-flex gap-2 flex-wrap">
            <div class="input-group flex-grow-1" style="flex-basis:18rem">
              <span class="input-group-text bg-white border-end-0 text-muted"><i class="bi bi-search"></i></span>
              <input id="oltGlobalSearch" type="search" class="form-control border-start-0" placeholder="Search OLT, PPPoE ID, IP or MAC..." autocomplete="off">
            </div>
            ${filterHtml('oltRouterFilter', 'router', routers, 'router', 'router_name')}
            ${filterHtml('oltZoneFilter', 'zone', zones, 'zone', 'name')}
            </div>
            <div id="oltSearchResults" class="mt-2 d-none"></div>
          </div>
        </div>
        <div class="row g-3" id="oltCardsGrid">
          ${devices.length ? devices.map(renderCardHtml).join('') : '<div class="col-12"><div class="card bg-white border rounded-3 shadow-sm"><div class="card-body text-center text-muted py-5">No OLT inventory records are registered yet.</div></div></div>'}
        </div>
        <div id="oltDetailPanel" class="mt-4 d-none"></div>
        ${opts.drawerHtml?.({routers, pops, zones}) || ''}
      </section>`;

    devices.forEach((dev) => renderDonut(dev.id, dev));

    const autoSel = document.getElementById('oltAutoRefreshSelect');
    const savedSec = Number(root.sessionStorage?.getItem('olt_auto_refresh_sec') || 0);
    if (autoSel) {
      autoSel.value = [30, 60].includes(savedSec) ? String(savedSec) : '0';
      const applyAutoRefresh = (sec) => {
        clearAutoRefresh();
        if (sec > 0) {
          autoRefreshTimer = setInterval(() => {
            if (!document.getElementById('oltDashboardSection')) {
              clearAutoRefresh();
              return;
            }
            if (typeof opts.onRefresh === 'function') opts.onRefresh();
            else renderOverview(dynamic, opts);
          }, sec * 1000);
        }
      };
      applyAutoRefresh(Number(autoSel.value || 0));
      autoSel.addEventListener('change', () => {
        const sec = Number(autoSel.value || 0);
        try { root.sessionStorage?.setItem('olt_auto_refresh_sec', String(sec)); } catch (_) {}
        applyAutoRefresh(sec);
      });
    }

    const section = document.getElementById('oltDashboardSection');
    const routerFilter = document.getElementById('oltRouterFilter');
    const zoneFilter = document.getElementById('oltZoneFilter');
    const deviceById = new Map(devices.map(d => [String(d.id), d]));
    function selected(id) {
      const dev = deviceById.get(String(id));
      return dev && (!routerFilter?.value || routerFilter.value === String(dev.router_id))
        && (!zoneFilter?.value || zoneFilter.value === String(dev.zone_id));
    }
    const searchInput = document.getElementById('oltGlobalSearch');
    const searchResultsEl = document.getElementById('oltSearchResults');
    let searchTimer = null;
    let searchSeq = 0;

    function filterCardsLocally(term, matchingOltIds) {
      const q = String(term || '').trim().toLowerCase();
      section.querySelectorAll('.olt-monitor-col').forEach((col) => {
        const id = Number(col.dataset.oltCardId);
        const text = col.dataset.oltSearchText || '';
        const show = !q || text.includes(q) || (Array.isArray(matchingOltIds) && matchingOltIds.includes(id));
        col.classList.toggle('d-none', !show || !selected(id));
      });
    }

    function applySearch() {
      const seq = ++searchSeq;
      searchResultsEl.classList.add('d-none');
      const panel = section.querySelector('#oltDetailPanel');
      if (!selected(panel.dataset.oltId)) panel.classList.add('d-none');
      const q = searchInput.value.trim();
      filterCardsLocally(q, null);
      if (searchTimer) clearTimeout(searchTimer);
      if (!q) {
        if (searchResultsEl) {
          searchResultsEl.classList.add('d-none');
          searchResultsEl.innerHTML = '';
        }
        return;
      }
      searchTimer = setTimeout(async () => {
        if (!section.isConnected) return;
        try {
          const res = await jsonFetch('/api/olt/search?q=' + encodeURIComponent(q), { timeout: 10000 });
          if (seq !== searchSeq || !section.isConnected) return;
          filterCardsLocally(q, Array.isArray(res?.olts) ? res.olts : []);
          const matches = Array.isArray(res?.matches) ? res.matches.filter(m => selected(m.olt_device_id)) : [];
          if (!matches.length) {
            searchResultsEl.innerHTML = '<div class="small text-muted py-1">No matching ONUs or PPPoE subscribers found.</div>';
            searchResultsEl.classList.remove('d-none');
            return;
          }
          searchResultsEl.innerHTML = `
            <div class="table-responsive">
              <table class="table table-sm table-hover align-middle mb-0 small">
                <thead class="table-light"><tr><th>OLT</th><th>PON / ONU</th><th>PPPoE ID</th><th>Customer</th><th>IP</th><th>ONU MAC</th><th>RX</th></tr></thead>
                <tbody>
                  ${matches.map((m) => `
                    <tr style="cursor:pointer" data-olt-search-jump="${esc(m.olt_device_id)}">
                      <td class="fw-semibold">${esc(m.olt_name || 'OLT #' + m.olt_device_id)}</td>
                      <td class="font-monospace">${esc([m.pon_port, m.onu_id].filter(Boolean).join(' / ') || '—')}</td>
                      <td>${esc(m.pppoe_username || '—')}</td>
                      <td>${esc(m.customer_name || '—')}</td>
                      <td class="font-monospace">${esc(m.ip_address || '—')}</td>
                      <td class="font-monospace">${esc(m.onu_mac || m.serial || '—')}</td>
                      <td>${m.rx_power_dbm != null ? esc(Number(m.rx_power_dbm).toFixed(1) + ' dBm') : esc(m.status || '—')}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>`;
          searchResultsEl.classList.remove('d-none');
        } catch (_) {
          if (seq !== searchSeq) return;
          searchResultsEl.textContent = 'Subscriber search unavailable. Showing local OLT matches.';
          searchResultsEl.classList.remove('d-none');
        }
      }, 300);
    }
    searchInput.addEventListener('input', applySearch);
    routerFilter?.addEventListener('change', applySearch);
    zoneFilter?.addEventListener('change', applySearch);

    section.addEventListener('click', async (ev) => {
      const fetchBtn = ev.target.closest('[data-olt-fetch]');
      if (fetchBtn) {
        const oltId = fetchBtn.dataset.oltFetch;
        const origHtml = fetchBtn.innerHTML;
        fetchBtn.disabled = true;
        fetchBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Fetching…';
        try {
          const sync = await jsonFetch(`/api/olt/${encodeURIComponent(oltId)}/sync`, { method: 'POST', timeout: 60000 });
          if (sync?.success === false) throw new Error(sync.message || 'ONU sync failed.');
          const refreshed = await jsonFetch('/api/olt/overview', { timeout: 12000 });
          const updated = (refreshed?.devices || []).find((d) => String(d.id) === String(oltId));
          const col = section.querySelector(`.olt-monitor-col[data-olt-card-id="${oltId}"]`);
          if (!section.isConnected) return;
          if (updated && col) {
            deviceById.set(String(oltId), updated);
            col.outerHTML = renderCardHtml(updated);
            renderDonut(updated.id, updated);
            applySearch();
          }
        } catch (err) {
          alert(err?.message || 'Failed to sync OLT ONUs.');
        } finally {
          fetchBtn.disabled = false;
          fetchBtn.innerHTML = origHtml;
        }
        return;
      }

      const jumpRow = ev.target.closest('[data-olt-search-jump]');
      if (jumpRow) {
        const oltId = jumpRow.dataset.oltSearchJump;
        const dev = devices.find((d) => String(d.id) === String(oltId));
        const raw = rawOlts.find((d) => String(d.id) === String(oltId));
        const merged = raw ? { ...dev, ...raw, routerName: raw.routerName || dev?.router_name || null, zoneName: raw.zoneName || dev?.zone_name || null } : dev;
        if (merged) onOpenDetail(merged);
        return;
      }

      const openTarget = ev.target.closest('[data-olt-open-detail]');
      if (openTarget) {
        const oltId = openTarget.dataset.oltOpenDetail;
        const dev = devices.find((d) => String(d.id) === String(oltId));
        const raw = rawOlts.find((d) => String(d.id) === String(oltId));
        const merged = raw ? { ...dev, ...raw, routerName: raw.routerName || dev?.router_name || null, zoneName: raw.zoneName || dev?.zone_name || null } : dev;
        if (merged) onOpenDetail(merged);
      }
    });

    document.getElementById('oltRefreshBtn')?.addEventListener('click', opts.onRefresh || (() => renderOverview(dynamic, opts)));
    document.getElementById('oltAddBtn')?.addEventListener('click', onAddOlt);
    document.getElementById('oltMikrotikBtn')?.addEventListener('click', onOpenMikrotik);

    onAfterRender({ devices, rawOlts });
  }

  root.OltMonitor = Object.freeze({
    renderOverview,
    destroyCharts
  });
})(typeof window !== 'undefined' ? window : globalThis);

        window.loadDevices = loadDevices;
        async function loadDevices(){
            purgeStuckBackdrops();
            currentCustomerTitleKey = '';
            currentPaymentTitleKey = '';
            const esc = escapeHtml;
            const mkTitleText = mt('mikrotik_management', 'MikroTik Management');
            const topTitleEl = document.getElementById('pageTitle');
            if (topTitleEl) {
                topTitleEl.setAttribute('data-key', 'mikrotik_management');
                topTitleEl.setAttribute('title', mkTitleText);
                topTitleEl.innerText = mkTitleText;
            }
            setPageTitleSafe(mkTitleText);
            hideAdminViews();
            removeHotspotView();

            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            if (!dynamic.querySelector('#devicesAddBtn')) dynamic.innerHTML = '<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>' + esc(mt('mikrotik_loading', 'Loading saved MikroTik gateways…')) + '</div></section>';

            try {
                const [routerResponse, oltOverviewRes] = await Promise.all([
                    jsonFetch('/api/mikrotik/devices'),
                    jsonFetch('/api/olt/overview').catch(() => null)
                ]);
                if (routerResponse.success === false) {
                    throw new Error(routerResponse.message || mt('mikrotik_load_failed', 'Saved MikroTik routers could not be loaded.'));
                }

                const savedRouters = Array.isArray(routerResponse.devices) ? routerResponse.devices : [];
                const oltCountByRouter = new Map();
                for (const o of (Array.isArray(oltOverviewRes?.devices) ? oltOverviewRes.devices : [])) {
                    if (o.router_id != null) {
                        const k = String(o.router_id);
                        oltCountByRouter.set(k, (oltCountByRouter.get(k) || 0) + 1);
                    }
                }
                const isActive = router => router.is_active === true || String(router.is_active).toLowerCase() === 'true';

                const buildRouterSubtitle = (router, tel) => {
                    const t = tel && typeof tel === 'object' ? tel : {};
                    const seen = new Set([String(router.router_name || '').trim().toLowerCase()]);
                    const parts = [];
                    const pushUnique = (val) => {
                        const s = String(val || '').trim();
                        if (!s) return;
                        const k = s.toLowerCase();
                        if (seen.has(k)) return;
                        seen.add(k);
                        parts.push(s);
                    };
                    pushUnique(t.identity || router.identity);
                    pushUnique(t.boardName || router.board_model);
                    const ver = String(t.version || router.ros_version || '').trim();
                    if (ver) pushUnique(ver.startsWith('v') || /^RouterOS/i.test(ver) ? ver : ('RouterOS v' + ver));
                    const endpoint = (router.host ? String(router.host).trim() : '') + (router.api_port ? ':' + String(router.api_port) : '');
                    if (endpoint) parts.push(endpoint);
                    return parts.join(' · ');
                };

                const renderMetricTiles = (router, tel, offlineFlag) => {
                    const t = tel && typeof tel === 'object' ? tel : {};
                    const rid = esc(router.id);
                    const cpu = t.cpu_load != null ? Number(t.cpu_load) : (t.cpuLoad != null ? Number(t.cpuLoad) : (!tel && router.cpu_load != null ? Number(router.cpu_load) : null));
                    const memPct = t.memory_percent != null ? Number(t.memory_percent) : (t.memoryUsagePercent != null ? Number(t.memoryUsagePercent) : null);
                    const memUsed = t.memory_used_mb != null ? Number(t.memory_used_mb) : (t.usedMemoryMb != null ? Number(t.usedMemoryMb) : null);
                    const memTotal = t.memory_total_mb != null ? Number(t.memory_total_mb) : (t.totalMemoryMb != null ? Number(t.totalMemoryMb) : null);
                    const uptime = t.uptime || '—';
                    const pppoeCount = t.pppoe_active != null ? Number(t.pppoe_active) : (t.activePppoeSessions != null ? Number(t.activePppoeSessions) : null);
                    const hsCount = t.hotspot_active != null ? Number(t.hotspot_active) : (t.activeHotspotSessions != null ? Number(t.activeHotspotSessions) : null);
                    const rxMbps = t.rx_mbps != null ? Number(t.rx_mbps) : null;
                    const txMbps = t.tx_mbps != null ? Number(t.tx_mbps) : null;
                    const ifaceLabel = t.selected_iface || 'Auto WAN';
                    const synced = t.checked_at || t.checkedAt || router.telemetry_cached_at || router.last_synced;
                    const stale = offlineFlag || !synced || Date.now()-Date.parse(synced)>300000;
                    const syncBadge = offlineFlag
                        ? '<span class="badge rounded-pill text-bg-warning" data-mk-sync-badge="' + rid + '">Offline (Cached)</span>'
                        : (!stale && (t.checked_at || t.checkedAt)
                            ? '<span class="badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle" data-mk-sync-badge="' + rid + '"><span class="mk-noc-live-dot"></span>Live</span>'
                            : (router.resource_cached_at
                                ? '<span class="badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle" data-mk-sync-badge="' + rid + '"><i class="bi bi-check2-circle me-1"></i>Synced</span>'
                                : '<span class="badge rounded-pill text-bg-light border text-secondary" data-mk-sync-badge="' + rid + '">Not synced</span>'));

                    const cpuBarClass = cpu != null ? (cpu >= 80 ? 'bg-danger' : cpu >= 55 ? 'bg-warning' : 'bg-success') : 'bg-secondary';
                    const ramBarClass = memPct != null ? (memPct >= 85 ? 'bg-danger' : memPct >= 65 ? 'bg-warning' : 'bg-primary') : 'bg-secondary';

                    return '<div class="row row-cols-2 row-cols-md-3 row-cols-xl-5 g-3 mk-metrics-grid">' +
                        '<div class="col"><div class="mk-metric-tile">' +
                            '<div class="mk-metric-label"><i class="bi bi-cpu me-1 text-success"></i>CPU Load</div>' +
                            '<div class="mk-metric-value" data-mk-cpu="' + rid + '">' + (cpu != null ? cpu + '%' : '—') + '</div>' +
                            '<div class="progress mt-2" style="height:6px;border-radius:999px"><div data-mk-cpu-bar="' + rid + '" class="progress-bar ' + cpuBarClass + '" style="width:' + (cpu != null ? Math.min(100, Math.max(0, cpu)) : 0) + '%"></div></div>' +
                        '</div></div>' +
                        '<div class="col"><div class="mk-metric-tile">' +
                            '<div class="mk-metric-label"><i class="bi bi-memory me-1 text-primary"></i>Memory (RAM)</div>' +
                            '<div class="d-flex align-items-baseline justify-content-between gap-2 mk-ram-row"><div class="mk-metric-value" data-mk-ram="' + rid + '">' + (memPct != null ? memPct + '%' : '—') + '</div><div class="small text-muted mk-ram-mb" data-mk-ram-mb="' + rid + '">' + (memTotal && memUsed != null ? (memUsed + ' / ' + memTotal + ' MB') : '') + '</div></div>' +
                            '<div class="progress mt-2" style="height:6px;border-radius:999px"><div data-mk-ram-bar="' + rid + '" class="progress-bar ' + ramBarClass + '" style="width:' + (memPct != null ? Math.min(100, Math.max(0, memPct)) : 0) + '%"></div></div>' +
                        '</div></div>' +
                        '<div class="col"><div class="mk-metric-tile" data-router-bandwidth="' + rid + '">' +
                            '<div class="d-flex align-items-center justify-content-between gap-1"><div class="mk-metric-label"><i class="bi bi-speedometer2 me-1 text-success"></i>Bandwidth</div><span class="small font-monospace text-muted text-truncate mk-bw-iface" style="max-width:90px" data-mk-iface-label="' + rid + '">' + esc(ifaceLabel) + '</span></div>' +
                            '<div class="d-flex flex-column gap-1 mt-1 font-monospace">' +
                                '<div class="fw-bold mk-bw-rate" style="color:#059669;font-size:.95rem" data-mk-rx="' + rid + '">↓ ' + (rxMbps != null ? rxMbps.toFixed(2) + ' Mbps' : '—') + '</div>' +
                                '<div class="fw-bold mk-bw-rate" style="color:#2563eb;font-size:.95rem" data-mk-tx="' + rid + '">↑ ' + (txMbps != null ? txMbps.toFixed(2) + ' Mbps' : '—') + '</div>' +
                            '</div>' +
                        '</div></div>' +
                        '<div class="col"><div class="mk-metric-tile">' +
                            '<div class="mk-metric-label"><i class="bi bi-people me-1 text-info"></i>Active Sessions</div>' +
                            '<div class="d-flex flex-wrap gap-2 mt-2">' +
                                '<span class="badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle px-2 py-1">PPPoE: <strong data-mk-pppoe="' + rid + '">' + (pppoeCount != null ? pppoeCount : '—') + '</strong></span>' +
                                '<span class="badge rounded-pill text-bg-primary-subtle text-primary-emphasis border border-primary-subtle px-2 py-1">Hotspot: <strong data-mk-hotspot="' + rid + '">' + (hsCount != null ? hsCount : '—') + '</strong></span>' +
                            '</div>' +
                        '</div></div>' +
                        '<div class="col mk-metric-col-uptime"><div class="mk-metric-tile mk-metric-tile-uptime">' +
                            '<div class="mk-metric-label"><i class="bi bi-clock-history me-1 text-secondary"></i>Uptime &amp; Status</div>' +
                            '<div class="fw-bold text-dark mt-1 mk-uptime-value" style="font-size:1.05rem" data-mk-uptime="' + rid + '">' + esc(uptime) + '</div>' +
                            '<div class="mt-2 mk-uptime-badge">' + syncBadge + '</div>' +
                            '<small class="text-muted" data-mk-time="' + rid + '">' + (stale?'Stale':'Updated') + ' &middot; ' + (synced ? esc(new Date(synced).toLocaleString()) : 'Unavailable') + '</small>' +
                        '</div></div>' +
                    '</div>';
                };

                const routerCardsHtml = savedRouters.map(router => {
                    const active = isActive(router);
                    const savedStatus = String(router.status || '').toLowerCase();
                    const statusLabel = savedStatus === 'online' ? mt('mikrotik_last_online', 'Online') : savedStatus === 'auth_failed' ? mt('mikrotik_auth_failed', 'Auth failed') : savedStatus === 'offline' ? mt('mikrotik_unreachable', 'Offline') : mt('mikrotik_not_tested', 'Not tested');
                    const statusClass = savedStatus === 'online' ? 'text-bg-success' : savedStatus === 'auth_failed' ? 'text-bg-warning' : savedStatus === 'offline' ? 'text-bg-danger' : 'text-bg-secondary';
                    const roleBadge = active
                        ? '<span class="badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle"><i class="bi bi-broadcast-pin me-1"></i>' + esc(mt('mikrotik_primary', 'Primary')) + '</span>'
                        : '<span class="badge rounded-pill text-bg-light text-secondary border"><i class="bi bi-hdd-network me-1"></i>' + esc(mt('mikrotik_standby', 'Standby')) + '</span>';
                    const setPrimaryMenuItem = active
                        ? ''
                        : '<li><button type="button" class="dropdown-item" data-router-activate="' + esc(router.id) + '"><i class="bi bi-broadcast-pin me-2 text-success"></i>' + esc(mt('mikrotik_activate', 'Set as Primary')) + '</button></li>';
                    const deleteMenuItem = active
                        ? '<li><button type="button" class="dropdown-item text-danger disabled" data-router-delete="' + esc(router.id) + '" disabled title="Activate another router or deactivate this gateway first" aria-label="Cannot delete active gateway"><i class="bi bi-trash3 me-2"></i>' + esc(mt('mikrotik_delete', 'Delete Router')) + '</button></li>'
                        : '<li><button type="button" class="dropdown-item text-danger" data-router-delete="' + esc(router.id) + '"><i class="bi bi-trash3 me-2"></i>' + esc(mt('mikrotik_delete', 'Delete Router')) + '</button></li>';

                    const linkedOlts = oltCountByRouter.get(String(router.id)) || 0;
                    const oltCountBadge = '<span class="badge rounded-pill bg-primary-subtle text-primary border border-primary-subtle"><i class="bi bi-diagram-3 me-1"></i>' + linkedOlts + ' OLT' + (linkedOlts === 1 ? '' : 's') + '</span>';

                    return '<article class="mk-router-card mb-3" data-router-card="' + esc(router.id) + '" aria-label="' + esc(mt('mikrotik_col_router', 'Router')) + ': ' + esc(router.router_name) + '">' +
                        '<div class="mk-router-card-head">' +
                            '<div class="d-flex align-items-start gap-3 min-w-0 mk-router-head-main">' +
                                '<div class="mk-router-icon flex-shrink-0"><i class="bi bi-router-fill"></i></div>' +
                                '<div class="min-w-0">' +
                                    '<div class="d-flex flex-wrap align-items-center gap-2">' +
                                        '<h4 class="h5 fw-bold mb-0 text-dark">' + esc(router.router_name) + '</h4>' +
                                        roleBadge +
                                        oltCountBadge +
                                        '<span data-router-status aria-label="' + esc(mt('mikrotik_col_status', 'Status')) + '" class="badge rounded-pill ' + statusClass + '">' + esc(statusLabel) + '</span>' +
                                    '</div>' +
                                    '<div class="small text-muted mt-1 text-break" data-router-subtitle="' + esc(router.id) + '">' + esc(buildRouterSubtitle(router, router.telemetry_json)) + '</div>' +
                                '</div>' +
                            '</div>' +
                            '<div class="d-flex flex-wrap align-items-center gap-2 flex-shrink-0 mk-router-actions" aria-label="' + esc(mt('mikrotik_col_actions', 'Actions')) + '">' +
                                '<select class="form-select form-select-sm mk-router-iface-select" data-router-iface="' + esc(router.id) + '" aria-label="Select interface for ' + esc(router.router_name) + '"><option value="">Auto WAN</option></select>' +
                                '<a class="btn btn-dark btn-sm px-3 fw-semibold mk-router-manage-btn" href="/admin/network/servers?routerId=' + encodeURIComponent(router.id) + '" title="Manage PPPoE, Hotspot, VLANs, Bridges &amp; Firewall"><i class="bi bi-sliders me-1"></i>Manage</a>' +
                                '<button type="button" class="btn btn-outline-secondary btn-sm px-3 mk-router-refresh-btn" data-router-refresh-live="' + esc(router.id) + '" title="Refresh live CPU, RAM, Uptime, Sessions &amp; Sync"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
                                '<div class="mk-menu-wrap position-relative">' +
                                    '<button type="button" class="btn btn-outline-secondary btn-sm mk-more-btn" data-router-menu-toggle="' + esc(router.id) + '" aria-haspopup="menu" aria-expanded="false" aria-label="More router actions"><i class="bi bi-three-dots-vertical"></i></button>' +
                                    '<ul class="dropdown-menu dropdown-menu-end shadow-sm mk-more-menu" role="menu" data-router-menu="' + esc(router.id) + '">' +
                                        '<li><button type="button" class="dropdown-item" data-router-discover="' + esc(router.id) + '"><i class="bi bi-diagram-3 me-2 text-success"></i><span data-key="mikrotik_discovery">MikroTik Discovery</span></button></li>' +
                                        '<li><button type="button" class="dropdown-item" data-router-sync="' + esc(router.id) + '"><i class="bi bi-arrow-repeat me-2 text-primary"></i>Sync Resources</button></li>' +
                                        '<li><button type="button" class="dropdown-item" data-router-dr-sync="' + esc(router.id) + '"><i class="bi bi-cloud-upload me-2 text-success"></i>Sync from Panel (DR)</button></li>' +
                                        '<li><button type="button" class="dropdown-item" data-router-backups="' + esc(router.id) + '"><i class="bi bi-cloud-download me-2 text-dark"></i>' + esc(mt('mikrotik_backups', 'Backups')) + '</button></li>' +
                                        '<li><button type="button" class="dropdown-item" data-router-test="' + esc(router.id) + '" aria-busy="false"><i class="bi bi-plug me-2 text-info"></i>' + esc(mt('mikrotik_test', 'Test Connection')) + '</button></li>' +
                                        '<li><button type="button" class="dropdown-item" data-router-edit="' + esc(router.id) + '"><i class="bi bi-pencil-square me-2 text-secondary"></i>' + esc(mt('mikrotik_edit', 'Edit Router')) + '</button></li>' +
                                        setPrimaryMenuItem +
                                        '<li><hr class="dropdown-divider"></li>' +
                                        deleteMenuItem +
                                    '</ul>' +
                                '</div>' +
                            '</div>' +
                        '</div>' +
                        '<div class="mk-router-card-body" data-router-telemetry="' + esc(router.id) + '">' +
                            renderMetricTiles(router, router.telemetry_json, false) +
                        '</div>' +
                    '</article>';
                }).join('');

                const cardStyles =
                    '<style id="mkRouterCardsCss">' +
                    '.mk-router-card{background:#fff;border:1px solid #e5e7eb;border-radius:16px;box-shadow:0 1px 3px rgba(15,23,42,.05);transition:border-color .15s,box-shadow .15s}' +
                    '.mk-router-card:hover{border-color:#d1d5db;box-shadow:0 6px 18px rgba(15,23,42,.06)}' +
                    '.mk-router-card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;padding:18px 22px;border-bottom:1px solid #eef0ee}' +
                    '.mk-router-card-body{padding:18px 22px}' +
                    '.mk-router-icon{width:44px;height:44px;border-radius:12px;background:#ecfdf5;color:#059669;display:inline-flex;align-items:center;justify-content:center;font-size:1.25rem}' +
                    '.mk-router-iface-select{width:auto;min-width:130px}' +
                    '.mk-metric-tile{background:var(--faz-surface-subtle,#f9fafb);border:1px solid #e5e7eb;border-radius:12px;padding:13px 15px;height:100%}' +
                    '.mk-metric-label{font-size:11.5px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#64748b}' +
                    '.mk-metric-value{font-size:1.35rem;font-weight:700;color:#0f172a;line-height:1.25;margin-top:4px}' +
                    '.mk-more-btn{width:32px;height:31px;padding:0;display:inline-flex;align-items:center;justify-content:center}' +
                    '.mk-more-menu{min-width:210px;border-radius:12px;border:1px solid #e5e7eb;padding:6px;z-index:1060}' +
                    '.mk-more-menu.show{display:block;position:absolute;right:0;top:calc(100% + 6px)}' +
                    '.mk-more-menu .dropdown-item{border-radius:8px;padding:7px 11px;font-size:13px}' +
                    '@media (max-width:768px){' +
                        '.mk-router-card-head{padding:12px 14px;gap:10px;align-items:stretch}' +
                        '.mk-router-head-main{width:100%;min-width:0;gap:10px !important}' +
                        '.mk-router-icon{width:38px;height:38px;border-radius:10px;font-size:1.1rem}' +
                        '.mk-router-card-head h4{font-size:1rem}' +
                        '.mk-router-actions{width:100%;min-width:0;flex-shrink:1 !important;gap:6px !important}' +
                        '.mk-router-iface-select{flex:1 1 0%;width:0;min-width:0;max-width:100%;text-overflow:ellipsis}' +
                        '.mk-router-manage-btn,.mk-router-refresh-btn{flex-shrink:0;padding:.25rem .6rem !important;white-space:nowrap}' +
                        '.mk-menu-wrap{flex-shrink:0}' +
                        '.mk-router-card-body{padding:12px 14px}' +
                        '.mk-metrics-grid{display:grid !important;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px !important;margin:0 !important;--bs-gutter-x:0;--bs-gutter-y:0}' +
                        '.mk-metrics-grid>.col{width:100% !important;max-width:100% !important;padding:0 !important;margin:0 !important}' +
                        '.mk-metric-tile{padding:10px 12px;border-radius:10px}' +
                        '.mk-metric-label{font-size:10.5px}' +
                        '.mk-metric-value{font-size:1.15rem;margin-top:2px}' +
                        '.mk-ram-row{flex-direction:column !important;align-items:flex-start !important;gap:2px !important}' +
                        '.mk-ram-mb{font-size:11px !important;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}' +
                        '.mk-bw-iface{display:none !important}' +
                        '.mk-bw-rate{font-size:.85rem !important;line-height:1.25;white-space:nowrap}' +
                        '.mk-metric-col-uptime{grid-column:1 / -1}' +
                        '.mk-metric-tile-uptime{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;height:auto}' +
                        '.mk-metric-tile-uptime .mk-metric-label{flex-shrink:0}' +
                        '.mk-metric-tile-uptime .mk-uptime-value{margin-top:0 !important;font-size:.88rem !important;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}' +
                        '.mk-metric-tile-uptime .mk-uptime-badge{margin-top:0 !important;flex-shrink:0}' +
                    '}' +
                    '@media (max-width:339.98px){' +
                        '.mk-router-iface-select{flex:1 1 100%;width:100%}' +
                    '}' +
                    '</style>';

                dynamic.innerHTML =
                    '<section class="admin-view p-3">' +
                        cardStyles +
                        '<div class="d-flex flex-wrap align-items-center gap-2 mb-3">' +
                            '<div class="me-auto"><div class="small text-success fw-bold">' + esc(mt('mikrotik_core_ops', 'CORE SYSTEM / NETWORK OPERATIONS')) + '</div><h3 class="mb-1">' + esc(mt('mikrotik_management', 'MikroTik Management')) + '</h3><div class="text-muted">' + esc(mt('mikrotik_manage_sub', 'Manage saved RouterOS connections and the single active core gateway.')) + '</div></div>' +
                            '<button class="btn btn-dark" id="devicesAddBtn" type="button"><i class="bi bi-router me-1"></i>' + esc(mt('mikrotik_add_router', 'Add Router')) + '</button>' +
                        '</div>' +
                        '<div class="row g-3 mb-4" aria-label="MikroTik gateway summary">' +
                            '<div class="col-12 col-md-4"><article class="card border shadow-sm h-100 rounded-4"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-primary-subtle text-primary p-3"><i class="bi bi-hdd-network fs-4"></i></div><div><div class="small text-muted">' + esc(mt('mikrotik_saved_routers', 'Saved routers')) + '</div><div class="h4 fw-bold mb-0">' + savedRouters.length + '</div><div class="small text-muted">' + esc(mt('mikrotik_configured_gateways', 'Configured RouterOS gateways')) + '</div></div></div></article></div>' +
                            '<div class="col-12 col-md-4"><article class="card border shadow-sm h-100 rounded-4"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-success-subtle text-success p-3"><i class="bi bi-router fs-4"></i></div><div class="text-truncate"><div class="small text-muted">' + esc(mt('mikrotik_active_gateway', 'Active gateway')) + '</div><div class="fs-6 fw-bold text-truncate">' + esc(savedRouters.find(isActive)?.router_name || mt('mikrotik_not_selected', 'Not selected')) + '</div><div class="small text-muted">' + esc(mt('mikrotik_primary_route', 'Primary route')) + '</div></div></div></article></div>' +
                            '<div class="col-12 col-md-4"><article class="card border shadow-sm h-100 rounded-4"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-warning-subtle text-warning-emphasis p-3"><i class="bi bi-arrow-left-right fs-4"></i></div><div><div class="small text-muted">' + esc(mt('mikrotik_standby_routers', 'Standby routers')) + '</div><div class="h4 fw-bold mb-0">' + savedRouters.filter(router => !isActive(router)).length + '</div><div class="small text-muted">' + esc(mt('mikrotik_failover', 'Available for failover')) + '</div></div></div></article></div>' +
                        '</div>' +
                        '<div id="routerLifecycleHost" class="mb-3">' +
                            '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">' +
                                '<div><h5 class="fw-bold mb-0">' + esc(mt('mikrotik_saved_gateways', 'Saved MikroTik Gateways')) + '</h5><span class="small text-muted">' + esc(mt('mikrotik_one_active_note', 'Exactly one router should be Active.')) + '</span></div>' +
                                '<button type="button" id="mkGlobalLiveToggle" class="btn btn-sm btn-dark"><i class="bi bi-broadcast me-1"></i>Live: ON</button>' +
                            '</div>' +
                            '<div id="routerLifecycleFeedback" class="mb-2" role="status" aria-live="polite"></div>' +
                            (routerCardsHtml || '<div class="mk-router-card p-5 text-center text-muted">' + esc(mt('mikrotik_none_saved', 'No saved MikroTik routers. Add a router and complete a successful connection test before saving.')) + '</div>') +
                        '</div>' +
                        '<div id="mikrotikDiscoveryPanel" class="d-none"></div>' +
                        '<div id="mikrotikBackupsPanel" class="d-none mt-3"></div>' +
                    '</section>';

                const lifecyclePanel = dynamic.querySelector('#routerLifecycleHost');
                if (typeof window.initMikrotikLiveCardsPolling === 'function') {
                    window.initMikrotikLiveCardsPolling(savedRouters);
                }
                const feedback = dynamic.querySelector('#routerLifecycleFeedback');
                const showFeedback = (message, kind) => {
                    if (!feedback) return;
                    feedback.className = 'mb-2 small text-' + (kind === 'success' ? 'success' : kind === 'danger' ? 'danger' : 'secondary');
                    feedback.textContent = message || '';
                };

                const closeAllRouterMenus = () => {
                    if (!lifecyclePanel) return;
                    lifecyclePanel.querySelectorAll('.mk-more-menu.show').forEach(menu => menu.classList.remove('show'));
                    lifecyclePanel.querySelectorAll('[data-router-menu-toggle][aria-expanded="true"]').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
                };
                if (window._mkRouterMenuDocClick) document.removeEventListener('click', window._mkRouterMenuDocClick);
                if (window._mkRouterMenuDocKey) document.removeEventListener('keydown', window._mkRouterMenuDocKey);
                window._mkRouterMenuDocClick = (ev) => {
                    if (!ev.target.closest('.mk-menu-wrap')) closeAllRouterMenus();
                };
                window._mkRouterMenuDocKey = (ev) => {
                    if (ev.key === 'Escape') closeAllRouterMenus();
                };
                document.addEventListener('click', window._mkRouterMenuDocClick);
                document.addEventListener('keydown', window._mkRouterMenuDocKey);

                // Non-blocking background live telemetry hydrate for the Primary router (short 15s TTL on server).
                const primaryRouter = savedRouters.find(isActive);
                if (primaryRouter && lifecyclePanel) {
                    const cachedAt = primaryRouter.telemetry_cached_at ? new Date(primaryRouter.telemetry_cached_at).getTime() : 0;
                    const hasTelemetry = primaryRouter.telemetry_json && Object.keys(primaryRouter.telemetry_json).length > 0;
                    if (!hasTelemetry || !cachedAt || (Date.now() - cachedAt > 60000)) {
                        jsonFetch('/api/mikrotik/devices/' + encodeURIComponent(primaryRouter.id) + '/telemetry', { timeout: 15000, silent: true }).then(data => {
                            if (!data || data.success === false) return;
                            const cell = lifecyclePanel.querySelector('[data-router-telemetry="' + primaryRouter.id + '"]');
                            if (cell && data.telemetry) cell.innerHTML = renderMetricTiles(data.router || primaryRouter, data.telemetry, Boolean(data.offline));
                            const sub = lifecyclePanel.querySelector('[data-router-subtitle="' + primaryRouter.id + '"]');
                            if (sub && data.telemetry) sub.textContent = buildRouterSubtitle(data.router || primaryRouter, data.telemetry);
                        }).catch(() => {});
                    }
                }

                document.getElementById('devicesAddBtn')?.addEventListener('click', () => {
                    const form = document.getElementById('mikrotikAddRouterForm');
                    if (form) {
                        delete form.dataset.routerId;
                        delete form.dataset.vpnClientId;
                        form.reset();
                        form.querySelectorAll('input').forEach(input => input.dispatchEvent(new Event('input', { bubbles: true })));
                        const title = document.getElementById('mikrotikAddRouterTitle');
                        if (title) title.textContent = 'Add MikroTik Router';
                        const password = document.getElementById('routerDevicePassword');
                        if (password) {
                            password.required = true;
                            password.placeholder = 'RouterOS API password';
                        }
                    }
                    const modal = document.getElementById('mikrotikAddRouterModal');
                    if (modal && window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modal).show();
                    else if (modal) showFeedback('The router editor could not open because the modal runtime is unavailable. Reload the page and try again.', 'danger');
                });

                if (window._mkDiscoveryTimer) { clearInterval(window._mkDiscoveryTimer); window._mkDiscoveryTimer = null; }
                let discoveryActiveRouter = null;
                let discoveryActiveTab = 'interfaces';
                let discoveryAutoRefresh = false;

                const fmtBps = bps => {
                    if (bps == null) return "Unavailable";
                    const n = Number(bps) || 0;
                    if (n >= 1e9) return (n / 1e9).toFixed(2) + ' Gbps';
                    if (n >= 1e6) return (n / 1e6).toFixed(2) + ' Mbps';
                    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' Kbps';
                    return n + ' bps';
                };
                const fmtBytes = bytes => {
                    const n = Number(bytes) || 0;
                    if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
                    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
                    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
                    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
                    return n + ' B';
                };

                const renderMikrotikDiscovery = (router, d) => {
                    const panel = document.getElementById('mikrotikDiscoveryPanel');
                    if (!panel) return;
                    const sys = d.system || {};
                    const flow = d.flow || {};
                    const inp = flow.input || {};
                    const core = flow.core || {};
                    const out = flow.output || {};
                    const ifaces = Array.isArray(d.interfaces) ? d.interfaces : [];
                    const bridges = Array.isArray(d.bridges) ? d.bridges : [];
                    const vlans = Array.isArray(d.vlans) ? d.vlans : [];
                    const routes = Array.isArray(d.routes) ? d.routes : [];
                    const svcs = d.services || {};

                    const wanCards = (inp.wanInterfaces || []).length
                        ? inp.wanInterfaces.map(w =>
                            '<div class="p-2 rounded-3 border bg-white mb-2">' +
                            '<div class="d-flex align-items-center justify-content-between gap-2">' +
                            '<span class="fw-bold text-dark"><i class="bi bi-globe2 text-primary me-1"></i>' + esc(w.name) + '</span>' +
                            '<span class="badge ' + (w.running ? 'text-bg-success' : 'text-bg-danger') + '">' + (w.running ? 'UP' : 'DOWN') + '</span>' +
                            '</div>' +
                            '<div class="small text-muted mt-1">' + esc(w.type.toUpperCase()) + (w.ips && w.ips.length ? ' · <code>' + esc(w.ips.join(', ')) + '</code>' : '') + '</div>' +
                            '<div class="d-flex justify-content-between small mt-1"><span class="text-success fw-semibold">↓ ' + esc(fmtBps(w.rxBps)) + '</span><span class="text-primary fw-semibold">↑ ' + esc(fmtBps(w.txBps)) + '</span></div>' +
                            '</div>'
                          ).join('')
                        : '<div class="small text-muted p-2 border rounded-3 bg-white">No WAN/Input interface detected from default routes or WAN interface lists.</div>';

                    const gwHtml = (inp.defaultRoutes || []).length
                        ? '<div class="mt-2 pt-2 border-top"><div class="small fw-semibold text-secondary mb-1">Default Gateways (0.0.0.0/0)</div>' +
                          inp.defaultRoutes.map(r => '<div class="small d-flex justify-content-between gap-2"><code>' + esc(r.gateway || '—') + (r.gatewayInterface ? ' via ' + esc(r.gatewayInterface) : '') + '</code><span class="badge ' + (r.active ? 'text-bg-success' : 'text-bg-secondary') + '">' + (r.active ? 'Active' : 'Standby') + '</span></div>').join('') +
                          '</div>'
                        : '';

                    const coreBridgesHtml = (core.bridges || []).length
                        ? core.bridges.map(b => '<span class="badge text-bg-light border me-1 mb-1"><i class="bi bi-diagram-2 me-1 text-success"></i>' + esc(b.name) + ' (' + Number(b.portCount || 0) + ' ports)</span>').join('')
                        : '<span class="small text-muted">No bridges</span>';

                    const coreVlansHtml = (core.vlans || []).length
                        ? core.vlans.slice(0, 8).map(v => '<span class="badge text-bg-light border me-1 mb-1"><i class="bi bi-tags me-1 text-primary"></i>VLAN ' + esc(v.vlanId) + ' · ' + esc(v.name) + '</span>').join('') + (core.vlans.length > 8 ? '<span class="small text-muted">+' + (core.vlans.length - 8) + ' more</span>' : '')
                        : '<span class="small text-muted">No VLANs</span>';

                    const outServicesHtml =
                        '<div class="row g-2 mb-2">' +
                        '<div class="col-6"><div class="p-2 rounded-3 border bg-white"><div class="small text-muted">PPPoE Servers</div><div class="fw-bold text-dark">' + Number(out.pppoe?.serverCount || 0) + ' <span class="badge text-bg-success ms-1">' + Number(out.pppoe?.activeSessions || 0) + ' online</span></div></div></div>' +
                        '<div class="col-6"><div class="p-2 rounded-3 border bg-white"><div class="small text-muted">Hotspot Servers</div><div class="fw-bold text-dark">' + Number(out.hotspot?.serverCount || 0) + ' <span class="badge text-bg-primary ms-1">' + Number(out.hotspot?.activeSessions || 0) + ' active</span></div></div></div>' +
                        '<div class="col-6"><div class="p-2 rounded-3 border bg-white"><div class="small text-muted">DHCP Servers</div><div class="fw-bold text-dark">' + Number(out.dhcp?.serverCount || 0) + '</div></div></div>' +
                        '<div class="col-6"><div class="p-2 rounded-3 border bg-white"><div class="small text-muted">VPN Tunnels</div><div class="fw-bold text-dark">' + Number(out.vpn?.tunnelCount || 0) + (out.vpn?.activeSessions ? ' <span class="badge text-bg-info ms-1">' + Number(out.vpn.activeSessions) + ' live</span>' : '') + '</div></div></div>' +
                        '</div>';

                    const outLanHtml = (out.lanInterfaces || []).length
                        ? '<div class="mt-2 pt-2 border-top"><div class="small fw-semibold text-secondary mb-1">Active Downstream / LAN Ports</div>' +
                          out.lanInterfaces.slice(0, 5).map(l => '<div class="small d-flex justify-content-between align-items-center gap-2 py-1 border-bottom"><span><strong>' + esc(l.name) + '</strong>' + (l.services && l.services.length ? ' <span class="text-muted">(' + esc(l.services.join(', ')) + ')</span>' : '') + '</span><span class="text-nowrap text-muted">↓ ' + esc(fmtBps(l.rxBps)) + ' · ↑ ' + esc(fmtBps(l.txBps)) + '</span></div>').join('') +
                          '</div>'
                        : '';

                    const roleBadge = role => role === 'wan'
                        ? '<span class="badge text-bg-primary">WAN / Input</span>'
                        : role === 'lan'
                            ? '<span class="badge text-bg-success">LAN / Output</span>'
                            : role === 'vpn'
                                ? '<span class="badge text-bg-info">VPN Tunnel</span>'
                                : '<span class="badge text-bg-secondary">Other</span>';

                    const ifaceRows = ifaces.map(i =>
                        '<tr>' +
                        '<td><strong>' + esc(i.name) + '</strong>' + (i.comment ? '<div class="small text-muted">' + esc(i.comment) + '</div>' : '') + '</td>' +
                        '<td><span class="badge text-bg-light border">' + esc(i.type) + '</span></td>' +
                        '<td>' + (i.disabled ? '<span class="badge text-bg-secondary">Disabled</span>' : (i.running ? '<span class="badge text-bg-success">Up</span>' : '<span class="badge text-bg-danger">Down</span>')) + '</td>' +
                        '<td>' + roleBadge(i.role) + (i.parentBridge ? '<div class="small text-muted">in ' + esc(i.parentBridge) + '</div>' : '') + '</td>' +
                        '<td class="small">' + (i.ips && i.ips.length ? i.ips.map(ip => '<code>' + esc(ip) + '</code>').join('<br>') : '<span class="text-muted">—</span>') + '</td>' +
                        '<td class="text-nowrap small"><span class="text-success fw-semibold">↓ ' + esc(fmtBps(i.rxBps)) + '</span><br><span class="text-primary">↑ ' + esc(fmtBps(i.txBps)) + '</span></td>' +
                        '<td class="text-nowrap small text-muted">↓ ' + esc(fmtBytes(i.rxBytes)) + '<br>↑ ' + esc(fmtBytes(i.txBytes)) + '</td>' +
                        '</tr>'
                    ).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">No interfaces returned.</td></tr>';

                    const bridgeRows = bridges.map(b =>
                        '<tr>' +
                        '<td><strong>' + esc(b.name) + '</strong><div class="small text-muted">' + esc(b.protocolMode.toUpperCase()) + (b.vlanFiltering ? ' · VLAN Filtering ON' : '') + '</div></td>' +
                        '<td>' + (b.ports.length ? b.ports.map(p => '<span class="badge text-bg-light border me-1 mb-1">' + esc(p.interface) + (p.pvid > 1 ? ' (PVID ' + p.pvid + ')' : '') + '</span>').join('') : '<span class="text-muted">No member ports</span>') + '</td>' +
                        '<td class="small">' + (b.ips.length ? b.ips.map(ip => '<code>' + esc(ip) + '</code>').join('<br>') : '<span class="text-muted">—</span>') + '</td>' +
                        '<td class="small">' + (b.services.length ? b.services.map(s => '<span class="badge text-bg-success me-1">' + esc(s) + '</span>').join('') : '<span class="text-muted">—</span>') + '</td>' +
                        '</tr>'
                    ).join('') || '<tr><td colspan="4" class="text-center text-muted py-3">No bridges configured on this router.</td></tr>';

                    const vlanRows = vlans.map(v =>
                        '<tr>' +
                        '<td><span class="badge text-bg-primary">VLAN ' + esc(v.vlanId) + '</span></td>' +
                        '<td><strong>' + esc(v.name) + '</strong>' + (v.comment ? '<div class="small text-muted">' + esc(v.comment) + '</div>' : '') + '</td>' +
                        '<td><code>' + esc(v.parentInterface || '—') + '</code></td>' +
                        '<td class="small">' + (v.ips.length ? v.ips.map(ip => '<code>' + esc(ip) + '</code>').join('<br>') : '<span class="text-muted">—</span>') + '</td>' +
                        '<td class="small">' + (v.services.length ? v.services.map(s => '<span class="badge text-bg-success me-1">' + esc(s) + '</span>').join('') : '<span class="text-muted">—</span>') + '</td>' +
                        '</tr>'
                    ).join('') || '<tr><td colspan="5" class="text-center text-muted py-3">No VLAN interfaces configured on this router.</td></tr>';

                    const pppoeRows = (svcs.pppoeServers || []).map(s => '<tr><td><strong>' + esc(s.serviceName) + '</strong></td><td><code>' + esc(s.interface) + '</code></td><td>' + esc(s.defaultProfile) + '</td><td>' + (s.disabled ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success">Enabled</span>') + '</td></tr>').join('') || '<tr><td colspan="4" class="text-center text-muted py-2">No PPPoE servers.</td></tr>';
                    const hotspotRows = (svcs.hotspotServers || []).map(h => '<tr><td><strong>' + esc(h.name) + '</strong></td><td><code>' + esc(h.interface) + '</code></td><td>' + esc(h.addressPool || '—') + '</td><td>' + (h.disabled ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success">Enabled</span>') + '</td></tr>').join('') || '<tr><td colspan="4" class="text-center text-muted py-2">No Hotspot servers.</td></tr>';
                    const dhcpRows = (svcs.dhcpServers || []).map(h => '<tr><td><strong>' + esc(h.name) + '</strong></td><td><code>' + esc(h.interface) + '</code></td><td>' + esc(h.addressPool || '—') + '</td><td>' + esc(h.leaseTime || '—') + '</td></tr>').join('') || '<tr><td colspan="4" class="text-center text-muted py-2">No DHCP servers.</td></tr>';
                    const routeRows = routes.slice(0, 30).map(r => '<tr><td><code>' + esc(r.dstAddress) + '</code>' + (r.isDefault ? ' <span class="badge text-bg-primary">Default</span>' : '') + '</td><td><code>' + esc(r.gateway || '—') + '</code></td><td>' + esc(r.gatewayInterface || '—') + '</td><td>' + esc(r.distance) + '</td><td>' + (r.active ? '<span class="badge text-bg-success">Active</span>' : '<span class="badge text-bg-secondary">Inactive</span>') + '</td></tr>').join('') || '<tr><td colspan="5" class="text-center text-muted py-2">No routes found.</td></tr>';

                    panel.classList.remove('d-none');
                    panel.innerHTML =
                        '<div class="card border shadow-sm rounded-4 mb-4">' +
                            '<div class="card-header bg-white py-3 d-flex flex-wrap align-items-center justify-content-between gap-2">' +
                                '<div>' +
                                    '<div class="small text-success fw-bold text-uppercase">DIGITAL NETWORK FLOW &amp; A-TO-Z ROUTER DISCOVERY (READ-ONLY)</div>' +
                                    '<h4 class="h5 fw-bold mb-0">' + esc(router.router_name || sys.identity) + ' <span class="small fw-normal text-muted">(' + esc(router.host) + ':' + esc(router.api_port) + ')</span></h4>' +
                                    '<div class="small text-muted">' + esc(sys.boardName) + ' · RouterOS ' + esc(sys.version) + ' · Uptime: ' + esc(sys.uptime) + '</div>' +
                                '</div>' +
                                '<div class="d-flex flex-wrap align-items-center gap-2">' +
                                    '<div class="form-check form-switch mb-0 me-1"><input class="form-check-input" type="checkbox" id="mkDiscoveryAutoRefresh"' + (discoveryAutoRefresh ? ' checked' : '') + '><label class="form-check-label small fw-semibold" for="mkDiscoveryAutoRefresh">Auto-Refresh (10s)</label></div>' +
                                    '<button type="button" class="btn btn-sm btn-outline-success" id="mkDiscoveryRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh Now</button>' +
                                    '<button type="button" class="btn btn-sm btn-outline-secondary" id="mkDiscoveryCloseBtn"><i class="bi bi-x-lg"></i></button>' +
                                '</div>' +
                            '</div>' +
                            '<div class="card-body p-3 p-md-4">' +
                                '<div class="row g-3 align-items-stretch mb-4">' +
                                    '<div class="col-12 col-lg-4">' +
                                        '<div class="h-100 p-3 rounded-4 border bg-light">' +
                                            '<div class="d-flex align-items-center justify-content-between mb-2"><span class="badge text-bg-primary">1. INPUT / WAN</span><span class="small fw-bold text-dark">↓ ' + esc(fmtBps(inp.totalRxBps)) + ' · ↑ ' + esc(fmtBps(inp.totalTxBps)) + '</span></div>' +
                                            wanCards + gwHtml +
                                        '</div>' +
                                    '</div>' +
                                    '<div class="col-12 col-lg-4">' +
                                        '<div class="h-100 p-3 rounded-4 border bg-white">' +
                                            '<div class="d-flex align-items-center justify-content-between mb-2"><span class="badge text-bg-dark">2. ROUTER CORE &amp; VLANs</span><span class="small text-muted">' + esc(sys.identity) + '</span></div>' +
                                            '<div class="small mb-2"><div class="d-flex justify-content-between"><span>CPU Load</span><strong>' + (sys.cpuLoad == null ? 'Unavailable' : Number(sys.cpuLoad)+'%') + '</strong></div><div class="progress" style="height:6px"><div class="progress-bar ' + (sys.cpuLoad > 80 ? 'bg-danger' : 'bg-success') + '" style="width:' + Math.min(100, Number(sys.cpuLoad || 0)) + '%"></div></div></div>' +
                                            '<div class="small mb-3"><div class="d-flex justify-content-between"><span>Memory (' + (sys.usedMemoryMb ?? '-') + '/' + (sys.totalMemoryMb ?? '-') + ' MB)</span><strong>' + (sys.memoryUsagePercent == null ? 'Unavailable' : Number(sys.memoryUsagePercent)+'%') + '</strong></div><div class="progress" style="height:6px"><div class="progress-bar ' + (sys.memoryUsagePercent > 85 ? 'bg-warning' : 'bg-primary') + '" style="width:' + Math.min(100, Number(sys.memoryUsagePercent || 0)) + '%"></div></div></div>' +
                                            '<div class="mb-2"><div class="small fw-semibold text-secondary mb-1">Bridges (' + Number(core.bridgeCount || 0) + ')</div>' + coreBridgesHtml + '</div>' +
                                            '<div><div class="small fw-semibold text-secondary mb-1">VLANs (' + Number(core.vlanCount || 0) + ') · Subnets (' + Number(core.subnetCount || 0) + ')</div>' + coreVlansHtml + '</div>' +
                                        '</div>' +
                                    '</div>' +
                                    '<div class="col-12 col-lg-4">' +
                                        '<div class="h-100 p-3 rounded-4 border bg-light">' +
                                            '<div class="d-flex align-items-center justify-content-between mb-2"><span class="badge text-bg-success">3. OUTPUT / SERVICES &amp; LAN</span><span class="small fw-bold text-dark">↓ ' + esc(fmtBps(out.totalRxBps)) + '</span></div>' +
                                            outServicesHtml + outLanHtml +
                                        '</div>' +
                                    '</div>' +
                                '</div>' +
                                '<ul class="nav nav-tabs mb-3" role="tablist">' +
                                    '<li class="nav-item"><button type="button" class="nav-link ' + (discoveryActiveTab === 'interfaces' ? 'active fw-semibold' : '') + '" data-mk-tab="interfaces"><i class="bi bi-ethernet me-1"></i>Interfaces &amp; Live I/O (' + ifaces.length + ')</button></li>' +
                                    '<li class="nav-item"><button type="button" class="nav-link ' + (discoveryActiveTab === 'bridges' ? 'active fw-semibold' : '') + '" data-mk-tab="bridges"><i class="bi bi-diagram-2 me-1"></i>Bridges &amp; VLANs (' + (bridges.length + vlans.length) + ')</button></li>' +
                                    '<li class="nav-item"><button type="button" class="nav-link ' + (discoveryActiveTab === 'services' ? 'active fw-semibold' : '') + '" data-mk-tab="services"><i class="bi bi-hdd-rack me-1"></i>Servers &amp; Routing</button></li>' +
                                '</ul>' +
                                '<div data-mk-pane="interfaces" class="' + (discoveryActiveTab === 'interfaces' ? '' : 'd-none') + '"><div class="table-responsive border rounded-3"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Interface</th><th>Type</th><th>Link</th><th>Role</th><th>IP Subnet(s)</th><th>Live Rate</th><th>Total Traffic</th></tr></thead><tbody>' + ifaceRows + '</tbody></table></div></div>' +
                                '<div data-mk-pane="bridges" class="' + (discoveryActiveTab === 'bridges' ? '' : 'd-none') + '">' +
                                    '<h6 class="fw-bold mb-2">Bridge Port Mapping</h6><div class="table-responsive border rounded-3 mb-3"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Bridge</th><th>Member Ports</th><th>IP Subnet(s)</th><th>Bound Services</th></tr></thead><tbody>' + bridgeRows + '</tbody></table></div>' +
                                    '<h6 class="fw-bold mb-2">VLAN Mapping</h6><div class="table-responsive border rounded-3"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>VLAN ID</th><th>Name</th><th>Parent Port</th><th>IP Subnet(s)</th><th>Bound Services</th></tr></thead><tbody>' + vlanRows + '</tbody></table></div>' +
                                '</div>' +
                                '<div data-mk-pane="services" class="' + (discoveryActiveTab === 'services' ? '' : 'd-none') + '">' +
                                    '<div class="row g-3 mb-3">' +
                                        '<div class="col-12 col-lg-4"><h6 class="fw-bold mb-2">PPPoE Servers (' + Number(svcs.activePppoeCount || 0) + ' online)</h6><div class="table-responsive border rounded-3"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Service</th><th>Interface</th><th>Profile</th><th>State</th></tr></thead><tbody>' + pppoeRows + '</tbody></table></div></div>' +
                                        '<div class="col-12 col-lg-4"><h6 class="fw-bold mb-2">Hotspot Servers (' + Number(svcs.hotspotActiveCount || 0) + ' active)</h6><div class="table-responsive border rounded-3"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Name</th><th>Interface</th><th>Pool</th><th>State</th></tr></thead><tbody>' + hotspotRows + '</tbody></table></div></div>' +
                                        '<div class="col-12 col-lg-4"><h6 class="fw-bold mb-2">DHCP Servers</h6><div class="table-responsive border rounded-3"><table class="table table-sm mb-0"><thead class="table-light"><tr><th>Name</th><th>Interface</th><th>Pool</th><th>Lease</th></tr></thead><tbody>' + dhcpRows + '</tbody></table></div></div>' +
                                    '</div>' +
                                    '<h6 class="fw-bold mb-2">Active Routes &amp; Default Gateways</h6><div class="table-responsive border rounded-3"><table class="table table-sm table-hover mb-0"><thead class="table-light"><tr><th>Destination</th><th>Gateway</th><th>Interface</th><th>Dist</th><th>State</th></tr></thead><tbody>' + routeRows + '</tbody></table></div>' +
                                '</div>' +
                            '</div>' +
                        '</div>';

                    panel.querySelectorAll('[data-mk-tab]').forEach(btn => btn.addEventListener('click', () => {
                        discoveryActiveTab = btn.dataset.mkTab;
                        panel.querySelectorAll('[data-mk-tab]').forEach(b => b.classList.toggle('active', b === btn));
                        panel.querySelectorAll('[data-mk-tab]').forEach(b => b.classList.toggle('fw-semibold', b === btn));
                        panel.querySelectorAll('[data-mk-pane]').forEach(p => p.classList.toggle('d-none', p.dataset.mkPane !== discoveryActiveTab));
                    }));
                    panel.querySelector('#mkDiscoveryRefreshBtn')?.addEventListener('click', () => { if (discoveryActiveRouter) openMikrotikDiscovery(discoveryActiveRouter, true); });
                    panel.querySelector('#mkDiscoveryCloseBtn')?.addEventListener('click', () => {
                        discoveryActiveRouter = null;
                        discoveryAutoRefresh = false;
                        if (window._mkDiscoveryTimer) { clearInterval(window._mkDiscoveryTimer); window._mkDiscoveryTimer = null; }
                        panel.classList.add('d-none');
                        panel.innerHTML = '';
                    });
                    panel.querySelector('#mkDiscoveryAutoRefresh')?.addEventListener('change', ev => {
                        discoveryAutoRefresh = Boolean(ev.target.checked);
                        if (window._mkDiscoveryTimer) { clearInterval(window._mkDiscoveryTimer); window._mkDiscoveryTimer = null; }
                        if (discoveryAutoRefresh && discoveryActiveRouter) {
                            window._mkDiscoveryTimer = setInterval(() => {
                                if (!document.getElementById('mikrotikDiscoveryPanel') || !discoveryActiveRouter) {
                                    clearInterval(window._mkDiscoveryTimer); window._mkDiscoveryTimer = null; return;
                                }
                                openMikrotikDiscovery(discoveryActiveRouter, true);
                            }, 10000);
                        }
                    });
                };

                const openMikrotikDiscovery = async (router, silent = false) => {
                    discoveryActiveRouter = router;
                    const panel = document.getElementById('mikrotikDiscoveryPanel');
                    if (!panel) return;
                    if (!silent) {
                        panel.classList.remove('d-none');
                        panel.innerHTML = '<div class="card border shadow-sm rounded-4 mb-4"><div class="card-body py-4 text-center text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Discovering live interfaces, VLANs, bridges, routes, and services on <strong>' + esc(router.router_name) + '</strong>…</div></div>';
                        panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }
                    try {
                        const data = await jsonFetch('/api/mikrotik/devices/' + encodeURIComponent(router.id) + '/discovery');
                        if (!data || data.success === false || !data.discovery) throw new Error(data?.message || 'Discovery returned no data.');
                        renderMikrotikDiscovery(data.router || router, data.discovery);
                    } catch (err) {
                        panel.classList.remove('d-none');
                        panel.innerHTML = '<div class="alert alert-danger d-flex justify-content-between align-items-center"><span><i class="bi bi-exclamation-triangle me-2"></i><strong>MikroTik Discovery failed:</strong> ' + esc(err.message || 'Unable to query router.') + '</span><button type="button" class="btn btn-sm btn-outline-danger" id="mkDiscoveryRetryBtn">Retry</button></div>';
                        panel.querySelector('#mkDiscoveryRetryBtn')?.addEventListener('click', () => openMikrotikDiscovery(router, false));
                    }
                };

                lifecyclePanel?.addEventListener('click', async event => {
                    const menuToggle = event.target.closest('[data-router-menu-toggle]');
                    if (menuToggle) {
                        event.stopPropagation();
                        const id = menuToggle.dataset.routerMenuToggle;
                        const menu = lifecyclePanel.querySelector('[data-router-menu="' + id + '"]');
                        const willOpen = menu && !menu.classList.contains('show');
                        closeAllRouterMenus();
                        if (menu && willOpen) {
                            menu.classList.add('show');
                            menuToggle.setAttribute('aria-expanded', 'true');
                        }
                        return;
                    }
                    if (event.target.closest('.mk-more-menu .dropdown-item')) closeAllRouterMenus();

                    const refreshLiveBtn = event.target.closest('[data-router-refresh-live]');
                    if (refreshLiveBtn) {
                        const router = savedRouters.find(item => String(item.id) === String(refreshLiveBtn.dataset.routerRefreshLive));
                        if (!router) return;
                        const run = async () => {
                            const data = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(router.id) + '/telemetry/refresh', { method: 'POST', timeout: 30000 });
                            const cell = lifecyclePanel.querySelector('[data-router-telemetry="' + router.id + '"]');
                            if (cell && data.telemetry) cell.innerHTML = renderMetricTiles(data.router || router, data.telemetry, Boolean(data.offline));
                            const sub = lifecyclePanel.querySelector('[data-router-subtitle="' + router.id + '"]');
                            if (sub && data.telemetry) sub.textContent = buildRouterSubtitle(data.router || router, data.telemetry);
                            const badge = refreshLiveBtn.closest('[data-router-card]')?.querySelector('[data-router-status]');
                            if (badge) {
                                badge.className = 'badge rounded-pill ' + (data.offline ? 'text-bg-danger' : 'text-bg-success');
                                badge.textContent = data.offline ? 'Offline' : 'Online';
                            }
                            showFeedback(data.offline ? (data.warning || 'Router unreachable; showing cached telemetry.') : ('Live telemetry refreshed for ' + router.router_name + '.'), data.offline ? 'danger' : 'success');
                        };
                        try {
                            if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(refreshLiveBtn, run, { busyLabel: 'Refreshing…' });
                            else await run();
                        } catch (err) {
                            showFeedback(err.message || 'Telemetry refresh failed.', 'danger');
                        }
                        return;
                    }
                    const syncBtn = event.target.closest('[data-router-sync]');
                    if (syncBtn) {
                        const router = savedRouters.find(item => String(item.id) === String(syncBtn.dataset.routerSync));
                        if (!router) return;
                        const run = async () => {
                            const data = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(router.id) + '/sync-resources', { method: 'POST', timeout: 35000 });
                            showFeedback(data.message || ('Resources synced for ' + router.router_name + '.'), 'success');
                        };
                        try {
                            if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(syncBtn, run, { busyLabel: 'Syncing…' });
                            else await run();
                        } catch (err) {
                            showFeedback(err.message || 'Resource sync failed.', 'danger');
                        }
                        return;
                    }
                    const discoverButton = event.target.closest('[data-router-discover]');
                    if (discoverButton) {
                        const router = savedRouters.find(item => String(item.id) === String(discoverButton.dataset.routerDiscover));
                        if (!router) { showFeedback('Router is no longer in this list. Refresh and try again.', 'danger'); return; }
                        await openMikrotikDiscovery(router, false);
                        return;
                    }
                    const editButton = event.target.closest('[data-router-edit]');
                    if (editButton) {
                        const router = savedRouters.find(item => String(item.id) === String(editButton.dataset.routerEdit));
                        if (!router) {
                            showFeedback('The selected router is no longer in the current list. Refresh and try again.', 'danger');
                            return;
                        }
                        const form = document.getElementById('mikrotikAddRouterForm');
                        const modal = document.getElementById('mikrotikAddRouterModal');
                        if (!form || !modal || !window.bootstrap?.Modal) {
                            showFeedback('The router editor is unavailable. Reload the page and try again.', 'danger');
                            return;
                        }
                        form.reset();
                        form.dataset.routerId = String(router.id);
                        form.dataset.vpnClientId = String(router.vpn_client_id ?? "");
                        form.elements.router_name.value = router.router_name || '';
                        form.elements.host.value = router.host || '';
                        form.elements.api_port.value = String(router.api_port || '');
                        form.elements.username.value = router.username || '';
                        form.elements.password.value = '';
                        form.elements.password.required = false;
                        form.elements.use_ssl.checked = router.use_ssl ?? Number(router.api_port) === 8729;
                        form.elements.password.placeholder = 'Leave blank to keep the password for this endpoint';
                        form.elements.timeout.value = String(Math.min(Number(router.timeout_ms) || 30000, 30000));
                        if (form.elements.public_access_host) form.elements.public_access_host.value = router.public_access_host || '';
                        if (form.elements.temp_forward_port_range) form.elements.temp_forward_port_range.value = router.temp_forward_port_range || '';
                        form.querySelectorAll('input').forEach(input => input.dispatchEvent(new Event('input', { bubbles: true })));
                        const title = document.getElementById('mikrotikAddRouterTitle');
                        if (title) title.textContent = 'Edit MikroTik Router';
                        const routerSaveBtn = document.getElementById('routerDeviceSaveBtn');
                        if (routerSaveBtn && routerSaveBtn._fazDirtySaveApi) {
                            routerSaveBtn._fazDirtySaveApi.setMode('edit');
                            routerSaveBtn._fazDirtySaveApi.refreshBaseline();
                        }
                        window.bootstrap.Modal.getOrCreateInstance(modal).show();
                        return;
                    }

                    const testButton = event.target.closest('[data-router-test]');
                    if (testButton) {
                        const router = savedRouters.find(item => String(item.id) === String(testButton.dataset.routerTest));
                        if (!router) {
                            showFeedback('Router is no longer in this list. Refresh and try again.', 'danger');
                            return;
                        }
                        const run = async () => {
                            const badge = testButton.closest('[data-router-card]')?.querySelector('[data-router-status]');
                            if (badge) { badge.className = 'badge rounded-pill text-bg-warning'; badge.textContent = 'Testing…'; }
                            showFeedback('Checking ' + (router.router_name || 'MikroTik') + ' connection…', 'secondary');
                            const controller = new AbortController();
                            const timeoutId = setTimeout(() => controller.abort(), 120000);
                            try {
                                const response = await fetch('/api/mikrotik/devices/' + encodeURIComponent(router.id) + '/test-connection', {
                                    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal
                                });
                                const body = await response.json().catch(() => ({ message: 'The server returned an invalid response.' }));
                                if (response.ok && body.success === true) {
                                    if (badge) { badge.className = 'badge rounded-pill text-bg-success'; badge.textContent = 'Online · just now'; }
                                    showFeedback(body.message || 'Router connection verified successfully.', 'success');
                                } else {
                                    const authFailure = body.status === 'auth_failed';
                                    if (badge) { badge.className = 'badge rounded-pill ' + (authFailure ? 'text-bg-warning' : 'text-bg-danger'); badge.textContent = authFailure ? 'Auth failed' : 'Unreachable'; }
                                    showFeedback(body.message || 'Router connection could not be verified.', 'danger');
                                }
                            } catch (error) {
                                if (badge) { badge.className = 'badge rounded-pill text-bg-danger'; badge.textContent = 'Unreachable'; }
                                showFeedback(error?.name === 'AbortError' ? 'Connection test timed out. Retry when the router endpoint is reachable.' : (error?.message || 'Connection test failed.'), 'danger');
                            } finally {
                                clearTimeout(timeoutId);
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(testButton, run, { busyLabel: 'Testing…' });
                        else await run();
                        return;
                    }

                    const deleteButton = event.target.closest('[data-router-delete]');
                    if (deleteButton) {
                        const target = savedRouters.find(item => String(item.id) === String(deleteButton.dataset.routerDelete));
                        if (!target) { showFeedback('Router is no longer in this list. Refresh and try again.', 'danger'); return; }
                        if (isActive(target)) { showFeedback('The active gateway cannot be deleted. Activate another router or deactivate this gateway first.', 'danger'); return; }
                        if (!window.confirm('Remove standby router "' + String(target.router_name || 'MikroTik') + '"? The router configuration record will be deleted.')) return;
                        const run = async () => {
                            try {
                                const response = await fetch('/api/mikrotik/devices/' + encodeURIComponent(target.id), {
                                    method: 'DELETE', credentials: 'same-origin', cache: 'no-store'
                                });
                                const body = await response.json().catch(() => ({ message: 'The server returned an invalid response.' }));
                                if (!response.ok || body.success !== true) throw new Error(body.message || 'Router could not be removed.');
                                await loadDevices();
                                const feedbackAfterRefresh = document.getElementById('routerLifecycleFeedback');
                                if (feedbackAfterRefresh) {
                                    feedbackAfterRefresh.className = 'px-3 pt-3 small text-success';
                                    feedbackAfterRefresh.textContent = body.message || 'Standby router removed.';
                                }
                            } catch (error) {
                                showFeedback(error.message || 'Router could not be removed.', 'danger');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(deleteButton, run, { busyLabel: 'Removing…' });
                        else await run();
                        return;
                    }

                    const drSyncBtn = event.target.closest('[data-router-dr-sync]');
                    if (drSyncBtn) {
                        const target = savedRouters.find(item => String(item.id) === String(drSyncBtn.dataset.routerDrSync));
                        if (!target) return;
                        let modalEl = document.getElementById('mkDrSyncModal');
                        if (!modalEl) {
                            document.body.insertAdjacentHTML('beforeend',
                                '<div class="modal fade" id="mkDrSyncModal" tabindex="-1" aria-hidden="true">' +
                                    '<div class="modal-dialog modal-xl modal-dialog-centered modal-dialog-scrollable">' +
                                        '<div class="modal-content border-0 shadow">' +
                                            '<div class="modal-header">' +
                                                '<div><h5 class="modal-title fw-bold mb-0"><i class="bi bi-cloud-upload text-success me-2"></i>Sync from Panel — Disaster Recovery Push</h5><div class="small text-muted" id="mkDrSyncRouterSub"></div></div>' +
                                                '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>' +
                                            '</div>' +
                                            '<div class="modal-body" id="mkDrSyncBody"></div>' +
                                            '<div class="modal-footer">' +
                                                '<button type="button" class="btn btn-outline-secondary" id="mkDrSyncRePreviewBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh Dry-Run</button>' +
                                                '<button type="button" class="btn btn-light border" data-bs-dismiss="modal">Close</button>' +
                                                '<button type="button" class="btn btn-dark fw-semibold" id="mkDrSyncApplyBtn" disabled><i class="bi bi-check2-circle me-1"></i>Apply Selected Phases</button>' +
                                            '</div>' +
                                        '</div>' +
                                    '</div>' +
                                '</div>'
                            );
                            modalEl = document.getElementById('mkDrSyncModal');
                        }
                        const subEl = modalEl.querySelector('#mkDrSyncRouterSub');
                        const bodyEl = modalEl.querySelector('#mkDrSyncBody');
                        const applyBtn = modalEl.querySelector('#mkDrSyncApplyBtn');
                        const rePreviewBtn = modalEl.querySelector('#mkDrSyncRePreviewBtn');
                        if (subEl) subEl.textContent = (target.router_name || 'MikroTik') + ' (' + target.host + ':' + target.api_port + ') · Step 1: Mandatory Dry-Run Preview';
                        if (window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modalEl).show();

                        const renderPreview = (data) => {
                            const phases = Array.isArray(data.phases) ? data.phases : [];
                            const notices = Array.isArray(data.notices) ? data.notices : [];
                            const prot = Array.isArray(data.protectedInterfaces) ? data.protectedInterfaces : [];
                            const totals = data.totals || { create: 0, update: 0, skip: 0, blocked: 0 };

                            const rowsHtml = phases.map(ph => {
                                const c = ph.counts || { create: 0, update: 0, skip: 0, blocked: 0 };
                                const itemDetails = (ph.items || []).filter(i => i.action !== 'SKIP').slice(0, 12).map(i => {
                                    const badge = i.action === 'CREATE' ? 'text-bg-success' : i.action === 'UPDATE' ? 'text-bg-primary' : i.action === 'NEEDS_MAPPING' ? 'text-bg-warning' : 'text-bg-danger';
                                    return '<div class="small py-1 border-top d-flex align-items-center justify-content-between gap-2"><span><span class="badge ' + badge + ' me-1">' + esc(i.action) + '</span><code>' + esc(i.key) + '</code></span><span class="text-muted text-end">' + esc(i.reason || '') + '</span></div>';
                                }).join('');
                                return '<div class="border rounded-3 p-3 mb-2 bg-white">' +
                                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2">' +
                                        '<div class="form-check m-0">' +
                                            '<input class="form-check-input mk-dr-phase-chk" type="checkbox" id="mkDrPhase_' + esc(ph.id) + '" value="' + esc(ph.id) + '"' + (ph.selected ? ' checked' : '') + '>' +
                                            '<label class="form-check-label fw-semibold" for="mkDrPhase_' + esc(ph.id) + '">Phase ' + Number(ph.order) + ': ' + esc(ph.label) + ' <span class="text-muted fw-normal small">(' + esc(ph.path) + ')</span></label>' +
                                        '</div>' +
                                        '<div class="d-flex flex-wrap gap-1">' +
                                            (c.create ? '<span class="badge text-bg-success">Create: ' + c.create + '</span>' : '') +
                                            (c.update ? '<span class="badge text-bg-primary">Update: ' + c.update + '</span>' : '') +
                                            '<span class="badge text-bg-light border text-secondary">Skip: ' + c.skip + '</span>' +
                                            (c.blocked ? '<span class="badge text-bg-warning">Blocked / Needs Map: ' + c.blocked + '</span>' : '') +
                                        '</div>' +
                                    '</div>' +
                                    (itemDetails ? '<div class="mt-2">' + itemDetails + '</div>' : '') +
                                '</div>';
                            }).join('');

                            bodyEl.innerHTML =
                                '<div class="alert alert-light border small mb-3">' +
                                    '<div class="fw-semibold text-dark mb-1"><i class="bi bi-shield-check text-success me-1"></i>Safety &amp; Scope Protection</div>' +
                                    notices.map(n => '<div>• ' + esc(n) + '</div>').join('') +
                                    (prot.length ? '<div class="mt-1"><strong>Protected WAN/VPN Interfaces:</strong> ' + prot.map(i => '<code class="me-1">' + esc(i) + '</code>').join('') + '</div>' : '') +
                                '</div>' +
                                '<div class="d-flex flex-wrap gap-2 mb-3">' +
                                    '<span class="badge rounded-pill text-bg-success px-3 py-2">Create: ' + Number(totals.create || 0) + '</span>' +
                                    '<span class="badge rounded-pill text-bg-primary px-3 py-2">Update: ' + Number(totals.update || 0) + '</span>' +
                                    '<span class="badge rounded-pill text-bg-light border text-secondary px-3 py-2">Already Match (Skip): ' + Number(totals.skip || 0) + '</span>' +
                                    '<span class="badge rounded-pill text-bg-warning px-3 py-2">Blocked / Needs Mapping: ' + Number(totals.blocked || 0) + '</span>' +
                                '</div>' +
                                '<div id="mkDrSyncResultArea"></div>' +
                                rowsHtml;
                            if (applyBtn) applyBtn.disabled = (Number(totals.create || 0) + Number(totals.update || 0)) === 0;
                        };

                        const runPreview = async () => {
                            if (applyBtn) applyBtn.disabled = true;
                            bodyEl.innerHTML = '<div class="py-4 text-center text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Comparing Panel DB &amp; cached topology against live router <strong>' + esc(target.router_name) + '</strong> (strictly read-only)…</div>';
                            try {
                                const data = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/sync-from-panel/preview', {
                                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', timeout: 45000
                                });
                                renderPreview(data);
                            } catch (err) {
                                bodyEl.innerHTML = '<div class="alert alert-danger mb-0"><i class="bi bi-exclamation-triangle me-2"></i>' + esc(err.message || 'Dry-run preview failed.') + '</div>';
                            }
                        };

                        rePreviewBtn.onclick = () => runPreview();
                        applyBtn.onclick = () => {
                            const selected = Array.from(bodyEl.querySelectorAll('.mk-dr-phase-chk:checked')).map(el => el.value);
                            if (!selected.length) {
                                const resArea = bodyEl.querySelector('#mkDrSyncResultArea');
                                if (resArea) resArea.innerHTML = '<div class="alert alert-warning py-2 small">Select at least one phase to apply.</div>';
                                return;
                            }
                            const runApply = async () => {
                                const resArea = bodyEl.querySelector('#mkDrSyncResultArea');
                                if (resArea) resArea.innerHTML = '<div class="alert alert-info py-2 small"><span class="spinner-border spinner-border-sm me-2"></span>Applying selected phases in dependency order…</div>';
                                try {
                                    const out = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/sync-from-panel/apply', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ phases: selected }),
                                        timeout: 120000
                                    });
                                    const phaseLog = (out.phases || []).filter(p => !p.skippedPhase && (p.applied || p.failed)).map(p =>
                                        '<div class="small py-1 border-top"><strong>Phase ' + p.order + ' (' + esc(p.label) + '):</strong> <span class="text-success">' + p.applied + ' applied</span>' + (p.failed ? ', <span class="text-danger">' + p.failed + ' failed</span>' : '') + '</div>'
                                    ).join('');
                                    if (resArea) {
                                        resArea.innerHTML = '<div class="alert ' + (out.totalFailed ? 'alert-warning' : 'alert-success') + ' py-2 mb-3">' +
                                            '<div class="fw-semibold">' + esc(out.message || 'Sync from Panel finished.') + '</div>' +
                                            phaseLog +
                                        '</div>';
                                    }
                                    showFeedback(out.message || 'Sync from Panel finished.', out.totalFailed ? 'danger' : 'success');
                                } catch (err) {
                                    if (resArea) resArea.innerHTML = '<div class="alert alert-danger py-2 small">' + esc(err.message || 'Sync from Panel failed.') + '</div>';
                                }
                            };
                            if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(applyBtn, runApply, { busyLabel: 'Applying…' });
                            return runApply();
                        };
                        await runPreview();
                        return;
                    }

                    const backupsBtn = event.target.closest('[data-router-backups]');
                    if (backupsBtn) {
                        const target = savedRouters.find(item => String(item.id) === String(backupsBtn.dataset.routerBackups));
                        if (!target) return;
                        const panel = document.getElementById('mikrotikBackupsPanel');
                        if (!panel) return;
                        const loadRouterBackups = async () => {
                            panel.classList.remove('d-none');
                            panel.innerHTML = '<div class="card border-0 shadow-sm"><div class="card-body py-3 text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>' + esc(mt('mikrotik_backups_loading', 'Loading encrypted backups for')) + ' <strong>' + esc(target.router_name) + '</strong>…</div></div>';
                            try {
                                const res = await jsonFetch('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/backups');
                                if (!res || res.success === false) throw new Error(res?.message || 'Unable to load backups');
                                const list = Array.isArray(res.backups) ? res.backups : [];
                                panel.innerHTML = '<div class="card border-0 shadow-sm rounded-4">' +
                                    '<div class="card-header bg-white py-3 d-flex flex-wrap align-items-center gap-2">' +
                                        '<div><strong><i class="bi bi-shield-lock text-success me-1"></i>' + esc(mt('mikrotik_backups_title', 'Encrypted Config & Binary Backups')) + ' — ' + esc(target.router_name) + '</strong><div class="small text-muted">' + esc(mt('mikrotik_backups_sub', 'AES-256-GCM encrypted at rest · .backup = exact same model restore; .rsc = portable across any MikroTik model')) + '</div></div>' +
                                        '<div class="ms-auto d-flex flex-wrap align-items-center gap-2">' +
                                            '<select id="mkBackupFormatSelect" class="form-select form-select-sm" style="width:auto" aria-label="Backup format">' +
                                                '<option value="rsc">Script (.rsc)</option>' +
                                                '<option value="backup">Binary (.backup)</option>' +
                                                '<option value="both" selected>Both (.rsc + .backup)</option>' +
                                            '</select>' +
                                            '<input id="mkBackupPasswordInput" type="password" class="form-control form-control-sm" style="width:180px" placeholder="Optional .backup password" autocomplete="new-password">' +
                                            '<button type="button" class="btn btn-sm btn-dark" id="mkBackupNowBtn"><i class="bi bi-cloud-arrow-up me-1"></i>' + esc(mt('mikrotik_backup_now', 'Backup Now')) + '</button>' +
                                            '<button type="button" class="btn btn-sm btn-outline-secondary" data-config-history="' + esc(target.id) + '">' + esc(mt('mikrotik_config_history', 'Config History')) + '</button>' +
                                            '<button type="button" class="btn btn-sm btn-outline-secondary" id="mkBackupsCloseBtn">' + esc(mt('mikrotik_close', 'Close')) + '</button>' +
                                        '</div>' +
                                    '</div>' +
                                    '<div id="mkBackupStatusMsg" class="px-3 pt-2 small"></div>' +
                                    '<div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>' + esc(mt('mikrotik_col_time', 'Timestamp')) + '</th><th>Format</th><th>' + esc(mt('mikrotik_col_type', 'Type')) + '</th><th>' + esc(mt('mikrotik_col_size', 'Size')) + '</th><th>' + esc(mt('mikrotik_col_status', 'Status')) + '</th><th>SHA-256</th><th>' + esc(mt('mikrotik_col_by', 'By')) + '</th><th class="text-end">' + esc(mt('mikrotik_download', 'Download')) + '</th></tr></thead><tbody>' +
                                    (list.length ? list.map(b => {
                                        const isBin = String(b.format || '').toLowerCase() === 'backup';
                                        const fmtBadge = isBin
                                            ? '<span class="badge text-bg-dark">BINARY .backup</span>'
                                            : '<span class="badge text-bg-primary">SCRIPT .rsc</span>';
                                        const ext = isBin ? '.backup' : '.rsc';
                                        return '<tr>' +
                                            '<td class="small">' + esc(b.created_at ? new Date(b.created_at).toLocaleString() : '—') + '</td>' +
                                            '<td>' + fmtBadge + '</td>' +
                                            '<td><span class="badge ' + (b.backup_type === 'scheduled' ? 'text-bg-info' : 'text-bg-secondary') + '">' + esc(b.backup_type) + '</span></td>' +
                                            '<td class="small fw-semibold">' + esc(fmtBytes(b.size_bytes || 0)) + '</td>' +
                                            '<td><span class="badge ' + (b.status === 'success' ? 'text-bg-success' : 'text-bg-danger') + '">' + esc(b.status) + '</span>' + (b.error_message ? '<div class="small text-danger">' + esc(b.error_message) + '</div>' : '') + '</td>' +
                                            '<td><code class="small">' + esc(b.sha256_hash ? String(b.sha256_hash).slice(0, 12) + '…' : '—') + '</code></td>' +
                                            '<td class="small text-muted">' + esc(b.created_by || '—') + '</td>' +
                                            '<td class="text-end">' + (b.status === 'success' ? '<a class="btn btn-sm btn-outline-primary" href="/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/backups/' + encodeURIComponent(b.id) + '/download"><i class="bi bi-download me-1"></i>Download ' + ext + '</a>' : '<span class="small text-muted">—</span>') + '</td>' +
                                        '</tr>';
                                    }).join('') : '<tr><td colspan="8" class="text-center text-muted py-4">' + esc(mt('mikrotik_no_backups', 'No backups stored yet. Click Backup Now to capture an encrypted .rsc or .backup snapshot.')) + '</td></tr>') +
                                    '</tbody></table></div></div>';
                                const fmtSelect = panel.querySelector('#mkBackupFormatSelect');
                                const passInput = panel.querySelector('#mkBackupPasswordInput');
                                if (fmtSelect && passInput) {
                                    const syncPassVisibility = () => {
                                        passInput.classList.toggle('d-none', fmtSelect.value === 'rsc');
                                    };
                                    fmtSelect.addEventListener('change', syncPassVisibility);
                                    syncPassVisibility();
                                }
                                panel.querySelector('#mkBackupsCloseBtn')?.addEventListener('click', () => panel.classList.add('d-none'));
                                panel.querySelector('#mkBackupNowBtn')?.addEventListener('click', (ev) => {
                                    const btn = ev.currentTarget;
                                    const run = async () => {
                                        const msgEl = panel.querySelector('#mkBackupStatusMsg');
                                        const format = fmtSelect ? fmtSelect.value : 'rsc';
                                        const backupPassword = passInput ? passInput.value : '';
                                        if (msgEl) { msgEl.className = 'px-3 pt-2 small text-muted'; msgEl.textContent = 'Capturing ' + (format === 'both' ? '.rsc + .backup' : '.' + format) + ' from RouterOS and encrypting…'; }
                                        try {
                                            const r = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/backup', {
                                                method: 'POST',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ format, backupPassword }),
                                                timeout: 90000
                                            });
                                            await loadRouterBackups();
                                            const m2 = panel.querySelector('#mkBackupStatusMsg');
                                            if (m2) { m2.className = 'px-3 pt-2 small ' + (r.warning ? 'text-warning' : 'text-success'); m2.textContent = r.message || mt('mikrotik_backup_created', 'Encrypted backup created successfully.'); }
                                        } catch (err) {
                                            if (msgEl) { msgEl.className = 'px-3 pt-2 small text-danger'; msgEl.textContent = err.message || mt('mikrotik_backup_failed', 'Backup failed.'); }
                                        }
                                    };
                                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, run, { busyLabel: mt('mikrotik_backing_up', 'Backing up…') });
                                    return run();
                                });
                            } catch (err) {
                                panel.innerHTML = '<div class="alert alert-danger small mb-0">' + esc(err.message || 'Unable to load backups (Super Admin required).') + '</div>';
                            }
                        };
                        await loadRouterBackups();
                        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                        return;
                    }

                    const activateButton = event.target.closest('[data-router-activate]');
                    if (!activateButton) return;
                    const target = savedRouters.find(item => String(item.id) === String(activateButton.dataset.routerActivate));
                    if (!target || isActive(target)) {
                        showFeedback('This router is already the active gateway or is no longer available. Refresh the list.', 'danger');
                        return;
                    }
                    if (!window.confirm('Are you sure you want to switch the active MikroTik gateway?')) return;

                    const originalLabel = activateButton.innerHTML;
                    lifecyclePanel.querySelectorAll('[data-router-activate]').forEach(button => { button.disabled = true; });
                    activateButton.innerHTML = '<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Switching…';
                    showFeedback('Switching the active MikroTik gateway. Please wait…', 'secondary');
                    try {
                        const response = await fetch('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/activate', {
                            method: 'POST',
                            credentials: 'same-origin',
                            headers: { 'Content-Type': 'application/json' },
                            cache: 'no-store'
                        });
                        const body = await response.json().catch(() => ({ message: 'The server returned an invalid response.' }));
                        if (!response.ok || body.success !== true) {
                            throw new Error(body.message || 'The active MikroTik gateway could not be switched.');
                        }
                        await loadDevices();
                        const refreshedFeedback = document.getElementById('routerLifecycleFeedback');
                        if (refreshedFeedback) {
                            refreshedFeedback.className = 'px-3 pt-3 small text-success';
                            refreshedFeedback.textContent = body.message || 'The active MikroTik gateway was switched successfully.';
                        }
                    } catch (error) {
                        lifecyclePanel.querySelectorAll('[data-router-activate]').forEach(button => { button.disabled = false; });
                        if (activateButton.isConnected) {
                            activateButton.innerHTML = originalLabel;
                            activateButton.disabled = false;
                        }
                        showFeedback(error.message || 'The gateway switch failed. The current gateway state has not been confirmed; refresh before retrying.', 'danger');
                    }
                });

                dynamic.querySelectorAll('.device-delete-btn').forEach(button => {
                    button.addEventListener('click', async () => {
                        if (!window.confirm('Remove ' + button.dataset.name + ' from inventory? This does not change the physical device or MikroTik configuration.')) return;
                        button.disabled = true;
                        try {
                            const result = await jsonFetch('/api/devices/' + encodeURIComponent(button.dataset.id), {
                                method: 'DELETE',
                                headers: { 'Content-Type': 'application/json' }
                            });
                            if (result.success === false) throw new Error(result.message || 'Inventory deletion failed.');
                            await loadDevices();
                        } catch (error) {
                            button.disabled = false;
                            showFeedback(error.message || 'Unable to remove the inventory record.', 'danger');
                        }
                    });
                });

                if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
            } catch (error) {
                dynamic.innerHTML = '<section class="admin-view p-3"><div class="alert alert-danger">' + esc(error.message || 'Unable to load MikroTik routers and network inventory.') + '</div></section>';
            }
        }

        const MK_NOC_STATE = { timer: null, live: true, ifacesByRouter: new Map(), inFlight: false, visBound: false };
        function stopMikrotikLivePolling() {
            if (MK_NOC_STATE.timer) {
                clearInterval(MK_NOC_STATE.timer);
                MK_NOC_STATE.timer = null;
            }
            MK_NOC_STATE.inFlight = false;
        }
        window.stopMikrotikLivePolling = stopMikrotikLivePolling;

        function initMikrotikLiveCardsPolling(savedRouters) {
            stopMikrotikLivePolling();
            const host = document.getElementById('routerLifecycleHost');
            if (!host || !Array.isArray(savedRouters) || !savedRouters.length) return;
            const esc = escapeHtml;
            const isOnDevicesRoute = () => (window.location.pathname.replace(/\/$/, '') || '/') === '/admin/network/mikrotik-devices';

            const applyCardTelemetry = (rid, data) => {
                const card = host.querySelector('[data-router-card="' + rid + '"]');
                if (!card) return;
                const t = data?.telemetry || {};
                const offline = Boolean(data?.offline);
                const setText = (sel, val) => { const el = card.querySelector(sel); if (el) el.textContent = val; };

                const statusEl = card.querySelector('[data-router-status]');
                if (statusEl) {
                    statusEl.className = 'badge rounded-pill ' + (offline ? 'text-bg-danger' : 'text-bg-success');
                    statusEl.textContent = offline ? mt('mikrotik_unreachable', 'Offline') : mt('mikrotik_last_online', 'Online');
                }

                const cpu = t.cpu_load != null ? Number(t.cpu_load) : null;
                const ramPct = t.memory_percent != null ? Number(t.memory_percent) : null;
                setText('[data-mk-cpu="' + rid + '"]', cpu != null ? cpu + '%' : '—');
                setText('[data-mk-ram="' + rid + '"]', ramPct != null ? ramPct + '%' : '—');
                setText('[data-mk-ram-mb="' + rid + '"]', t.memory_total_mb && t.memory_used_mb != null ? (t.memory_used_mb + ' / ' + t.memory_total_mb + ' MB') : '');
                const cpuBar = card.querySelector('[data-mk-cpu-bar="' + rid + '"]');
                if (cpuBar) {
                    cpuBar.style.width = (cpu != null ? Math.min(100, Math.max(0, cpu)) : 0) + '%';
                    cpuBar.className = 'progress-bar ' + (cpu != null ? (cpu >= 80 ? 'bg-danger' : cpu >= 55 ? 'bg-warning' : 'bg-success') : 'bg-secondary');
                }
                const ramBar = card.querySelector('[data-mk-ram-bar="' + rid + '"]');
                if (ramBar) {
                    ramBar.style.width = (ramPct != null ? Math.min(100, Math.max(0, ramPct)) : 0) + '%';
                    ramBar.className = 'progress-bar ' + (ramPct != null ? (ramPct >= 85 ? 'bg-danger' : ramPct >= 65 ? 'bg-warning' : 'bg-primary') : 'bg-secondary');
                }

                const rxMbps = t.rx_mbps == null ? null : Number(t.rx_mbps);
                const txMbps = t.tx_mbps == null ? null : Number(t.tx_mbps);
                setText('[data-mk-rx="' + rid + '"]', rxMbps == null ? 'Unavailable' : '↓ ' + rxMbps.toFixed(2) + ' Mbps');
                setText('[data-mk-tx="' + rid + '"]', txMbps == null ? 'Unavailable' : '↑ ' + txMbps.toFixed(2) + ' Mbps');
                setText('[data-mk-iface-label="' + rid + '"]', t.selected_iface || MK_NOC_STATE.ifacesByRouter.get(rid) || 'Auto WAN');
                setText('[data-mk-pppoe="' + rid + '"]', t.pppoe_active != null ? String(t.pppoe_active) : '—');
                setText('[data-mk-hotspot="' + rid + '"]', t.hotspot_active != null ? String(t.hotspot_active) : '—');
                setText('[data-mk-uptime="' + rid + '"]', t.uptime || '—');

                const checked=t.checked_at || t.checkedAt;
                if(checked) setText('[data-mk-time="'+rid+'"]', (offline || Date.now()-Date.parse(checked)>300000?'Stale':'Updated')+' - '+new Date(checked).toLocaleString());
                const syncBadge = card.querySelector('[data-mk-sync-badge="' + rid + '"]');
                if (syncBadge) {
                    if (offline) {
                        syncBadge.className = 'badge rounded-pill text-bg-warning';
                        syncBadge.textContent = 'Offline (Cached)';
                    } else if (!MK_NOC_STATE.live) {
                        syncBadge.className = 'badge rounded-pill text-bg-light border text-secondary';
                        syncBadge.textContent = 'Paused';
                    } else {
                        syncBadge.className = 'badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle';
                        syncBadge.innerHTML = '<span class="mk-noc-live-dot"></span>Live';
                    }
                }

                const ifaceSel = card.querySelector('[data-router-iface="' + rid + '"]');
                if (ifaceSel && Array.isArray(t.interfaces) && t.interfaces.length) {
                    const currentSel = MK_NOC_STATE.ifacesByRouter.get(rid) || t.selected_iface || '';
                    const sig = t.interfaces.map(i => i.name).join('|');
                    if (ifaceSel.dataset.sig !== sig) {
                        ifaceSel.dataset.sig = sig;
                        ifaceSel.innerHTML = t.interfaces.map(i =>
                            '<option value="' + esc(i.name) + '"' + (i.name === currentSel ? ' selected' : '') + '>' + esc(i.name) + (i.running ? '' : ' (down)') + '</option>'
                        ).join('');
                    } else if (currentSel && ifaceSel.value !== currentSel) {
                        ifaceSel.value = currentSel;
                    }
                }
            };

            const pollOneRouter = async (rid, force = false) => {
                const iface = MK_NOC_STATE.ifacesByRouter.get(rid) || '';
                const qs = new URLSearchParams();
                if (iface) qs.set('iface', iface);
                if (force) qs.set('force', '1');
                const url = '/api/devices/' + encodeURIComponent(rid) + '/live-telemetry' + (qs.toString() ? '?' + qs.toString() : '');
                const data = await jsonFetch(url, {timeout: 35000, silent: true});
                applyCardTelemetry(rid, data && data.success !== false ? data : {offline:true});
            };

            const pollAllRouters = async (force = false) => {
                if (!document.getElementById('routerLifecycleHost') || !isOnDevicesRoute()) {
                    stopMikrotikLivePolling();
                    return;
                }
                if (!force && (!MK_NOC_STATE.live || document.hidden)) return;
                if (MK_NOC_STATE.inFlight) return;
                MK_NOC_STATE.inFlight = true;
                try {
                    let next = 0;
                    const worker = async () => {
                        while (next < savedRouters.length && isOnDevicesRoute() && (force || MK_NOC_STATE.live)) {
                            const rid = String(savedRouters[next++].id);
                            await pollOneRouter(rid, force).catch(() => applyCardTelemetry(rid, {offline:true}));
                        }
                    };
                    await Promise.all(Array.from({length: Math.min(4, savedRouters.length)}, worker));
                } finally {
                    MK_NOC_STATE.inFlight = false;
                }
            };

            const schedulePolling = () => {
                if (MK_NOC_STATE.timer) {
                    clearInterval(MK_NOC_STATE.timer);
                    MK_NOC_STATE.timer = null;
                }
                if (MK_NOC_STATE.live && isOnDevicesRoute() && !document.hidden) {
                    MK_NOC_STATE.timer = setInterval(() => pollAllRouters(false), 5000);
                }
            };

            host.querySelectorAll('[data-router-iface]').forEach(sel => {
                sel.addEventListener('change', () => {
                    const rid = String(sel.getAttribute('data-router-iface') || '');
                    MK_NOC_STATE.ifacesByRouter.set(rid, String(sel.value || ''));
                    pollOneRouter(rid, true).catch(() => null);
                });
            });

            const liveToggle = document.getElementById('mkGlobalLiveToggle');
            if (liveToggle) {
                const syncToggleBtn = () => {
                    liveToggle.className = 'btn btn-sm ' + (MK_NOC_STATE.live ? 'btn-dark' : 'btn-outline-secondary');
                    liveToggle.innerHTML = '<i class="bi bi-broadcast me-1"></i>' + (MK_NOC_STATE.live ? 'Live: ON' : 'Live: OFF');
                };
                syncToggleBtn();
                liveToggle.addEventListener('click', () => {
                    MK_NOC_STATE.live = !MK_NOC_STATE.live;
                    syncToggleBtn();
                    if (MK_NOC_STATE.live) {
                        pollAllRouters(true);
                        schedulePolling();
                    } else {
                        if (MK_NOC_STATE.timer) { clearInterval(MK_NOC_STATE.timer); MK_NOC_STATE.timer = null; }
                        host.querySelectorAll('[data-mk-sync-badge]').forEach(badge => {
                            badge.className = 'badge rounded-pill text-bg-light border text-secondary';
                            badge.textContent = 'Paused';
                        });
                    }
                });
            }

            if (!MK_NOC_STATE.visBound) {
                MK_NOC_STATE.visBound = true;
                document.addEventListener('visibilitychange', () => {
                    if (!isOnDevicesRoute() || !document.getElementById('routerLifecycleHost')) {
                        stopMikrotikLivePolling();
                        return;
                    }
                    if (document.hidden) {
                        if (MK_NOC_STATE.timer) { clearInterval(MK_NOC_STATE.timer); MK_NOC_STATE.timer = null; }
                    } else if (MK_NOC_STATE.live) {
                        pollAllRouters(false);
                        schedulePolling();
                    }
                });
            }

            pollAllRouters(false);
            schedulePolling();
        }
        window.initMikrotikLiveCardsPolling = initMikrotikLiveCardsPolling;



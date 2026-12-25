        window.loadAccountDashboard = async function() {
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            setPageTitleSafe('Account & Support — Dashboard');
            root.innerHTML = '<section class="p-2 p-md-3"><div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-4"><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Account & Support</div><h2 class="h5 fw-bold mb-1">Account & Support Dashboard</h2><p class="small text-muted mb-0">Overview of the accounts, invitations, and support tickets visible to your role.</p></div><a href="/admin/account/manage" class="btn btn-success"><i class="bi bi-people me-2"></i>Manage Accounts</a></div><div id="accountDashboardContent"><div class="text-center text-muted py-5"><span class="spinner-border spinner-border-sm me-2"></span>Loading account overview…</div></div></div></div></section>';
            const content = root.querySelector('#accountDashboardContent');
            try {
                const results = await Promise.all([
                    window.jsonFetchStrict('/api/admin/users'),
                    window.jsonFetchStrict('/api/admin/users/invitations'),
                    window.jsonFetchStrict('/api/admin/security/tickets?category=all')
                ]);
                const users = Array.isArray(results[0].users) ? results[0].users : [];
                const invitations = Array.isArray(results[1].invitations) ? results[1].invitations : [];
                const tickets = Array.isArray(results[2].tickets) ? results[2].tickets : [];
                const activeUsers = users.filter(user => user.status === 'active').length;
                const openTickets = tickets.filter(ticket => ['open','in_progress'].includes(ticket.status)).length;
                const pendingInvitations = invitations.filter(item => item.status === 'pending').length;
                const card = (label,value,icon,tint) => '<div class="col-12 col-sm-6 col-xl-3"><div class="border rounded-4 p-3 h-100"><div class="d-flex align-items-center justify-content-between gap-2"><span class="small text-muted">' + label + '</span><span class="rounded-3 d-flex align-items-center justify-content-center" style="width:38px;height:38px;background:' + tint + ';color:#065f46"><i class="bi ' + icon + '"></i></span></div><div class="h3 fw-bold mt-2 mb-0">' + Number(value) + '</div></div></div>';
                const recentUsers = users.slice().sort((a,b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)).slice(0,5);
                const recentTickets = tickets.filter(ticket => ['open','in_progress'].includes(ticket.status)).slice(0,5);
                content.innerHTML =
                    '<div class="row g-3 mb-4">' +
                    card('Accounts visible',users.length,'bi-people','#ecfdf5') +
                    card('Active accounts',activeUsers,'bi-person-check','#ecfdf5') +
                    card('Pending invitations',pendingInvitations,'bi-envelope-paper','#eff6ff') +
                    card('Open support tickets',openTickets,'bi-headset','#fff7ed') +
                    '</div><div class="alert alert-info small">Counts reflect the records your role is permitted to view. The Admin role sees staff accounts only.</div>' +
                    '<div class="row g-3"><div class="col-12 col-xl-6"><div class="card border rounded-4 h-100"><div class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2"><strong>Recently created accounts</strong><a class="btn btn-sm btn-outline-success" href="/admin/account/manage">View all</a></div><div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Username</th><th>Role</th><th>Status</th></tr></thead><tbody>' +
                    (recentUsers.length ? recentUsers.map(user => '<tr><td class="fw-semibold">' + escapeHtml(user.username) + '</td><td>' + escapeHtml(user.role) + '</td><td><span class="badge ' + (user.status === 'active' ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(user.status || 'unknown') + '</span></td></tr>').join('') : '<tr><td colspan="3" class="text-center text-muted py-4">No accounts found.</td></tr>') +
                    '</tbody></table></div></div></div><div class="col-12 col-xl-6"><div class="card border rounded-4 h-100"><div class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2"><strong>Open support tickets</strong><a class="btn btn-sm btn-outline-success" href="/admin/support/tickets">View tickets</a></div><div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Ticket</th><th>Priority</th><th>Status</th></tr></thead><tbody>' +
                    (recentTickets.length ? recentTickets.map(ticket => '<tr><td><div class="fw-semibold">' + escapeHtml(ticket.title) + '</div><div class="small text-muted">#' + Number(ticket.id) + '</div></td><td>' + escapeHtml(ticket.priority || 'normal') + '</td><td>' + escapeHtml(ticket.status) + '</td></tr>').join('') : '<tr><td colspan="3" class="text-center text-muted py-4">No open tickets.</td></tr>') +
                    '</tbody></table></div></div></div></div>';
                return true;
            } catch (error) {
                content.innerHTML = '<div class="alert alert-danger mb-0" role="alert">' + escapeHtml(error.message || 'Unable to load account overview.') + '</div>';
                return false;
            }
        };


        window.loadIpdrReportsModule = async function loadIpdrReportsModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('IPDR & BTRC Reports');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            const fmtBytes = (b) => {
                const n = Number(b || 0);
                if (n >= 1024 ** 4) return (n / (1024 ** 4)).toFixed(2) + ' TB';
                if (n >= 1024 ** 3) return (n / (1024 ** 3)).toFixed(2) + ' GB';
                if (n >= 1024 ** 2) return (n / (1024 ** 2)).toFixed(1) + ' MB';
                if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
                return n + ' B';
            };
            /* Legacy reports-mobile-stack-table replaced on <=768px by .rep-mobile-cards */
            const fmtBytesPartsIpdr = (b) => {
                const n = Number(b || 0);
                if (!Number.isFinite(n) || n <= 0) return { num: '0', unit: 'B', text: '0 B' };
                if (n >= 1024 ** 4) { const v = (n / (1024 ** 4)).toFixed(2); return { num: v, unit: 'TB', text: v + ' TB' }; }
                if (n >= 1024 ** 3) { const v = (n / (1024 ** 3)).toFixed(2); return { num: v, unit: 'GB', text: v + ' GB' }; }
                if (n >= 1024 ** 2) { const v = (n / (1024 ** 2)).toFixed(1); return { num: v, unit: 'MB', text: v + ' MB' }; }
                if (n >= 1024) { const v = (n / 1024).toFixed(1); return { num: v, unit: 'KB', text: v + ' KB' }; }
                return { num: String(Math.round(n)), unit: 'B', text: Math.round(n) + ' B' };
            };
            const buildRepDonutHtml = (valA, valB, centerNum, centerUnit, lblA, txtA, lblB, txtB) => {
                const a = Math.max(0, Number(valA || 0));
                const b = Math.max(0, Number(valB || 0));
                const sum = a + b;
                let arcs = '';
                if (sum > 0) {
                    const aP = Math.round((a / sum) * 10000) / 10;
                    const bP = Math.max(0, Math.round((1000 - aP) * 10) / 10);
                    if (a > 0 && aP > 0) arcs += `<circle class="rep-ring-a" cx="56" cy="56" r="45" pathLength="1000" fill="none" stroke-width="10" stroke-dasharray="${aP} 1000" stroke-dashoffset="0" transform="rotate(-90 56 56)"></circle>`;
                    if (b > 0 && bP > 0) arcs += `<circle class="rep-ring-b" cx="56" cy="56" r="45" pathLength="1000" fill="none" stroke-width="10" stroke-dasharray="${bP} 1000" stroke-dashoffset="-${aP}" transform="rotate(-90 56 56)"></circle>`;
                }
                return `<div class="rep-inset-box rep-inset-donut">
                  <div class="rep-donut-wrap">
                    <svg class="rep-donut-svg" viewBox="0 0 112 112" width="112" height="112" role="img" aria-label="${esc(centerNum + ' ' + centerUnit)}">
                      <circle class="rep-ring-track" cx="56" cy="56" r="45" fill="none" stroke-width="10"></circle>
                      ${arcs}
                    </svg>
                    <div class="rep-donut-center">
                      <div class="rep-donut-num">${esc(centerNum)}</div>
                      <div class="rep-donut-unit">${esc(centerUnit)}</div>
                    </div>
                  </div>
                  <div class="rep-donut-legend">
                    <div class="rep-legend-item">
                      <div class="rep-legend-label"><span class="rep-dot rep-dot-a"></span><span>${esc(lblA)}</span></div>
                      <div class="rep-legend-val">${esc(txtA)}</div>
                    </div>
                    <div class="rep-legend-item">
                      <div class="rep-legend-label"><span class="rep-dot rep-dot-b"></span><span>${esc(lblB)}</span></div>
                      <div class="rep-legend-val">${esc(txtB)}</div>
                    </div>
                  </div>
                </div>`;
            };
            const fmtTime = (v) => v ? new Date(v).toLocaleString() : '—';
            let currentTab = 'ipdr';
            let currentPage = 1;

            dynamic.innerHTML = `<section class="admin-view p-3" id="ipdrReportsView">
              <style>
                #ipdrReportsView input.form-control::placeholder { color: #78716c; opacity: 1; }
                #ipdrReportsView input[type="date"]:invalid, #ipdrReportsView input[type="date"]:not(:focus):placeholder-shown { color: #78716c; }
              </style>
              <div id="ipdrErrorBanner" class="alert alert-danger py-2 px-3 small d-none" role="alert"></div>
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <ul class="nav nav-tabs mb-0 border-bottom-0" role="tablist">
                  <li class="nav-item"><button type="button" class="nav-link active" data-ipdr-tab="ipdr"><i class="bi bi-search me-1"></i>IPDR Lookup &amp; Export</button></li>
                  <li class="nav-item"><button type="button" class="nav-link" data-ipdr-tab="btrc"><i class="bi bi-file-earmark-spreadsheet me-1"></i>BTRC Subscriber Summary</button></li>
                </ul>
                <button type="button" class="btn btn-outline-secondary btn-sm" id="ipdrPrintBtn"><i class="bi bi-printer me-1"></i>Print Report</button>
              </div>

              <div id="ipdrTabPanel">
                <div class="card border-0 shadow-sm mb-3"><div class="card-body">
                  <form id="ipdrFilterForm" class="row g-2 align-items-end">
                    <div class="col-6 col-md-4 col-xl-2"><label class="form-label small fw-semibold" for="ipdrFilterIp">Framed IP</label><input id="ipdrFilterIp" class="form-control form-control-sm" placeholder="e.g. 103.x.x.x" autocomplete="off"></div>
                    <div class="col-6 col-md-4 col-xl-2"><label class="form-label small fw-semibold" for="ipdrFilterMac">MAC Address</label><input id="ipdrFilterMac" class="form-control form-control-sm" placeholder="AA:BB:CC:..." autocomplete="off"></div>
                    <div class="col-6 col-md-4 col-xl-2"><label class="form-label small fw-semibold" for="ipdrFilterUser">Username</label><input id="ipdrFilterUser" class="form-control form-control-sm" placeholder="PPPoE / Hotspot ID" autocomplete="off"></div>
                    <div class="col-6 col-md-3 col-xl-1"><label class="form-label small fw-semibold" for="ipdrFilterService">Service</label><select id="ipdrFilterService" class="form-select form-select-sm"><option value="all">All</option><option value="pppoe">PPPoE</option><option value="hotspot">Hotspot</option></select></div>
                    <div class="col-6 col-md-3 col-xl-1"><label class="form-label small fw-semibold" for="ipdrFilterStatus">Status</label><select id="ipdrFilterStatus" class="form-select form-select-sm"><option value="all">All</option><option value="active">Active</option><option value="closed">Closed</option></select></div>
                    <div class="col-6 col-md-3 col-xl-2"><label class="form-label small fw-semibold" for="ipdrFilterFrom">From</label><input id="ipdrFilterFrom" type="date" class="form-control form-control-sm"></div>
                    <div class="col-6 col-md-3 col-xl-2"><label class="form-label small fw-semibold" for="ipdrFilterTo">To</label><input id="ipdrFilterTo" type="date" class="form-control form-control-sm"></div>
                    <div class="col-12 d-flex flex-wrap gap-2 justify-content-between align-items-center mt-2">
                      <div class="small text-muted" id="ipdrMetaSummary" aria-live="polite">Loading IPDR records…</div>
                      <div class="d-flex flex-wrap gap-2">
                        <button type="submit" class="btn btn-success btn-sm" id="ipdrSearchBtn"><i class="bi bi-search me-1"></i>Search</button>
                        <button type="button" class="btn btn-outline-secondary btn-sm" id="ipdrResetBtn"><i class="bi bi-arrow-counterclockwise me-1"></i>Reset</button>
                        <button type="button" class="btn btn-outline-primary btn-sm" id="ipdrExportBtn" data-export-url="/api/reports/ipdr/export"><i class="bi bi-download me-1"></i>Export IPDR CSV</button>
                      </div>
                    </div>
                  </form>
                </div></div>
                <div class="card border-0 shadow-sm rep-results-shell"><div class="table-responsive rep-desktop-table-wrap">
                  <table class="table table-sm table-hover align-middle mb-0">
                    <thead class="table-light"><tr><th>Service</th><th>Username / Customer</th><th>Framed IP</th><th>MAC (Calling Station)</th><th>Status</th><th>Started</th><th>Ended / Last Seen</th><th>Data (↓ / ↑)</th></tr></thead>
                    <tbody id="ipdrRowsBody"><tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading IPDR sessions…</td></tr></tbody>
                  </table>
                </div>
                <div id="ipdrMobileCards" class="rep-mobile-cards"><div class="rep-mcard rep-mcard-state"><span class="spinner-border spinner-border-sm me-2"></span>Loading IPDR sessions…</div></div>
                <div class="card-footer bg-white d-flex justify-content-between align-items-center rep-pagination-bar">
                  <span class="small text-muted" id="ipdrPageInfo">—</span>
                  <div class="btn-group btn-group-sm">
                    <button type="button" class="btn btn-outline-secondary" id="ipdrPrevBtn" disabled>Previous</button>
                    <button type="button" class="btn btn-outline-secondary" id="ipdrNextBtn" disabled>Next</button>
                  </div>
                </div></div>
              </div>

              <div id="btrcTabPanel" style="display:none">
                <div class="card border-0 shadow-sm mb-3"><div class="card-body d-flex flex-wrap align-items-center justify-content-between gap-2">
                  <div>
                    <div class="fw-bold" id="btrcOrgTitle">BTRC Subscriber Compliance Summary</div>
                    <div class="small text-muted" id="btrcOrgSub" aria-live="polite">Loading dynamic ISP &amp; license metadata…</div>
                  </div>
                  <div class="d-flex flex-wrap gap-2">
                    <button type="button" class="btn btn-outline-success btn-sm" id="btrcRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                    <button type="button" class="btn btn-primary btn-sm" id="btrcExportBtn" data-export-url="/api/reports/btrc-summary/export"><i class="bi bi-download me-1"></i>Export BTRC CSV</button>
                  </div>
                </div></div>
                <div class="row g-3 mb-3" id="btrcServiceCards"></div>
                <div class="row g-3">
                  <div class="col-lg-7"><div class="card border-0 shadow-sm h-100 rep-results-shell"><div class="card-header bg-white fw-bold small">Subscribers by Package / Bandwidth Tier</div><div class="table-responsive rep-desktop-table-wrap"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th>Package</th><th>Speed / Rate</th><th>Price</th><th class="text-end">Total</th><th class="text-end">Active</th><th class="text-end">Expired</th></tr></thead><tbody id="btrcPackageBody"></tbody></table></div><div id="btrcPackageMobileCards" class="rep-mobile-cards"></div></div></div>
                  <div class="col-lg-5"><div class="card border-0 shadow-sm h-100 rep-results-shell"><div class="card-header bg-white fw-bold small">Subscribers by Area / Zone</div><div class="table-responsive rep-desktop-table-wrap"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th>Area / Zone</th><th class="text-end">Total</th><th class="text-end">Active</th><th class="text-end">Expired</th></tr></thead><tbody id="btrcAreaBody"></tbody></table></div><div id="btrcAreaMobileCards" class="rep-mobile-cards"></div></div></div>
                </div>
              </div>
            </section>`;

            const setBtnLoading = (btn, loading, loadingText) => {
                if (!btn) return;
                if (loading) {
                    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
                    btn.disabled = true;
                    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${esc(loadingText)}`;
                } else {
                    btn.disabled = false;
                    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
                }
            };
            const showIpdrError = (msg) => {
                const banner = document.getElementById('ipdrErrorBanner');
                if (banner) {
                    if (msg) {
                        banner.textContent = msg;
                        banner.classList.remove('d-none');
                    } else {
                        banner.textContent = '';
                        banner.classList.add('d-none');
                    }
                }
                if (msg && typeof window.showToast === 'function') window.showToast(msg, 'danger');
            };
            const nowClock = () => new Date().toLocaleTimeString();

            const buildIpdrQuery = () => {
                const p = new URLSearchParams();
                const map = {
                    ip: document.getElementById('ipdrFilterIp')?.value.trim(),
                    mac: document.getElementById('ipdrFilterMac')?.value.trim(),
                    username: document.getElementById('ipdrFilterUser')?.value.trim(),
                    serviceType: document.getElementById('ipdrFilterService')?.value,
                    status: document.getElementById('ipdrFilterStatus')?.value,
                    from: document.getElementById('ipdrFilterFrom')?.value,
                    to: document.getElementById('ipdrFilterTo')?.value
                };
                for (const [k, v] of Object.entries(map)) if (v && v !== 'all') p.set(k, v);
                return p;
            };

            const triggerCsvDownload = async (btn, url, fallbackFilename) => {
                showIpdrError('');
                setBtnLoading(btn, true, 'Exporting…');
                try {
                    const resp = await fetch(url, { credentials: 'same-origin' });
                    if (!resp.ok) {
                        let msg = 'Export failed (HTTP ' + resp.status + ')';
                        try { const j = await resp.json(); if (j?.message) msg = j.message; } catch (_) {}
                        throw new Error(msg);
                    }
                    const blob = await resp.blob();
                    const cd = resp.headers.get('content-disposition') || '';
                    const m = cd.match(/filename="([^"]+)"/i);
                    const filename = m ? m[1] : fallbackFilename;
                    const blobUrl = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = blobUrl;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
                    if (typeof window.showToast === 'function') window.showToast('CSV exported: ' + filename);
                } catch (err) {
                    showIpdrError(err?.message || 'Unable to export CSV.');
                } finally {
                    setBtnLoading(btn, false);
                }
            };

            const loadIpdr = async (page = 1, { triggerBtn = null, loadingLabel = 'Searching…', statusPrefix = 'Updated' } = {}) => {
                currentPage = page;
                showIpdrError('');
                const params = buildIpdrQuery();
                const expBtn = document.getElementById('ipdrExportBtn');
                if (expBtn) expBtn.dataset.exportUrl = '/api/reports/ipdr/export' + (params.toString() ? '?' + params.toString() : '');
                params.set('page', String(page));
                params.set('limit', '50');
                const body = document.getElementById('ipdrRowsBody');
                const ipdrMob = document.getElementById('ipdrMobileCards');
                const metaEl = document.getElementById('ipdrMetaSummary');
                setBtnLoading(triggerBtn, true, loadingLabel);
                if (metaEl) metaEl.innerHTML = `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${esc(loadingLabel)}`;
                if (body) body.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>${esc(loadingLabel)}</td></tr>`;
                if (ipdrMob) ipdrMob.innerHTML = `<div class="rep-mcard rep-mcard-state"><span class="spinner-border spinner-border-sm me-2"></span>${esc(loadingLabel)}</div>`;
                try {
                    const res = await jsonFetch('/api/reports/ipdr?' + params.toString());
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load IPDR logs');
                    const rows = Array.isArray(res.rows) ? res.rows : [];
                    const pg = res.pagination || { page: 1, total: 0, totalPages: 1 };
                    if (metaEl) metaEl.textContent = `${statusPrefix} at ${nowClock()} · ${pg.total} session record(s) · ISP: ${res.meta?.companyName || ''}${res.meta?.btrcLicense ? ' · BTRC License: ' + res.meta.btrcLicense : ''}`;
                    const infoEl = document.getElementById('ipdrPageInfo');
                    if (infoEl) infoEl.textContent = `Page ${pg.page} of ${pg.totalPages} (${pg.total} total)`;
                    document.getElementById('ipdrPrevBtn').disabled = pg.page <= 1;
                    document.getElementById('ipdrNextBtn').disabled = pg.page >= pg.totalPages;
                    if (!rows.length) {
                        body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No IPDR session logs match these filters yet.</td></tr>';
                        if (ipdrMob) ipdrMob.innerHTML = '<div class="rep-mcard rep-mcard-state">No IPDR session logs match these filters yet.</div>';
                        return;
                    }
                    body.innerHTML = rows.map(r => `<tr>
                      <td data-label="Service"><span class="badge ${r.service_type === 'pppoe' ? 'text-bg-primary' : 'text-bg-info'}">${esc(String(r.service_type || '').toUpperCase())}</span></td>
                      <td data-label="Username / Customer"><div class="fw-semibold">${esc(r.username)}</div><div class="small text-muted">${esc(r.customer_name && r.customer_name !== r.username ? r.customer_name : (r.package_name || ''))}</div></td>
                      <td data-label="Framed IP"><code>${esc(r.framed_ip || '—')}</code></td>
                      <td data-label="MAC"><code class="small">${esc(r.calling_station_id || '—')}</code></td>
                      <td data-label="Status"><span class="badge ${r.status === 'active' ? 'text-bg-success' : 'text-bg-secondary'}">${esc(r.status)}</span></td>
                      <td data-label="Started" class="small">${esc(fmtTime(r.started_at))}</td>
                      <td data-label="Ended / Last Seen" class="small">${esc(fmtTime(r.ended_at || r.last_seen_at))}</td>
                      <td data-label="Data (↓ / ↑)" class="small">↓ ${esc(fmtBytes(r.rx_bytes))} · ↑ ${esc(fmtBytes(r.tx_bytes))}</td>
                    </tr>`).join('');
                    if (ipdrMob) {
                        ipdrMob.innerHTML = rows.map((r, idx) => {
                            const rank = (pg.page - 1) * (pg.limit || 50) + idx + 1;
                            const svc = String(r.service_type || 'pppoe').toUpperCase();
                            const isAct = String(r.status || '').toLowerCase() === 'active';
                            const pill = isAct
                                ? '<span class="rep-pill rep-pill-pos">Active</span>'
                                : '<span class="rep-pill rep-pill-neg">Closed</span>';
                            const rx = Math.max(0, Number(r.rx_bytes || 0));
                            const tx = Math.max(0, Number(r.tx_bytes || 0));
                            const totParts = fmtBytesPartsIpdr(Number(r.total_bytes || (rx + tx)));
                            const titleHtml = r.customer_id
                                ? `<a href="/admin/customers/${encodeURIComponent(r.customer_id)}" class="rep-mcard-title">${esc(r.customer_name || r.username || 'Not set')}</a>`
                                : `<span class="rep-mcard-title">${esc(r.customer_name || r.username || 'Not set')}</span>`;
                            const subLine = `${svc} · ID ${r.username || 'Not set'}`;
                            const rawPhone = String(r.customer_phone || '').trim();
                            const telHref = rawPhone.replace(/[^+\d]/g, '');
                            const callBtn = (rawPhone && telHref)
                                ? `<a href="tel:${esc(telHref)}" class="rep-call-btn">Call ${esc(rawPhone)}</a>`
                                : '';
                            return `<article class="rep-mcard">
                              <div class="rep-mcard-head">
                                <div class="rep-mcard-idwrap">
                                  <div class="rep-rank-badge">${rank}</div>
                                  <div class="rep-mcard-titles">${titleHtml}<div class="rep-mcard-sub">${esc(subLine)}</div></div>
                                </div>
                                ${pill}
                              </div>
                              ${buildRepDonutHtml(rx, tx, totParts.num, totParts.unit + ' total', 'Download', fmtBytes(rx), 'Upload', fmtBytes(tx))}
                              <div class="rep-spec-list">
                                <div class="rep-spec-row"><span class="rep-spec-k">Public / NAS IP</span><span class="rep-spec-v">${esc(r.nas_ip || 'Not set')}</span></div>
                                <div class="rep-spec-row"><span class="rep-spec-k">Private / Framed IP</span><span class="rep-spec-v">${esc(r.framed_ip || 'Not set')}</span></div>
                                <div class="rep-spec-row"><span class="rep-spec-k">MAC Address</span><span class="rep-spec-v">${esc(r.calling_station_id || 'Not set')}</span></div>
                                <div class="rep-spec-row"><span class="rep-spec-k">Package</span><span class="rep-spec-v">${esc(r.package_name || 'Not set')}</span></div>
                                <div class="rep-spec-row"><span class="rep-spec-k">Start Time</span><span class="rep-spec-v">${esc(r.started_at ? fmtTime(r.started_at) : 'Not set')}</span></div>
                                <div class="rep-spec-row"><span class="rep-spec-k">Stop / Last Seen</span><span class="rep-spec-v">${esc((r.ended_at || r.last_seen_at) ? fmtTime(r.ended_at || r.last_seen_at) : 'Not set')}</span></div>
                              </div>
                              ${callBtn}
                            </article>`;
                        }).join('');
                    }
                } catch (err) {
                    const errMsg = err?.message || 'Failed to load IPDR logs';
                    showIpdrError(errMsg);
                    if (metaEl) metaEl.textContent = `Error at ${nowClock()}: ${errMsg}`;
                    if (body) body.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-3">${esc(errMsg)}</td></tr>`;
                    if (ipdrMob) ipdrMob.innerHTML = `<div class="rep-mcard rep-mcard-state text-danger">${esc(errMsg)}</div>`;
                } finally {
                    setBtnLoading(triggerBtn, false);
                }
            };

            const loadBtrc = async ({ triggerBtn = null } = {}) => {
                showIpdrError('');
                const subEl = document.getElementById('btrcOrgSub');
                const pkgBody = document.getElementById('btrcPackageBody');
                const areaBody = document.getElementById('btrcAreaBody');
                const pkgMob = document.getElementById('btrcPackageMobileCards');
                const areaMob = document.getElementById('btrcAreaMobileCards');
                setBtnLoading(triggerBtn, true, 'Refreshing…');
                if (subEl) subEl.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Refreshing BTRC summary…';
                if (pkgBody && !pkgBody.children.length) pkgBody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr>';
                if (areaBody && !areaBody.children.length) areaBody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr>';
                if (pkgMob && !pkgMob.children.length) pkgMob.innerHTML = '<div class="rep-mcard rep-mcard-state"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</div>';
                if (areaMob && !areaMob.children.length) areaMob.innerHTML = '<div class="rep-mcard rep-mcard-state"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</div>';
                try {
                    const res = await jsonFetch('/api/reports/btrc-summary');
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load BTRC summary');
                    const m = res.meta || {};
                    const s = res.summary || {};
                    document.getElementById('btrcOrgTitle').textContent = `${m.companyName || ''} — BTRC Compliance Summary`;
                    if (subEl) subEl.textContent = `Updated at ${nowClock()} · License: ${m.btrcLicense || 'Not set in Brand Identity'} · IPDR Archived Sessions: ${s.ipdrStats?.total_sessions || 0} (${s.ipdrStats?.active_sessions || 0} active)`;
                    document.getElementById('btrcServiceCards').innerHTML = (s.byService || []).map(row => `<div class="col-md-6"><div class="card border-0 shadow-sm"><div class="card-body d-flex justify-content-between align-items-center"><div><div class="small text-muted fw-semibold">${esc(row.service_type)} SUBSCRIBERS</div><div class="fs-3 fw-bold">${esc(row.total)}</div><div class="small"><span class="text-success fw-semibold">${esc(row.active)} Active</span> · <span class="text-danger">${esc(row.expired)} Expired</span></div></div><i class="bi ${row.service_type === 'PPPoE' ? 'bi-ethernet' : 'bi-wifi'} fs-1 text-success opacity-50"></i></div></div></div>`).join('');
                    const pkgList = s.byPackage || [];
                    const grandPkgTotal = pkgList.reduce((acc, p) => acc + Number(p.total || 0), 0);
                    pkgBody.innerHTML = pkgList.length
                        ? pkgList.map(p => `<tr><td data-label="Package" class="fw-semibold">${esc(p.package_name)}</td><td data-label="Speed / Rate" class="small text-muted">${esc(p.rate_limit || '—')}</td><td data-label="Price" class="small">${p.price != null ? '৳' + esc(p.price) : '—'}</td><td data-label="Total" class="text-end fw-semibold">${esc(p.total)}</td><td data-label="Active" class="text-end text-success">${esc(p.active)}</td><td data-label="Expired" class="text-end text-danger">${esc(p.expired)}</td></tr>`).join('')
                        : '<tr><td colspan="6" class="text-center text-muted py-3">No subscriber package data.</td></tr>';
                    if (pkgMob) {
                        pkgMob.innerHTML = pkgList.length
                            ? pkgList.map((p, idx) => {
                                const tot = Number(p.total || 0);
                                const act = Number(p.active || 0);
                                const exp = Number(p.expired || 0);
                                const sharePct = grandPkgTotal > 0 ? (Math.round((tot / grandPkgTotal) * 1000) / 10) + '%' : '0%';
                                const priceNum = p.price != null ? Number(p.price) : null;
                                const estRev = priceNum != null ? ('৳' + Math.round(priceNum * act).toLocaleString('en-BD')) : 'Not set';
                                return `<article class="rep-mcard">
                                  <div class="rep-mcard-head">
                                    <div class="rep-mcard-idwrap">
                                      <div class="rep-rank-badge">${idx + 1}</div>
                                      <div class="rep-mcard-titles"><span class="rep-mcard-title">${esc(p.package_name || 'Unassigned')}</span><div class="rep-mcard-sub">${esc(p.rate_limit || 'Bandwidth not set')}</div></div>
                                    </div>
                                    <span class="rep-pill rep-pill-pos">${act} Active</span>
                                  </div>
                                  ${buildRepDonutHtml(exp, act, String(tot), 'Subscribers', 'Expired', String(exp), 'Active', String(act))}
                                  <div class="rep-spec-list">
                                    <div class="rep-spec-row"><span class="rep-spec-k">Monthly Rate</span><span class="rep-spec-v">${priceNum != null ? '৳' + esc(p.price) : 'Not set'}</span></div>
                                    <div class="rep-spec-row"><span class="rep-spec-k">Est. Active Revenue</span><span class="rep-spec-v">${esc(estRev)}</span></div>
                                    <div class="rep-spec-row"><span class="rep-spec-k">Share %</span><span class="rep-spec-v">${esc(sharePct)}</span></div>
                                    <div class="rep-spec-row"><span class="rep-spec-k">Total Subscribers</span><span class="rep-spec-v">${tot}</span></div>
                                  </div>
                                </article>`;
                            }).join('')
                            : '<div class="rep-mcard rep-mcard-state">No subscriber package data.</div>';
                    }
                    const areaList = s.byArea || [];
                    const grandAreaTotal = areaList.reduce((acc, a) => acc + Number(a.total || 0), 0);
                    areaBody.innerHTML = areaList.length
                        ? areaList.map(a => `<tr><td data-label="Area / Zone" class="fw-semibold">${esc(a.area_zone)}</td><td data-label="Total" class="text-end fw-semibold">${esc(a.total)}</td><td data-label="Active" class="text-end text-success">${esc(a.active)}</td><td data-label="Expired" class="text-end text-danger">${esc(a.expired)}</td></tr>`).join('')
                        : '<tr><td colspan="4" class="text-center text-muted py-3">No area data.</td></tr>';
                    if (areaMob) {
                        areaMob.innerHTML = areaList.length
                            ? areaList.map((a, idx) => {
                                const tot = Number(a.total || 0);
                                const act = Number(a.active || 0);
                                const exp = Number(a.expired || 0);
                                const sharePct = grandAreaTotal > 0 ? (Math.round((tot / grandAreaTotal) * 1000) / 10) + '%' : '0%';
                                return `<article class="rep-mcard">
                                  <div class="rep-mcard-head">
                                    <div class="rep-mcard-idwrap">
                                      <div class="rep-rank-badge">${idx + 1}</div>
                                      <div class="rep-mcard-titles"><span class="rep-mcard-title">${esc(a.area_zone || 'Unspecified Area')}</span><div class="rep-mcard-sub">${esc(sharePct)} of total base</div></div>
                                    </div>
                                    <span class="rep-pill rep-pill-pos">${act} Active</span>
                                  </div>
                                  ${buildRepDonutHtml(exp, act, String(tot), 'Subscribers', 'Expired', String(exp), 'Active', String(act))}
                                  <div class="rep-spec-list">
                                    <div class="rep-spec-row"><span class="rep-spec-k">Active Subscribers</span><span class="rep-spec-v">${act}</span></div>
                                    <div class="rep-spec-row"><span class="rep-spec-k">Expired / Suspended</span><span class="rep-spec-v">${exp}</span></div>
                                    <div class="rep-spec-row"><span class="rep-spec-k">Share %</span><span class="rep-spec-v">${esc(sharePct)}</span></div>
                                  </div>
                                </article>`;
                            }).join('')
                            : '<div class="rep-mcard rep-mcard-state">No area data.</div>';
                    }
                } catch (err) {
                    const errMsg = err?.message || 'Failed to load BTRC summary';
                    showIpdrError(errMsg);
                    if (subEl) subEl.textContent = `Error at ${nowClock()}: ${errMsg}`;
                } finally {
                    setBtnLoading(triggerBtn, false);
                }
            };

            dynamic.querySelectorAll('[data-ipdr-tab]').forEach(btn => {
                btn.addEventListener('click', () => {
                    currentTab = btn.dataset.ipdrTab;
                    dynamic.querySelectorAll('[data-ipdr-tab]').forEach(b => b.classList.toggle('active', b === btn));
                    document.getElementById('ipdrTabPanel').style.display = currentTab === 'ipdr' ? '' : 'none';
                    document.getElementById('btrcTabPanel').style.display = currentTab === 'btrc' ? '' : 'none';
                    if (currentTab === 'btrc') void loadBtrc();
                });
            });
            document.getElementById('ipdrFilterForm')?.addEventListener('submit', (e) => {
                e.preventDefault();
                void loadIpdr(1, { triggerBtn: document.getElementById('ipdrSearchBtn'), loadingLabel: 'Searching…', statusPrefix: 'Updated' });
            });
            document.getElementById('ipdrResetBtn')?.addEventListener('click', () => {
                const form = document.getElementById('ipdrFilterForm');
                if (form) form.reset();
                ['ipdrFilterIp', 'ipdrFilterMac', 'ipdrFilterUser', 'ipdrFilterFrom', 'ipdrFilterTo'].forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.value = '';
                });
                ['ipdrFilterService', 'ipdrFilterStatus'].forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.value = 'all';
                });
                void loadIpdr(1, { triggerBtn: document.getElementById('ipdrResetBtn'), loadingLabel: 'Resetting…', statusPrefix: 'Filters cleared & refreshed' });
            });
            document.getElementById('ipdrExportBtn')?.addEventListener('click', (e) => {
                const btn = e.currentTarget;
                const params = buildIpdrQuery();
                const url = '/api/reports/ipdr/export' + (params.toString() ? '?' + params.toString() : '');
                void triggerCsvDownload(btn, url, 'ipdr-logs.csv');
            });
            document.getElementById('btrcExportBtn')?.addEventListener('click', (e) => {
                void triggerCsvDownload(e.currentTarget, '/api/reports/btrc-summary/export', 'btrc-summary.csv');
            });
            document.getElementById('ipdrPrevBtn')?.addEventListener('click', () => { if (currentPage > 1) void loadIpdr(currentPage - 1, { loadingLabel: 'Loading page…' }); });
            document.getElementById('ipdrNextBtn')?.addEventListener('click', () => void loadIpdr(currentPage + 1, { loadingLabel: 'Loading page…' }));
            document.getElementById('btrcRefreshBtn')?.addEventListener('click', (e) => void loadBtrc({ triggerBtn: e.currentTarget }));
            document.getElementById('ipdrPrintBtn')?.addEventListener('click', () => window.print());

            await loadIpdr(1, { loadingLabel: 'Loading…', statusPrefix: 'Updated' });
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };
        window.loadCashHandoverModule = async function loadCashHandoverModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('Staff Cash Handover');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            const role = String(document.body?.dataset?.userRole || '').toLowerCase();
            const canVerify = role === 'super_admin' || role === 'tenant_admin' || role === 'admin';
            const fmtTk = (v) => '৳' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const fmtDate = (v) => v ? String(v).slice(0, 10) : '—';

            dynamic.innerHTML = `<section class="admin-view p-3" id="cashHandoverView">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div class="small text-success fw-bold">FINANCIAL CONTROL &amp; RECONCILIATION</div>
                  <h3 class="mb-1">Staff Cash Handover Reconciliation</h3>
                  <div class="text-muted small">Track collector cash receipts vs. verified office/bank deposits and net cash in hand.</div>
                </div>
                <div class="d-flex gap-2">
                  <button type="button" class="btn btn-outline-secondary btn-sm" id="chRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                  <button type="button" class="btn btn-success btn-sm" id="chToggleFormBtn"><i class="bi bi-plus-lg me-1"></i>Record Handover</button>
                </div>
              </div>
              <div id="chFeedback" class="small mb-2" role="status" aria-live="polite"></div>
              <div id="chFormCard" class="card border shadow-sm mb-3 d-none"><div class="card-body">
                <h6 class="fw-bold mb-3"><i class="bi bi-cash-stack text-success me-2"></i>Record Staff Cash Handover</h6>
                <form id="chCreateForm" class="row g-2 align-items-end">
                  <div class="col-md-3" id="chStaffWrap"><label class="form-label small fw-semibold" for="chStaffSelect">Staff Member</label><select id="chStaffSelect" class="form-select form-select-sm"></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="chAmount">Amount (৳)</label><input id="chAmount" type="number" step="0.01" min="1" class="form-control form-control-sm" required placeholder="0.00"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="chDate">Handover Date</label><input id="chDate" type="date" class="form-control form-control-sm" value="${new Date().toISOString().slice(0,10)}" required></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="chMethod">Method</label><select id="chMethod" class="form-select form-select-sm"><option value="cash">Cash</option><option value="bank">Bank Deposit</option><option value="mfs">MFS (bKash/Nagad)</option></select></div>
                  <div class="col-md-3"><label class="form-label small fw-semibold" for="chNote">Reference / Note</label><input id="chNote" class="form-control form-control-sm" maxlength="500" placeholder="Receipt / deposit ref"></div>
                  <div class="col-12 d-flex justify-content-end gap-2 mt-2">
                    <button type="button" class="btn btn-outline-secondary btn-sm" id="chCancelBtn">Cancel</button>
                    <button type="submit" class="btn btn-success btn-sm" id="chSubmitBtn"><i class="bi bi-check2-circle me-1"></i>Save Handover</button>
                  </div>
                </form>
              </div></div>
              <div class="row g-3 mb-3" id="chKpiRow"></div>
              <div class="card border-0 shadow-sm mb-3">
                <div class="card-header bg-white fw-bold small">Per-Staff Cash Reconciliation (Collected − Verified = Cash in Hand)</div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0">
                  <thead class="table-light"><tr><th>Staff Member</th><th>Role</th><th class="text-end">Cash Collected</th><th class="text-end">Verified Handed Over</th><th class="text-end">Pending Verification</th><th class="text-end">Net Cash in Hand</th></tr></thead>
                  <tbody id="chStaffSummaryBody"><tr><td colspan="6" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading reconciliation…</td></tr></tbody>
                </table></div>
              </div>
              <div class="card border-0 shadow-sm">
                <div class="card-header bg-white fw-bold small">Handover History Ledger</div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0">
                  <thead class="table-light"><tr><th>Date</th><th>Staff</th><th class="text-end">Amount</th><th>Method</th><th>Reference</th><th>Status</th><th>Verified By</th><th class="text-end">Action</th></tr></thead>
                  <tbody id="chHistoryBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading handovers…</td></tr></tbody>
                </table></div>
              </div>
            </section>`;

            const loadData = async () => {
                const fb = document.getElementById('chFeedback');
                try {
                    const res = await jsonFetch('/api/reports/cash-handovers');
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load cash handovers');
                    const t = res.totals || {};
                    document.getElementById('chKpiRow').innerHTML = `
                      <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Staff Cash Collected</div><div class="fs-4 fw-bold text-dark">${esc(fmtTk(t.total_collected))}</div>${t.unattributed_cash > 0 ? `<div class="small text-muted">+ ${esc(fmtTk(t.unattributed_cash))} legacy unattributed</div>` : ''}</div></div></div>
                      <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Verified Handed Over</div><div class="fs-4 fw-bold text-success">${esc(fmtTk(t.total_verified))}</div></div></div></div>
                      <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Pending Verification</div><div class="fs-4 fw-bold text-warning-emphasis">${esc(fmtTk(t.total_pending))}</div></div></div></div>
                      <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Net Cash in Hand</div><div class="fs-4 fw-bold ${Number(t.total_cash_in_hand) > 0 ? 'text-danger' : 'text-success'}">${esc(fmtTk(t.total_cash_in_hand))}</div></div></div></div>`;

                    const sel = document.getElementById('chStaffSelect');
                    if (sel) {
                        const opts = Array.isArray(res.staffOptions) ? res.staffOptions : [];
                        sel.innerHTML = opts.map(u => `<option value="${esc(u.id)}">${esc(u.name)} (${esc(u.role)})</option>`).join('');
                        if (!canVerify) document.getElementById('chStaffWrap')?.classList.add('d-none');
                    }

                    const staffRows = Array.isArray(res.staffSummary) ? res.staffSummary : [];
                    document.getElementById('chStaffSummaryBody').innerHTML = staffRows.length
                        ? staffRows.map(r => `<tr>
                            <td class="fw-semibold">${esc(r.staff_name)}</td>
                            <td><span class="badge text-bg-light border">${esc(r.role)}</span></td>
                            <td class="text-end">${esc(fmtTk(r.cash_collected))}</td>
                            <td class="text-end text-success fw-semibold">${esc(fmtTk(r.verified_handed_over))}</td>
                            <td class="text-end text-warning-emphasis">${esc(fmtTk(r.pending_verification))}</td>
                            <td class="text-end fw-bold ${r.net_cash_in_hand > 0 ? 'text-danger' : 'text-success'}">${esc(fmtTk(r.net_cash_in_hand))}</td>
                          </tr>`).join('')
                        : '<tr><td colspan="6" class="text-center text-muted py-3">No staff accounts found.</td></tr>';

                    const hist = Array.isArray(res.handovers) ? res.handovers : [];
                    document.getElementById('chHistoryBody').innerHTML = hist.length
                        ? hist.map(h => `<tr>
                            <td class="small">${esc(fmtDate(h.handover_date))}</td>
                            <td class="fw-semibold">${esc(h.staff_name)}</td>
                            <td class="text-end fw-semibold">${esc(fmtTk(h.amount))}</td>
                            <td><span class="badge text-bg-light border text-uppercase">${esc(h.payment_method)}</span></td>
                            <td class="small text-muted">${esc(h.reference_note || '—')}</td>
                            <td><span class="badge ${h.status === 'verified' ? 'text-bg-success' : 'text-bg-warning text-dark'}">${esc(h.status)}</span></td>
                            <td class="small text-muted">${esc(h.verified_by || '—')}</td>
                            <td class="text-end">${h.status === 'pending' && canVerify ? `<button type="button" class="btn btn-sm btn-outline-success" data-ch-verify="${esc(h.id)}"><i class="bi bi-check2-circle me-1"></i>Verify</button>` : '<span class="small text-muted">—</span>'}</td>
                          </tr>`).join('')
                        : '<tr><td colspan="8" class="text-center text-muted py-4">No cash handovers recorded yet.</td></tr>';

                    dynamic.querySelectorAll('[data-ch-verify]').forEach(btn => {
                        btn.addEventListener('click', async () => {
                            const id = btn.dataset.chVerify;
                            btn.disabled = true;
                            btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
                            try {
                                const r = await jsonFetch('/api/reports/cash-handovers/' + encodeURIComponent(id) + '/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                                if (!r || r.success === false) throw new Error(r?.message || 'Verification failed');
                                if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Handover verified.'; }
                                await loadData();
                            } catch (err) {
                                btn.disabled = false;
                                btn.textContent = 'Verify';
                                if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Verification failed'; }
                            }
                        });
                    });
                } catch (err) {
                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Unable to load cash handovers'; }
                }
            };

            document.getElementById('chToggleFormBtn')?.addEventListener('click', () => document.getElementById('chFormCard')?.classList.toggle('d-none'));
            document.getElementById('chCancelBtn')?.addEventListener('click', () => document.getElementById('chFormCard')?.classList.add('d-none'));
            document.getElementById('chRefreshBtn')?.addEventListener('click', () => void loadData());
            document.getElementById('chCreateForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const btn = document.getElementById('chSubmitBtn');
                const fb = document.getElementById('chFeedback');
                btn.disabled = true;
                try {
                    const payload = {
                        staffUserId: canVerify ? document.getElementById('chStaffSelect')?.value : undefined,
                        amount: document.getElementById('chAmount')?.value,
                        handoverDate: document.getElementById('chDate')?.value,
                        paymentMethod: document.getElementById('chMethod')?.value,
                        referenceNote: document.getElementById('chNote')?.value
                    };
                    const r = await jsonFetch('/api/reports/cash-handovers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                    if (!r || r.success === false) throw new Error(r?.message || 'Unable to record handover');
                    e.target.reset();
                    document.getElementById('chDate').value = new Date().toISOString().slice(0, 10);
                    document.getElementById('chFormCard')?.classList.add('d-none');
                    if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Cash handover recorded.'; }
                    await loadData();
                } catch (err) {
                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Unable to record handover'; }
                } finally {
                    btn.disabled = false;
                }
            });

            await loadData();
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };
        window.loadUsageAnalyticsModule = async function loadUsageAnalyticsModule(initialType) {
            purgeStuckBackdrops();
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const dict = translations[lang] || translations.en || {};
            const tr = (key, fallback) => dict[key] || fallback;
            setPageTitleSafe(tr('usage_analytics', 'Data Usage Report'));
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            dynamic.hidden = false;
            const esc = escapeHtml;
            const urlSearch = new URLSearchParams(window.location.search);
            const state = {
                type: initialType === 'hotspot' ? 'hotspot' : 'pppoe',
                period: 'today', startDate: '', endDate: '',
                popId: '', zoneId: urlSearch.get('zone_id') || '', subZoneId: urlSearch.get('sub_zone_id') || '', search: '', sort: 'desc', page: 1, limit: 50,
                pops: [], zones: [], maxTotal: 0
            };
            const dhakaDateIso = (offsetDays = 0) => {
                const now = new Date(Date.now() + offsetDays * 86400000);
                return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
            };
            const fmtBytes = (value) => {
                let bytes = Number(value || 0);
                if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
                const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
                let unit = 0;
                while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
                const text = unit <= 2 ? bytes.toFixed(unit === 2 ? 1 : 0) : bytes.toFixed(2);
                return text.replace(/\.0+$/, '') + ' ' + units[unit];
            };
            const fmtBytesParts = (value) => {
                let bytes = Number(value || 0);
                if (!Number.isFinite(bytes) || bytes <= 0) return { num: '0', unit: 'MB', text: '0 MB' };
                const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
                let unit = 0;
                while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
                const numStr = unit <= 1 ? bytes.toFixed(0) : (unit === 2 ? bytes.toFixed(1).replace(/\.0$/, '') : bytes.toFixed(2));
                return { num: numStr, unit: units[unit], text: numStr + ' ' + units[unit] };
            };
            const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const parseIsoYmd = (iso) => {
                const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '').trim());
                if (!m) return null;
                const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
                if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
                return { y, mo, d };
            };
            const fmtCycleRange = (startIso, endIso) => {
                const s = parseIsoYmd(startIso);
                const e = parseIsoYmd(endIso);
                if (s && e) {
                    const sText = s.y === e.y ? `${s.d} ${MONTHS_SHORT[s.mo - 1]}` : `${s.d} ${MONTHS_SHORT[s.mo - 1]} ${s.y}`;
                    return `${sText} to ${e.d} ${MONTHS_SHORT[e.mo - 1]} ${e.y}`;
                }
                if (s) return `${s.d} ${MONTHS_SHORT[s.mo - 1]} ${s.y}`;
                if (e) return `${e.d} ${MONTHS_SHORT[e.mo - 1]} ${e.y}`;
                return 'Not set';
            };
            const buildDonutBoxHtml = (dlBytes, ulBytes, totalBytes) => {
                const dl = Math.max(0, Number(dlBytes || 0));
                const ul = Math.max(0, Number(ulBytes || 0));
                const sum = dl + ul;
                const totalVal = Math.max(0, Number(totalBytes || sum || 0));
                let arcs = '';
                if (sum > 0) {
                    const dlPermil = Math.round((dl / sum) * 10000) / 10;
                    const ulPermil = Math.max(0, Math.round((1000 - dlPermil) * 10) / 10);
                    if (dl > 0 && dlPermil > 0) {
                        arcs += `<circle class="ua-ring-dl" cx="62" cy="62" r="50" pathLength="1000" fill="none" stroke-width="11" stroke-dasharray="${dlPermil} 1000" stroke-dashoffset="0" transform="rotate(-90 62 62)"></circle>`;
                    }
                    if (ul > 0 && ulPermil > 0) {
                        arcs += `<circle class="ua-ring-ul" cx="62" cy="62" r="50" pathLength="1000" fill="none" stroke-width="11" stroke-dasharray="${ulPermil} 1000" stroke-dashoffset="-${dlPermil}" transform="rotate(-90 62 62)"></circle>`;
                    }
                }
                const totParts = fmtBytesParts(totalVal);
                const dlParts = fmtBytesParts(dl);
                const ulParts = fmtBytesParts(ul);
                return `<div class="ua-donut-box">
                  <div class="ua-donut-ring-wrap">
                    <svg class="ua-donut-svg" viewBox="0 0 124 124" width="124" height="124" role="img" aria-label="${esc(totParts.text)} used in total">
                      <circle class="ua-ring-track" cx="62" cy="62" r="50" fill="none" stroke-width="11"></circle>
                      ${arcs}
                    </svg>
                    <div class="ua-donut-center">
                      <div class="ua-donut-num">${esc(totParts.num)}</div>
                      <div class="ua-donut-unit">${esc(totParts.unit)} used in total</div>
                    </div>
                  </div>
                  <div class="ua-donut-legend">
                    <div class="ua-legend-item">
                      <div class="ua-legend-label"><span class="ua-dot ua-dot-dl" aria-hidden="true"></span><span>${esc(tr('usage_download', 'Download'))}</span></div>
                      <div class="ua-legend-val">${esc(dlParts.text)}</div>
                    </div>
                    <div class="ua-legend-item">
                      <div class="ua-legend-label"><span class="ua-dot ua-dot-ul" aria-hidden="true"></span><span>${esc(tr('usage_upload', 'Upload'))}</span></div>
                      <div class="ua-legend-val">${esc(ulParts.text)}</div>
                    </div>
                  </div>
                </div>`;
            };
            const buildMobileCardHtml = (row, index) => {
                const rank = (state.page - 1) * state.limit + index + 1;
                const rawPhone = String(row.phone || '').trim();
                const telHref = rawPhone.replace(/[^+\d]/g, '');
                const callBtnHtml = (rawPhone && telHref)
                    ? `<a href="tel:${esc(telHref)}" class="ua-call-btn">Call ${esc(rawPhone)}</a>`
                    : '';
                const donutHtml = buildDonutBoxHtml(row.download_bytes, row.upload_bytes, row.total_bytes);
                if (state.type === 'hotspot') {
                    const hsTitle = row.customer_name || row.username || '—';
                    const hsSub = row.customer_name && row.username
                        ? ('ID ' + row.username)
                        : (row.server ? ('Server ' + row.server) : ('ID ' + (row.username || row.voucher_id || '—')));
                    const rawSt = String(row.account_status || '').toLowerCase();
                    const isExpired = rawSt === 'expired' || rawSt === 'disabled' || rawSt === 'suspended'
                        || (row.expires_at && !Number.isNaN(Date.parse(row.expires_at)) && Date.parse(row.expires_at) <= Date.now());
                    const hsPill = isExpired
                        ? '<span class="ua-status-pill ua-status-off">Expired</span>'
                        : '<span class="ua-status-pill ua-status-on">Active</span>';
                    const hsPkg = row.profile || row.package_name || 'Not set';
                    const hsPop = row.pop_name || 'Not set';
                    const hsQuota = Number(row.quota_bytes || 0) > 0 ? fmtBytesParts(row.quota_bytes).text : tr('usage_unlimited', 'Unlimited');
                    return `<article class="ua-mcard">
                      <div class="ua-mcard-head">
                        <div class="ua-mcard-idwrap">
                          <div class="ua-rank-badge">${rank}</div>
                          <div class="ua-mcard-titles">
                            <span class="ua-mcard-name">${esc(hsTitle)}</span>
                            <div class="ua-mcard-sub">${esc(hsSub)}</div>
                          </div>
                        </div>
                        ${hsPill}
                      </div>
                      ${donutHtml}
                      <div class="ua-spec-list">
                        <div class="ua-spec-row"><span class="ua-spec-k">Package</span><span class="ua-spec-v">${esc(hsPkg)}</span></div>
                        <div class="ua-spec-row"><span class="ua-spec-k">POP</span><span class="ua-spec-v">${esc(hsPop)}</span></div>
                        <div class="ua-spec-row"><span class="ua-spec-k">Quota / Limit</span><span class="ua-spec-v">${esc(hsQuota)}</span></div>
                      </div>
                      ${callBtnHtml}
                    </article>`;
                }
                const name = row.full_name || row.username || '—';
                const nameHtml = row.customer_id
                    ? `<a href="/admin/customers/${encodeURIComponent(row.customer_id)}" class="ua-mcard-name">${esc(name)}</a>`
                    : `<span class="ua-mcard-name">${esc(name)}</span>`;
                const idLine = 'ID ' + (row.username || '—');
                const statusPill = row.is_online
                    ? `<span class="ua-status-pill ua-status-on">${esc(tr('online', 'Online'))}</span>`
                    : `<span class="ua-status-pill ua-status-off">${esc(tr('offline', 'Offline'))}</span>`;
                const cycleRangeText = fmtCycleRange(row.cycle_start_date, row.cycle_end_date);
                const cycleTotalText = fmtBytesParts(row.cycle_total_bytes).text;
                const pkgVal = row.package_name || row.profile || 'Not set';
                const popVal = row.pop_name || 'Not set';
                const zoneVal = row.zone_name || 'Not set';
                const subZoneVal = row.sub_zone_name || 'Not set';
                const fupVal = row.fup_throttled
                    ? (tr('fup_throttled_badge', 'Throttled (FUP)') + ' (' + fmtBytes(row.fup_cycle_bytes) + ' / ' + fmtBytes(row.fup_cap_bytes) + ')')
                    : (row.fup_enabled
                        ? (tr('fup_on', 'FUP on') + ' (' + String(row.fup_percent ?? 0) + '%)')
                        : 'Not set');
                return `<article class="ua-mcard">
                  <div class="ua-mcard-head">
                    <div class="ua-mcard-idwrap">
                      <div class="ua-rank-badge">${rank}</div>
                      <div class="ua-mcard-titles">
                        ${nameHtml}
                        <div class="ua-mcard-sub">${esc(idLine)}</div>
                      </div>
                    </div>
                    ${statusPill}
                  </div>
                  ${donutHtml}
                  <div class="ua-cycle-row">
                    <div class="ua-cycle-meta">
                      <div class="ua-cycle-title">Billing cycle usage</div>
                      <div class="ua-cycle-dates">${esc(cycleRangeText)}</div>
                    </div>
                    <div class="ua-cycle-val">${esc(cycleTotalText)}</div>
                  </div>
                  <div class="ua-spec-list">
                    <div class="ua-spec-row"><span class="ua-spec-k">Package</span><span class="ua-spec-v">${esc(pkgVal)}</span></div>
                    <div class="ua-spec-row"><span class="ua-spec-k">POP</span><span class="ua-spec-v">${esc(popVal)}</span></div>
                    <div class="ua-spec-row"><span class="ua-spec-k">Zone</span><span class="ua-spec-v">${esc(zoneVal)}</span></div>
                    <div class="ua-spec-row"><span class="ua-spec-k">Sub-zone</span><span class="ua-spec-v">${esc(subZoneVal)}</span></div>
                    <div class="ua-spec-row"><span class="ua-spec-k">FUP status</span><span class="ua-spec-v">${esc(fupVal)}</span></div>
                  </div>
                  ${callBtnHtml}
                </article>`;
            };
            const periodPills = [
                ['today', tr('usage_today', 'Today')],
                ['yesterday', tr('usage_yesterday', 'Yesterday')],
                ['month', tr('usage_this_month', 'This Month')],
                ['30d', tr('usage_last_30_days', 'Last 30 Days')],
                ['custom', tr('usage_custom', 'Custom')]
            ];
            dynamic.innerHTML = `<section class="admin-view p-3" id="usageAnalyticsView">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div class="d-flex flex-wrap align-items-center gap-2" role="tablist" aria-label="Usage type">
                  <button type="button" class="btn btn-sm" id="uaTabPppoe" role="tab"><i class="bi bi-router me-1"></i>${esc(tr('usage_pppoe', 'PPPoE Usage'))}</button>
                  <button type="button" class="btn btn-sm" id="uaTabHotspot" role="tab"><i class="bi bi-wifi me-1"></i>${esc(tr('usage_hotspot', 'Hotspot Usage'))}</button>
                  <span class="text-muted small ms-1" id="uaRangeLabel"></span>
                </div>
                <button type="button" class="btn btn-success btn-sm" id="uaExportBtn"><i class="bi bi-download me-1"></i>${esc(tr('usage_export_csv', 'Export CSV'))}</button>
              </div>
              <div class="card border-0 shadow-sm mb-3"><div class="card-body py-3">
                <div class="d-flex flex-wrap align-items-end gap-2">
                  <div class="d-flex flex-wrap gap-1" id="uaPeriodPills">
                    ${periodPills.map(([value, label]) => `<button type="button" class="btn btn-sm ua-period-btn" data-ua-period="${value}">${esc(label)}</button>`).join('')}
                  </div>
                  <div id="uaCustomWrap" class="d-none flex-wrap align-items-end gap-2">
                    <div><label class="form-label small fw-semibold mb-1" for="uaStartDate">${esc(tr('start_date', 'Start Date'))}</label><input type="date" class="form-control form-control-sm" id="uaStartDate"></div>
                    <div><label class="form-label small fw-semibold mb-1" for="uaEndDate">${esc(tr('end_date', 'End Date'))}</label><input type="date" class="form-control form-control-sm" id="uaEndDate"></div>
                    <button type="button" class="btn btn-sm btn-success" id="uaCustomApply">${esc(tr('apply', 'Apply'))}</button>
                  </div>
                  <div class="ms-md-auto ua-filter-grid">
                    <input type="search" class="form-control form-control-sm" id="uaSearch" style="min-width:190px" placeholder="${esc(tr('usage_search_placeholder', 'Search name, username or phone'))}" aria-label="${esc(tr('search', 'Search'))}">
                    <select class="form-select form-select-sm" id="uaPopFilter" style="min-width:120px" aria-label="POP"><option value="">${esc(tr('usage_all_pops', 'All POPs'))}</option><option value="direct">Direct Only</option></select>
                    <select class="form-select form-select-sm" id="uaZoneFilter" style="min-width:120px" aria-label="Zone"><option value="">All Zones</option></select>
                    <select class="form-select form-select-sm" id="uaSubZoneFilter" style="min-width:130px" aria-label="Sub-Zone"><option value="">All Sub-Zones</option></select>
                    <select class="form-select form-select-sm" id="uaSort" style="min-width:120px" aria-label="Sort">
                      <option value="desc">${esc(tr('usage_sort_highest', 'Highest first'))}</option>
                      <option value="asc">${esc(tr('usage_sort_lowest', 'Lowest first'))}</option>
                    </select>
                  </div>
                </div>
              </div></div>
              <div id="uaFeedback" class="small mb-2" role="status" aria-live="polite"></div>
              <div class="row g-3 mb-3" id="uaKpiRow"></div>
              <div class="card border-0 shadow-sm ua-results-shell">
                <div class="table-responsive ua-desktop-table-wrap"><table class="table table-hover align-middle mb-0 ua-desktop-table">
                  <thead class="table-light" id="uaTableHead"></thead>
                  <tbody id="uaTableBody"><tr><td class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr></tbody>
                </table></div>
                <div id="uaMobileCards" class="ua-mobile-cards"><div class="ua-mcard ua-mcard-state"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</div></div>
                <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 p-3 ua-pagination-bar">
                  <div class="small text-muted" id="uaPageInfo"></div>
                  <div class="d-flex gap-2">
                    <button type="button" class="btn btn-sm btn-outline-secondary" id="uaPrevPage"><i class="bi bi-chevron-left"></i></button>
                    <button type="button" class="btn btn-sm btn-outline-secondary" id="uaNextPage"><i class="bi bi-chevron-right"></i></button>
                  </div>
                </div>
              </div>
            </section>`;

            const params = (extra) => {
                const p = new URLSearchParams({ type: state.type, period: state.period, sort: state.sort });
                if (state.period === 'custom') { p.set('startDate', state.startDate); p.set('endDate', state.endDate); }
                if (state.popId) p.set('popId', state.popId);
                if (state.type === 'pppoe') {
                    if (state.zoneId) p.set('zone_id', state.zoneId);
                    if (state.subZoneId) p.set('sub_zone_id', state.subZoneId);
                }
                if (state.search) p.set('search', state.search);
                Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
                return p;
            };
            const syncSubZones = () => {
                const szSel = document.getElementById('uaSubZoneFilter');
                if (!szSel) return;
                const zone = (state.zones || []).find(z => String(z.id) === String(state.zoneId));
                const list = (zone && Array.isArray(zone.sub_zones) ? zone.sub_zones : []).filter(s => s.is_active !== false);
                szSel.innerHTML = '<option value="">All Sub-Zones</option>' + list.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
                szSel.value = list.some(s => String(s.id) === String(state.subZoneId)) ? String(state.subZoneId) : '';
                state.subZoneId = szSel.value;
            };
            const syncControls = () => {
                const pppoeTab = document.getElementById('uaTabPppoe');
                const hotspotTab = document.getElementById('uaTabHotspot');
                if (pppoeTab) { pppoeTab.className = 'btn btn-sm ua-tab-btn' + (state.type === 'pppoe' ? ' is-active' : ''); pppoeTab.setAttribute('aria-selected', state.type === 'pppoe' ? 'true' : 'false'); }
                if (hotspotTab) { hotspotTab.className = 'btn btn-sm ua-tab-btn' + (state.type === 'hotspot' ? ' is-active' : ''); hotspotTab.setAttribute('aria-selected', state.type === 'hotspot' ? 'true' : 'false'); }
                const zEl = document.getElementById('uaZoneFilter');
                const szEl = document.getElementById('uaSubZoneFilter');
                if (zEl) zEl.classList.toggle('d-none', state.type !== 'pppoe');
                if (szEl) szEl.classList.toggle('d-none', state.type !== 'pppoe');
                document.querySelectorAll('[data-ua-period]').forEach(btn => {
                    btn.classList.toggle('is-active', btn.dataset.uaPeriod === state.period);
                });
                const customWrap = document.getElementById('uaCustomWrap');
                if (customWrap) { customWrap.classList.toggle('d-none', state.period !== 'custom'); customWrap.classList.toggle('d-flex', state.period === 'custom'); }
            };
            const kpiCard = (label, value, sub, icon) => `<div class="col-6 col-lg-3"><div class="card border-0 shadow-sm h-100"><div class="card-body">
                <div class="small text-muted fw-semibold"><i class="bi ${icon} me-1 text-success"></i>${esc(label)}</div>
                <div class="fs-4 fw-bold mt-1">${esc(value)}</div>
                <div class="small text-muted">${esc(sub || '')}</div></div></div></div>`;
            const renderData = (data) => {
                const summary = data.summary || {};
                const rows = Array.isArray(data.rows) ? data.rows : [];
                state.maxTotal = rows.reduce((max, r) => Math.max(max, Number(r.total_bytes || 0)), 0);
                const rangeLabel = document.getElementById('uaRangeLabel');
                if (rangeLabel && data.range) rangeLabel.textContent = data.range.startDate === data.range.endDate ? data.range.startDate : data.range.startDate + ' → ' + data.range.endDate;
                const top = summary.top_consumer;
                const topName = top ? (top.full_name || top.customer_name || top.username || '—') : '—';
                const kpiRow = document.getElementById('uaKpiRow');
                if (kpiRow) kpiRow.innerHTML =
                    kpiCard(tr('usage_total_download', 'Total Download'), fmtBytes(summary.total_download_bytes), '', 'bi-arrow-down-circle') +
                    kpiCard(tr('usage_total_upload', 'Total Upload'), fmtBytes(summary.total_upload_bytes), '', 'bi-arrow-up-circle') +
                    kpiCard(tr('usage_combined', 'Combined Traffic'), fmtBytes(summary.total_bytes), Number(summary.active_consumers_count || 0) + ' ' + tr('usage_active_consumers', 'Active consumers'), 'bi-activity') +
                    kpiCard(tr('usage_top_consumer', 'Top Data Consumer'), top ? fmtBytes(top.total_bytes) : '—', topName + (top && top.username ? ' (' + top.username + ')' : ''), 'bi-trophy');
                const head = document.getElementById('uaTableHead');
                const body = document.getElementById('uaTableBody');
                const mobileCards = document.getElementById('uaMobileCards');
                const quotaHead = state.type === 'hotspot' ? `<th class="text-end">${esc(tr('usage_quota', 'Quota / Limit'))}</th>` : '';
                const zoneHead = state.type === 'pppoe' ? `<th>Zone / Sub-Zone</th>` : '';
                const fupHead = state.type === 'pppoe' ? `<th>${esc(tr('fup_status', 'FUP'))}</th>` : '';
                const cycleHead = state.type === 'pppoe' ? `<th class="text-end">${esc(tr('usage_billing_cycle', 'Billing Cycle'))}</th>` : '';
                if (head) head.innerHTML = `<tr><th>#</th><th>${esc(tr('customer', 'Customer'))}</th><th>POP / ${esc(tr('package', 'Package'))}</th>${zoneHead}<th class="text-end">${esc(tr('usage_download', 'Download'))}</th><th class="text-end">${esc(tr('usage_upload', 'Upload'))}</th><th>${esc(tr('usage_total_used', 'Total Used'))}</th>${quotaHead}${cycleHead}${fupHead}<th>${esc(tr('status', 'Status'))}</th></tr>`;
                if (body) {
                    if (!rows.length) {
                        body.innerHTML = `<tr><td colspan="${state.type === 'pppoe' ? 10 : 8}" class="text-center text-muted py-4">${esc(tr('usage_no_data', 'No usage recorded for this period.'))}</td></tr>`;
                    } else {
                        body.innerHTML = rows.map((row, index) => {
                            const name = row.full_name || row.customer_name || row.username || '—';
                            const nameCell = state.type === 'pppoe' && row.customer_id
                                ? `<a href="/admin/customers/${encodeURIComponent(row.customer_id)}" class="fw-semibold text-decoration-none">${esc(name)}</a>`
                                : `<span class="fw-semibold">${esc(name)}</span>`;
                            const pct = state.maxTotal > 0 ? Math.max(2, Math.round(Number(row.total_bytes || 0) / state.maxTotal * 100)) : 0;
                            const zoneLabel = [row.zone_name, row.sub_zone_name].filter(Boolean).join(' · ') || '—';
                            const zoneCell = state.type === 'pppoe' ? `<td data-label="Zone / Sub-Zone" class="small">${esc(zoneLabel)}</td>` : '';
                            const quotaCell = state.type === 'hotspot'
                                ? `<td data-label="${esc(tr('usage_quota', 'Quota / Limit'))}" class="text-end">${Number(row.quota_bytes || 0) > 0 ? esc(fmtBytes(row.quota_bytes)) : esc(tr('usage_unlimited', 'Unlimited'))}</td>` : '';
                            const fupLabel = esc(tr('fup_status', 'FUP Status'));
                            const fupCell = state.type === 'pppoe'
                                ? (row.fup_throttled
                                    ? `<td data-label="${fupLabel}"><span class="badge text-bg-danger">${esc(tr('fup_throttled_badge', 'Throttled (FUP)'))}</span><div class="small text-muted mt-1">${esc(fmtBytes(row.fup_cycle_bytes))} / ${esc(fmtBytes(row.fup_cap_bytes))}</div></td>`
                                    : (row.fup_enabled
                                        ? `<td data-label="${fupLabel}"><span class="badge text-bg-light border">${esc(tr('fup_on', 'FUP on'))} ${esc(String(row.fup_percent ?? 0))}%</span><div class="progress mt-1" style="height:5px"><div class="progress-bar ${Number(row.fup_percent||0)>=Number(row.fup_warn_percent||80)?'bg-warning':'bg-success'}" style="width:${Math.min(100,Number(row.fup_percent||0))}%"></div></div></td>`
                                        : `<td data-label="${fupLabel}" class="text-muted">—</td>`))
                                : '';
                            const cycleCell = state.type === 'pppoe'
                                ? `<td data-label="${esc(tr('usage_billing_cycle', 'Billing Cycle Usage'))}" class="text-end"><div class="fw-semibold">${esc(fmtBytes(row.cycle_total_bytes))}</div><div class="small text-muted mt-1">${esc(row.cycle_start_date || '—')} → ${esc(row.cycle_end_date || '—')}</div></td>` : '';
                            const onlineBadge = row.is_online
                                ? `<span class="badge text-bg-success">${esc(tr('online', 'Online'))}</span>`
                                : `<span class="badge text-bg-secondary">${esc(tr('offline', 'Offline'))}</span>`;
                            return `<tr>
                              <td data-label="Rank" class="text-muted">${(state.page - 1) * state.limit + index + 1}</td>
                              <td data-label="${esc(tr('customer', 'Customer'))}">${nameCell}<div class="small text-muted">${esc(row.username || '')}${row.phone ? ' · ' + esc(row.phone) : ''}</div></td>
                              <td data-label="POP / ${esc(tr('package', 'Package'))}"><span class="badge text-bg-light border">${esc(row.pop_name || '—')}</span><div class="small text-muted mt-1">${esc(row.package_name || row.profile || '')}</div></td>
                              ${zoneCell}
                              <td data-label="${esc(tr('usage_download', 'Download'))}" class="text-end">${esc(fmtBytes(row.download_bytes))}</td>
                              <td data-label="${esc(tr('usage_upload', 'Upload'))}" class="text-end">${esc(fmtBytes(row.upload_bytes))}</td>
                              <td data-label="${esc(tr('usage_total_used', 'Total Used'))}"><div class="fw-semibold">${esc(fmtBytes(row.total_bytes))}</div><div class="progress" style="height:6px"><div class="progress-bar bg-success" style="width:${pct}%"></div></div></td>
                              ${quotaCell}${cycleCell}${fupCell}
                              <td data-label="${esc(tr('status', 'Status'))}">${onlineBadge}</td>
                            </tr>`;
                        }).join('');
                    }
                }
                if (mobileCards) {
                    mobileCards.innerHTML = rows.length
                        ? rows.map((row, index) => buildMobileCardHtml(row, index)).join('')
                        : `<div class="ua-mcard ua-mcard-state">${esc(tr('usage_no_data', 'No usage recorded for this period.'))}</div>`;
                }
                const pagination = data.pagination || {};
                const pageInfo = document.getElementById('uaPageInfo');
                if (pageInfo) pageInfo.textContent = (pagination.total_rows || 0) + ' · ' + state.page + ' / ' + (pagination.total_pages || 1);
                const prev = document.getElementById('uaPrevPage');
                const next = document.getElementById('uaNextPage');
                if (prev) prev.disabled = state.page <= 1;
                if (next) next.disabled = state.page >= (pagination.total_pages || 1);
                if (Array.isArray(data.pops)) {
                    const popSelect = document.getElementById('uaPopFilter');
                    if (popSelect && popSelect.options.length <= 1) {
                        data.pops.forEach(pop => {
                            const option = document.createElement('option');
                            option.value = String(pop.id);
                            option.textContent = pop.name;
                            popSelect.appendChild(option);
                        });
                        popSelect.value = state.popId;
                    }
                }
            };
            let requestSeq = 0;
            const loadData = async () => {
                const seq = ++requestSeq;
                const feedback = document.getElementById('uaFeedback');
                if (feedback) feedback.textContent = '';
                syncControls();
                try {
                    const data = await jsonFetch('/api/reports/usage-analytics?' + params({ page: state.page, limit: state.limit }).toString());
                    if (seq !== requestSeq) return;
                    if (!data || data.success === false) throw new Error(data?.message || 'Unable to load usage analytics.');
                    renderData(data);
                } catch (error) {
                    if (seq !== requestSeq) return;
                    if (feedback) feedback.innerHTML = '<span class="text-danger">' + esc(error.message || 'Unable to load usage analytics.') + '</span>';
                    const body = document.getElementById('uaTableBody');
                    if (body) body.innerHTML = '<tr><td colspan="' + (state.type === 'pppoe' ? 10 : 8) + '" class="text-center text-danger py-4">' + esc(error.message || 'Unable to load usage analytics.') + '</td></tr>';
                    const mobileCards = document.getElementById('uaMobileCards');
                    if (mobileCards) mobileCards.innerHTML = '<div class="ua-mcard ua-mcard-state text-danger">' + esc(error.message || 'Unable to load usage analytics.') + '</div>';
                }
            };
            document.getElementById('uaTabPppoe')?.addEventListener('click', () => { state.type = 'pppoe'; state.page = 1; void loadData(); });
            document.getElementById('uaTabHotspot')?.addEventListener('click', () => { state.type = 'hotspot'; state.page = 1; void loadData(); });
            document.querySelectorAll('[data-ua-period]').forEach(btn => btn.addEventListener('click', () => {
                state.period = btn.dataset.uaPeriod;
                state.page = 1;
                if (state.period === 'custom') {
                    const sEl = document.getElementById('uaStartDate');
                    const eEl = document.getElementById('uaEndDate');
                    if (sEl && !sEl.value) sEl.value = dhakaDateIso(-6);
                    if (eEl && !eEl.value) eEl.value = dhakaDateIso(0);
                    syncControls();
                    return;
                }
                void loadData();
            }));
            document.getElementById('uaCustomApply')?.addEventListener('click', () => {
                const start = document.getElementById('uaStartDate')?.value || '';
                const end = document.getElementById('uaEndDate')?.value || '';
                const feedback = document.getElementById('uaFeedback');
                if (!start || !end) {
                    if (feedback) feedback.innerHTML = '<span class="text-danger">Please select both start and end dates.</span>';
                    return;
                }
                if (start > end) {
                    if (feedback) feedback.innerHTML = '<span class="text-danger">Start date must not be after end date.</span>';
                    return;
                }
                state.startDate = start;
                state.endDate = end;
                state.page = 1;
                void loadData();
            });
            let searchTimer = null;
            document.getElementById('uaSearch')?.addEventListener('input', (event) => {
                window.clearTimeout(searchTimer);
                searchTimer = window.setTimeout(() => { state.search = event.target.value.trim(); state.page = 1; void loadData(); }, 350);
            });
            document.getElementById('uaPopFilter')?.addEventListener('change', (event) => { state.popId = event.target.value; state.page = 1; void loadData(); });
            document.getElementById('uaZoneFilter')?.addEventListener('change', (event) => { state.zoneId = event.target.value; state.subZoneId = ''; syncSubZones(); state.page = 1; void loadData(); });
            document.getElementById('uaSubZoneFilter')?.addEventListener('change', (event) => { state.subZoneId = event.target.value; state.page = 1; void loadData(); });
            document.getElementById('uaSort')?.addEventListener('change', (event) => { state.sort = event.target.value; state.page = 1; void loadData(); });
            document.getElementById('uaPrevPage')?.addEventListener('click', () => { if (state.page > 1) { state.page--; void loadData(); } });
            document.getElementById('uaNextPage')?.addEventListener('click', () => { state.page++; void loadData(); });
            document.getElementById('uaExportBtn')?.addEventListener('click', async () => {
                const btn = document.getElementById('uaExportBtn');
                const feedback = document.getElementById('uaFeedback');
                if (feedback) feedback.textContent = '';
                const origHtml = btn ? btn.innerHTML : '';
                if (btn) {
                    btn.disabled = true;
                    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Exporting…';
                }
                try {
                    const url = '/api/reports/usage-analytics?' + params({ format: 'csv' }).toString();
                    const resp = await fetch(url, { credentials: 'same-origin' });
                    if (!resp.ok) {
                        let msg = 'Export failed (HTTP ' + resp.status + ')';
                        try { const errJson = await resp.json(); if (errJson?.message) msg = errJson.message; } catch (_) {}
                        throw new Error(msg);
                    }
                    const blob = await resp.blob();
                    const disp = resp.headers.get('Content-Disposition') || '';
                    const m = disp.match(/filename="([^"]+)"/i);
                    const filename = m ? m[1] : `usage-analytics-${state.type}.csv`;
                    const a = document.createElement('a');
                    const objUrl = URL.createObjectURL(blob);
                    a.href = objUrl;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(objUrl);
                } catch (err) {
                    if (feedback) feedback.innerHTML = '<div class="alert alert-danger py-2 px-3 mb-0">' + esc(err?.message || 'Unable to export CSV.') + '</div>';
                } finally {
                    if (btn) {
                        btn.disabled = false;
                        btn.innerHTML = origHtml;
                    }
                }
            });
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
            const loadZonesPromise = jsonFetch('/api/zones').then(zr => {
                state.zones = (Array.isArray(zr?.zones) ? zr.zones : []).filter(z => z.is_active !== false);
                const zSel = document.getElementById('uaZoneFilter');
                if (zSel) {
                    zSel.innerHTML = '<option value="">All Zones</option>' + state.zones.map(z => `<option value="${esc(z.id)}">${esc(z.name)}</option>`).join('');
                    zSel.value = state.zoneId;
                }
                syncSubZones();
            }).catch(() => {});
            if (state.zoneId || state.subZoneId) await loadZonesPromise;
            await loadData();
        };

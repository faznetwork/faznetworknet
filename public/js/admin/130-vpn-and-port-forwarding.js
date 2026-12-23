        window.loadVpnModule = async function() {
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            setPageTitleSafe('VPN Server');
            const esc = escapeHtml;
            root.innerHTML = '<section class="p-2 p-md-3" id="vpnChrHubSection"><div class="text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading MikroTik CHR SSTP Hub…</div></section>';

            const fmtDaysLeft = iso => {
                if (!iso) return '—';
                const diff = new Date(iso).getTime() - Date.now();
                const days = Math.ceil(diff / 86400000);
                if (!Number.isFinite(days)) return '—';
                return days <= 0 ? 'Expired' : days + 'd left';
            };
            const badgeForStatus = st => {
                const s = String(st || '').toLowerCase();
                if (s === 'online' || s === 'connected') return 'text-bg-success';
                if (s === 'provisioned' || s === 'ready') return 'text-bg-primary';
                if (s === 'pending_chr') return 'text-bg-warning text-dark';
                if (s === 'expired' || s === 'suspended' || s === 'error') return 'text-bg-danger';
                return 'text-bg-secondary';
            };

            try {
                const [clientsData, linuxData, routerVpnData] = await Promise.all([
                    window.jsonFetch('/api/vpn/clients'),
                    window.jsonFetch('/api/vpn/clients?provider=linux_hybrid').catch(() => ({ clients: [], forwards: [] })),
                    window.jsonFetch('/api/router/vpn').catch(err => ({ degraded: true, error: err?.message || 'connection failed', sections: {}, warnings: [] }))
                ]);
                const cfg = clientsData?.config || {};
                const clients = [...(Array.isArray(linuxData?.clients) ? linuxData.clients.map(c => ({ ...c, provider: 'linux_hybrid', sstpUsername: c.username, portForwards: (linuxData.forwards || []).filter(f => String(f.vpn_client_id) === String(c.id)).map(f => ({ purpose: 'fwd', publicPort: f.public_port, targetIp: f.target_ip, targetPort: f.target_port })) })) : []), ...(Array.isArray(clientsData?.clients) ? clientsData.clients.map(c => ({ ...c, provider: 'chr', protocol: 'sstp' })) : [])];
                const pendingCount = clients.filter(c => c.dbStatus === 'pending_chr').length;
                const activeCount = clients.filter(c => ['online', 'provisioned', 'offline'].includes(c.status)).length;
                const chrBadgeCls = badgeForStatus(cfg.status);
                const chrStatusText = cfg.configured ? String(cfg.status || 'ready').toUpperCase() : 'PENDING CHR';

                const clientRows = clients.length ? clients.map(c => {
                    const fwds = (c.portForwards || []).map(f =>
                        '<span class="badge text-bg-light border font-monospace me-1" title="' + esc(f.targetIp + ':' + f.targetPort) + '">' + esc(f.purpose.toUpperCase()) + ':' + esc(f.publicPort) + '</span>'
                    ).join('') || '<span class="text-muted small">None</span>';
                    const suspended = c.dbStatus === 'suspended' || c.dbStatus === 'expired';
                    const expDate = c.expiresAt ? new Date(c.expiresAt).toLocaleDateString() : '—';
                    return '<tr>'
                        + '<td><div class="fw-semibold">' + esc(c.label) + '</div><div class="small text-muted">' + (c.notes ? esc(c.notes) : 'Auto-suspend: ' + (c.autoSuspend ? 'On' : 'Off')) + '</div></td>'
                        +  '<td><div class="font-monospace">' + esc(c.sstpUsername || '—') + '</div><div class="small text-muted">' + esc(c.provider === 'linux_hybrid' ? 'Linux Hybrid' : 'CHR Legacy') + ' · ' + esc(String(c.protocol || 'sstp').toUpperCase()) + '</div></td>'
                        +  '<td class="font-monospace fw-semibold">' + esc(c.staticIp || '—') + (c.virtualOltIp ? '<div class="small fw-normal text-muted">OLT ' + esc(c.virtualOltIp) + (c.realOltIp ? ' → ' + esc(c.realOltIp) : '') + '</div>' : '') + '</td>'
                        + '<td>' + fwds + '</td>'
                        + '<td><div>' + esc(expDate) + '</div><div class="small ' + (fmtDaysLeft(c.expiresAt) === 'Expired' ? 'text-danger fw-semibold' : 'text-muted') + '">' + esc(fmtDaysLeft(c.expiresAt)) + '</div></td>'
                        + '<td><span class="badge ' + badgeForStatus(c.status) + '">' + esc(String(c.status || 'pending_chr').replace(/_/g, ' ')) + '</span></td>'
                        + '<td class="text-nowrap"><div class="d-flex flex-wrap gap-1">'
                        + '<button type="button" class="btn btn-sm btn-outline-primary" data-vpn-action="script" data-vpn-id="' + esc(c.id) + '" title="Credentials and script">Credentials &amp; Script</button>'
                        + '<button type="button" class="btn btn-sm btn-outline-secondary" data-vpn-action="renew" data-vpn-id="' + esc(c.id) + '">Renew +30d</button>'
                        + '<button type="button" class="btn btn-sm btn-outline-warning" data-vpn-action="' + (suspended ? 'resume' : 'suspend') + '" data-vpn-id="' + esc(c.id) + '">' + (suspended ? 'Resume' : 'Suspend') + '</button>'
                        + '<button type="button" class="btn btn-sm btn-outline-danger" data-vpn-action="delete" data-vpn-id="' + esc(c.id) + '">Delete</button>'
                        + '</div></td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No tenant VPN accounts yet. Click <strong>+ Assign Tenant VPN</strong> to stage or provision one.</td></tr>';

                const sections = routerVpnData.sections || {};
                const warnings = Array.isArray(routerVpnData.warnings) ? routerVpnData.warnings : [];
                const configs = [
                    {key:'wireguard',title:'WireGuard Interfaces',columns:[['name','Name'],['listenPort','Listen port'],['mtu','MTU'],['disabled','Disabled']]},
                    {key:'l2tp',title:'L2TP Server',columns:[['enabled','Enabled'],['useIpsec','Use IPsec'],['defaultProfile','Default profile'],['authentication','Authentication'],['maxSessions','Max sessions']]},
                    {key:'sstp',title:'SSTP Server',columns:[['enabled','Enabled'],['port','Port'],['certificate','Certificate'],['authentication','Authentication'],['defaultProfile','Default profile']]},
                    {key:'openvpn',title:'OpenVPN Server',columns:[['enabled','Enabled'],['port','Port'],['mode','Mode'],['certificate','Certificate'],['authentication','Authentication'],['defaultProfile','Default profile']]},
                    {key:'ipsecPeers',title:'IPsec Peers',columns:[['name','Name'],['address','Peer address'],['localAddress','Local address'],['profile','Profile'],['exchangeMode','Exchange mode'],['disabled','Disabled']]}
                ];
                const renderRouterSection = config => {
                    const rows = Array.isArray(sections[config.key]) ? sections[config.key] : [];
                    return '<div class="card border rounded-4 mb-3"><div class="card-header bg-white d-flex justify-content-between align-items-center gap-2"><strong>' + esc(config.title) + '</strong><span class="badge text-bg-light border">' + rows.length + '</span></div><div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr>' + config.columns.map(col => '<th>' + esc(col[1]) + '</th>').join('') + '</tr></thead><tbody>' +
                        (rows.length ? rows.map(row => '<tr>' + config.columns.map(col => {
                            let value = row[col[0]];
                            if (typeof value === 'boolean') value = value ? 'Yes' : 'No';
                            return '<td class="text-break">' + esc(value === null || value === undefined || value === '' ? '—' : String(value)) + '</td>';
                        }).join('') + '</tr>').join('') : '<tr><td colspan="' + config.columns.length + '" class="text-center text-muted py-3">No entries returned.</td></tr>') +
                        '</tbody></table></div></div>';
                };

                root.innerHTML = `<section class="p-2 p-md-3" id="vpnChrHubSection">
                  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                    <div>
                      <h2 class="h4 fw-bold mb-1">VPN Server (MikroTik CHR Hub)</h2>
                    </div>
                    <div class="d-flex flex-wrap gap-2">
                      <button type="button" class="btn btn-outline-secondary" id="vpnRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      <button type="button" class="btn btn-dark" id="vpnAddClientBtn"><i class="bi bi-plus-lg me-1"></i>Assign Tenant VPN</button>
                      <button type="button" class="btn btn-outline-primary" id="vpnProvisionAllBtn" ${cfg.configured ? '' : 'disabled'}><i class="bi bi-cloud-upload me-1"></i>Provision All Pending (${pendingCount})</button>
                    </div>
                  </div>

                  ${cfg.configured ? '' : '<div class="alert alert-warning d-flex align-items-start gap-2"><i class="bi bi-hourglass-split fs-5"></i><div><strong>Waiting for Cloud VPS Public IP (Pending CHR Mode).</strong> You can already create tenant VPN accounts, auto-allocate Static IPs &amp; ports, and preview client scripts. As soon as you enter the CHR Public IP &amp; API credentials below and click <strong>Bootstrap SSTP Server</strong> or <strong>Provision All Pending</strong>, all staged accounts will sync automatically.</div></div>'}

                  <div class="row g-3 mb-4">
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">CHR Status</div><div class="mt-1"><span class="badge ${chrBadgeCls} fs-6">${esc(chrStatusText)}</span></div><div class="small text-muted mt-1 font-monospace">${esc(cfg.publicHost ? cfg.publicHost + ':' + cfg.sstpPort : 'No Public IP set')}</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Tenant VPN Accounts</div><div class="fs-3 fw-bold">${clients.length}</div><div class="small text-muted">${activeCount} active · ${pendingCount} pending CHR</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Next Auto Static IP</div><div class="fs-5 fw-bold font-monospace mt-1">${esc(clientsData?.nextStaticIp || 'Pool full')}</div><div class="small text-muted">Next port: ${esc(clientsData?.nextPublicPort || '—')}</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">30-Day Auto-Expiry</div><div class="fs-5 fw-bold text-secondary mt-1">Enabled</div><div class="small text-muted">Auto-disables expired SSTP secrets</div></div></div></div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2 py-3">
                      <strong><i class="bi bi-hdd-network text-secondary me-2"></i>CHR Hub Configuration &amp; SSTP Bootstrap</strong>
                      <div class="d-flex flex-wrap gap-2">
                        <button type="button" class="btn btn-sm btn-outline-primary" id="vpnTestChrBtn">Test CHR Connection</button>
                        <button type="button" class="btn btn-sm btn-outline-secondary" id="vpnBootstrapChrBtn">Bootstrap SSTP Server</button>
                      </div>
                    </div>
                    <div class="card-body">
                      <form id="vpnChrConfigForm">
                        <div class="row g-3">
                          <div class="col-md-4"><label class="form-label small fw-semibold">Hub Name</label><input class="form-control form-control-sm" name="name" value="${esc(cfg.name || 'Primary CHR Hub')}" maxlength="120"></div>
                          <div class="col-md-4"><label class="form-label small fw-semibold">CHR Public IP / Host <span class="text-muted fw-normal">(leave blank for Pending CHR)</span></label><input class="form-control form-control-sm font-monospace" name="publicHost" value="${esc(cfg.publicHost || '')}" placeholder="e.g. 203.0.113.10"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">API Port</label><input class="form-control form-control-sm" type="number" name="apiPort" value="${esc(cfg.apiPort || 8728)}"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">SSTP Port</label><input class="form-control form-control-sm" type="number" name="sstpPort" value="${esc(cfg.sstpPort || 443)}"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">CHR API Username</label><input class="form-control form-control-sm" name="apiUsername" value="${esc(cfg.apiUsername || '')}" autocomplete="off"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">CHR API Password ${cfg.hasApiPassword ? '<span class="badge text-bg-success ms-1">Encrypted</span>' : ''}</label><input class="form-control form-control-sm" type="password" name="apiPassword" placeholder="${cfg.hasApiPassword ? 'Leave blank to keep stored' : 'Enter CHR API password'}" autocomplete="new-password"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">IP Pool Name</label><input class="form-control form-control-sm font-monospace" name="ipPoolName" value="${esc(cfg.ipPoolName || 'vpn-sstp-pool')}"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Local Gateway IP</label><input class="form-control form-control-sm font-monospace" name="localAddress" value="${esc(cfg.localAddress || '10.99.0.1')}"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Pool Start IP</label><input class="form-control form-control-sm font-monospace" name="poolStartIp" value="${esc(cfg.poolStartIp || '10.99.0.10')}"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Pool End IP</label><input class="form-control form-control-sm font-monospace" name="poolEndIp" value="${esc(cfg.poolEndIp || '10.99.0.250')}"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">PPP Profile</label><input class="form-control form-control-sm font-monospace" name="pppProfileName" value="${esc(cfg.pppProfileName || 'vpn-sstp-profile')}"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">SSL Certificate</label><input class="form-control form-control-sm font-monospace" name="certificateName" value="${esc(cfg.certificateName || 'sstp-server-cert')}"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">Port Fwd Start</label><input class="form-control form-control-sm" type="number" name="portForwardStart" value="${esc(cfg.portForwardStart || 10000)}"></div>
                        </div>
                        <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mt-3">
                          <div id="vpnChrStatusMsg" class="small text-muted" role="status">${cfg.lastError ? '<span class="text-danger">' + esc(cfg.lastError) + '</span>' : ''}</div>
                          <button type="submit" class="btn btn-sm btn-dark" id="vpnChrConfigSaveBtn">Save CHR Configuration</button>
                        </div>
                      </form>
                    </div>
                  </div>

                  <div id="vpnAddClientDrawer" class="card border shadow-sm rounded-4 mb-4 d-none">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center"><strong>Assign New Tenant VPN Account</strong><button type="button" class="btn btn-sm btn-outline-secondary" id="vpnCloseDrawerBtn">Close</button></div>
                    <div class="card-body">
                      <form id="vpnCreateClientForm">
                        <div class="row g-3">
                          <div class="col-md-4"><label class="form-label small fw-semibold">Tenant / ISP Label *</label><input class="form-control form-control-sm" name="label" required maxlength="160" placeholder="e.g. Dhaka North POP"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">SSTP Username <span class="text-muted fw-normal">(auto if blank)</span></label><input class="form-control form-control-sm font-monospace" name="sstpUsername" maxlength="80" placeholder="vpn-tenant-01"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">SSTP Password <span class="text-muted fw-normal">(auto if blank)</span></label><input class="form-control form-control-sm font-monospace" name="sstpPassword" maxlength="120" placeholder="Auto-generated strong key"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Provider</label><select class="form-select form-select-sm" name="provider" id="vpnProvider"><option value="linux_hybrid" selected>Linux Hybrid VPN</option><option value="chr">MikroTik CHR (Legacy)</option></select></div>
                          <div class="col-md-3" data-vpn-linux><label class="form-label small fw-semibold">Protocol</label><select class="form-select form-select-sm" name="protocol" id="vpnProtocol"><option value="sstp" selected>SSTP (RouterOS v6 &amp; v7)</option><option value="wireguard">WireGuard (RouterOS v7)</option></select></div>
                          <div class="col-md-2" data-vpn-linux><label class="form-label small fw-semibold">Tenant ID *</label><input class="form-control form-control-sm" type="number" name="tenantId" min="1" placeholder="1"></div>
                          <div class="col-md-3" data-vpn-linux><label class="form-label small fw-semibold">Local OLT IP <span class="text-muted fw-normal">(optional)</span></label><input class="form-control form-control-sm font-monospace" name="realOltIp" placeholder="172.21.21.2"></div>
                          <div class="col-md-6 d-none" id="vpnWgKeyWrap"><label class="form-label small fw-semibold">WireGuard Public Key *</label><input class="form-control form-control-sm font-monospace" name="wgPublicKey" maxlength="44" placeholder="RouterOS v7 wg-faz public key"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">Validity (Days)</label><input class="form-control form-control-sm" type="number" name="validityDays" value="30" min="1" max="3650"></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoApiPort" id="vpnAutoApiPort"><label class="form-check-label small" for="vpnAutoApiPort">Auto-allocate API port (8728)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoOltPort" id="vpnAutoOltPort"><label class="form-check-label small" for="vpnAutoOltPort">Auto-allocate OLT port (443)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoSuspend" id="vpnAutoSuspend" checked><label class="form-check-label small" for="vpnAutoSuspend">30-day auto-suspend</label></div></div>
                          <div class="col-md-3 text-end"><button type="submit" class="btn btn-sm btn-dark" id="vpnCreateClientSaveBtn">Create Tenant VPN</button></div>
                        </div>
                        <div id="vpnCreateClientMsg" class="small mt-2" role="status"></div>
                      </form>
                    </div>
                  </div>

                  <div id="vpnScriptBox" class="card border-primary shadow-sm rounded-4 mb-4 d-none">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center"><strong><i class="bi bi-terminal me-2"></i>Credentials &amp; Script</strong><div class="d-flex gap-2"><button type="button" class="btn btn-sm btn-primary" id="vpnCopyScriptBtn">Copy to Clipboard</button><button type="button" class="btn btn-sm btn-outline-secondary" id="vpnCloseScriptBtn">Close</button></div></div>
                    <div class="card-body"><div id="vpnCredBox" class="mb-3"></div><pre id="vpnScriptPre" class="bg-dark text-light p-3 rounded-3 small mb-0" style="white-space:pre-wrap;word-break:break-all"></pre></div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center py-3"><strong>Tenant VPN Accounts</strong><span class="badge text-bg-light border">${clients.length} accounts</span></div>
                    <div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Tenant / ISP</th><th>Username</th><th>Fixed Static IP</th><th>Forwarded Ports</th><th>Expiry</th><th>Status</th><th>Actions</th></tr></thead><tbody>${clientRows}</tbody></table></div>
                  </div>

                  <details class="card border-0 shadow-sm rounded-4">
                    <summary class="card-header bg-white py-3 fw-bold" style="cursor:pointer"><i class="bi bi-shield-lock text-secondary me-2"></i>Connected Router VPN Inventory (Read-Only)</summary>
                    <div class="card-body">
                      <div class="alert alert-warning small"><i class="bi bi-shield-lock me-2"></i>Read-only for production safety. VPN configuration changes are disabled here to avoid disconnecting remote users.</div>
                      ${routerVpnData.degraded ? '<div class="alert alert-danger">Router VPN inventory is unavailable: ' + esc(routerVpnData.error || 'connection failed') + '</div>' : ''}
                      ${warnings.length ? '<div class="alert alert-info small"><strong>Some sections were unavailable:</strong><ul class="mb-0 mt-1">' + warnings.map(w => '<li>' + esc(w.section) + ': ' + esc(w.message) + '</li>').join('') + '</ul></div>' : ''}
                      ${configs.map(renderRouterSection).join('')}
                    </div>
                  </details>
                </section>`;

                const showScript = (text, manual) => {
                    const box = root.querySelector('#vpnScriptBox'), pre = root.querySelector('#vpnScriptPre');
                    const cred = root.querySelector('#vpnCredBox');
                    if (cred) {
                        const m = manual || {};
                        const rows = [['Server', (m.server || 'vpn.faznetwork.com') + ' / ' + (m.publicHost || '72.62.245.143')], ['Port', m.port || 443], ['Username', m.username], ['Password', m.password], ['VPN IP', m.staticIp], ['OLT IP', m.virtualOltIp ? m.virtualOltIp + (m.realOltIp ? ' → ' + m.realOltIp : '') : m.realOltIp]].filter(r => r[1]);
                        cred.innerHTML = rows.map(r => '<div class="d-flex justify-content-between align-items-center gap-2 py-1 border-bottom"><span class="small text-muted">' + esc(r[0]) + '</span><span class="font-monospace small text-break">' + esc(r[1]) + '</span><button type="button" class="btn btn-sm btn-outline-secondary" data-copy-val="' + esc(r[1]) + '">Copy</button></div>').join('');
                        cred.querySelectorAll('[data-copy-val]').forEach(b => b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(b.dataset.copyVal); b.textContent = 'Copied'; } catch (_) {} }));
                    }
                    if (pre) pre.textContent = text || 'Script unavailable yet — use manual credentials above.';
                    if (box) { box.classList.remove('d-none'); box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
                };

                root.querySelector('#vpnRefreshBtn')?.addEventListener('click', () => void window.loadVpnModule());
                const syncVpnForm = () => {
                    const prov = root.querySelector('#vpnProvider')?.value || 'linux_hybrid';
                    const proto = root.querySelector('#vpnProtocol')?.value || 'sstp';
                    root.querySelectorAll('[data-vpn-linux]').forEach(el => el.classList.toggle('d-none', prov !== 'linux_hybrid'));
                    root.querySelector('#vpnWgKeyWrap')?.classList.toggle('d-none', !(prov === 'linux_hybrid' && proto === 'wireguard'));
                    const pw = root.querySelector('input[name="sstpPassword"]'); if (pw) pw.closest('.col-md-3')?.classList.toggle('d-none', prov === 'linux_hybrid');
                };
                root.querySelector('#vpnProvider')?.addEventListener('change', syncVpnForm);
                root.querySelector('#vpnProtocol')?.addEventListener('change', syncVpnForm);
                syncVpnForm();
                root.querySelector('#vpnAddClientBtn')?.addEventListener('click', () => root.querySelector('#vpnAddClientDrawer')?.classList.toggle('d-none'));
                root.querySelector('#vpnCloseDrawerBtn')?.addEventListener('click', () => root.querySelector('#vpnAddClientDrawer')?.classList.add('d-none'));
                root.querySelector('#vpnCloseScriptBtn')?.addEventListener('click', () => root.querySelector('#vpnScriptBox')?.classList.add('d-none'));
                root.querySelector('#vpnCopyScriptBtn')?.addEventListener('click', async () => {
                    const text = root.querySelector('#vpnScriptPre')?.textContent || '';
                    if (!text) return;
                    try { await navigator.clipboard.writeText(text); alert('RouterOS SSTP client script copied.'); } catch (_) { alert('Select and copy the script from the box.'); }
                });

                const vpnChrForm = root.querySelector('#vpnChrConfigForm');
                const vpnChrBtn = root.querySelector('#vpnChrConfigSaveBtn');
                const saveVpnChrConfig = async () => {
                    const fd = Object.fromEntries(new FormData(vpnChrForm).entries());
                    const msg = root.querySelector('#vpnChrStatusMsg');
                    if (msg) msg.textContent = 'Saving CHR Hub configuration…';
                    try {
                        const r = await window.jsonFetchStrict('/api/vpn/chr-config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fd) });
                        if (msg) msg.innerHTML = '<span class="text-secondary">' + esc(r.message || 'Saved.') + '</span>';
                        await window.loadVpnModule();
                    } catch (err) {
                        if (msg) msg.innerHTML = '<span class="text-danger">' + esc(err.message || 'Save failed.') + '</span>';
                        throw err;
                    }
                };
                if (vpnChrForm && vpnChrBtn && window.FazDirtySave && window.FazDirtySave.attach) {
                    window.FazDirtySave.attach({
                        container: vpnChrForm,
                        button: vpnChrBtn,
                        mode: 'edit',
                        onSave: saveVpnChrConfig
                    });
                } else {
                    vpnChrForm?.addEventListener('submit', async e => {
                        e.preventDefault();
                        try { await saveVpnChrConfig(); } catch (_) {}
                    });
                }

                const vpnTestBtn = root.querySelector('#vpnTestChrBtn');
                vpnTestBtn?.addEventListener('click', async () => {
                    const msg = root.querySelector('#vpnChrStatusMsg');
                    const run = async () => {
                        if (msg) msg.textContent = 'Testing CHR connection…';
                        try {
                            const r = await window.jsonFetch('/api/vpn/chr-config/test', { method: 'POST' });
                            if (!r) throw new Error('CHR test failed.');
                            if (r.success === true) {
                                if (msg) msg.innerHTML = '<span class="text-secondary">Connected to ' + esc(r.identity || 'CHR') + ' · SSTP ' + (r.sstpEnabled ? 'enabled' : 'disabled') + '</span>';
                            } else if (/pending/i.test(String(r.message || ''))) {
                                if (msg) msg.innerHTML = '<span class="text-warning">' + esc(r.message) + '</span>';
                            } else {
                                throw new Error(r.message || 'CHR test failed.');
                            }
                        } catch (err) {
                            if (msg) msg.innerHTML = '<span class="text-danger">' + esc(err.message || 'CHR test failed.') + '</span>';
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(vpnTestBtn, run, { busyLabel: 'Testing…' });
                    else await run();
                });

                const vpnBootstrapBtn = root.querySelector('#vpnBootstrapChrBtn');
                vpnBootstrapBtn?.addEventListener('click', async () => {
                    if (!window.confirm('Bootstrap IP Pool, SSL Certificate, PPP Profile, and SSTP Server on the configured CHR hub?')) return;
                    const msg = root.querySelector('#vpnChrStatusMsg');
                    const run = async () => {
                        if (msg) msg.textContent = 'Bootstrapping SSTP server on CHR…';
                        try {
                            const r = await window.jsonFetchStrict('/api/vpn/chr-config/bootstrap', { method: 'POST' });
                            alert((r.message || 'Bootstrapped.') + '\n' + (r.steps || []).join('\n'));
                            await window.loadVpnModule();
                        } catch (err) {
                            if (msg) msg.innerHTML = '<span class="text-danger">' + esc(err.message || 'Bootstrap failed.') + '</span>';
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(vpnBootstrapBtn, run, { busyLabel: 'Bootstrapping…' });
                    else await run();
                });

                const vpnProvisionBtn = root.querySelector('#vpnProvisionAllBtn');
                vpnProvisionBtn?.addEventListener('click', async () => {
                    const run = async () => {
                        try {
                            const r = await window.jsonFetchStrict('/api/vpn/provision-pending', { method: 'POST' });
                            alert(r.message || 'Provisioned.');
                            await window.loadVpnModule();
                        } catch (err) { alert(err.message || 'Provisioning failed.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(vpnProvisionBtn, run, { busyLabel: 'Provisioning…' });
                    else await run();
                });

                root.querySelector('#vpnCreateClientForm')?.addEventListener('submit', async e => {
                    e.preventDefault();
                    const form = e.currentTarget;
                    const btn = form.querySelector('#vpnCreateClientSaveBtn') || form.querySelector('button[type="submit"]');
                    const isLinux = form.elements.provider.value === 'linux_hybrid';
                    const payload = {
                        label: form.elements.label.value.trim(),
                        provider: form.elements.provider.value,
                        protocol: isLinux ? form.elements.protocol.value : 'sstp',
                        routerOsVersion: isLinux && form.elements.protocol.value === 'wireguard' ? 7 : 6,
                        tenantId: isLinux ? Number(form.elements.tenantId.value) : undefined,
                        realOltIp: isLinux ? (form.elements.realOltIp.value.trim() || undefined) : undefined,
                        wgPublicKey: isLinux && form.elements.protocol.value === 'wireguard' ? form.elements.wgPublicKey.value.trim() : undefined,
                        sstpUsername: form.elements.sstpUsername.value.trim() || undefined,
                        sstpPassword: isLinux ? undefined : form.elements.sstpPassword.value.trim(),
                        validityDays: Number(form.elements.validityDays.value) || 30,
                        autoApiPort: form.elements.autoApiPort.checked,
                        autoOltPort: form.elements.autoOltPort.checked,
                        autoSuspend: form.elements.autoSuspend.checked
                    };
                    const msg = root.querySelector('#vpnCreateClientMsg');
                    const run = async () => {
                        if (msg) msg.textContent = 'Creating tenant VPN account…';
                        try {
                            const r = await window.jsonFetchStrict('/api/vpn/clients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                            const savedScript = r.script, savedManual = r.manual;
                            await window.loadVpnModule();
                            if (savedScript || savedManual) {
                                const box = document.querySelector('#vpnScriptBox'), pre = document.querySelector('#vpnScriptPre');
                                if (pre) pre.textContent = savedScript || '';
                                if (box) box.classList.remove('d-none');
                            }
                        } catch (err) {
                            if (msg) msg.innerHTML = '<span class="text-danger">' + esc(err.message || 'Failed to create VPN client.') + '</span>';
                        }
                    };
                    if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Creating…' });
                    else await run();
                });

                root.querySelectorAll('[data-vpn-action]').forEach(btn => {
                    btn.addEventListener('click', async () => {
                        const id = btn.dataset.vpnId, action = btn.dataset.vpnAction;
                        if (action === 'delete' && !window.confirm('Delete this tenant VPN account and all its port forwards?')) return;
                        const run = async () => {
                            try {
                                if (action === 'script') {
                                    const c = clients.find(x => String(x.id) === String(id));
                                    const qs = c && c.provider === 'linux_hybrid' ? '?provider=linux_hybrid&tenantId=' + encodeURIComponent(c.tenantId) : '';
                                    const r = await window.jsonFetchStrict('/api/vpn/clients/' + encodeURIComponent(id) + '/script' + qs);
                                    showScript(r.script || '', r.manual);
                                } else if (action === 'renew') {
                                    const r = await window.jsonFetchStrict('/api/vpn/clients/' + encodeURIComponent(id) + '/renew', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 30 }) });
                                    alert(r.message || 'Renewed +30 days.');
                                    await window.loadVpnModule();
                                } else if (action === 'suspend' || action === 'resume') {
                                    const r = await window.jsonFetchStrict('/api/vpn/clients/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
                                    alert(r.message || 'Updated.');
                                    await window.loadVpnModule();
                                } else if (action === 'delete') {
                                    await window.jsonFetchStrict('/api/vpn/clients/' + encodeURIComponent(id), { method: 'DELETE' });
                                    await window.loadVpnModule();
                                }
                            } catch (err) { alert(err.message || 'Action failed.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: action === 'delete' ? 'Deleting…' : action === 'renew' ? 'Renewing…' : 'Working…' });
                        else await run();
                    });
                });
                return true;
            } catch (error) {
                root.innerHTML = '<div class="alert alert-danger m-3">' + esc(error.message || 'Unable to load VPN Server module.') + '</div>';
                return false;
            }
        };

        window.loadPortForwarding = async function() {
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            setPageTitleSafe('VPN Port Forwarding');
            const esc = escapeHtml;
            root.innerHTML = '<section class="p-2 p-md-3"><div class="text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading CHR Port Forwarding…</div></section>';

            try {
                const [chrData, linuxFwdData, routerNatData] = await Promise.all([
                    window.jsonFetch('/api/vpn/port-forwards'),
                    window.jsonFetch('/api/vpn/clients?provider=linux_hybrid').catch(() => ({ clients: [], forwards: [] })),
                    window.jsonFetch('/api/router/port-forwarding').catch(err => ({ degraded: true, error: err?.message || 'connection failed', rules: [] }))
                ]);
                const cfg = chrData?.config || {};
                const forwards = [...(Array.isArray(chrData?.forwards) ? chrData.forwards : []), ...(Array.isArray(linuxFwdData?.forwards) ? linuxFwdData.forwards.map(f => { const c = (linuxFwdData.clients || []).find(x => String(x.id) === String(f.vpn_client_id)); return { id: f.id, clientLabel: c?.label || 'Linux Hybrid', sstpUsername: c?.username || '', purpose: 'fwd', publicPort: f.public_port, targetIp: f.target_ip, targetPort: f.target_port, protocol: 'tcp', status: f.enabled ? 'provisioned' : 'disabled', enabled: !!f.enabled, provider: 'linux_hybrid' }; }) : [])];
                const clients = Array.isArray(chrData?.clients) ? chrData.clients : [];
                const rules = Array.isArray(routerNatData?.rules) ? routerNatData.rules : [];

                const managedRows = forwards.length ? forwards.map(f => '<tr>'
                    + '<td><div class="fw-semibold">' + esc(f.clientLabel) + '</div><div class="small text-muted font-monospace">' + esc(f.sstpUsername) + '</div></td>'
                    + '<td><span class="badge text-bg-light border text-uppercase">' + esc(f.purpose) + '</span></td>'
                    + '<td class="font-monospace fw-bold">' + esc((f.provider === 'linux_hybrid' ? '72.62.245.143' : cfg.publicHost || '<CHR_IP>') + ':' + f.publicPort) + '</td>'
                    + '<td class="font-monospace">' + esc(f.targetIp + ':' + f.targetPort) + '</td>'
                    + '<td class="text-uppercase small">' + esc(f.protocol) + '</td>'
                    + '<td><span class="badge ' + (f.status === 'provisioned' ? 'text-bg-success' : f.status === 'pending_chr' ? 'text-bg-warning text-dark' : 'text-bg-secondary') + '">' + esc(String(f.status || '').replace(/_/g, ' ')) + '</span></td>'
                    + '<td class="text-nowrap"><div class="d-flex gap-1">'
                    + '<button type="button" class="btn btn-sm btn-outline-secondary" data-fwd-toggle="' + esc(f.id) + '" data-fwd-enabled="' + (f.enabled ? '1' : '0') + '">' + (f.enabled ? 'Disable' : 'Enable') + '</button>'
                    + '<button type="button" class="btn btn-sm btn-outline-danger" data-fwd-delete="' + esc(f.id) + '">Remove</button>'
                    + '</div></td></tr>').join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No managed CHR port forwards yet.</td></tr>';

                const natRows = rules.map(rule => '<tr><td><div class="fw-semibold">' + esc(rule.comment || 'Unnamed rule') + '</div><div class="small text-muted">' + esc(rule.id || '') + '</div></td><td>' + esc(rule.protocol || '—') + '</td><td class="text-break">' + esc(rule.destinationAddress || 'Any') + (rule.destinationPort ? ':' + esc(rule.destinationPort) : '') + '</td><td class="text-break">' + esc(rule.incomingInterface || 'Any') + '</td><td class="text-break">' + esc(rule.targetAddress || '—') + (rule.targetPort ? ':' + esc(rule.targetPort) : '') + '</td><td>' + esc(rule.action || '—') + '</td><td><span class="badge ' + (rule.disabled ? 'text-bg-secondary' : 'text-bg-success') + '">' + (rule.disabled ? 'Disabled' : 'Enabled') + '</span></td></tr>').join('');

                root.innerHTML = `<section class="p-2 p-md-3">
                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-body p-3 p-md-4">
                      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                        <div><div class="small text-secondary fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · CHR Multi-Tenant NAT</div><h2 class="h5 fw-bold mb-1">Managed CHR Port Forwards</h2><p class="small text-muted mb-0">Map unique CHR public ports to each tenant&apos;s fixed SSTP VPN IP (API, OLT, Winbox, Custom).</p></div>
                        <button type="button" class="btn btn-outline-secondary" onclick="window.loadPortForwarding()"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      </div>
                      ${cfg.configured ? '' : '<div class="alert alert-warning small"><i class="bi bi-hourglass-split me-2"></i><strong>Pending CHR Mode:</strong> New port forwards are staged in PostgreSQL and will auto-provision to CHR once Public IP &amp; API credentials are saved in VPN Server.</div>'}
                      <form id="vpnAddForwardForm" class="row g-2 align-items-end mb-3">
                        <div class="col-md-3"><label class="form-label small fw-semibold mb-1">Tenant VPN Client *</label><select class="form-select form-select-sm" name="vpnClientId" required><option value="">Select tenant…</option>${clients.map(c => '<option value="' + esc(c.id) + '">' + esc(c.label) + ' (' + esc(c.static_ip) + ')</option>').join('')}</select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Purpose</label><select class="form-select form-select-sm" name="purpose"><option value="api">API (8728)</option><option value="olt">OLT (443)</option><option value="winbox">Winbox (8291)</option><option value="custom">Custom</option></select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Target Port *</label><input class="form-control form-control-sm" type="number" name="targetPort" value="8728" min="1" max="65535" required></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Public Port (auto)</label><input class="form-control form-control-sm" type="number" name="publicPort" placeholder="${esc(chrData?.nextPublicPort || 10000)}" min="1" max="65535"></div>
                        <div class="col-6 col-md-1"><label class="form-label small fw-semibold mb-1">Proto</label><select class="form-select form-select-sm" name="protocol"><option value="tcp">TCP</option><option value="udp">UDP</option></select></div>
                        <div class="col-md-2"><button type="submit" class="btn btn-sm btn-dark w-100" id="vpnAddForwardSaveBtn">Add Forward</button></div>
                      </form>
                      <div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Tenant</th><th>Purpose</th><th>Public Endpoint</th><th>Target IP:Port</th><th>Proto</th><th>Status</th><th>Actions</th></tr></thead><tbody>${managedRows}</tbody></table></div>
                    </div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4">
                    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                      <div><div class="small text-secondary fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · Firewall NAT</div><h3 class="h6 fw-bold mb-0">Live Router dstnat Rules</h3></div>
                      <span class="badge text-bg-light border">${rules.length} rules</span>
                    </div>
                    <div class="alert alert-warning small"><i class="bi bi-shield-lock me-2"></i>Read-only view. Creating or changing firewall rules can interrupt production traffic and is not enabled here.</div>
                    ${routerNatData.degraded ? '<div class="alert alert-danger">Port-forwarding rules are unavailable: ' + esc(routerNatData.error || 'connection failed') + '</div>' : ''}
                    <div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Rule / Comment</th><th>Protocol</th><th>Destination</th><th>Incoming interface</th><th>Forward target</th><th>Action</th><th>Status</th></tr></thead><tbody>${rules.length ? natRows : '<tr><td colspan="7" class="text-center text-muted py-4">No destination-NAT rules were returned.</td></tr>'}</tbody></table></div>
                  </div></div>
                </section>`;

                const form = root.querySelector('#vpnAddForwardForm');
                form?.elements?.purpose?.addEventListener('change', e => {
                    const defaults = { api: 8728, olt: 443, winbox: 8291 };
                    if (defaults[e.target.value]) form.elements.targetPort.value = defaults[e.target.value];
                });
                form?.addEventListener('submit', async e => {
                    e.preventDefault();
                    const btn = form.querySelector('#vpnAddForwardSaveBtn') || form.querySelector('button[type="submit"]');
                    const payload = {
                        vpnClientId: form.elements.vpnClientId.value,
                        purpose: form.elements.purpose.value,
                        targetPort: Number(form.elements.targetPort.value),
                        publicPort: form.elements.publicPort.value ? Number(form.elements.publicPort.value) : undefined,
                        protocol: form.elements.protocol.value
                    };
                    const run = async () => {
                        try {
                            await window.jsonFetchStrict('/api/vpn/port-forwards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                            await window.loadPortForwarding();
                        } catch (err) { alert(err.message || 'Failed to add port forward.'); }
                    };
                    if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Adding…' });
                    else await run();
                });
                root.querySelectorAll('[data-fwd-toggle]').forEach(btn => {
                    btn.addEventListener('click', async () => {
                        const nextEnabled = btn.dataset.fwdEnabled !== '1';
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/vpn/port-forwards/' + encodeURIComponent(btn.dataset.fwdToggle), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: nextEnabled }) });
                                await window.loadPortForwarding();
                            } catch (err) { alert(err.message || 'Toggle failed.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: nextEnabled ? 'Enabling…' : 'Disabling…' });
                        else await run();
                    });
                });
                root.querySelectorAll('[data-fwd-delete]').forEach(btn => {
                    btn.addEventListener('click', async () => {
                        if (!window.confirm('Remove this port forward?')) return;
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/vpn/port-forwards/' + encodeURIComponent(btn.dataset.fwdDelete), { method: 'DELETE' });
                                await window.loadPortForwarding();
                            } catch (err) { alert(err.message || 'Delete failed.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Removing…' });
                        else await run();
                    });
                });
                return true;
            } catch (error) {
                root.innerHTML = '<div class="alert alert-danger m-3">' + esc(error.message || 'Unable to load port-forwarding rules.') + '</div>';
                return false;
            }
        };


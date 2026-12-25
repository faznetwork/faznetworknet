        function vpnRequest(url, options = {}) {
            return window.jsonFetchStrict(url, {timeout: 35000, ...options});
        }

        function labelVpnCells(root) {
            for (const table of root.querySelectorAll('table')) {
                const titles = Array.from(table.querySelectorAll('th'), th => th.textContent);
                for (const row of table.tBodies[0].rows) {
                    Array.from(row.cells).forEach((td, i) => {
                        if (td.colSpan === 1) td.dataset.label = titles[i];
                    });
                }
            }
        }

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
            root.innerHTML = '<section class="p-2 p-md-3" id="vpnChrHubSection"><div class="text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading VPN accounts…</div></section>';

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
                if (['sync_failed','gateway_unavailable'].includes(s)) return 'text-bg-danger';
                if (s === 'sync_pending') return 'text-bg-warning text-dark';
                if (s === 'expired' || s === 'suspended' || s === 'error') return 'text-bg-danger';
                return 'text-bg-secondary';
            };

            try {
                const [linuxData, routerVpnData] = await Promise.all([
                    vpnRequest('/api/vpn/clients?provider=linux_hybrid'),
                    window.jsonFetch('/api/router/vpn').catch(err => ({ degraded: true, error: err?.message || 'connection failed', sections: {}, warnings: [] }))
                ]);
                const clients = Array.isArray(linuxData?.clients) ? linuxData.clients.map(c => ({
                    ...c,
                    provider: 'linux_hybrid',
                    sstpUsername: c.username,
                    portForwards: (linuxData.forwards || []).filter(f => String(f.vpn_client_id) === String(c.id)).map(f => ({ purpose: 'fwd', publicPort: f.public_port, targetIp: f.target_ip, targetPort: f.target_port }))
                })) : [];

                const clientRows = clients.length ? clients.map(c => {
                    const fwds = (c.portForwards || []).map(f =>
                        '<span class="badge text-bg-light border font-monospace me-1" title="' + esc(f.targetIp + ':' + f.targetPort) + '">' + esc(f.purpose.toUpperCase()) + ':' + esc(f.publicPort) + '</span>'
                    ).join('') || '<span class="text-muted small">None</span>';
                    const suspended = c.dbStatus === 'suspended';
                    const expDate = c.expiresAt ? new Date(c.expiresAt).toLocaleDateString() : '—';
                    return '<tr>'
                        + '<td><div class="fw-semibold">' + esc(c.label) + '</div><div class="small text-muted">' + (c.notes ? esc(c.notes) : 'Auto-suspend: ' + (c.autoSuspend ? 'On' : 'Off')) + '</div></td>'
                        +  '<td><div class="font-monospace">' + esc(c.sstpUsername || '—') + '</div><div class="small text-muted">Linux Hybrid · ' + esc(String(c.protocol || 'sstp').toUpperCase()) + '</div></td>'
                        +  '<td class="font-monospace fw-semibold">' + esc(c.staticIp || '—') + (c.virtualOltIp ? '<div class="small fw-normal text-muted">OLT ' + esc(c.virtualOltIp) + (c.realOltIp ? ' → ' + esc(c.realOltIp) : '') + '</div>' : '') + '</td>'
                        + '<td>' + fwds + '</td>'
                        + '<td><div>' + esc(expDate) + '</div><div class="small ' + (fmtDaysLeft(c.expiresAt) === 'Expired' ? 'text-danger fw-semibold' : 'text-muted') + '">' + esc(fmtDaysLeft(c.expiresAt)) + '</div></td>'
                        + '<td><span class="badge ' + badgeForStatus(c.status) + '">' + esc(String(c.status || 'sync_pending').replace(/_/g, ' ')) + '</span>' + (c.online == null ? '' : c.online ? ' Online' : ' Offline') + (c.deletePending ? ' Revoking' : '') + '</td>'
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
                    {key:'wireguard',title:'WireGuard Interfaces',always:true,columns:[['name','Name'],['listenPort','Listen port'],['mtu','MTU'],['disabled','Disabled']]},
                    {key:'sstp',title:'SSTP Server',always:true,columns:[['enabled','Enabled'],['port','Port'],['certificate','Certificate'],['authentication','Authentication'],['defaultProfile','Default profile']]},
                    {key:'l2tp',title:'L2TP Server',always:false,columns:[['enabled','Enabled'],['useIpsec','Use IPsec'],['defaultProfile','Default profile'],['authentication','Authentication'],['maxSessions','Max sessions']]},
                    {key:'openvpn',title:'OpenVPN Server',always:false,columns:[['enabled','Enabled'],['port','Port'],['mode','Mode'],['certificate','Certificate'],['authentication','Authentication'],['defaultProfile','Default profile']]},
                    {key:'ipsecPeers',title:'IPsec Peers',always:false,columns:[['name','Name'],['address','Peer address'],['localAddress','Local address'],['profile','Profile'],['exchangeMode','Exchange mode'],['disabled','Disabled']]}
                ];
                const renderRouterSection = config => {
                    const rows = Array.isArray(sections[config.key]) ? sections[config.key] : [];
                    if (!config.always && rows.length === 0) return '';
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
                      <h2 class="h4 fw-bold mb-1">Linux Hybrid VPN</h2>
                    </div>
                    <div class="d-flex flex-wrap gap-2">
                      <button type="button" class="btn btn-outline-secondary" id="vpnRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      <button type="button" class="btn btn-dark" id="vpnAddClientBtn"><i class="bi bi-plus-lg me-1"></i>Assign Tenant VPN</button>
                    </div>
                  </div>

                  <div class="vpn-summary">
                    <strong>${linuxData.available ? 'Gateway available' : 'Gateway unavailable'}</strong>
                    <span>${clients.length} accounts</span>
                    <span>Next IP &nbsp; ${esc(linuxData.nextStaticIp || 'Pool full')}</span>
                  </div>
                  <div id="vpnAddClientDrawer" class="card border shadow-sm rounded-4 mb-4 d-none">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center"><strong>Assign New Tenant VPN Account</strong><button type="button" class="btn btn-sm btn-outline-secondary" id="vpnCloseDrawerBtn">Close</button></div>
                    <div class="card-body">
                      <form id="vpnCreateClientForm">
                        <div class="row g-3">
                          <div class="col-md-4"><label class="form-label small fw-semibold">Tenant / ISP Label *</label><input class="form-control form-control-sm" name="label" required maxlength="160" placeholder="e.g. Dhaka North POP"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">SSTP Username <span class="text-muted fw-normal">(auto if blank)</span></label><input class="form-control form-control-sm font-monospace" name="sstpUsername" maxlength="48" placeholder="vpnTenant01"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Protocol</label><select class="form-select form-select-sm" name="protocol" id="vpnProtocol"><option value="sstp" selected>SSTP (RouterOS v6 &amp; v7)</option><option value="wireguard">WireGuard (RouterOS v7)</option></select></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">Tenant ID *</label><input class="form-control form-control-sm" type="number" name="tenantId" min="1" required placeholder="1"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">Local OLT IP <span class="text-muted fw-normal">(optional)</span></label><input class="form-control form-control-sm font-monospace" name="realOltIp" placeholder="172.21.21.2"></div>
                          <div class="col-md-6 d-none" id="vpnWgKeyWrap"><label class="form-label small fw-semibold">1. Create wg-faz in RouterOS v7 (WireGuard &gt; Add). Paste its public key here. 2. After creation, apply the peer script on that router.</label><input class="form-control form-control-sm font-monospace" name="wgPublicKey" maxlength="44" placeholder="RouterOS v7 wg-faz public key"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">Validity (Days)</label><input class="form-control form-control-sm" type="number" name="validityDays" value="30" min="1" max="3650"></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoApiPort" id="vpnAutoApiPort"><label class="form-check-label small" for="vpnAutoApiPort">Auto-allocate API port (8728)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoOltPort" id="vpnAutoOltPort"><label class="form-check-label small" for="vpnAutoOltPort">Auto-allocate OLT port (443)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoSuspend" id="vpnAutoSuspend" checked><label class="form-check-label small" for="vpnAutoSuspend">Suspend on expiry</label></div></div>
                          <div class="col-md-3 text-end"><button type="submit" class="btn btn-sm btn-dark" id="vpnCreateClientSaveBtn">Create Tenant VPN</button></div>
                        </div>
                        <div id="vpnCreateClientMsg" class="small mt-2" role="status"></div>
                      </form>
                    </div>
                  </div>

                  <dialog id="vpnScriptBox" aria-label="VPN credentials"></dialog>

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

                labelVpnCells(root);
                const showScript = (text, manual) => {
                    const box = root.querySelector('#vpnScriptBox');
                    if (!box || !box.isConnected || box.open || root.style.display === 'none') return;
                    const m = manual || {};
                    box.innerHTML = '<div class="d-flex justify-content-between align-items-center"><strong>Credentials &amp; Script</strong><button class="btn btn-sm btn-outline-secondary">Close</button></div>';
                    box.querySelector('button').onclick = () => box.close();
                    box.onclose = () => box.replaceChildren();
                    function button(parent, label, click) {
                        const b = document.createElement('button');
                        b.className = 'btn btn-sm btn-outline-secondary';
                        b.textContent = label;
                        b.onclick = click;
                        parent.append(b);
                        return b;
                    }
                    function copy(parent, value) {
                        const b = button(parent, 'Copy', async () => {
                            try { await navigator.clipboard.writeText(String(value)); b.textContent = 'Copied'; }
                            catch { b.textContent = 'Copy failed'; }
                            setTimeout(() => { b.textContent = 'Copy'; }, 1500);
                        });
                    }
                    const fields = [['Server',m.server],['Public IP',m.publicHost],['Port',m.port],
                        ['Username',m.username],['Password',m.password],['Fixed IP',m.staticIp],
                        ['Virtual OLT',m.virtualOltIp],['Local OLT',m.realOltIp],['Server public key',m.serverKey]];
                    for (const [name,value] of fields) {
                        if (!value) continue;
                        const line = document.createElement('div');
                        line.className = 'vpn-field';
                        line.append(name);
                        const input = document.createElement('input');
                        input.className = 'form-control form-control-sm font-monospace';
                        input.readOnly = true;
                        input.setAttribute('aria-label', name);
                        input.value = value;
                        line.append(input);
                        if (name === 'Password') {
                            input.type = 'password';
                            const toggle = button(line, 'Show', () => {
                                input.type = input.type === 'text' ? 'password' : 'text';
                                toggle.textContent = input.type === 'text' ? 'Hide' : 'Show';
                            });
                        }
                        copy(line,value);
                        box.append(line);
                    }
                    if (text) {
                        const details = document.createElement('details');
                        details.innerHTML = '<summary>RouterOS script (contains credentials)</summary><pre></pre>';
                        details.querySelector('pre').textContent = text;
                        copy(details,text);
                        box.append(details);
                    } else box.append('Gateway unavailable. Reopen credentials after sync.');
                    box.showModal();
                };

                root.querySelector('#vpnRefreshBtn')?.addEventListener('click', () => void window.loadVpnModule());
                const syncVpnForm = () => {
                    const proto = root.querySelector('#vpnProtocol')?.value || 'sstp';
                    const wg = proto === 'wireguard';
                    root.querySelector('#vpnWgKeyWrap')?.classList.toggle('d-none', !wg);
                    const wgInput = root.querySelector('[name="wgPublicKey"]');
                    if (wgInput) wgInput.required = wg;
                    const user = root.querySelector('[name="sstpUsername"]');
                    if (user) user.closest('.col-md-3')?.classList.toggle('d-none', wg);
                };
                root.querySelector('#vpnProtocol')?.addEventListener('change', syncVpnForm);
                syncVpnForm();
                root.querySelector('#vpnAddClientBtn')?.addEventListener('click', () => root.querySelector('#vpnAddClientDrawer')?.classList.toggle('d-none'));
                root.querySelector('#vpnCloseDrawerBtn')?.addEventListener('click', () => root.querySelector('#vpnAddClientDrawer')?.classList.add('d-none'));

                root.querySelector('#vpnCreateClientForm')?.addEventListener('submit', async e => {
                    e.preventDefault();
                    const form = e.currentTarget;
                    const btn = form.querySelector('#vpnCreateClientSaveBtn') || form.querySelector('button[type="submit"]');
                    const proto = form.elements.protocol.value;
                    const payload = {
                        label: form.elements.label.value.trim(),
                        provider: 'linux_hybrid',
                        protocol: proto,
                        routerOsVersion: proto === 'wireguard' ? 7 : 6,
                        tenantId: Number(form.elements.tenantId.value),
                        realOltIp: form.elements.realOltIp.value.trim() || undefined,
                        wgPublicKey: proto === 'wireguard' ? form.elements.wgPublicKey.value.trim() : undefined,
                        sstpUsername: proto === 'wireguard' ? undefined : form.elements.sstpUsername.value.trim() || undefined,
                        validityDays: Number(form.elements.validityDays.value) || 30,
                        autoApiPort: form.elements.autoApiPort.checked,
                        autoOltPort: form.elements.autoOltPort.checked,
                        autoSuspend: form.elements.autoSuspend.checked
                    };
                    const msg = root.querySelector('#vpnCreateClientMsg');
                    const run = async () => {
                        if (msg) msg.textContent = 'Creating tenant VPN account…';
                        try {
                            const r = await vpnRequest('/api/vpn/clients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                            const savedScript = r.script, savedManual = r.manual;
                            if (r.pending) alert(r.message);
                            if (savedScript || savedManual) {
                                form.reset();
                                syncVpnForm();
                                showScript(savedScript, savedManual);
                                root.querySelector('#vpnScriptBox')?.addEventListener('close', () => window.loadVpnModule(), {once:true});
                            }
                            else await window.loadVpnModule();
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
                                const c = clients.find(x => String(x.id) === String(id));
                                const context = {provider:c.provider,tenantId:c.tenantId};
                                if (action === 'script') {
                                    const qs = '?provider=linux_hybrid&tenantId=' + encodeURIComponent(c.tenantId);
                                    const r = await vpnRequest('/api/vpn/clients/' + encodeURIComponent(id) + '/script' + qs);
                                    showScript(r.script || '', r.manual);
                                } else if (action === 'renew') {
                                    const r = await vpnRequest('/api/vpn/clients/' + encodeURIComponent(id) + '/renew', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...context, days: 30 }) });
                                    alert(r.message || 'Renewed +30 days.');
                                    await window.loadVpnModule();
                                } else if (action === 'suspend' || action === 'resume') {
                                    const r = await vpnRequest('/api/vpn/clients/' + encodeURIComponent(id) + '/' + action, { method: 'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(context) });
                                    alert(r.message || 'Updated.');
                                    await window.loadVpnModule();
                                } else if (action === 'delete') {
                                    const r = await vpnRequest('/api/vpn/clients/' + encodeURIComponent(id), { method: 'DELETE', headers:{'Content-Type':'application/json'}, body:JSON.stringify(context) });
                                    if (r.pending) alert(r.message);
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
            root.innerHTML = '<section class="p-2 p-md-3"><div class="text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading port forwards…</div></section>';

            try {
                const [linuxFwdData, routerNatData] = await Promise.all([
                    vpnRequest('/api/vpn/clients?provider=linux_hybrid'),
                    window.jsonFetch('/api/router/port-forwarding').catch(err => ({ degraded: true, error: err?.message || 'connection failed', rules: [] }))
                ]);
                const clients = (Array.isArray(linuxFwdData?.clients) ? linuxFwdData.clients : []).map(c => ({...c, provider:'linux_hybrid', static_ip:c.staticIp}));
                const findClient = id => clients.find(c => String(c.id) === String(id));
                const forwards = (Array.isArray(linuxFwdData?.forwards) ? linuxFwdData.forwards : []).map(f => {
                    const c = findClient(f.vpn_client_id) || {};
                    return {id:f.id, clientLabel:c.label || 'Tenant', sstpUsername:c.username || c.protocol || '—', purpose:f.purpose,
                        publicPort:f.public_port, targetIp:f.target_ip, targetPort:f.target_port, protocol:f.protocol,
                        status:c.status !== 'provisioned' ? (c.status || 'sync_pending') : !f.enabled ? 'disabled' :
                            c.online ? 'provisioned' : 'offline', enabled:f.enabled, provider:'linux_hybrid',
                        tenantId:c.tenantId, vpnClientId:c.id};
                });
                const forwardContext = id => {
                    const {provider,tenantId,vpnClientId} = forwards.find(f => String(f.id) === String(id));
                    return {provider,tenantId,vpnClientId};
                };
                const rules = Array.isArray(routerNatData?.rules) ? routerNatData.rules : [];

                const managedRows = forwards.length ? forwards.map(f => '<tr>'
                    + '<td><div class="fw-semibold">' + esc(f.clientLabel) + '</div><div class="small text-muted font-monospace">' + esc(f.sstpUsername) + '</div></td>'
                    + '<td><span class="badge text-bg-light border text-uppercase">' + esc(f.purpose) + '</span></td>'
                    + '<td class="font-monospace fw-bold">' + esc('72.62.245.143:' + f.publicPort) + '</td>'
                    + '<td class="font-monospace">' + esc(f.targetIp + ':' + f.targetPort) + '</td>'
                    + '<td class="text-uppercase small">' + esc(f.protocol) + '</td>'
                    + '<td><span class="badge ' + (f.status === 'provisioned' ? 'text-bg-success' : f.status === 'sync_pending' ? 'text-bg-warning text-dark' : 'text-bg-secondary') + '">' + esc(String(f.status || '').replace(/_/g, ' ')) + '</span></td>'
                    + '<td class="text-nowrap"><div class="d-flex gap-1">'
                    + '<button type="button" class="btn btn-sm btn-outline-secondary" data-fwd-toggle="' + esc(f.id) + '" data-fwd-enabled="' + (f.enabled ? '1' : '0') + '">' + (f.enabled ? 'Disable' : 'Enable') + '</button>'
                    + '<button type="button" class="btn btn-sm btn-outline-danger" data-fwd-delete="' + esc(f.id) + '">Remove</button>'
                    + '</div></td></tr>').join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No port forwards yet.</td></tr>';

                const natRows = rules.map(rule => '<tr><td><div class="fw-semibold">' + esc(rule.comment || 'Unnamed rule') + '</div><div class="small text-muted">' + esc(rule.id || '') + '</div></td><td>' + esc(rule.protocol || '—') + '</td><td class="text-break">' + esc(rule.destinationAddress || 'Any') + (rule.destinationPort ? ':' + esc(rule.destinationPort) : '') + '</td><td class="text-break">' + esc(rule.incomingInterface || 'Any') + '</td><td class="text-break">' + esc(rule.targetAddress || '—') + (rule.targetPort ? ':' + esc(rule.targetPort) : '') + '</td><td>' + esc(rule.action || '—') + '</td><td><span class="badge ' + (rule.disabled ? 'text-bg-secondary' : 'text-bg-success') + '">' + (rule.disabled ? 'Disabled' : 'Enabled') + '</span></td></tr>').join('');

                root.innerHTML = `<section class="p-2 p-md-3" id="vpnForwardHub">
                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-body p-3 p-md-4">
                      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                        <h2 class="h5 fw-bold mb-1">VPN Port Forwarding</h2>
                        <button type="button" class="btn btn-outline-secondary" onclick="window.loadPortForwarding()"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      </div>
                      <div class="vpn-summary">Linux Hybrid &middot; ${linuxFwdData.available ? 'Gateway available' : 'Gateway unavailable'}</div>
                      <form id="vpnAddForwardForm" class="row g-2 align-items-end mb-3">
                        <div class="col-md-3"><label class="form-label small fw-semibold mb-1">Tenant VPN Client *</label><select class="form-select form-select-sm" name="vpnClientId" required><option value="">Select tenant…</option>${clients.map(c => '<option value="' + esc(c.id) + '">' + esc(c.label) + ' (' + esc(c.static_ip) + ')</option>').join('')}</select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Purpose</label><select class="form-select form-select-sm" name="purpose"><option value="api">API (8728)</option><option value="olt">OLT (443)</option><option value="winbox">Winbox (8291)</option><option value="custom">Custom</option></select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Target Port *</label><input class="form-control form-control-sm" type="number" name="targetPort" value="8728" min="1" max="65535" required></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Public Port (auto)</label><input class="form-control form-control-sm" type="number" name="publicPort" placeholder="Auto" min="1024" max="65535"></div>
                        <div class="col-6 col-md-1"><label class="form-label small fw-semibold mb-1">Proto</label><select class="form-select form-select-sm" name="protocol"><option value="tcp">TCP</option><option value="udp">UDP</option></select></div>
                        <div class="col-md-2"><button type="submit" class="btn btn-sm btn-dark w-100" id="vpnAddForwardSaveBtn">Add Forward</button></div>
                      </form>
                      <div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Tenant</th><th>Purpose</th><th>Public Endpoint</th><th>Target IP:Port</th><th>Proto</th><th>Status</th><th>Actions</th></tr></thead><tbody>${managedRows}</tbody></table></div>
                    </div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4">
                    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                      <div><h3 class="h6 fw-bold mb-0">Live Router dstnat Rules</h3></div>
                      <span class="badge text-bg-light border">${rules.length} rules</span>
                    </div>
                    <div class="alert alert-warning small"><i class="bi bi-shield-lock me-2"></i>Read-only view. Creating or changing firewall rules can interrupt production traffic and is not enabled here.</div>
                    ${routerNatData.degraded ? '<div class="alert alert-danger">Port-forwarding rules are unavailable: ' + esc(routerNatData.error || 'connection failed') + '</div>' : ''}
                    <div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Rule / Comment</th><th>Protocol</th><th>Destination</th><th>Incoming interface</th><th>Forward target</th><th>Action</th><th>Status</th></tr></thead><tbody>${rules.length ? natRows : '<tr><td colspan="7" class="text-center text-muted py-4">No destination-NAT rules were returned.</td></tr>'}</tbody></table></div>
                  </div></div>
                </section>`;

                labelVpnCells(root);
                const form = root.querySelector('#vpnAddForwardForm');
                form?.elements?.purpose?.addEventListener('change', e => {
                    const defaults = { api: 8728, olt: 443, winbox: 8291 };
                    if (defaults[e.target.value]) form.elements.targetPort.value = defaults[e.target.value];
                    if (e.target.value === 'olt') form.elements.protocol.value = 'tcp';
                });
                form?.addEventListener('submit', async e => {
                    e.preventDefault();
                    const btn = form.querySelector('#vpnAddForwardSaveBtn') || form.querySelector('button[type="submit"]');
                    const client = findClient(form.elements.vpnClientId.value);
                    if (!client) return alert('Select a VPN client.');
                    const olt = form.elements.purpose.value === 'olt';
                    if (olt && client.provider === 'linux_hybrid' && !client.virtualOltIp) return alert('No OLT mapped for this client.');
                    const payload = {
                        provider:client.provider, tenantId:client.tenantId,
                        targetIp:client.provider === 'linux_hybrid' ? (olt ? client.virtualOltIp : client.staticIp) : undefined,
                        vpnClientId: form.elements.vpnClientId.value,
                        purpose: form.elements.purpose.value,
                        targetPort: Number(form.elements.targetPort.value),
                        publicPort: form.elements.publicPort.value ? Number(form.elements.publicPort.value) : undefined,
                        protocol: form.elements.protocol.value
                    };
                    const run = async () => {
                        try {
                            const response = await vpnRequest('/api/vpn/port-forwards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                            if (response.pending) alert(response.message);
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
                                const response = await vpnRequest('/api/vpn/port-forwards/' + encodeURIComponent(btn.dataset.fwdToggle), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...forwardContext(btn.dataset.fwdToggle), enabled: nextEnabled }) });
                                if (response.pending) alert(response.message);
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
                                const response = await vpnRequest('/api/vpn/port-forwards/' + encodeURIComponent(btn.dataset.fwdDelete), { method: 'DELETE', headers:{'Content-Type':'application/json'}, body:JSON.stringify(forwardContext(btn.dataset.fwdDelete)) });
                                if (response.pending) alert(response.message);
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


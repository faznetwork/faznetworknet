        async function editCustomer(encodedUsername) {
            return openCustomerProfile(decodeURIComponent(encodedUsername||''));
        }

        function filterLiveCustomers(users, sessions, liveSync, filterType) {
            if (liveSync !== 'ok' && liveSync !== 'partial') return [];
            const byName = new Map();
            for (const session of sessions) {
                const name = String(session?.username || session?.name || session?.user || '').trim().toLowerCase();
                if (name && !byName.has(name)) byName.set(name, session);
            }
            const matches = [];
            for (const user of users) {
                const session = byName.get(String(user.username || '').trim().toLowerCase()) || null;
                if (filterType === 'online' ? !session : session || liveSync !== 'ok') continue;
                matches.push({
                    ...user, online: Boolean(session), active: Boolean(session), session,
                    session_ip: session?.address || null, session_uptime: session?.uptime || null,
                    session_caller_id: session?.callerId || session?.caller_id || null
                });
            }
            return matches;
        }

        async function loadCustomerSection(filterType, titleKey) {
            const requestId = (window.__customerSectionRequestId = (window.__customerSectionRequestId || 0) + 1);
            purgeStuckBackdrops();
            currentCustomerFilter = filterType;
            currentCustomerTitleKey = titleKey;

            const dynamic = document.getElementById('dynamicPageContent');
            const customerView = document.getElementById('view-customer-filter');
            if (!dynamic || !customerView) return;

            dynamic.style.display = 'block';
            dynamic.hidden = false;
            document.querySelectorAll('.admin-view').forEach(function(view) {
                view.style.display = 'none';
                view.hidden = false;
            });
            customerView.style.display = 'block';
            customerView.hidden = false;
            setPageTitleSafe(customerTitle(titleKey));
            customerView.innerHTML = `
                <div class="card card-custom">
                    <div class="card-custom-header">
                        <i class="bi bi-hourglass-split text-success fs-5"></i>
                        <span data-key="loading_customers">Loading current customer records...</span>
                    </div>
                    <div class="card-body text-center py-5">
                        <div class="spinner-border text-success" role="status"></div>
                    </div>
                </div>`;

            try {
                // Use the billing panel's canonical customers table for every customer
                // submenu. The PPPoE-only endpoint can include orphaned, old RouterOS
                // records and omit current panel customers without a matching secret.
                const coverageScope = filterType === 'all' ? customerCoverageScope() : null;
                const customerQuery = new URLSearchParams({ status: 'all' });
                if (coverageScope) {
                    customerQuery.set('zone_id', coverageScope.zoneId);
                    if (coverageScope.subZoneId) customerQuery.set('sub_zone_id', coverageScope.subZoneId);
                }
                const data = await jsonFetch('/api/customers?' + customerQuery.toString(), { cache: 'no-store', timeout: 20000 });
                if (!data || data.success === false || !Array.isArray(data.users || data.customers)) {
                    throw new Error(data?.message || data?.error || 'Unable to load current customer records.');
                }
                let users = Array.isArray(data.users) ? data.users.slice() : data.customers.slice();

                let liveSync = data.liveSync;
                if (filterType === 'online' || filterType === 'offline') {
                    const liveData = await jsonFetch('/api/pppoe/active', { cache: 'no-store', timeout: 20000 }).catch(() => null);
                    liveSync = liveData?.success !== false && Array.isArray(liveData?.sessions)
                        ? liveData.liveSync : 'unavailable';
                    users = filterLiveCustomers(users, liveData?.sessions, liveSync, filterType);
                } else if (filterType === 'active') {
                    users = users.filter(function(user) {
                        const status = customerStatus(user);
                        const accountState = String(user?.status || user?.customer_billing_state || '').toLowerCase();
                        return status.key !== 'expired_status' && !user.disabled && !user.pppoe_disabled &&
                            !['suspended','disabled','left','terminated','inactive'].includes(accountState);
                    });
                } else if (filterType === 'expire') {
                    users = users.filter(function(user) { return customerStatus(user).key === 'expired_status'; });
                } else if (filterType === 'expire_today_yesterday' || filterType === 'expire_7_days') {
                    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
                    const todayMs = Date.parse(today + 'T00:00:00+06:00');
                    users = users.filter(function(user) {
                        const raw = String(user?.expiration_date || user?.expiry_date || '').trim();
                        let iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '';
                        if (!iso && /^\d{2}\/\d{2}\/\d{4}$/.test(raw)) {
                            const parts = raw.split('/'); iso = parts[2] + '-' + parts[1] + '-' + parts[0];
                        }
                        if (!iso && raw) {
                            const parsed = new Date(raw);
                            if (!Number.isNaN(parsed.getTime())) {
                                iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed);
                            }
                        }
                        if (!iso) return false;
                        const days = Math.round((Date.parse(iso + 'T00:00:00+06:00') - todayMs) / 86400000);
                        return filterType === 'expire_today_yesterday' ? days >= -1 && days <= 0 : days >= 0 && days <= 7;
                    });
                } else if (filterType === 'new') {
                    const cutoff = Date.now() - 7 * 86400000;
                    users = users.filter(function(user) {
                        const created = Date.parse(user?.created_at || user?.customer_created_at || '');
                        return Number.isFinite(created) && created >= cutoff;
                    });
                } else if (filterType === 'due') {
                    users = users.filter(function(user) {
                        const status = String(user?.billing_status || user?.computed_status || user?.status || '').toLowerCase();
                        return customerStatus(user).key === 'expired_status' ||
                            ['due','unpaid','expired','suspended','disabled','left','terminated'].includes(status) ||
                            Boolean(user.disabled || user.pppoe_disabled);
                    });
                } else if (['paid','unpaid'].includes(filterType)) {
                    users = users.filter(function(user) {
                        const status = String(user?.billing_status || user?.computed_status || '').toLowerCase();
                        return filterType === 'paid' ? status === 'paid' : ['unpaid','expired'].includes(status);
                    });
                }

                // Rapid menu changes must never let a previous response overwrite the selected submenu.
                if (isCustomerAdmin) { try { await Promise.all([ensureCustomerFilterPopOptions(), ensureCustomerZoneOptions().catch(()=>[])]); } catch (popError) { console.warn('[Customer POP Filter]', popError?.message || popError); } }
                if (requestId !== window.__customerSectionRequestId) return;
                renderCustomerTable(users, liveSync);
                if (liveSync === 'unavailable' || liveSync === 'partial') {
                    const retry = async () => {
                        const current = () => requestId === window.__customerSectionRequestId && customerView.getClientRects().length > 0;
                        if (!current()) return;
                        if (!document.hidden && !document.querySelector('.modal.show') && !customerView.contains(document.activeElement)) {
                            const url = ['online','offline'].includes(filterType) ? '/api/pppoe/active' : '/api/customers?' + customerQuery.toString();
                            const check = await jsonFetch(url,{cache:'no-store',timeout:20000,silent:true}).catch(()=>null);
                            if (check?.liveSync === 'ok' && current() && !document.querySelector('.modal.show') && !customerView.contains(document.activeElement))
                                return loadCustomerSection(filterType,titleKey);
                        }
                        if (current()) setTimeout(retry,30000);
                    };
                    setTimeout(retry,30000);
                }
            } catch (error) {
                if (requestId !== window.__customerSectionRequestId) return;
                customerView.style.display = 'block';
                customerView.hidden = false;
                customerView.innerHTML =
                    '<div class="alert alert-danger m-3"><i class="bi bi-exclamation-triangle me-2"></i>' +
                    escapeHtml(error?.message || 'Unable to load customer records.') +
                    '</div>';
                console.error('[Customer Section] render/fetch failed:', error);
            } finally {
                if (requestId === window.__customerSectionRequestId) {
                    dynamic.style.display = 'block';
                    dynamic.hidden = false;
                    customerView.style.display = 'block';
                    customerView.hidden = false;
                    if (window.innerWidth <= 768) document.getElementById('sidebar')?.classList.remove('show');
                }
            }
        }

        async function refreshCustomerSection() {
            emergencyUiUnfreeze();
            await loadCustomerSection(currentCustomerFilter, currentCustomerTitleKey || 'all_customer');
        }

        // Explicit globals keep inline sidebar/table handlers stable even if bundling/scope changes.
        window.loadCustomerSection = loadCustomerSection;
        window.refreshCustomerSection = refreshCustomerSection;
        window.filterCustomerRows = filterCustomerRows;
        window.setCustomerBillingFilter = setCustomerBillingFilter;
        window.showAddCustomerForm = showAddCustomerForm;

        async function kickCustomerFromSection(encodedUsername) {
            const username = decodeURIComponent(encodedUsername);
            if (!confirm('Kick user ' + username + '?')) return;
            try {
                await jsonFetch('/api/pppoe/kick-user', {
                    method:'POST',
                    timeout:120000,
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({username})
                });
                await refreshCustomerSection();
            } catch (error) { alert(error.message); }
        }

        async function toggleCustomerFromSection(encodedUsername, disabled) {
            const username = decodeURIComponent(encodedUsername);
            try {
                await jsonFetch('/api/pppoe/toggle-user', {
                    method:'POST',
                    timeout:120000,
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({username, disabled})
                });
                await refreshCustomerSection();
            } catch (error) { alert(error.message); }
        }

        async function viewCustomerDetails(encodedUsername) {
            const username = decodeURIComponent(String(encodedUsername || ''));
            const user = (currentCustomerUsers || []).find(item => String(item.username || '') === username)
                || (Array.isArray(window.cachedCustomers) ? window.cachedCustomers.find(item => String(item.username || '') === username) : null);
            if (!user) { if (username && typeof window.openCustomerProfile === 'function') window.openCustomerProfile(username); return; }
            const meta = parseCustomerMetadata(user);
            const initials = String(meta.displayName || username).split(/\s+/).filter(Boolean).slice(0,2).map(x=>x.charAt(0).toUpperCase()).join('') || 'CU';
            const quickPhotoUrl = String(user.photo_url || user.photoUrl || '').trim();
            const quickVerified = Boolean(user.phone_verified_at);
            const quickAvatarImg = quickPhotoUrl ? '<img src="' + escapeHtml(quickPhotoUrl) + '" alt="" loading="lazy" onerror="this.style.display=\'none\';if(this.nextElementSibling)this.nextElementSibling.style.display=\'\';">' : '';
            const quickBadge = quickVerified ? '<span class="badge badge-verified" title="Verified"><i class="bi bi-patch-check-fill" aria-hidden="true"></i>Verified</span>' : '<span class="customer-unverified-badge" title="Unverified"><i class="bi bi-patch-exclamation" aria-hidden="true"></i><span class="customer-unverified-label">Unverified</span></span>';
            const quickBillingLabel = String(user.billing_label || (String(user.billing_status || '').toLowerCase() === 'paid' ? 'Paid' : 'Unpaid / Expired'));
            const quickAreaZone = String(user.area_zone || user.areaZone || '').trim() || 'Not set';
            const quickAddress = String(user.installation_address || user.installationAddress || '').trim() || 'Not provided';
            const quickMapUrl = (window.CustomerFormHelpers && window.CustomerFormHelpers.customerMapsUrl) ? window.CustomerFormHelpers.customerMapsUrl(user) : '';
            const quickEmail = String(user.email || '').trim() || 'Not provided';
            const quickKyc = (user.nid_front_url && user.nid_back_url) ? 'NID uploaded' : (user.nid_front_url || user.nid_back_url ? 'NID partially uploaded' : 'NID not uploaded');
            const expiryRaw = String(user.expiry_date || user.expiration_date || '').trim();
            const formatQuickDate = value => {
                const iso = String(value || '').slice(0,10);
                if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return 'Not set';
                return new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:'Asia/Dhaka'}).format(new Date(iso+'T00:00:00+06:00'));
            };
            let modalEl = document.getElementById('customerQuickViewModal');
            if (!modalEl) {
                modalEl = document.createElement('div');
                modalEl.id = 'customerQuickViewModal';
                modalEl.className = 'modal fade customer-quick-modal';
                modalEl.tabIndex = -1;
                modalEl.setAttribute('aria-labelledby','customerQuickViewTitle');
                modalEl.setAttribute('aria-hidden','true');
                document.body.appendChild(modalEl);
            }
            const live = user.session || {};
            const online = customerStatus(user).online;
            const ip = live.ip || user.session_ip || user.remote_address || user.remoteAddress || 'Not assigned';
            const mac = live.mac || user.session_caller_id || user.caller_id || user.mac || user.router_mac || 'Not available';
            const packageName = user.package_name || user.profile || 'No package';
            modalEl.innerHTML = `
              <div class="modal-dialog modal-dialog-centered modal-dialog-scrollable">
                <div class="modal-content">
                  <div class="modal-header">
                    <div class="d-flex align-items-center gap-3 min-w-0">
                      <div class="quick-avatar">${quickAvatarImg}<span${quickPhotoUrl ? ' style="display:none"' : ''}>${escapeHtml(initials)}</span></div>
                      <div class="min-w-0">
                        <h5 class="modal-title fw-bold mb-1 text-dark" id="customerQuickViewTitle">${escapeHtml(meta.displayName || username)}</h5>
                        <div class="small text-secondary">${escapeHtml(meta.displayPhone || user.phone || 'No phone number')} · ${escapeHtml(username)}</div>
                        <div class="mt-1" id="quickViewBadge">${quickBadge}</div>
                      </div>
                    </div>
                    <button type="button" class="btn-close ms-3" data-bs-dismiss="modal" aria-label="Close Quick View"></button>
                  </div>
                  <div class="modal-body p-4">
                    <div class="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
                      <span id="quickViewStatus" class="quick-status ${online == null ? 'unknown' : online?'online':'offline'}"><i class="bi bi-circle-fill"></i>${online == null ? 'Unknown' : online?'Online':'Offline'}</span>
                      <span class="customer-package"><i class="bi bi-speedometer2 me-1"></i><span id="quickViewPackage">${escapeHtml(packageName)}</span></span>
                    </div>
                    <div class="row g-2">
                      <div class="col-12"><div class="quick-field"><span class="quick-label">Live Uptime</span><div class="quick-value"><span id="quickViewUptime">${escapeHtml(live.uptime || user.session_uptime || '—')}</span></div></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">Active IP</span><div class="quick-value"><code id="quickViewIp">${escapeHtml(ip)}</code><button class="quick-copy" type="button" data-copy-target="quickViewIp" title="Copy IP" aria-label="Copy IP"><i class="bi bi-copy"></i></button></div></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">MAC / Caller ID</span><div class="quick-value"><code id="quickViewMac">${escapeHtml(mac)}</code><button class="quick-copy" type="button" data-copy-target="quickViewMac" title="Copy MAC address" aria-label="Copy MAC address"><i class="bi bi-copy"></i></button></div></div></div>
                      <div class="col-12"><div class="quick-field"><span class="quick-label">Billing Expiry</span><div class="quick-value"><span id="quickViewExpiry">${escapeHtml(formatQuickDate(expiryRaw))}</span><span class="small text-muted">Asia/Dhaka</span></div></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">Billing Status</span><div class="quick-value"><span id="quickViewBillingStatus">${escapeHtml(quickBillingLabel)}</span></div></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">Area / Zone</span><div class="quick-value"><span id="quickViewAreaZone">${escapeHtml(quickAreaZone)}</span></div></div></div>
                      <div class="col-12"><div class="quick-field"><span class="quick-label">Installation Address</span><div class="quick-value"><span id="quickViewAddress">${escapeHtml(quickAddress)}</span></div></div><div id="quickViewMapWrap" class="mt-2"${quickMapUrl ? '' : ' style="display:none"'}><a id="quickViewMapLink" class="btn btn-sm btn-outline-success" target="_blank" rel="noopener" href="${escapeHtml(quickMapUrl)}"><i class="bi bi-geo-alt-fill me-1"></i>Open in Google Maps</a></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">Email</span><div class="quick-value"><span id="quickViewEmail">${escapeHtml(quickEmail)}</span></div></div></div>
                      <div class="col-6"><div class="quick-field"><span class="quick-label">KYC / NID</span><div class="quick-value"><span id="quickViewKyc">${escapeHtml(quickKyc)}</span></div></div></div>
                    </div>
                    <div id="quickViewLoadNote" class="small text-muted mt-3" role="status" aria-live="polite">Checking live session…</div>
                    <div class="d-flex justify-content-end gap-2 mt-4">
                      <button type="button" class="btn btn-light border" data-bs-dismiss="modal">Close</button>
                      <button type="button" class="btn btn-success" id="quickViewOpen360"><i class="bi bi-person-lines-fill me-1"></i>Open Customer 360</button>
                    </div>
                  </div>
                </div>
              </div>`;
            const instance = getOrCreateModal(modalEl);
            modalEl.querySelector('#quickViewOpen360')?.addEventListener('click', () => {
                instance.hide();
                if (typeof window.openCustomerProfile === 'function') window.openCustomerProfile(username);
            }, { once: true });
            if(!modalEl.dataset.copyBound){
                modalEl.dataset.copyBound='1';
                modalEl.addEventListener('click', async event => {
                    const copyButton = event.target.closest('[data-copy-target]');
                    if (!copyButton) return;
                    const target = modalEl.querySelector('#' + copyButton.dataset.copyTarget);
                    const value = String(target?.textContent || '').trim();
                    if (!value || value === '—' || value === 'Not assigned' || value === 'Not available') return;
                    try {
                        await navigator.clipboard.writeText(value);
                        copyButton.innerHTML = '<i class="bi bi-check2"></i>';
                        setTimeout(() => { if (copyButton.isConnected) copyButton.innerHTML = '<i class="bi bi-copy"></i>'; }, 1200);
                    } catch (_) {
                        const range = document.createRange(); if (target) { range.selectNodeContents(target); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); }
                    }
                });
            }
            instance.show();
            const quickViewRequestId = (window.__customerQuickViewRequestId = (window.__customerQuickViewRequestId || 0) + 1);
            try {
                const response = await jsonFetch('/api/customers/profile?username=' + encodeURIComponent(username), {timeout:30000});
                if (quickViewRequestId !== window.__customerQuickViewRequestId) return;
                const customer = response.customer || {};
                const liveData = response.live || {};
                const isOnline = Boolean(liveData.online);
                const sync = response.liveSync || response.live_sync || liveData.live_sync;
                const liveAvailable = response.liveStatusAvailable ?? (sync ? sync === 'ok' || (sync === 'partial' && isOnline) : isOnline || online != null);
                const status = modalEl.querySelector('#quickViewStatus');
                if (status) { status.className = 'quick-status ' + (!liveAvailable ? 'unknown' : isOnline?'online':'offline'); status.innerHTML = '<i class="bi bi-circle-fill"></i>' + (liveAvailable?(isOnline?'Online':'Offline'):'Live status unavailable'); }
                const setQuick = (id,value) => { const el=modalEl.querySelector('#'+id); if(el)el.textContent=value || '—'; };
                setQuick('quickViewUptime', isOnline ? (liveData.uptime || '—') : '—');
                setQuick('quickViewIp', liveData.ip || customer.remote_address || ip);
                setQuick('quickViewMac', liveData.mac || customer.caller_id || customer.onu_mac || mac);
                setQuick('quickViewPackage', customer.package_name || customer.profile || packageName);
                setQuick('quickViewExpiry', formatQuickDate(customer.expirationDate || customer.expiration_date || expiryRaw));
                setQuick('quickViewBillingStatus', customer.billing_label || customer.billing_status || quickBillingLabel);
                setQuick('quickViewAreaZone', customer.area_zone || customer.areaZone || quickAreaZone);
                setQuick('quickViewAddress', customer.installation_address || customer.installationAddress || quickAddress);
                setQuick('quickViewEmail', customer.email || quickEmail);
                setQuick('quickViewKyc', (customer.nid_front_url && customer.nid_back_url) ? 'NID uploaded' : (customer.nid_front_url || customer.nid_back_url ? 'NID partially uploaded' : 'NID not uploaded'));
                const quickMapEl = modalEl.querySelector('#quickViewMapLink'), quickMapWrap = modalEl.querySelector('#quickViewMapWrap');
                const quickMap = (window.CustomerFormHelpers && window.CustomerFormHelpers.customerMapsUrl) ? window.CustomerFormHelpers.customerMapsUrl(customer) : '';
                if (quickMapEl && quickMapWrap) { if (quickMap) { quickMapEl.href = quickMap; quickMapWrap.style.display = ''; } else { quickMapWrap.style.display = 'none'; } }
                const quickBadgeEl = modalEl.querySelector('#quickViewBadge');
                if (quickBadgeEl) { const v = Boolean(customer.phone_verified_at); quickBadgeEl.innerHTML = v ? '<span class="badge badge-verified" title="Verified"><i class="bi bi-patch-check-fill" aria-hidden="true"></i>Verified</span>' : '<span class="customer-unverified-badge" title="Unverified"><i class="bi bi-patch-exclamation" aria-hidden="true"></i><span class="customer-unverified-label">Unverified</span></span>'; }
                setQuick('quickViewLoadNote', !liveAvailable ? 'Live status is temporarily unavailable; saved customer details remain available.' : (isOnline ? 'Live session updated just now.' : 'Customer record loaded. No active PPPoE session detected.'));
            } catch (error) {
                if (quickViewRequestId !== window.__customerQuickViewRequestId) return;
                const note = modalEl.querySelector('#quickViewLoadNote');
                if (note) note.textContent = 'Live status is temporarily unavailable; saved customer details are shown.';
            }
        }

        async function fetchCustomers() {
            try {
                const data = await jsonFetch('/api/pppoe/users?filter=all');
                const users = data.users || [];
                const tbody = document.getElementById('pppoeUserList');
                if (!tbody) return;
                tbody.innerHTML = users.length ? users.map(u => {
                    const disabled = Boolean(u.disabled);
                    const safeUsername = encodeURIComponent(u.username || '');
                    return '<tr>' +
                        '<td><strong>' + escapeHtml(u.username) + '</strong></td>' +
                        '<td><span class="badge bg-info text-dark">' + escapeHtml(u.profile || 'N/A') + '</span></td>' +
                        '<td>' + escapeHtml(formatBdPhoneNumber(u.phone)) + '</td>' +
                        '<td><span class="badge ' + (disabled ? 'bg-danger' : 'bg-success') + '">' + (disabled ? 'Disabled' : 'Active') + '</span></td>' +
                        '<td>' + escapeHtml(u.expiry_date ? FazDate.formatDateTime(u.expiry_date) : 'Active') + '</td>' +
                        '<td><button class="btn btn-sm btn-outline-danger" onclick="kickUser(decodeURIComponent(\'' + safeUsername + '\'), this)">Kick</button></td>' +
                    '</tr>';
                }).join('') : '<tr><td colspan="6" class="text-center py-3">No PPPoE users found.</td></tr>';
            } catch (error) {
                const tbody = document.getElementById('pppoeUserList');
                if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="text-center py-3 text-danger">' + escapeHtml(error.message) + '</td></tr>';
            }
        }

        async function kickUser(username, btn) {
            if (!confirm('Kick user ' + username + '?')) return;
            const run = async () => {
                try {
                    window.assertJsonOk(await jsonFetch('/api/pppoe/kick-user', {
                        method:'POST', timeout:120000, headers:{'Content-Type':'application/json'}, body:JSON.stringify({username})
                    }));
                    fetchCustomers();
                } catch (error) { alert(error.message); }
            };
            if (btn && window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, run, { busyLabel: 'Kicking…' });
            return run();
        }

        async function syncCustomerExpiryDates(btn) {
            if (!confirm('Push EXP: YYYY-MM-DD comments for all customers with valid expiry dates to MikroTik? Profiles, passwords, and disabled states will not be changed.')) return;
            const run = async () => {
                try {
                    const data = window.assertJsonOk(await jsonFetch('/api/customers/sync-expiry-dates', {method:'POST', timeout:90000}));
                    alert('EXP sync finished. Updated: ' + Number(data.updated || 0) + ', skipped: ' + Number(data.skipped || 0) + ', failed: ' + Number(data.failed || 0));
                    await fetchCustomers(); await refreshDashboard();
                } catch (error) { alert(error.message || 'Failed to push EXP dates to MikroTik.'); }
            };
            if (btn && window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, run, { busyLabel: 'Pushing EXP dates…' });
            return run();
        }
        async function syncPanelCustomersToMikroTik(button){
            if(!confirm('Sync all current Billing Panel customers to MikroTik? Existing PPPoE secrets will be updated and missing secrets will be created from current customer records. Customer name, phone and expiry will be written in each RouterOS comment. Deleted/tombstoned customers will not be recreated. Continue?'))return;
            const run=async()=>{
                try{
                    const data=window.assertJsonOk(await jsonFetch('/api/customers/sync-panel-to-mikrotik',{method:'POST',timeout:120000}));
                    const failedItems=(Array.isArray(data.results)?data.results:[]).filter(item=>item.status==='failed');
                    const failureDetails=failedItems.slice(0,10).map(item=>(item.username||'Unknown user')+': '+(item.reason||item.message||'Unknown failure')).join('\\n');
                    const remaining=failedItems.length>10?'\\n...and '+(failedItems.length-10)+' more.':'';
                    alert((data.message||'Customer sync finished.')+'\nUpdated: '+(data.updated??0)+' | Created: '+(data.created??0)+' | Skipped: '+(data.skipped??0)+' | Failed: '+(data.failed??0)+(failureDetails?'\n\nFailure details:\n'+failureDetails+remaining:''));
                    await fetchCustomers();await refreshDashboard();
                }catch(error){alert('Sync to MikroTik failed: '+(error.message||'Unknown error'));}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing all customers…'});
            return run();
        }
        window.syncPanelCustomersToMikroTik=syncPanelCustomersToMikroTik;


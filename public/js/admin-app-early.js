/* Extracted from views/admin.ejs inline script (pre-Bootstrap block). */
// Keep core admin helpers available before any dependent UI code executes.
        window.setPageTitleSafe = window.setPageTitleSafe || function(title) {
            try { document.title = title || (document.body.dataset.voucherBrand || 'FAZ NETWORK'); } catch (e) {}
        };
        window.currentHotspotMode = window.currentHotspotMode || 'seamless';
        window.jsonFetch = window.jsonFetch || async function(url, opts) {
            const res = await fetch(url, opts);
            return res.json();
        };
        window.updateLanguage = window.updateLanguage || function(){};
        // Defensive UI reset: a stale Bootstrap backdrop must never own the click layer.
        try {
            document.querySelectorAll('.modal-backdrop, .offcanvas-backdrop, .sidebar-backdrop').forEach(el => el.remove());
            document.body.classList.remove('modal-open');
            document.body.style.removeProperty('overflow');
            document.body.style.removeProperty('padding-right');
        } catch (error) {
            console.warn('[Admin Boot] backdrop cleanup failed:', error);
        }

        // Guaranteed Global Fetch Helper (backward-compatible: returns object with success:false on errors)
        window.jsonFetch = async function(url, options = {}) {
            const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : 8000;
            const silent = options.silent === true;
            const callerSignal = options.signal;
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const abortFromCaller = () => controller.abort();
            if (callerSignal?.aborted) controller.abort();
            else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });

            try {
                const { timeout: _ignoredTimeout, silent: _ignoredSilent, signal: _ignoredSignal, ...fetchOptions } = options;
                const res = await fetch(url, {
                    credentials: 'include',
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        ...(fetchOptions.headers || {})
                    },
                    ...fetchOptions,
                    signal: controller.signal
                });

                if (res.status === 401) {
                    window.location.href = '/login';
                    return { success: false, status: 401, message: 'Unauthorized. Redirecting...' };
                }

                const contentType = res.headers.get('content-type') || '';
                if (contentType.includes('application/json')) {
                    const data = await res.json();
                    if (!res.ok) {
                        if (data && typeof data === 'object' && !Array.isArray(data)) {
                            return { ...data, success: false, status: res.status, message: data.message || data.error || ('Request failed (HTTP ' + res.status + ')') };
                        }
                        return { success: false, status: res.status, message: 'Request failed (HTTP ' + res.status + ')' };
                    }
                    return data;
                }
                const text = await res.text();
                return { success: res.ok, status: res.status, data: text, ...(!res.ok ? { message: text || ('Request failed (HTTP ' + res.status + ')') } : {}) };
            } catch (err) {
                if (!silent) console.error('[jsonFetch Failed]:', url, err.name === 'AbortError' ? 'Request Timed Out' : err.message);
                return {
                    success: false,
                    message: err.name === 'AbortError' ? 'Request Timed Out' : err.message
                };
            } finally {
                clearTimeout(timeoutId);
                callerSignal?.removeEventListener('abort', abortFromCaller);
            }
        };
        // Strict Fetch Helper: throws on !res.ok, network/timeout error, or data.success === false
        window.assertJsonOk = function(data, fallback) {
            if (!data || data.success === false || data.ok === false) {
                throw new Error((data && (data.message || data.error)) || fallback || 'Request failed.');
            }
            return data;
        };
        window.jsonFetchStrict = async function(url, options = {}) {
            const data = await window.jsonFetch(url, options);
            return window.assertJsonOk(data, 'Request failed.');
        };
        // Alias for backward compatibility
        window.fetchJson = window.jsonFetch;

        function safeSetText(idOrSelector, text) {
            let el = document.getElementById(idOrSelector);
            if (!el && typeof idOrSelector === 'string') {
                el = document.querySelector(idOrSelector);
            }
            if (el) {
                el.innerText = text;
            }
        }

        function setPageTitleSafe(title) {
            const el = document.getElementById('pageTitle') || document.querySelector('.page-title') || document.querySelector('h1, h2, h3');
            if (el) el.innerText = title;
        }

        function setMobilePageLoading(isLoading, label) {
            const nav = document.getElementById('adminTopBar');
            const bar = document.getElementById('mobilePageLoadingBar');
            const status = document.getElementById('mobileHeaderStatusText');
            if (nav) nav.classList.toggle('is-loading', Boolean(isLoading));
            if (bar) bar.setAttribute('aria-hidden', isLoading ? 'false' : 'true');
            if (status) status.textContent = label || (isLoading ? 'LOADING' : 'READY');
        }
        // Hotspot global entry points: define these before any dependent admin code executes.
        window.loadHotspotDashboard = function() {
            // The Hotspot Dashboard menu now opens the canonical nine-card overview.
            // Do not rebuild the legacy circular dashboard in dynamicPageContent.
            if (typeof window.switchView === 'function') window.switchView('hotspot-dashboard');
            if (typeof window.startNocPolling === 'function') window.startNocPolling();
            return false;
        };
        window.loadHotspotServerProfiles = function() {
            if (typeof window.renderHotspotServerProfiles === 'function') return window.renderHotspotServerProfiles();
            console.error('[Hotspot Server Profiles] UI module did not load.');
            return false;
        };

        // Bind navigation to the current All Hotspot Users renderer; do not override it with the legacy table loader.
        window.loadHotspotSection = loadHotspotSection;

        function formatHotspotDuration(value) {
            const raw=String(value||'').trim();
            if(!raw) return '-';
            const m=raw.match(/(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i);
            if(!m || !m[0]) return raw;
            const parts=[];
            if(m[1]) parts.push(m[1]+'w');
            if(m[2]) parts.push(m[2]+'d');
            if(m[3]) parts.push(m[3]+'h');
            if(m[4]) parts.push(m[4]+'m');
            if(m[5]) parts.push(m[5]+'s');
            return parts.length?parts.slice(0,3).join(' '):raw;
        }

        function formatHotspotBytes(value) {
            const n=Number(value||0);
            if(!Number.isFinite(n)||n<=0) return '0 B';
            const units=['B','KB','MB','GB','TB'];
            const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),units.length-1);
            return (n/Math.pow(1024,i)).toFixed(i?1:0)+' '+units[i];
        }

        function renderAllHotspotUsers(users, activeUsers) {
            const tbody=document.getElementById('hotspotUserBody');
            if(!tbody) return;
            const activeMap=new Map((Array.isArray(activeUsers)?activeUsers:[]).map(s=>[String(s.user||'').toLowerCase(),s]));
            const rows=(Array.isArray(users)?users:[]).map(function(u,index){
                const name=String(u.name||u.username||'-');
                const live=activeMap.get(name.toLowerCase());
                const status=live?'<span class="badge rounded-pill bg-success-subtle text-success-emphasis border border-success-subtle"><i class="bi bi-circle-fill me-1" style="font-size:7px"></i>Active</span>':'<span class="badge rounded-pill bg-light text-secondary border"><i class="bi bi-circle me-1"></i>Offline</span>';
                return '<tr data-hotspot-row><td class="text-muted fw-semibold">'+(index+1)+'</td><td><div class="d-flex align-items-center gap-2"><span class="hotspot-user-icon"><i class="bi bi-telephone-fill"></i></span><strong>'+escapeHtml(name)+'</strong></div></td><td><span class="badge rounded-pill bg-success-subtle text-success-emphasis border border-success-subtle">'+escapeHtml(u.profile||'No Plan')+'</span></td><td><span class="font-monospace">'+escapeHtml(formatHotspotDuration(u.uptime||u.limitUptime))+'</span></td><td>'+status+'</td><td><span class="small text-muted">'+escapeHtml(u.comment||'—')+'</span></td><td class="text-end"><div class="btn-group btn-group-sm"><button type="button" class="btn btn-outline-success" title="Edit" onclick="openHotspotUserEditModal('+JSON.stringify(u)+')"><i class="bi bi-pencil-square"></i></button><button type="button" class="btn btn-outline-danger" title="Delete" onclick="removeHotspotUser('+JSON.stringify(name)+')"><i class="bi bi-trash3"></i></button></div></td></tr>';
            }).join('');
            tbody.innerHTML=rows||'<tr><td colspan="7" class="text-center py-5"><div class="hotspot-empty-icon"><i class="bi bi-database"></i></div><div class="fw-semibold text-secondary mt-2">No Hotspot users found</div><div class="small text-muted">Create a customer account to get started.</div></td></tr>';
            safeSetText('hotspotSectionCount',Array.isArray(users)?users.length:0);
            updateLanguage(localStorage.getItem('faz_preferred_lang')||'en');
        }

        function renderActiveHotspotUsers(users) {
            const tbody=document.getElementById('hotspotUserBody');
            if(!tbody) return;
            const rows=(Array.isArray(users)?users:[]).map(function(s,index){
                return '<tr><td class="text-muted fw-semibold">'+(index+1)+'</td><td><strong>'+escapeHtml(s.user||'-')+'</strong></td><td><span class="badge rounded-pill bg-light text-dark border font-monospace">'+escapeHtml(s.address||'-')+'</span></td><td class="font-monospace text-secondary">'+escapeHtml(s.macAddress||'-')+'</td><td class="font-monospace">'+escapeHtml(formatHotspotDuration(s.uptime))+'</td><td><span class="text-primary">'+formatHotspotBytes(s.bytesIn)+'</span> <span class="text-muted">/</span> <span class="text-success">'+formatHotspotBytes(s.bytesOut)+'</span></td><td class="text-end"><button type="button" class="btn btn-sm btn-outline-danger" onclick="disconnectHotspotActive('+JSON.stringify(s.id)+','+JSON.stringify(s.user||'')+')"><i class="bi bi-power me-1"></i>Disconnect</button></td></tr>';
            }).join('');
            tbody.innerHTML=rows||'<tr><td colspan="7" class="text-center py-5"><div class="hotspot-empty-icon"><i class="bi bi-wifi-off"></i></div><div class="fw-semibold text-secondary mt-2">No live active sessions at the moment</div><div class="small text-muted">Connected Hotspot clients will appear here automatically.</div></td></tr>';
            safeSetText('hotspotSectionCount',Array.isArray(users)?users.length:0);
            const lang=localStorage.getItem('faz_preferred_lang')||'en'; updateLanguage(lang);
        }

        function filterHotspotRows(query) {
            const q=String(query||'').trim().toLowerCase();
            document.querySelectorAll('#hotspotUserBody tr[data-hotspot-row]').forEach(function(row){row.style.display=row.innerText.toLowerCase().includes(q)?'':'none';});
        }

        async function disconnectHotspotActive(id, username) {
            if(!id) return;
            if(!confirm('Disconnect '+(username||'this active session')+'?')) return;
            try {
                await window.jsonFetchStrict('/api/hotspot/active/disconnect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id})});
                await window.loadHotspotSection('active','active_user');
            } catch(error){ alert(error.message||'Unable to disconnect active session.'); }
        }

        function openHotspotUserEditModal(user) {
            purgeStuckBackdrops();
            const existing=document.getElementById('hotspotUserEditModal');
            if(existing) existing.remove();
            const modal=document.createElement('div');
            modal.id='hotspotUserEditModal'; modal.className='modal fade'; modal.tabIndex=-1;
            modal.innerHTML='<div class="modal-dialog modal-dialog-centered"><div class="modal-content"><div class="modal-header"><h5 class="modal-title"><i class="bi bi-pencil-square text-success me-2"></i>Edit Hotspot User</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><div class="modal-body"><div class="alert alert-light border mb-3">User editing is currently limited to MikroTik-backed account details.</div><div class="row g-3"><div class="col-12"><label class="form-label">User / Phone</label><input class="form-control" value="'+escapeHtml(user.name||user.username||'')+'" readonly></div><div class="col-md-6"><label class="form-label">Profile / Plan</label><input class="form-control" value="'+escapeHtml(user.profile||'')+'" readonly></div><div class="col-md-6"><label class="form-label">Uptime Limit</label><input class="form-control" value="'+escapeHtml(user.limitUptime||'')+'" readonly></div><div class="col-12"><label class="form-label">Comment</label><textarea class="form-control" rows="3" readonly>'+escapeHtml(user.comment||'')+'</textarea></div></div></div><div class="modal-footer"><button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button></div></div></div>';
            document.body.appendChild(modal);
            const instance=bootstrap.Modal.getOrCreateInstance(modal,{backdrop:'static',keyboard:true});
            modal.addEventListener('hidden.bs.modal',function(){modal.remove();purgeStuckBackdrops();},{once:true});
            instance.show();
        }

        window.loadHotspotVoucherRecords = async function(filter,title){
            const container=document.getElementById('dynamicPageContent');
            window.__hotspotVoucherFilter=String(filter||'all').toLowerCase();
            window.__hotspotVoucherTitle=title||'Vouchers & Cleanup';
            if(window.hotspotVoucherSelection)window.hotspotVoucherSelection.clear();
            if(document.getElementById('view-main-dashboard'))document.getElementById('view-main-dashboard').style.display='none';
            if(document.getElementById('view-hotspot-dashboard'))document.getElementById('view-hotspot-dashboard').style.display='none';
            if(!container)return false;
            container.style.display='block';if(typeof closeSidebarMobile==='function')closeSidebarMobile();
            safeSetText('pageTitle',title||'Vouchers & Cleanup');
            container.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-custom-header flex-wrap"><div><i class="bi bi-ticket-perforated-fill text-success me-2"></i><strong>'+escapeHtml(title||'Vouchers & Cleanup')+'</strong><div class="small text-muted mt-1">Calendar validity · First login starts the timer · Expired credentials are evicted</div></div><div class="d-flex flex-wrap gap-2 ms-auto"><a href="/admin/reports/usage?type=hotspot" class="btn btn-outline-success btn-sm" title="Hotspot data usage report"><i class="bi bi-graph-up-arrow me-1"></i><span data-key="usage_report">Usage Report</span></a></div></div><div class="hotspot-hub-tabs d-flex flex-wrap gap-2 px-3 pt-3" role="tablist" aria-label="Hotspot voucher views"><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="all" data-key="hotspot_hub_all_vouchers" onclick="window.loadHotspotVoucherRecords(\'all\',\'Vouchers & Cleanup\')">All Vouchers</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="unused" data-key="hotspot_hub_unused" onclick="window.loadHotspotVoucherRecords(\'unused\',\'Unused Vouchers\')">Unused</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="cleanup" data-key="expired_cleanup" onclick="window.loadHotspotVoucherRecords(\'cleanup\',\'Expired & Cleanup\')">Expired &amp; Cleanup</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="sales" data-key="hotspot_hub_sales_history" onclick="window.loadHotspotVoucherSales()">Sales History</button></div><div id="hsBulkBar" class="hotspot-bulk-bar d-none align-items-center flex-wrap gap-2 px-3 pt-2" role="region" aria-label="Bulk voucher actions"><strong><span id="hsBulkCount">0</span> <span data-key="hotspot_bulk_selected">selected</span></strong><button type="button" class="btn btn-danger btn-sm" id="hsBulkDeleteBtn" data-key="hotspot_bulk_delete_selected" onclick="window.deleteSelectedHotspotVouchers()">Delete Selected</button><button type="button" class="btn btn-outline-secondary btn-sm" id="hsBulkClearBtn" data-key="hotspot_bulk_clear" onclick="window.clearHotspotVoucherSelection()">Clear</button><span id="hsBulkStatus" class="small text-muted" role="status"></span></div><div class="card-body"><div class="hotspot-voucher-desktop-wrap d-none d-md-block table-responsive"><table class="table table-hover align-middle"><thead id="hsVoucherRecordsHead"><tr><th><input type="checkbox" id="hotspotSelectAll" class="form-check-input" aria-label="Select all vouchers on this page" onchange="window.toggleHotspotSelectAll(this)"></th><th>Customer / Type</th><th>Phone</th><th>Voucher PIN / Username</th><th>Password</th><th>MAC Address</th><th>Profile</th><th>Validity</th><th>First Login</th><th>Expiry</th><th>Live Status</th><th>Account Type</th><th>Actions</th></tr></thead><tbody id="hsVoucherRecordsBody"><tr><td colspan="13" class="text-center py-4">Loading voucher records...</td></tr></tbody></table></div><div id="hsVoucherMobileList" class="hotspot-voucher-mobile-list d-md-none"><div class="text-center py-4 text-muted">Loading voucher records...</div></div><div id="hsVoucherRecordsNote" class="small text-muted mt-2"></div></div></div></section>';
            if(typeof window.markHotspotHubTab==='function')window.markHotspotHubTab(window.__hotspotVoucherFilter);
            try{
                const data=await jsonFetch('/api/hotspot/voucher-records?status='+encodeURIComponent(filter||'all'));
                const rows=Array.isArray(data.vouchers)?data.vouchers:[];
                const body=document.getElementById('hsVoucherRecordsBody'),mobile=document.getElementById('hsVoucherMobileList'),head=document.getElementById('hsVoucherRecordsHead');
                if(head&&String(filter||'all').toLowerCase()==='unused')head.innerHTML='<tr><th><input type="checkbox" id="hotspotSelectAll" class="form-check-input" aria-label="Select all vouchers on this page" onchange="window.toggleHotspotSelectAll(this)"></th><th>Voucher Type</th><th>Phone</th><th>Voucher PIN</th><th>Password</th><th>Profile</th><th>Validity</th><th>First Login</th><th>Expiry</th><th>Status</th><th>Account Type</th><th>Actions</th></tr>';
                const fmt=function(value){if(!value)return 'Not activated';const d=new Date(value);return Number.isNaN(d.getTime())?'—':d.toLocaleString('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});};
                const badge=function(status){const st=String(status||'unused').toLowerCase();const cls=st.includes('online')?'bg-success':st.includes('expired')?'bg-danger':st.includes('active')?'bg-primary':st.includes('pending')?'bg-warning text-dark':'bg-secondary';return '<span class="badge hotspot-voucher-status '+cls+'">'+escapeHtml(status||'Offline')+'</span>';};
                const enc=function(value){return encodeURIComponent(String(value||''));};
                if(body)body.innerHTML=rows.map(function(v){const scratchUnused=Boolean(v.is_scratch_unused)||(String(v.subscriber_type||'').toLowerCase()==='scratch_voucher'&&String(v.db_status||v.status||'').toLowerCase()==='unused');return '<tr><td><input type="checkbox" class="form-check-input hotspot-voucher-select" data-username="'+enc(v.username)+'" aria-label="Select voucher" onchange="window.toggleHotspotVoucherSelection(this)"></td><td><strong>'+escapeHtml(scratchUnused?'Printable scratch card':(v.customer_name||v.subscriber_type||'Direct subscriber'))+'</strong></td><td>'+escapeHtml(v.phone||'—')+'</td><td><strong class="font-monospace">'+escapeHtml(v.username||'—')+'</strong></td><td><span class="font-monospace">'+escapeHtml(scratchUnused?(v.password||'—'):'—')+'</span></td>'+(String(filter||'all').toLowerCase()==='unused'?'':'<td>'+escapeHtml(scratchUnused?'—':(v.mac_address||'—'))+'</td>')+'<td>'+escapeHtml(v.profile||'—')+'</td><td>'+escapeHtml(v.validity||'—')+'</td><td>'+escapeHtml(fmt(v.first_login_at))+'</td><td>'+escapeHtml(fmt(v.expires_at))+'</td><td>'+badge(v.display_status||v.status)+'<div class="small text-muted mt-1">'+escapeHtml(v.session_ip||v.cleanup_status||'—')+'</div></td><td><span class="badge bg-light text-dark">'+escapeHtml(v.subscriber_type||'legacy')+'</span><div class="small text-muted">'+escapeHtml(v.activation_type||'legacy')+'</div></td><td><div class="d-flex gap-1">'+(scratchUnused?'<button class="btn btn-outline-success btn-sm" data-batch-id="'+enc(v.batch_id)+'" onclick="window.openSavedVoucherBatch(this.dataset.batchId)">Print batch</button>':'')+'<button class="btn btn-outline-danger btn-sm" data-username="'+enc(v.username)+'" onclick="window.deleteHotspotVoucher(this.dataset.username)">Delete</button></div></td></tr>';}).join('')||'<tr><td colspan="13" class="text-center py-5 text-muted">No Hotspot users found.</td></tr>';
                if(mobile)mobile.innerHTML=rows.map(function(v){const scratchUnused=Boolean(v.is_scratch_unused)||(String(v.subscriber_type||'').toLowerCase()==='scratch_voucher'&&String(v.db_status||v.status||'').toLowerCase()==='unused');return '<article class="hotspot-voucher-card"><div class="hotspot-voucher-row1"><input type="checkbox" class="form-check-input hotspot-voucher-select" data-username="'+enc(v.username)+'" aria-label="Select voucher" onchange="window.toggleHotspotVoucherSelection(this)"><div class="hotspot-voucher-user">'+escapeHtml(scratchUnused?'Unused Scratch Card':(v.customer_name||v.username||'—'))+'</div><div class="hotspot-voucher-profile">'+escapeHtml(v.profile||'—')+'</div>'+badge(v.display_status||v.status)+'</div><div class="small text-muted mt-1">'+escapeHtml(v.phone||'Phone not set')+'</div>'+(scratchUnused?'<div class="mt-2"><div>Voucher PIN: <strong class="font-monospace">'+escapeHtml(v.username||'—')+'</strong></div><div>Password: <strong class="font-monospace">'+escapeHtml(v.password||'—')+'</strong></div></div>':'<div class="mt-2">Username: <strong class="font-monospace">'+escapeHtml(v.username||'—')+'</strong><div>MAC Address: <strong class="font-monospace">'+escapeHtml(v.mac_address||'—')+'</strong></div></div>')+'<div class="hotspot-voucher-row2"><div>📅 Valid: <strong>'+escapeHtml(v.validity||'—')+'</strong><div class="small text-muted mt-1">First: '+escapeHtml(fmt(v.first_login_at))+'</div></div><div class="hotspot-voucher-expiry">Exp: <strong>'+escapeHtml(fmt(v.expires_at))+'</strong><div class="small text-muted mt-1">'+escapeHtml(v.subscriber_type||'legacy')+' / '+escapeHtml(v.activation_type||'legacy')+'</div></div><div class="hotspot-voucher-actions">'+(scratchUnused?'<button class="btn btn-outline-success btn-sm" data-batch-id="'+enc(v.batch_id)+'" onclick="window.openSavedVoucherBatch(this.dataset.batchId)">Print batch</button>':'')+'<button class="btn btn-outline-danger btn-sm" data-username="'+enc(v.username)+'" onclick="window.deleteHotspotVoucher(this.dataset.username)">Delete</button></div></div></article>';}).join('')||'<div class="text-center py-5 text-muted">No Hotspot users found.</div>';
                safeSetText('hsVoucherRecordsNote','Showing '+rows.length+' vouchers');
                if(window.__hotspotBulkResult){var noteEl=document.getElementById('hsVoucherRecordsNote');if(noteEl)noteEl.textContent+=' · '+window.__hotspotBulkResult;window.__hotspotBulkResult='';}
                if(typeof window.refreshHotspotBulkBar==='function')window.refreshHotspotBulkBar();
            }catch(error){
                const body=document.getElementById('hsVoucherRecordsBody'),mobile=document.getElementById('hsVoucherMobileList');
                if(body)body.innerHTML='<tr><td colspan="13" class="text-center text-danger py-4">'+escapeHtml(error.message||'Could not load voucher records')+'</td></tr>';
                if(mobile)mobile.innerHTML='<div class="text-center text-danger py-4">'+escapeHtml(error.message||'Could not load voucher records')+'</div>';
            }
            return false;
        };
        window.deleteHotspotVoucher = async function(encodedUsername){
            const username=decodeURIComponent(String(encodedUsername||''));
            if(!username||!confirm('Delete this voucher? The hotspot user and its sessions will be removed from MikroTik, and the voucher will be marked deleted in the panel. Voucher sales, payment and transaction history are preserved.'))return;
            try{window.assertJsonOk(await window.jsonFetch('/api/hotspot/users/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));await window.loadHotspotVoucherRecords('all','Vouchers & Cleanup');}
            catch(error){alert(error.message||'Unable to remove Hotspot credentials.');}
        };
        // Hotspot Vouchers & Sales Hub — bulk selection. The set lives on window
        // so it survives the table re-render; it is cleared whenever a new
        // filter/tab is loaded. Bulk delete reuses the canonical soft-delete
        // (verified MikroTik purge + status='deleted'); it never hard-deletes.
        window.hotspotVoucherSelection = window.hotspotVoucherSelection || new Set();
        window.markHotspotHubTab = function(active){
            document.querySelectorAll('.hotspot-hub-tab').forEach(function(b){
                var on=String(b.dataset.hubFilter||'')===String(active||'');
                b.classList.toggle('btn-success',on);
                b.classList.toggle('btn-outline-success',!on);
                if(on)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
            });
        };
        window.refreshHotspotBulkBar = function(){
            var bar=document.getElementById('hsBulkBar'),countEl=document.getElementById('hsBulkCount');
            var n=window.hotspotVoucherSelection.size;
            if(countEl)countEl.textContent=String(n);
            if(bar){bar.classList.toggle('d-none',n===0);bar.classList.toggle('d-flex',n>0);}
            var selectAll=document.getElementById('hotspotSelectAll');
            if(selectAll){
                var boxes=Array.prototype.slice.call(document.querySelectorAll('.hotspot-voucher-select'));
                var checked=boxes.filter(function(b){return b.checked;}).length;
                selectAll.checked=boxes.length>0&&checked===boxes.length;
                selectAll.indeterminate=checked>0&&checked<boxes.length;
            }
        };
        window.toggleHotspotVoucherSelection = function(box){
            if(!box)return;
            var username=String(box.dataset.username||'');
            if(!username)return;
            if(box.checked)window.hotspotVoucherSelection.add(username);
            else window.hotspotVoucherSelection.delete(username);
            window.refreshHotspotBulkBar();
        };
        window.toggleHotspotSelectAll = function(box){
            if(!box)return;
            document.querySelectorAll('.hotspot-voucher-select').forEach(function(b){
                b.checked=box.checked;
                var username=String(b.dataset.username||'');
                if(!username)return;
                if(box.checked)window.hotspotVoucherSelection.add(username);
                else window.hotspotVoucherSelection.delete(username);
            });
            window.refreshHotspotBulkBar();
        };
        window.clearHotspotVoucherSelection = function(){
            window.hotspotVoucherSelection.clear();
            document.querySelectorAll('.hotspot-voucher-select').forEach(function(b){b.checked=false;});
            var statusEl=document.getElementById('hsBulkStatus');
            if(statusEl)statusEl.textContent='';
            window.refreshHotspotBulkBar();
        };
        window.deleteSelectedHotspotVouchers = async function(){
            var usernames=Array.from(window.hotspotVoucherSelection);
            if(!usernames.length)return;
            if(!confirm('Delete '+usernames.length+' selected voucher(s)? The hotspot users and their sessions will be removed from MikroTik, and the vouchers will be marked deleted in the panel. Voucher sales, payment and transaction history are preserved.'))return;
            var btn=document.getElementById('hsBulkDeleteBtn'),statusEl=document.getElementById('hsBulkStatus');
            var run=async function(){
                if(statusEl)statusEl.textContent='Deleting '+usernames.length+' voucher(s)…';
                try{
                    var data=await window.jsonFetchStrict('/api/hotspot/vouchers/bulk-delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({usernames:usernames}),timeout:180000});
                    var deleted=Array.isArray(data.deleted)?data.deleted:[];
                    var failed=Array.isArray(data.failed)?data.failed:[];
                    window.__hotspotBulkResult=deleted.length+' deleted'+(failed.length?', '+failed.length+' failed':'')+'.';
                    if(failed.length)alert(failed.length+' voucher(s) could not be deleted:\n'+failed.map(function(f){return f.username+': '+f.reason;}).join('\n'));
                    window.hotspotVoucherSelection.clear();
                    await window.loadHotspotVoucherRecords(window.__hotspotVoucherFilter||'all',window.__hotspotVoucherTitle||'Vouchers & Cleanup');
                }catch(error){
                    if(statusEl)statusEl.textContent='';
                    alert(error.message||'Unable to delete the selected vouchers.');
                }finally{
                    window.refreshHotspotBulkBar();
                }
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&btn)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Deleting…'});
            return run();
        };
        window.loadHotspotVoucherSales = async function(startDate,endDate){
            const container=document.getElementById('dynamicPageContent');
            if(document.getElementById('view-main-dashboard'))document.getElementById('view-main-dashboard').style.display='none';
            if(document.getElementById('view-hotspot-dashboard'))document.getElementById('view-hotspot-dashboard').style.display='none';
            if(!container)return false;
            const previousCategory=document.getElementById('hsSalesCategory')?.value||'all';
            const previousStart=document.getElementById('hsSalesStartDate')?.value||'';
            const previousEnd=document.getElementById('hsSalesEndDate')?.value||'';
            const start=arguments.length>0?String(startDate||''):previousStart;
            const end=arguments.length>1?String(endDate||''):previousEnd;
            container.style.display='block';
            if(typeof closeSidebarMobile==='function')closeSidebarMobile();
            safeSetText('pageTitle','Voucher Sales History');
            container.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-receipt-cutoff text-success me-2"></i><strong>Voucher Sales History</strong></div><div class="hotspot-hub-tabs d-flex flex-wrap gap-2 px-3 pt-3" role="tablist" aria-label="Hotspot voucher views"><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="all" data-key="hotspot_hub_all_vouchers" onclick="window.loadHotspotVoucherRecords(\'all\',\'Vouchers & Cleanup\')">All Vouchers</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="unused" data-key="hotspot_hub_unused" onclick="window.loadHotspotVoucherRecords(\'unused\',\'Unused Vouchers\')">Unused</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="cleanup" data-key="expired_cleanup" onclick="window.loadHotspotVoucherRecords(\'cleanup\',\'Expired & Cleanup\')">Expired &amp; Cleanup</button><button type="button" class="btn btn-sm btn-outline-success hotspot-hub-tab" data-hub-filter="sales" data-key="hotspot_hub_sales_history" onclick="window.loadHotspotVoucherSales()">Sales History</button></div><div class="card-body"><div class="alert alert-light border small">Only processed transactions matched to a known Hotspot voucher are counted as collected payments. Voucher list price alone is not treated as revenue.</div><div class="row g-3 mb-3 align-items-end"><div class="col-12 col-lg-3"><label class="form-label" for="hsSalesCategory">Sales Category</label><select class="form-select" id="hsSalesCategory"><option value="all">All categories</option><option value="mfs">Online MFS</option><option value="scratch_voucher">Scratch Card</option><option value="admin_voucher">Admin Manual</option></select></div><div class="col-6 col-lg-2"><label class="form-label" for="hsSalesStartDate">Start Date</label><input class="form-control" type="date" id="hsSalesStartDate"></div><div class="col-6 col-lg-3"><label class="form-label" for="hsSalesEndDate">End Date</label><input class="form-control" type="date" id="hsSalesEndDate"></div><div class="col-12 col-lg-2 d-flex gap-2"><button class="btn btn-success" type="button" id="hsSalesApplyRange">Apply</button><button class="btn btn-outline-secondary" type="button" id="hsSalesClearRange">Clear</button></div><div class="col-6 col-lg-2"><div class="card card-body"><div class="small text-muted">Total Vouchers Sold</div><strong class="fs-4" id="hsSalesVoucherCount">—</strong></div></div><div class="col-6 col-lg-2"><div class="card card-body"><div class="small text-muted">Matched Transactions</div><strong class="fs-4" id="hsSalesCount">—</strong></div></div><div class="col-6 col-lg-2"><div class="card card-body"><div class="small text-muted">Total Revenue Collected</div><strong class="fs-4 text-success">৳ <span id="hsSalesAmount">—</span></strong></div></div><div class="col-12"><div class="small text-warning d-none" id="hsSalesCountCoverage" role="status">Some legacy archived sales have no retained voucher-count evidence; total vouchers sold is a verified minimum for this range.</div></div></div><div class="table-responsive"><table class="table table-hover align-middle"><thead><tr><th>Date</th><th>Category</th><th>Voucher</th><th>Channel</th><th>Transaction ID</th><th>Sender</th><th>Amount</th><th>Status</th></tr></thead><tbody id="hsVoucherSalesBody"><tr><td colspan="8" class="text-center py-4">Loading matched payment history...</td></tr></tbody></table></div></div></div></section>';
            if(typeof window.markHotspotHubTab==='function')window.markHotspotHubTab('sales');
            const categoryControl=document.getElementById('hsSalesCategory'),startControl=document.getElementById('hsSalesStartDate'),endControl=document.getElementById('hsSalesEndDate');
            if(categoryControl)categoryControl.value=previousCategory;
            if(startControl)startControl.value=start;
            if(endControl)endControl.value=end;
            try{
                const category=categoryControl?.value||'all';
                const params=new URLSearchParams();
                if(start)params.set('startDate',start);
                if(end)params.set('endDate',end);
                if(category!=='all')params.set('category',category);
                const data=await jsonFetch('/api/hotspot/voucher-sales'+(params.toString()?'?'+params.toString():''));
                safeSetText('hsSalesVoucherCount',Number(data.totalVouchersSold||0).toLocaleString());
                safeSetText('hsSalesCount',Number(data.matchedTransactions||0).toLocaleString());
                const coverage=document.getElementById('hsSalesCountCoverage');
                if(coverage)coverage.classList.toggle('d-none',data.voucherCountComplete!==false);
                safeSetText('hsSalesAmount',Number(data.totalAmount||0).toFixed(2));
                const body=document.getElementById('hsVoucherSalesBody');
                const fmt=function(value){if(!value)return '—';const d=new Date(value);return Number.isNaN(d.getTime())?'—':d.toLocaleString('en-GB',{timeZone:'Asia/Dhaka'});};
                if(body)body.innerHTML=(data.transactions||[]).map(function(t){return '<tr><td>'+fmt(t.created_at)+'</td><td>'+escapeHtml(({mfs:'Online MFS',scratch_voucher:'Scratch Card',admin_voucher:'Admin Manual'}[t.subscriber_type]||'Other / legacy'))+'</td><td>'+escapeHtml(t.matched_username||'—')+'</td><td>'+escapeHtml(t.channel||'—')+'</td><td class="font-monospace">'+escapeHtml(t.trx_id||'—')+'</td><td>'+escapeHtml(t.sender_phone||'—')+'</td><td>৳ '+Number(t.amount||0).toFixed(2)+'</td><td><span class="badge bg-success">'+escapeHtml(t.status||'processed')+'</span></td></tr>';}).join('')||'<tr><td colspan="8" class="text-center py-5 text-muted">No processed payments matched to Hotspot vouchers yet.</td></tr>';
            }catch(error){
                const body=document.getElementById('hsVoucherSalesBody');
                if(body)body.innerHTML='<tr><td colspan="8" class="text-center text-danger py-4">'+escapeHtml(error.message||'Could not load voucher payment history')+'</td></tr>';
            }
            document.getElementById('hsSalesApplyRange')?.addEventListener('click',function(){
                const start=document.getElementById('hsSalesStartDate')?.value||'',end=document.getElementById('hsSalesEndDate')?.value||'';
                if(start&&end&&start>end){const body=document.getElementById('hsVoucherSalesBody');if(body)body.innerHTML='<tr><td colspan="8" class="text-center text-danger py-4">Start date must be on or before end date.</td></tr>';return;}
                window.loadHotspotVoucherSales(start,end);
            });
            document.getElementById('hsSalesClearRange')?.addEventListener('click',function(){
                const start=document.getElementById('hsSalesStartDate'),end=document.getElementById('hsSalesEndDate'),category=document.getElementById('hsSalesCategory');
                if(start)start.value='';if(end)end.value='';if(category)category.value='all';
                window.loadHotspotVoucherSales('','');
            });
            document.getElementById('hsSalesCategory')?.addEventListener('change',function(){
                window.loadHotspotVoucherSales(document.getElementById('hsSalesStartDate')?.value||'',document.getElementById('hsSalesEndDate')?.value||'');
            });
            if(window.hotspotVoucherSalesRefreshTimer)window.clearTimeout(window.hotspotVoucherSalesRefreshTimer);
            window.hotspotVoucherSalesRefreshTimer=window.setTimeout(function(){
                window.hotspotVoucherSalesRefreshTimer=null;
                if(document.getElementById('hsSalesCategory'))window.loadHotspotVoucherSales();
            },10000);
            return false;
        };

        let currentHotspotMode = window.currentHotspotMode || 'seamless';
        let currentHotspotTitleKey = '';
        let currentHotspotProfiles = [];
        let currentVoucherBatch = [];
        let currentVoucherTemplate = ['basic','standard','pro'].includes(document.body.dataset.voucherTemplate) ? document.body.dataset.voucherTemplate : 'standard';
        let currentVoucherBranding = {name: document.body.dataset.voucherBrand || 'FAZ NETWORK', logoUrl: document.body.dataset.voucherLogo || '', site: document.body.dataset.voucherSite || '', phone: document.body.dataset.voucherPhone || ''};

        function hotspotTitle(key) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            return translations[lang]?.[key] || translations.en[key] || key;
        }

        function hideAdminViews() {
            document.querySelectorAll('.admin-view').forEach(function(view){ view.style.display='none'; });
        }

        function removeHotspotView() {
            document.querySelectorAll('.hotspot-dynamic-view').forEach(function(view){ view.remove(); });
        }

        function hotspotSubnavMarkup() {
            return '<nav class="hotspot-subnav" aria-label="Hotspot sections">'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotDashboard()">▦ Dashboard</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotSection(\'all\',\'all_user\')">▤ All Hotspot Users</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotSection(\'active\',\'active_user\')">◉ Active Sessions</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotProfiles(\'hotspot_profile\')">⚙ Profiles &amp; Packages</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotServerProfiles()">☷ Server Profile</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadVoucherGeneratorSection()">＋ Generate / Print</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotVoucherRecords(\'all\',\'Vouchers & Cleanup\')">▤ Vouchers &amp; Cleanup</button>'+
              '<button type="button" class="hotspot-subnav-link" onclick="window.loadHotspotVoucherSales()">৳ Sales History</button>'+
            '</nav>';
        }

        function appendHotspotView(html) {
            purgeStuckBackdrops();
            hideAdminViews();
            removeHotspotView();
            const dashboardView = document.getElementById('view-main-dashboard');
            if (dashboardView) dashboardView.style.display = 'none';
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            dynamic.innerHTML = html;
            if (!dynamic.querySelector('.hotspot-subnav')) dynamic.insertAdjacentHTML('afterbegin', hotspotSubnavMarkup());
            const view = dynamic.querySelector('.hotspot-dynamic-view');
            if (view) view.style.display = 'block';
            if(window.innerWidth<=768) {
                closeSidebarMobile();
                purgeStuckBackdrops();
            }
        }

        function setHotspotTitle(key) {
            currentHotspotTitleKey=key;
            setPageTitleSafe(hotspotTitle(key));
        }

        function hotspotBandwidthLabel(bytes){
            const n=Number(bytes||0); if(!Number.isFinite(n)||n<=0) return '0 B';
            const units=['B','KB','MB','GB','TB']; const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),units.length-1);
            return (n/Math.pow(1024,i)).toFixed(i?1:0)+' '+units[i];
        }
        function printHotspotSlip(){
            const card=document.getElementById('hotspotCreatedCredentials'); if(!card)return;
            const w=window.open('', '_blank', 'width=420,height=600'); if(!w)return;
            w.document.write(`<!doctype html><html><head><title>${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} Hotspot Slip</title><style>body{font-family:Arial;padding:24px;color:#0a3d2e}.slip{border:2px dashed #0a3d2e;padding:22px;border-radius:10px}.label{font-size:12px;color:#64748b}.value{font-size:20px;font-weight:700;font-family:monospace}
/* Mobile-only customer action and Customer 360 density fixes. Desktop styles remain unchanged. */
@media (max-width: 767.98px) {
  .mobile-customer-card-cell .mc-actions .mc-pay {
    min-width: 44px;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    touch-action: manipulation;
    position: relative;
    z-index: 2;
  }
  .mobile-customer-card-cell .mc-telemetry-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .mobile-customer-card-cell .mc-telemetry-item {
    min-width: 0;
  }
  .mobile-customer-card-cell .mc-telemetry-item code {
    display: block;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
    font-size: 0.75rem;
    line-height: 1.4;
  }
  #editCustomerModal .modal-dialog {
    margin: .35rem;
    max-width: none;
    min-height: calc(100% - .7rem);
  }
  #editCustomerModal .modal-content {
    border-radius: 14px;
  }
  #editCustomerModal .modal-header {
    padding: .7rem .75rem;
    gap: .4rem;
    align-items: flex-start;
  }
  #editCustomerModal .modal-header > .d-flex {
    flex-wrap: wrap;
    gap: .45rem !important;
    min-width: 0;
  }
  #editCustomerModal #modalCustomerTitle {
    font-size: .95rem;
    overflow-wrap: anywhere;
  }
  #editCustomerModal .modal-header .rounded-circle {
    display: none;
  }
  #editCustomerModal #cpSyncBtn {
    margin-left: 0 !important;
    min-height: 38px;
  }
  #editCustomerModal #modalCustomerLivePill {
    padding: .35rem .55rem !important;
  }
  #editCustomerModal .modal-body {
    padding: .65rem;
  }
  #editCustomerModal .nav[role="tablist"] {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    -webkit-overflow-scrolling: touch;
    gap: .35rem !important;
    padding: .4rem !important;
  }
  #editCustomerModal .nav[role="tablist"] .nav-item {
    flex: 0 0 auto;
  }
  #editCustomerModal .nav[role="tablist"] .nav-link {
    white-space: nowrap;
    padding: .45rem .6rem;
    font-size: .75rem;
  }
  #editCustomerModal .tab-pane .row {
    --bs-gutter-x: .6rem;
    --bs-gutter-y: .6rem;
  }
  #editCustomerModal .card-body {
    padding: .75rem;
  }
  #editCustomerModal #cpAssignedIp,
  #editCustomerModal #cpCallerId,
  #editCustomerModal #cpLiveIp,
  #editCustomerModal #cpOnuIdentityMac,
  #editCustomerModal #cpOnuIdentityId,
  #editCustomerModal #cpOnuIdentityPon,
  #editCustomerModal #cpOpticalObservedAt {
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  #editCustomerModal #cpOpticalTelemetryCards .card-body {
    padding: .7rem;
  }
  #editCustomerModal #cpOpticalRx,
  #editCustomerModal #cpOpticalTx {
    font-size: 1rem !important;
  }
}
</style></head><body><div class="slip">${card.innerHTML}</div><script>window.onload=function(){window.print();setTimeout(function(){window.close()},300)};<\/script>
</body></html>`);
            w.document.close();
        }
        async function loadAddHotspotUserView() {
            purgeStuckBackdrops();
            currentHotspotMode = 'add-user';
            setHotspotTitle('add_hotspot_user');

            appendHotspotView(`
            <section class="hotspot-dynamic-view admin-view hs-create-root">
              <style>
                .hs-create-root{width:100%;max-width:100%;min-width:0;overflow-x:clip;color:#0f172a}
                .hs-create-root *{box-sizing:border-box;min-width:0}
                .hs-create-shell{width:100%;max-width:1440px;margin-inline:auto}
                .hs-create-head{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:1.25rem 1.25rem 1.1rem;background:linear-gradient(120deg,#effaf4,#fff);border:1px solid #e5e7eb;border-radius:18px;margin-bottom:1.25rem}
                .hs-create-head-main{display:flex;align-items:center;gap:.9rem;min-width:0}
                .hs-create-head-icon{height:48px;width:48px;flex:0 0 48px;display:flex;align-items:center;justify-content:center;border-radius:14px;background:#d1fae5;color:#047857;font-size:1.35rem}
                .hs-create-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:1.25rem;align-items:start}
                .hs-create-form-card,.hs-create-preview-card{min-width:0;background:#fff;border:1px solid #e5e7eb;border-radius:18px;box-shadow:0 8px 28px rgba(15,23,42,.055);overflow:hidden}
                .hs-create-card-head{padding:1rem 1.15rem;border-bottom:1px solid #e5e7eb;background:#fff}
                .hs-create-card-body{padding:1.15rem}
                .hs-create-step{display:grid;grid-template-columns:38px minmax(0,1fr);gap:.85rem;align-items:start;margin-bottom:1.4rem}
                .hs-create-step-number{width:38px;height:38px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;flex:0 0 38px;background:#0a3d2e;color:#fff;font-weight:800;font-size:1rem;box-shadow:0 3px 8px rgba(10,61,46,.16)}
                .hs-create-step-content{min-width:0}
                .hs-create-label{display:block;margin:0 0 .4rem;font-size:.9rem;font-weight:800;color:#1e293b}
                .hs-create-help{margin:0 0 .7rem;color:#64748b;font-size:.78rem;line-height:1.55}
                .hs-create-input-shell{position:relative;width:100%;min-width:0}
                .hs-create-input-icon{position:absolute;left:.95rem;top:50%;transform:translateY(-50%);color:#64748b;pointer-events:none;z-index:2}
                .hs-create-input{display:block;width:100%;max-width:100%;min-height:48px;padding:.7rem 2.8rem .7rem 2.75rem;border:1px solid #e5e7eb;border-radius:11px;background:#fff;color:#0f172a;font-size:1rem;outline:none}
                .hs-create-input:focus,.hs-create-select:focus{border-color:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.13)}
                .hs-create-input.hs-phone-valid{border-color:#10b981;padding-right:2.8rem}
                .hs-create-input.hs-phone-invalid{border-color:#ef4444}
                .hs-create-valid-mark{display:none;position:absolute;right:.95rem;top:50%;transform:translateY(-50%);color:#059669;font-size:1.1rem;font-weight:900}
                .hs-create-valid-mark.is-visible{display:block}
                .hs-create-feedback{font-size:.76rem;color:#64748b;margin-top:.45rem;line-height:1.4}
                .hs-create-feedback.is-valid{color:#047857;font-weight:700}
                .hs-create-feedback.is-invalid{color:#b91c1c}
                .hs-create-profile-row{display:grid;grid-template-columns:minmax(0,1fr) 46px;gap:.55rem;align-items:stretch}
                .hs-create-select{display:block;width:100%;max-width:100%;min-height:48px;padding:.65rem 2.1rem .65rem .85rem;border:1px solid #e5e7eb;border-radius:11px;background-color:#fff;color:#0f172a;font-size:.92rem}
                .hs-create-refresh{display:flex;align-items:center;justify-content:center;border:1px solid #bbf7d0;border-radius:11px;background:#f0fdf4;color:#047857;font-size:1.1rem}
                .hs-create-refresh:hover{background:#dcfce7}
                .hs-create-validity-card{display:flex;align-items:flex-start;gap:.85rem;padding:1rem;border:1px solid #d1fae5;border-radius:13px;background:#f0fdf4}
                .hs-create-validity-icon{display:flex;align-items:center;justify-content:center;width:40px;height:40px;flex:0 0 40px;border-radius:12px;background:#d1fae5;color:#047857;font-size:1.2rem}
                .hs-create-actions{display:flex;gap:.7rem;margin-top:.2rem}
                .hs-create-actions .btn{min-height:46px;font-weight:800;border-radius:11px}
                .hs-create-reset{flex:0 0 auto}
                .hs-create-save{flex:1 1 auto}
                .hs-create-preview-card{overflow:hidden}
                .hs-create-preview-title{display:flex;align-items:center;gap:.55rem;margin:0;font-size:1rem;font-weight:850;color:#0f172a}
                .hs-create-preview-subtitle{margin:.3rem 0 0;color:#64748b;font-size:.78rem}
                .hs-create-credential-list{border:1px solid #e5e7eb;border-radius:13px;padding:.2rem .85rem}
                .hs-create-credential-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:.8rem;align-items:start;padding:.8rem 0;border-bottom:1px solid #e5e7eb}
                .hs-create-credential-row:last-child{border-bottom:0}
                .hs-create-credential-label{font-size:.78rem;color:#64748b;line-height:1.45}
                .hs-create-credential-value{font-size:.82rem;font-weight:800;color:#1e293b;text-align:right;overflow-wrap:anywhere;line-height:1.45}
                .hs-create-pending-badge{display:inline-flex;align-items:center;gap:.35rem;padding:.25rem .6rem;border:1px solid #fde68a;border-radius:999px;background:#fffbeb;color:#92400e;font-size:.7rem;font-weight:900;letter-spacing:.04em}
                .hs-create-comment{display:block;max-width:100%;padding:.8rem;border:1px solid #bbf7d0;border-radius:10px;background:#f0fdf4;color:#166534;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.78rem;white-space:normal;overflow-wrap:anywhere}
                .hs-create-info{display:flex;align-items:flex-start;gap:.65rem;margin-top:1rem;padding:.9rem;border:1px solid #bfdbfe;border-radius:12px;background:#eff6ff;color:#1e40af;font-size:.78rem;line-height:1.55}
                .hs-create-info i{margin-top:.1rem;flex:0 0 auto}
                #hotspotCreateResult{overflow-wrap:anywhere}
                @media(min-width:1024px){.hs-create-grid{grid-template-columns:minmax(0,1.62fr) minmax(300px,1fr);gap:1.25rem}.hs-create-preview{position:sticky;top:1rem}.hs-create-card-body{padding:1.35rem}}
                @media(max-width:575.98px){.hs-create-head{padding:1rem}.hs-create-head-icon{width:42px;height:42px;flex-basis:42px}.hs-create-head-main{gap:.7rem}.hs-create-card-body{padding:1rem}.hs-create-step{grid-template-columns:34px minmax(0,1fr);gap:.65rem}.hs-create-step-number{width:34px;height:34px}.hs-create-actions{flex-direction:column-reverse}.hs-create-actions .btn{width:100%}.hs-create-credential-row{grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:.45rem}.hs-create-view-users{width:100%}}
              </style>

              <div class="hs-create-shell">
                <header class="hs-create-head">
                  <div class="hs-create-head-main">
                    <span class="hs-create-head-icon" aria-hidden="true"><i class="bi bi-person-plus-fill"></i></span>
                    <div>
                      <h4 class="fw-bold mb-1">Add Hotspot User</h4>
                      <p class="text-muted mb-0 small">Save a pending package; device MAC binding happens on first captive login.</p>
                    </div>
                  </div>
                  <button type="button" class="btn btn-outline-success hs-create-view-users" onclick="window.loadHotspotSection('all','all_user')">
                    <i class="bi bi-list-ul me-2" aria-hidden="true"></i>View All Users
                  </button>
                </header>

                <div class="hs-create-grid">
                  <div class="hs-create-form-card">
                    <div class="hs-create-card-head">
                      <h5 class="fw-bold mb-1">Customer &amp; Package</h5>
                      <p class="small text-muted mb-0">Create one unused voucher. The device MAC is locked on first successful login.</p>
                    </div>
                    <div class="hs-create-card-body">
                      <form id="addHotspotUserForm" novalidate>
                        <div class="hs-create-step">
                          <span class="hs-create-step-number" aria-hidden="true">1</span>
                          <div class="hs-create-step-content">
                            <label class="hs-create-label" for="hsCustomerName">Customer Name <span class="text-danger">*</span></label>
                            <input id="hsCustomerName" name="customer_name" type="text" class="hs-create-input" maxlength="120" required autocomplete="name" placeholder="Md. Rahim" aria-describedby="hsNameFeedback">
                            <div id="hsNameFeedback" class="hs-create-feedback mb-3" aria-live="polite">Customer name is required.</div>
                            <label class="hs-create-label" for="hsUsername">Mobile / Phone Number <span class="text-danger">*</span></label>
                            <p class="hs-create-help">Required — used for captive portal matching and SMS credentials (11-digit Bangladesh mobile number).</p>
                            <div class="hs-create-input-shell">
                              <i class="bi bi-telephone hs-create-input-icon" aria-hidden="true"></i>
                              <input id="hsUsername" name="phone" type="tel" class="hs-create-input" maxlength="11" pattern="01[3-9][0-9]{8}" required autocomplete="tel" inputmode="numeric" placeholder="01712345678" aria-describedby="hsPhoneFeedback">
                              <span id="hsPhoneValid" class="hs-create-valid-mark" aria-hidden="true">✓</span>
                            </div>
                            <div id="hsPhoneFeedback" class="hs-create-feedback" aria-live="polite">Mobile number is required (11 digits starting with 013–019).</div>
                          </div>
                        </div>

                        <div class="hs-create-step">
                          <span class="hs-create-step-number" aria-hidden="true">2</span>
                          <div class="hs-create-step-content">
                            <label class="hs-create-label" for="hsProfile">Package / Profile <span class="text-danger">*</span></label>
                            <p class="hs-create-help">Choose the configured Hotspot profile, validity, and price.</p>
                            <div class="hs-create-profile-row">
                              <select id="hsProfile" name="profile" class="hs-create-select" required>
                                <option value="">Loading packages…</option>
                              </select>
                              <button type="button" id="hsRefreshProfiles" class="hs-create-refresh" aria-label="Reload packages and profiles" title="Reload packages">
                                <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>
                              </button>
                            </div>
                          </div>
                        </div>

                        <div class="hs-create-step"><span class="hs-create-step-number" aria-hidden="true">+</span><div class="hs-create-step-content"><label class="hs-create-label" for="hsCustomExpiry">Custom Expiry Date &amp; Time <span class="text-muted fw-normal">(Optional override)</span></label><input id="hsCustomExpiry" name="expires_at" type="datetime-local" class="hs-create-input"><p class="hs-create-help">Optional expiry override, interpreted in Asia/Dhaka time. Otherwise the selected package validity applies.</p></div></div>
                        <div class="hs-create-step">
                          <span class="hs-create-step-number" aria-hidden="true">3</span>
                          <div class="hs-create-step-content">
                            <div class="hs-create-label">Account Validity Preview</div>
                            <div class="hs-create-validity-card">
                              <span class="hs-create-validity-icon" aria-hidden="true"><i class="bi bi-clock-history"></i></span>
                              <div>
                                <div class="small text-muted mb-1">Selected profile validity</div>
                                <div id="hsValidityLabel" class="fw-bold text-success">Select a profile</div>
                                <div class="small text-muted mt-1">Package validity starts on the first successful voucher login.</div>
                              </div>
                            </div>
                          </div>
                        </div>

                        <div class="hs-create-step">
                          <span class="hs-create-step-number" aria-hidden="true">4</span>
                          <div class="hs-create-step-content">
                            <label class="hs-create-label" for="hsServer">Hotspot Server <span class="text-muted fw-normal">(Optional)</span></label>
                            <select id="hsServer" name="server" class="hs-create-select">
                              <option value="all">All Hotspot servers (default)</option>
                            </select>
                            <p class="hs-create-help mt-2 mb-0">Choose a specific server only when required; otherwise keep the default.</p>
                          </div>
                        </div>

                        <div class="mb-3"><label class="hs-create-label" for="hsCustomerNote">Optional Note / Address</label><textarea id="hsCustomerNote" name="note" class="form-control" rows="2" maxlength="1000" placeholder="Internal reference only"></textarea></div>
                        <div class="hs-create-actions">
                          <button type="button" id="hsClearForm" class="btn btn-outline-secondary hs-create-reset">
                            <i class="bi bi-arrow-counterclockwise me-2" aria-hidden="true"></i>Reset
                          </button>
                          <button type="submit" id="hsSaveButton" class="btn btn-success hs-create-save" disabled>
                            <i class="bi bi-ticket-perforated me-2" aria-hidden="true"></i>Create Voucher
                          </button>
                        </div>
                        <div id="hotspotCreateResult" class="mt-3" role="status" aria-live="polite"></div>
                      </form>
                    </div>
                  </div>

                  <aside class="hs-create-preview" aria-label="Live Hotspot account preview">
                    <div class="hs-create-preview-card">
                      <div class="hs-create-card-head">
                        <div class="d-flex align-items-center justify-content-between gap-2 flex-wrap">
                          <h5 class="hs-create-preview-title"><i class="bi bi-eye text-success" aria-hidden="true"></i>Preview &amp; Details</h5>
                          <span class="hs-create-pending-badge"><i class="bi bi-hourglass-split" aria-hidden="true"></i>PENDING</span>
                        </div>
                        <p class="hs-create-preview-subtitle">Credentials and package details update as you complete the form.</p>
                      </div>
                      <div class="hs-create-card-body">
                        <div class="hs-create-credential-list">
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Customer Name</span>
                            <strong id="hsPreviewCustomerName" class="hs-create-credential-value">—</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Mobile Number</span>
                            <strong id="hsPreviewPhone" class="hs-create-credential-value">—</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">RouterOS Username</span>
                            <strong id="hsPreviewUsername" class="hs-create-credential-value">Assigned at first login (Device MAC)</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">RouterOS Password</span>
                            <strong id="hsPreviewPassword" class="hs-create-credential-value">Customer phone number</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Profile</span>
                            <strong id="hsPreviewProfile" class="hs-create-credential-value">—</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Package Price</span>
                            <strong id="hsPreviewPrice" class="hs-create-credential-value">—</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Validity</span>
                            <strong id="hsPreviewValidity" class="hs-create-credential-value">—</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Hotspot Server</span>
                            <strong id="hsPreviewServer" class="hs-create-credential-value">All Hotspot servers (default)</strong>
                          </div>
                          <div class="hs-create-credential-row">
                            <span class="hs-create-credential-label">Expiry Date</span>
                            <strong id="hsPreviewExpiry" class="hs-create-credential-value">Starts at first login (Continuous clock)</strong>
                          </div>
                        </div>

                        <div class="mt-3">
                          <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
                            <span class="small fw-bold text-success">MikroTik Comment</span>
                            <span class="small text-muted">Auto</span>
                          </div>
                          <code id="hsPreviewComment" class="hs-create-comment">FAZ | PENDING | —</code>
                        </div>

                        <div class="hs-create-info">
                          <i class="bi bi-shield-check fs-5" aria-hidden="true"></i>
                          <span>One unique voucher is created immediately. Its first successful login binds the voucher to that device MAC.</span>
                        </div>
                      </div>
                    </div>
                  </aside>
                </div>
              </div>
            </section>`);

            const form = document.getElementById('addHotspotUserForm');
            const customerNameInput = document.getElementById('hsCustomerName');
            const nameFeedback = document.getElementById('hsNameFeedback');
            const phone = document.getElementById('hsUsername');
            const phoneValidMark = document.getElementById('hsPhoneValid');
            const phoneFeedback = document.getElementById('hsPhoneFeedback');
            const profile = document.getElementById('hsProfile');
            const server = document.getElementById('hsServer');
            const expiryInput = document.getElementById('hsCustomExpiry');
            const button = document.getElementById('hsSaveButton');
            const result = document.getElementById('hotspotCreateResult');
            const validityLabel = document.getElementById('hsValidityLabel');
            if (!form || !phone || !profile || !server || !button) return;

            let profileRecords = [];
            let profileReady = false;

            const asciiDigits = value => String(value || '')
                .replace(/[০-৯]/g, ch => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
                .replace(/[^0-9]/g, '')
                .slice(0, 11);

            const validityText = p => {
                if (!p) return 'Select a profile';
                if (p.validityLabel) return String(p.validityLabel);
                const value = Number(p.validityValue);
                const unit = String(p.validityUnit || '').trim().toLowerCase();
                if (Number.isFinite(value) && value > 0) {
                    if (unit === 'gb' || unit === 'gib') return value + ' GB';
                    const labels = { second:'Second', seconds:'Seconds', minute:'Minute', minutes:'Minutes', hour:'Hour', hours:'Hours', day:'Day', days:'Days', week:'Week', weeks:'Weeks', month:'Month', months:'Months', year:'Year', years:'Years' };
                    return value + ' ' + (labels[unit] || unit);
                }
                if (p.sessionTimeout && String(p.sessionTimeout).toLowerCase() !== 'none') return String(p.sessionTimeout);
                if (p.validity) return String(p.validity);
                if (Number(p.limitBytesTotal) > 0) return (Number(p.limitBytesTotal) / 1073741824).toFixed(0) + ' GB data limit';
                return 'Validity not configured';
            };

            const priceText = p => {
                if (!p || p.price === undefined || p.price === null || p.price === '') return 'Price not set';
                const amount = Number(p.price);
                return Number.isFinite(amount) ? '৳' + amount.toLocaleString('en-BD', { maximumFractionDigits: 2 }) : 'Price not set';
            };

            const selectedProfile = () => profileRecords.find(p => String(p.profile_id || p.name) === String(profile.value));
            const putText = (id, value) => {
                const element = document.getElementById(id);
                if (element) element.textContent = value;
            };

            const updateNameFeedback = (showEmptyError = false) => {
                const value = String(customerNameInput?.value || '').trim();
                const valid = Boolean(value);
                if (customerNameInput) {
                    customerNameInput.classList.toggle('hs-phone-valid', valid);
                    customerNameInput.classList.toggle('hs-phone-invalid', !valid && showEmptyError);
                }
                if (nameFeedback) {
                    nameFeedback.textContent = valid
                        ? '✓ Customer name entered.'
                        : 'Customer name is required.';
                    nameFeedback.classList.toggle('is-valid', valid);
                    nameFeedback.classList.toggle('is-invalid', !valid && showEmptyError);
                }
                return valid;
            };

            const updatePhoneFeedback = (showEmptyError = false) => {
                const normalized = asciiDigits(phone.value);
                if (phone.value !== normalized) phone.value = normalized;
                const hasPhone = Boolean(normalized);
                const valid = /^01[3-9][0-9]{8}$/.test(normalized);
                phone.classList.toggle('hs-phone-valid', valid);
                phone.classList.toggle('hs-phone-invalid', (hasPhone && !valid) || (!hasPhone && showEmptyError));
                if (phoneValidMark) phoneValidMark.classList.toggle('is-visible', valid);
                if (phoneFeedback) {
                    phoneFeedback.textContent = !hasPhone
                        ? 'Mobile number is required (11 digits starting with 013–019).'
                        : valid
                            ? '✓ Valid Bangladesh mobile number. SMS credentials will be sent.'
                            : 'Enter a valid 11-digit Bangladesh mobile number beginning with 013–019.';
                    phoneFeedback.classList.toggle('is-valid', valid);
                    phoneFeedback.classList.toggle('is-invalid', (hasPhone && !valid) || (!hasPhone && showEmptyError));
                }
                return valid;
            };

            const updatePreview = () => {
                const p = selectedProfile();
                const validity = validityText(p);
                const selectedServer = server.value || 'all';
                if (validityLabel) validityLabel.textContent = p ? validity : 'Select a profile';
                putText('hsPreviewCustomerName', String(customerNameInput?.value || '').trim() || '—');
                putText('hsPreviewPhone', asciiDigits(phone.value) || '—');
                putText('hsPreviewUsername', 'Generated after voucher creation');
                putText('hsPreviewPassword', 'Generated securely');
                putText('hsPreviewProfile', p ? String(p.name || '—') : '—');
                putText('hsPreviewPrice', p ? priceText(p) : '—');
                putText('hsPreviewValidity', p ? validity : '—');
                putText('hsPreviewServer', selectedServer === 'all' ? 'All Hotspot servers (default)' : selectedServer);
                putText('hsPreviewExpiry', expiryInput.value ? expiryInput.value.replace('T', ' ') + ' (Asia/Dhaka)' : 'Package validity');
                putText('hsPreviewComment', 'Voucher activates on first successful login');
            };

            const updateButton = () => {
                const validName = updateNameFeedback(false);
                const validPhone = updatePhoneFeedback(false);
                button.disabled = !(validName && validPhone && profile.value && profileReady);
            };

            const toast = message => {
                let host = document.getElementById('hotspotProvisionToastHost');
                if (!host) {
                    host = document.createElement('div');
                    host.id = 'hotspotProvisionToastHost';
                    host.className = 'position-fixed top-0 end-0 p-3';
                    host.style.zIndex = '20000';
                    document.body.appendChild(host);
                }
                const item = document.createElement('div');
                item.className = 'alert alert-success shadow border-0 mb-0';
                item.setAttribute('role', 'status');
                item.textContent = message;
                host.appendChild(item);
                window.setTimeout(() => {
                    item.remove();
                    if (!host.children.length) host.remove();
                }, 4500);
            };

            customerNameInput?.addEventListener('input', () => { updatePreview(); updateButton(); });
            customerNameInput?.addEventListener('blur', () => { updateNameFeedback(true); });
            phone.addEventListener('input', () => { updatePreview(); updateButton(); });
            phone.addEventListener('blur', () => { updatePhoneFeedback(true); });
            expiryInput?.addEventListener('input', () => { updatePreview(); updateButton(); });
            profile.addEventListener('change', () => { updatePreview(); updateButton(); });
            server.addEventListener('change', updatePreview);

            const loadOptions = async () => {
                const previousProfile = profile.value;
                profileReady = false;
                button.disabled = true;
                profile.innerHTML = '<option value="">Loading packages…</option>';
                try {
                    const data = await jsonFetch('/api/hotspot/profiles');
                    profileRecords = (Array.isArray(data.profiles) ? data.profiles : [])
                        .filter(p => p && p.name && String(p.name).toLowerCase() !== 'default');
                    if (profileRecords.length) {
                        profile.innerHTML = '<option value="">Select a package / profile…</option>' +
                            profileRecords.map(p => '<option value="' + escapeHtml(p.profile_id || p.name) + '">' +
                                escapeHtml(p.name) + ' — ' + escapeHtml(validityText(p)) + ' — ' + escapeHtml(priceText(p)) +
                                '</option>').join('');
                        profileReady = true;
                        if (profileRecords.some(p => String(p.profile_id || p.name) === previousProfile)) profile.value = previousProfile;
                    } else {
                        profile.innerHTML = '<option value="">No saved packages found</option>';
                    }
                } catch (error) {
                    profileRecords = [];
                    profile.innerHTML = '<option value="">Package list unavailable — try reload</option>';
                    console.error('[Add Hotspot Voucher] Profile lookup failed:', error);
                    if (result) result.innerHTML = '<div class="alert alert-danger mb-0">Could not load packages: ' + escapeHtml(error?.message || 'profile lookup failed') + '</div>';
                }

                server.innerHTML = '<option value="all">All Hotspot servers (default)</option>';
                try {
                    const data = await jsonFetch('/api/hotspot/servers');
                    const servers = Array.isArray(data.servers) ? data.servers.filter(s => s && s.name) : [];
                    if (servers.length) {
                        server.innerHTML += servers.map(item => '<option value="' + escapeHtml(item.name) + '">' +
                            escapeHtml(item.name) + '</option>').join('');
                        const previousServer = server.dataset.selected || 'all';
                        if ([...server.options].some(option => option.value === previousServer)) server.value = previousServer;
                    }
                } catch (error) {
                    console.error('[Add Hotspot Voucher] Server lookup failed; using all servers:', error);
                }
                server.dataset.selected = server.value || 'all';
                updatePreview();
                updateButton();
            };

            const refreshButton = document.getElementById('hsRefreshProfiles');
            if (refreshButton) {
                refreshButton.addEventListener('click', async () => {
                    const oldHtml = refreshButton.innerHTML;
                    refreshButton.disabled = true;
                    refreshButton.innerHTML = '<span class="spinner-border spinner-border-sm" role="status" aria-label="Loading"></span>';
                    try {
                        await loadOptions();
                    } finally {
                        refreshButton.disabled = false;
                        refreshButton.innerHTML = oldHtml;
                    }
                });
            }

            const resetButton = document.getElementById('hsClearForm');
            if (resetButton) {
                resetButton.addEventListener('click', () => {
                    form.reset();
                    profile.value = '';
                    expiryInput.value = '';
                    server.value = 'all';
                    server.dataset.selected = 'all';
                    if (result) result.innerHTML = '';
                    updatePreview();
                    updateButton();
                    (customerNameInput || phone).focus();
                });
            }

            form.addEventListener('submit', async event => {
                event.preventDefault();
                if (!updateNameFeedback(true)) {
                    customerNameInput?.focus();
                    updateButton();
                    return;
                }
                if (!updatePhoneFeedback(true)) {
                    phone.focus();
                    updateButton();
                    return;
                }
                if (!form.reportValidity()) return;
                const chosen = selectedProfile();
                if (!chosen) {
                    if (result) result.innerHTML = '<div class="alert alert-danger mb-0">Choose a valid package / profile.</div>';
                    return;
                }

                button.disabled = true;
                button.innerHTML = '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Creating voucher…';
                if (result) result.innerHTML = '';
                try {
                    const response = await jsonFetch('/api/hotspot/users', {
                        method: 'POST',
                        timeout: 120000,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            phone: phone.value.trim(),
                            customer_name: document.getElementById('hsCustomerName')?.value.trim() || '',
                            note: document.getElementById('hsCustomerNote')?.value.trim() || '',
                            profile_id: chosen.profile_id || chosen.name,
                            server: server.value || 'all',
                            custom_expiry: expiryInput.value || ''
                        })
                    });
                    if (!response || response.success !== true || !response.voucher) {
                        throw new Error(response?.message || 'The voucher was not created.');
                    }

                    const voucher = response.voucher;
                    const credentialHtml =
                        '<div class="alert alert-success mb-0">' +
                        '<div class="fw-bold mb-2"><i class="bi bi-check-circle me-2" aria-hidden="true"></i>Voucher created successfully</div>' +
                        '<div class="row g-2">' +
                        '<div class="col-6"><div class="small text-muted">Username / PIN</div><div class="font-monospace fw-bold">' + escapeHtml(voucher.username || voucher.pin || '') + '</div></div>' +
                        '<div class="col-6"><div class="small text-muted">Password</div><div class="font-monospace fw-bold">' + escapeHtml(voucher.password || '') + '</div></div>' +
                        '<div class="col-12"><div class="small text-muted">Package</div><div class="fw-semibold">' + escapeHtml(voucher.profile || chosen.name) + '</div></div>' +
                        '<div class="col-12"><div class="small text-muted">Validity</div><div>' + escapeHtml(voucher.validity || voucher.time_limit || validityText(chosen)) + '</div></div>' +
                        '<div class="col-12"><div class="small text-muted">Status</div><div>' + escapeHtml(voucher.status || 'unused') + '</div></div>' +
                        '</div><div class="small mt-2">' + escapeHtml(response.message || 'Keep these credentials safe.') + '</div>' +
                        (response.sms?.requested ? '<div class="small mt-1">SMS dispatch: ' + (response.sms.accepted ? 'requested' : 'not accepted') + '</div>' : '<div class="small mt-1">SMS skipped (no phone number supplied).</div>') +
                        '</div>';
                    if (result) result.innerHTML = credentialHtml;
                    toast('Voucher created: ' + (voucher.username || voucher.pin || 'credentials ready'));
                    if (typeof window.refreshHotspotVoucherStats === 'function') {
                        try {
                            await window.refreshHotspotVoucherStats();
                        } catch (statsError) {
                            console.error('[Add Hotspot Voucher] Voucher saved, but statistics refresh failed:', statsError);
                        }
                    }
                } catch (error) {
                    console.error('[Add Hotspot Voucher] Creation failed:', error);
                    if (result) result.innerHTML = '<div class="alert alert-danger mb-0">' + escapeHtml(error?.message || 'Unable to create voucher.') + '</div>';
                } finally {
                    button.innerHTML = '<i class="bi bi-ticket-perforated me-2" aria-hidden="true"></i>Create Voucher';
                    updateButton();
                }
            });

            await loadOptions();
        }
        async function loadHotspotDashboard(){
            // Compatibility alias for any existing internal callers. Always use the
            // canonical dashboard so the retired circular layout cannot be restored.
            if (typeof window.switchView === 'function') window.switchView('hotspot-dashboard');
            if (typeof window.startNocPolling === 'function') window.startNocPolling();
            return false;
        }
        window.loadHotspotDashboard = loadHotspotDashboard;
        window.refreshHotspotVoucherStats = async function refreshHotspotVoucherStats(){
            const ids=['hsVoucherTotal','hsVoucherUnused','hsVoucherUsed','hsVoucherActive','hsVoucherExpired','hsVoucherCleanupPending'];
            try{
                const response=await fetch('/api/hotspot/voucher-stats',{headers:{'Accept':'application/json'}});
                if(!response.ok) throw new Error('Unable to load voucher statistics ('+response.status+').');
                const data=await response.json();
                if(data.success===false) throw new Error(data.message||'Unable to load voucher statistics.');
                safeSetText('hsVoucherTotal',Number(data.totalVouchers||0).toLocaleString());
                safeSetText('hsVoucherUnused',Number(data.unusedVouchers||0).toLocaleString());
                safeSetText('hsVoucherUsed',Number(data.usedVouchers||0).toLocaleString());
                safeSetText('hsVoucherActive',Number(data.activeVouchers||0).toLocaleString());
                safeSetText('hsVoucherExpired',Number(data.expiredVouchers||0).toLocaleString());
                safeSetText('hsVoucherCleanupPending',Number(data.cleanupPending||0).toLocaleString());
            }catch(error){
                ids.forEach(function(id){safeSetText(id,'—');});
                console.error('[HOTSPOT VOUCHER STATS]',error);
                const total=document.getElementById('hsVoucherTotal');
                if(total) total.title=error.message||'Voucher statistics unavailable';
            }
        };
        async function refreshHotspotDashboardMetrics(){
            const body=document.getElementById('hotspotDashboardSessions'); if(!body)return;
            try{
                const [metricsResponse,activeResponse]=await Promise.all([
                    fetch('/api/hotspot/dashboard-metrics'),
                    fetch('/api/hotspot/active')
                ]);
                if(!metricsResponse.ok) throw new Error('Unable to load Hotspot dashboard metrics.');
                if(!activeResponse.ok) throw new Error('Unable to load active Hotspot users.');
                const d=await metricsResponse.json();
                const activeData=await activeResponse.json();
                safeSetText('hsTotalUsers',Number(d.totalUsers||0));
                safeSetText('hsActiveUsers',Number(d.activeUsers||0));
                safeSetText('hsOfflineUsers',Number(d.offlineUsers||0));
                safeSetText('hsTodayRevenue',Number(d.activeRevenue??d.todayRevenue??0).toFixed(2));
                safeSetText('hsVouchersSoldToday',Number(d.vouchersSoldToday||0).toLocaleString());
                safeSetText('hsExpiredToday',Number(d.expiredToday||0).toLocaleString());
                safeSetText('hsExpiringWithinHour',Number(d.expiringWithinHour||0).toLocaleString());
                safeSetText('hsCleanupPending',Number(d.cleanupPending||0).toLocaleString());
                safeSetText('hsEvictedToday',Number(d.evictedToday||0).toLocaleString()+' evicted today');
                safeSetText('hsRoundTotalUsers',Number(d.totalUsers||0).toLocaleString());
                safeSetText('hsRoundActiveUsers',Number(d.activeUsers||0).toLocaleString());
                safeSetText('hsRoundOfflineUsers',Number(d.offlineUsers||0).toLocaleString());
                safeSetText('hsRoundTodayRevenue','৳'+Number(d.todayRevenue||0).toFixed(2));
                const rows=Array.isArray(activeData.users)?activeData.users:[];
                body.innerHTML=rows.length?rows.map(function(s){
                    return '<tr><td><strong>'+escapeHtml(s.username||'-')+'</strong></td><td class="font-monospace">'+escapeHtml(s.address||'-')+'</td><td class="font-monospace">'+escapeHtml(s.mac_address||'-')+'</td><td>'+escapeHtml(s.uptime||'-')+'</td></tr>';
                }).join(''):'<tr><td colspan="4" class="text-center py-5 text-muted">No active Hotspot users.</td></tr>';
                const status=document.getElementById('hotspotDashboardStatus');
                if(status){status.className='badge bg-success ms-auto';status.textContent='Live · '+Number(d.activeUsers||0)+' active';}
            }catch(error){
                safeSetText('hsTotalUsers','—'); safeSetText('hsActiveUsers','—'); safeSetText('hsOfflineUsers','—'); safeSetText('hsTodayRevenue','—');
                safeSetText('hsRoundTotalUsers','—'); safeSetText('hsRoundActiveUsers','—'); safeSetText('hsRoundOfflineUsers','—'); safeSetText('hsRoundTodayRevenue','—');
                body.innerHTML='<tr><td colspan="4" class="text-center py-5 text-danger">'+escapeHtml(error.message||'Unable to load Hotspot dashboard.')+'</td></tr>';
                const status=document.getElementById('hotspotDashboardStatus');
                if(status){status.className='badge bg-danger ms-auto';status.textContent='Offline';}
            }
        }
        window.loadAddHotspotUserView=loadAddHotspotUserView;
        window.refreshHotspotDashboardMetrics=refreshHotspotDashboardMetrics;

        function hotspotStatusBadge(user) {
            if(user.online) return '<span class="badge bg-success">Online</span>';
            if(user.active) return '<span class="badge bg-primary">Active</span>';
            if(user.status==='expired') return '<span class="badge bg-danger">Expired</span>';
            return '<span class="badge bg-secondary">Unused</span>';
        }

        function formatBytes(value) {
            const n=Number(value||0); if(!n) return '0 B';
            const units=['B','KB','MB','GB','TB']; const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),units.length-1);
            return (n/Math.pow(1024,i)).toFixed(i?1:0)+' '+units[i];
        }

        function renderHotspotTable(data,mode,titleKey){
 const users=Array.isArray(data.users)?data.users:[];
 if(mode==='active'){
  const rows=users.map((u,i)=>'<tr><td>'+(i+1)+'</td><td><strong>'+escapeHtml(u.user||u.username||'-')+'</strong></td><td>'+escapeHtml(u.address||u.ip||'-')+'</td><td>'+escapeHtml(u.macAddress||u.mac_address||'-')+'</td><td>'+escapeHtml(u.uptime||'-')+'</td><td>'+formatBytes(u.bytesIn)+' / '+formatBytes(u.bytesOut)+'</td><td><button class="btn btn-sm btn-outline-danger" onclick="kickHotspotSession(\''+escapeHtml(u.id||u.sessionId||'')+'\',\''+escapeHtml(u.user||u.username||'')+'\')">Disconnect</button></td></tr>').join('');
  appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-custom-header">'+escapeHtml(hotspotTitle(titleKey))+' <span class="badge bg-success">'+users.length+'</span><button class="btn btn-outline-success btn-sm ms-auto" onclick="refreshHotspotCurrent()">Refresh</button></div><div class="table-responsive"><table class="table"><thead><tr><th>#</th><th>Username</th><th>IP</th><th>MAC</th><th>Uptime</th><th>Traffic</th><th>Action</th></tr></thead><tbody>'+(rows||'<tr><td colspan="7">No active Hotspot sessions.</td></tr>')+'</tbody></table></div></div></section>');
  return;
 }
 appendHotspotView('<section class="hotspot-dynamic-view admin-view" id="freshHotspotLoading"><div class="card card-custom"><div class="card-body text-center py-4"><div class="spinner-border text-success" role="status"></div><span class="ms-2">Opening Subscriber 360…</span></div></div></section>');
}
async function kickHotspotSession(id, username) {
            if(!id && !username) return;
            if(!confirm('Disconnect '+(username||'this active Hotspot session')+'?')) return;
            try {
                await window.jsonFetchStrict('/api/hotspot/users/kick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,username:username})});
                await refreshHotspotCurrent();
            } catch(error){ alert(error.message||'Unable to disconnect Hotspot session.'); }
        }

        function setHotspotKpiFilter(key,event){if(event)event.stopPropagation();window.__hotspotKpiFilter=['all','online','offline','expiring','expired'].includes(key)?key:'all';document.querySelectorAll('.hotspot-kpi-pill').forEach(p=>p.classList.toggle('is-selected',p.dataset.kpi===window.__hotspotKpiFilter));applyHotspotLocalFilters();}
        function applyHotspotLocalFilters(){const key=window.__hotspotKpiFilter||'all',q=(document.getElementById('hotspotSearch')?.value||'').trim().toLowerCase(),p=(document.getElementById('hotspotProfileFilter')?.value||'').toLowerCase(),s=(document.getElementById('hotspotServerFilter')?.value||'').toLowerCase(),mobile=window.matchMedia('(max-width: 767.98px)').matches;let shown=0;document.querySelectorAll('.hotspot-all-users-view .hotspot-kpi-pill').forEach(pill=>pill.classList.toggle('is-selected',pill.dataset.kpi===key));document.querySelectorAll('#hotspotUserBody tr[data-hotspot-row],#hotspotMobileCards [data-hotspot-card]').forEach(row=>{const st=row.dataset.status,exp=Number(row.dataset.expiryTime),txt=(row.dataset.search||'')+' '+(row.innerText||'').toLowerCase(),k=key==='all'||(key==='online'&&st==='online')||(key==='offline'&&st==='offline')||(key==='expired'&&st==='expired')||(key==='expiring'&&Number.isFinite(exp)&&exp>Date.now()&&exp<=Date.now()+259200000),ok=k&&(!q||txt.includes(q))&&(!p||txt.includes(p))&&(!s||txt.includes(s));row.style.display=ok?'':'none';if(ok&&((mobile&&row.matches('[data-hotspot-card]'))||(!mobile&&row.matches('tr[data-hotspot-row]'))))shown++;});let serial=0;document.querySelectorAll('#hotspotUserBody tr[data-hotspot-row]').forEach(row=>{if(row.style.display!=='none'){serial++;const cell=row.querySelector('[data-hotspot-serial]');if(cell)cell.textContent=serial;}});serial=0;document.querySelectorAll('#hotspotMobileCards [data-hotspot-card]').forEach(card=>{if(card.style.display!=='none'){serial++;const cell=card.querySelector('[data-hotspot-serial]');if(cell)cell.textContent=serial;}});const c=document.getElementById('hotspotVisibleCount');if(c)c.textContent='Showing '+shown+' of '+(window.__hotspotRenderedRows||[]).length+' users';}
        window.setHotspotKpiFilter=setHotspotKpiFilter;window.filterHotspotRows=window.filterHotspotAdvanced=applyHotspotLocalFilters;
        window.viewHotspotUser = function (username, event) {
            try {
                if (event) event.stopPropagation();
                if (!document.body || !window.bootstrap || !window.bootstrap.Modal) return;
                const rows = Array.isArray(window.__hotspotRenderedRows) ? window.__hotspotRenderedRows : [];
                const u = rows.find(x => x && x.username === username);
                if (!u) return;
                let modalEl = document.getElementById('hotspotUserDetailsModal');
                if (!modalEl) {
                    modalEl = document.createElement('div');
                    modalEl.id = 'hotspotUserDetailsModal';
                    modalEl.className = 'modal fade hotspot-executive-modal';
                    modalEl.tabIndex = -1;
                    document.body.appendChild(modalEl);
                }
                const e = typeof escapeHtml === 'function' ? escapeHtml : (v => String(v == null ? '' : v));
                const session = u.session || {};
                const online = u.status === 'online';
                const tile = (label, value) => '<div class="hotspot-detail-tile"><div class="hotspot-detail-label">' + label + '</div><div class="hotspot-detail-value">' + e(value || '—') + '</div></div>';
                modalEl.innerHTML = '<div class="modal-dialog modal-dialog-centered modal-dialog-scrollable modal-xl"><div class="modal-content hotspot-executive-content"><div class="modal-header hotspot-executive-header"><div><div class="small text-uppercase opacity-75">Hotspot customer profile</div><h5 class="modal-title fw-bold">' + e(u.customer_name || u.name || u.username) + '</h5><div class="small opacity-75">' + e(u.phone || u.username) + ' · ' + e(u.username) + '</div></div><div class="d-flex align-items-center gap-2"><span class="badge ' + (online ? 'bg-success' : 'bg-secondary') + '">' + (online ? 'Online' : 'Offline') + '</span><span class="badge bg-light text-dark">' + e(u.profile || 'No profile') + '</span><button type="button" class="btn-close btn-close-white ms-2" data-bs-dismiss="modal" aria-label="Close"></button></div></div><div class="modal-body p-3 p-md-4"><div class="hotspot-detail-grid">' +
                    tile('Customer name', u.customer_name || u.name || u.username) +
                    tile('Phone number', u.phone || u.username) +
                    tile('Device MAC', session.macAddress || u.macAddress || u.username) +
                    tile('IP address', session.address || u.address) +
                    tile('Active session time', session.uptime || u.uptime) +
                    tile('Total bandwidth', typeof formatBytes === 'function' ? formatBytes(Number(session.bytesIn || u.bytesIn || 0) + Number(session.bytesOut || u.bytesOut || 0)) : '—') +
                    tile('Current profile', u.profile) + tile('Server name', session.server || u.server) +
                    tile('Exact expiry', u.expires_at || u.expiryLabel || u.comment) +
                    tile('Payment reference', u.transaction_id ? 'Transaction #' + u.transaction_id : 'No associated transaction') +
                    tile('Package price', '৳ ' + Number(u.price || 0).toFixed(2)) + tile('Comment / note', u.comment || u.note) +
                    '</div></div><div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Close</button><button type="button" class="btn btn-success" data-hotspot-renew-user="' + e(String(username)) + '"><i class="bi bi-arrow-repeat me-1"></i>Renew package</button></div></div></div>';
                const renewButton = modalEl.querySelector('[data-hotspot-renew-user]');
                if (renewButton) renewButton.addEventListener('click', function (clickEvent) {
                    clickEvent.preventDefault();
                    clickEvent.stopPropagation();
                    try {
                        window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
                        window.renewHotspotUser(String(username), clickEvent);
                    } catch (error) { console.error('[Hotspot Details Modal] Renew action failed:', error); }
                });
                window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
            } catch (error) {
                console.error('[Hotspot Details Modal] Initialization failed:', error);
            }
        };

        window.renewHotspotUser = async function (username, event) {
            let modalEl = null;
            try {
                if (event) event.stopPropagation();
                if (!document.body || !window.bootstrap || !window.bootstrap.Modal) {
                    console.error('[Hotspot Renew Modal] Bootstrap or document body is unavailable.');
                    return;
                }
                const rows = Array.isArray(window.__hotspotRenderedRows) ? window.__hotspotRenderedRows : [];
                const user = rows.find(x => x && x.username === username);
                if (!user) return;

                modalEl = document.getElementById('renewHotspotModal');
                if (!modalEl) {
                    modalEl = document.createElement('div');
                    modalEl.id = 'renewHotspotModal';
                    modalEl.className = 'modal fade hotspot-executive-modal';
                    modalEl.tabIndex = -1;
                    document.body.appendChild(modalEl);
                }
                modalEl.innerHTML = '<div class="modal-dialog modal-dialog-centered"><div class="modal-content hotspot-executive-content"><div class="modal-header hotspot-renew-header"><div><h5 class="modal-title fw-bold">Renew Hotspot Package</h5><div class="small">' +
                    escapeHtml(user.customer_name || user.name || user.username) + ' · ' + escapeHtml(user.phone || user.username) + ' · ' + escapeHtml(user.macAddress || user.username) +
                    '</div></div><button type="button" class="btn-close btn-close-white" data-bs-dismiss="modal" aria-label="Close"></button></div><form id="renewHotspotForm"><div class="modal-body"><label class="form-label fw-bold" for="renewHotspotProfile">Active package</label><select id="renewHotspotProfile" class="form-select" required><option value="">Loading packages…</option></select><div class="hotspot-renew-summary mt-3"><div><span>Package price</span><strong id="renewHotspotPrice">৳ 0.00</strong></div><div><span>Validity</span><strong id="renewHotspotValidity">—</strong></div><div><span>Target expiry</span><strong id="renewHotspotExpiry">Choose package</strong></div></div><label class="form-check mt-3"><input id="renewHotspotNotify" class="form-check-input" type="checkbox" checked><span class="form-check-label">Send SMS / WhatsApp notification</span></label><div id="renewHotspotResult" class="small mt-3" role="status" aria-live="polite"></div></div><div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Cancel</button><button id="renewHotspotConfirm" class="btn btn-success" type="submit">Confirm renewal</button></div></form></div></div>';

                const form = modalEl.querySelector('#renewHotspotForm');
                const select = modalEl.querySelector('#renewHotspotProfile');
                const priceEl = modalEl.querySelector('#renewHotspotPrice');
                const validityEl = modalEl.querySelector('#renewHotspotValidity');
                const expiryEl = modalEl.querySelector('#renewHotspotExpiry');
                const notifyEl = modalEl.querySelector('#renewHotspotNotify');
                const resultEl = modalEl.querySelector('#renewHotspotResult');
                const confirmButton = modalEl.querySelector('#renewHotspotConfirm');
                if (!form || !select || !priceEl || !validityEl || !expiryEl || !notifyEl || !resultEl || !confirmButton) {
                    throw new Error('Renewal modal markup is incomplete; refusing to bind handlers.');
                }

                const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
                let packages = [];
                const duration = value => {
                    const match = String(value || '').match(/^(\d+(?:\.\d+)?)\s*(mo|month|months|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
                    if (!match) return 0;
                    const unit = match[2].toLowerCase();
                    return Number(match[1]) * (unit.startsWith('mo') || unit.startsWith('month') ? 2592000000 : unit.startsWith('m') ? 60000 : unit.startsWith('h') ? 3600000 : unit.startsWith('w') ? 604800000 : 86400000);
                };
                const stamp = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(date);
                const chosen = () => packages.find(p => String(p.profile_id || p.name) === select.value || p.name === select.value);
                const preview = () => {
                    try {
                        const pkg = chosen();
                        const validity = pkg && (pkg.validityLabel || [pkg.validityValue, pkg.validityUnit].filter(Boolean).join(' '));
                        const oldExpiry = user.expires_at ? new Date(user.expires_at) : null;
                        const base = oldExpiry && Number.isFinite(oldExpiry.getTime()) && oldExpiry.getTime() > Date.now() ? oldExpiry : new Date();
                        const milliseconds = duration(validity);
                        priceEl.textContent = '৳ ' + Number(pkg && pkg.price || 0).toFixed(2);
                        validityEl.textContent = validity || '—';
                        expiryEl.textContent = milliseconds ? stamp(new Date(base.getTime() + milliseconds)) : (pkg ? 'No Expiry Limit (Data Quota)' : 'Choose package');
                    } catch (error) {
                        console.error('[Hotspot Renew Modal] Preview calculation failed:', error);
                    }
                };
                select.addEventListener('change', preview);
                form.addEventListener('submit', async function (submitEvent) {
                    submitEvent.preventDefault();
                    try {
                        const pkg = chosen();
                        if (!pkg) { resultEl.textContent = 'Choose a package.'; return; }
                        confirmButton.disabled = true;
                        resultEl.className = 'small mt-3';
                        resultEl.textContent = 'Renewing package…';
                        const response = await jsonFetch('/api/hotspot/manual-renew', {
                            method: 'POST',
                            timeout: 120000,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ id: user.voucherId || user.id || "", username: user.username, mac: user.macAddress || user.mac_address || user.username, profile_id: pkg.profile_id || pkg.name, send_notification: notifyEl.checked, notify: notifyEl.checked, customer_name: user.customer_name || user.name })
                        });
                        if (!response || response.success !== true) {
                            throw new Error(response && (response.message || response.error) || 'Renewal failed.');
                        }
                        resultEl.className = 'small mt-3 text-success';
                        resultEl.textContent = response.message || 'Renewal successful.';
                        const newExpiry = response.new_expiry || response.expiry || response.voucher?.expires_at || null;
                        if (newExpiry) {
                            user.expires_at = newExpiry;
                            user.expiryLabel = newExpiry;
                            const matched = (window.__hotspotRenderedRows || []).find(x => String(x.voucherId || x.id || "") === String(user.voucherId || user.id || "") || String(x.username || "").toLowerCase() === String(user.username || "").toLowerCase());
                            if (matched) { matched.expires_at = newExpiry; matched.expiryLabel = newExpiry; matched.profile = response.voucher?.profile || pkg.name || matched.profile; }
                            const detailExpiry = document.querySelector('#detailExpiry');
                            if (detailExpiry) detailExpiry.textContent = newExpiry;
                        }
                        if (typeof refreshHotspotCurrent === 'function') await refreshHotspotCurrent();
                        window.setTimeout(function () {
                            try { window.bootstrap.Modal.getOrCreateInstance(modalEl).hide(); }
                            catch (error) { console.error('[Hotspot Renew Modal] Close failed:', error); }
                        }, 700);
                    } catch (error) {
                        console.error('[Hotspot Renew Modal] Submission failed:', error);
                        resultEl.className = 'small mt-3 text-danger';
                        resultEl.textContent = error && error.message ? error.message : 'Renewal failed.';
                    } finally {
                        confirmButton.disabled = false;
                    }
                });
                modal.show();

                try {
                    const data = await jsonFetch('/api/hotspot/profiles');
                    packages = (Array.isArray(data && data.profiles) ? data.profiles : []).filter(pkg =>
                        pkg && pkg.name && String(pkg.name).toLowerCase() !== 'default' &&
                        (pkg.validityLabel || pkg.validityValue || pkg.limitBytesTotal)
                    );
                    select.innerHTML = '<option value="">Choose a package…</option>' + packages.map(pkg =>
                        '<option value="' + escapeHtml(pkg.profile_id || pkg.name) + '">' + escapeHtml(pkg.name) + ' · ৳ ' +
                        Number(pkg.price || 0).toFixed(2) + ' · ' + escapeHtml(pkg.validityLabel || 'Configured package') + '</option>'
                    ).join('');
                    const current = packages.find(pkg => pkg.name === user.profile);
                    if (current) select.value = String(current.profile_id || current.name);
                    preview();
                } catch (error) {
                    console.error('[Hotspot Renew Modal] Package loading failed:', error);
                    select.innerHTML = '<option value="">Unable to load packages</option>';
                    resultEl.textContent = error && error.message ? error.message : 'Unable to load packages.';
                }
            } catch (error) {
                console.error('[Hotspot Renew Modal] Initialization failed:', error);
                const resultEl = modalEl && modalEl.querySelector('#renewHotspotResult');
                if (resultEl) resultEl.textContent = 'The renewal dialog could not be initialized. Please close it and try again.';
            }
        };
window.editHotspotUser=function(username,event){
            if(event)event.stopPropagation();
            if(typeof window.editHotspotUserProfile360==="function")return window.editHotspotUserProfile360(username,event);
            alert("Subscriber Profile 360 is still loading. Please try again.");
        };
        async function loadHotspotSection(filter,titleKey){purgeStuckBackdrops();currentHotspotMode=filter;currentHotspotTitleKey=titleKey;setHotspotTitle(titleKey);appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-body text-center py-5"><div class="spinner-border text-success"></div></div></div></section>');try{const ep=filter==='active'&&titleKey==='active_user'?'/api/hotspot/active':'/api/hotspot/users?filter='+encodeURIComponent(['all','online','active','offline','expired'].includes(filter)?filter:'all');const d=await jsonFetch(ep);renderHotspotTable(d,filter,titleKey);}catch(err){appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="alert alert-danger">'+escapeHtml(err.message)+'</div></section>');}}
        async function refreshHotspotCurrent(){await loadHotspotSection(currentHotspotMode,currentHotspotTitleKey);}

        function showHotspotSyncToast(message,success){
            let host=document.getElementById('hotspotSyncToastHost');
            if(!host){host=document.createElement('div');host.id='hotspotSyncToastHost';host.className='position-fixed top-0 end-0 p-3';host.style.zIndex='20000';host.style.width='min(100%, 420px)';document.body.appendChild(host);}
            const item=document.createElement('div');item.className='alert alert-'+(success?'success':'danger')+' shadow border-0 mb-2';item.setAttribute('role','status');item.setAttribute('aria-live','polite');item.textContent=message;host.appendChild(item);
            window.setTimeout(()=>{item.remove();if(!host.children.length)host.remove();},6000);
        }
        window.runHotspotSync=async function(kind,button){
            if(!button||button.disabled)return;
            const isImport=kind==='import',endpoint=isImport?'/api/hotspot/sync/import-from-mikrotik':'/api/hotspot/sync/push-to-mikrotik',oldHtml=button.innerHTML;
            button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>'+(isImport?'Importing…':'Pushing…');
            try{
                const result=await jsonFetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',timeout:120000});
                if(!result||result.success!==true)throw new Error(result?.message||'Hotspot synchronization failed.');
                const message=isImport?'Import complete: '+Number(result.imported||0)+' imported, '+Number(result.updated||0)+' updated'+(result.skipped?' ('+Number(result.skipped)+' skipped)':'')+'.':'Push complete: '+Number(result.provisioned||0)+' provisioned, '+Number(result.refreshed||0)+' refreshed'+(result.skipped?' ('+Number(result.skipped)+' skipped)':'')+(result.disconnected?'; '+Number(result.disconnected)+' expired session(s) disconnected':'')+'.';
                showHotspotSyncToast(message,true);
                await refreshHotspotCurrent();
            }catch(error){showHotspotSyncToast(error?.message||'Hotspot synchronization failed.',false);}
            finally{button.disabled=false;button.innerHTML=oldHtml;}
        };
        function handleImportFromMikrotik() {
            const btnImport = document.getElementById('btnImportFromMikrotik');
            if (btnImport && typeof window.runHotspotSync === 'function') window.runHotspotSync('import', btnImport);
            else console.error('[Hotspot Sync] Import handler is unavailable.');
        }
        function handlePushToMikrotik() {
            const btnPush = document.getElementById('btnPushToMikrotik');
            if (btnPush && typeof window.runHotspotSync === 'function') window.runHotspotSync('push', btnPush);
            else console.error('[Hotspot Sync] Push handler is unavailable.');
        }
        const btnImport = document.getElementById('btnImportFromMikrotik');
        if (btnImport) {
            btnImport.onclick = handleImportFromMikrotik;
        }
        const btnPush = document.getElementById('btnPushToMikrotik');
        if (btnPush) {
            btnPush.onclick = handlePushToMikrotik;
        }

        async function kickHotspotUser(username,event){if(event)event.stopPropagation();try{await window.jsonFetchStrict('/api/hotspot/users/kick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username})});await refreshHotspotCurrent();}catch(e){alert(e.message||'Unable to disconnect Hotspot user.');}}
        async function removeHotspotUser(username,event){if(event)event.stopPropagation();if(!confirm('Delete this voucher? The hotspot user and its sessions will be removed from MikroTik, and the voucher will be marked deleted in the panel. Voucher sales, payment and transaction history are preserved.'))return;try{window.assertJsonOk(await window.jsonFetch('/api/hotspot/users/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));await refreshHotspotCurrent();}catch(e){alert(e.message||'Could not delete Hotspot user.');}}
        async function loadHotspotProfiles(titleKey) {
            purgeStuckBackdrops();
            currentHotspotMode = 'profiles';
            currentHotspotTitleKey = titleKey || 'hotspot_profile';
            setHotspotTitle(currentHotspotTitleKey);

            appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="card border-0 shadow-sm"><div class="card-body text-center py-5"><div class="spinner-border text-success" role="status" aria-label="Loading"></div><div class="small text-muted mt-2">Loading Hotspot profiles…</div></div></div></section>');

            try {
                const data = await jsonFetch('/api/hotspot/profiles');
                currentHotspotProfiles = Array.isArray(data.profiles) ? data.profiles : [];

                const profileDetails = currentHotspotProfiles.map(function (p) {
                    const name = String(p.name || '');
                    const price = Number(p.price || 0);
                    const rateLimit = String(p.rateLimit || p['rate-limit'] || '').trim();
                    const validity = String(p.validityLabel || p.sessionTimeout || p['session-timeout'] || 'Not set');
                    const sharedUsers = String(p.sharedUsers || p['shared-users'] || '1');
                    const safePrice = Number.isFinite(price) ? price.toLocaleString('en-BD', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00';
                    return {
                        name: name,
                        safeName: escapeHtml(name),
                        rateLimit: escapeHtml(rateLimit || 'Unlimited'),
                        hasRateLimit: Boolean(rateLimit),
                        validity: escapeHtml(validity),
                        sharedUsers: escapeHtml(sharedUsers),
                        deviceLabel: Number(sharedUsers) === 1 ? 'Device' : 'Devices',
                        price: safePrice
                    };
                });

                const cards = profileDetails.map(function (p) {
                    return '<article class="hp-profile-card">' +
                        '<div class="hp-profile-card-top">' +
                            '<div class="hp-profile-identity">' +
                                '<span class="hp-profile-icon" aria-hidden="true"><i class="bi bi-wifi"></i></span>' +
                                '<div class="hp-profile-title-wrap"><h3 class="hp-profile-name">' + p.safeName + '</h3><p class="hp-profile-subtitle">MikroTik Hotspot profile</p></div>' +
                            '</div>' +
                            '<div class="hp-profile-price-header"><span>Price</span><strong>৳ ' + p.price + '</strong></div>' +
                        '</div>' +
                        '<div class="hp-profile-specs">' +
                            '<div class="hp-profile-spec"><span class="hp-spec-label">Speed Limit</span><span class="hp-rate-badge ' + (p.hasRateLimit ? 'hp-rate-configured' : 'hp-rate-unlimited') + '">' + p.rateLimit + '</span></div>' +
                            '<div class="hp-profile-spec"><span class="hp-spec-label"><i class="bi bi-calendar3 me-1" aria-hidden="true"></i>Validity</span><strong>' + p.validity + '</strong></div>' +
                            '<div class="hp-profile-spec"><span class="hp-spec-label"><i class="bi bi-people me-1" aria-hidden="true"></i>Shared Users</span><strong>' + p.sharedUsers + ' ' + p.deviceLabel + '</strong></div>' +
                        '</div>' +
                        '<div class="hp-profile-card-actions">' +
                            '<button type="button" class="hp-action-btn hp-action-edit" data-profile-name="' + p.safeName + '" onclick="editHotspotProfile(this.dataset.profileName)"><i class="bi bi-pencil-square" aria-hidden="true"></i><span>Edit Profile</span></button>' +
                            (p.name.trim().toLowerCase() === 'default' ? '<button type="button" class="hp-action-btn hp-action-delete" disabled aria-disabled="true" title="The built-in default profile is protected"><i class="bi bi-shield-lock" aria-hidden="true"></i><span>Protected</span></button>' : '<button type="button" class="hp-action-btn hp-action-delete" data-profile-name="' + p.safeName + '" onclick="deleteHotspotProfile(this.dataset.profileName)"><i class="bi bi-trash3" aria-hidden="true"></i><span>Delete</span></button>') +
                        '</div>' +
                    '</article>';
                }).join('');

                const empty = '<div class="hp-profile-empty"><span class="hp-profile-empty-icon"><i class="bi bi-wifi"></i></span><strong>No Hotspot profiles found</strong><span>Create a profile to set its speed, price, and validity.</span><button type="button" class="btn btn-success mt-2" onclick="openHotspotProfileModal()"><i class="bi bi-plus-lg me-1"></i>Create Profile</button></div>';

                appendHotspotView(
                    '<section class="hotspot-dynamic-view admin-view hp-profiles-view">' +
                        '<style>' +
                            '.hp-profiles-view{width:100%;max-width:100%;min-width:0;color:#0f172a;overflow-x:clip}' +
                            '.hp-profiles-view *{box-sizing:border-box;min-width:0}' +
                            '.hp-profiles-shell{width:100%;max-width:1500px;margin:0 auto}' +
                            '.hp-profiles-header{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:1.25rem}' +
                            '.hp-profiles-heading{display:flex;align-items:center;gap:.7rem;flex-wrap:wrap;margin:0;font-size:1.35rem;font-weight:800;letter-spacing:-.025em;color:#0f172a}' +
                            '.hp-profiles-count{display:inline-flex;align-items:center;justify-content:center;min-width:30px;height:27px;padding:0 .55rem;border:1px solid #a7f3d0;border-radius:999px;background:#ecfdf5;color:#047857;font-size:.8rem;font-weight:800}' +
                            '.hp-profiles-subtitle{margin:.35rem 0 0;color:#64748b;font-size:.85rem;line-height:1.5}' +
                            '.hp-profiles-actions{display:flex;align-items:center;gap:.65rem;flex-wrap:wrap}' +
                            '.hp-profiles-actions .btn{min-height:42px;border-radius:10px;font-weight:750}' +
                            '.hp-profiles-surface{overflow:hidden;border:1px solid #e5e7eb;border-radius:16px;background:#fff;box-shadow:0 4px 20px rgba(15,23,42,.045)}' +
                            '.hp-profiles-surface-head{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:1rem 1.15rem;border-bottom:1px solid #e5e7eb;background:#fff}' +
                            '.hp-profiles-surface-title{margin:0;font-size:.9rem;font-weight:800;color:#334155}' +
                            '.hp-profiles-surface-note{color:#64748b;font-size:.78rem}' +
                            '.hp-profile-cards{display:grid;grid-template-columns:minmax(0,1fr);gap:.85rem}' +
                            '.hp-profile-card{min-width:0;padding:1.15rem;border:1px solid #e5e7eb;border-radius:12px;background:#f6f7f5;box-shadow:0 1px 2px rgba(15,23,42,.06);transition:box-shadow .2s ease,border-color .2s ease}' +
                            '.hp-profile-card:hover{border-color:#e5e7eb;box-shadow:0 4px 10px rgba(15,23,42,.1)}' +
                            '.hp-profile-card:active{transform:translateY(1px)}' +
                            '.hp-profile-card-top{display:flex;align-items:flex-start;justify-content:space-between;gap:.65rem;flex-wrap:wrap}' +
                            '.hp-profile-identity,.hp-table-profile{display:flex;align-items:center;gap:.7rem;min-width:0}' +
                            '.hp-profile-icon{display:inline-flex;align-items:center;justify-content:center;width:43px;height:43px;flex:0 0 43px;border:1px solid #a7f3d0;border-radius:13px;background:#ecfdf5;color:#047857;font-size:1.2rem}' +
                            '.hp-profile-icon-sm{width:36px;height:36px;flex-basis:36px;border-radius:11px;font-size:1rem}' +
                            '.hp-profile-title-wrap{min-width:0}' +
                            '.hp-profile-name{margin:0;color:#0f172a;font-size:1rem;font-weight:800;line-height:1.35;overflow-wrap:anywhere}' +
                            '.hp-profile-subtitle,.hp-table-profile-subtitle{margin:.2rem 0 0;color:#64748b;font-size:.75rem;line-height:1.4}' +
                            '.hp-rate-badge{display:inline-flex;align-items:center;max-width:100%;padding:.4rem .65rem;border:1px solid #a7f3d0;border-radius:8px;background:#ecfdf5;color:#047857;font-size:.82rem;font-weight:750;overflow-wrap:anywhere}' +
                            '.hp-rate-configured{border-color:#a7f3d0;background:#ecfdf5;color:#047857}' +
                            '.hp-rate-unlimited{border-color:#bfdbfe;background:#eff6ff;color:#1d4ed8}' +
                            '.hp-profile-price-header{display:flex;flex-direction:column;align-items:flex-end;gap:.15rem;flex:0 0 auto;padding-left:.5rem}' +
                            '.hp-profile-price-header span{color:#64748b;font-size:.73rem;font-weight:700}' +
                            '.hp-profile-price-header strong{color:#059669;font-size:1.2rem;font-weight:900;line-height:1.3;white-space:nowrap}' +
                            '.hp-profile-specs{display:grid;gap:.15rem;margin-top:1rem;padding:.25rem .85rem;border:1px solid #e5e7eb;border-radius:10px;background:#fff}' +
                            '.hp-profile-spec{display:flex;align-items:center;justify-content:space-between;gap:.75rem;min-width:0;padding:.7rem 0;border-bottom:1px solid #f5f5f4}' +
                            '.hp-profile-spec:last-child{border-bottom:0}' +
                            '.hp-spec-label{color:#64748b;font-size:.8rem;font-weight:650;flex:0 0 auto}' +
                            '.hp-profile-spec strong{color:#334155;font-size:.85rem;font-weight:800;text-align:right;overflow-wrap:anywhere}' +
                            '.hp-profile-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.7rem;margin-top:1rem}' +
                            '.hp-profile-metric{display:flex;flex-direction:column;justify-content:center;gap:.35rem;min-width:0;padding:.8rem;border:1px solid #e5e7eb;border-radius:12px;background:#f6f7f5}' +
                            '.hp-profile-price{border-color:#bbf7d0;background:#f0fdf4}' +
                            '.hp-metric-label{color:#64748b;font-size:.73rem;font-weight:650}' +
                            '.hp-profile-metric strong{color:#1e293b;font-size:.95rem;font-weight:850;line-height:1.4;overflow-wrap:anywhere}' +
                            '.hp-profile-price strong{color:#047857;font-size:1.15rem}' +
                            '.hp-profile-card-meta{display:flex;align-items:center;justify-content:space-between;gap:.7rem;padding:.75rem 0;border-bottom:1px solid #e5e7eb;color:#64748b;font-size:.8rem}' +
                            '.hp-profile-card-meta strong{color:#334155;font-weight:800}' +
                            '.hp-profile-card-actions{display:flex;justify-content:flex-end;gap:.55rem;padding-top:.85rem}' +
                            '.hp-action-btn{display:inline-flex;align-items:center;justify-content:center;gap:.4rem;min-width:39px;min-height:38px;padding:.45rem .75rem;border:1px solid #e5e7eb;border-radius:9px;background:#fff;color:#334155;font-size:.8rem;font-weight:750;line-height:1.1;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}' +
                            '.hp-action-edit{border-color:#a7f3d0;background:#f0fdf4;color:#047857}' +
                            '.hp-action-edit:hover{border-color:#6ee7b7;background:#d1fae5;color:#065f46}' +
                            '.hp-action-delete{border-color:#fecaca;background:#fff;color:#b91c1c}' +
                            '.hp-action-delete:hover{border-color:#fca5a5;background:#fef2f2;color:#991b1b}' +
                            '.hp-profile-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.4rem;padding:2.5rem 1rem;text-align:center;color:#64748b;font-size:.85rem}' +
                            '.hp-profile-empty strong{color:#334155;font-size:.95rem}' +
                            '.hp-profile-empty-icon{display:flex;align-items:center;justify-content:center;width:54px;height:54px;margin-bottom:.3rem;border:1px solid #a7f3d0;border-radius:16px;background:#ecfdf5;color:#047857;font-size:1.5rem}' +
                            '@media(min-width:1024px){.hp-profile-cards{grid-template-columns:repeat(3,minmax(0,1fr))}}' +
                            '@media(min-width:1280px){.hp-profile-cards{grid-template-columns:repeat(4,minmax(0,1fr))}}' +
                            '@media(max-width:575.98px){.hp-profiles-header{align-items:stretch;flex-direction:column}.hp-profiles-actions{display:grid;grid-template-columns:minmax(0,1fr);width:100%}.hp-profiles-actions .btn{width:100%}.hp-profile-card{padding:.95rem}.hp-profile-card-top{gap:.6rem}.hp-profile-name{font-size:.98rem}.hp-profile-price-header strong{font-size:1.05rem}.hp-profile-specs{padding:.2rem .65rem}}' +
                            '@media(prefers-reduced-motion:reduce){.hp-profile-card,.hp-action-btn{transition:none}}' +
                        '</style>' +
                        '<div class="hp-profiles-shell">' +
                            '<header class="hp-profiles-header">' +
                                '<div><h2 class="hp-profiles-heading"><i class="bi bi-wifi text-success" aria-hidden="true"></i>Hotspot Profiles <span class="hp-profiles-count">' + profileDetails.length + '</span></h2><p class="hp-profiles-subtitle">Manage package speeds, prices, and validity for MikroTik Hotspot.</p></div>' +
                                '<div class="hp-profiles-actions"><button type="button" class="btn btn-outline-success" onclick="syncHotspotProfiles(this)"><i class="bi bi-cloud-upload me-1" aria-hidden="true"></i>Sync from Panel</button><button type="button" class="btn btn-success" onclick="openHotspotProfileModal()"><i class="bi bi-plus-lg me-1" aria-hidden="true"></i>Create Profile</button></div>' +
                            '</header>' +
                            '<div class="hp-profiles-surface">' +
                                '<div class="hp-profiles-surface-head"><h3 class="hp-profiles-surface-title">Profile inventory</h3><span class="hp-profiles-surface-note">' + profileDetails.length + ' profile' + (profileDetails.length === 1 ? '' : 's') + '</span></div>' +
                                (profileDetails.length ? '<div class="hp-profile-cards">' + cards + '</div>' : empty) +
                            '</div>' +
                        '</div>' +
                    '</section>'
                );
                updateLanguage(localStorage.getItem('faz_preferred_lang') || 'en');
            } catch (error) {
                appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="alert alert-danger" role="alert">' + escapeHtml(error.message || 'Unable to load profiles') + '</div></section>');
            }
        }

        function openHotspotProfileModal(profileName) {
            const existing=profileName?currentHotspotProfiles.find(function(p){return String(p.name)===String(profileName);}):null;
            let modal=document.getElementById('hotspotProfileModal');
            if(!modal){
                modal=document.createElement('div');modal.id='hotspotProfileModal';modal.className='modal fade';modal.tabIndex=-1;modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');modal.setAttribute('aria-labelledby','hotspotProfileModalTitle');
                modal.innerHTML='<div class="modal-dialog modal-lg modal-dialog-centered"><div class="modal-content border-0 shadow-lg"><div class="modal-header bg-light"><div><h5 id="hotspotProfileModalTitle" class="modal-title fw-bold"><i class="bi bi-wifi text-success me-2"></i>Create Hotspot Profile</h5><div class="small text-muted">Set speed, price, and custom time or data validity.</div></div><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><form id="hotspotProfileForm"><div class="modal-body p-4"><input type="hidden" id="hotspotProfileOriginalName"><div class="row g-3"><div class="col-md-6"><label class="form-label fw-semibold">Profile Name</label><input id="hotspotProfileName" class="form-control" required maxlength="100" placeholder="Profile-1Day"></div><div class="col-md-6"><label class="form-label fw-semibold">Speed Limit / Rate Limit (RX/TX) (Optional)</label><input id="hotspotProfileRate" class="form-control" type="text" placeholder="e.g., 50M/50M (leave blank for Unlimited speed)" autocomplete="off"></div><div class="col-md-4"><label class="form-label fw-semibold">Price (৳ BDT)</label><input id="hotspotProfilePrice" type="number" min="0" step="0.01" class="form-control" value="20" required></div><div class="col-md-4"><label class="form-label fw-semibold">Shared Users</label><input id="hotspotProfileShared" type="number" min="1" step="1" class="form-control" value="1" required></div><div class="col-md-4"><label class="form-label fw-semibold">Validity Value</label><input id="hotspotProfileValidityValue" type="number" min="1" step="1" class="form-control" value="1" required></div><div class="col-md-6"><label class="form-label fw-semibold">Validity Unit</label><select id="hotspotProfileValidityUnit" class="form-select" required><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days" selected>Days</option><option value="months">Months</option><option value="gb">GB (data quota, no time limit)</option></select></div><div class="col-md-6"><label class="form-label fw-semibold">Resolved Validity</label><div id="hotspotProfileValidityPreview" class="form-control bg-light fw-semibold">1 Day</div></div><div class="col-12"><label class="form-label fw-semibold">RouterOS On-Login Policy Preview</label><textarea id="hotspotProfileOnLogin" class="form-control font-monospace small" rows="6" readonly></textarea><div class="form-text">This exact script is generated by the backend used by Save Profile and Sync All Profiles. Previewing is read-only; Save Profile or Sync All Profiles applies it to MikroTik.</div></div></div><div id="hotspotProfileFormResult" class="small mt-3" role="status" aria-live="polite"></div></div><div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-theme" id="hotspotProfileSave"><i class="bi bi-cloud-check me-1"></i>Save Profile to MikroTik</button></div></form></div></div>';
                document.body.appendChild(modal);
                let previewSequence=0,previewTimer=null;
                function refreshPreview(){
                    const value=Math.max(1,Math.floor(Number(document.getElementById('hotspotProfileValidityValue').value||1)));
                    const unit=document.getElementById('hotspotProfileValidityUnit').value||'days';
                    const suffix={minutes:'m',hours:'h',days:'d',gb:'GB'}[unit]||'d';
                    const label={minutes:'Minute',hours:'Hour',days:'Day',gb:'GB'}[unit]||'Day';
                    const resolved=unit==='gb'?value+' GB':value+' '+label+(value===1?'':'s');
                    const preview=document.getElementById('hotspotProfileValidityPreview');
                    if(preview)preview.textContent=resolved+(unit==='gb'?' · '+(value*1073741824).toLocaleString('en-GB')+' bytes':' · '+value+suffix);
                    const script=document.getElementById('hotspotProfileOnLogin');
                    if(!script)return;
                    const requestId=++previewSequence;
                    if(previewTimer)window.clearTimeout(previewTimer);
                    script.value='Generating the exact backend RouterOS script…';
                    previewTimer=window.setTimeout(async function(){
                        try{
                            const data=await jsonFetch('/api/hotspot/profiles/script-preview',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({
                                name:String(document.getElementById('hotspotProfileName').value||'profile').trim(),
                                sharedUsers:Number(document.getElementById('hotspotProfileShared').value||1),
                                validityValue:value,
                                validityUnit:unit
                            })});
                            if(requestId!==previewSequence)return;
                            if(!data||data.success===false||typeof data.onLogin!=='string')throw new Error(data&&data.message||'Preview response was invalid.');
                            script.value=data.onLogin;
                            script.dataset.scriptVersion=data.scriptVersion||'';
                        }catch(error){
                            if(requestId!==previewSequence)return;
                            script.value='Unable to load the executable script preview: '+(error.message||'Unknown error');
                        }
                    },180);
                }
                ['hotspotProfileValidityValue','hotspotProfileValidityUnit','hotspotProfileName'].forEach(function(id){const el=document.getElementById(id);el.addEventListener('input',refreshPreview);el.addEventListener('change',refreshPreview);});
                const saveHotspotProfileFn=async function(){
                    const result=document.getElementById('hotspotProfileFormResult');
                    const original=document.getElementById('hotspotProfileOriginalName').value.trim(),name=document.getElementById('hotspotProfileName').value.trim(),rateLimit=document.getElementById('hotspotProfileRate').value.trim(),validityValue=Number(document.getElementById('hotspotProfileValidityValue').value),validityUnit=document.getElementById('hotspotProfileValidityUnit').value,price=Number(document.getElementById('hotspotProfilePrice').value),sharedUsers=Number(document.getElementById('hotspotProfileShared').value);
                    if(!name||!Number.isSafeInteger(validityValue)||validityValue<1||!Number.isFinite(price)||price<0||!Number.isSafeInteger(sharedUsers)||sharedUsers<1){
                        const msg='Enter a profile name, non-negative price, and positive whole-number validity/shared users.';
                        if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=msg;}
                        throw new Error(msg);
                    }
                    if(result){result.className='small mt-3 text-muted';result.textContent='Saving profile and package metadata…';}
                    const response=await fetch(original?'/api/hotspot/profiles/'+encodeURIComponent(original):'/api/hotspot/profiles/create',{method:original?'PUT':'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({name,rateLimit,sharedUsers,validityValue,validityUnit,price})});
                    const data=await response.json().catch(()=>({}));
                    if(!response.ok||data.success===false)throw new Error(data.message||data.error||'Unable to save profile.');
                    bootstrap.Modal.getInstance(modal)?.hide();
                    await loadHotspotProfiles('hotspot_profile');
                };
                const hpForm=document.getElementById('hotspotProfileForm'),hpBtn=document.getElementById('hotspotProfileSave');
                if(window.FazDirtySave&&hpForm&&hpBtn){
                    window.FazDirtySave.attach({container:hpForm,button:hpBtn,mode:'create',excludeIds:['hotspotProfileOnLogin'],errorElement:'#hotspotProfileFormResult',onSave:saveHotspotProfileFn});
                }else if(hpForm){
                    hpForm.onsubmit=async function(event){
                        event.preventDefault();
                        const result=document.getElementById('hotspotProfileFormResult');
                        if(hpBtn)hpBtn.disabled=true;
                        try{await saveHotspotProfileFn();}
                        catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Profile save failed.';}else alert(error.message);}
                        finally{if(hpBtn)hpBtn.disabled=false;}
                    };
                }
            }
            const set=function(id,value){const el=document.getElementById(id);if(el)el.value=value;};
            set('hotspotProfileOriginalName',existing?.name||'');set('hotspotProfileName',existing?.name||'');set('hotspotProfileRate',existing?.rateLimit||existing?.['rate-limit']||'');set('hotspotProfilePrice',Number(existing?.price||0).toFixed(2));set('hotspotProfileShared',Number(existing?.sharedUsers||existing?.['shared-users']||1));
            const match=String(existing?.sessionTimeout||existing?.['session-timeout']||'1d').match(/^(\d+)(m|h|d)$/i);
            set('hotspotProfileValidityValue',existing?.validityValue||(match?Number(match[1]):1));
            set('hotspotProfileValidityUnit',existing?.validityUnit||(match?({m:'minutes',h:'hours',d:'days'}[match[2].toLowerCase()]):'days'));
            const nameField=document.getElementById('hotspotProfileName');if(nameField){nameField.readOnly=Boolean(existing);nameField.disabled=false;}const modalTitle=document.getElementById('hotspotProfileModalTitle');if(modalTitle)modalTitle.innerHTML='<i class="bi bi-wifi text-success me-2"></i>'+(existing?'Edit Hotspot Profile':'Create Hotspot Profile');const saveButton=document.getElementById('hotspotProfileSave');
            if(saveButton&&saveButton._fazDirtySaveApi){saveButton._fazDirtySaveApi.setMode(existing?'edit':'create','<i class="bi bi-cloud-check me-1"></i>Save Profile to MikroTik');saveButton._fazDirtySaveApi.refreshBaseline();}
            else if(saveButton){saveButton.innerHTML='<i class="bi bi-cloud-check me-1"></i>'+(existing?'Update Profile':'Save Profile to MikroTik');}
            const result=document.getElementById('hotspotProfileFormResult');if(result){result.className='small mt-3';result.textContent='';}
            ['hotspotProfileValidityValue','hotspotProfileValidityUnit','hotspotProfileName'].forEach(function(id){document.getElementById(id)?.dispatchEvent(new Event('input'));});
            if(saveButton&&saveButton._fazDirtySaveApi&&existing)saveButton._fazDirtySaveApi.refreshBaseline();
            if(modal.parentElement!==document.body)document.body.appendChild(modal);
            document.querySelectorAll('.modal-backdrop').forEach(function(el){el.remove();});document.body.classList.remove('modal-open');
            bootstrap.Modal.getOrCreateInstance(modal,{backdrop:'static',keyboard:true}).show();
        }
        async function syncHotspotProfiles(button){
            if(!button||button.disabled)return;
            const run=async function(){
                try{
                    const data=window.assertJsonOk(await window.jsonFetch('/api/hotspot/profiles/sync',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({}),timeout:120000}));
                    const sync=data.sync||{},auth=sync.serverAuth||{},panel=sync.panelProfiles||{};
                    const summary='Panel profiles: '+Number(panel.created||0)+' added, '+Number(panel.updated||0)+' updated, '+Number(panel.failed||0)+' failed. Session/profile maintenance: '+Number(sync.updated||0)+' updated, '+Number(sync.unchanged||0)+' already current, '+Number(sync.ineligible||0)+' not time-profile eligible, '+Number(sync.failed||0)+' failed. MAC authentication: '+Number(auth.updated||0)+' server profile(s) updated, '+Number(auth.skipped||0)+' already correct, '+Number(auth.failed||0)+' failed.';
                    await loadHotspotProfiles('hotspot_profile');
                    alert(summary);
                }catch(error){alert(error.message||'Hotspot profile sync failed.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'});
            const previous=button.innerHTML;
            button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Syncing…';
            try{await run();}
            finally{const current=document.querySelector('.hotspot-dynamic-view button[onclick="syncHotspotProfiles(this)"]');if(current){current.disabled=false;current.innerHTML=previous;}}
        }
        window.syncHotspotProfiles = syncHotspotProfiles;
        window.loadHotspotProfiles = loadHotspotProfiles;
        function editHotspotProfile(name){ if(!name)return; openHotspotProfileModal(name); }
        async function deleteHotspotProfile(name){
            const profileName=String(name||'').trim();
            if(!profileName)return;
            if(profileName.toLowerCase()==='default'){alert('The built-in default Hotspot profile cannot be deleted.');return;}
            if(!confirm('Delete Hotspot profile "'+profileName+'" from MikroTik?'))return;
            try{
                const result=await jsonFetch('/api/hotspot/profiles/delete',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({name:profileName}),timeout:120000});
                if(!result||result.success!==true)throw new Error(result?.message||'Hotspot profile deletion was not confirmed by the server.');
                await loadHotspotProfiles('hotspot_profile');
            }catch(error){
                alert(error.message||'Could not delete Hotspot profile.');
                try{await loadHotspotProfiles('hotspot_profile');}
                catch(refreshError){console.error('[Hotspot profiles] Failed to refresh after deletion error:',refreshError);alert('The profile list could not be refreshed. Reload the page to verify the current RouterOS state.');}
            }
        }

        function voucherCardHtml(v,index) {
            const qrPayload=escapeHtml(JSON.stringify({pin:v.username}));
            const name=escapeHtml(currentVoucherBranding.name||'FAZ NETWORK');
            const brandText=name.toUpperCase().indexOf('HOTSPOT')!==-1?name:name+' HOTSPOT';
            const logo=currentVoucherBranding.logoUrl?'<span class="voucher-logo-frame"><img src="'+escapeHtml(currentVoucherBranding.logoUrl)+'" alt="'+name+'" onerror="this.replaceWith(document.createTextNode(this.alt))"></span>':brandText;
            const validity=escapeHtml(v.validity||'-'),profile=escapeHtml(v.profile||'-'),price=Number(v.price);
            const quota=/gb/i.test(validity)?validity:'Unlimited';
            const priceText=Number.isFinite(price)&&price>0?'৳ '+price.toFixed(2):'';
            const wifiSvg='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M2.5 9.5a14 14 0 0 1 19 0"/><path d="M5.5 13a9.5 9.5 0 0 1 13 0"/><path d="M8.6 16.4a5 5 0 0 1 6.8 0"/><circle cx="12" cy="19.4" r="1.3" fill="currentColor" stroke="none"/></svg>';
            return '<article class="voucher-card template-'+currentVoucherTemplate+'"><div class="voucher-band"><span class="voucher-band-price">'+priceText+'</span><span class="voucher-band-kind">ওয়াই-ফাই ভাউচার · '+String(index+1).padStart(2,'0')+'</span></div><div class="voucher-body"><div class="voucher-left"><span class="voucher-label">ভাউচার পিন</span><div class="voucher-credential">'+escapeHtml(v.username)+'</div><div class="voucher-qr" data-payload="'+qrPayload+'"></div></div><div class="voucher-right"><span class="voucher-wifi">'+wifiSvg+'</span><div class="voucher-brand">'+logo+'</div>'+(currentVoucherBranding.site?'<div class="voucher-site">'+escapeHtml(currentVoucherBranding.site)+'</div>':'')+'<div class="voucher-details"><span>Package <b>'+profile+'</b></span><span>Duration <b>'+validity+'</b></span><span>Validation <b>First login</b></span><span>Quota <b>'+quota+'</b></span><span>Shared <b>1 User</b></span></div>'+(currentVoucherBranding.phone?'<div class="voucher-cp">CP: '+escapeHtml(currentVoucherBranding.phone)+'</div>':'')+'</div></div><div class="voucher-instruction">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' ওয়াই-ফাই কানেক্ট করে QR স্ক্যান করুন অথবা পিন দিন।</div></article>';
        }

        function renderVoucherCards(vouchers) {
            currentVoucherBatch=vouchers||[];
            const area=document.getElementById('voucherPrintArea') || document.getElementById('hotspotVoucherPrint');
            if(area) { area.innerHTML='<div class="voucher-grid template-'+currentVoucherTemplate+'">'+currentVoucherBatch.map(voucherCardHtml).join('')+'</div>'; if(typeof QRCode!=='undefined') area.querySelectorAll('.voucher-qr').forEach(function(node){new QRCode(node,{text:node.dataset.payload,width:64,height:64,correctLevel:QRCode.CorrectLevel.M});}); else console.warn('[HOTSPOT VOUCHERS] QR library unavailable; QR codes were not rendered.'); }
        }

        window.loadVoucherGeneratorSection = async function loadVoucherGeneratorSection() {
            currentHotspotMode='generator'; currentHotspotTitleKey='gen_print_vouchers'; setHotspotTitle('gen_print_vouchers');
            appendHotspotView('<section class="hotspot-dynamic-view admin-view"><div class="row g-4"><div class="col-12"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-ticket-perforated text-success fs-5"></i><span data-key="gen_print_vouchers">'+escapeHtml(hotspotTitle('gen_print_vouchers'))+'</span></div><div class="card-body"><form id="voucherGeneratorForm"><div class="row g-3"><div class="col-md-2"><label class="form-label" data-key="quantity">Quantity</label><input id="voucherQuantity" type="number" class="form-control" min="1" max="500" value="10" required></div><div class="col-md-2"><label class="form-label" data-key="user_prefix">User Prefix</label><input id="voucherPrefix" class="form-control" value="" maxlength="20"></div><div class="col-md-2"><label class="form-label" data-key="character_length">PIN Length</label><input id="voucherCharLength" type="number" class="form-control" min="4" max="16" value="6" required></div><div class="col-md-6"><label class="form-label" data-key="profile">Existing Hotspot Profile</label><select id="voucherProfile" class="form-select" required><option value="">Loading profiles...</option></select><small id="voucherProfileValidity" class="text-muted">Validity is inherited from the selected profile.</small></div><div class="col-12 d-flex justify-content-end gap-2 mt-3"><button type="submit" class="btn btn-theme"><i class="bi bi-magic me-1"></i> <span data-key="generate_batch_vouchers">Generate Batch Vouchers</span></button><button type="button" class="btn btn-outline-success" onclick="printVoucherCards()">🖨️ <span data-key="print_voucher_cards">Print Voucher Cards</span></button></div></div></form><div id="voucherGeneratorStatus" class="mt-3" role="status" aria-live="polite"></div></div></div></div><div class="col-12"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-collection text-success fs-5"></i> Unused Voucher Batches</div><div class="card-body"><div class="small text-muted mb-3">Generated scratch cards remain available here until claimed. Open any batch to preview or print the remaining unused cards.</div><div id="unusedVoucherBatches"><div class="text-center py-3 text-muted">Loading saved batches...</div></div></div></div></div><div class="col-12"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-printer text-success fs-5"></i> <span data-key="printable_voucher_cards">Printable Voucher Cards</span> <span id="voucherBatchCount" class="badge bg-success ms-2">0</span></div><div class="card-body"><div class="voucher-template-selector"><label for="adminVoucherTemplate" data-key="card_design">Card Design</label><select id="adminVoucherTemplate" aria-label="Voucher template"><option value="basic">Basic</option><option value="standard">Standard</option><option value="pro">Pro</option></select><button type="button" id="saveVoucherTemplate" data-key="save_preference">Save Preference</button><span class="voucher-template-status" id="voucherTemplateStatus" role="status" aria-live="polite"></span></div><div id="voucherPrintArea"><div class="text-center py-5 text-muted">Generate a voucher batch to preview printable cards.</div></div></div></div></div></div></section>');
            const form=document.getElementById('voucherGeneratorForm');
            const select=document.getElementById('voucherProfile');
            const prefixInput=document.getElementById('voucherPrefix');
            if(prefixInput&&!prefixInput.value){const brand=String(document.body.dataset.voucherBrand||'').trim();const initials=brand.split(/[^A-Za-z0-9]+/).filter(Boolean).map(w=>w[0]).join('').slice(0,4).toUpperCase();prefixInput.value=(initials||'NET')+'-';}
            const status=document.getElementById('voucherGeneratorStatus');
            const templateSelect=document.getElementById('adminVoucherTemplate');const templateStatus=document.getElementById('voucherTemplateStatus');const saveTemplateButton=document.getElementById('saveVoucherTemplate');const templateBox=document.querySelector('.voucher-template-selector');
            if(templateSelect){templateSelect.value=currentVoucherTemplate;templateSelect.addEventListener('change',function(){currentVoucherTemplate=['basic','standard','pro'].includes(templateSelect.value)?templateSelect.value:'standard';if(currentVoucherBatch.length)renderVoucherCards(currentVoucherBatch);});}
            const saveTemplatePref=async function(){
                if(templateStatus){templateStatus.textContent='সংরক্ষণ হচ্ছে…';templateStatus.style.color='#64748b';}
                const saved=await window.jsonFetchStrict('/api/settings/update',{method:'POST',body:JSON.stringify({settings:{voucher_template:currentVoucherTemplate}})});
                currentVoucherTemplate=saved.settings&&saved.settings.voucher_template||currentVoucherTemplate;document.body.dataset.voucherTemplate=currentVoucherTemplate;
                if(templateSelect)templateSelect.value=currentVoucherTemplate;
                if(currentVoucherBatch.length)renderVoucherCards(currentVoucherBatch);
                if(templateStatus){templateStatus.textContent=document.documentElement.lang==='bn'?'পছন্দ সংরক্ষিত হয়েছে':'Preference saved';templateStatus.style.color='#17634f';}
            };
            if(saveTemplateButton&&templateBox&&window.FazDirtySave){
                const tplApi=window.FazDirtySave.attach({container:templateBox,button:saveTemplateButton,mode:'edit',errorElement:templateStatus,onSave:saveTemplatePref});
                if(tplApi)tplApi.refreshBaseline();
            }else if(saveTemplateButton){
                saveTemplateButton.addEventListener('click',async function(){saveTemplateButton.disabled=true;try{await saveTemplatePref();}catch(error){if(templateStatus){templateStatus.textContent=error.message||'সংরক্ষণ করা যায়নি';templateStatus.style.color='#b42318';}}finally{saveTemplateButton.disabled=false;}});
            }
            try {
                const data=await jsonFetch('/api/hotspot/profiles');
                const profiles=(data.profiles||[]).filter(function(p){return p.name&&String(p.name).toLowerCase()!=='default';});
                select.innerHTML='<option value="">Select a Hotspot profile</option>'+profiles.map(function(p){const validity=p.validityLabel||((p.validityValue&&p.validityUnit)?p.validityValue+' '+p.validityUnit:'Profile configured validity');const price=Number(p.price||0);return '<option value="'+escapeHtml(p.name)+'" data-validity="'+escapeHtml(validity)+'" data-price="'+price+'">'+escapeHtml(p.name)+' — ৳'+price+' ('+escapeHtml(validity)+')</option>';}).join('');
                if(!profiles.length) select.innerHTML='<option value="">No saved panel profiles found</option>';if(data.routerAvailable===false&&status)status.innerHTML='<div class="alert alert-warning mb-0">MikroTik is offline — showing saved panel profiles.</div>';
                const updateValidityLabel=function(){const selected=select.options[select.selectedIndex];const label=document.getElementById('voucherProfileValidity');if(label)label.textContent=selected&&selected.value?'Profile validity: '+(selected.dataset.validity||'Configured on the selected profile'):'Validity will come from the selected profile.';};
                select.addEventListener('change',updateValidityLabel);updateValidityLabel();
            } catch(error) {
                if(select) select.innerHTML='<option value="">Could not load profiles</option>';
                if(status)status.innerHTML='<div class="alert alert-danger mb-0">'+escapeHtml(error.message||'Failed to load Hotspot profiles.')+'</div>';
            }
            if(form)form.addEventListener('submit',generateVoucherBatch);
            await loadUnusedVoucherBatches();
        }

        async function loadUnusedVoucherBatches(){
            const target=document.getElementById('unusedVoucherBatches');if(!target)return;
            try{
                const data=await jsonFetch('/api/hotspot/vouchers/batches');
                const batches=Array.isArray(data.batches)?data.batches:[];
                if(!batches.length){target.innerHTML='<div class="text-center py-4 text-muted">No unused batches. Newly generated batches will be saved here automatically.</div>';return;}
                target.innerHTML='<div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead><tr><th>Generated</th><th>Batch ID</th><th>Profile</th><th>Unused</th><th>Price</th><th>Action</th></tr></thead><tbody>'+batches.map(function(b){
                    const date=b.created_at?new Date(b.created_at).toLocaleString('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
                    return '<tr><td>'+escapeHtml(date)+'</td><td><code>'+escapeHtml(String(b.batch_id||'').slice(0,8))+'</code></td><td>'+escapeHtml(b.profile||'—')+'</td><td><span class="badge bg-success">'+escapeHtml(b.unused_count||0)+'</span></td><td>৳'+escapeHtml(Number(b.price||0).toFixed(2))+'</td><td><button type="button" class="btn btn-outline-success btn-sm" data-batch-id="'+escapeHtml(b.batch_id||'')+'" onclick="window.openSavedVoucherBatch(this.dataset.batchId)"><i class="bi bi-printer me-1"></i>Re-open / Print</button></td></tr>';
                }).join('')+'</tbody></table></div>';
            }catch(error){target.innerHTML='<div class="alert alert-warning mb-0">Could not load saved voucher batches: '+escapeHtml(error.message||'Request failed')+'</div>';}
        }

        window.openSavedVoucherBatch=async function(batchId){
            const status=document.getElementById('voucherGeneratorStatus');
            try{
                const data=await jsonFetch('/api/hotspot/vouchers/batches/'+encodeURIComponent(batchId));
                const vouchers=Array.isArray(data.vouchers)?data.vouchers:[];
                if(!vouchers.length)throw new Error('This batch has no unused vouchers left to print.');
                renderVoucherCards(vouchers);
                safeSetText('voucherBatchCount',vouchers.length);
                if(status)status.innerHTML='<div class="alert alert-success mb-0">Loaded '+vouchers.length+' unused voucher(s) from saved batch '+escapeHtml(String(batchId).slice(0,8))+'.</div>';
                document.getElementById('voucherPrintArea')?.scrollIntoView({behavior:'smooth',block:'start'});
            }catch(error){if(status)status.innerHTML='<div class="alert alert-warning mb-0">'+escapeHtml(error.message||'Could not open saved batch.')+'</div>';}
        };

        async function generateVoucherBatch(event) {
            event.preventDefault();
            const btn=event.submitter||document.querySelector('#voucherGeneratorForm button[type="submit"]');
            const status=document.getElementById('voucherGeneratorStatus');
            if(btn){btn.disabled=true;btn.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span> Generating...';}
            if(status)status.replaceChildren();
            try {
                const payload={quantity:Number(document.getElementById('voucherQuantity').value),profile:document.getElementById('voucherProfile').value,price:Number(document.getElementById('voucherProfile').selectedOptions[0]?.dataset.price||0),userPrefix:document.getElementById('voucherPrefix').value.trim(),charLength:Number(document.getElementById('voucherCharLength').value)};
                const data=await jsonFetch('/api/hotspot/vouchers/generate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),timeout:120000});
                if(!data||data.success===false)throw new Error(data&&(data.error||data.message)||'Voucher generation failed.');
                renderVoucherCards(data.vouchers||[]);
                safeSetText('voucherBatchCount',data.count||0);
                if(status)status.innerHTML='<div class="alert alert-success mb-0">'+escapeHtml(data.message||('Generated '+(data.count||0)+' vouchers.'))+' Batch ID: <code>'+escapeHtml(data.batchId||'')+'</code></div>';
                await loadUnusedVoucherBatches();
            } catch(error) {
                if(status)status.innerHTML='<div class="alert alert-danger mb-0">'+escapeHtml(error.message||'Voucher generation failed.')+'</div>';
                else alert(error.message||'Voucher generation failed.');
            } finally {
                if(btn){btn.disabled=false;btn.innerHTML='<i class="bi bi-magic me-1"></i> <span data-key="generate_batch_vouchers">Generate Batch Vouchers</span>';}
            }
        }

        function printVoucherCards() {
            if(!currentVoucherBatch.length){alert(hotspotTitle('generate_first'));return;}
            document.body.classList.add('hotspot-printing');
            setTimeout(function(){window.print();},50);
            setTimeout(function(){document.body.classList.remove('hotspot-printing');},1000);
        }


        const _existingUpdateLanguage = updateLanguage;
        updateLanguage = function(lang) {
            _existingUpdateLanguage(lang);
            if(currentHotspotTitleKey && translations[lang]?.[currentHotspotTitleKey]) {
                setPageTitleSafe(translations[lang][currentHotspotTitleKey]);
            }
        };

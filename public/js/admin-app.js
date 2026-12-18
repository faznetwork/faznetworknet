/* Extracted from views/admin.ejs inline scripts. Recovery block kept first so it registers even if the main bundle throws. */

// Independent recovery script: this must remain a separate script block so a
    // runtime exception in the large admin bundle cannot prevent overlay cleanup.
    (function adminClickabilityRecovery() {
        'use strict';
        function recoverAdminClickability() {
            try {
                const modalOpen = document.querySelector('.modal.show, .modal.showing');
                const offcanvasOpen = document.querySelector('.offcanvas.show, .offcanvas.showing');
                if (!modalOpen && !offcanvasOpen) {
                    document.querySelectorAll('.modal-backdrop, .offcanvas-backdrop').forEach(function (el) {
                        el.remove();
                    });
                    if (document.body) {
                        document.body.classList.remove('modal-open', 'offcanvas-open');
                        document.body.style.removeProperty('overflow');
                        document.body.style.removeProperty('padding-right');
                    }
                }

                const sidebar = document.getElementById('sidebar');
                const sidebarBackdrop = document.getElementById('sidebarBackdrop');
                const mobileSidebarOpen = Boolean(sidebar && sidebar.classList.contains('show') && window.innerWidth < 768);
                if (sidebarBackdrop && !mobileSidebarOpen) sidebarBackdrop.classList.remove('show');
                if (document.body && !mobileSidebarOpen) {
                    document.body.classList.remove('sidebar-open');
                    document.body.style.pointerEvents = 'auto';
                }
            } catch (error) {
                console.warn('[Admin Clickability Recovery] Overlay recovery failed:', error);
            }
        }

        function startRecovery() {
            recoverAdminClickability();
            if (document.body && !window.__fazAdminClickabilityRecoveryObserver) {
                window.__fazAdminClickabilityRecoveryObserver = new MutationObserver(function () {
                    // Avoid racing Bootstrap while it creates/removes modal backdrops.
                    window.setTimeout(function () {
                        try { recoverAdminClickability(); }
                        catch (error) { console.error('[Admin Clickability Recovery] Cleanup failed:', error); }
                    }, 120);
                });
                window.__fazAdminClickabilityRecoveryObserver.observe(document.body, { childList: true, subtree: true });
            }
        }

        window.addEventListener('error', function (event) {
            console.error('[Admin Runtime Recovery] Client-side error detected:', event.error || event.message || 'Unknown error');
            recoverAdminClickability();
        });
        window.addEventListener('unhandledrejection', function (event) {
            console.error('[Admin Runtime Recovery] Unhandled promise rejection:', event.reason || 'Unknown rejection');
            recoverAdminClickability();
        });

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', startRecovery, { once: true });
        } else {
            startRecovery();
        }
    })();

// Phase 4A: dictionaries now live in /locales/en.json and /locales/bn.json,
        // loaded by /js/i18n.js. `translations` is the same object the helper
        // populates, so every existing translations[lang][key] reader keeps working.
        const translations = (window.FazI18n && window.FazI18n.dictionaries) || { en: {}, bn: {} };
        // Shared i18n helper for dynamic pages (MikroTik, IPAM, ...). Must stay
        // at this scope: defining it inside one loader breaks other loaders.
        window.mt = window.mt || ((key, fallback) => { const lang = localStorage.getItem('faz_preferred_lang') || 'en'; const dict = (translations && (translations[lang] || translations.en)) || {}; return dict[key] || fallback; });
        const mt = window.mt;


        function emergencyUiUnfreeze() {
            document.querySelectorAll('.modal-backdrop, .offcanvas-backdrop').forEach(function(el) { el.remove(); });
            document.body.classList.remove('modal-open');
            document.body.style.overflow = '';
            document.body.style.paddingRight = '';
            document.body.style.pointerEvents = 'auto';
        }

        // Heal stale invisible Bootstrap backdrops that can intercept sidebar clicks.
        // Only clean overlays when no modal/offcanvas is actually open.
        function recoverStaleNavigationOverlay() {
            if (document.querySelector('.modal.show, .offcanvas.show, .offcanvas.showing')) return;
            const stale = document.querySelectorAll('.modal-backdrop, .offcanvas-backdrop');
            if (!stale.length) return;
            stale.forEach(function (el) { el.remove(); });
            if (document.body) {
                document.body.classList.remove('modal-open', 'offcanvas-open');
                document.body.style.removeProperty('overflow');
                document.body.style.removeProperty('padding-right');
                document.body.style.pointerEvents = 'auto';
            }
        }

        function purgeStuckBackdrops() {
            document.querySelectorAll('.modal-backdrop').forEach(function(el) { el.remove(); });
            document.querySelectorAll('.offcanvas-backdrop').forEach(function(el) { el.remove(); });
            document.querySelectorAll('.sidebar-backdrop:not(#sidebarBackdrop)').forEach(function(el) { el.classList.remove('show'); el.remove(); });
            document.querySelectorAll('.offcanvas.show, .offcanvas.showing, .offcanvas.hiding').forEach(function(el) {
                el.classList.remove('show', 'showing', 'hiding');
                el.setAttribute('aria-hidden', 'true');
            });
            if (document.body) {
                document.body.classList.remove('modal-open', 'offcanvas-open', 'sidebar-open');
                document.body.style.overflow = '';
                document.body.style.paddingRight = '';
                document.body.removeAttribute('data-bs-overflow');
                document.body.removeAttribute('data-bs-padding-right');
            }
            var sidebar = document.getElementById('sidebar');
            if (sidebar && window.innerWidth < 768) sidebar.classList.remove('show');
            var sidebarButton = document.getElementById('mobileSidebarToggle');
            if (sidebarButton) sidebarButton.setAttribute('aria-expanded', 'false');
            document.body.style.pointerEvents = 'auto';
        }

        window.navigateToCustomerProfile = function(customerId){
            const id=String(customerId||'').trim();
            if(!id)return;
            purgeStuckBackdrops();
            const target='/admin/customers/'+encodeURIComponent(id);
            if(window.location.pathname===target)return;
            // Normal navigation (never replace): browser Back must return to
            // the originating list, with return state saved first.
            if(window.FazAdminReturn)window.FazAdminReturn.saveCurrent();
            window.location.href=target;
        };

        // Bootstrap should remove these itself; this observer handles orphaned backdrops
        // left behind by interrupted modal transitions, without polling RouterOS or APIs.
        if (!window.__sidebarOverlayRecoveryBound) {
            window.__sidebarOverlayRecoveryBound = true;
            const overlayObserver = new MutationObserver(function () {
                // Bootstrap inserts the backdrop before the modal's .show class is applied.
                // Defer recovery so we never remove a valid backdrop mid-transition.
                window.setTimeout(function () {
                    try { recoverStaleNavigationOverlay(); }
                    catch (error) { console.error('[Admin Overlay Recovery] Cleanup failed:', error); }
                }, 120);
            });
            overlayObserver.observe(document.body, { childList: true, subtree: true });
            document.addEventListener('hidden.bs.modal', function () {
                window.setTimeout(recoverStaleNavigationOverlay, 80);
            }, true);
            document.addEventListener('hidden.bs.offcanvas', function () {
                window.setTimeout(recoverStaleNavigationOverlay, 80);
            }, true);
        }

        function syncMobileSidebarState(){
            const sidebar=document.getElementById('sidebar'),backdrop=document.getElementById('sidebarBackdrop'),button=document.getElementById('mobileSidebarToggle');
            const isMobile=window.innerWidth<=768;
            const open=isMobile?Boolean(sidebar&&sidebar.classList.contains('show')):!document.documentElement.classList.contains('admin-sidebar-collapsed');
            if(backdrop)backdrop.classList.toggle('show',isMobile&&open);
            document.body.classList.toggle('sidebar-open',isMobile&&open);
            if(button){button.setAttribute('aria-expanded',open?'true':'false');const label=isMobile?(open?'Close navigation':'Open navigation'):(open?'Collapse navigation':'Expand navigation');button.setAttribute('aria-label',label);button.setAttribute('title',label);}
        }
        function closeSidebarMobile(){purgeStuckBackdrops();const sidebar=document.getElementById('sidebar');if(sidebar)sidebar.classList.remove('show');const backdrop=document.getElementById('sidebarBackdrop');if(backdrop)backdrop.classList.remove('show');if(document.body)document.body.classList.remove('sidebar-open');syncMobileSidebarState();}
        function toggleSidebar(){
            const sidebar=document.getElementById('sidebar');if(!sidebar)return;
            if(window.innerWidth<=768){sidebar.classList.toggle('show');syncMobileSidebarState();return;}
            const root=document.documentElement,collapsed=root.classList.toggle('admin-sidebar-collapsed');
            try{localStorage.setItem('fazAdminSidebarCollapsed:v1',collapsed?'1':'0');}catch(_){}
            syncMobileSidebarState();
        }
        function restoreActiveSidebarMenu(){
            const currentPath=window.location.pathname.replace(/\/$/,'')||'/';
            const links=Array.from(document.querySelectorAll('#sidebar a[href]'));
            links.forEach(link=>{link.classList.remove('active');link.removeAttribute('aria-current');});
            const matches=links.filter(link=>{try{const url=new URL(link.getAttribute('href'),window.location.origin);return url.origin===window.location.origin&&url.pathname.replace(/\/$/,'')===currentPath&&!/^javascript:/i.test(link.getAttribute('href')||'');}catch(_){return false;}});
            matches.forEach(link=>{
                link.classList.add('active');link.setAttribute('aria-current','page');
                let submenu=link.closest('ul.submenu');
                while(submenu){
                    submenu.classList.add('show');
                    const parentToggle=submenu.previousElementSibling;
                    if(parentToggle&&parentToggle.matches('button.dropdown-toggle')){
                        parentToggle.setAttribute('aria-expanded','true');
                        const arrow=parentToggle.querySelector('.arrow-icon');
                        if(arrow){arrow.classList.add('bi-chevron-up');arrow.classList.remove('bi-chevron-down');}
                    }
                    submenu=submenu.parentElement?submenu.parentElement.closest('ul.submenu'):null;
                }
            });
        }
        restoreActiveSidebarMenu();
        syncMobileSidebarState();
        document.documentElement.classList.remove('admin-route-restoring');

        document.addEventListener('click', function(event) {
            if (window.innerWidth >= 768) return;
            const sidebar = document.getElementById('sidebar');
            if (!sidebar || !sidebar.classList.contains('show')) return;
            const link = event.target.closest('#sidebar .submenu a, #sidebar .sidebar-menu > .menu-item > a');
            if (!link) return;
            // Inline handlers execute before this bubbling listener. Keep them intact,
            // prevent the javascript:void(0) pseudo-navigation, then close the drawer.
            if ((link.getAttribute('href') || '').trim().toLowerCase().startsWith('javascript:')) {
                event.preventDefault();
            }
            closeSidebarMobile();
        });
        window.addEventListener('resize',function(){if(window.innerWidth>=768){closeSidebarMobile();purgeStuckBackdrops();}else{syncMobileSidebarState();}});

        const viewTitles = {
            dashboard: 'Main Dashboard',
        'hotspot-dashboard': 'Hotspot Dashboard',
            'add-customer': 'Add New Customer',
            'all-customer': 'All Customer (PPPoE)',
            payments: 'All Payments',
            'general-settings': 'General Settings',
            'package-change-requests': 'Package Change Requests',
            'mac-reset-requests': 'MAC Reset Requests',
        };

        let currentIpPoolEdit = null; let ipPoolCache = {};

        function ipPoolDefaultModalHtml() {
            return '<div class="modal fade ip-pool-modal" id="ipPoolModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content border-0"><div class="modal-header"><div><h5 class="modal-title fw-bold" id="ipPoolModalTitle">Add IP Pool</h5><small class="text-muted">MikroTik /ip/pool configuration</small></div><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><form id="ipPoolForm"><div class="modal-body"><input id="ipPoolMikrotikId" type="hidden"><div class="row g-3"><div class="col-md-6"><label class="form-label">Pool Name <span class="text-danger">*</span></label><input id="ipPoolName" class="form-control" required maxlength="100" placeholder="100 mbps"></div><div class="col-md-6"><label class="form-label">Subnet (CIDR)</label><input id="ipPoolSubnet" class="form-control font-monospace" maxlength="50" placeholder="10.0.0.1/24"></div><div class="col-md-6"><label class="form-label">Local Address / Gateway <span class="text-danger">*</span></label><input id="ipPoolLocalAddress" class="form-control font-monospace" required placeholder="10.0.0.1"></div><div class="col-md-6"><label class="form-label">Pool Range (Usable Range) <span class="text-danger">*</span></label><input id="ipPoolRanges" class="form-control font-monospace" required maxlength="1000" placeholder="10.0.0.2-10.0.0.254"></div><div class="col-12"><label class="form-label">Next Pool <span class="text-muted fw-normal">(Optional)</span></label><select id="ipPoolNext" class="form-select"><option value="none">None</option></select><div id="ipPoolFormHint" class="form-text mt-2"><i class="bi bi-magic me-1"></i>Enter a CIDR such as <span class="font-monospace">10.0.0.1/24</span> to auto-fill the gateway and usable range.</div></div><div class="col-12"><div class="border rounded p-3"><div class="form-check form-switch m-0 d-flex align-items-center gap-2"><input class="form-check-input" type="checkbox" id="ipPoolStaticMode"><label class="form-check-label fw-semibold" for="ipPoolStaticMode">Static IP Mode (Auto-assign &amp; Sync Pool)</label></div><div class="form-text mt-2"><strong>ON + Save:</strong> auto-assign for new/updated customers in this pool AND assign/verify static IPs on MikroTik for existing eligible customers in this pool.<br><strong>OFF + Save:</strong> disable auto-assign AND clear static IPs on MikroTik (back to Dynamic) for customers in this pool.</div><div id="ipPoolStaticResult" class="small mt-2 d-none" role="status" aria-live="polite"></div></div></div></div></div><div class="modal-footer"><button type="button" class="btn btn-light border" data-bs-dismiss="modal">Cancel</button><button id="ipPoolSaveBtn" type="submit" class="btn btn-primary px-4 ip-pool-save"><i class="bi bi-check2-circle me-1"></i>Save IP Pool</button></div></form></div></div></div>';
        }

        let ipPoolDirtyApi=null;
        function ensureIpPoolModal() {
            let modal=document.getElementById('ipPoolModal');
            if(!modal){
                document.body.insertAdjacentHTML('beforeend',ipPoolDefaultModalHtml());
                modal=document.getElementById('ipPoolModal');
                const ipForm=document.getElementById('ipPoolForm'),ipBtn=document.getElementById('ipPoolSaveBtn');
                if(window.FazDirtySave&&ipForm&&ipBtn){
                    ipPoolDirtyApi=window.FazDirtySave.attach({container:ipForm,button:ipBtn,mode:'create',createLabel:ipBtn.innerHTML,onSave:()=>saveIpPool()});
                }else{
                    ipForm.addEventListener('submit',saveIpPool);
                }
                document.getElementById('ipPoolSubnet').addEventListener('input',autoFillIpPoolFromSubnet);
            }
            return modal;
        }

        function ipv4Number(value){
            const parts=String(value||'').trim().split('.');
            if(parts.length!==4||parts.some(p=>!/^\d{1,3}$/.test(p)||Number(p)>255))return null;
            return parts.reduce((n,p)=>n*256+Number(p),0);
        }
        function ipv4Text(value){
            const n=Number(value); if(!Number.isInteger(n)||n<0||n>4294967295)return '';
            return [24,16,8,0].map(s=>(n>>>s)&255).join('.');
        }
        function cidrInfo(value){
            const m=String(value||'').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
            if(!m)return null;
            const ip=ipv4Number(m[1]),prefix=Number(m[2]);
            if(ip===null||prefix<0||prefix>32)return null;
            const mask=prefix===0?0:(0xffffffff<<(32-prefix))>>>0;
            const network=(ip&mask)>>>0,size=2**(32-prefix),broadcast=network+size-1;
            return {local:ipv4Text(network+1),range:prefix<=30?ipv4Text(network+1)+'-'+ipv4Text(broadcast-1):''};
        }
        function autoFillIpPoolFromSubnet(){
            const subnet=document.getElementById('ipPoolSubnet')?.value||'',info=cidrInfo(subnet);
            if(!info)return;
            const local=document.getElementById('ipPoolLocalAddress'),range=document.getElementById('ipPoolRanges');
            if(local&&!local.value.trim())local.value=info.local;
            if(range&&!range.value.trim()&&info.range)range.value=info.range;
        }

        async function populateIpPoolNextOptions(selectedName){
            const select=document.getElementById('ipPoolNext'); if(!select)return;
            try{
                const response=await jsonFetch('/api/ip-pools'),pools=Array.isArray(response)?response:(response.pools||[]);
                const current=String(selectedName||'').toLowerCase();
                select.innerHTML='<option value="none">None</option>'+pools.filter(p=>String(p.name||'').toLowerCase()!==current).map(p=>'<option value="'+escapeHtml(p.name)+'">'+escapeHtml(p.name)+'</option>').join('');
            }catch(_){select.innerHTML='<option value="none">None</option>';}
        }

        async function openIpPoolModal(pool) {
            purgeStuckBackdrops(); currentIpPoolEdit=pool||null;
            const modal=ensureIpPoolModal();
            document.getElementById('ipPoolModalTitle').textContent=pool?'Edit IP Pool':'Add IP Pool';
            document.getElementById('ipPoolMikrotikId').value=pool?.id||'';
            document.getElementById('ipPoolName').value=pool?.name||'';
            document.getElementById('ipPoolSubnet').value=pool?.subnet||'';
            document.getElementById('ipPoolLocalAddress').value=pool?.localAddress||'';
            document.getElementById('ipPoolRanges').value=pool?.ranges||'';
            await populateIpPoolNextOptions(pool?.name||'');
            document.getElementById('ipPoolNext').value=pool?.nextPool||'none';
            const staticToggle=document.getElementById('ipPoolStaticMode'); if(staticToggle)staticToggle.checked=pool?.auto_assign_static_ip===true;
            const staticResult=document.getElementById('ipPoolStaticResult'); if(staticResult){staticResult.textContent='';staticResult.className='small mt-2 d-none';}
            if(!pool?.subnet)autoFillIpPoolFromSubnet();
            if(ipPoolDirtyApi){
                ipPoolDirtyApi.setMode(pool?'edit':'create','<i class="bi bi-save me-1"></i>Save IP Pool');
                ipPoolDirtyApi.refreshBaseline();
            }
            bootstrap.Modal.getOrCreateInstance(modal).show();
        }
        function openAddIpPoolModal(){openIpPoolModal();}

        async function saveIpPool(event){
            if(event)event.preventDefault();
            const button=document.getElementById('ipPoolSaveBtn'); if(!button)return;
            const helperOwned=Boolean(button.dataset?.fazDirtySave);
            const oldHtml=button.innerHTML; if(!helperOwned){button.disabled=true; button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving...';}
            try{
                const payload={
                    originalName:(currentIpPoolEdit?.name||document.getElementById('ipPoolName').value).trim(),
                    name:document.getElementById('ipPoolName').value.trim(),
                    subnet:document.getElementById('ipPoolSubnet').value.trim(),
                    localAddress:document.getElementById('ipPoolLocalAddress').value.trim(),
                    ranges:document.getElementById('ipPoolRanges').value.trim(),
                    nextPool:document.getElementById('ipPoolNext').value||'none',
                    auto_assign_static_ip:document.getElementById('ipPoolStaticMode')?.checked===true
                };
                if(!payload.name||!payload.localAddress||!payload.ranges)throw new Error('Pool Name, Local Address and Pool Range are required.');
                const endpoint=currentIpPoolEdit?'/api/ip-pools/update':'/api/ip-pools/save';
                const res=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                const data=await res.json().catch(()=>({}));
                if(!res.ok||!data.success){throw new Error(data.message||res.statusText||'Server error');}
                const sr=document.getElementById('ipPoolStaticResult'); if(sr&&data.staticSync){sr.textContent=data.message||'';sr.className='small mt-2 '+(data.staticSync.failed>0?'text-warning fw-semibold':'text-success fw-semibold');}
                alert(data.message||'IP Pool saved and synchronized with MikroTik.');
                const modal=bootstrap.Modal.getInstance(document.getElementById('ipPoolModal')); if(modal)modal.hide();
                purgeStuckBackdrops(); currentIpPoolEdit=null; await loadIpPools();
            }catch(error){
                if(helperOwned)throw error;
                alert('Operation Failed: '+(error?.message||'Network error while saving IP Pool'));
            }finally{if(!helperOwned){button.disabled=false;button.innerHTML=oldHtml;}}
        }

        async function syncIpPoolsFromMikrotik(){
            const button=document.getElementById('syncIpPoolBtn');
            const run=async()=>{
                try{const result=await window.jsonFetchStrict('/api/ip-pools/sync',{method:'POST',timeout:120000});if(result&&result.message)alert(result.message);await loadIpPools();}
                catch(error){alert(error.message||'Failed to sync IP pools from MikroTik.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'});
            return run();
        }

        async function syncIpPoolsToMikrotik(){
            const button=document.getElementById('pushIpPoolBtn');
            const run=async()=>{
                try{const result=await window.jsonFetchStrict('/api/ip-pools/sync-to-mikrotik',{method:'POST',timeout:120000});alert(result.message||'IP pools synchronized from panel to MikroTik.');await loadIpPools();}
                catch(error){alert(error.message||'Failed to sync IP pools from panel to MikroTik.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'});
            return run();
        }

        async function deleteIpPool(id,name){
            const poolName=String(name||id||'').trim();
            if(!poolName||!confirm('Permanently delete IP Pool "'+poolName+'"? It will be removed from the panel database and from MikroTik if it exists there.'))return;
            const button=Array.from(document.querySelectorAll('.delete-pool-btn')).find(el=>String(el.dataset.name||'')===poolName);
            const run=async()=>{
                try{
                    const result=window.assertJsonOk(await jsonFetch('/api/ip-pools/'+encodeURIComponent(poolName),{method:'DELETE',timeout:120000}));
                    await loadIpPools();
                    if(typeof showCustomerActionToast==='function')showCustomerActionToast(result.message||'IP pool deleted.');
                }catch(error){alert(error.message||'IP pool deletion failed.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:''});
            return run();
        }

        function initIpPoolActionHandlers(){
            if(window.__ipPoolActionHandlersReady)return;
            window.__ipPoolActionHandlersReady=true;
            document.addEventListener('click',function(event){
                const editButton=event.target.closest('.edit-pool-btn');
                if(editButton){event.preventDefault();openIpPoolModal(ipPoolCache[String(editButton.dataset.name).toLowerCase()]||{name:editButton.dataset.name||'',ranges:editButton.dataset.ranges||'',subnet:editButton.dataset.subnet||'',localAddress:editButton.dataset.localAddress||'',nextPool:editButton.dataset.next||'none'});return;}
                const deleteButton=event.target.closest('.delete-pool-btn');
                if(deleteButton){event.preventDefault();deleteIpPool('',deleteButton.dataset.name||'');}
            });
        }
        initIpPoolActionHandlers();


        window.loadDevices = loadDevices;
        async function loadDevices(){
            purgeStuckBackdrops();
            currentCustomerTitleKey = '';
            currentPaymentTitleKey = '';
            const esc = escapeHtml;
            setPageTitleSafe(mt('mikrotik_management', 'MikroTik Management'));
            hideAdminViews();
            removeHotspotView();

            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            dynamic.innerHTML = '<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>' + esc(mt('mikrotik_loading', 'Loading saved MikroTik gateways…')) + '</div></section>';

            try {
                const routerResponse = await jsonFetch('/api/mikrotik/devices');
                if (routerResponse.success === false) {
                    throw new Error(routerResponse.message || mt('mikrotik_load_failed', 'Saved MikroTik routers could not be loaded.'));
                }

                const savedRouters = Array.isArray(routerResponse.devices) ? routerResponse.devices : [];
                const isActive = router => router.is_active === true || String(router.is_active).toLowerCase() === 'true';

                const routerRows = savedRouters.map(router => {
                    const active = isActive(router);
                    const savedStatus = String(router.status || '').toLowerCase();
                    const statusLabel = savedStatus === 'online' ? mt('mikrotik_last_online', 'Last check: Online') : savedStatus === 'auth_failed' ? mt('mikrotik_auth_failed', 'Auth failed') : savedStatus === 'offline' ? mt('mikrotik_unreachable', 'Unreachable') : mt('mikrotik_not_tested', 'Not tested');
                    const statusClass = savedStatus === 'online' ? 'text-bg-success' : savedStatus === 'auth_failed' ? 'text-bg-warning' : savedStatus === 'offline' ? 'text-bg-danger' : 'text-bg-secondary';
                    const stateBadge = active
                        ? '<span class="badge rounded-pill text-bg-success"><i class="bi bi-broadcast-pin me-1"></i>' + esc(mt('mikrotik_primary', 'Primary')) + '</span>'
                        : '<span class="badge rounded-pill text-bg-secondary"><i class="bi bi-hdd-network me-1"></i>' + esc(mt('mikrotik_standby', 'Standby')) + '</span>';
                    const activateAction = active
                        ? '<button type="button" class="btn btn-sm btn-outline-success" disabled aria-label="This router is the active gateway"><i class="bi bi-check-circle-fill me-1"></i>' + esc(mt('mikrotik_primary', 'Primary')) + '</button>'
                        : '<button type="button" class="btn btn-sm btn-success" data-router-activate="' + esc(router.id) + '"><i class="bi bi-arrow-left-right me-1"></i>' + esc(mt('mikrotik_activate', 'Activate')) + '</button>';
                    const deleteAction = active
                        ? '<button type="button" class="btn btn-sm btn-outline-danger" data-router-delete="' + esc(router.id) + '" disabled title="Activate another router or deactivate this gateway first" aria-label="Cannot delete active gateway"><i class="bi bi-trash3 me-1"></i>' + esc(mt('mikrotik_delete', 'Delete')) + '</button>'
                        : '<button type="button" class="btn btn-sm btn-outline-danger" data-router-delete="' + esc(router.id) + '"><i class="bi bi-trash3 me-1"></i>' + esc(mt('mikrotik_delete', 'Delete')) + '</button>';
                    return '<tr>' +
                        '<td><div class="d-flex align-items-center gap-2"><span class="rounded-circle bg-success-subtle text-success d-inline-flex align-items-center justify-content-center" style="width:2.25rem;height:2.25rem"><i class="bi bi-router-fill"></i></span><div><strong>' + esc(router.router_name) + '</strong><div class="small text-muted">' + esc(router.identity || 'MikroTik') + (router.board_model ? ' · ' + esc(router.board_model) : '') + '</div></div></div></td>' +
                        '<td><code class="d-inline-block px-2 py-1 rounded bg-light text-dark">' + esc(router.host) + ':' + esc(router.api_port) + '</code><div class="small text-muted mt-1">' + esc(router.api_type || 'native_api') + '</div></td>' +
                        '<td>' + stateBadge + '</td>' +
                        '<td><span data-router-status class="badge rounded-pill ' + statusClass + '">' + esc(statusLabel) + '</span></td>' +
                        '<td><div class="d-flex flex-wrap justify-content-end gap-1"><button type="button" class="btn btn-sm btn-outline-success" data-router-discover="' + esc(router.id) + '" title="Open Digital Network Flow & A-to-Z Router Discovery"><i class="bi bi-diagram-3 me-1"></i><span data-key="mikrotik_discovery">Discovery</span></button><button type="button" class="btn btn-sm btn-outline-dark" data-router-backups="' + esc(router.id) + '" title="View & download encrypted .rsc backups"><i class="bi bi-cloud-download me-1"></i>' + esc(mt('mikrotik_backups', 'Backups')) + '</button><button type="button" class="btn btn-sm btn-outline-primary" data-router-test="' + esc(router.id) + '" aria-busy="false"><i class="bi bi-plug me-1"></i>' + esc(mt('mikrotik_test', 'Test')) + '</button>' + activateAction + '<button type="button" class="btn btn-sm btn-outline-secondary" data-router-edit="' + esc(router.id) + '"><i class="bi bi-pencil-square me-1"></i>' + esc(mt('mikrotik_edit', 'Edit')) + '</button>' + deleteAction + '</div></td>' +
                        '</tr>';
                }).join('');



                dynamic.innerHTML =
                    '<section class="admin-view p-3">' +
                        '<div class="d-flex flex-wrap align-items-center gap-2 mb-3">' +
                            '<div class="me-auto"><div class="small text-success fw-bold">' + esc(mt('mikrotik_core_ops', 'CORE SYSTEM / NETWORK OPERATIONS')) + '</div><h3 class="mb-1">' + esc(mt('mikrotik_management', 'MikroTik Management')) + '</h3><div class="text-muted">' + esc(mt('mikrotik_manage_sub', 'Manage saved RouterOS connections and the single active core gateway.')) + '</div></div>' +
                            '<button class="btn btn-success" id="devicesAddBtn" type="button"><i class="bi bi-router me-1"></i>' + esc(mt('mikrotik_add_router', 'Add Router')) + '</button>' +
                        '</div>' +
                        '<div class="row g-3 mb-3" aria-label="MikroTik gateway summary">' +
                            '<div class="col-12 col-md-4"><article class="card border-0 shadow-sm h-100"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-primary-subtle text-primary p-3"><i class="bi bi-hdd-network fs-4"></i></div><div><div class="small text-muted">' + esc(mt('mikrotik_saved_routers', 'Saved routers')) + '</div><div class="h4 fw-bold mb-0">' + savedRouters.length + '</div><div class="small text-muted">' + esc(mt('mikrotik_configured_gateways', 'Configured RouterOS gateways')) + '</div></div></div></article></div>' +
                            '<div class="col-12 col-md-4"><article class="card border-0 shadow-sm h-100"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-success-subtle text-success p-3"><i class="bi bi-router fs-4"></i></div><div class="text-truncate"><div class="small text-muted">' + esc(mt('mikrotik_active_gateway', 'Active gateway')) + '</div><div class="fs-6 fw-bold text-truncate">' + esc(savedRouters.find(isActive)?.router_name || mt('mikrotik_not_selected', 'Not selected')) + '</div><div class="small text-muted">' + esc(mt('mikrotik_primary_route', 'Primary route')) + '</div></div></div></article></div>' +
                            '<div class="col-12 col-md-4"><article class="card border-0 shadow-sm h-100"><div class="card-body d-flex align-items-center gap-3"><div class="rounded-3 bg-warning-subtle text-warning-emphasis p-3"><i class="bi bi-arrow-left-right fs-4"></i></div><div><div class="small text-muted">' + esc(mt('mikrotik_standby_routers', 'Standby routers')) + '</div><div class="h4 fw-bold mb-0">' + savedRouters.filter(router => !isActive(router)).length + '</div><div class="small text-muted">' + esc(mt('mikrotik_failover', 'Available for failover')) + '</div></div></div></article></div>' +
                        '</div>' +
                        '<div class="card border-0 shadow-sm mb-3">' +
                            '<div class="card-header bg-white py-3 d-flex flex-wrap align-items-center gap-2"><strong>' + esc(mt('mikrotik_saved_gateways', 'Saved MikroTik Gateways')) + '</strong><span class="small text-muted ms-auto">' + esc(mt('mikrotik_one_active_note', 'Exactly one router should be Active.')) + ' Click <strong>Discovery</strong> on any router for its Digital Network Flow &amp; A-to-Z inspection.</span></div>' +
                            '<div id="routerLifecycleFeedback" class="px-3 pt-3" role="status" aria-live="polite"></div>' +
                            '<div class="table-responsive"><table class="table table-hover align-middle mb-0" style="min-width: 860px"><colgroup><col style="width:24%"><col style="width:19%"><col style="width:11%"><col style="width:14%"><col style="width:32%"></colgroup><thead class="table-light"><tr><th>' + esc(mt('mikrotik_col_router', 'Router & Identity')) + '</th><th>' + esc(mt('mikrotik_col_ip', 'IP & API Port')) + '</th><th>' + esc(mt('mikrotik_col_role', 'Role / Mode')) + '</th><th>' + esc(mt('mikrotik_col_status', 'Connection Status')) + '</th><th class="text-end">' + esc(mt('mikrotik_col_actions', 'Actions')) + '</th></tr></thead><tbody>' +
                                (routerRows || '<tr><td colspan="5" class="text-center text-muted py-5">' + esc(mt('mikrotik_none_saved', 'No saved MikroTik routers. Add a router and complete a successful connection test before saving.')) + '</td></tr>') +
                            '</tbody></table></div>' +
                        '</div>' +
                        '<div id="mikrotikDiscoveryPanel" class="d-none"></div>' +
                        '<div id="mikrotikBackupsPanel" class="d-none mt-3"></div>' +


                    '</section>';

                const lifecyclePanel = dynamic.querySelector('.card.border-0.shadow-sm.mb-3');
                const feedback = dynamic.querySelector('#routerLifecycleFeedback');
                const showFeedback = (message, kind) => {
                    if (!feedback) return;
                    feedback.className = 'px-3 pt-3 small text-' + (kind === 'success' ? 'success' : kind === 'danger' ? 'danger' : 'secondary');
                    feedback.textContent = message || '';
                };

                document.getElementById('devicesAddBtn')?.addEventListener('click', () => {
                    const form = document.getElementById('mikrotikAddRouterForm');
                    if (form) {
                        delete form.dataset.routerId;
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
                                            '<div class="small mb-2"><div class="d-flex justify-content-between"><span>CPU Load</span><strong>' + Number(sys.cpuLoad || 0) + '%</strong></div><div class="progress" style="height:6px"><div class="progress-bar ' + (sys.cpuLoad > 80 ? 'bg-danger' : 'bg-success') + '" style="width:' + Math.min(100, Number(sys.cpuLoad || 0)) + '%"></div></div></div>' +
                                            '<div class="small mb-3"><div class="d-flex justify-content-between"><span>Memory (' + Number(sys.usedMemoryMb || 0) + '/' + Number(sys.totalMemoryMb || 0) + ' MB)</span><strong>' + Number(sys.memoryUsagePercent || 0) + '%</strong></div><div class="progress" style="height:6px"><div class="progress-bar ' + (sys.memoryUsagePercent > 85 ? 'bg-warning' : 'bg-primary') + '" style="width:' + Math.min(100, Number(sys.memoryUsagePercent || 0)) + '%"></div></div></div>' +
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
                        form.elements.router_name.value = router.router_name || '';
                        form.elements.host.value = router.host || '';
                        form.elements.api_port.value = String(router.api_port || '');
                        form.elements.username.value = router.username || '';
                        form.elements.password.value = '';
                        form.elements.password.required = true;
                        form.elements.password.placeholder = 'Re-enter RouterOS API password to verify and save';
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
                            const badge = testButton.closest('tr')?.querySelector('[data-router-status]');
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

                    const backupsBtn = event.target.closest('[data-router-backups]');
                    if (backupsBtn) {
                        const target = savedRouters.find(item => String(item.id) === String(backupsBtn.dataset.routerBackups));
                        if (!target) return;
                        const panel = document.getElementById('mikrotikBackupsPanel');
                        if (!panel) return;
                        const loadRouterBackups = async () => {
                            panel.classList.remove('d-none');
                            panel.innerHTML = '<div class="card border-0 shadow-sm"><div class="card-body py-3 text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>' + esc(mt('mikrotik_backups_loading', 'Loading encrypted .rsc backups for')) + ' <strong>' + esc(target.router_name) + '</strong>…</div></div>';
                            try {
                                const res = await jsonFetch('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/backups');
                                if (!res || res.success === false) throw new Error(res?.message || 'Unable to load backups');
                                const list = Array.isArray(res.backups) ? res.backups : [];
                                panel.innerHTML = '<div class="card border-0 shadow-sm">' +
                                    '<div class="card-header bg-white py-3 d-flex flex-wrap align-items-center gap-2">' +
                                        '<div><strong><i class="bi bi-shield-lock text-success me-1"></i>' + esc(mt('mikrotik_backups_title', 'Encrypted .rsc Config Backups')) + ' — ' + esc(target.router_name) + '</strong><div class="small text-muted">' + esc(mt('mikrotik_backups_sub', 'AES-256-GCM encrypted at rest · Nightly scheduled + manual snapshots')) + '</div></div>' +
                                        '<div class="ms-auto d-flex gap-2">' +
                                            '<button type="button" class="btn btn-sm btn-success" id="mkBackupNowBtn"><i class="bi bi-cloud-arrow-up me-1"></i>' + esc(mt('mikrotik_backup_now', 'Backup Now')) + '</button>' +
                                            '<button type="button" class="btn btn-sm btn-outline-secondary" data-config-history="' + esc(target.id) + '">' + esc(mt('mikrotik_config_history', 'Config History')) + '</button>' +
                                            '<button type="button" class="btn btn-sm btn-outline-secondary" id="mkBackupsCloseBtn">' + esc(mt('mikrotik_close', 'Close')) + '</button>' +
                                        '</div>' +
                                    '</div>' +
                                    '<div id="mkBackupStatusMsg" class="px-3 pt-2 small"></div>' +
                                    '<div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>' + esc(mt('mikrotik_col_time', 'Timestamp')) + '</th><th>' + esc(mt('mikrotik_col_type', 'Type')) + '</th><th>' + esc(mt('mikrotik_col_size', 'Size')) + '</th><th>' + esc(mt('mikrotik_col_status', 'Status')) + '</th><th>SHA-256</th><th>' + esc(mt('mikrotik_col_by', 'By')) + '</th><th class="text-end">' + esc(mt('mikrotik_download', 'Download')) + '</th></tr></thead><tbody>' +
                                    (list.length ? list.map(b => '<tr>' +
                                        '<td class="small">' + esc(b.created_at ? new Date(b.created_at).toLocaleString() : '—') + '</td>' +
                                        '<td><span class="badge ' + (b.backup_type === 'scheduled' ? 'text-bg-info' : 'text-bg-secondary') + '">' + esc(b.backup_type) + '</span></td>' +
                                        '<td class="small">' + esc(fmtBytes(b.size_bytes || 0)) + '</td>' +
                                        '<td><span class="badge ' + (b.status === 'success' ? 'text-bg-success' : 'text-bg-danger') + '">' + esc(b.status) + '</span>' + (b.error_message ? '<div class="small text-danger">' + esc(b.error_message) + '</div>' : '') + '</td>' +
                                        '<td><code class="small">' + esc(b.sha256_hash ? String(b.sha256_hash).slice(0, 12) + '…' : '—') + '</code></td>' +
                                        '<td class="small text-muted">' + esc(b.created_by || '—') + '</td>' +
                                        '<td class="text-end">' + (b.status === 'success' ? '<a class="btn btn-sm btn-outline-primary" href="/api/mikrotik/backups/' + encodeURIComponent(b.id) + '/download"><i class="bi bi-download me-1"></i>Download .rsc</a>' : '<span class="small text-muted">—</span>') + '</td>' +
                                    '</tr>').join('') : '<tr><td colspan="7" class="text-center text-muted py-4">' + esc(mt('mikrotik_no_backups', 'No backups stored yet. Click Backup Now to capture an encrypted .rsc snapshot.')) + '</td></tr>') +
                                    '</tbody></table></div></div>';
                                panel.querySelector('#mkBackupsCloseBtn')?.addEventListener('click', () => panel.classList.add('d-none'));
                                panel.querySelector('#mkBackupNowBtn')?.addEventListener('click', (ev) => {
                                    const btn = ev.currentTarget;
                                    const run = async () => {
                                        const msgEl = panel.querySelector('#mkBackupStatusMsg');
                                        if (msgEl) { msgEl.className = 'px-3 pt-2 small text-muted'; msgEl.textContent = 'Exporting RouterOS .rsc configuration and encrypting…'; }
                                        try {
                                            const r = await window.jsonFetchStrict('/api/mikrotik/devices/' + encodeURIComponent(target.id) + '/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                                            await loadRouterBackups();
                                            const m2 = panel.querySelector('#mkBackupStatusMsg');
                                            if (m2) { m2.className = 'px-3 pt-2 small text-success'; m2.textContent = r.message || mt('mikrotik_backup_created', 'Encrypted .rsc backup created successfully.'); }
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


        // ---- Multi-vendor OLT live actions (Test / Sync / Auto-Match / Bind) ----
        // All calls are non-blocking: failures render inline under the card and never break the page.
        function oltDiagEl(deviceId){return document.getElementById('oltDiag-'+deviceId);}
        function oltSetDiag(deviceId,html,cls){const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 '+(cls||'');el.innerHTML=html;}}
        async function oltTestConnection(deviceId,btn){
            const run=async()=>{
                const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 text-muted';el.textContent='Testing OLT connection…';}
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/test',{method:'POST',timeout:30000});
                    const rows=[];
                    rows.push('<div><strong>'+(d.reachable?'Reachable':'Unreachable')+'</strong>'+(d.authOk!=null?' · Auth: '+(d.authOk?'OK':'failed'):'')+'</div>');
                    if(d.vendor||d.technology)rows.push('<div>'+escapeHtml([d.vendor,d.technology].filter(Boolean).join(' · '))+'</div>');
                    if(d.ponPortsDetected!=null||d.onuCount!=null)rows.push('<div>PON ports detected: '+(d.ponPortsDetected??'—')+' · ONUs: '+(d.onuCount??'—')+'</div>');
                    if(d.note)rows.push('<div class="text-muted">'+escapeHtml(d.note)+'</div>');
                    if(d.error)rows.push('<div class="text-danger">'+escapeHtml(d.error)+'</div>');
                    if(d.checkedAt)rows.push('<div class="text-muted">Checked '+escapeHtml(new Date(d.checkedAt).toLocaleString())+'</div>');
                    oltSetDiag(deviceId,rows.join(''),d.reachable?'text-success':'text-danger');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'OLT test failed.')+'</span>');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});
            return run();
        }
        async function oltSyncOnus(deviceId,btn){
            const run=async()=>{
                const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 text-muted';el.textContent='Syncing ONUs from OLT…';}
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/sync',{method:'POST',timeout:60000});
                    const c=d.counts||{};
                    oltSetDiag(deviceId,'<div>Sync complete: '+Number(d.processed||0)+' processed · '+Number(d.matched||0)+' matched'+(c.unmatched!=null?' · '+Number(c.unmatched)+' unmatched':'')+(d.note?' — '+escapeHtml(d.note):'')+'</div>'+(d.checkedAt?'<div class="text-muted">Checked '+escapeHtml(new Date(d.checkedAt).toLocaleString())+'</div>':''),'text-success');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'ONU sync failed.')+'</span>');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Syncing…'});
            return run();
        }
        // ---- OLT Management Hub (V-SOL Web UI) ----
        function oltHubHost(deviceId){return document.getElementById('oltHub-'+deviceId);}
        function oltHubSet(deviceId,html){const el=oltHubHost(deviceId);if(el)el.innerHTML=html;}
        async function oltHubLoad(deviceId,kind){
            oltHubSet(deviceId,'<div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>');
            try{
                const path=kind==='system'?'system-info':kind==='alarms'?'alarms':'pon-ports';
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                if(kind==='system'){
                    const s=d.systemInfo||{};
                    const cell=(label,value)=>'<div class="col-6 col-md-3"><div class="small text-muted">'+escapeHtml(label)+'</div><strong>'+escapeHtml(value==null||value===''?'—':String(value))+'</strong></div>';
                    oltHubSet(deviceId,'<div class="border rounded p-3"><div class="fw-bold mb-2">'+escapeHtml(mt('olt_system_info','OLT System Info'))+'</div><div class="row g-2">'
                        +cell(mt('olt_cpu','CPU'),s.cpuPercent!=null?s.cpuPercent+'%':null)
                        +cell(mt('olt_memory','Memory'),s.memoryPercent!=null?s.memoryPercent+'%':null)
                        +cell(mt('olt_temperature','Temperature'),s.temperatureC!=null?s.temperatureC+' °C':null)
                        +cell(mt('olt_uptime','Uptime'),s.uptime)
                        +cell(mt('olt_model','Model'),s.model||s.name)
                        +cell(mt('olt_firmware','Firmware'),s.firmwareVersion)
                        +cell(mt('olt_hardware','Hardware'),s.hardwareVersion)
                        +cell(mt('olt_serial','Serial'),s.serialNumber)
                        +'</div></div>');
                }else if(kind==='alarms'){
                    const rows=(d.alarms||[]).slice(0,50);
                    oltHubSet(deviceId,'<div class="border rounded p-3"><div class="fw-bold mb-2">'+escapeHtml(mt('olt_alarms','Alarms'))+'</div>'
                        +(rows.length?'<div class="table-responsive"><table class="table table-sm mb-0"><thead><tr><th>Time</th><th>Type</th><th>Level</th><th>Source</th><th>Message</th></tr></thead><tbody>'
                            +rows.map(a=>'<tr><td class="text-nowrap small">'+escapeHtml(a.time||'—')+'</td><td>'+escapeHtml(a.type||'—')+'</td><td>'+escapeHtml(a.level||'—')+'</td><td>'+escapeHtml(a.source||'—')+'</td><td>'+escapeHtml(a.message||'—')+'</td></tr>').join('')
                            +'</tbody></table></div>':'<div class="text-muted">'+escapeHtml(mt('olt_no_alarms','No alarms reported.'))+'</div>')+'</div>');
                }else{
                    const rows=d.ponPorts||[];
                    oltHubSet(deviceId,'<div class="border rounded p-3"><div class="fw-bold mb-2">'+escapeHtml(mt('olt_pon_ports','PON Ports'))+'</div>'
                        +(rows.length?'<div class="table-responsive"><table class="table table-sm mb-0"><thead><tr><th>PON</th><th>Temp</th><th>Voltage</th><th>Bias</th><th>TX dBm</th><th>Link</th></tr></thead><tbody>'
                            +rows.map(p=>'<tr><td class="font-monospace">'+escapeHtml(p.ponPort)+'</td><td>'+escapeHtml(p.temperatureC!=null?p.temperatureC+' °C':'—')+'</td><td>'+escapeHtml(p.voltageV!=null?p.voltageV+' V':'—')+'</td><td>'+escapeHtml(p.biasMa!=null?p.biasMa+' mA':'—')+'</td><td>'+escapeHtml(p.txPowerDbm!=null?p.txPowerDbm:'—')+'</td><td>'+escapeHtml(p.linkStatus||'—')+'</td></tr>').join('')
                            +'</tbody></table></div>':'<div class="text-muted">—</div>')
                        +'<hr><div class="fw-bold mb-2">'+escapeHtml(mt('olt_vlans','VLANs'))+'</div>'
                        +'<div id="oltVlanList-'+escapeHtml(String(deviceId))+'"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>'
                        +'<div class="row g-2 mt-2 align-items-end"><div class="col-4 col-md-2"><label class="form-label small fw-semibold">'+escapeHtml(mt('olt_vlan_id','VLAN ID'))+'</label><input class="form-control" type="number" min="1" max="4094" id="oltNewVlanId-'+escapeHtml(String(deviceId))+'"></div>'
                        +'<div class="col-8 col-md-4"><label class="form-label small fw-semibold">'+escapeHtml(mt('olt_vlan_description','Description'))+'</label><input class="form-control" maxlength="64" id="oltNewVlanDes-'+escapeHtml(String(deviceId))+'"></div>'
                        +'<div class="col-auto"><button type="button" class="btn btn-outline-primary" id="oltCreateVlanBtn-'+escapeHtml(String(deviceId))+'">'+escapeHtml(mt('olt_create_vlan','Create VLAN'))+'</button></div></div>'
                        +'<div id="oltVlanStatus-'+escapeHtml(String(deviceId))+'" class="small mt-2 text-break" role="status"></div></div>');
                    void oltLoadVlans(deviceId);
                }
            }catch(error){oltHubSet(deviceId,'<div class="alert alert-danger py-2 mb-0">'+escapeHtml(error.message||'OLT request failed.')+'</div>');}
        }
        async function oltLoadVlans(deviceId){
            const host=document.getElementById('oltVlanList-'+deviceId);
            const status=document.getElementById('oltVlanStatus-'+deviceId);
            const setStatus=(html)=>{if(status)status.innerHTML=html;};
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/vlans',{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                const rows=d.vlans||[];
                if(host)host.innerHTML=rows.length
                    ?'<div class="d-flex flex-wrap gap-2">'+rows.map(v=>'<span class="badge text-bg-secondary">'+escapeHtml(String(v.vlanId))+(v.description?' · '+escapeHtml(v.description):'')+'</span>').join('')+'</div>'
                    :'<div class="text-muted">'+escapeHtml(mt('olt_no_vlans','No VLANs reported.'))+'</div>';
            }catch(error){if(host)host.innerHTML='<span class="text-danger">'+escapeHtml(error.message||'OLT request failed.')+'</span>';}
            const createVlanBtn=document.getElementById('oltCreateVlanBtn-'+deviceId);
            if(createVlanBtn&&!createVlanBtn.dataset.vlanBound){
                createVlanBtn.dataset.vlanBound='1';
                createVlanBtn.addEventListener('click',async()=>{
                    const vlanId=Number(document.getElementById('oltNewVlanId-'+deviceId)?.value||0);
                    const description=document.getElementById('oltNewVlanDes-'+deviceId)?.value?.trim()||'';
                    const confirmed=await oltConfirmModal({title:mt('olt_create_vlan','Create VLAN'),message:'VLAN '+vlanId+(description?' · '+description:'')});
                    if(confirmed===null||confirmed===false)return;
                    const run=async()=>{
                        try{
                            await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/vlans',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({vlanId,description,confirm:true}),timeout:20000});
                            setStatus('<span class="text-success">'+escapeHtml(mt('olt_action_done','Done.'))+'</span>');
                            void oltLoadVlans(deviceId);
                        }catch(error){setStatus('<span class="text-danger">'+escapeHtml(error.message||'Create VLAN failed.')+'</span>');}
                    };
                    if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(createVlanBtn,run,{busyLabel:'Creating…'});
                    return run();
                });
            }
        }
        function oltConfirmModal({title,message,typedWord}){
            return new Promise(resolve=>{
                document.getElementById('oltConfirmModal')?.remove();
                const wrap=document.createElement('div');
                wrap.innerHTML='<div class="modal fade" id="oltConfirmModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                    +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(title)+'</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                    +'<div class="modal-body"><p>'+escapeHtml(message)+'</p>'
                    +(typedWord?'<label class="form-label small fw-semibold">'+escapeHtml(mt('olt_type_to_confirm','Type'))+' <code>'+escapeHtml(typedWord)+'</code> '+escapeHtml(mt('olt_to_confirm','to confirm'))+'</label><input class="form-control" id="oltConfirmInput" autocomplete="off">':'')
                    +'</div><div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                    +'<button type="button" class="btn btn-danger" id="oltConfirmYes"'+(typedWord?' disabled':'')+'>'+escapeHtml(mt('confirm','Confirm'))+'</button></div>'
                    +'</div></div></div>';
                document.body.appendChild(wrap.firstElementChild);
                const modalEl=document.getElementById('oltConfirmModal');
                const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
                let done=false;
                const finish=value=>{if(done)return;done=true;modal?.hide();setTimeout(()=>modalEl.remove(),300);resolve(value);};
                const input=document.getElementById('oltConfirmInput');
                const yes=document.getElementById('oltConfirmYes');
                input?.addEventListener('input',()=>{yes.disabled=input.value.trim()!==typedWord;});
                yes?.addEventListener('click',()=>finish(typedWord?input.value.trim():true));
                modalEl.addEventListener('hidden.bs.modal',()=>finish(null));
                if(modal)modal.show();else finish(window.confirm(message)?(typedWord||true):null);
            });
        }
        async function oltHubWrite(deviceId,path,body,{title,message,typedWord,button}={}){
            const confirm=await oltConfirmModal({title:title||mt('confirm','Confirm'),message:message||'',typedWord});
            if(confirm===null||confirm===false)return;
            const run=async()=>{
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,confirm:typedWord?confirm:undefined}),timeout:20000});
                    oltSetDiag(deviceId,'<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'OLT action failed.')+'</span>');}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:path==='reboot'?'Rebooting…':'Saving…'});
            return run();
        }
        // Access ONU / Temp Link reuse the Customer 360 router-remote
        // endpoints (live PPPoE IP + auto port detection + MikroTik dstnat
        // temp forward). No bound customer = honest disabled state above.
        async function oltAccessOnu(customerId,kind,status){
            if(!customerId)return;
            const win=kind==='access'?window.open('about:blank','_blank'):null;
            if(win)win.opener=null;
            try{
                const d=await jsonFetch('/api/customers/'+encodeURIComponent(customerId)+'/router-remote/'+kind,{
                    method:'POST',headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(kind==='temp-link'?{ttlMinutes:30}:{}),timeout:30000});
                if(!d||d.success===false){
                    const raw=d?.message||'Access ONU failed.';
                    const msg=d?.code==='ROUTER_REMOTE_NO_PORT'
                        ?mt('olt_access_no_port','Customer is online at {{ip}}, but Remote Web Management is not responding on common ports. Enable remote management on the ONU / router, then try again.').replace('{{ip}}',d.liveIp||'')
                        :raw.replace(/customer router/gi,'ONU / router');
                    throw new Error(msg);
                }
                const url=d.directUrl||d.tempForward?.url||null;
                if(url){
                    if(win)win.location.href=url;else window.open(url,'_blank','noopener');
                    status('<div class="alert alert-success py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_action_done','Done.'))+' <a href="'+escapeHtml(url)+'" target="_blank" rel="noopener" class="text-break">'+escapeHtml(url)+'</a></div>');
                }else{
                    if(win)win.close();
                    status('<div class="alert alert-warning py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml((d.message||mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access ONU.')).replace(/customer router/gi,'ONU / router'))+'</div>');
                }
            }catch(error){
                if(win)win.close();
                status('<div class="alert alert-danger py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(error.message||'Access ONU failed.')+'</div>');
            }
        }
        function oltSetupPppoeModal(deviceId,onuId,onuMac,customerUsername,status){
            document.getElementById('oltSetupPppoeModal')?.remove();
            const wrap=document.createElement('div');
            const field=(id,label,input)=>'<div class="col-md-6"><label class="form-label small fw-semibold" for="'+id+'">'+escapeHtml(label)+'</label>'+input+'</div>';
            wrap.innerHTML='<div class="modal fade" id="oltSetupPppoeModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+' <span class="font-monospace small text-muted">'+escapeHtml(onuId)+'</span></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body"><p class="small text-muted">'+escapeHtml(mt('olt_setup_pppoe_msg','Set PPPoE WAN on this HGU ONU. The ONU may reconnect.'))+'</p>'
                +'<div class="row g-2">'
                +field('oltPppoeUsername',mt('olt_pppoe_username','PPPoE Username'),'<input class="form-control" id="oltPppoeUsername" autocomplete="off" maxlength="64" value="'+escapeHtml(customerUsername||'')+'">')
                +field('oltPppoePassword',mt('olt_pppoe_password','PPPoE Password'),'<input class="form-control" id="oltPppoePassword" type="password" autocomplete="new-password" maxlength="64">')
                +field('oltPppoeVlanId',mt('olt_vlan_id','VLAN ID (0 = none)'),'<input class="form-control" id="oltPppoeVlanId" type="number" min="0" max="4095" value="0">')
                +field('oltPppoeVlanCos',mt('olt_vlan_cos','VLAN CoS'),'<input class="form-control" id="oltPppoeVlanCos" type="number" min="0" max="7" value="0">')
                +field('oltPppoeWanProfile',mt('olt_wan_profile','WAN Profile ID'),'<input class="form-control" id="oltPppoeWanProfile" type="number" min="1" value="1">')
                +field('oltPppoeServiceMode',mt('olt_service_mode','Service Mode'),'<select class="form-select" id="oltPppoeServiceMode"><option>Internet</option><option>Tr069_Internet</option><option>Other</option></select>')
                +'<div class="col-12"><div class="form-check"><input class="form-check-input" type="checkbox" id="oltPppoeNat" checked><label class="form-check-label" for="oltPppoeNat">'+escapeHtml(mt('olt_nat','NAT'))+'</label></div></div>'
                +'</div><div id="oltSetupPppoeStatus" class="small mt-3" role="status"></div></div>'
                +'<div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                +'<button type="button" class="btn btn-primary" id="oltSetupPppoeSubmit">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+'</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltSetupPppoeModal');
            const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
            modalEl.addEventListener('hidden.bs.modal',()=>modalEl.remove());
            if(modal)modal.show();
            document.getElementById('oltSetupPppoeSubmit')?.addEventListener('click',async()=>{
                const val=id=>document.getElementById(id)?.value?.trim()||'';
                const msg=document.getElementById('oltSetupPppoeStatus');
                const body={onuId,onuMac,confirm:true,
                    pppoeUsername:val('oltPppoeUsername'),pppoePassword:val('oltPppoePassword'),
                    vlanId:Number(val('oltPppoeVlanId')||0),vlanCos:Number(val('oltPppoeVlanCos')||0),
                    wanProfileId:Number(val('oltPppoeWanProfile')||1),
                    serviceMode:val('oltPppoeServiceMode')||'Internet',
                    natEnable:document.getElementById('oltPppoeNat')?.checked!==false};
                if(!body.pppoeUsername||!body.pppoePassword){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=mt('olt_pppoe_username','PPPoE Username')+' / '+mt('olt_pppoe_password','PPPoE Password');}
                    return;
                }
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/setup-pppoe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'Setup ONU PPPoE failed.');
                    modal?.hide();
                    status('<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=error.message||'Setup ONU PPPoE failed.';}
                }
            });
        }
        function oltVlanModal(deviceId,onuId,onuMac,status){
            document.getElementById('oltVlanModal')?.remove();
            const wrap=document.createElement('div');
            const field=(id,label,input)=>'<div class="col-md-6"><label class="form-label small fw-semibold" for="'+id+'">'+escapeHtml(label)+'</label>'+input+'</div>';
            wrap.innerHTML='<div class="modal fade" id="oltVlanModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+' <span class="font-monospace small text-muted">'+escapeHtml(onuId)+'</span></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body"><p class="small text-muted">'+escapeHtml(mt('olt_vlan_setup_msg','Set the service VLAN profile for this ONU. The ONU may reconnect.'))+'</p>'
                +'<div class="row g-2">'
                +field('oltVlanId',mt('olt_vlan_id','VLAN ID (0 = none)'),'<input class="form-control" id="oltVlanId" type="number" min="0" max="4094" value="0">')
                +field('oltVlanCos',mt('olt_vlan_cos','VLAN CoS'),'<input class="form-control" id="oltVlanCos" type="number" min="0" max="7" value="0">')
                +field('oltVlanMode',mt('olt_vlan_mode','VLAN Mode'),'<select class="form-select" id="oltVlanMode"><option>tag</option><option>Transparent</option><option>Trunk</option><option>Translation</option><option>Aggregation</option></select>')
                +field('oltVlanProfile',mt('olt_vlan_profile','VLAN Profile ID'),'<input class="form-control" id="oltVlanProfile" type="number" min="1" value="1">')
                +field('oltVlanEth',mt('olt_eth_port','ETH Port'),'<input class="form-control" id="oltVlanEth" type="number" min="1" value="1">')
                +'</div><div id="oltVlanModalStatus" class="small mt-3" role="status"></div></div>'
                +'<div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                +'<button type="button" class="btn btn-primary" id="oltVlanSubmit">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+'</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltVlanModal');
            const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
            modalEl.addEventListener('hidden.bs.modal',()=>modalEl.remove());
            if(modal)modal.show();
            document.getElementById('oltVlanSubmit')?.addEventListener('click',async()=>{
                const val=id=>document.getElementById(id)?.value?.trim()||'';
                const msg=document.getElementById('oltVlanModalStatus');
                const body={onuId,onuMac,confirm:true,vlanId:Number(val('oltVlanId')||0),vlanCos:Number(val('oltVlanCos')||0),
                    mode:val('oltVlanMode')||'tag',profileId:Number(val('oltVlanProfile')||1),ethId:Number(val('oltVlanEth')||1)};
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/vlan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'ONU VLAN setup failed.');
                    modal?.hide();
                    status('<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=error.message||'ONU VLAN setup failed.';}
                }
            });
        }
        async function oltOnuDrawer(deviceId,onuId,onuMac,customerLabel,customerId,customerUsername){
            document.getElementById('oltOnuDrawer')?.remove();
            const wrap=document.createElement('div');
            wrap.innerHTML='<div class="offcanvas offcanvas-end" tabindex="-1" id="oltOnuDrawer" style="width:min(480px,100vw);--bs-offcanvas-width:min(480px,100vw)"><div class="offcanvas-header px-3 px-sm-4"><h5 class="offcanvas-title font-monospace text-break" style="word-break:break-word;overflow-wrap:anywhere;min-width:0">'+escapeHtml(onuId)+'</h5><button type="button" class="btn-close flex-shrink-0" data-bs-dismiss="offcanvas" aria-label="Close"></button></div>'
                +'<div class="offcanvas-body px-3 px-sm-4" style="overflow-x:hidden;word-break:break-word;overflow-wrap:anywhere"><div class="small text-muted mb-2 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(onuMac||'')+(customerLabel?' · '+escapeHtml(customerLabel):'')+'</div>'
                +'<div id="oltOnuDrawerBody"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>'
                +'<hr><div class="d-flex flex-wrap gap-2">'
                +'<button type="button" class="btn btn-sm btn-outline-warning" id="oltOnuRebootBtn">'+escapeHtml(mt('olt_reboot_onu','Reboot ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-success" id="oltOnuEnableBtn">'+escapeHtml(mt('olt_enable_onu','Enable ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-secondary" id="oltOnuDisableBtn">'+escapeHtml(mt('olt_disable_onu','Disable ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-danger" id="oltOnuDeregisterBtn">'+escapeHtml(mt('olt_deregister_onu','Reset / Deregister ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-primary" id="oltOnuSetupPppoeBtn">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-info" id="oltOnuVlanBtn">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-success" id="oltOnuAccessBtn"'+(customerId?'':' disabled title="'+escapeHtml(mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access ONU.'))+'"')+'>'+escapeHtml(mt('olt_access_onu','Access ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-secondary" id="oltOnuTempLinkBtn"'+(customerId?'':' disabled title="'+escapeHtml(mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access ONU.'))+'"')+'>'+escapeHtml(mt('olt_temp_link','ONU Temp Link'))+'</button>'
                +'</div><div class="small text-muted mt-2 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_unsupported_note','Enable / Disable and Reset / Deregister are not supported by this V-SOL OLT Web UI. Reboot ONU saves a scheduled reboot only.'))+'</div>'+(customerId?'':'<div class="small text-muted mt-2">'+escapeHtml(mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access ONU.'))+'</div>')
                +'<div id="oltOnuDrawerStatus" class="small mt-3 text-break" style="word-break:break-word;overflow-wrap:anywhere" role="status"></div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const drawerEl=document.getElementById('oltOnuDrawer');
            if(window.bootstrap)new window.bootstrap.Offcanvas(drawerEl).show();
            const status=html=>{const el=document.getElementById('oltOnuDrawerStatus');if(el)el.innerHTML=html;};
            const write=async(path,body,opts)=>{
                const confirm=await oltConfirmModal(opts);
                if(confirm===null||confirm===false)return;
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,onuId,onuMac,confirm:opts.typedWord?confirm:undefined}),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'OLT action failed.');
                    status('<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){status('<span class="text-danger">'+escapeHtml(error.message||'OLT action failed.')+'</span>');}
            };
            document.getElementById('oltOnuRebootBtn')?.addEventListener('click',()=>void write('onu/reboot',{},{title:mt('olt_reboot_onu','Reboot ONU'),message:onuId+' — '+mt('olt_reboot_onu_msg','This V-SOL has no immediate ONU reboot. Save a scheduled reboot for this ONU?')}));
            document.getElementById('oltOnuEnableBtn')?.addEventListener('click',()=>void write('onu/enabled',{enable:true},{title:mt('olt_enable_onu','Enable ONU'),message:onuId}));
            document.getElementById('oltOnuDisableBtn')?.addEventListener('click',()=>void write('onu/enabled',{enable:false},{title:mt('olt_disable_onu','Disable ONU'),message:onuId}));
            document.getElementById('oltOnuDeregisterBtn')?.addEventListener('click',()=>void write('onu/deregister',{},{title:mt('olt_deregister_onu','Reset / Deregister ONU'),message:onuId,typedWord:'RESET'}));
            document.getElementById('oltOnuSetupPppoeBtn')?.addEventListener('click',()=>void oltSetupPppoeModal(deviceId,onuId,onuMac,customerUsername||'',status));
            document.getElementById('oltOnuVlanBtn')?.addEventListener('click',()=>void oltVlanModal(deviceId,onuId,onuMac,status));
            document.getElementById('oltOnuAccessBtn')?.addEventListener('click',()=>void oltAccessOnu(customerId,'access',status));
            document.getElementById('oltOnuTempLinkBtn')?.addEventListener('click',()=>void oltAccessOnu(customerId,'temp-link',status));
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu-detail?onuId='+encodeURIComponent(onuId),{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                const o=d.onu||{};
                const row=(label,value)=>'<div class="d-flex justify-content-between align-items-start gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">'+escapeHtml(label)+'</span><strong class="text-end text-break" style="word-break:break-word;overflow-wrap:anywhere;min-width:0">'+escapeHtml(value==null||value===''?'—':String(value))+'</strong></div>';
                const body=document.getElementById('oltOnuDrawerBody');
                if(body)body.innerHTML=o.found===false
                    ?'<div class="alert alert-warning py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_onu_not_found','ONU not found in live OPM data.'))+'</div>'
                    :row('PON',o.ponPort)+row('MAC',o.onuMac)+row(mt('olt_rx','RX Power'),o.rxPowerDbm!=null?o.rxPowerDbm+' dBm':null)
                     +row(mt('olt_tx','TX Power'),o.txPowerDbm!=null?o.txPowerDbm+' dBm':null)
                     +row(mt('olt_distance','Distance'),o.distanceM!=null?o.distanceM+' m':null)
                     +row(mt('olt_temperature','Temperature'),o.temperatureC!=null?o.temperatureC+' °C':null)
                     +row(mt('olt_voltage','Voltage'),o.voltageV!=null?o.voltageV+' V':null)
                     +row(mt('olt_bias','TX Bias'),o.biasMa!=null?o.biasMa+' mA':null);
            }catch(error){
                const body=document.getElementById('oltOnuDrawerBody');
                if(body)body.innerHTML='<div class="alert alert-danger py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(error.message||'OLT request failed.')+'</div>';
            }
        }
        function oltRxBadgeHtml(rxPowerDbm,status){
            const info=(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rxPowerDbm,status)
                :{label:'No OPM data',hint:'No optical power reading',badgeClass:'text-bg-secondary'};
            const rxNum=rxPowerDbm!==null&&rxPowerDbm!==undefined&&rxPowerDbm!==''?Number(rxPowerDbm):NaN;
            const text=Number.isFinite(rxNum)?(rxNum.toFixed(1)+' dBm · '+info.label):info.label;
            return '<span class="badge '+escapeHtml(info.badgeClass)+'" title="'+escapeHtml(info.hint||info.label)+'">'+escapeHtml(text)+'</span>';
        }
        function oltAutoMatchHtml(d){
            const macSn=onu=>[escapeHtml(onu.onuMac||'—'),onu.onuSerial?' / '+escapeHtml(onu.onuSerial):''].join('');
            const matched=Array.isArray(d.matched)?d.matched:[];
            const unmatched=Array.isArray(d.unmatchedOnus)?d.unmatchedOnus:[];
            const mismatched=Array.isArray(d.mismatched)?d.mismatched:[];
            const table=(head,rows,empty)=>'<div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+(rows.length?rows.join(''):'<tr><td colspan="'+head.length+'" class="text-center text-muted py-3">'+empty+'</td></tr>')+'</tbody></table></div>';
            const matchedRows=matched.map(m=>{const o=m.onu||{},c=m.customer||{};return '<tr><td>'+escapeHtml(c.fullName||c.username||'—')+'<div class="small text-muted">'+escapeHtml(c.username||'')+'</div></td><td>'+escapeHtml(m.ponPort||o.ponPort||'—')+'</td><td>'+escapeHtml(m.onuId||o.onuId||'—')+'</td><td>'+macSn(o)+'</td><td>'+oltRxBadgeHtml(o.rxPowerDbm,o.status)+'</td><td class="text-break">'+escapeHtml(m.routerMac||'—')+'</td></tr>';});
            const unmatchedRows=unmatched.map((item,idx)=>{const o=item.onu||item;const key='u'+idx;const onuKey=o.id!=null?String(o.id):'';return '<tr><td>'+escapeHtml(o.ponPort||'—')+'</td><td>'+escapeHtml(o.onuId||'—')+'</td><td>'+macSn(o)+'</td><td>'+escapeHtml(o.status||'—')+'</td><td>'+oltRxBadgeHtml(o.rxPowerDbm,o.status)+'</td><td><button type="button" class="btn btn-sm btn-outline-primary" data-olt-bind-toggle="'+key+'">Bind</button></td></tr><tr id="oltBindPicker-'+key+'" class="d-none"><td colspan="6"><div class="d-flex gap-2 flex-wrap align-items-center"><input class="form-control form-control-sm" style="max-width:260px" placeholder="Customer username or ID" aria-label="Customer username or ID" data-olt-bind-input="'+key+'"><button type="button" class="btn btn-sm btn-success" data-olt-bind-confirm="'+key+'"'+(onuKey?' data-olt-onu-id="'+escapeHtml(onuKey)+'"':' data-olt-onu-mac="'+escapeHtml(o.onuMac||'')+'"')+'>Confirm bind</button><span class="small align-self-center" data-olt-bind-status="'+key+'"></span></div><div class="form-text">Binds this ONU to the customer. The customer must already exist.</div></td></tr>';});
            const mismatchedRows=mismatched.map(m=>{const o=m.onu||{},c=m.customer||{};return '<tr><td>'+escapeHtml(c.fullName||c.username||'—')+'<div class="small text-muted">'+escapeHtml(c.username||'')+'</div></td><td class="text-break">'+escapeHtml(m.savedRouterMac||'—')+'</td><td class="text-break">'+escapeHtml(m.observedRouterMac||'—')+'</td><td>'+escapeHtml(m.onuId||o.onuId||'—')+'</td><td><button type="button" class="btn btn-sm btn-outline-primary" data-olt-rebind data-olt-customer-id="'+escapeHtml(String(c.id||''))+'" data-olt-customer-name="'+escapeHtml(c.username||'')+'"'+(o.id!=null?' data-olt-onu-id="'+escapeHtml(String(o.id))+'"':' data-olt-onu-mac="'+escapeHtml(o.onuMac||'')+'"')+'>Bind</button></td></tr>';});
            return '<h6 class="fw-bold mt-1">Matched Customers</h6>'+table(['Customer','PON Port','ONU ID','ONU MAC / SN','RX dBm','Router MAC'],matchedRows,'No matched customers in this run.')
                +'<h6 class="fw-bold mt-4">Unmatched ONUs</h6>'+table(['PON Port','ONU ID','ONU MAC / SN','Status','RX dBm',''],unmatchedRows,'No unmatched ONUs.')
                +'<h6 class="fw-bold mt-4">Mismatched / Changed Router MACs</h6>'+table(['Customer','Saved Router MAC','Observed Router MAC','ONU ID',''],mismatchedRows,'No mismatched router MACs.');
        }
        async function oltRunAutoMatch(deviceId){
            const wrap=document.getElementById('oltAutoMatchWrap');
            const msg=document.getElementById('oltAutoMatchMessage');
            const body=document.getElementById('oltAutoMatchBody');
            const countsEl=document.getElementById('oltAutoMatchCounts');
            if(!wrap)return;
            wrap.classList.remove('d-none');
            if(countsEl)countsEl.textContent='';
            if(msg){msg.className='small text-muted';msg.textContent='Running auto-match…';}
            if(body)body.innerHTML='';
            try{wrap.scrollIntoView({behavior:'smooth',block:'start'});}catch(_){}
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/auto-match',{timeout:30000});
                if(!d||d.success===false)throw new Error(d?.message||d?.error||'Auto-match failed.');
                const c=d.counts||{};
                if(countsEl)countsEl.textContent=Number(c.matched||0)+' matched · '+Number(c.unmatched||0)+' unmatched · '+Number(c.mismatched||0)+' mismatched'+(d.checkedAt?' · '+new Date(d.checkedAt).toLocaleString():'');
                if(msg){msg.className='small text-muted';msg.textContent='';}
                if(body)body.innerHTML=oltAutoMatchHtml(d);
            }catch(error){if(msg){msg.className='small text-danger';msg.textContent=error.message||'Auto-match failed.';}}
        }
        async function oltBindOnuRequest(body){
            const d=await jsonFetch('/api/olt/bind',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:15000});
            if(!d||d.success===false)throw new Error(d?.message||d?.error||'Bind failed.');
            return d;
        }
        async function oltManagementClick(event){
            const target=event.target&&event.target.closest?event.target:null;
            if(!target)return;
            const actionBtn=target.closest('[data-olt-action]');
            if(actionBtn){
                const id=actionBtn.dataset.oltId,action=actionBtn.dataset.oltAction;
                if(!id)return;
                if(action==='test')return void oltTestConnection(id,actionBtn);
                if(action==='sync')return void oltSyncOnus(id,actionBtn);
                if(action==='automatch')return void oltRunAutoMatch(id);
                if(action==='edit')return void oltEditDevice(id);
                if(action==='delete')return void oltDeleteDevice(id);
                if(action==='hub-system')return void oltHubLoad(id,'system');
                if(action==='hub-alarms')return void oltHubLoad(id,'alarms');
                if(action==='hub-pon')return void oltHubLoad(id,'pon');
                if(action==='hub-save')return void oltHubWrite(id,'save-config',{},{title:mt('olt_save_config','Save Config'),message:mt('olt_save_config_msg','Save the running configuration on the OLT?'),button:actionBtn});
                if(action==='hub-reboot')return void oltHubWrite(id,'reboot',{},{title:mt('olt_reboot','Reboot OLT'),message:mt('olt_reboot_msg','All ONUs will disconnect until the OLT restarts.'),typedWord:'REBOOT',button:actionBtn});
                return;
            }
            const detailBtn=target.closest('[data-olt-onu-detail]');
            if(detailBtn)return void oltOnuDrawer(detailBtn.dataset.oltId,detailBtn.dataset.oltOnuId,detailBtn.dataset.oltOnuMac,detailBtn.dataset.oltCustomer,detailBtn.dataset.oltCustomerId,detailBtn.dataset.oltCustomerUsername);
            const toggle=target.closest('[data-olt-bind-toggle]');
            if(toggle){const row=document.getElementById('oltBindPicker-'+toggle.dataset.oltBindToggle);if(row)row.classList.toggle('d-none');return;}
            const confirmBtn=target.closest('[data-olt-bind-confirm]');
            if(confirmBtn){
                const key=confirmBtn.dataset.oltBindConfirm;
                const input=document.querySelector('[data-olt-bind-input="'+key+'"]');
                const statusEl=document.querySelector('[data-olt-bind-status="'+key+'"]');
                const customerId=input?input.value.trim():'';
                if(!customerId){if(statusEl){statusEl.className='small text-danger align-self-center';statusEl.textContent='Enter a customer username or ID.';}return;}
                confirmBtn.disabled=true;
                if(statusEl){statusEl.className='small text-muted align-self-center';statusEl.textContent='Binding…';}
                try{
                    const body={customerId};
                    if(confirmBtn.dataset.oltOnuId)body.onuInventoryId=confirmBtn.dataset.oltOnuId;
                    else if(confirmBtn.dataset.oltOnuMac)body.onuMac=confirmBtn.dataset.oltOnuMac;
                    const d=await oltBindOnuRequest(body);
                    if(statusEl){statusEl.className='small text-success align-self-center';statusEl.textContent='Bound to '+(d.customer&&d.customer.username?d.customer.username:customerId)+'.';}
                }catch(error){if(statusEl){statusEl.className='small text-danger align-self-center';statusEl.textContent=error.message||'Bind failed.';}}
                finally{confirmBtn.disabled=false;}
                return;
            }
            const rebindBtn=target.closest('[data-olt-rebind]');
            if(rebindBtn){
                const customerId=rebindBtn.dataset.oltCustomerId;
                if(!customerId||!window.confirm('Re-bind this ONU to '+(rebindBtn.dataset.oltCustomerName||customerId)+'?'))return;
                rebindBtn.disabled=true;
                try{
                    const body={customerId};
                    if(rebindBtn.dataset.oltOnuId)body.onuInventoryId=rebindBtn.dataset.oltOnuId;
                    else if(rebindBtn.dataset.oltOnuMac)body.onuMac=rebindBtn.dataset.oltOnuMac;
                    await oltBindOnuRequest(body);
                    rebindBtn.textContent='Bound';
                }catch(error){alert(error.message||'Re-bind failed.');rebindBtn.disabled=false;}
                return;
            }
        }
        async function refreshOltLiveCounts(){
            const countEl=document.getElementById('oltLiveOnuCount'),subEl=document.getElementById('oltLiveOnuSub');
            try{
                const d=await jsonFetch('/api/olt/status',{timeout:8000});
                if(!d||d.success===false||!Array.isArray(d.devices))throw new Error('status unavailable');
                const total=d.devices.reduce((n,x)=>n+Number(x.onuTotal||0),0);
                const online=d.devices.reduce((n,x)=>n+Number(x.onuOnline||0),0);
                if(countEl)countEl.textContent=String(total);
                if(subEl)subEl.textContent=d.devices.length?online+' online · '+d.devices.length+' OLT'+(d.devices.length===1?'':'s'):'No OLT configured';
                // Populate per-OLT / per-PON-port summary badges on OLT Management cards.
                for(const dev of d.devices){
                    const ponHost=document.getElementById('oltPonSummary-'+dev.id);
                    if(!ponHost)continue;
                    const ports=Array.isArray(dev.ponSummary)?dev.ponSummary:[];
                    if(!ports.length){ponHost.innerHTML='<span class="text-muted small">No PON port readings yet</span>';continue;}
                    ponHost.innerHTML=ports.map(p=>{
                        const off=Number(p.offline||0)+Number(p.los||0);
                        return '<span class="badge text-bg-light border text-dark fw-normal">'
                            +'<strong>'+escapeHtml(p.ponPort)+'</strong>: '+Number(p.total||0)+' ONUs · '
                            +'<span class="text-success">'+Number(p.online||0)+' online</span>'
                            +(off?' · <span class="text-danger">'+off+' offline</span>':'')
                            +'</span>';
                    }).join(' ');
                }
            }catch(e){if(subEl)subEl.textContent='Live readings unavailable';}
        }

        // OLT inventory cache for Edit/Delete (the list is re-fetched on
        // every loadOltManagement call, so the cache is always fresh).
        let oltInventoryCache=[];
        let oltEditingId=null;
        let oltDirtyApi=null;
        function oltSetFormField(id,value){const el=document.getElementById(id);if(el)el.value=value==null?'':String(value);}
        function oltResetForm(){
            oltEditingId=null;
            const title=document.getElementById('oltFormTitle');if(title)title.textContent='Register OLT inventory';
            const submit=document.getElementById('oltFormSubmit');
            const form=document.getElementById('oltCreateForm');if(form)form.reset();
            const msg=document.getElementById('oltFormMessage');if(msg){msg.className='small';msg.textContent='';}
            if(oltDirtyApi){oltDirtyApi.setMode('create','Save OLT inventory');oltDirtyApi.refreshBaseline();}
            else if(submit)submit.textContent='Save OLT inventory';
        }
        function oltEditDevice(id){
            const device=oltInventoryCache.find(d=>String(d.id)===String(id));
            if(!device){alert('OLT device not found.');return;}
            oltEditingId=device.id;
            const title=document.getElementById('oltFormTitle');if(title)title.textContent='Edit OLT inventory';
            const submit=document.getElementById('oltFormSubmit');
            oltSetFormField('oltName',device.name);
            oltSetFormField('oltVendor',device.vendor||'VSOL');
            oltSetFormField('oltManagementIp',device.managementIp);
            oltSetFormField('oltManagementPort',device.managementPort);
            oltSetFormField('oltManagementUsername',device.managementUsername);
            // Passwords are never shown back: leaving them blank keeps the
            // stored (encrypted) value; entering a new one replaces it.
            oltSetFormField('oltManagementPassword','');
            oltSetFormField('oltSerialNumber',device.serialNumber);
            oltSetFormField('oltLocation',device.location);
            if(oltDirtyApi){oltDirtyApi.setMode('edit');oltDirtyApi.refreshBaseline();}
            else if(submit)submit.textContent='Save changes';
            const drawer=document.getElementById('oltCreateWrap');
            drawer?.classList.remove('d-none');
            document.getElementById('oltName')?.focus();
            drawer?.scrollIntoView({behavior:'smooth',block:'start'});
        }
        async function oltDeleteDevice(id){
            const btn=document.querySelector('[data-olt-action="delete"][data-id="'+CSS.escape(String(id))+'"]');
            const device=oltInventoryCache.find(d=>String(d.id)===String(id));
            if(!device){alert('OLT device not found.');return;}
            if(!window.confirm('Delete OLT "'+(device.name||id)+'"? This removes the device and its saved ONU inventory.'))return;
            const run=async()=>{
                try{
                    window.assertJsonOk(await jsonFetch('/api/devices/'+encodeURIComponent(id),{method:'DELETE'}));
                    await loadOltManagement('overview');
                }catch(error){alert(error.message||'Unable to delete OLT device');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Deleting…'});
            return run();
        }
        async function fetchAllOltInventories(){
            const status=await jsonFetch('/api/olt/status',{timeout:10000});
            const devices=(status&&Array.isArray(status.devices))?status.devices:[];
            const inventories=await Promise.all(devices.map(async dev=>{
                try{const inv=await jsonFetch('/api/olt/'+encodeURIComponent(dev.id)+'/inventory',{timeout:15000});return {device:inv?.device||dev,onus:Array.isArray(inv?.onus)?inv.onus:[],counts:inv?.counts||{}};}
                catch(_){return {device:dev,onus:[],counts:{}};}
            }));
            return {devices,inventories};
        }

        async function renderOntInformationView(dynamic){
            const esc=escapeHtml;
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading live ONU / ONT optical inventory…</div></section>';
            const {devices,inventories}=await fetchAllOltInventories();
            const allOnus=inventories.flatMap(inv=>inv.onus.map(o=>({...o,oltDeviceId:inv.device.id,oltDeviceName:inv.device.name})));
            const classify=(rx,st)=>(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rx,st)
                :{tier:'unknown',label:'No OPM data',hint:'',badgeClass:'text-bg-secondary',textClass:'text-muted'};
            const total=allOnus.length;
            const online=allOnus.filter(o=>String(o.status||'').toLowerCase()==='online').length;
            const offline=allOnus.filter(o=>['offline','los','power_off'].includes(String(o.status||'').toLowerCase())).length;
            const goodCount=allOnus.filter(o=>classify(o.rxPowerDbm,o.status).tier==='good').length;
            const warnCount=allOnus.filter(o=>classify(o.rxPowerDbm,o.status).tier==='warning').length;
            const critCount=allOnus.filter(o=>{const t=classify(o.rxPowerDbm,o.status).tier;return t==='critical'||t==='overload';}).length;
            const ponPorts=[...new Set(allOnus.map(o=>o.ponPort).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));

            dynamic.innerHTML=`<section class="admin-view p-3" id="ontInformationView">
              <div class="d-flex flex-wrap gap-2 align-items-center mb-3">
                <div class="me-auto"><div class="small text-success fw-bold">CORE SYSTEM / OPTICAL MONITOR</div>
                <h3 class="mb-1">ONT Information</h3>
                <div class="text-muted">Live ONU / ONT inventory and 3-tier optical signal monitor across all registered OLTs.</div></div>
                <button class="btn btn-outline-success" id="ontRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh ONTs</button>
                <button class="btn btn-outline-secondary" id="ontGoOltBtn"><i class="bi bi-diagram-3 me-1"></i>OLT Management</button>
              </div>
              <div class="d-flex flex-wrap gap-2 mb-3">
                <span class="badge rounded-pill text-bg-dark fs-6 px-3 py-2">Total ONUs: ${total}</span>
                <span class="badge rounded-pill text-bg-success fs-6 px-3 py-2">Online: ${online}</span>
                <span class="badge rounded-pill text-bg-secondary fs-6 px-3 py-2">Offline: ${offline}</span>
                <span class="badge rounded-pill text-bg-success-subtle text-success-emphasis border border-success-subtle fs-6 px-3 py-2">Good: ${goodCount}</span>
                <span class="badge rounded-pill text-bg-warning text-dark fs-6 px-3 py-2">Warning: ${warnCount}</span>
                <span class="badge rounded-pill text-bg-danger fs-6 px-3 py-2">Critical / Loss: ${critCount}</span>
              </div>
              <div class="card border-0 shadow-sm mb-3"><div class="card-body">
                <div class="row g-2 align-items-end">
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterOlt">OLT</label><select id="ontFilterOlt" class="form-select form-select-sm"><option value="">All OLTs</option>${devices.map(d=>'<option value="'+esc(d.id)+'">'+esc(d.name)+'</option>').join('')}</select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterPon">PON Port</label><select id="ontFilterPon" class="form-select form-select-sm"><option value="">All PON Ports</option>${ponPorts.map(p=>'<option value="'+esc(p)+'">'+esc(p)+'</option>').join('')}</select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterStatus">Status</label><select id="ontFilterStatus" class="form-select form-select-sm"><option value="">All</option><option value="online">Online</option><option value="offline">Offline / LOS</option></select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterHealth">Signal Health</label><select id="ontFilterHealth" class="form-select form-select-sm"><option value="">All</option><option value="good">Good</option><option value="warning">Warning</option><option value="critical">Critical / Loss</option><option value="overload">Overload</option><option value="unknown">No OPM data</option></select></div>
                  <div class="col-12 col-md-4"><label class="form-label small fw-semibold mb-1" for="ontSearch">Search</label><input id="ontSearch" type="search" class="form-control form-control-sm" placeholder="ONU ID, MAC, or Customer name / username…"></div>
                </div>
              </div></div>
              <div class="card border-0 shadow-sm"><div class="card-body p-0">
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0">
                  <thead class="table-light"><tr><th>ONU ID</th><th>PON Port</th><th>ONU MAC</th><th>Customer</th><th>Status</th><th>RX dBm</th><th>TX dBm</th><th>Signal Health</th><th>Last Seen</th><th></th></tr></thead>
                  <tbody id="ontTableBody"></tbody>
                </table></div>
              </div></div>
            </section>`;

            const renderRows=()=>{
                const fOlt=document.getElementById('ontFilterOlt')?.value||'';
                const fPon=document.getElementById('ontFilterPon')?.value||'';
                const fStatus=document.getElementById('ontFilterStatus')?.value||'';
                const fHealth=document.getElementById('ontFilterHealth')?.value||'';
                const q=(document.getElementById('ontSearch')?.value||'').trim().toLowerCase();
                const filtered=allOnus.filter(o=>{
                    if(fOlt&&String(o.oltDeviceId)!==fOlt)return false;
                    if(fPon&&String(o.ponPort||'')!==fPon)return false;
                    const st=String(o.status||'').toLowerCase();
                    if(fStatus==='online'&&st!=='online')return false;
                    if(fStatus==='offline'&&st==='online')return false;
                    const h=classify(o.rxPowerDbm,o.status);
                    if(fHealth&&h.tier!==fHealth)return false;
                    if(q){
                        const hay=[o.onuId,o.onuMac,o.ponPort,o.oltDeviceName,o.customer?.fullName,o.customer?.username,o.customer?.id].filter(Boolean).join(' ').toLowerCase();
                        if(!hay.includes(q))return false;
                    }
                    return true;
                });
                const tbody=document.getElementById('ontTableBody');
                if(!tbody)return;
                if(!filtered.length){tbody.innerHTML='<tr><td colspan="10" class="text-center text-muted py-4">No ONUs match the selected filters.</td></tr>';return;}
                tbody.innerHTML=filtered.map((o,idx)=>{
                    const h=classify(o.rxPowerDbm,o.status);
                    const key='ont'+idx;
                    const st=String(o.status||'unknown').toLowerCase();
                    const stCls=st==='online'?'text-bg-success':(st==='los'||st==='offline'||st==='power_off')?'text-bg-danger':'text-bg-secondary';
                    const custHtml=o.customer
                        ?'<a href="/admin/customers/'+encodeURIComponent(o.customer.username||o.customer.id)+'" class="fw-semibold text-decoration-none">'+esc(o.customer.fullName||o.customer.username)+'</a><div class="small text-muted font-monospace">'+esc(o.customer.username)+'</div>'
                        :'<button type="button" class="btn btn-sm btn-outline-primary py-0 px-2" data-olt-bind-toggle="'+key+'">Bind</button>';
                    const rxText=o.rxPowerDbm!=null?Number(o.rxPowerDbm).toFixed(1)+' dBm':'—';
                    const txText=o.txPowerDbm!=null?Number(o.txPowerDbm).toFixed(1)+' dBm':'—';
                    const seen=o.observedAt?new Date(o.observedAt).toLocaleString():'—';
                    return '<tr>'
                        +'<td class="font-monospace fw-semibold">'+esc(o.onuId||'—')+'<div class="small text-muted fw-normal">'+esc(o.oltDeviceName||'')+'</div></td>'
                        +'<td class="font-monospace">'+esc(o.ponPort||'—')+'</td>'
                        +'<td class="font-monospace small">'+esc(o.onuMac||'—')+'</td>'
                        +'<td>'+custHtml+'</td>'
                        +'<td><span class="badge '+stCls+'">'+esc(oltStatusLabel(o.status))+'</span></td>'
                        +'<td class="fw-semibold '+esc(h.textClass)+'">'+esc(rxText)+'</td>'
                        +'<td class="text-muted">'+esc(txText)+'</td>'
                        +'<td><span class="badge '+esc(h.badgeClass)+'" title="'+esc(h.hint||h.label)+'">'+esc(h.label)+'</span></td>'
                        +'<td class="small text-muted text-nowrap">'+esc(seen)+'</td>'
                        +'<td><button type="button" class="btn btn-sm btn-outline-primary py-0 px-2" data-olt-onu-detail data-olt-id="'+esc(String(o.oltDeviceId||''))+'" data-olt-onu-id="'+esc(o.onuId||'')+'" data-olt-onu-mac="'+esc(o.onuMac||'')+'" data-olt-customer="'+esc(o.customer?(o.customer.fullName||o.customer.username||''):'')+'" data-olt-customer-id="'+esc(o.customer?String(o.customer.id||''):'')+'" data-olt-customer-username="'+esc(o.customer?(o.customer.username||''):'')+'">'+esc(mt('olt_details','Details'))+'</button></td>'
                        +'</tr>'
                        +(o.customer?'':'<tr id="oltBindPicker-'+key+'" class="d-none table-light"><td colspan="10"><div class="d-flex gap-2 flex-wrap align-items-center"><input class="form-control form-control-sm" style="max-width:260px" placeholder="Customer username or ID" data-olt-bind-input="'+key+'"><button type="button" class="btn btn-sm btn-success" data-olt-bind-confirm="'+key+'" data-olt-onu-id="'+esc(String(o.id||''))+'" data-olt-onu-mac="'+esc(o.onuMac||'')+'">Confirm bind</button><span class="small align-self-center" data-olt-bind-status="'+key+'"></span></div></td></tr>');
                }).join('');
            };

            ['ontFilterOlt','ontFilterPon','ontFilterStatus','ontFilterHealth'].forEach(id=>document.getElementById(id)?.addEventListener('change',renderRows));
            document.getElementById('ontSearch')?.addEventListener('input',renderRows);
            document.getElementById('ontRefreshBtn')?.addEventListener('click',()=>void loadOltManagement('onts'));
            document.getElementById('ontGoOltBtn')?.addEventListener('click',()=>void loadOltManagement('overview'));
            if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
            renderRows();
        }

        async function renderFiberTopologyView(dynamic){
            const esc=escapeHtml;
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Building live optical PON distribution tree…</div></section>';
            const {inventories}=await fetchAllOltInventories();
            const classify=(rx,st)=>(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rx,st)
                :{tier:'unknown',label:'No OPM data',hint:'',badgeClass:'text-bg-secondary',textClass:'text-muted'};
            const dotColor=tier=>tier==='good'?'#198754':tier==='warning'?'#f59e0b':(tier==='critical'||tier==='overload')?'#dc3545':'#6c757d';
            const worstRxOf=list=>{
                const nums=list.map(o=>o.rxPowerDbm).filter(v=>v!==null&&v!==undefined&&Number.isFinite(Number(v))).map(Number);
                return nums.length?Math.min(...nums):null;
            };
            const renderOnuLeaf=o=>{
                const h=classify(o.rxPowerDbm,o.status);
                const rxText=o.rxPowerDbm!=null?Number(o.rxPowerDbm).toFixed(1)+' dBm':'No OPM';
                const cust=o.customer
                    ?'<a href="/admin/customers/'+encodeURIComponent(o.customer.username||o.customer.id)+'" class="fw-semibold text-decoration-none">'+esc(o.customer.fullName||o.customer.username)+' <span class="text-muted small font-monospace">('+esc(o.customer.username)+')</span></a>'
                    :'<span class="text-muted small">Unbound ONU</span>';
                return '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 py-2 px-3 border-bottom bg-white">'
                    +'<div class="d-flex align-items-center gap-2 flex-wrap">'
                    +'<span style="width:10px;height:10px;border-radius:50%;display:inline-block;background:'+dotColor(h.tier)+'" title="'+esc(h.label)+'"></span>'
                    +'<code class="fw-bold">'+esc(o.onuId||'—')+'</code>'
                    +'<span class="small text-muted font-monospace">'+esc(o.onuMac||'—')+'</span>'
                    +'<span class="text-muted">→</span>'
                    +cust
                    +'</div>'
                    +'<div class="d-flex align-items-center gap-2">'
                    +'<span class="badge '+esc(h.badgeClass)+'" title="'+esc(h.hint||h.label)+'">'+esc(rxText)+' · '+esc(h.label)+'</span>'
                    +'<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" data-topology-splitter-id="'+esc(String(o.id||''))+'" data-topology-splitter-current="'+esc(o.splitterLabel||'')+'" title="Assign or edit Splitter / TJ Box label"><i class="bi bi-box-seam me-1"></i>'+(o.splitterLabel?esc(o.splitterLabel):'Set Splitter')+'</button>'
                    +'</div></div>';
            };

            const treeHtml=inventories.length?inventories.map(inv=>{
                const dev=inv.device,onus=inv.onus;
                const byPon=new Map();
                for(const o of onus){
                    const p=o.ponPort||'Unassigned PON';
                    const list=byPon.get(p)||[];list.push(o);byPon.set(p,list);
                }
                const ponBlocks=[...byPon.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([ponPort,ponOnus])=>{
                    const online=ponOnus.filter(o=>String(o.status||'').toLowerCase()==='online').length;
                    const offline=ponOnus.length-online;
                    const worst=worstRxOf(ponOnus);
                    const worstH=classify(worst,online===0&&ponOnus.length>0?'offline':'online');
                    const bySplitter=new Map();
                    const direct=[];
                    for(const o of ponOnus){
                        const sp=String(o.splitterLabel||'').trim();
                        if(sp){const arr=bySplitter.get(sp)||[];arr.push(o);bySplitter.set(sp,arr);}
                        else direct.push(o);
                    }
                    const splitterBlocks=[...bySplitter.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([spName,spOnus])=>{
                        const spWorst=worstRxOf(spOnus);
                        const spH=classify(spWorst,'online');
                        return '<details open class="border rounded-3 ms-3 my-2 overflow-hidden">'
                            +'<summary class="px-3 py-2 bg-light d-flex flex-wrap align-items-center justify-content-between gap-2" style="cursor:pointer">'
                            +'<span><i class="bi bi-box-seam text-success me-2"></i><strong>'+esc(spName)+'</strong> <span class="badge text-bg-light border ms-1">'+spOnus.length+' ONUs</span></span>'
                            +(spWorst!=null?'<span class="badge '+esc(spH.badgeClass)+'">Worst RX: '+spWorst.toFixed(1)+' dBm</span>':'')
                            +'</summary>'
                            +'<div>'+spOnus.map(renderOnuLeaf).join('')+'</div>'
                            +'</details>';
                    }).join('');
                    const directBlock=direct.length?'<div class="ms-3 my-2 border rounded-3 overflow-hidden">'+direct.map(renderOnuLeaf).join('')+'</div>':'';
                    return '<details open class="border rounded-3 mb-3 overflow-hidden">'
                        +'<summary class="px-3 py-2 bg-success-subtle d-flex flex-wrap align-items-center justify-content-between gap-2" style="cursor:pointer">'
                        +'<span><i class="bi bi-diagram-2-fill text-success me-2"></i><strong class="font-monospace">'+esc(ponPort)+'</strong></span>'
                        +'<span class="d-flex flex-wrap gap-2 align-items-center">'
                        +'<span class="badge text-bg-dark">'+ponOnus.length+' ONUs</span>'
                        +'<span class="badge text-bg-success">'+online+' online</span>'
                        +(offline?'<span class="badge text-bg-danger">'+offline+' offline</span>':'')
                        +(worst!=null?'<span class="badge '+esc(worstH.badgeClass)+'">Worst RX: '+worst.toFixed(1)+' dBm</span>':'')
                        +'</span></summary>'
                        +'<div class="p-2 bg-light-subtle">'+splitterBlocks+directBlock+'</div>'
                        +'</details>';
                }).join('');

                return '<div class="card border-0 shadow-sm mb-4"><div class="card-header bg-white d-flex flex-wrap align-items-center justify-content-between gap-2 py-3">'
                    +'<div><i class="bi bi-hdd-network text-success me-2"></i><strong>'+esc(dev.name||'OLT')+'</strong> <code class="ms-2">'+esc(dev.managementIp||'')+'</code></div>'
                    +'<div class="small text-muted">'+onus.length+' ONUs across '+byPon.size+' PON port'+(byPon.size===1?'':'s')+'</div>'
                    +'</div><div class="card-body">'+(ponBlocks||'<div class="text-muted text-center py-4">No ONU telemetry collected for this OLT yet.</div>')+'</div></div>';
            }).join(''):'<div class="card border-0 shadow-sm"><div class="card-body text-center text-muted py-5">No registered OLTs found.</div></div>';

            dynamic.innerHTML=`<section class="admin-view p-3" id="fiberTopologyView">
              <div class="d-flex flex-wrap gap-2 align-items-center mb-3">
                <div class="me-auto"><div class="small text-success fw-bold">CORE SYSTEM / OPTICAL DISTRIBUTION</div>
                <h3 class="mb-1">Fiber Topology</h3>
                <div class="text-muted">Live optical PON distribution tree (OLT → PON Port → Splitter / TJ Box → ONU → Customer) with port health rollups.</div></div>
                <button class="btn btn-outline-success" id="topoRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh Tree</button>
                <button class="btn btn-outline-secondary" id="topoGoOntBtn"><i class="bi bi-hdd-stack me-1"></i>ONT Information</button>
              </div>
              <div id="topoOutageBannerHost" class="mb-3"></div>
              ${treeHtml}
            </section>`;

            void loadOltOutageBanner('topoOutageBannerHost');
            document.getElementById('topoRefreshBtn')?.addEventListener('click',()=>void loadOltManagement('topology'));
            document.getElementById('topoGoOntBtn')?.addEventListener('click',()=>void loadOltManagement('onts'));
            dynamic.querySelectorAll('[data-topology-splitter-id]').forEach(btn=>{
                btn.addEventListener('click',async()=>{
                    const onuId=btn.dataset.topologySplitterId;
                    const current=btn.dataset.topologySplitterCurrent||'';
                    const next=window.prompt('Enter Splitter / TJ Box label (e.g. TJ-01 (1:8)). Leave blank to unassign:',current);
                    if(next===null)return;
                    btn.disabled=true;
                    try{
                        const r=await jsonFetch('/api/olt/inventory/'+encodeURIComponent(onuId)+'/splitter',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({splitterLabel:next.trim()})});
                        if(!r||r.success===false)throw new Error(r?.message||'Failed to save splitter label.');
                        await loadOltManagement('topology');
                    }catch(err){alert(err.message||'Could not update splitter label.');btn.disabled=false;}
                });
            });
        }

        async function loadOltOutageBanner(hostId){
            const host=document.getElementById(hostId);
            if(!host)return;
            try{
                const res=await jsonFetch('/api/olt/outages?limit=8');
                if(!res||res.success===false)return;
                const active=Array.isArray(res.active)?res.active:[];
                const recent=Array.isArray(res.recent)?res.recent:[];
                const esc=escapeHtml;
                const fmt=v=>v?new Date(v).toLocaleString():'—';
                if(!active.length && !recent.length){
                    host.innerHTML=`<div class="alert alert-success py-2 px-3 d-flex align-items-center justify-content-between flex-wrap gap-2 mb-0 small"><div><i class="bi bi-shield-check me-2"></i><strong>Fiber Outage Monitor Active:</strong> All PON ports &amp; splitters are healthy (threshold ≥ ${esc(res.config?.minOfflineCount||3)} offline ONUs).</div><span class="badge text-bg-success">0 Active Outages</span></div>`;
                    return;
                }
                const activeHtml=active.map(ev=>`<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 p-2 rounded border border-danger-subtle bg-danger-subtle text-danger-emphasis mb-2">
                  <div>
                    <span class="badge text-bg-danger me-1">${ev.scope_type==='splitter'?'SPLITTER':'PON'} OUTAGE</span>
                    <strong>${esc(ev.olt_name||'OLT')}</strong> · <code>${esc(ev.scope_key)}</code> —
                    <strong>${esc(ev.offline_count)} / ${esc(ev.total_count)}</strong> ONUs offline
                    ${ev.affected_customers_summary?`<div class="small mt-1">Affected: ${esc(ev.affected_customers_summary)}</div>`:''}
                    <div class="small text-muted">Started: ${esc(fmt(ev.created_at))}${ev.last_alerted_at?' · Last alert: '+esc(fmt(ev.last_alerted_at)):''}</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-outline-danger" data-olt-resolve-outage="${esc(ev.id)}"><i class="bi bi-check2-circle me-1"></i>Acknowledge / Resolve</button>
                </div>`).join('');
                const recentHtml=recent.length?`<details class="small mt-2"><summary class="text-muted" style="cursor:pointer">Recent resolved outages (${recent.length})</summary><div class="mt-2 d-flex flex-column gap-1">${recent.map(ev=>`<div class="d-flex flex-wrap justify-content-between gap-2 px-2 py-1 rounded bg-light border"><span><span class="badge text-bg-success me-1">Resolved</span><strong>${esc(ev.olt_name||'OLT')}</strong> · <code>${esc(ev.scope_key)}</code> (${esc(ev.scope_type)})</span><span class="text-muted">Resolved ${esc(fmt(ev.resolved_at||ev.updated_at))}</span></div>`).join('')}</div></details>`:'';
                host.innerHTML=`<div class="card border ${active.length?'border-danger':'border-success-subtle'} shadow-sm"><div class="card-body py-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
                    <div class="fw-bold small ${active.length?'text-danger':'text-success'}"><i class="bi ${active.length?'bi-exclamation-octagon-fill':'bi-shield-check'} me-1"></i>${active.length?`Active Fiber Outages (${active.length})`:'No Active Fiber Outages'}</div>
                    <span class="small text-muted">Auto-alert threshold: ≥ ${esc(res.config?.minOfflineCount||3)} offline ONUs</span>
                  </div>
                  ${activeHtml}${recentHtml}
                </div></div>`;
                host.querySelectorAll('[data-olt-resolve-outage]').forEach(btn=>{
                    btn.addEventListener('click',async()=>{
                        const id=btn.dataset.oltResolveOutage;
                        btn.disabled=true;
                        try{
                            const r=await jsonFetch('/api/olt/outages/'+encodeURIComponent(id)+'/resolve',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
                            if(!r||r.success===false)throw new Error(r?.message||'Could not resolve outage.');
                            await loadOltOutageBanner(hostId);
                        }catch(err){alert(err.message||'Resolve failed');btn.disabled=false;}
                    });
                });
            }catch(_){}
        }
        window.loadOltManagement = loadOltManagement;
        async function loadOltManagement(mode='overview'){
            purgeStuckBackdrops();
            currentCustomerTitleKey='';
            currentPaymentTitleKey='';
            const activeMode=['pon-ports','onts','alarms','topology'].includes(mode)?mode:'overview';
            setPageTitleSafe(activeMode==='onts'?mt('olt_onu_list','ONU / ONT List'):activeMode==='topology'?mt('fiber_topology','Fiber Topology'):activeMode==='pon-ports'?mt('olt_pon_ports','PON Ports'):activeMode==='alarms'?mt('olt_alarms_logs','Alarms & Logs'):mt('olt_overview','Overview & System Info'));
            if(typeof restoreActiveSidebarMenu==='function')restoreActiveSidebarMenu();
            hideAdminViews();
            removeHotspotView();
            const dynamic=document.getElementById('dynamicPageContent');
            if(!dynamic)return;
            dynamic.style.display='block';
            const esc=escapeHtml;
            try{
                if(activeMode==='onts'){
                    await renderOntInformationView(dynamic);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                if(activeMode==='topology'){
                    await renderFiberTopologyView(dynamic);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                if(activeMode==='pon-ports'||activeMode==='alarms'){
                    await renderOltHubListView(dynamic,activeMode);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading registered OLT inventory…</div></section>';
                const response=await jsonFetch('/api/devices');
                if(response?.success===false)throw new Error(response.message||'Unable to load device inventory');
                const devices=Array.isArray(response)?response:(Array.isArray(response?.devices)?response.devices:[]);
                const olts=devices.filter(device=>String(device.deviceType||'').toLowerCase()==='olt');
                oltInventoryCache=olts;
                const stamp=value=>value?new Date(value).toLocaleString():'—';
                dynamic.innerHTML=`<section class="admin-view p-3" id="oltManagementView">
                  <div class="d-flex flex-wrap gap-2 align-items-center mb-4">
                    <div class="me-auto"><div class="small text-success fw-bold">CORE SYSTEM / FIBER OPERATIONS</div>
                    <h3 class="mb-1">OLT Management</h3>
                    <div class="text-muted">OLT hardware &amp; device hub. Test reachability, sync ONUs, and run customer Auto-Match.</div></div>
                    <button class="btn btn-outline-success" id="oltRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh inventory</button>
                    <button class="btn btn-success" id="oltAddBtn"><i class="bi bi-plus-lg me-1"></i>Add OLT</button>
                    <button class="btn btn-outline-secondary" id="oltMikrotikBtn"><i class="bi bi-router me-1"></i>MikroTik Management</button>
                  </div>
                  <div class="alert alert-info" role="status"><strong>Live OLT telemetry.</strong> Use Test OLT Connection to verify reachability, Sync ONUs to pull the ONU inventory, and Auto-Match to link ONUs to customers.</div>
                  <div id="oltOutageBannerHost" class="mb-3"></div>
                  <div class="row g-3 mb-4">
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Registered OLTs</div><div class="fs-3 fw-bold">${olts.length}</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Live ONU readings</div><div class="fs-3 fw-bold" id="oltLiveOnuCount">—</div><div class="small text-muted" id="oltLiveOnuSub">Loading live readings…</div></div></div></div>
                  </div>
                  <div class="row g-3">${olts.length?olts.map(device=>`<div class="col-md-6 col-xl-4"><div class="card border h-100"><div class="card-body">
                    <div class="d-flex align-items-start gap-3"><div class="rounded-3 bg-success-subtle text-success p-3"><i class="bi bi-hdd-network fs-3"></i></div><div class="flex-grow-1"><div class="fw-bold">${esc(device.name||'Unnamed OLT')}</div><div class="small text-muted">${esc([device.vendor,device.model].filter(Boolean).join(' · ')||'OLT device')}</div><code>${esc(device.managementIp||'Management IP not set')}${device.managementPort?':'+esc(device.managementPort):''}</code></div></div>
                    <hr><div class="small d-flex justify-content-between"><span>Serial</span><strong>${esc(device.serialNumber||'—')}</strong></div>
                    <div class="small d-flex justify-content-between mt-1"><span>Location</span><strong>${esc(device.location||'—')}</strong></div>
                    <div class="small d-flex justify-content-between mt-1"><span>Login user</span><strong>${esc(device.managementUsername||'—')}</strong></div>
                    <div class="small d-flex justify-content-between mt-1"><span>Credentials</span><span class="badge ${device.hasManagementPassword?'text-bg-success':'text-bg-secondary'}">${device.hasManagementPassword?'Password stored encrypted':'Password not configured'}</span></div>
                    ${device.notes?'<div class="small mt-2"><span class="text-muted">Notes:</span> '+esc(device.notes)+'</div>':''}
                    <div class="small text-muted mt-2">Inventory last seen: ${esc(stamp(device.lastSeenAt))}</div>
                    <div class="d-flex flex-wrap gap-1 mt-2"><span class="badge text-bg-light border">${esc(device.vendor||'—')}</span><span class="badge text-bg-light border">${esc(device.technology?String(device.technology).toUpperCase():'—')}</span></div>
                    <div class="d-flex flex-wrap gap-1 mt-2" id="oltPonSummary-${esc(device.id)}"><span class="small text-muted">Loading PON summary…</span></div>
                    <div class="small mt-2">Last test: <strong>${esc(device.lastTestStatus||'Not tested')}</strong>${device.lastTestMessage?' — '+esc(device.lastTestMessage):''}${device.lastTestAt?' · '+esc(stamp(device.lastTestAt)):''}</div>
                    <div class="d-flex flex-wrap gap-2 mt-3"><button type="button" class="btn btn-sm btn-outline-primary" data-olt-action="test" data-olt-id="${esc(device.id)}">Test OLT Connection</button><button type="button" class="btn btn-sm btn-outline-success" data-olt-action="sync" data-olt-id="${esc(device.id)}">Sync ONUs</button><button type="button" class="btn btn-sm btn-outline-secondary" data-olt-action="automatch" data-olt-id="${esc(device.id)}">Auto-Match</button><button type="button" class="btn btn-sm btn-outline-secondary" data-olt-action="edit" data-olt-id="${esc(device.id)}">Edit</button><button type="button" class="btn btn-sm btn-outline-danger" data-olt-action="delete" data-olt-id="${esc(device.id)}">Delete</button></div>
                    <div class="d-flex flex-wrap gap-2 mt-2"><button type="button" class="btn btn-sm btn-outline-info" data-olt-action="hub-system" data-olt-id="${esc(device.id)}">${esc(mt('olt_system_info','OLT System Info'))}</button><button type="button" class="btn btn-sm btn-outline-warning" data-olt-action="hub-alarms" data-olt-id="${esc(device.id)}">${esc(mt('olt_alarms','Alarms'))}</button><button type="button" class="btn btn-sm btn-outline-info" data-olt-action="hub-pon" data-olt-id="${esc(device.id)}">${esc(mt('olt_pon_ports','PON Ports'))}</button><button type="button" class="btn btn-sm btn-outline-success" data-olt-action="hub-save" data-olt-id="${esc(device.id)}">${esc(mt('olt_save_config','Save Config'))}</button><button type="button" class="btn btn-sm btn-outline-danger" data-olt-action="hub-reboot" data-olt-id="${esc(device.id)}">${esc(mt('olt_reboot','Reboot OLT'))}</button></div>
                    <div id="oltHub-${esc(device.id)}" class="mt-3"></div>
                    <div id="oltDiag-${esc(device.id)}" class="small mt-2" role="status" aria-live="polite"></div>
                  </div></div></div>`).join(''):'<div class="col-12"><div class="card border-0"><div class="card-body text-center text-muted py-5">No OLT inventory records are registered yet.</div></div></div>'}</div>
                  <div id="oltAutoMatchWrap" class="d-none mt-4"><div class="card border"><div class="card-header d-flex flex-wrap justify-content-between align-items-center gap-2"><strong>Auto-Match results</strong><span id="oltAutoMatchCounts" class="small text-muted"></span><button class="btn btn-sm btn-outline-secondary" id="oltAutoMatchClose" type="button">Close</button></div>
                    <div class="card-body"><div id="oltAutoMatchMessage" class="small" role="status"></div><div id="oltAutoMatchBody"></div></div>
                  </div></div>
                  <div id="oltCreateWrap" class="d-none mt-4"><div class="card border-success"><div class="card-header d-flex justify-content-between align-items-center"><strong id="oltFormTitle">Register OLT inventory</strong><button class="btn btn-sm btn-outline-secondary" id="oltFormClose" type="button">Close</button></div>
                    <div class="card-body"><form id="oltCreateForm"><div class="row g-3">
                      <div class="col-md-6"><label class="form-label" for="oltName">Device name *</label><input id="oltName" name="name" class="form-control" required maxlength="120"></div>
                      <div class="col-md-6"><label class="form-label" for="oltVendor">Vendor</label><select id="oltVendor" name="vendor" class="form-select"><option value="VSOL" selected>VSOL</option><option value="BDCOM">BDCOM</option><option value="C-Data">C-Data</option><option value="Huawei">Huawei</option><option value="ZTE">ZTE</option></select></div>
                      <div class="col-md-6"><label class="form-label" for="oltManagementIp">Management IP / IP-based URL</label><input id="oltManagementIp" name="managementIp" class="form-control" placeholder="172.21.21.2"></div>
                      <div class="col-md-6"><label class="form-label" for="oltManagementPort">Management port</label><input id="oltManagementPort" name="managementPort" type="number" min="1" max="65535" class="form-control"></div>
                      <div class="col-md-6"><label class="form-label" for="oltManagementUsername">Management username</label><input id="oltManagementUsername" name="managementUsername" class="form-control" maxlength="160" autocomplete="off"></div>
                      <div class="col-md-6"><label class="form-label" for="oltManagementPassword">Management password</label><input id="oltManagementPassword" name="managementPassword" type="password" class="form-control" maxlength="1024" autocomplete="new-password"></div>
                      <div class="col-md-6"><label class="form-label" for="oltSerialNumber">Serial number</label><input id="oltSerialNumber" name="serialNumber" class="form-control" maxlength="160"></div>
                      <div class="col-md-6"><label class="form-label" for="oltLocation">Location</label><input id="oltLocation" name="location" class="form-control" maxlength="240"></div>
                    </div><div id="oltFormMessage" class="small mt-3" role="status"></div><div class="d-flex justify-content-end gap-2 mt-3"><button class="btn btn-outline-secondary" id="oltFormCancel" type="button">Cancel</button><button class="btn btn-success" id="oltFormSubmit" type="submit">Save OLT inventory</button></div></form></div>
                  </div></div>
                </section>`;
                const drawer=document.getElementById('oltCreateWrap');
                const closeDrawer=()=>drawer?.classList.add('d-none');
                void loadOltOutageBanner('oltOutageBannerHost');
                document.getElementById('oltRefreshBtn')?.addEventListener('click',()=>void loadOltManagement(activeMode));
                document.getElementById('oltMikrotikBtn')?.addEventListener('click',()=>{if(typeof window.loadDevices==='function')window.loadDevices();});
                document.getElementById('oltAddBtn')?.addEventListener('click',()=>{oltResetForm();drawer?.classList.remove('d-none');document.getElementById('oltName')?.focus();});
                document.getElementById('oltFormClose')?.addEventListener('click',closeDrawer);
                document.getElementById('oltFormCancel')?.addEventListener('click',closeDrawer);
                if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
                document.getElementById('oltAutoMatchClose')?.addEventListener('click',()=>document.getElementById('oltAutoMatchWrap')?.classList.add('d-none'));
                refreshOltLiveCounts();
                olts.forEach(device=>void oltHubLoad(device.id,'system'));
                const oltForm=document.getElementById('oltCreateForm'),oltSubmitBtn=document.getElementById('oltFormSubmit');
                const submitOltForm=async()=>{
                    const msg=document.getElementById('oltFormMessage');
                    if(!oltForm.reportValidity())throw new Error('Please fill required OLT fields.');
                    const payload=Object.fromEntries(new FormData(oltForm).entries());
                    payload.deviceType='olt';
                    if(oltEditingId&&!String(payload.managementPassword||'').trim())delete payload.managementPassword;
                    if(msg){msg.className='small text-muted';msg.textContent='Saving OLT inventory…';}
                    const url=oltEditingId?'/api/devices/'+encodeURIComponent(oltEditingId):'/api/devices';
                    const method=oltEditingId?'PUT':'POST';
                    await window.jsonFetchStrict(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                    oltResetForm();closeDrawer();
                    await loadOltManagement(activeMode);
                };
                if(oltForm&&oltSubmitBtn&&window.FazDirtySave){
                    oltDirtyApi=window.FazDirtySave.attach({container:oltForm,button:oltSubmitBtn,mode:'create',createLabel:'Save OLT inventory',errorElement:'#oltFormMessage',onSave:submitOltForm});
                }else if(oltForm){
                    oltForm.addEventListener('submit',async event=>{
                        event.preventDefault();
                        const msg=document.getElementById('oltFormMessage');
                        if(oltSubmitBtn)oltSubmitBtn.disabled=true;
                        try{await submitOltForm();}
                        catch(error){console.error('[OLT inventory] Save failed:',error);if(msg){msg.className='small text-danger';msg.textContent=error.message||'Unable to save OLT inventory';}}
                        finally{if(oltSubmitBtn)oltSubmitBtn.disabled=false;}
                    });
                }
                if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
            }catch(error){
                console.error('[OLT inventory] Load failed:',error);
                dynamic.innerHTML='<section class="admin-view p-3"><div class="alert alert-danger">'+esc(error.message||'Unable to load OLT inventory')+'</div></section>';
            }
        }

        async function renderOltHubListView(dynamic,mode){
            const esc=escapeHtml;
            const kind=mode==='alarms'?'alarms':'pon';
            const title=mode==='alarms'?mt('olt_alarms_logs','Alarms & Logs'):mt('olt_pon_ports','PON Ports');
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>'+esc(mt('olt_loading','Loading from OLT…'))+'</div></section>';
            const response=await jsonFetch('/api/devices');
            if(response?.success===false)throw new Error(response.message||'Unable to load device inventory');
            const devices=(Array.isArray(response)?response:(Array.isArray(response?.devices)?response.devices:[]))
                .filter(device=>String(device.deviceType||'').toLowerCase()==='olt');
            let ponSummaryByDevice={};
            if(kind==='pon'){
                try{
                    const st=await jsonFetch('/api/olt/status',{timeout:8000});
                    for(const d of (st.devices||[]))ponSummaryByDevice[d.id]=Array.isArray(d.ponSummary)?d.ponSummary:[];
                }catch(_){/* counts are best-effort */}
            }
            dynamic.innerHTML='<section class="admin-view p-3" id="oltHubListView">'
                +'<div class="d-flex flex-wrap gap-2 align-items-center mb-3"><div class="me-auto">'
                +'<div class="small text-success fw-bold">'+esc(mt('olt_management','OLT Management'))+'</div>'
                +'<h3 class="mb-1">'+esc(title)+'</h3></div>'
                +'<button class="btn btn-outline-success" id="oltHubListRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>'+esc(mt('refresh','Refresh'))+'</button></div>'
                +(devices.length?devices.map(device=>'<div class="card border mb-3"><div class="card-body">'
                    +'<div class="fw-bold">'+esc(device.name||'OLT')+'</div>'
                    +'<div class="small text-muted">'+esc([device.vendor,device.model,device.managementIp].filter(Boolean).join(' · '))+'</div>'
                    +((ponSummaryByDevice[device.id]||[]).length?'<div class="d-flex flex-wrap gap-1 mt-2">'
                        +ponSummaryByDevice[device.id].map(p=>'<span class="badge text-bg-light border text-dark fw-normal"><strong>'+esc(p.ponPort)+'</strong>: '+Number(p.total||0)+' '+esc(mt('olt_onu_count','ONUs'))+' · <span class="text-success">'+Number(p.online||0)+' online</span></span>').join(' ')
                        +'</div>':'')
                    +'<div id="oltHub-'+esc(device.id)+'" class="mt-3"></div>'
                    +'<div id="oltDiag-'+esc(device.id)+'" class="small mt-2" role="status" aria-live="polite"></div>'
                    +'</div></div>').join('')
                    :'<div class="card border-0"><div class="card-body text-center text-muted py-5">No OLT inventory records are registered yet.</div></div>')
                +'</section>';
            document.getElementById('oltHubListRefreshBtn')?.addEventListener('click',()=>void loadOltManagement(mode));
            devices.forEach(device=>void oltHubLoad(device.id,kind));
        }
        async function loadIpPools(){
            purgeStuckBackdrops(); currentCustomerTitleKey=''; currentPaymentTitleKey=''; setPageTitleSafe('IP Pools');
            hideAdminViews(); removeHotspotView();
            const dynamic=document.getElementById('dynamicPageContent'); if(!dynamic)return; dynamic.style.display='block';
            dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="ipam-loading"><span class="spinner-border spinner-border-sm"></span> Loading saved IP pools…</div></section>';
            try{
                const response=await jsonFetch('/api/ip-pools'),pools=Array.isArray(response)?response:(response.pools||[]);
                ipPoolCache={}; pools.forEach(p=>{ipPoolCache[String(p.name||'').toLowerCase()]=p;});
                const esc=escapeHtml;
                const ipNum=function(ip){const a=String(ip||'').split('.');if(a.length!==4||a.some(x=>!/^\d{1,3}$/.test(x)||Number(x)>255))return null;return a.reduce((n,x)=>n*256+Number(x),0);};
                const countRange=function(value){let total=0;String(value||'').split(',').forEach(function(part){part=part.trim();let m=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);if(m){const n=ipNum(m[1]),prefix=Number(m[2]);if(n!==null&&prefix>=0&&prefix<=32)total+=Math.pow(2,32-prefix);return;}m=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})$/);if(m){const a=ipNum(m[1]),b=ipNum(m[2]);if(a!==null&&b!==null&&b>=a)total+=b-a+1;}else if(ipNum(part)!==null)total+=1;});return total;};
                const poolType=function(p){const s=(String(p.name)+' '+String(p.ranges)).toLowerCase();if(/cgnat|100\.64\.|100\.65\.|100\.66\.|100\.67\./.test(s))return 'CGNAT';if(/public|static/.test(s))return 'Static Public';if(/infra|management|mgmt|10\.10\./.test(s))return 'Infra / Management';if(/pppoe|ppp/.test(s))return 'PPPoE Local';return 'Other';};
                const rows=pools.map(p=>{const allocations=Array.isArray(p.allocations)?p.allocations:[];return Object.assign({},p,{allocations,totalIps:countRange(p.ranges),usedIps:allocations.length,type:poolType(p)});});
                const total=rows.reduce((n,p)=>n+p.totalIps,0),used=rows.reduce((n,p)=>n+p.usedIps,0),free=Math.max(0,total-used),util=total?Math.min(100,used/total*100):0;
                const health=function(pct){return pct>90?{label:'Critical',color:'#fb7185',cls:'ipam-critical'}:pct>80?{label:'Warning',color:'#fbbf24',cls:'ipam-warning'}:{label:'Healthy',color:'#34d399',cls:'ipam-healthy'};};
                const overall=health(util);
                const summary='<div class="ipam-metrics"><article class="ipam-metric ipam-metric-sky"><span>Total IP capacity</span><strong>'+total.toLocaleString()+'</strong><small>'+rows.length+' configured pools · range-derived</small></article><article class="ipam-metric ipam-metric-amber"><span>Allocated / in use</span><strong>'+used.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })+'</strong><small>Reported by RouterOS /ip/pool/used</small></article><article class="ipam-metric ipam-metric-green"><span>Free / available</span><strong>'+free.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })+'</strong><small>Range capacity minus reported allocations</small></article><article class="ipam-metric ipam-metric-util"><span>Overall utilization</span><div class="ipam-util-line"><strong>'+util.toFixed(1)+'%</strong><b class="'+overall.cls+'">'+overall.label+'</b></div><div class="ipam-meter"><i style="width:'+util+'%;background:'+overall.color+'"></i></div></article></div>';
                const cards=rows.map(function(p,index){const pct=p.totalIps?Math.min(100,p.usedIps/p.totalIps*100):0,h=health(pct),colors=['#10b981','#38bdf8','#a78bfa','#fbbf24','#fb7185','#2dd4bf'],accent=colors[index%colors.length];return '<article class="ipam-pool-card" data-pool-name="'+esc(p.name)+'" data-pool-id="'+esc(p.pool_id??'')+'" style="--ipam-accent:'+accent+'"><div class="ipam-pool-head"><div><span class="ipam-type">'+esc(p.type)+'</span><h4>'+esc(p.name)+'</h4></div><span class="ipam-badge '+h.cls+'">'+pct.toFixed(1)+'% used</span>'+(p.auto_assign_static_ip?'<span class="badge rounded-pill text-bg-success ms-1">Static IP: ON</span>':'')+'</div><div class="ipam-pool-data"><div><span>Pool range / CIDR</span><code>'+esc(p.ranges||'Not configured')+'</code></div><div><span>Local address / gateway</span><code>'+esc(p.localAddress||'Not reported')+'</code></div><div><span>Address capacity</span><strong>'+p.totalIps.toLocaleString()+'</strong></div><div><span>Used / available</span><strong>'+p.usedIps.toLocaleString()+' / '+Math.max(0,p.totalIps-p.usedIps).toLocaleString()+'</strong></div></div><div class="ipam-meter"><i style="width:'+pct+'%;background:'+h.color+'"></i></div><div class="ipam-pool-actions"><button type="button" class="btn btn-sm btn-outline-primary edit-pool-btn" data-name="'+esc(p.name)+'"><i class="bi bi-pencil-square me-1"></i>Edit range</button><button type="button" class="btn btn-sm btn-outline-secondary" disabled title="RouterOS does not expose an inactive-lease flush action for IP pools"><i class="bi bi-eraser me-1"></i>Flush inactive</button><button type="button" class="btn btn-sm btn-outline-info ipam-export-pool" data-name="'+esc(p.name)+'"><i class="bi bi-download me-1"></i>Export subnet</button><button type="button" class="btn btn-sm btn-outline-danger delete-pool-btn" data-name="'+esc(p.name)+'"><i class="bi bi-trash3 me-1"></i>' + esc(window.mt('mikrotik_delete', 'Delete')) + '</button></div></article>';}).join('');
                const allocations=rows.flatMap(p=>p.allocations.map(a=>Object.assign({},a,{poolName:p.name,type:p.type})));
                const types=[...new Set(rows.map(p=>p.type))];
                const options='<option value="">All pool types</option>'+types.map(t=>'<option value="'+esc(t)+'">'+esc(t)+'</option>').join('');
                dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="ipam-hero"><div><div class="ipam-eyebrow"><i class="bi bi-activity me-1"></i> NETWORK OPERATIONS / IPAM</div><h3>IP Pool &amp; Subnet Management</h3><p>Saved pool capacity and range health, with addresses currently allocated by RouterOS.</p><div class="ipam-live-note"><span></span> Saved in the panel · live allocations when the router answers</div></div><div class="ipam-toolbar"><button class="btn btn-outline-success" id="syncIpPoolBtn" onclick="syncIpPoolsFromMikrotik()"><i class="bi bi-arrow-repeat me-1"></i> Sync from MikroTik</button><button class="btn btn-outline-primary" id="pushIpPoolBtn" onclick="syncIpPoolsToMikrotik()"><i class="bi bi-cloud-upload me-1"></i> Sync from Panel</button><button class="btn btn-success" onclick="openAddIpPoolModal()"><i class="bi bi-plus-lg me-1"></i> Add IP Pool</button></div></div>'+summary+'<section class="ipam-section"><div class="ipam-section-head"><div><h4>Configured pools &amp; subnet health</h4><p>Amber above 80% utilization · red above 90%</p></div><span>'+rows.length+' pools</span></div><div class="ipam-grid">'+(cards||'<div class="ipam-empty">No custom IP pools found. Add a pool or sync from MikroTik.</div>')+'</div></section><section class="ipam-section ipam-table-section"><div class="ipam-section-head"><div><h4>IP allocation map</h4><p>Only live allocations reported by RouterOS are shown; free IPs are summarized above.</p></div><span id="ipamRowCount">'+allocations.length+' live allocations</span></div><div class="ipam-filters"><input id="ipamSearch" class="form-control" placeholder="Search IP / pool / owner / MAC / info" aria-label="Search IP allocations"><select id="ipamTypeFilter" class="form-select">'+options+'</select><select id="ipamStatusFilter" class="form-select"><option value="">All reported statuses</option><option value="in-use">In use</option></select></div><div class="table-responsive"><table class="table ipam-table align-middle mb-0"><thead><tr><th>IP address</th><th>Assigned user / owner</th><th>MAC / info</th><th>Status</th><th>Pool tag</th><th class="text-end">Quick actions</th></tr></thead><tbody id="ipamAllocationRows"></tbody></table></div><div class="ipam-table-foot">RouterOS pool usage does not provide DHCP lease status, MAC address, blacklist status or traffic counters for every pool entry. Those fields are not fabricated.</div></section></section>';
                const tableBody=document.getElementById('ipamAllocationRows');
                const renderAllocations=function(){const q=(document.getElementById('ipamSearch')?.value||'').trim().toLowerCase(),type=document.getElementById('ipamTypeFilter')?.value||'',status=document.getElementById('ipamStatusFilter')?.value||'';const filtered=allocations.filter(a=>(!q||[a.address,a.poolName,a.owner,a.info].some(x=>String(x||'').toLowerCase().includes(q)))&&(!type||a.type===type)&&(!status||status==='in-use'));if(!tableBody)return;tableBody.innerHTML=filtered.length?filtered.map(a=>'<tr><td><code>'+esc(a.address)+'</code></td><td>'+esc(a.owner||a.info||'RouterOS allocation')+'</td><td><span class="ipam-muted">'+esc(a.info||'Not provided by pool API')+'</span></td><td><span class="ipam-badge ipam-healthy">In use</span></td><td><span class="ipam-pool-tag">'+esc(a.poolName)+'</span></td><td class="text-end"><button class="btn btn-sm btn-outline-info ipam-view-usage" data-ip="'+esc(a.address)+'" data-pool="'+esc(a.poolName)+'" title="Allocation details"><i class="bi bi-info-circle"></i></button></td></tr>').join(''):'<tr><td colspan="6" class="text-center py-5 ipam-muted">No live allocations match these filters.</td></tr>';const count=document.getElementById('ipamRowCount');if(count)count.textContent=filtered.length+' of '+allocations.length+' live allocations';};
                document.getElementById('ipamSearch').addEventListener('input',renderAllocations);document.getElementById('ipamTypeFilter').addEventListener('change',renderAllocations);document.getElementById('ipamStatusFilter').addEventListener('change',renderAllocations);renderAllocations();
                dynamic.querySelectorAll('.ipam-export-pool').forEach(function(button){button.addEventListener('click',function(){const p=rows.find(x=>x.name===button.dataset.name);if(!p)return;const data=[['name','type','ranges','localAddress','totalIps','usedIps','availableIps'],[p.name,p.type,p.ranges,p.localAddress,p.totalIps,p.usedIps,Math.max(0,p.totalIps-p.usedIps)]].map(row=>row.map(x=>'"'+String(x??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([data],{type:'text/csv;charset=utf-8;'}));const link=document.createElement('a');link.href=url;link.download=p.name.replace(/[^a-z0-9_-]/gi,'_')+'.csv';link.click();URL.revokeObjectURL(url);});});
                dynamic.querySelectorAll('.ipam-view-usage').forEach(function(button){button.addEventListener('click',function(){alert('RouterOS reports '+button.dataset.ip+' as allocated in pool '+button.dataset.pool+'. Traffic/MAC details are not exposed by this pool-usage endpoint.');});});
                if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
            }catch(error){dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="alert alert-danger m-3"><i class="bi bi-exclamation-triangle me-2"></i>'+escapeHtml(error.message)+'</div></section>';}
        }

                let currentPackageEdit = null;

        function openCreatePlanModal() {
            openPlanModal(null);
        }

        function planDataAttr(value) {
            return escapeHtml(value ?? '');
        }

        function ensurePlanModal() {
            let el=document.getElementById('planModal');
            if(el) return el;
            document.body.insertAdjacentHTML('beforeend',
                '<div class="modal fade" id="planModal" tabindex="-1" aria-hidden="true">' +
                '<div class="modal-dialog modal-lg modal-dialog-centered"><div class="modal-content">' +
                '<form id="planForm"><input type="hidden" id="planId" value=""><div class="modal-header"><div><h5 class="modal-title" id="planModalTitle">Create Plan</h5><div class="small text-muted">MikroTik PPP Profile</div></div><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
                '<div class="modal-body"><div class="row g-3">' +
                '<div class="col-md-6"><label class="form-label">Plan Name *</label><input id="planName" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Exact Monthly Price (৳) *</label><input id="planPrice" type="number" step="0.01" min="0.01" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Duration (Months)</label><input id="planDuration" type="number" min="1" value="1" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Bandwidth / Rate Limit (Optional)</label><input id="planRateLimit" class="form-control" placeholder="e.g. 100M/100M"></div>' +
                '<div class="col-md-6"><label class="form-label">Local Address (Gateway IP / Pool)</label><input id="planLocalAddress" class="form-control" placeholder="e.g. 10.0.0.1 or local-pool"></div>' +
                '<div class="col-md-6"><label class="form-label">Remote Address / IP Pool</label><select id="planRemoteAddress" class="form-select"><option value="">No pool / direct address</option></select></div>' +
                '<div class="col-md-6"><label class="form-label">DNS Servers</label><input id="planDnsServer" class="form-control" placeholder="8.8.8.8, 1.1.1.1"></div>' +
                '<div class="col-md-6"><label class="form-label">Change TCP MSS</label><select id="planChangeTcpMss" class="form-select"><option value="yes">yes</option><option value="no">no</option><option value="default">default</option></select></div>' +
                '<div class="col-12"><hr class="my-1"><div class="fw-bold" data-key="fup_title">FUP (Data Cap)</div></div>' +
                '<div class="col-md-4"><div class="form-check form-switch mt-4"><input class="form-check-input" type="checkbox" id="planFupEnabled"><label class="form-check-label" for="planFupEnabled" data-key="fup_enable">Enable FUP data cap</label></div></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_cap_gb">Data cap (GB)</label><input id="planFupCapGb" type="number" min="0.1" step="0.1" class="form-control" placeholder="e.g. 300"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_throttled_speed">Throttled speed</label><input id="planFupRateLimit" class="form-control" placeholder="e.g. 2M/2M"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_profile">Throttle profile (blank = auto)</label><input id="planFupThrottleProfile" class="form-control" placeholder="PlanName-FUP"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_reset">Reset rule</label><select id="planFupResetMode" class="form-select"><option value="cycle" data-key="fup_reset_cycle">Billing cycle</option><option value="monthly_1st" data-key="fup_reset_monthly">Monthly (1st)</option><option value="daily" data-key="fup_reset_daily">Daily (resets 12:00 AM)</option></select></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_warn_percent">Warn at (%)</label><input id="planFupWarnPercent" type="number" min="1" max="99" value="80" class="form-control"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_action_mode">Action when limit is reached</label><select id="planFupActionMode" class="form-select"><option value="throttle" data-key="fup_action_throttle">Throttle speed</option><option value="warn_only" data-key="fup_action_warn_only">Warn only (polite upgrade request, no throttle)</option></select></div>' +
                '</div></div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button id="planSaveBtn" class="btn btn-theme">Save &amp; Sync to MikroTik</button></div>' +
                '</form></div></div></div>'
            );
            el=document.getElementById('planModal');
            const pf=document.getElementById('planForm'),pb=document.getElementById('planSaveBtn');
            if(window.FazDirtySave&&pf&&pb&&!pb.dataset.fazDirtySaveBound){
                window.FazDirtySave.attach({container:pf,button:pb,mode:'create',createLabel:'Save &amp; Sync to MikroTik',onSave:()=>savePlan()});
            }
            return el;
        }

        async function populatePlanPools(selected='') {
            const select=document.getElementById('planRemoteAddress');
            if(!select)return;
            try{
                const data=await jsonFetch('/api/packages-admin/pools');
                select.innerHTML='<option value="">No pool / direct address</option>'+(data.pools||[]).map(p=>'<option value="'+planDataAttr(p.name)+'">'+planDataAttr(p.name)+' — '+planDataAttr(p.ranges||'')+'</option>').join('');
                select.value=selected||'';
                if(selected&&!select.value){
                    select.insertAdjacentHTML('beforeend','<option value="'+planDataAttr(selected)+'">'+planDataAttr(selected)+'</option>');
                    select.value=selected;
                }
            }catch(error){
                select.innerHTML='<option value="">Unable to load IP pools</option>';
                throw error;
            }
        }

        async function openPlanModal(plan=null){
            purgeStuckBackdrops();
            currentPackageEdit=plan||null;
            const el=ensurePlanModal();
            const idEl=document.getElementById('planId');
            if(idEl) idEl.value=plan?.id??'';
            document.getElementById('planModalTitle').textContent=plan?'Edit Plan':'Create Plan';
            document.getElementById('planName').value=plan?.plan_name||plan?.name||'';
            document.getElementById('planPrice').value=plan?.price??'';
            document.getElementById('planDuration').value=plan?.duration_months||1;
            document.getElementById('planRateLimit').value=plan?.rate_limit||'';
            document.getElementById('planLocalAddress').value=plan?.local_address||plan?.localAddress||'';
            document.getElementById('planDnsServer').value=plan?.dns_server||plan?.dnsServer||'';
            document.getElementById('planChangeTcpMss').value=plan?.change_tcp_mss||plan?.changeTcpMss||'default';
            const fupEnabledEl=document.getElementById('planFupEnabled'); if(fupEnabledEl)fupEnabledEl.checked=plan?.fup_enabled===true||plan?.fupEnabled===true;
            const fupCapEl=document.getElementById('planFupCapGb'); if(fupCapEl)fupCapEl.value=plan?.fupCapGb??(plan?.fup_cap_bytes?Number((Number(plan.fup_cap_bytes)/(1024**3)).toFixed(2)):'');
            const fupRateEl=document.getElementById('planFupRateLimit'); if(fupRateEl)fupRateEl.value=plan?.fup_rate_limit||plan?.fupRateLimit||'';
            const fupProfileEl=document.getElementById('planFupThrottleProfile'); if(fupProfileEl)fupProfileEl.value=plan?.fup_throttle_profile||plan?.fupThrottleProfile||'';
            const fupResetEl=document.getElementById('planFupResetMode'); if(fupResetEl)fupResetEl.value=plan?.fup_reset_mode||plan?.fupResetMode||'cycle';
            const fupWarnEl=document.getElementById('planFupWarnPercent'); if(fupWarnEl)fupWarnEl.value=plan?.fup_warn_percent??plan?.fupWarnPercent??80;
            const fupActionEl=document.getElementById('planFupActionMode'); if(fupActionEl)fupActionEl.value=(plan?.fup_action_mode||plan?.fupActionMode)==='warn_only'?'warn_only':'throttle';
            await populatePlanPools(plan?.remote_address||plan?.remoteAddress||plan?.pool_name||'');
            const pb=document.getElementById('planSaveBtn');
            if(pb&&pb._fazDirtySaveApi){
                pb._fazDirtySaveApi.setMode(plan?'edit':'create','Save &amp; Sync to MikroTik');
                pb._fazDirtySaveApi.refreshBaseline();
            }
            bootstrap.Modal.getOrCreateInstance(el).show();
        }

        async function savePlan(e){
            if(e)e.preventDefault();
            const button=document.getElementById('planSaveBtn');
            const helperOwned=Boolean(button?.dataset?.fazDirtySave);
            const old=button?.innerHTML;
            if(button&&!helperOwned){button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving & Syncing...';}
            try{
                const rawId=document.getElementById('planId')?.value ?? currentPackageEdit?.id ?? null;
                const cleanId=(rawId && rawId!=='undefined' && rawId!=='null' && String(rawId).trim()!=='') ? String(rawId).trim() : null;
                const payload={
                    id:cleanId,
                    planName:document.getElementById('planName').value.trim(),
                    price:document.getElementById('planPrice').value.trim(),
                    durationMonths:document.getElementById('planDuration')?.value || 1,
                    rateLimit:document.getElementById('planRateLimit')?.value?.trim() || null,
                    localAddress:document.getElementById('planLocalAddress')?.value?.trim() || null,
                    remoteAddress:document.getElementById('planRemoteAddress')?.value?.trim() || null,
                    dnsServer:document.getElementById('planDnsServer')?.value?.trim() || null,
                    changeTcpMss:document.getElementById('planChangeTcpMss')?.value || 'yes',
                    fupEnabled:document.getElementById('planFupEnabled')?.checked===true,
                    fupCapGb:document.getElementById('planFupCapGb')?.value || null,
                    fupRateLimit:document.getElementById('planFupRateLimit')?.value?.trim() || null,
                    fupThrottleProfile:document.getElementById('planFupThrottleProfile')?.value?.trim() || null,
                    fupResetMode:document.getElementById('planFupResetMode')?.value || 'cycle',
                    fupWarnPercent:document.getElementById('planFupWarnPercent')?.value || 80,
                    fupActionMode:document.getElementById('planFupActionMode')?.value || 'throttle'
                };
                const response=await fetch('/api/packages/save',{
                    method:'POST',
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(payload)
                });
                const data=await response.json().catch(()=>({}));
                if(!response.ok||data.success===false)throw new Error(data.message||'Failed to save and synchronize plan.');
                bootstrap.Modal.getInstance(document.getElementById('planModal'))?.hide();
                purgeStuckBackdrops();
                currentPackageEdit=null;
                await loadPlanPackages();
                alert(data.message||'Plan saved and synchronized with MikroTik.');
            }catch(error){
                console.error('[PLAN UI] Save & Sync error:',error);
                if(helperOwned)throw error;
                alert(error.message||'Failed to save plan.');
            }finally{
                if(button&&!helperOwned){button.disabled=false;button.innerHTML=old;}
            }
        }

async function deletePlan(id,name,btn){
            if(!id&&!name)return;
            if(!confirm('Are you sure you want to delete "'+(name||'')+'"?'))return;
            const run=async()=>{
                try{
                    const res=await fetch('/api/packages/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id||null,name:name||''})});
                    const data=await res.json().catch(()=>({}));
                    if(!res.ok||!data.success){alert('Delete Failed: '+(data.message||res.statusText||'Server error'));return;}
                    alert(data.message||('Plan "'+(name||'')+'" deleted successfully'));
                    if(typeof window.loadPlans==='function')await window.loadPlans();else await loadPlanPackages();
                }catch(err){alert('Network error while deleting plan: '+(err?.message||'Unknown error'));}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Deleting…'});
            return run();
        }

        async function syncPlansToMikrotik(){
            const button=document.getElementById('syncPlansToMikrotikBtn');
            const run=async()=>{
                try{
                    const data=await window.jsonFetchStrict('/api/packages/sync-to-mikrotik',{method:'POST',timeout:120000});
                    const failed=(data.results||[]).filter(item=>item.status==='failed');
                    const details=failed.slice(0,8).map(item=>item.name+': '+item.message).join('\\n');
                    alert((data.message||'Plan sync completed.')+(details?'\\n\\nFailed plans:\\n'+details:''));
                    if(typeof window.loadPlans==='function')await window.loadPlans();
                }catch(error){alert('Failed to sync plans from panel to MikroTik: '+(error?.message||'Unknown error'));}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing...'});
            return run();
        }

        async function syncPlansFromMikrotik() {
            const syncBtn = document.getElementById('syncPlansBtn') || document.querySelector('.sync-plans-btn');
            const run = async () => {
                try {
                    const data = await window.jsonFetchStrict('/api/packages/sync', { method: 'POST', timeout: 120000 });
                    alert(data.message || 'Sync completed successfully!');
                    if (typeof window.loadPlans === 'function') {
                        await window.loadPlans();
                    } else {
                        window.location.reload();
                    }
                } catch (err) {
                    alert('Failed to sync plans from MikroTik: ' + (err?.message || 'Unknown error'));
                }
            };
            if (syncBtn && window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(syncBtn, run, { busyLabel: 'Syncing...' });
            return run();
        }

        window.openCreatePlanModal = function() {
            currentPackageEdit = null;
            purgeStuckBackdrops();
            openPlanModal(null);
        };

        window.openPlanModal = openPlanModal;

        if(!window.__planPackageDelegationBound){
            document.addEventListener('click', function(e) {
                const createBtn = e.target.closest('#createPlanBtn, .create-plan-btn');
                if (createBtn) {
                    e.preventDefault();
                    window.openCreatePlanModal();
                    return;
                }

                const editBtn = e.target.closest('.edit-plan-btn');
                if (editBtn) {
                    e.preventDefault();
                    let plan = null;
                    try {
                        plan = JSON.parse(editBtn.getAttribute('data-plan-json') || '{}');
                    } catch (_) {
                        plan = {
                            id: editBtn.getAttribute('data-id') || '',
                            name: editBtn.getAttribute('data-name') || '',
                            price: editBtn.getAttribute('data-price') || '',
                            duration_months: editBtn.getAttribute('data-duration') || '1',
                            rate_limit: editBtn.getAttribute('data-ratelimit') || '',
                            local_address: editBtn.getAttribute('data-localaddress') || '',
                            remote_address: editBtn.getAttribute('data-remoteaddress') || '',
                            dns_server: editBtn.getAttribute('data-dnsserver') || '',
                            change_tcp_mss: editBtn.getAttribute('data-tcpmss') || 'default'
                        };
                    }

                    const idEl = document.getElementById('planId');
                    const nameEl = document.getElementById('planName');
                    const priceEl = document.getElementById('planPrice');
                    const durationEl = document.getElementById('planDuration');
                    const rateEl = document.getElementById('planRateLimit');
                    const localEl = document.getElementById('planLocalAddress');
                    const remoteEl = document.getElementById('planRemoteAddress');
                    const dnsEl = document.getElementById('planDnsServer');
                    const mssEl = document.getElementById('planChangeTcpMss');

                    if (idEl) idEl.value = editBtn.getAttribute('data-id') || plan.id || '';
                    if (nameEl) nameEl.value = editBtn.getAttribute('data-name') || plan.plan_name || plan.name || '';
                    if (priceEl) priceEl.value = editBtn.getAttribute('data-price') || plan.price || '';
                    if (durationEl) durationEl.value = editBtn.getAttribute('data-duration') || plan.duration_months || plan.duration || '1';
                    if (rateEl) rateEl.value = editBtn.getAttribute('data-ratelimit') || plan.rate_limit || plan.rateLimit || '';
                    if (localEl) localEl.value = editBtn.getAttribute('data-localaddress') || plan.local_address || plan.localAddress || '';
                    if (remoteEl) remoteEl.value = editBtn.getAttribute('data-remoteaddress') || plan.remote_address || plan.remoteAddress || plan.pool_name || '';
                    if (dnsEl) dnsEl.value = editBtn.getAttribute('data-dnsserver') || plan.dns_server || plan.dnsServer || '';
                    if (mssEl) mssEl.value = editBtn.getAttribute('data-tcpmss') || plan.change_tcp_mss || plan.changeTcpMss || 'default';

                    purgeStuckBackdrops();
                    openPlanModal(plan);
                    return;
                }

                const deleteBtn = e.target.closest('.delete-plan-btn');
                if (deleteBtn) {
                    e.preventDefault();
                    const planId = deleteBtn.getAttribute('data-id') || '';
                    const planName = deleteBtn.getAttribute('data-name') || '';
                    if (!planName) return;
                    if (!confirm('Are you sure you want to delete Plan "' + planName + '" from MikroTik and Database?')) return;

                    deletePlan(planId, planName).catch(function(error) {
                        console.error('[PLAN UI] Delete error:', error);
                        alert(error?.message || 'Network error while deleting plan.');
                    });
                }
            });

            document.addEventListener('submit', function(e) {
                const form = e.target.closest('#planForm, #createPlanForm');
                if (!form) return;
                e.preventDefault();
                savePlan(e);
            });

            window.__planPackageDelegationBound = true;
        }

        window.savePlan = savePlan;
        window.deletePlan = deletePlan;
        window.syncPlansFromMikrotik = syncPlansFromMikrotik;

        async function loadPlanPackages(){
            purgeStuckBackdrops();
            setPageTitleSafe('Plan & Packages');
            hideAdminViews();
            removeHotspotView();
            const d=await jsonFetch('/api/packages');
            const el=document.getElementById('dynamicPageContent');
            if(!el)return;
            el.style.display='block';
            const rows=(d.packages||[]).map((p,i)=>{
                const json=JSON.stringify(p).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026');
                return '<tr><td>'+(i+1)+'</td>' +
                    '<td><strong>'+escapeHtml(p.plan_name||p.name)+'</strong><div class="small text-muted">'+escapeHtml(p.profile_name||p.profile||'')+'</div></td>' +
                    '<td>'+escapeHtml(p.local_address||p.localAddress||p["local-address"]||'-')+'</td>' +
                    '<td><span class="badge bg-success-subtle text-success border">'+escapeHtml(p.remote_address||p.remoteAddress||p["remote-address"]||p.pool_name||'-')+'</span></td>' +
                    '<td>'+escapeHtml(p.dns_server||p.dnsServer||p["dns-server"]||'-')+'</td>' +
                    '<td class="font-monospace">'+escapeHtml(p.rate_limit||p.rateLimit||p["rate-limit"]||'-')+'</td>' +
                    '<td><strong>৳'+Number(p.price||0).toFixed(2)+'</strong></td>' +
                    '<td>'+Number(p.duration_months||p.duration||1)+' month(s)</td>' +
                    '<td><span class="badge bg-light text-dark border">'+escapeHtml(p.change_tcp_mss||p.changeTcpMss||p["change-tcp-mss"]||'default')+'</span></td>' +
                    '<td class="text-end pe-3">' +
                    '<button type="button" class="btn btn-sm btn-primary edit-plan-btn me-1" data-id="'+planDataAttr(p.id)+'" data-name="'+planDataAttr(p.plan_name||p.name)+'" data-price="'+planDataAttr(p.price)+'" data-duration="'+planDataAttr(p.duration_months||p.duration||1)+'" data-pool="'+planDataAttr(p.pool_name||'')+'" data-ratelimit="'+planDataAttr(p.rate_limit||p.rateLimit||p["rate-limit"]||'')+'" data-localaddress="'+planDataAttr(p.local_address||p.localAddress||p["local-address"]||'')+'" data-remoteaddress="'+planDataAttr(p.remote_address||p.remoteAddress||p["remote-address"]||'')+'" data-dnsserver="'+planDataAttr(p.dns_server||p.dnsServer||p["dns-server"]||'')+'" data-tcpmss="'+planDataAttr(p.change_tcp_mss||p.changeTcpMss||p["change-tcp-mss"]||'default')+'" data-plan-json="'+planDataAttr(json)+'"><i class="bi bi-pencil-square"></i> Edit</button>' +
                    '<button type="button" class="btn btn-sm btn-danger delete-plan-btn" data-id="'+planDataAttr(p.id)+'" data-name="'+planDataAttr(p.plan_name||p.name)+'"><i class="bi bi-trash3"></i> Delete</button>' +
                    '</td></tr>';
            }).join('');
            el.innerHTML='<section class="admin-view"><div class="card card-custom"><div class="card-header bg-white d-flex align-items-center"><h5 class="mb-0">Plan & Packages <span class="badge bg-success">'+(d.packages||[]).length+'</span></h5><div class="ms-auto d-flex gap-2"><button class="btn btn-success" id="syncPlansBtn" onclick="syncPlansFromMikrotik()"><i class="bi bi-arrow-repeat me-1"></i> Sync from MikroTik</button><button class="btn btn-outline-primary" id="syncPlansToMikrotikBtn" onclick="syncPlansToMikrotik()"><i class="bi bi-cloud-upload me-1"></i> Sync from Panel</button><button class="btn btn-primary" onclick="openCreatePlanModal()"><i class="bi bi-plus-lg me-1"></i> Create Plan</button></div></div><div class="table-responsive"><table class="table table-hover mb-0"><thead><tr><th>#</th><th>Plan / Profile</th><th>Local Address</th><th>Remote Address / IP Pool</th><th>DNS Servers</th><th>Rate Limit</th><th>Exact Bill</th><th>Duration</th><th>TCP MSS</th><th class="text-end">Actions</th></tr></thead><tbody>'+(rows||'<tr><td colspan="10" class="text-center py-4 text-muted">No plans found.</td></tr>')+'</tbody></table></div></div></section>';
        }
        window.loadPlans = loadPlanPackages;

        let currentPaymentChannel = '';
        let currentPaymentGateway = 'all';
        let currentPaymentServiceType = '';
        let currentPaymentTitleKey = '';
        let currentPaymentPage = 1;
        let currentPaymentUsers = [];
        let currentPaymentRows = [];
        let currentCustomerTitleKey = '';
        let currentCustomerFilter = 'all';
        let currentCustomerUsers = [];
        let trafficChart = null;
        let trafficTimer = null;
        let metricsTimer = null;
        let trafficPollInFlight = false;
        let metricsPollInFlight = false;


        let generalSettingsLoaded=false;
        function generalSettingsResult(id,message,ok=true){const el=document.getElementById(id);if(el){el.className='small mt-3 '+(ok?'text-success':'text-danger')+' fw-semibold';el.textContent=message;}}
        function generalWebhookRenderUrl(){const input=document.getElementById('generalWebhookPath'),out=document.getElementById('generalWebhookFullUrl');if(!input||!out)return;const value=input.value.trim();if(!value){out.textContent='Enter an endpoint path';return;}try{out.textContent=value.startsWith('/')?location.origin+value:new URL(value,location.origin).href;}catch(_){out.textContent=value;}}
        async function loadGeneralSettings(force=false){
          if(generalSettingsLoaded&&!force)return;
          try{
            const response=await jsonFetch('/api/settings/general'),s=response.settings||response.data||response,r=s.router||{},w=s.webhook||{},m=s.mfs||{};
            const rawEnabled=w.enabled??w.webhookEnabled??s.webhookEnabled??s.personal_payment_webhook_enabled;const webhookEnabled=rawEnabled===true||String(rawEnabled).trim().toLowerCase()==='true'||rawEnabled===1||rawEnabled==='1';
            const webhookUrl=w.url??w.webhookUrl??s.webhookUrl??s.personal_payment_webhook_url;
            document.getElementById('generalRouterHost').value=r.host||'';document.getElementById('generalRouterPort').value=r.port||8728;document.getElementById('generalRouterUser').value=r.user||'';document.getElementById('generalRouterPassword').value='';
            document.getElementById('generalRouterPasswordHint').textContent=r.passwordConfigured?'Password saved ('+(r.passwordSource==='environment'?'environment fallback':'database')+'). Leave blank to retain it.':'No password configured yet.';
            document.getElementById('generalWebhookPath').value=webhookUrl==null||String(webhookUrl)===''?'/api/webhooks/macrodroid-sms':String(webhookUrl);document.getElementById('generalWebhookEnabled').checked=webhookEnabled;document.getElementById('generalWebhookSecret').value='';
            document.getElementById('generalWebhookSecretHint').textContent=w.secretConfigured?'Secret is already saved. Leave blank to keep it unchanged.':'No secret configured yet.';
            document.getElementById('generalWebhookBadge').textContent=webhookEnabled?'Enabled':'Disabled';document.getElementById('generalWebhookBadge').className='badge ms-auto '+(webhookEnabled?'bg-success':'bg-secondary');
            document.getElementById('generalMfsBkash').value=String(m.bkash??m.mfs_bkash_number??s.mfs_bkash_number??'');document.getElementById('generalMfsNagad').value=String(m.nagad??m.mfs_nagad_number??s.mfs_nagad_number??'');document.getElementById('generalMfsRocket').value=String(m.rocket??m.mfs_rocket_number??s.mfs_rocket_number??'');document.getElementById('generalMfsUpay').value=String(m.upay??m.mfs_upay_number??s.mfs_upay_number??'');
            generalWebhookRenderUrl();generalSettingsLoaded=true;['router','generalWebhook','mfs'].forEach(k=>fazDirtySaveApis[k]?.refreshBaseline());
          }catch(error){generalSettingsResult('generalRouterResult',error.message||'Unable to load settings.',false);}
        }
        async function loadWebhookQuarantineLogs() {
          const tbody = document.getElementById('webhookLogsBody');
          const statusEl = document.getElementById('webhookLogsStatus');
          if (!tbody) return;
          tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-4">Loading webhook logs…</td></tr>';
          if (statusEl) statusEl.textContent = '';
          try {
            const res = await jsonFetch('/api/admin/webhook-settings/logs?limit=100');
            const rows = Array.isArray(res.logs) ? res.logs : [];
            if (statusEl) statusEl.textContent = rows.length ? (rows.length + ' recent quarantined webhook event(s)') : '';
            tbody.innerHTML = rows.length ? rows.map(row => {
              const dt = row.received_at ? new Date(row.received_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }) : '—';
              const payloadStr = typeof row.raw_payload === 'string' ? row.raw_payload : JSON.stringify(row.raw_payload || {});
              const preview = payloadStr.length > 220 ? payloadStr.slice(0, 220) + '…' : payloadStr;
              return '<tr>' +
                '<td class="text-nowrap small">' + escapeHtml(dt) + '</td>' +
                '<td><span class="badge text-bg-warning">' + escapeHtml(row.status || 'unmatched') + '</span></td>' +
                '<td><code class="small">' + escapeHtml(row.rejection_code || '—') + '</code></td>' +
                '<td><code class="small text-break">' + escapeHtml(preview) + '</code></td>' +
              '</tr>';
            }).join('') : '<tr><td colspan="4" class="text-center text-muted py-4">No quarantined webhook events recorded for this tenant.</td></tr>';
          } catch (error) {
            tbody.innerHTML = '<tr><td colspan="4" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load webhook logs.') + '</td></tr>';
          }
        }
        document.getElementById('webhookLogsRefreshBtn')?.addEventListener('click', () => { loadWebhookQuarantineLogs(); });
        function showGeneralSettingsSection(target) {
          const validTargets = ['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'];
          if (!validTargets.includes(target)) return false;
          document.querySelectorAll('.general-settings-panel').forEach(panel => {
            const key = panel.id.replace('general-settings-panel-', '');
            const visible = key === target || (target === 'payments' && (key === 'pgw' || key === 'webhook' || key === 'mfs'));
            panel.style.display = visible ? 'block' : 'none';
          });
          if (['brand', 'billing', 'sms', 'payments'].includes(target)) loadSystemSettings();
          if (target === 'webhooks') loadWebhookApiSettings();
          if (target === 'webhook-logs') loadWebhookQuarantineLogs();
          if (target === 'payments') {
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
          }
          if (target === 'automation-call' && typeof window.initAndroidGatewayAdminPanel === 'function') window.initAndroidGatewayAdminPanel();
          return true;
        }
        window.showGeneralSettingsSection = showGeneralSettingsSection;
        function syncGeneralSettingsSidebar(target) {
          const isApiWebhook = ['payments', 'webhooks', 'webhook-logs'].includes(target);
          const parent = document.querySelector(isApiWebhook ? '#sidebar .api-webhooks-toggle' : '#sidebar .general-settings-toggle');
          const submenu = document.getElementById(isApiWebhook ? 'api-webhooks-submenu' : 'general-settings-submenu');
          if (parent && submenu) {
            submenu.classList.add('show');
            parent.setAttribute('aria-expanded', 'true');
            const arrow = parent.querySelector('.arrow-icon');
            if (arrow) {
              arrow.classList.add('bi-chevron-up');
              arrow.classList.remove('bi-chevron-down');
            }
          }
          document.querySelectorAll('#sidebar [data-settings-nav]').forEach(item => {
            const active = item.dataset.settingsNav === target;
            item.classList.toggle('active', active);
            if (active) item.setAttribute('aria-current', 'page');
            else item.removeAttribute('aria-current');
          });
        }
        window.syncGeneralSettingsSidebar = syncGeneralSettingsSidebar;
        document.getElementById('generalWebhookPath')?.addEventListener('input',generalWebhookRenderUrl);
        document.getElementById('generalWebhookCopyBtn')?.addEventListener('click',async()=>{const value=document.getElementById('generalWebhookFullUrl')?.textContent||'';try{await navigator.clipboard.writeText(value);generalSettingsResult('generalWebhookResult','Full webhook URL copied.');}catch(_){generalSettingsResult('generalWebhookResult','Copy failed. Select and copy the URL manually.',false);}});
        const fazDirtySaveApis={};
        function attachDirtySave(key,formId,buttonId,onSave,extra={}){
          const form=document.getElementById(formId),button=document.getElementById(buttonId);
          if(!form||!button)return;
          if(window.FazDirtySave){fazDirtySaveApis[key]=window.FazDirtySave.attach({container:form,button:button,onSave:onSave,...extra});}
          else form.addEventListener('submit',async e=>{e.preventDefault();try{await onSave();}catch(_){}});
        }
        async function generalSettingsPost(url,payload,buttonId,resultId,loadingText){
          const btn=document.getElementById(buttonId),original=btn?.innerHTML,helperOwned=Boolean(btn?.dataset?.fazDirtySave);if(btn&&!helperOwned){btn.disabled=true;btn.innerHTML='<span class="spinner-border spinner-border-sm me-2"></span>'+loadingText;}
          try{const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(payload),cache:'no-store'});const d=await response.json().catch(()=>({}));if(!response.ok||d.success===false)throw new Error(d.message||d.error||'Settings request failed.');generalSettingsResult(resultId,d.message||'Settings saved successfully.');return d;}
          catch(error){generalSettingsResult(resultId,error.message||'Settings request failed.',false);throw error;}
          finally{if(btn&&!helperOwned){btn.disabled=false;btn.innerHTML=original;}}
        }
        document.getElementById('adminDiagnosticTestBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{try{const d=await generalSettingsPost('/api/admin/diagnostics/mikrotik-test',{},'adminDiagnosticTestBtn','generalRouterResult','Checking database & router…');const r=d.router&&typeof d.router==='object'?d.router:{};generalSettingsResult('generalRouterResult','Database '+(d.db||'unknown')+' · Router '+(d.routerStatus||'unknown')+' · '+(d.board||r.boardName||r.model||'MikroTik')+' · RouterOS '+(d.version||r.version||'unknown')+' · Uptime '+(d.uptime||r.uptime||'unknown'),Boolean(d.success));}catch(_){}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});return run();});
        document.getElementById('generalRouterTestBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{const badge=document.getElementById('generalRouterBadge');if(badge){badge.textContent='Testing…';badge.className='badge bg-info ms-auto';}try{const d=await generalSettingsPost('/api/settings/mikrotik/test',{host:document.getElementById('generalRouterHost').value.trim(),port:Number(document.getElementById('generalRouterPort').value),user:document.getElementById('generalRouterUser').value.trim(),password:document.getElementById('generalRouterPassword').value},'generalRouterTestBtn','generalRouterResult','Testing connection…');if(badge){badge.textContent='Connected · '+(d.router?.version||'RouterOS');badge.className='badge bg-success ms-auto';}generalSettingsResult('generalRouterResult','Connected to '+(d.router?.routerName||'MikroTik')+' · RouterOS '+(d.router?.version||'unknown')+' · '+(d.router?.model||'RouterOS device'));}catch(_){if(badge){badge.textContent='Connection failed';badge.className='badge bg-danger ms-auto';}}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});return run();});
        attachDirtySave('router','generalRouterForm','generalRouterSaveBtn',async()=>{await generalSettingsPost('/api/settings/mikrotik',{host:document.getElementById('generalRouterHost').value.trim(),port:Number(document.getElementById('generalRouterPort').value),user:document.getElementById('generalRouterUser').value.trim(),password:document.getElementById('generalRouterPassword').value},'generalRouterSaveBtn','generalRouterResult','Saving & syncing…');document.getElementById('generalRouterPassword').value='';generalSettingsLoaded=false;await loadGeneralSettings(true);});
        document.getElementById('generalRouterSyncBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{try{const d=await generalSettingsPost('/api/settings/mikrotik/sync',{},'generalRouterSyncBtn','generalRouterResult','Syncing profiles…');const v=d.sync||{};generalSettingsResult('generalRouterResult','Synced '+(v.pppoeProfiles||0)+' PPPoE profiles and '+(v.hotspotProfiles||0)+' Hotspot profiles. Existing customer and price records preserved.');}catch(_){}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Syncing…'});return run();});
        attachDirtySave('generalWebhook','generalWebhookForm','generalWebhookSaveBtn',async()=>{await generalSettingsPost('/api/settings/hotspot-webhook',{webhookUrl:document.getElementById('generalWebhookPath').value.trim(),webhookSecret:document.getElementById('generalWebhookSecret').value,webhookEnabled:document.getElementById('generalWebhookEnabled').checked},'generalWebhookSaveBtn','generalWebhookResult','Saving webhook…');document.getElementById('generalWebhookSecret').value='';generalSettingsLoaded=false;await loadGeneralSettings(true);});
        attachDirtySave('mfs','generalMfsForm','generalMfsSaveBtn',async()=>{const saved=await generalSettingsPost('/api/settings/general',{mfs:{bkash:document.getElementById('generalMfsBkash').value.trim(),nagad:document.getElementById('generalMfsNagad').value.trim(),rocket:document.getElementById('generalMfsRocket').value.trim(),upay:document.getElementById('generalMfsUpay').value.trim()}},'generalMfsSaveBtn','generalMfsResult','Saving numbers…');const accounts=saved?.data||saved?.accounts||{};if(accounts&&typeof accounts==='object'){for(const [id,key] of [['generalMfsBkash','bkash'],['generalMfsNagad','nagad'],['generalMfsRocket','rocket'],['generalMfsUpay','upay']]){const el=document.getElementById(id);if(el&&Object.prototype.hasOwnProperty.call(accounts,key))el.value=accounts[key]||'';}}generalSettingsLoaded=true;fazDirtySaveApis.mfs?.refreshBaseline();});


        let systemSettingsLoaded=false,systemSettingsCache={};
        let notificationHubTab='sms';
        const notificationEvents=[['payment','Payment'],['recharge','Recharge'],['renewal','Renewal'],['welcome','Welcome'],['expiry_warning','Expiring in 2 days'],['expired','Expired / Disconnection']];
        const notificationTypes=[['hotspot','Hotspot'],['pppoe','PPPoE']];
        const notificationChannels=[['sms','SMS'],['whatsapp','WhatsApp'],['email','Email']];
        function parseNotificationMapping(raw,fallback){try{const value=typeof raw==='string'?JSON.parse(raw||'{}'):raw;return value&&typeof value==='object'&&!Array.isArray(value)?value:{...fallback};}catch(_){return {...fallback};}}
        function renderNotificationMapping(containerId,mapping){
          const root=document.getElementById(containerId);if(!root)return;root.replaceChildren();
          const entries=Object.entries(mapping&&typeof mapping==='object'?mapping:{});
          for(const [key,value] of entries.length?entries:[['to','{to}'],['message','{message}']]){
            const row=document.createElement('div');row.className='row g-2 align-items-center';
            const keyCol=document.createElement('div');keyCol.className='col-5 col-md-4';
            const keyInput=document.createElement('input');keyInput.className='form-control form-control-sm notify-map-key';keyInput.maxLength=100;keyInput.placeholder='Provider key';keyInput.value=key;keyInput.setAttribute('aria-label','Provider parameter key');
            const valCol=document.createElement('div');valCol.className='col';
            const valInput=document.createElement('input');valInput.className='form-control form-control-sm notify-map-value';valInput.maxLength=500;valInput.placeholder='{to} / {message} / {token}';valInput.value=String(value??'');valInput.setAttribute('aria-label','Mapped value');
            const delCol=document.createElement('div');delCol.className='col-auto';const del=document.createElement('button');del.type='button';del.className='btn btn-sm btn-outline-danger';del.textContent='×';del.title='Remove parameter';del.addEventListener('click',()=>row.remove());
            keyCol.append(keyInput);valCol.append(valInput);delCol.append(del);row.append(keyCol,valCol,delCol);root.append(row);
          }
        }
        function collectNotificationMapping(containerId){
          const root=document.getElementById(containerId),mapping={};if(!root)return mapping;
          root.querySelectorAll('.row').forEach(row=>{const key=String(row.querySelector('.notify-map-key')?.value||'').trim(),value=String(row.querySelector('.notify-map-value')?.value??'');if(key)mapping[key]=value;});
          return mapping;
        }
        function addNotificationMapping(containerId){const root=document.getElementById(containerId);if(!root)return;const current=collectNotificationMapping(containerId);current['param_'+(Object.keys(current).length+1)]='';renderNotificationMapping(containerId,current);}
        function renderNotificationRules(settings={}){
          const body=document.getElementById('notificationRulesBody');if(!body)return;body.replaceChildren();
          for(const [type,typeLabel] of notificationTypes)for(const [event,eventLabel] of notificationEvents){
            const tr=document.createElement('tr');const tdType=document.createElement('td');tdType.textContent=typeLabel;const tdEvent=document.createElement('td');tdEvent.textContent=event==='expired'?(type==='pppoe'?'Expired / Disconnection':'Expired'):eventLabel;tr.append(tdType,tdEvent);
            for(const [channel,label] of notificationChannels){const td=document.createElement('td');td.className='text-center';const input=document.createElement('input');input.type='checkbox';input.className='form-check-input notify-rule';input.dataset.type=type;input.dataset.event=event;input.dataset.channel=channel;input.setAttribute('aria-label',typeLabel+' '+eventLabel+' '+label);const key='notification_rule_'+type+'_'+event+'_'+channel+'_enabled';input.checked=String(settings[key]??((type==='pppoe'&&channel==='sms'&&['payment','expiry_warning','expired','renewal'].includes(event))||(type==='hotspot'&&channel==='sms'&&['payment','recharge','renewal','welcome'].includes(event))))==='true';td.append(input);tr.append(td);}
            body.append(tr);
          }
          const outageEn=document.getElementById('oltOutageAlertEnabled');
          if(outageEn)outageEn.checked=String(settings.olt_outage_alert_enabled??'true')!=='false';
          const outageMin=document.getElementById('oltOutageMinOfflineCount');
          if(outageMin)outageMin.value=String(settings.olt_outage_min_offline_count||'3');
          const outageCool=document.getElementById('oltOutageCooldownMinutes');
          if(outageCool)outageCool.value=String(settings.olt_outage_cooldown_minutes||'30');
          const outagePhones=document.getElementById('oltOutageAlertPhones');
          if(outagePhones)outagePhones.value=String(settings.olt_outage_alert_phones||'');
          const outageEmails=document.getElementById('oltOutageAlertEmails');
          if(outageEmails)outageEmails.value=String(settings.olt_outage_alert_emails||'');
          const rhEn=document.getElementById('routerHealthAlertEnabled');
          if(rhEn)rhEn.checked=String(settings.router_health_alert_enabled??'true')!=='false';
          const rhCpu=document.getElementById('routerCpuThresholdPct');
          if(rhCpu)rhCpu.value=String(settings.router_cpu_threshold_pct||'85');
          const rhRam=document.getElementById('routerRamThresholdPct');
          if(rhRam)rhRam.value=String(settings.router_ram_threshold_pct||'90');
          const rhWan=document.getElementById('routerWanThresholdPct');
          if(rhWan)rhWan.value=String(settings.router_wan_threshold_pct||'90');
          const rhCool=document.getElementById('routerHealthCooldownMinutes');
          if(rhCool)rhCool.value=String(settings.router_health_cooldown_minutes||'30');
        }
        function toggleSmsProviderFields(){
          let mode=document.getElementById('setSmsMode')?.value||'disabled';
          if(mode==='bulk_sms')mode='custom_http';
          const preset=document.getElementById('smsPresetWrap'),http=document.getElementById('smsHttpFields'),android=document.getElementById('smsAndroidFields'),note=document.getElementById('smsModeNote');
          if(preset)preset.style.display=mode==='provider_preset'?'block':'none';
          if(http)http.style.display=['provider_preset','custom_http'].includes(mode)?'block':'none';
          if(android)android.style.display=mode==='personal_device'?'block':'none';
          if(note){note.textContent=mode==='disabled'?'SMS delivery is disabled. No outbound SMS will be sent.':mode==='personal_device'?'SMS will be sent through your Android phone gateway and physical SIM.':'Provider-specific fields and parameter mapping are used to build the outbound HTTP request.';}
        }
        function setNotificationTab(tab){
          notificationHubTab=tab;
          document.querySelectorAll('[data-notify-tab]').forEach(button=>button.classList.toggle('active',button.dataset.notifyTab===tab));
          document.querySelectorAll('[data-notify-panel]').forEach(panel=>panel.style.display=panel.dataset.notifyPanel===tab?'block':'none');
          const saveButton=document.getElementById('systemSmsSaveBtn'),saveResult=document.getElementById('systemSmsResult');
          if(saveButton)saveButton.style.display=['templates','broadcast','sms-history'].includes(tab)?'none':'';
          if(saveResult)saveResult.style.display=['templates','broadcast'].includes(tab)?'none':'';
          if(tab==='whatsapp')refreshWhatsAppStatus();
          if(tab==='templates')loadNotificationTemplates();
          if(tab==='broadcast'){populateBroadcastPopZoneFilters().finally(()=>{loadBroadcastAudienceCount();loadBroadcastHistory();});}
          if(tab==='sms-history'){smsHistoryPage=0;loadSmsHistory();}
        }
        let notificationTemplateCache=[];
        let activeBroadcastId=null;
        let broadcastPollTimer=null;
        const notificationTemplateDefaults={
          pppoe_expired:'প্রিয় {name}, আপনার {company_name} সংযোগের মেয়াদ আজ শেষ হয়েছে এবং সংযোগটি সাময়িকভাবে বন্ধ রয়েছে। সংযোগটি পুনরায় চালু করতে রিচার্জ করুন। ধন্যবাদ।',
          hotspot_expired:'প্রিয় {name}, আপনার হটস্পট প্যাকেজের মেয়াদ শেষ হয়েছে। ইন্টারনেট সেবা পেতে নতুন প্যাকেজ ক্রয় করুন।',
          pppoe_renewal:'Dear {name}, your {company_name} service renewal is complete. New expiry: {expiry_date}.',
          pppoe_payment:'Dear {name}, payment of Tk {amount} received. Your service is active until {expiry_date}. Thank you, {company_name}.',
          pppoe_expiry_warning:'Dear {name}, your internet package expires on {expiry_date}. Please renew to avoid interruption. {company_name}.',
          hotspot_purchase:'Dear {name}, your Hotspot package {package} purchase is confirmed for Tk {amount}.',
          hotspot_renewal:'Dear {name}, your Hotspot package {package} has been renewed. Valid until {expiry_date}.',
          hotspot_expiry_warning:'Dear {name}, your Hotspot package expires on {expiry_date}. Please recharge to continue.',
          welcome_message:'Welcome to {company_name}, {name}! Your account {username} is ready.'
        };
        function notificationTemplatePreview(){
          const body=document.getElementById('notifyTemplateBody'),preview=document.getElementById('notifyTemplatePreview'),length=document.getElementById('notifyTemplatePreviewLength'),count=document.getElementById('notifyTemplateCharCount');
          if(!body||!preview)return;
          const sample={name:'Alex Rahman',username:'alex017',package:'30 Mbps Package',amount:'525',expiry_date:'31/10/2026',company_name:(document.body.dataset.voucherBrand||'FAZ NETWORK')};
          const rendered=body.value.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g,(all,key)=>Object.prototype.hasOwnProperty.call(sample,key)?sample[key]:all);
          preview.textContent=rendered||'Your message preview will appear here.';
          if(length)length.textContent=rendered.length+' characters';
          if(count)count.textContent=body.value.length+' / 4000';
        }
        function selectedNotificationTemplate(){
          const event=document.getElementById('notifyTemplateEvent')?.value||'pppoe_renewal',channel=document.getElementById('notifyTemplateChannel')?.value||'whatsapp';
          const saved=notificationTemplateCache.find(t=>t.event_key===event&&t.channel===channel);
          const body=document.getElementById('notifyTemplateBody'),active=document.getElementById('notifyTemplateActive'),subject=document.getElementById('notifyTemplateSubject'),subjectWrap=document.getElementById('notifyTemplateSubjectWrap');
          if(body)body.value=saved?(channel==='email'?(saved.email_body||saved.template_body):saved.template_body):(notificationTemplateDefaults[event]||'Dear {name}, {company_name} notification.');
          const subjectDefaults={pppoe_renewal:'Service renewal confirmed - {company_name}',pppoe_payment:'Payment confirmation - {company_name}',pppoe_expiry_warning:'Service expiry reminder - {company_name}',pppoe_expired:'Internet service expired - {company_name}',hotspot_purchase:'Hotspot purchase confirmed - {company_name}',hotspot_renewal:'Recharge confirmation - {company_name}',hotspot_expiry_warning:'Hotspot expiry reminder - {company_name}',hotspot_expired:'Hotspot package expired - {company_name}',welcome_message:'Welcome to {company_name}'};
          if(subject)subject.value=saved&&saved.email_subject?saved.email_subject:(subjectDefaults[event]||'Notification from {company_name}');
          if(subjectWrap)subjectWrap.style.display=channel==='email'?'block':'none';
          if(active)active.checked=saved?Boolean(saved.is_active):true;
          notificationTemplatePreview();
        }
        async function loadNotificationTemplates(){
          const result=document.getElementById('notifyTemplateResult');
          try{
            const response=await fetch('/api/settings/notifications/templates',{credentials:'same-origin',cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to load templates.');
            notificationTemplateCache=Array.isArray(data.templates)?data.templates:[];
            selectedNotificationTemplate();
            if(result){result.className='small mt-3 text-muted';result.textContent='Loaded '+notificationTemplateCache.length+' saved template(s). Unsaved events use the default message until saved.';}
          }catch(error){if(result){result.className='small mt-3 text-danger';result.textContent=error.message||'Unable to load templates.';}}
        }
        async function saveNotificationTemplate(){
          const button=document.getElementById('notifyTemplateSaveBtn'),result=document.getElementById('notifyTemplateResult');
          const payload={event_key:document.getElementById('notifyTemplateEvent').value,channel:document.getElementById('notifyTemplateChannel').value,template_body:document.getElementById('notifyTemplateBody').value,email_body:document.getElementById('notifyTemplateBody').value,email_subject:document.getElementById('notifyTemplateSubject').value,is_active:document.getElementById('notifyTemplateActive').checked};
          if(button)button.disabled=true;
          try{
            const response=await fetch('/api/settings/notifications/templates',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(payload),cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to save template.');
            notificationTemplateCache=notificationTemplateCache.filter(t=>!(t.event_key===payload.event_key&&t.channel===payload.channel));notificationTemplateCache.push(data.template);
            if(result){result.className='small mt-3 text-success fw-semibold';result.textContent=data.message||'Template saved.';}
          }catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to save template.';}}
          finally{if(button)button.disabled=false;}
        }
        function broadcastEscape(value){const node=document.createElement('span');node.textContent=value==null?'':String(value);return node.innerHTML;}
        function broadcastPreview(){
          const message=document.getElementById('broadcastMessage'),preview=document.getElementById('broadcastPreview'),count=document.getElementById('broadcastMessageCount');
          if(!message||!preview)return;
          const sample={name:'Alex Rahman',username:'alex017',package:'30 Mbps Package',amount:'525',expiry_date:'31/10/2026',company_name:(document.body.dataset.voucherBrand||'FAZ NETWORK')};
          preview.textContent=message.value.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g,(all,key)=>Object.prototype.hasOwnProperty.call(sample,key)?sample[key]:all)||'Your broadcast preview will appear here.';
          if(count)count.textContent=message.value.length+' / 4000';
        }
        async function populateBroadcastPopZoneFilters(){
          const popSel=document.getElementById('broadcastPopFilter'),zoneSel=document.getElementById('broadcastZoneFilter');
          if(!popSel&&!zoneSel)return;
          try{
            const [pops,zones]=await Promise.all([
              ensureCustomerFilterPopOptions().catch(()=>[]),
              ensureCustomerZoneOptions().catch(()=>[])
            ]);
            if(popSel&&popSel.tagName==='SELECT'){
              const prev=popSel.value;
              popSel.innerHTML='<option value="">All POPs</option>'+pops.map(p=>'<option value="'+broadcastEscape(p.id)+'">'+broadcastEscape(p.name||('POP #'+p.id))+'</option>').join('');
              if(prev)popSel.value=prev;
            }
            if(zoneSel&&zoneSel.tagName==='SELECT'){
              const prevZ=zoneSel.value,selectedPop=String(popSel?.value||'');
              const visibleZones=selectedPop?zones.filter(z=>!z.pop_id||String(z.pop_id)===selectedPop):zones;
              zoneSel.innerHTML='<option value="">All Zones</option>'+visibleZones.filter(z=>z.is_active!==false).map(z=>'<option value="'+broadcastEscape(z.id)+'">'+broadcastEscape(z.name)+(z.pop_name?' ('+broadcastEscape(z.pop_name)+')':'')+'</option>').join('');
              if(prevZ)zoneSel.value=prevZ;
            }
          }catch(_){}
        }
        async function loadBroadcastAudienceCount(){
          const group=document.getElementById('broadcastAudience')?.value||'all',count=document.getElementById('broadcastRecipientCount'),note=document.getElementById('broadcastRecipientNote');
          if(count)count.textContent='…';if(note)note.textContent='Counting unique valid phone numbers…';
          try{const bq=new URLSearchParams({group,cooldownDays:document.getElementById('broadcastCooldown')?.value||'',package:document.getElementById('broadcastPackageFilter')?.value.trim()||'',popId:document.getElementById('broadcastPopFilter')?.value||'',zoneId:document.getElementById('broadcastZoneFilter')?.value||''});const response=await fetch('/api/notifications/audience-count?'+bq,{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to count recipients.');if(count)count.textContent=Number(data.count||0).toLocaleString();if(note)note.textContent='Unique recipients with valid Bangladesh mobile numbers.';}
          catch(error){if(count)count.textContent='—';if(note)note.textContent=error.message||'Unable to count recipients.';}
        }
        function renderBroadcastHistory(rows){
          const box=document.getElementById('broadcastHistory');if(!box)return;
          if(!rows||!rows.length){box.textContent='No broadcasts recorded yet.';return;}
          box.innerHTML='<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>Created</th><th>Title</th><th>Audience</th><th>Delivery</th><th>Status</th></tr></thead><tbody>'+rows.map(row=>'<tr><td>'+broadcastEscape(row.created_at?new Date(row.created_at).toLocaleString():'—')+'</td><td>'+broadcastEscape(row.title)+'</td><td>'+broadcastEscape(row.audience)+'</td><td>'+Number(row.success_count||0)+' / '+Number(row.total_recipients||0)+' <span class="text-danger">('+Number(row.failed_count||0)+' failed)</span></td><td>'+broadcastEscape(row.status)+'</td></tr>').join('')+'</tbody></table></div>';
        }
        async function loadBroadcastHistory(){
          try{const response=await fetch('/api/notifications/broadcast/history',{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to load history.');renderBroadcastHistory(data.broadcasts||[]);}
          catch(error){const box=document.getElementById('broadcastHistory');if(box)box.textContent=error.message||'Unable to load broadcast history.';}
        }
        let smsHistoryPage=0,smsHistoryPageSize=25,smsHistoryRowsCache=[],smsHistoryTotalRows=0,smsHistoryDebounce=null;
        function smsHistoryEscape(value){const node=document.createElement('span');node.textContent=value==null?'':String(value);return node.innerHTML;}
        function smsHistoryFilters(){return {userType:document.getElementById('smsHistoryUserType')?.value||'all',search:document.getElementById('smsHistorySearch')?.value.trim()||'',channel:document.getElementById('smsHistoryChannel')?.value||'',status:document.getElementById('smsHistoryStatus')?.value||'',event:document.getElementById('smsHistoryEvent')?.value||'',from:document.getElementById('smsHistoryFrom')?.value||'',to:document.getElementById('smsHistoryTo')?.value||'',limit:smsHistoryPageSize,offset:smsHistoryPage*smsHistoryPageSize};}
        function smsHistoryQueryString(filters){return new URLSearchParams(Object.entries(filters).filter(([,v])=>v!==''&&v!==null&&v!==undefined)).toString();}
        function smsHistoryDate(value){if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?String(value):date.toLocaleString();}
        function renderSmsHistory(data){
          const rows=Array.isArray(data.logs)?data.logs:[],body=document.getElementById('smsHistoryRows');smsHistoryRowsCache=rows;smsHistoryTotalRows=Number(data.total||0);
          const stats=data.stats||{};[['smsHistoryTotal',stats.total],['smsHistorySent',stats.sent],['smsHistoryFailed',stats.failed],['smsHistorySkipped',stats.skipped]].forEach(([id,value])=>{const el=document.getElementById(id);if(el)el.textContent=Number(value||0).toLocaleString();});
          if(body)body.innerHTML=rows.length?rows.map(row=>{const status=String(row.status||'failed'),channel=String(row.channel||'sms'),recipient=String(row.recipient_address||row.recipient_phone||''),badge=status==='sent'?'text-bg-success':status==='failed'?'text-bg-danger':'text-bg-secondary',details=row.error||(row.http_status?'HTTP '+row.http_status:status==='sent'?'Accepted by provider':status==='skipped'?'Skipped':'No provider details'),gateway=row.gateway_mode||(channel==='whatsapp'?'Baileys':channel==='email'?'Email provider':'SMS gateway');return '<tr><td><input type="checkbox" class="form-check-input sms-history-select sms-history-select-control" value="'+Number(row.id)+'" aria-label="Select history record"></td><td class="text-nowrap">'+smsHistoryEscape(smsHistoryDate(row.created_at))+'</td><td><span class="badge '+(channel==='sms'?'text-bg-primary':channel==='whatsapp'?'text-bg-success':'text-bg-info')+'">'+smsHistoryEscape(channel.toUpperCase())+'</span></td><td class="text-nowrap"><span class="font-monospace">'+smsHistoryEscape(recipient)+'</span><button type="button" class="btn btn-link btn-sm p-0 ms-1 sms-history-copy" data-recipient="'+smsHistoryEscape(recipient)+'" aria-label="Copy recipient"><i class="bi bi-copy"></i></button></td><td style="min-width:220px;max-width:360px"><div class="text-break">'+smsHistoryEscape(row.message)+'</div></td><td>'+smsHistoryEscape(row.event_key)+'</td><td>'+smsHistoryEscape(gateway)+'</td><td><span class="badge '+badge+'">'+smsHistoryEscape(status==='sent'?'Accepted':status)+'</span></td><td style="min-width:180px;max-width:280px"><span class="small text-break">'+smsHistoryEscape(details)+'</span>'+(status==='failed'?'<div class="mt-1"><button type="button" class="btn btn-sm btn-outline-danger sms-history-retry" data-id="'+Number(row.id)+'">Retry</button></div>':'')+'</td></tr>';}).join(''):'<tr><td colspan="9" class="text-center text-muted py-4">No message history matches these filters.</td></tr>';
          const start=smsHistoryTotalRows? smsHistoryPage*smsHistoryPageSize+1:0,end=Math.min((smsHistoryPage+1)*smsHistoryPageSize,smsHistoryTotalRows),info=document.getElementById('smsHistoryPageInfo');if(info)info.textContent='Showing '+start+'–'+end+' of '+smsHistoryTotalRows.toLocaleString()+' matching attempts';
          const prev=document.getElementById('smsHistoryPrev'),next=document.getElementById('smsHistoryNext');if(prev)prev.disabled=smsHistoryPage<=0;if(next)next.disabled=(smsHistoryPage+1)*smsHistoryPageSize>=smsHistoryTotalRows;const master=document.getElementById('smsHistorySelectPage');if(master){master.checked=false;master.indeterminate=false;master.disabled=!rows.length;}smsHistoryUpdateSelection();
        }
        async function loadSmsHistory(){
          const result=document.getElementById('smsHistoryResult'),body=document.getElementById('smsHistoryRows');if(result){result.className='small mt-2 text-muted';result.textContent='Loading SMS delivery history…';}
          try{const response=await fetch('/api/settings/sms-history?'+smsHistoryQueryString(smsHistoryFilters()),{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to load SMS history.');renderSmsHistory(data);if(result){result.className='small mt-2 text-muted';result.textContent='History refreshed. Provider acceptance is not handset delivery confirmation.';}}
          catch(error){if(body)body.innerHTML='<tr><td colspan="8" class="text-center text-danger py-4">'+smsHistoryEscape(error.message||'Unable to load SMS history.')+'</td></tr>';if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to load SMS history.';}}
        }
        async function exportSmsHistoryCsv(){
          const result=document.getElementById('smsHistoryResult'),filters=smsHistoryFilters(),allRows=[];
          if(result){result.className='small mt-2 text-muted';result.textContent='Preparing CSV export…';}
          try{
            const exportLimit=100,maxRows=10000;
            for(let offset=0;offset<maxRows;offset+=exportLimit){
              const pageFilters={...filters,limit:exportLimit,offset};
              const response=await fetch('/api/settings/sms-history?'+smsHistoryQueryString(pageFilters),{credentials:'same-origin',cache:'no-store'}),data=await response.json();
              if(!response.ok||!data.success)throw new Error(data.message||'Unable to export SMS history.');
              allRows.push(...(data.logs||[]));
              if(allRows.length>=Number(data.total||0)||allRows.length>=maxRows)break;
            }
            if(!allRows.length)throw new Error('No SMS records match the current filters.');
            const columns=[['Time','created_at'],['Channel','channel'],['Recipient','recipient_address'],['Message','message'],['Event','event_key'],['Gateway','gateway_mode'],['HTTP Status','http_status'],['Status','status'],['Error','error']];
            const csv=[columns.map(([label])=>label),...allRows.map(row=>columns.map(([,key])=>row[key]??''))].map(line=>line.map(value=>'"'+String(value).replace(/"/g,'""')+'"').join(',')).join('\\r\\n');
            const url=URL.createObjectURL(new Blob(['\\uFEFF'+csv],{type:'text/csv;charset=utf-8;'})),link=document.createElement('a');link.href=url;link.download='faz-network-message-history.csv';document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
            if(result){result.className='small mt-2 text-success';result.textContent='Exported '+allRows.length+' filtered SMS records'+(allRows.length>=maxRows?' (export safety limit: 10,000 rows).':'.');}
          }catch(error){if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to export SMS history.';}}
        }

        function smsHistorySelectedIds(){return Array.from(document.querySelectorAll('#smsHistoryRows .sms-history-select:checked')).map(el=>Number(el.value)).filter(id=>Number.isSafeInteger(id)&&id>0);}
        function smsHistoryUpdateSelection(){const ids=smsHistorySelectedIds(),boxes=document.querySelectorAll('#smsHistoryRows .sms-history-select'),master=document.getElementById('smsHistorySelectPage'),button=document.getElementById('smsHistoryDeleteSelectedBtn'),count=document.getElementById('smsHistorySelectedCount');if(button)button.disabled=ids.length===0;if(count)count.textContent=String(ids.length);if(master){master.checked=boxes.length>0&&ids.length===boxes.length;master.indeterminate=ids.length>0&&ids.length<boxes.length;master.disabled=boxes.length===0;}}
        document.getElementById('smsHistorySelectPage')?.addEventListener('change',event=>{document.querySelectorAll('#smsHistoryRows .sms-history-select').forEach(box=>{box.checked=event.target.checked;});smsHistoryUpdateSelection();});
        document.getElementById('smsHistoryRows')?.addEventListener('change',event=>{if(event.target.matches('.sms-history-select'))smsHistoryUpdateSelection();});
        document.getElementById('smsHistoryDeleteSelectedBtn')?.addEventListener('click',async()=>{const ids=smsHistorySelectedIds();if(!ids.length){smsHistoryUpdateSelection();return;}if(!window.confirm('Delete '+ids.length+' selected history record(s)? This action cannot be undone.'))return;const button=document.getElementById('smsHistoryDeleteSelectedBtn'),result=document.getElementById('smsHistoryResult');button.disabled=true;if(result){result.className='small mt-2 text-muted';result.textContent='Deleting selected history…';}try{const response=await fetch('/api/settings/sms-history/delete-selected',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({ids})}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to delete selected history.');if(result){result.className='small mt-2 text-success';result.textContent='Deleted '+Number(data.deleted||0)+' selected history record(s).';}smsHistoryPage=0;await loadSmsHistory();}catch(error){if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to delete selected history.';}}finally{smsHistoryUpdateSelection();}});
        document.getElementById('smsHistoryRefreshBtn')?.addEventListener('click',()=>{smsHistoryPage=0;loadSmsHistory();});
        document.getElementById('smsHistoryExportBtn')?.addEventListener('click',exportSmsHistoryCsv);
        ['smsHistoryUserType','smsHistoryChannel','smsHistoryStatus','smsHistoryEvent','smsHistoryFrom','smsHistoryTo'].forEach(id=>document.getElementById(id)?.addEventListener('change',()=>{smsHistoryPage=0;loadSmsHistory();}));
        document.getElementById('smsHistorySearch')?.addEventListener('input',()=>{if(smsHistoryDebounce)window.clearTimeout(smsHistoryDebounce);smsHistoryDebounce=window.setTimeout(()=>{smsHistoryPage=0;loadSmsHistory();},300);});
        document.getElementById('smsHistoryPrev')?.addEventListener('click',()=>{if(smsHistoryPage>0){smsHistoryPage--;loadSmsHistory();}});
        document.getElementById('smsHistoryNext')?.addEventListener('click',()=>{if((smsHistoryPage+1)*smsHistoryPageSize<smsHistoryTotalRows){smsHistoryPage++;loadSmsHistory();}});
        document.getElementById('smsHistoryRows')?.addEventListener('click',async event=>{const copy=event.target.closest('.sms-history-copy');if(copy){try{await navigator.clipboard.writeText(copy.dataset.recipient||'');}catch(_){ }return;}const retry=event.target.closest('.sms-history-retry');if(retry){if(!window.confirm('Retry this failed message to the same recipient? This will send a new real message.'))return;retry.disabled=true;const result=document.getElementById('smsHistoryResult');try{const response=await fetch('/api/settings/message-history/'+encodeURIComponent(retry.dataset.id)+'/retry',{method:'POST',credentials:'same-origin',headers:{Accept:'application/json'}}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Retry failed');if(result){result.className='small mt-2 text-success';result.textContent=data.message||'Retry submitted.';}await loadSmsHistory();}catch(error){if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Retry failed.';}retry.disabled=false;}}});
        function renderBroadcastProgress(data){
          const job=data.broadcast||{},card=document.getElementById('broadcastProgressCard'),bar=document.getElementById('broadcastProgressBar'),pill=document.getElementById('broadcastStatusPill'),summary=document.getElementById('broadcastProgressSummary'),failed=document.getElementById('broadcastProgressFailures'),log=document.getElementById('broadcastDeliveryLog');
          if(card)card.style.display='block';
          const percent=Number(job.progress||0);if(bar){bar.style.width=percent+'%';bar.textContent=percent+'%';bar.setAttribute('aria-valuenow',String(percent));bar.classList.toggle('progress-bar-animated',['queued','running'].includes(job.status));}
          if(pill){pill.textContent=String(job.status||'queued').toUpperCase();pill.className='badge '+(job.status==='completed'?'text-bg-success':job.status==='failed'?'text-bg-danger':'text-bg-primary');}
          if(summary)summary.textContent='Sent: '+Number(job.sent_count||0)+' / '+Number(job.total_recipients||0);
          if(failed)failed.textContent='Failed: '+Number(job.failed_count||0);
          if(log){const rows=data.recipients||[];log.innerHTML=rows.length?rows.map(row=>{const errors=Object.values(row.results||{}).filter(v=>v&&v.success===false).map(v=>v.error).join('; ')||row.error||'—';return '<tr><td>'+broadcastEscape(row.recipient_name||row.username||'—')+'</td><td>'+broadcastEscape(row.phone)+'</td><td>'+broadcastEscape(row.status)+'</td><td class="small text-break">'+broadcastEscape(errors)+'</td></tr>';}).join(''):'<tr><td colspan="4" class="text-muted small">Waiting for the first delivery result…</td></tr>';}
        }
        async function pollBroadcastProgress(id){
          try{
            const response=await fetch('/api/notifications/broadcast/'+encodeURIComponent(id),{credentials:'same-origin',cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to read delivery progress.');
            renderBroadcastProgress(data);
            const status=data.broadcast?.status;
            if(['completed','failed','cancelled'].includes(status)){activeBroadcastId=null;await loadBroadcastHistory();return;}
            broadcastPollTimer=window.setTimeout(()=>pollBroadcastProgress(id),2200);
          }catch(error){const result=document.getElementById('broadcastResult');if(result){result.className='small mt-3 text-danger';result.textContent=error.message||'Progress polling failed.';}broadcastPollTimer=window.setTimeout(()=>pollBroadcastProgress(id),5000);}
        }
        async function startBulkBroadcast(){
          const button=document.getElementById('broadcastStartBtn'),result=document.getElementById('broadcastResult');
          const channels=[];if(document.getElementById('broadcastWhatsApp').checked)channels.push('whatsapp');if(document.getElementById('broadcastSms').checked)channels.push('sms');
          const title=document.getElementById('broadcastTitle').value.trim(),message=document.getElementById('broadcastMessage').value;
          const count=Number(String(document.getElementById('broadcastRecipientCount').textContent||'').replace(/,/g,''));
          if(!title||!message.trim()){if(result){result.className='small mt-3 text-danger';result.textContent='Enter a title and message before sending.';}return;}
          if(!channels.length){if(result){result.className='small mt-3 text-danger';result.textContent='Select WhatsApp, SMS, or both.';}return;}
          if(!Number.isFinite(count)||count<1){if(result){result.className='small mt-3 text-danger';result.textContent='No eligible recipients are available. Refresh the audience count.';}return;}
          if(!window.confirm('Send this message to '+count+' unique recipients via '+channels.join(' + ').toUpperCase()+'? Delivery will be paced at 1.5–3 seconds between recipients. This may send real customer messages.'))return;
          if(button)button.disabled=true;
          if(result){result.className='small mt-3 text-muted';result.textContent='Creating broadcast queue…';}
          try{
            const response=await fetch('/api/notifications/broadcast',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({title,message,audience:document.getElementById('broadcastAudience').value,channels,cooldownDays:document.getElementById('broadcastCooldown')?.value,package:document.getElementById('broadcastPackageFilter')?.value.trim()||undefined,popId:document.getElementById('broadcastPopFilter')?.value||undefined,zoneId:document.getElementById('broadcastZoneFilter')?.value||undefined}),cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to queue broadcast.');
            activeBroadcastId=data.broadcast.id;
            if(result){result.className='small mt-3 text-success fw-semibold';result.textContent=data.message||'Broadcast queued.';}
            if(broadcastPollTimer)window.clearTimeout(broadcastPollTimer);
            await pollBroadcastProgress(activeBroadcastId);
          }catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to start broadcast.';}}
          finally{if(button)button.disabled=false;}
        }
        document.getElementById('notifyTemplateEvent')?.addEventListener('change',selectedNotificationTemplate);
        document.getElementById('notifyTemplateChannel')?.addEventListener('change',selectedNotificationTemplate);
        document.getElementById('notifyTemplateBody')?.addEventListener('input',notificationTemplatePreview);
        document.querySelectorAll('[data-template-variable]').forEach(button=>button.addEventListener('click',()=>{const area=document.getElementById('notifyTemplateBody');if(!area)return;const value=button.dataset.templateVariable||'';area.setRangeText(value,area.selectionStart,area.selectionEnd,'end');area.dispatchEvent(new Event('input',{bubbles:true}));area.focus();}));
        document.getElementById('notifyTemplateSaveBtn')?.addEventListener('click',saveNotificationTemplate);
        document.getElementById('broadcastAudience')?.addEventListener('change',loadBroadcastAudienceCount);['broadcastCooldown','broadcastPackageFilter','broadcastZoneFilter'].forEach(id=>document.getElementById(id)?.addEventListener('change',loadBroadcastAudienceCount));document.getElementById('broadcastPopFilter')?.addEventListener('change',()=>{populateBroadcastPopZoneFilters().finally(loadBroadcastAudienceCount);});
        document.getElementById('broadcastRefreshCount')?.addEventListener('click',loadBroadcastAudienceCount);
        document.getElementById('broadcastHistoryRefresh')?.addEventListener('click',loadBroadcastHistory);
        document.getElementById('broadcastMessage')?.addEventListener('input',broadcastPreview);
        document.getElementById('broadcastStartBtn')?.addEventListener('click',startBulkBroadcast);
        let webhookApiSettingsLoaded=false;
        async function loadWebhookApiSettings(force=false){if(webhookApiSettingsLoaded&&!force)return;const st=document.getElementById('webhookApiSaveStatus');try{const r=await fetch('/api/admin/webhook-settings',{credentials:'same-origin',headers:{Accept:'application/json'},cache:'no-store'});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Load failed');const s=d.settings||{};for(const [id,v] of Object.entries({whbKashSenders:s.senders?.bkash,whbKashNumber:s.recipients?.bkash,whNagadSenders:s.senders?.nagad,whNagadNumber:s.recipients?.nagad,whRocketSenders:s.senders?.rocket,whRocketNumber:s.recipients?.rocket,whUpaySenders:s.senders?.upay,whUpayNumber:s.recipients?.upay})){const e=document.getElementById(id);if(e)e.value=v||'';}const secretEl=document.getElementById('whSecret');if(secretEl){secretEl.value=s.secret||'';secretEl.placeholder=s.secretMasked?('Configured ('+s.secretMasked+') — click Regenerate to issue a new key'):'Click Regenerate to issue a secret key';}webhookApiSettingsLoaded=true;fazDirtySaveApis.webhooks?.refreshBaseline();}catch(e){if(st){st.className='small text-danger align-self-center';st.textContent=e.message||'Load failed';}}}
        document.getElementById('whSecretToggle')?.addEventListener('click',()=>{const e=document.getElementById('whSecret'),b=document.getElementById('whSecretToggle');if(!e||!b)return;e.type=e.type==='password'?'text':'password';b.innerHTML=e.type==='password'?'<i class="bi bi-eye"></i>':'<i class="bi bi-eye-slash"></i>';});
        document.getElementById('whSecretRegenerate')?.addEventListener('click',()=>{if(!confirm('Regenerate secret? Existing forwarders using the old key will stop working.'))return;const b=document.getElementById('whSecretRegenerate'),st=document.getElementById('webhookApiSaveStatus');const run=async()=>{try{const r=await fetch('/api/admin/webhook-settings/regenerate',{method:'POST',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json'},body:'{}'});const d=await r.json().catch(()=>({}));if(!r.ok||!d.success)throw new Error(d.message||'Regenerate failed');document.getElementById('whSecret').value=d.secret;document.getElementById('whSecret').type='text';webhookApiSettingsLoaded=false;if(st){st.className='small text-success align-self-center';st.textContent='New secret generated. Update your forwarder.';}if(window.showToast)window.showToast('Webhook secret regenerated.');}catch(e){if(st){st.className='small text-danger align-self-center';st.textContent=e.message||'Regenerate failed';}}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(b,run,{busyLabel:'Regenerating…'});return run();});
        attachDirtySave('webhooks','webhookApiSettingsForm','webhookApiSave',async()=>{const v=id=>document.getElementById(id)?.value||'';const payload={senders:{bkash:v('whbKashSenders')||v('whbKashSenders'),nagad:v('whNagadSenders'),rocket:v('whRocketSenders'),upay:v('whUpaySenders')},recipients:{bkash:v('whbKashNumber'),nagad:v('whNagadNumber'),rocket:v('whRocketNumber'),upay:v('whUpayNumber')}};payload.senders.bkash=v('whbKashSenders')||v('whBkashSenders');payload.recipients.bkash=v('whBkashNumber')||v('whbKashNumber');const r=await fetch('/api/admin/webhook-settings',{method:'PUT',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Save failed');webhookApiSettingsLoaded=false;await loadWebhookApiSettings(true);},{excludeIds:['whSecret']});
        async function loadSystemSettings(force=false){
          if(systemSettingsLoaded&&!force)return;
          try{
            const d=await jsonFetch('/api/settings/all'),s=d.settings||{};systemSettingsCache=s;
            const mode=['bulk_sms'].includes(s.sms_provider_mode||s.sms_gateway_mode)?'custom_http':(s.sms_provider_mode||s.sms_gateway_mode||'disabled');
            const emailMode=(s.email_provider_mode==='smtp'&&!s.resend_api_key_configured&&!s.resend_env_configured)?'smtp':(s.email_provider_mode==='smtp'?'smtp':'resend');
            const values={setCompanyName:s.company_name||'FAZ NETWORK',setCompanyTagline:s.company_tagline||'',setPublicBaseUrl:s.public_base_url,setLogoUrl:s.logo_url,setFaviconUrl:s.favicon_url,setAvatarUrl:s.admin_avatar_url,setSupportPhone:s.support_phone,setWhatsapp:s.whatsapp_number,setOfficeAddress:s.office_address,setSupportHours:s.support_hours,setBtrcLicense:s.btrc_license_number,setCopyright:s.footer_copyright,setThemeColor:s.theme_color||'',setThemeColorPicker:/^#[0-9a-fA-F]{6}$/.test(String(s.theme_color||''))?s.theme_color:'#ffffff',setGraceDays:s.grace_period_days||'0',setReferralBonus:s.referral_bonus_amount||'200',setReferralMinPayment:s.referral_min_first_payment||'0',setSmsMode:mode,smsProviderPreset:s.sms_provider_preset||'greenweb',setSmsSender:s.sms_sender_id,setSmsApiUrl:s.sms_api_url,setSmsApiMethod:['POST','POST_JSON','POST_FORM','GET'].includes(s.sms_api_method)?(s.sms_api_method==='POST'?'POST_JSON':s.sms_api_method):'POST_JSON',setSmsDeviceUrl:s.sms_device_webhook_url||s.sms_device_url,smsDeviceMethod:s.sms_device_http_method||'POST_JSON',emailProviderMode:emailMode,smtpHost:s.smtp_host,smtpPort:s.smtp_port||"587",smtpUsername:s.smtp_username,emailFromName:s.email_from_name||s.company_name||"FAZ NETWORK",emailFromAddress:s.email_from_address,emailReplyTo:s.email_reply_to};
          const refEnEl=document.getElementById('setReferralEnabled');if(refEnEl)refEnEl.checked=String(s.referral_enabled??'true')!=='false';
            for(const [id,value] of Object.entries(values)){const el=document.getElementById(id);if(el)el.value=value||'';}
            const checkValues={notifySmsEnabled:s.notification_channel_sms_enabled??'true',notifyWhatsappEnabled:s.notification_channel_whatsapp_enabled??'false',notifyEmailEnabled:s.notification_channel_email_enabled??'false',smtpSecure:s.smtp_secure??'false'};
            for(const [id,value] of Object.entries(checkValues)){const el=document.getElementById(id);if(el)el.checked=String(value)==='true';}
            for(const [id] of [['setSmsApiKey'],['setSmsDeviceToken'],['smtpPassword'],['resendApiKey']]){const el=document.getElementById(id);if(el)el.value='';}
            document.getElementById('setSmsApiKeyHint').textContent=s.sms_api_key_configured?'API key saved. Leave blank to retain it.':'No API key configured.';
            document.getElementById('setSmsDeviceTokenHint').textContent=s.sms_device_token_configured?'Gateway token saved. Leave blank to retain it.':'No gateway token configured.';
            const resendHint=document.getElementById('resendApiKeyHint');
            if(resendHint){
              if(s.resend_api_key_configured){resendHint.className='form-text text-success fw-semibold';resendHint.textContent='Configured ('+(s.resend_api_key_masked||'encrypted')+') — leave blank to keep saved key.';}
              else if(s.resend_env_configured){resendHint.className='form-text text-success fw-semibold';resendHint.textContent='Using server env fallback (RESEND_API_KEY). Enter a key above to override per-panel.';}
              else{resendHint.className='form-text text-warning';resendHint.textContent='Not configured yet. Paste your Resend API key (re_...) above and save.';}
            }
            document.getElementById('smtpPasswordHint').textContent=s.smtp_password_configured?'SMTP password saved. Leave blank to retain it.':'No SMTP password configured.';
            renderNotificationMapping('smsMappingRows',parseNotificationMapping(s.sms_http_param_mapping,{to:'{to}',message:'{message}',token:'{token}',sender_id:'{sender_id}'}));
            renderNotificationMapping('smsDeviceMappingRows',parseNotificationMapping(s.sms_device_param_mapping,{to:'{to}',message:'{message}',token:'{token}'}));
            renderNotificationRules(s);
            hydratePgwAdminFields(s);
            toggleSmsProviderFields();toggleEmailProviderFields();togglePgwProviderFields();systemSettingsLoaded=true;window.updateGracePreview&&window.updateGracePreview();['brand','billing','sms','pgw'].forEach(k=>fazDirtySaveApis[k]?.refreshBaseline());
          }catch(e){generalSettingsResult('systemBrandResult',e.message||'Unable to load system settings.',false);}
        }
        async function saveSystemSettings(payload,buttonId,resultId){const d=await generalSettingsPost('/api/settings/update',payload,buttonId,resultId,'Saving settings…');systemSettingsLoaded=false;generalSettingsLoaded=false;await loadSystemSettings(true);return d;}
        document.getElementById('setSmsMode')?.addEventListener('change',()=>{toggleSmsProviderFields();if(document.getElementById('setSmsMode').value==='provider_preset')document.getElementById('smsProviderPreset')?.dispatchEvent(new Event('change'));});
        function toggleEmailProviderFields(){
          const mode=document.getElementById('emailProviderMode')?.value||'resend';
          const resendEl=document.getElementById('emailResendFields');
          const smtpEl=document.getElementById('emailSmtpFields');
          if(resendEl)resendEl.style.display=mode==='resend'?'':'none';
          if(smtpEl)smtpEl.style.display=mode==='smtp'?'':'none';
        }
        document.getElementById('emailProviderMode')?.addEventListener('change',toggleEmailProviderFields);
        function togglePgwProviderFields(){
          const provider=document.getElementById('pgwActiveProvider')?.value||'none';
          const bk=document.getElementById('pgwFieldsBkash'),ssl=document.getElementById('pgwFieldsSslcommerz'),aa=document.getElementById('pgwFieldsAamarpay');
          if(bk)bk.style.display=provider==='bkash_tokenized'?'':'none';
          if(ssl)ssl.style.display=provider==='sslcommerz'?'':'none';
          if(aa)aa.style.display=provider==='aamarpay'?'':'none';
        }
        function hydratePgwAdminFields(s={}){
          const en=String(s.pgw_enabled??'false')==='true';
          const prov=['bkash_tokenized','sslcommerz','aamarpay'].includes(s.pgw_active_provider)?s.pgw_active_provider:'none';
          const sb=String(s.pgw_sandbox_mode??'true')!=='false';
          const fb=String(s.pgw_allow_personal_mfs_fallback??'true')!=='false';
          const setVal=(id,val)=>{const el=document.getElementById(id);if(el)el.value=val||'';};
          const setChk=(id,val)=>{const el=document.getElementById(id);if(el)el.checked=Boolean(val);};
          setChk('pgwEnabled',en);setVal('pgwActiveProvider',prov);setChk('pgwSandboxMode',sb);setChk('pgwAllowPersonalFallback',fb);
          setVal('pgwBkashUsername',s.pgw_bkash_username);setVal('pgwSslStoreId',s.pgw_sslcommerz_store_id);setVal('pgwAamarpayStoreId',s.pgw_aamarpay_store_id);
          for(const id of ['pgwBkashPassword','pgwBkashAppKey','pgwBkashAppSecret','pgwSslStorePasswd','pgwAamarpaySignatureKey']){setVal(id,'');}
          const setSecretHint=(hintId,cfgKey,maskKey)=>{
            const el=document.getElementById(hintId);if(!el)return;
            if(s[cfgKey]){el.className='form-text text-success fw-semibold';el.textContent='Configured ('+(s[maskKey]||'encrypted')+') — leave blank to keep saved value.';}
            else{el.className='form-text text-muted';el.textContent='Not configured yet.';}
          };
          setSecretHint('pgwBkashPasswordHint','pgw_bkash_password_configured','pgw_bkash_password_masked');
          setSecretHint('pgwBkashAppKeyHint','pgw_bkash_app_key_configured','pgw_bkash_app_key_masked');
          setSecretHint('pgwBkashAppSecretHint','pgw_bkash_app_secret_configured','pgw_bkash_app_secret_masked');
          setSecretHint('pgwSslStorePasswdHint','pgw_sslcommerz_store_passwd_configured','pgw_sslcommerz_store_passwd_masked');
          setSecretHint('pgwAamarpaySignatureKeyHint','pgw_aamarpay_signature_key_configured','pgw_aamarpay_signature_key_masked');
          const badge=document.getElementById('pgwStatusBadge');
          if(badge){
            const labels={bkash_tokenized:'bKash Official',sslcommerz:'SSLCommerz',aamarpay:'aamarpay'};
            if(en&&prov!=='none'){badge.className='badge ms-auto '+(sb?'bg-warning text-dark':'bg-success');badge.textContent=(labels[prov]||prov)+' · '+(sb?'Sandbox':'Live');}
            else{badge.className='badge bg-secondary ms-auto';badge.textContent='Disabled';}
          }
        }
        document.getElementById('pgwActiveProvider')?.addEventListener('change',togglePgwProviderFields);
        attachDirtySave('pgw','generalPgwForm','generalPgwSaveBtn',async()=>{
          const payload={
            pgw_enabled:document.getElementById('pgwEnabled')?.checked??false,
            pgw_active_provider:document.getElementById('pgwActiveProvider')?.value||'none',
            pgw_sandbox_mode:document.getElementById('pgwSandboxMode')?.checked??true,
            pgw_allow_personal_mfs_fallback:document.getElementById('pgwAllowPersonalFallback')?.checked??true,
            pgw_bkash_username:document.getElementById('pgwBkashUsername')?.value.trim()||'',
            pgw_sslcommerz_store_id:document.getElementById('pgwSslStoreId')?.value.trim()||'',
            pgw_aamarpay_store_id:document.getElementById('pgwAamarpayStoreId')?.value.trim()||''
          };
          const secretPairs=[['pgwBkashPassword','pgw_bkash_password'],['pgwBkashAppKey','pgw_bkash_app_key'],['pgwBkashAppSecret','pgw_bkash_app_secret'],['pgwSslStorePasswd','pgw_sslcommerz_store_passwd'],['pgwAamarpaySignatureKey','pgw_aamarpay_signature_key']];
          for(const [inputId,key] of secretPairs){const val=document.getElementById(inputId)?.value||'';if(val)payload[key]=val;}
          await saveSystemSettings(payload,'generalPgwSaveBtn','generalPgwResult');
        });
        async function uploadBrandImage(kind,inputId,previewId){const file=document.getElementById(inputId)?.files?.[0];if(!file)return generalSettingsResult('systemBrandResult','Choose an image first.',false);const fd=new FormData();fd.append('image',file);try{const response=await fetch('/api/settings/brand-assets/'+kind,{method:'POST',body:fd,credentials:'same-origin'});const data=await response.json();if(!response.ok||!data.success)throw new Error(data.error||'Upload failed.');const field=document.getElementById(kind==='logo'?'setLogoUrl':kind==='favicon'?'setFaviconUrl':kind==='avatar'?'setAvatarUrl':null);if(field){field.value=data.url;field.dispatchEvent(new Event('input',{bubbles:true}));}const preview=document.getElementById(previewId);if(preview){preview.src=data.url+'?v='+Date.now();preview.style.display='';}if(kind==='logo'){const brandSpan=document.querySelector('.sidebar-header .brand-lockup');if(brandSpan){brandSpan.classList.add('brand-has-logo');let img=brandSpan.querySelector('img');if(!img){img=document.createElement('img');img.alt='';brandSpan.prepend(img);}img.className='brand-logo-img';img.style.cssText='';img.onerror=function(){this.style.display='none';brandSpan.classList.remove('brand-has-logo');};img.src=data.url;const tn=[...brandSpan.childNodes].find(n=>n.nodeType===3&&n.textContent.trim());if(tn){const s=document.createElement('span');s.className='brand-name-text';s.textContent=tn.textContent;tn.replaceWith(s);}}}if(kind==='avatar'){const user=document.querySelector('.admin-topbar-user');if(user){const old=user.querySelector('img');if(old)old.src=data.url;else{const img=document.createElement('img');img.src=data.url;img.alt='Admin profile';img.className='rounded-circle';img.style.cssText='width:30px;height:30px;object-fit:cover';user.querySelector('.small')?.prepend(img);}}}generalSettingsResult('systemBrandResult','Image uploaded. Save brand settings to apply it throughout the website.',true);}catch(error){generalSettingsResult('systemBrandResult',error.message||'Image upload failed.',false);}}
document.getElementById('setLogoUpload')?.addEventListener('click',()=>uploadBrandImage('logo','setLogoFile','setLogoPreview'));document.getElementById('setAvatarUpload')?.addEventListener('click',()=>uploadBrandImage('avatar','setAvatarFile','setAvatarPreview'));
document.getElementById('setFaviconUpload')?.addEventListener('click',()=>uploadBrandImage('favicon','setFaviconFile','setFaviconPreview'));
document.getElementById('setThemeColorPicker')?.addEventListener('input',e=>{const t=document.getElementById('setThemeColor');if(t)t.value=e.target.value;});
document.getElementById('setThemeColor')?.addEventListener('input',e=>{const p=document.getElementById('setThemeColorPicker');if(p&&/^#[0-9a-fA-F]{6}$/.test(e.target.value))p.value=e.target.value;});
        attachDirtySave('brand','systemBrandForm','systemBrandSaveBtn',async()=>{await saveSystemSettings({company_name:document.getElementById('setCompanyName').value,company_tagline:document.getElementById('setCompanyTagline').value,public_base_url:document.getElementById('setPublicBaseUrl').value,logo_url:document.getElementById('setLogoUrl').value,favicon_url:document.getElementById('setFaviconUrl').value,admin_avatar_url:document.getElementById('setAvatarUrl').value,support_phone:document.getElementById('setSupportPhone').value,whatsapp_number:document.getElementById('setWhatsapp').value,office_address:document.getElementById('setOfficeAddress').value,support_hours:document.getElementById('setSupportHours').value,btrc_license_number:document.getElementById('setBtrcLicense').value,footer_copyright:document.getElementById('setCopyright').value,theme_color:document.getElementById('setThemeColor').value},'systemBrandSaveBtn',null);});
        attachDirtySave('billing','systemBillingForm','systemBillingSaveBtn',async()=>{await saveSystemSettings({grace_period_days:document.getElementById('setGraceDays').value,referral_enabled:document.getElementById('setReferralEnabled')?.checked??true,referral_bonus_amount:document.getElementById('setReferralBonus')?.value||'200',referral_min_first_payment:document.getElementById('setReferralMinPayment')?.value||'0'},'systemBillingSaveBtn',null);});
        (function(){var input=document.getElementById('setGraceDays'),minus=document.getElementById('graceMinus'),plus=document.getElementById('gracePlus'),preview=document.getElementById('gracePreviewText');if(!input||!minus||!plus||!preview)return;function clamp(v){v=parseInt(v,10);if(isNaN(v))v=0;return Math.max(0,Math.min(7,v));}function dhakaToday(){var p=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric'}).formatToParts(new Date()),o={};p.forEach(function(x){o[x.type]=x.value;});return new Date(Date.UTC(+o.year,+o.month-1,+o.day));}function fmt(d){return new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}).format(d);}window.updateGracePreview=function(){var g=clamp(input.value);input.value=g;minus.disabled=g<=0;plus.disabled=g>=7;var start=dhakaToday(),cut=new Date(start.getTime()+g*86400000);preview.innerHTML=g===0?'Example &mdash; validity ends <strong>'+fmt(start)+'</strong> &rarr; line cut <strong>'+fmt(cut)+'</strong> at 12:00 AM (Asia/Dhaka).':'Example &mdash; validity ends <strong>'+fmt(start)+'</strong> &rarr; line stays on for <strong>'+g+' day'+(g>1?'s':'')+'</strong>, cut <strong>'+fmt(cut)+'</strong> at 12:00 AM (Asia/Dhaka).';};minus.addEventListener('click',function(){input.value=clamp(input.value)-1;window.updateGracePreview();});plus.addEventListener('click',function(){input.value=clamp(input.value)+1;window.updateGracePreview();});input.addEventListener('input',window.updateGracePreview);input.addEventListener('change',window.updateGracePreview);window.updateGracePreview();})();
        function collectNotificationPayload(){
          const mode=document.getElementById('setSmsMode').value;
          const payload={
            sms_provider_mode:mode,sms_gateway_mode:mode,sms_provider_preset:document.getElementById('smsProviderPreset').value,
            sms_sender_id:document.getElementById('setSmsSender').value,sms_api_url:document.getElementById('setSmsApiUrl').value,sms_api_method:document.getElementById('setSmsApiMethod').value,
            sms_http_param_mapping:JSON.stringify(collectNotificationMapping('smsMappingRows')),
            sms_device_webhook_url:document.getElementById('setSmsDeviceUrl').value,sms_device_url:document.getElementById('setSmsDeviceUrl').value,
            sms_device_http_method:document.getElementById('smsDeviceMethod').value,sms_device_param_mapping:JSON.stringify(collectNotificationMapping('smsDeviceMappingRows')),
            notification_channel_sms_enabled:document.getElementById('notifySmsEnabled').checked,
            notification_channel_whatsapp_enabled:document.getElementById('notifyWhatsappEnabled').checked,


            notification_channel_email_enabled:document.getElementById('notifyEmailEnabled').checked,
            email_provider_mode:document.getElementById('emailProviderMode')?.value||'resend',
            email_from_name:document.getElementById('emailFromName').value,
            email_from_address:document.getElementById('emailFromAddress').value,
            email_reply_to:document.getElementById('emailReplyTo')?.value||'',
            smtp_host:document.getElementById('smtpHost').value,smtp_port:document.getElementById('smtpPort').value,smtp_secure:document.getElementById('smtpSecure').checked,smtp_username:document.getElementById('smtpUsername').value,

          };
          document.querySelectorAll('.notify-rule').forEach(el=>{payload['notification_rule_'+el.dataset.type+'_'+el.dataset.event+'_'+el.dataset.channel+'_enabled']=el.checked;});
          if(document.getElementById('oltOutageAlertEnabled'))payload.olt_outage_alert_enabled=document.getElementById('oltOutageAlertEnabled').checked;
          if(document.getElementById('oltOutageMinOfflineCount'))payload.olt_outage_min_offline_count=document.getElementById('oltOutageMinOfflineCount').value;
          if(document.getElementById('oltOutageCooldownMinutes'))payload.olt_outage_cooldown_minutes=document.getElementById('oltOutageCooldownMinutes').value;
          if(document.getElementById('oltOutageAlertPhones'))payload.olt_outage_alert_phones=document.getElementById('oltOutageAlertPhones').value;
          if(document.getElementById('oltOutageAlertEmails'))payload.olt_outage_alert_emails=document.getElementById('oltOutageAlertEmails').value;
          if(document.getElementById('routerHealthAlertEnabled'))payload.router_health_alert_enabled=document.getElementById('routerHealthAlertEnabled').checked;
          if(document.getElementById('routerCpuThresholdPct'))payload.router_cpu_threshold_pct=document.getElementById('routerCpuThresholdPct').value;
          if(document.getElementById('routerRamThresholdPct'))payload.router_ram_threshold_pct=document.getElementById('routerRamThresholdPct').value;
          if(document.getElementById('routerWanThresholdPct'))payload.router_wan_threshold_pct=document.getElementById('routerWanThresholdPct').value;
          if(document.getElementById('routerHealthCooldownMinutes'))payload.router_health_cooldown_minutes=document.getElementById('routerHealthCooldownMinutes').value;
          const apiKey=document.getElementById('setSmsApiKey').value,deviceToken=document.getElementById('setSmsDeviceToken').value,smtpPassword=document.getElementById('smtpPassword').value,resendApiKey=document.getElementById('resendApiKey')?.value||'';
          if(apiKey)payload.sms_api_key=apiKey;if(deviceToken)payload.sms_device_token=deviceToken;if(smtpPassword)payload.smtp_password=smtpPassword;if(resendApiKey)payload.resend_api_key=resendApiKey;
          return payload;
        }
        async function saveNotificationHub(){
          await saveSystemSettings(collectNotificationPayload(),'systemSmsSaveBtn',null);

        }
        async function runEmailTest(){
          const button=document.getElementById("emailTestBtn"),result=document.getElementById("emailTestResult");
          const to=document.getElementById("emailTestRecipient").value.trim(),subject=document.getElementById("emailTestSubject").value.trim();
          if(!to||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)){result.className="alert alert-warning py-2 small mb-0";result.textContent="Enter a valid recipient email address.";return;}
          if(!subject){result.className="alert alert-warning py-2 small mb-0";result.textContent="Enter a test email subject.";return;}
          const run=async()=>{
            result.className="alert alert-info py-2 small mb-0";result.textContent="Sending test email via active provider…";
            try{
              const response=await fetch("/api/settings/notifications/email/test",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({to,subject}),cache:"no-store"});
              const data=await response.json().catch(()=>({message:"Invalid server response"}));
              if(!response.ok||!data.success)throw new Error(data.message||data.error||data.details?.error||"Email provider test failed.");
              result.className="alert alert-success py-2 small mb-0";result.textContent=data.message||"Test email sent successfully.";
            }catch(error){result.className="alert alert-danger py-2 small mb-0";result.textContent=error.message||"Email provider test failed.";}
          };
          if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:"Sending…"});
          return run();
        }
        document.getElementById("resendApiKeyToggle")?.addEventListener("click",()=>{
          const input=document.getElementById("resendApiKey"),button=document.getElementById("resendApiKeyToggle"),show=input.type==="password";
          input.type=show?"text":"password";button.innerHTML=show?'<i class="bi bi-eye-slash"></i>':'<i class="bi bi-eye"></i>';button.setAttribute("aria-label",show?"Hide Resend API key":"Show Resend API key");
        });
        document.getElementById("smtpPasswordToggle")?.addEventListener("click",()=>{
          const input=document.getElementById("smtpPassword"),button=document.getElementById("smtpPasswordToggle"),show=input.type==="password";
          input.type=show?"text":"password";button.innerHTML=show?'<i class="bi bi-eye-slash"></i>':'<i class="bi bi-eye"></i>';button.setAttribute("aria-label",show?"Hide SMTP password":"Show SMTP password");
        });
        document.getElementById("emailTestBtn")?.addEventListener("click",runEmailTest);
        async function showNotificationTestLog(title,data){
          const modal=document.getElementById('notificationTestLogModal'),heading=document.getElementById('notificationTestLogTitle'),pre=document.getElementById('notificationTestLogBody');
          if(!modal||!heading||!pre){window.alert(title+'\n'+JSON.stringify(data,null,2));return;}
          heading.textContent=title;pre.textContent=JSON.stringify(data,null,2);
          if(window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(modal).show();else window.alert(title+'\n'+pre.textContent);
        }
        async function runNotificationTest(channel,extra={}){
          const button=document.getElementById('notifySmsTestBtn');
          const resultEl=document.getElementById('systemSmsResult');
          const run=async()=>{
            try{
              await saveNotificationHub();
              const to=channel==='sms'?document.getElementById('notifySmsTestTo').value:channel==='whatsapp'?document.getElementById('notifySmsTestTo').value:'';
              const message=channel==='sms'?document.getElementById('notifySmsTestMessage').value:((document.body.dataset.voucherBrand||'')+' test notification').trim()||'Test notification';
              const response=await fetch('/api/settings/notifications/test',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({channel,to,message,...extra}),cache:'no-store'});
              const data=await response.json().catch(()=>({}));if(!response.ok||!data.success)throw new Error(data.message||data.error||'Test notification failed.');
              if(resultEl)resultEl.textContent='Test request completed.';await showNotificationTestLog(channel.toUpperCase()+' test response',data);
            }catch(error){if(resultEl)resultEl.textContent=error.message||'Test notification failed.';await showNotificationTestLog(channel.toUpperCase()+' test error',{success:false,error:error.message||String(error)});}
          };
          if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Testing…'});
          return run();
        }
        let whatsappStatusPollTimer=null;
        let whatsappPairingPending=false;
        let whatsappConnectedToastShown=false;
        let whatsappStatusPollInFlight=false;
        function stopWhatsAppStatusPolling(){
          if(whatsappStatusPollTimer!==null){window.clearInterval(whatsappStatusPollTimer);whatsappStatusPollTimer=null;}
          whatsappStatusPollInFlight=false;
        }
        function startWhatsAppStatusPolling(){
          if(whatsappStatusPollTimer!==null)return;
          whatsappStatusPollTimer=window.setInterval(async()=>{
            if(whatsappStatusPollInFlight)return;
            whatsappStatusPollInFlight=true;
            try{await refreshWhatsAppStatus();}catch(_){}finally{whatsappStatusPollInFlight=false;}
          },2000);
        }
        function notifyWhatsAppConnected(){
          const text='🎉 WhatsApp Device Connected Successfully!';
          if(typeof showCustomerActionToast==='function')showCustomerActionToast(text);
          else if(typeof window.toast==='function')window.toast(text);
          else window.alert(text);
        }
        async function refreshWhatsAppStatus(){
          const pill=document.getElementById('whatsappStatusPill'),wrap=document.getElementById('whatsappQrWrap'),message=document.getElementById('whatsappStatusMessage');
          try{
            const response=await fetch('/api/settings/notifications/whatsapp/status',{credentials:'same-origin',cache:'no-store',headers:{'Accept':'application/json'}});
            const data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||data.error||'Unable to read WhatsApp status (HTTP '+response.status+').');
            const s=data.status||{};
            const wasPairing=whatsappPairingPending||Boolean(wrap?.querySelector('img'))||s.connection==='connecting';
            if(pill){pill.textContent=s.connected?'Active & Ready':(s.connection==='owned_elsewhere'?'Connected on other server':(s.connection||'Disconnected'));pill.className='badge '+(s.connected?'text-bg-success':(['error','reconnect_required'].includes(s.connection)?'text-bg-danger':'text-bg-secondary'));if(s.connected){pill.style.boxShadow='0 0 0 .2rem rgba(25,135,84,.18)';}else{pill.style.boxShadow='none';}}
            const account=s.account||null,accountCard=document.getElementById('whatsappAccountCard');
            if(accountCard){accountCard.style.display=s.connected?'block':'none';}const unlinkBtn=document.getElementById('whatsappUnlinkBtn');if(unlinkBtn)unlinkBtn.style.display=account?'':'none';
            const phoneEl=document.getElementById('whatsappAccountPhone'),nameEl=document.getElementById('whatsappAccountName'),linkedEl=document.getElementById('whatsappLinkedSince'),readyEl=document.getElementById('whatsappSocketReady');
            if(phoneEl)phoneEl.textContent=account?.phone||'Unavailable';
            if(nameEl)nameEl.textContent=account?.name||'Name not provided by WhatsApp';
            if(linkedEl){const d=account?.linkedSince?new Date(account.linkedSince):null;linkedEl.textContent=d&&!Number.isNaN(d.getTime())?new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Dhaka'}).format(d)+' (BDT)':'Unavailable';}
            if(readyEl){readyEl.textContent=s.connected?(s.socketStatus||'Active & Ready'):(s.socketStatus||s.connection||'Not ready');readyEl.className='badge '+(s.connected?'text-bg-success':'text-bg-secondary');}
            const testBtn=document.getElementById('whatsappTestBtn');if(testBtn)testBtn.disabled=!s.connected;
            if(wrap){wrap.replaceChildren();if(s.qrDataUrl){const img=document.createElement('img');img.src=s.qrDataUrl;img.alt='Scan this QR code with WhatsApp Linked Devices';img.width=280;img.height=280;img.className='img-fluid';wrap.append(img);const p=document.createElement('p');p.className='small text-muted mt-2 mb-0';p.textContent='WhatsApp → Linked devices → Link a device';wrap.append(p);}else{const p=document.createElement('p');p.className='small text-muted mb-0';p.textContent=s.connected?'WhatsApp device is linked and ready.':(!account?'No WhatsApp device is linked. Press Connect / Reconnect and scan the QR code to link a device.':(s.connection==='owned_elsewhere'?'WhatsApp is connected on the other server and working. No action is needed here.':(s.lastError||('WhatsApp status: '+(s.connection||'disconnected')+'. Press Connect / Reconnect if pairing is needed.'))));wrap.append(p);}}
            if(message){message.className='small mt-2 '+(s.connected?'text-success':(s.connection==='owned_elsewhere'?'text-muted':(s.lastError?'text-danger':'text-muted')));message.textContent=s.connected?'🎉 WhatsApp Device Connected Successfully!':(s.connection==='owned_elsewhere'?'WhatsApp is connected on the other server and working. No action is needed here.':(s.lastError||('WhatsApp status refreshed: '+(s.connection||'disconnected')+'.')));}
            if(s.connected){
              stopWhatsAppStatusPolling();
              whatsappPairingPending=false;
              if(wrap)wrap.replaceChildren();
              if(wasPairing&&!whatsappConnectedToastShown){whatsappConnectedToastShown=true;notifyWhatsAppConnected();}
            }else if(s.qrDataUrl||s.connection==='connecting'){
              whatsappPairingPending=true;
              startWhatsAppStatusPolling();
            }else if(['error','owned_elsewhere','reconnect_required','disconnected'].includes(s.connection)&&!s.qrDataUrl){
              stopWhatsAppStatusPolling();
            }
            return s;
          }catch(error){if(message){message.className='small mt-2 text-danger';message.textContent='Status refresh failed: '+(error.message||'WhatsApp status unavailable.');}throw error;}
        }
        document.querySelectorAll('[data-notify-tab]').forEach(button=>button.addEventListener('click',()=>setNotificationTab(button.dataset.notifyTab)));
        document.getElementById('setSmsMode')?.addEventListener('change',toggleSmsProviderFields);
        document.getElementById('smsProviderPreset')?.addEventListener('change',()=>{const p=document.getElementById('smsProviderPreset').value;const url=document.getElementById('setSmsApiUrl'),method=document.getElementById('setSmsApiMethod');const presetUrls=['https://api.greenweb.com.bd/api.php','https://api.sms.net.bd/sendsms','https://msg.elitbuzz-bd.com/smsapi'];const defaults={greenweb:'https://api.greenweb.com.bd/api.php',alpha_sms:'https://api.sms.net.bd/sendsms',elitbuzz:'https://msg.elitbuzz-bd.com/smsapi',custom:''};if(url&&(!url.value||presetUrls.includes(url.value)))url.value=defaults[p]||'';if(method&&p!=='custom')method.value='POST_FORM';const mapping=p==='greenweb'?{token:'{token}',to:'{to}',message:'{message}',senderid:'{sender_id}'}:p==='alpha_sms'?{api_key:'{token}',to:'{to}',msg:'{message}',sender_id:'{sender_id}'}:p==='elitbuzz'?{api_key:'{token}',type:'text',contacts:'{to}',msg:'{message}',senderid:'{sender_id}'}:{to:'{to}',message:'{message}',token:'{token}',sender_id:'{sender_id}'};renderNotificationMapping('smsMappingRows',mapping);});
        document.getElementById('smsMappingAdd')?.addEventListener('click',()=>addNotificationMapping('smsMappingRows'));
        document.getElementById('smsDeviceMappingAdd')?.addEventListener('click',()=>addNotificationMapping('smsDeviceMappingRows'));
        attachDirtySave('sms','systemSmsForm','systemSmsSaveBtn',async()=>{await saveNotificationHub();},{excludeIds:['notifySmsTestTo','notifySmsTestMessage','smsHistoryUserType','smsHistorySearch','smsHistoryChannel','smsHistoryStatus','smsHistoryEvent','smsHistoryFrom','smsHistoryTo','smsHistorySelectPage','whatsappTestTo','whatsappTestMessage','emailTestRecipient','emailTestSubject'],excludeSelector:'.sms-history-select'});
        document.getElementById('notifySmsTestBtn')?.addEventListener('click',()=>runNotificationTest('sms'));
        document.getElementById('whatsappConnectBtn')?.addEventListener('click',async e=>{const b=e.currentTarget;b.disabled=true;whatsappPairingPending=true;whatsappConnectedToastShown=false;startWhatsAppStatusPolling();try{const r=await fetch('/api/settings/notifications/whatsapp/connect',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store'}),d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'WhatsApp connection failed.');await refreshWhatsAppStatus();}catch(error){stopWhatsAppStatusPolling();document.getElementById('whatsappStatusMessage').textContent=error.message||'WhatsApp connection failed.';}finally{b.disabled=false;}});
        document.getElementById('whatsappStatusBtn')?.addEventListener('click',async e=>{
          const button=e.currentTarget,originalText=button.dataset.originalText||button.textContent;
          button.dataset.originalText=originalText;button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Checking…';
          const message=document.getElementById('whatsappStatusMessage');
          if(message){message.className='small mt-2 text-muted';message.textContent='Checking WhatsApp gateway status…';}
          try{await refreshWhatsAppStatus();}
          catch(_){}
          finally{button.disabled=false;button.textContent=originalText;}
        });
        document.getElementById('whatsappTestBtn')?.addEventListener('click',async e=>{
          const button=e.currentTarget,resultEl=document.getElementById('whatsappTestResult');
          const to=String(document.getElementById('whatsappTestTo')?.value||'').trim();
          const message=String(document.getElementById('whatsappTestMessage')?.value||'').trim();
          if(!to||!message){if(resultEl)resultEl.textContent='Enter a recipient number and test message first.';return;}
          button.disabled=true;if(resultEl)resultEl.textContent='Sending test message…';
          try{
            const response=await fetch('/api/settings/notifications/whatsapp/test',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({to,message}),cache:'no-store'});
            const data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||data.error||'WhatsApp test failed.');
            if(resultEl)resultEl.textContent='Gateway accepted the test message. Message ID: '+(data.result?.messageId||'not returned');
            await showNotificationTestLog('WhatsApp test response',data);
          }catch(error){if(resultEl)resultEl.textContent=error.message||'WhatsApp test failed.';await showNotificationTestLog('WhatsApp test error',{success:false,error:error.message||String(error)});}
          finally{button.disabled=false;await refreshWhatsAppStatus();}
        });
        document.getElementById('whatsappUnlinkBtn')?.addEventListener('click',async e=>{if(!window.confirm('Unlink WhatsApp? This deletes the saved WhatsApp login. Notifications will stop until you scan the QR code again to re-link the device.'))return;const b=e.currentTarget;b.disabled=true;try{const r=await fetch('/api/settings/notifications/whatsapp/unlink',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store'}),d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Unable to unlink WhatsApp.');await refreshWhatsAppStatus();}catch(error){document.getElementById('whatsappStatusMessage').textContent=error.message||'Unlink failed.';}finally{b.disabled=false;}});


        let hotspotWebhookSettingsLoaded=false;
        function renderWebhookEndpointDisplay(){
            const input=document.getElementById('paymentWebhookUrl'),display=document.getElementById('webhookEndpointDisplay');
            if(!input||!display)return;
            const value=String(input.value||'').trim();
            display.textContent=!value?'Enter a custom path or full URL':(value.startsWith('/')?(window.location.origin||'')+value:value);
        }
        async function loadHotspotWebhookSettings(){
            const form=document.getElementById('paymentWebhookSettingsForm');if(!form||hotspotWebhookSettingsLoaded)return;
            const result=document.getElementById('paymentWebhookSettingsResult');
            try{const response=await jsonFetch('/api/settings/hotspot-webhook'),s=response.settings||response.data||response;const url=document.getElementById('paymentWebhookUrl'),secret=document.getElementById('paymentWebhookSecret'),enabled=document.getElementById('paymentWebhookEnabled');const savedUrl=s.webhookUrl??s.personal_payment_webhook_url??s.url;const rawEnabled=s.webhookEnabled??s.personal_payment_webhook_enabled??s.enabled;const isEnabled=rawEnabled===true||String(rawEnabled).trim().toLowerCase()==='true'||rawEnabled===1||rawEnabled==='1';if(url)url.value=savedUrl==null||String(savedUrl)===''?'/api/webhooks/macrodroid-sms':String(savedUrl);if(enabled)enabled.checked=isEnabled;if(secret)secret.value='';renderWebhookEndpointDisplay();const status=document.getElementById('paymentWebhookStatus');if(status){status.textContent=isEnabled?'Enabled':'Disabled';status.className='badge ms-auto '+(isEnabled?'bg-success':'bg-secondary');}const hint=document.getElementById('paymentWebhookSecretHint');if(hint)hint.textContent=s.secretConfigured?'A secret is already saved. Leave this field blank to keep it unchanged.':'No secret is saved yet.';hotspotWebhookSettingsLoaded=true;}catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to load Hotspot Webhook settings.';}}
        }
        // Hydrate persisted payment settings on initial page load and whenever the Payments tab is opened.
        // This script is inline near the end of the document, so handle both loading states.
        function hydratePaymentSettingsOnReady(){
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
        }
        if(document.readyState==='loading'){
            document.addEventListener('DOMContentLoaded',hydratePaymentSettingsOnReady,{once:true});
        }else{
            hydratePaymentSettingsOnReady();
        }
        document.querySelectorAll('[data-settings-tab="payments"]').forEach(tab=>tab.addEventListener('click',()=>{
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
        }));
        document.getElementById('paymentWebhookUrl')?.addEventListener('input',renderWebhookEndpointDisplay);
        document.getElementById('copyWebhookEndpointBtn')?.addEventListener('click',async function(){
            const endpoint=document.getElementById('webhookEndpointDisplay')?.textContent||'';
            const result=document.getElementById('paymentWebhookSettingsResult');
            try{await navigator.clipboard.writeText(endpoint);if(result){result.className='small mt-3 text-success fw-semibold';result.textContent='Full webhook endpoint copied.';}}
            catch(_){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent='Copy failed. Select and copy the endpoint shown above.';}}
        });
        let liveHotspotProfiles=[];
        async function loadHotspotProfileSettings(){
            const status=document.getElementById('hotspotProfileSyncStatus'),result=document.getElementById('hotspotProfileSettingsResult');
            try{
                if(status){status.textContent='Syncing…';status.className='badge bg-info ms-auto';}
                const response=await jsonFetch('/api/settings/hotspot-profiles');
                liveHotspotProfiles=Array.isArray(response.profiles)?response.profiles:[];
                const rows=document.getElementById('hotspotPriceProfileRows');
                if(!liveHotspotProfiles.length)throw new Error('No Hotspot profiles were returned by MikroTik.');
                if(rows)rows.innerHTML=liveHotspotProfiles.map(p=>{
                    const quota=Number(p.limitBytesTotal||0);
                    const quotaLabel=quota>0?(quota/1073741824).toLocaleString(undefined,{maximumFractionDigits:2})+' GB':'—';
                    const validity=p.validityLabel||p.sessionTimeout||'Not configured';
                    return '<tr><td class="fw-semibold">'+escapeHtml(p.name)+'</td><td><span class="badge text-bg-light border">৳'+Number(p.price||0).toFixed(2)+'</span></td><td>'+escapeHtml(validity)+'</td><td>'+escapeHtml(p.rateLimit||'Not set')+'</td><td>'+escapeHtml(quotaLabel)+'</td></tr>';
                }).join('');
                const source=document.getElementById('hotspotProfileSource');if(source)source.textContent='Live MikroTik profiles + database metadata · '+liveHotspotProfiles.length+' profiles · Last synced '+new Date().toLocaleTimeString();
                if(status){status.textContent='Synced';status.className='badge bg-success ms-auto';}
                if(result){result.className='small mt-3 text-muted';result.textContent='Automatically refreshed. Profile price or validity edits are used by the next payment verification.';}
            }catch(error){if(status){status.textContent='Unavailable';status.className='badge bg-danger ms-auto';}if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to load live Hotspot profiles.';}}
        }
        function escapeHtml(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
        document.getElementById('hotspotProfilesRefreshBtn')?.addEventListener('click',loadHotspotProfileSettings);

        function switchView(viewName, channel = '') {
            purgeStuckBackdrops();
            currentCustomerTitleKey = '';
            currentPaymentTitleKey = '';
            const target = viewName === 'dashboard' ? 'view-main-dashboard' :
                (viewName === 'hotspot-dashboard' ? 'view-hotspot-dashboard' :
                (document.getElementById('view-' + viewName) ? 'view-' + viewName : 'view-main-dashboard'));
            document.querySelectorAll('.admin-view').forEach(view => {
                view.classList.add('hidden');
                view.style.display = 'none';
            });
            if (typeof window.switchDashboardView === 'function') {
                window.switchDashboardView(target);
            }
            if (target === 'view-main-dashboard') {
                document.documentElement.classList.remove('admin-route-initial');
            }
            const targetElement = document.getElementById(target);
            if (targetElement) {
                targetElement.classList.remove('hidden');
                targetElement.style.display = 'block';
            }
            document.querySelectorAll('.sidebar-menu [data-view-target]').forEach(link => {
                link.classList.toggle('active', link.dataset.viewTarget === target);
            });

            const titleKey = target === 'view-main-dashboard' ? 'dashboard' :
                (target === 'view-hotspot-dashboard' ? 'hotspot-dashboard' : target.replace(/^view-/, ''));
            setPageTitleSafe(viewTitles[titleKey] || 'Dashboard');
            currentPaymentChannel = channel || '';
            if (target === 'view-main-dashboard') {
                void refreshDashboard();

            } else {
                if (trafficTimer) {
                    clearInterval(trafficTimer);
                    trafficTimer = null;
                }
                if (target === 'view-general-settings') {
                    loadGeneralSettings();
                }
            }
            if (window.innerWidth < 768) closeSidebarMobile();
        }

        window.switchView = switchView;

        let currentSupportCategory = 'all';
        window.loadSupportTickets = async function(category = currentSupportCategory) {
            const validCategories = ['all', 'general', 'software', 'website', 'customer'];
            currentSupportCategory = validCategories.includes(String(category || '').toLowerCase())
                ? String(category || 'all').toLowerCase() : 'all';
            window.__fazSupportCategory = currentSupportCategory;
            const section = document.getElementById('view-support-tickets');
            const body = document.getElementById('rbacTicketsBody');
            const form = document.getElementById('rbacTicketForm');
            const createCard = document.getElementById('rbacTicketCreateCard');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('support-tickets');
            const titles = {all:'Support Tickets',general:'General Support Tickets',software:'Software Support Tickets',website:'Website Support Tickets',customer:'Customer Support Tickets'};
            setPageTitleSafe(titles[currentSupportCategory] || titles.all);
            const filterSelect = document.getElementById('supportTicketCategoryFilter');
            if (filterSelect) filterSelect.value = currentSupportCategory;
            const canManageTickets = ['super_admin','tenant_admin','admin'].includes(document.body.dataset.userRole || 'super_admin');
            if (createCard) createCard.classList.toggle('d-none', !canManageTickets);
            const categorySelect = document.getElementById('ticketCategory');
            if (categorySelect) {
                categorySelect.value = currentSupportCategory === 'software' || currentSupportCategory === 'website' ? currentSupportCategory : 'general';
                categorySelect.disabled = currentSupportCategory === 'software' || currentSupportCategory === 'website';
            }
            body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading tickets…</td></tr>';
            try {
                const results = await Promise.all([
                    window.jsonFetch('/api/admin/security/tickets?category=' + encodeURIComponent(currentSupportCategory)),
                    canManageTickets ? window.jsonFetch('/api/admin/security/staff').catch(() => ({staff:[]})) : Promise.resolve({staff:[]})
                ]);
                const tickets = Array.isArray(results[0].tickets) ? results[0].tickets : [];
                const staff = Array.isArray(results[1].staff) ? results[1].staff : [];
                if (categorySelect && canManageTickets) {
                    const selected = categorySelect.value || 'general';
                    categorySelect.innerHTML = '<option value="general">General</option><option value="software">Software</option><option value="website">Website</option>';
                    categorySelect.value = currentSupportCategory === 'software' || currentSupportCategory === 'website' ? currentSupportCategory : selected;
                    categorySelect.disabled = currentSupportCategory === 'software' || currentSupportCategory === 'website';
                }
                body.innerHTML = tickets.length ? tickets.map(ticket => {
                    const id = Number(ticket.id);
                    const categoryBadge = '<span class="badge text-bg-light border">' + escapeHtml(ticket.category || 'general') + '</span>';
                    const statusOptions = ['open','in_progress','resolved','closed'].map(status =>
                        '<option value="' + status + '"' + (ticket.status === status ? ' selected' : '') + '>' +
                        ({open:'Open',in_progress:'In progress',resolved:'Resolved',closed:'Closed'}[status]) + '</option>'
                    ).join('');
                    const staffOptions = '<option value="">Unassigned</option>' + staff.map(user =>
                        '<option value="' + Number(user.id) + '"' + (Number(ticket.assigned_to_user_id) === Number(user.id) ? ' selected' : '') + '>' +
                        escapeHtml(user.username) + '</option>'
                    ).join('');
                    const statusCell = canManageTickets
                        ? '<select class="form-select form-select-sm" aria-label="Ticket status" data-ticket-status="' + id + '">' + statusOptions + '</select>'
                        : '<span class="badge ' + (ticket.status === 'resolved' || ticket.status === 'closed' ? 'text-bg-success' : 'text-bg-warning') + '">' + escapeHtml(ticket.status || 'open') + '</span>';
                    const dStatus = ticket.dispatch_status || 'pending';
                    const dLabels = {pending:'Pending',assigned:'Assigned',on_the_way:'On the Way',completed:'Completed'};
                    const dispatchOptions = ['pending','assigned','on_the_way','completed'].map(s => '<option value="' + s + '"' + (dStatus === s ? ' selected' : '') + '>' + dLabels[s] + '</option>').join('');
                    const assigneeCell = canManageTickets
                        ? '<select class="form-select form-select-sm mb-1" aria-label="Assigned staff" data-ticket-assignee="' + id + '">' + staffOptions + '</select><select class="form-select form-select-sm" aria-label="Dispatch status" data-ticket-dispatch="' + id + '">' + dispatchOptions + '</select>'
                        : escapeHtml(ticket.assigned_to_username || ticket.assigned_staff_name || 'Assigned staff') + ' <span class="badge text-bg-light border">' + escapeHtml(dLabels[dStatus] || dStatus) + '</span>';
                    const noteCell = canManageTickets
                        ? '<textarea class="form-control form-control-sm mt-2" rows="2" maxlength="2000" placeholder="Admin note (shown to the customer)" aria-label="Admin note" data-ticket-note="' + id + '">' + escapeHtml(ticket.admin_note || '') + '</textarea>'
                        : (ticket.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(ticket.admin_note) + '</div>' : '');
                    const actionCell = canManageTickets
                        ? '<button type="button" class="btn btn-sm btn-outline-success text-nowrap" data-ticket-save="' + id + '"><i class="bi bi-check2 me-1"></i>Save</button>'
                        : '<span class="small text-muted">View only</span>';
                    return '<tr><td><strong>#' + id + ' · ' + escapeHtml(ticket.title) + '</strong><div class="small text-muted mt-1">' + escapeHtml(ticket.description || '') + '</div><div class="mt-1">' + categoryBadge + '</div>' + noteCell + '</td>' +
                        '<td>' + escapeHtml(ticket.customer_username || '—') + '</td>' +
                        '<td><span class="badge ' + (ticket.priority === 'urgent' || ticket.priority === 'high' ? 'text-bg-danger' : 'text-bg-secondary') + '">' + escapeHtml(ticket.priority || 'normal') + '</span></td>' +
                        '<td>' + statusCell + '</td><td>' + assigneeCell + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(ticket.created_at) : ticket.created_at || '—') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No tickets in this category.</td></tr>';
                body.querySelectorAll('[data-ticket-dispatch]').forEach(sel => {
                    sel.addEventListener('change', async () => {
                        const id = Number(sel.dataset.ticketDispatch);
                        const assignee = body.querySelector('[data-ticket-assignee="' + id + '"]')?.value || null;
                        sel.disabled = true;
                        try {
                            await window.jsonFetchStrict('/api/admin/security/tickets/' + id + '/dispatch', {
                                method: 'PATCH', body: JSON.stringify({ assignedToUserId: assignee, dispatchStatus: sel.value })
                            });
                            await window.loadSupportTickets(currentSupportCategory);
                        } catch (error) {
                            window.alert(error.message || 'Unable to update ticket dispatch.');
                            sel.disabled = false;
                        }
                    });
                });
                body.querySelectorAll('[data-ticket-save]').forEach(button => {
                    button.addEventListener('click', () => {
                        const id = Number(button.dataset.ticketSave);
                        const status = body.querySelector('[data-ticket-status="' + id + '"]')?.value || 'open';
                        const assignee = body.querySelector('[data-ticket-assignee="' + id + '"]')?.value || null;
                        const adminNote = body.querySelector('[data-ticket-note="' + id + '"]')?.value || '';
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/admin/security/tickets/' + id, {
                                    method: 'PATCH', body: JSON.stringify({status, assigned_to_user_id: assignee, admin_note: adminNote})
                                });
                                await window.loadSupportTickets(currentSupportCategory);
                            } catch (error) {
                                window.alert(error.message || 'Unable to update ticket.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Saving…' });
                        return run();
                    });
                });
                if (form && !form.dataset.supportSubmitBound) {
                    form.dataset.supportSubmitBound = '1';
                    form.addEventListener('submit', event => {
                        event.preventDefault();
                        const submit = document.getElementById('rbacTicketSubmit');
                        const result = document.getElementById('rbacTicketResult');
                        const payload = {
                            title: document.getElementById('ticketTitle')?.value || '',
                            description: document.getElementById('ticketDescription')?.value || '',
                            priority: document.getElementById('ticketPriority')?.value || 'normal',
                            customer_username: document.getElementById('ticketCustomer')?.value || '',
                            category: currentSupportCategory === 'software' || currentSupportCategory === 'website'
                                ? currentSupportCategory : (document.getElementById('ticketCategory')?.value || 'general'),
                            assigned_to_user_id: document.getElementById('ticketAssignee')?.value || null
                        };
                        const run = async () => {
                            if (result) { result.className = 'small text-muted'; result.textContent = ''; }
                            try {
                                window.assertJsonOk(await window.jsonFetch('/api/admin/security/tickets', {method:'POST',body:JSON.stringify(payload)}));
                                form.reset();
                                if (result) { result.className = 'small text-success'; result.textContent = 'Ticket created successfully.'; }
                                await window.loadSupportTickets(currentSupportCategory);
                            } catch (error) {
                                if (result) { result.className = 'small text-danger'; result.textContent = error.message || 'Unable to create ticket.'; }
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction && submit) return window.FazDirtySave.runAction(submit, run, { busyLabel: 'Saving…' });
                        return run();
                    });
                }
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load support tickets.') + '</td></tr>';
                return false;
            }
        };


        // Package change requests: pending list with Approve / Reject.
        // Approve applies the requested package (profile, monthly bill and
        // MikroTik) via the shared package-change sequence; reject only
        // records the reason. Both send a WhatsApp notice (best-effort).
        let currentPackageChangeStatus = 'pending';
        window.loadPackageChangeRequests = async function(status = currentPackageChangeStatus) {
            const validStatuses = ['pending', 'approved', 'rejected', 'all'];
            currentPackageChangeStatus = validStatuses.includes(String(status || '').toLowerCase())
                ? String(status || 'pending').toLowerCase() : 'pending';
            const section = document.getElementById('view-package-change-requests');
            const body = document.getElementById('packageChangeRequestsBody');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('package-change-requests');
            setPageTitleSafe('Package Change Requests');
            const filterSelect = document.getElementById('packageChangeStatusFilter');
            if (filterSelect) filterSelect.value = currentPackageChangeStatus;
            body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const data = await window.jsonFetch('/api/customers/package-change-requests?status=' + encodeURIComponent(currentPackageChangeStatus));
                const requests = Array.isArray(data.requests) ? data.requests : [];
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusBadge = '<span class="badge ' + (request.status === 'approved' ? 'text-bg-success' : request.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning') + '">' + escapeHtml(request.status || 'pending') + '</span>';
                    const actionCell = request.status === 'pending'
                        ? '<div class="d-flex flex-wrap gap-1"><button type="button" class="btn btn-sm btn-success text-nowrap" data-package-change-approve="' + id + '"><i class="bi bi-check2 me-1"></i>Approve</button><button type="button" class="btn btn-sm btn-outline-danger text-nowrap" data-package-change-reject="' + id + '"><i class="bi bi-x-lg me-1"></i>Reject</button></div>'
                        : '<span class="small text-muted">Reviewed' + (request.reviewed_by ? ' by ' + escapeHtml(request.reviewed_by) : '') + '</span>';
                    return '<tr><td><strong>' + escapeHtml(request.customer_username || '—') + '</strong><div class="small text-muted">ID ' + escapeHtml(String(request.customer_id || '—')) + '</div></td>' +
                        '<td>' + escapeHtml(request.current_plan_name || '—') + (request.current_price ? '<div class="small text-muted">' + escapeHtml('৳' + Number(request.current_price || 0).toLocaleString('en-BD', {maximumFractionDigits: 2})) + '</div>' : '') + '</td>' +
                        '<td><strong>' + escapeHtml(request.requested_plan_name || '—') + '</strong>' + (request.requested_price ? '<div class="small text-muted">' + escapeHtml('৳' + Number(request.requested_price || 0).toLocaleString('en-BD', {maximumFractionDigits: 2})) + (request.requested_rate_limit ? ' · ' + escapeHtml(request.requested_rate_limit) : '') + '</div>' : '') + '</td>' +
                        '<td class="small">' + escapeHtml(request.note || '—') + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</td>' +
                        '<td>' + statusBadge + (request.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(request.admin_note) + '</div>' : '') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No package change requests with this status.</td></tr>';
                body.querySelectorAll('[data-package-change-approve]').forEach(button => {
                    button.addEventListener('click', () => {
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/package-change-requests/' + Number(button.dataset.packageChangeApprove) + '/approve', {method:'POST', body: JSON.stringify({})});
                                await window.loadPackageChangeRequests(currentPackageChangeStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to approve the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Approving…' });
                        return run();
                    });
                });
                body.querySelectorAll('[data-package-change-reject]').forEach(button => {
                    button.addEventListener('click', () => {
                        const reason = window.prompt('Reason for rejecting this package change request (shown to the customer):');
                        if (reason === null) return;
                        if (!String(reason).trim()) { window.alert('A reason is required to reject a request.'); return; }
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/package-change-requests/' + Number(button.dataset.packageChangeReject) + '/reject', {method:'POST', body: JSON.stringify({reason})});
                                await window.loadPackageChangeRequests(currentPackageChangeStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to reject the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Rejecting…' });
                        return run();
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load package change requests.') + '</td></tr>';
                return false;
            }
        };

        // MAC reset requests: pending list with Approve & Unlock MAC / Reject.
        // Approve runs the shared MAC-unlock sequence (clears the router
        // caller-id, then the panel MAC); reject only records the reason.
        // Both send a WhatsApp notice (best-effort).
        let currentMacResetStatus = 'pending';
        window.loadMacResetRequests = async function(status = currentMacResetStatus) {
            const validStatuses = ['pending', 'approved', 'rejected', 'all'];
            currentMacResetStatus = validStatuses.includes(String(status || '').toLowerCase())
                ? String(status || 'pending').toLowerCase() : 'pending';
            const section = document.getElementById('view-mac-reset-requests');
            const body = document.getElementById('macResetRequestsBody');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('mac-reset-requests');
            setPageTitleSafe('MAC Reset Requests');
            const filterSelect = document.getElementById('macResetStatusFilter');
            if (filterSelect) filterSelect.value = currentMacResetStatus;
            body.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const data = await window.jsonFetch('/api/customers/mac-reset-requests?status=' + encodeURIComponent(currentMacResetStatus));
                const requests = Array.isArray(data.requests) ? data.requests : [];
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusBadge = '<span class="badge ' + (request.status === 'approved' ? 'text-bg-success' : request.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning') + '">' + escapeHtml(request.status || 'pending') + '</span>';
                    const actionCell = request.status === 'pending'
                        ? '<div class="d-flex flex-wrap gap-1"><button type="button" class="btn btn-sm btn-success text-nowrap" data-mac-reset-approve="' + id + '"><i class="bi bi-unlock me-1"></i>Approve &amp; Unlock MAC</button><button type="button" class="btn btn-sm btn-outline-danger text-nowrap" data-mac-reset-reject="' + id + '"><i class="bi bi-x-lg me-1"></i>Reject</button></div>'
                        : '<span class="small text-muted">Reviewed' + (request.reviewed_by ? ' by ' + escapeHtml(request.reviewed_by) : '') + '</span>';
                    return '<tr><td><strong>' + escapeHtml(request.customer_username || '—') + '</strong><div class="small text-muted">ID ' + escapeHtml(String(request.customer_id || '—')) + '</div></td>' +
                        '<td class="small">' + escapeHtml(request.note || '—') + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</td>' +
                        '<td>' + statusBadge + (request.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(request.admin_note) + '</div>' : '') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No MAC reset requests with this status.</td></tr>';
                body.querySelectorAll('[data-mac-reset-approve]').forEach(button => {
                    button.addEventListener('click', () => {
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/mac-reset-requests/' + Number(button.dataset.macResetApprove) + '/approve', {method:'POST', body: JSON.stringify({})});
                                await window.loadMacResetRequests(currentMacResetStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to approve the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Approving…' });
                        return run();
                    });
                });
                body.querySelectorAll('[data-mac-reset-reject]').forEach(button => {
                    button.addEventListener('click', () => {
                        const reason = window.prompt('Reason for rejecting this MAC reset request (shown to the customer):');
                        if (reason === null) return;
                        if (!String(reason).trim()) { window.alert('A reason is required to reject a request.'); return; }
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/mac-reset-requests/' + Number(button.dataset.macResetReject) + '/reject', {method:'POST', body: JSON.stringify({reason})});
                                await window.loadMacResetRequests(currentMacResetStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to reject the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Rejecting…' });
                        return run();
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="5" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load MAC reset requests.') + '</td></tr>';
                return false;
            }
        };

        window.loadConnectionRequests = async function(status = 'all') {
            const validStatuses = ['all', 'pending', 'contacted', 'installed', 'cancelled'];
            const filter = validStatuses.includes(String(status || '').toLowerCase()) ? String(status || 'all').toLowerCase() : 'all';
            const section = document.getElementById('view-connection-requests');
            const body = document.getElementById('connectionRequestsBody');
            const filterSelect = document.getElementById('connectionRequestStatusFilter');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('connection-requests');
            setPageTitleSafe('Connection Requests');
            if (filterSelect) {
                filterSelect.value = filter;
                if (!filterSelect.dataset.connectionRequestsBound) {
                    filterSelect.dataset.connectionRequestsBound = '1';
                    filterSelect.addEventListener('change', () => { window.loadConnectionRequests(filterSelect.value || 'all'); });
                }
            }
            body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const [data, techRes] = await Promise.all([
                    window.jsonFetch('/api/admin/connection-requests?status=' + encodeURIComponent(filter)),
                    window.jsonFetch('/api/admin/security/technicians').catch(() => ({ technicians: [] }))
                ]);
                const requests = Array.isArray(data.requests) ? data.requests : [];
                const technicians = Array.isArray(techRes?.technicians) ? techRes.technicians : [];
                const statusLabels = {pending:'Pending',contacted:'Contacted',installed:'Installed',cancelled:'Cancelled'};
                const dispatchLabels = {pending:'Pending',assigned:'Assigned',on_the_way:'On the Way',completed:'Completed'};
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusOptions = ['pending','contacted','installed','cancelled'].map(s =>
                        '<option value="' + s + '"' + (request.status === s ? ' selected' : '') + '>' + statusLabels[s] + '</option>'
                    ).join('');
                    const dStatus = request.dispatch_status || 'pending';
                    const dispatchOptions = ['pending','assigned','on_the_way','completed'].map(s =>
                        '<option value="' + s + '"' + (dStatus === s ? ' selected' : '') + '>' + dispatchLabels[s] + '</option>'
                    ).join('');
                    const techOptions = '<option value="">Assign technician…</option>' + technicians.map(t => {
                        const val = t.userId ? ('u:' + t.userId + ':' + t.name) : ('n:' + t.name);
                        const sel = (request.assigned_to_user_id && String(request.assigned_to_user_id) === String(t.userId)) || (request.assigned_staff_name && request.assigned_staff_name === t.name);
                        return '<option value="' + escapeHtml(val) + '"' + (sel ? ' selected' : '') + '>' + escapeHtml(t.name + (t.phone ? ' · ' + t.phone : '')) + '</option>';
                    }).join('');
                    const badgeClass = request.status === 'installed' ? 'text-bg-success' : request.status === 'cancelled' ? 'text-bg-secondary' : request.status === 'contacted' ? 'text-bg-info' : 'text-bg-warning';
                    const dBadgeClass = dStatus === 'completed' ? 'text-bg-success' : dStatus === 'on_the_way' ? 'text-bg-primary' : dStatus === 'assigned' ? 'text-bg-info' : 'text-bg-light border text-dark';
                    return '<tr><td><strong>' + escapeHtml(request.name || '—') + '</strong><div class="small mt-1"><span class="badge ' + dBadgeClass + '">Dispatch: ' + escapeHtml(dispatchLabels[dStatus] || dStatus) + '</span>' + (request.assigned_staff_name ? ' <span class="text-muted">· ' + escapeHtml(request.assigned_staff_name) + '</span>' : '') + '</div></td>' +
                        '<td class="text-nowrap">' + escapeHtml(request.phone || '—') + '</td>' +
                        '<td>' + escapeHtml(request.address || '—') + '</td>' +
                        '<td>' + escapeHtml(request.area || '—') + ([request.union_name,request.upazila,request.district].filter(Boolean).length ? '<div class="small text-muted">' + escapeHtml([request.union_name,request.upazila,request.district].filter(Boolean).join(', ')) + '</div>' : '') + '<div class="small"><a target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + ((request.latitude != null && request.longitude != null) ? (request.latitude + ',' + request.longitude) : encodeURIComponent([request.address,request.area,request.upazila,request.district].filter(Boolean).join(', '))) + '">Open in Google Maps</a></div></td>' +
                        '<td>' + escapeHtml(request.package_name || '—') + (request.package_price != null ? '<div class="small text-muted">৳' + escapeHtml(String(request.package_price)) + '</div>' : '') + '</td>' +
                        '<td><span class="badge ' + badgeClass + '">' + escapeHtml(statusLabels[request.status] || request.status || 'pending') + '</span><select class="form-select form-select-sm mt-1" aria-label="Request status" data-request-status="' + id + '">' + statusOptions + '</select></td>' +
                        '<td class="text-nowrap"><select class="form-select form-select-sm mb-1" aria-label="Technician" data-request-tech="' + id + '">' + techOptions + '</select><select class="form-select form-select-sm" aria-label="Dispatch status" data-request-dispatch="' + id + '">' + dispatchOptions + '</select></td>' +
                        '<td><button type="button" class="btn btn-sm btn-outline-success text-nowrap" data-request-view="' + id + '">View</button></td></tr>';
                }).join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No connection requests in this status.</td></tr>';
                const saveDispatch = async (id, techEl, statusEl) => {
                    const rawTech = String(techEl?.value || '');
                    let assignedToUserId = null, assignedStaffName = null;
                    if (rawTech.startsWith('u:')) { const parts = rawTech.split(':'); assignedToUserId = Number(parts[1]); assignedStaffName = parts.slice(2).join(':'); }
                    else if (rawTech.startsWith('n:')) { assignedStaffName = rawTech.slice(2); }
                    const dispatchStatus = statusEl?.value || (assignedStaffName ? 'assigned' : 'pending');
                    if (techEl) techEl.disabled = true;
                    if (statusEl) statusEl.disabled = true;
                    try {
                        await window.jsonFetchStrict('/api/admin/connection-requests/' + id + '/dispatch', { method: 'PATCH', body: JSON.stringify({ assignedToUserId, assignedStaffName, dispatchStatus }) });
                        await window.loadConnectionRequests(filter);
                    } catch (err) {
                        window.alert(err.message || 'Unable to update technician dispatch.');
                        if (techEl) techEl.disabled = false;
                        if (statusEl) statusEl.disabled = false;
                    }
                };
                body.querySelectorAll('[data-request-tech]').forEach(sel => {
                    sel.addEventListener('change', () => {
                        const id = Number(sel.dataset.requestTech);
                        const statusEl = body.querySelector('[data-request-dispatch="' + id + '"]');
                        if (statusEl && statusEl.value === 'pending' && sel.value) statusEl.value = 'assigned';
                        void saveDispatch(id, sel, statusEl);
                    });
                });
                body.querySelectorAll('[data-request-dispatch]').forEach(sel => {
                    sel.addEventListener('change', () => {
                        const id = Number(sel.dataset.requestDispatch);
                        const techEl = body.querySelector('[data-request-tech="' + id + '"]');
                        void saveDispatch(id, techEl, sel);
                    });
                });
                body.querySelectorAll('[data-request-status]').forEach(select => {
                    select.addEventListener('change', async () => {
                        const id = Number(select.dataset.requestStatus);
                        const nextStatus = select.value;
                        select.disabled = true;
                        try {
                            await window.jsonFetchStrict('/api/admin/connection-requests/' + id, {method: 'PATCH', body: JSON.stringify({status: nextStatus})});
                            await window.loadConnectionRequests(filter);
                        } catch (error) {
                            window.alert(error.message || 'Unable to update request.');
                            select.disabled = false;
                        }
                    });
                });
                body.querySelectorAll('[data-request-view]').forEach(button => {
                    button.addEventListener('click', async () => {
                        const id = Number(button.dataset.requestView);
                        try {
                            const data = await window.jsonFetchStrict('/api/admin/connection-requests/' + id);
                            const request = data.request || {};
                            const card = document.getElementById('connectionRequestDetailsCard');
                            const details = document.getElementById('connectionRequestDetails');
                            if (!card || !details) return;
                            details.innerHTML = '<dl class="row mb-0">'
                                + '<dt class="col-sm-3">Name</dt><dd class="col-sm-9">' + escapeHtml(request.name || '—') + '</dd>'
                                + '<dt class="col-sm-3">Phone</dt><dd class="col-sm-9">' + escapeHtml(request.phone || '—') + '</dd>'
                                + '<dt class="col-sm-3">Address</dt><dd class="col-sm-9">' + escapeHtml(request.address || '—') + '</dd>'
                                + '<dt class="col-sm-3">Area</dt><dd class="col-sm-9">' + escapeHtml(request.area || '—') + '</dd>'
                                + '<dt class="col-sm-3">Location</dt><dd class="col-sm-9">' + escapeHtml([request.union_name,request.upazila,request.district,request.division].filter(Boolean).join(', ') || '—') + ' · <a target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + ((request.latitude != null && request.longitude != null) ? (request.latitude + ',' + request.longitude) : encodeURIComponent([request.address,request.area,request.upazila,request.district].filter(Boolean).join(', '))) + '">Open in Google Maps</a></dd>'
                                + '<dt class="col-sm-3">Package</dt><dd class="col-sm-9">' + escapeHtml(request.package_name || '—') + (request.package_speed ? ' · ' + escapeHtml(request.package_speed) : '') + (request.package_price != null ? ' · ৳' + escapeHtml(String(request.package_price)) : '') + '</dd>'
                                + '<dt class="col-sm-3">Status</dt><dd class="col-sm-9">' + escapeHtml(request.status || 'pending') + '</dd>'
                                + '<dt class="col-sm-3">Submitted</dt><dd class="col-sm-9">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</dd>'
                                + '<dt class="col-sm-3">Notes</dt><dd class="col-sm-9">' + escapeHtml(request.notes || '—') + '</dd></dl>'
                                + '<div class="mt-3"><label class="form-label" for="connectionRequestNotes">Notes</label><textarea id="connectionRequestNotes" class="form-control" rows="2" maxlength="2000">' + escapeHtml(request.notes || '') + '</textarea></div>'
                                + '<div class="mt-3 d-flex gap-2"><button type="button" class="btn btn-success btn-sm" id="connectionRequestSaveNotes">Save notes</button><span class="small align-self-center" id="connectionRequestNotesResult" role="status"></span></div>';
                            card.style.display = 'block';
                            document.getElementById('connectionRequestSaveNotes').addEventListener('click', (event) => {
                                const saveButton = event.currentTarget;
                                const result = document.getElementById('connectionRequestNotesResult');
                                const run = async () => {
                                    try {
                                        await window.jsonFetchStrict('/api/admin/connection-requests/' + id, {method: 'PATCH', body: JSON.stringify({notes: document.getElementById('connectionRequestNotes').value})});
                                        if (result) { result.className = 'small text-success align-self-center'; result.textContent = 'Notes saved.'; }
                                    } catch (error) {
                                        if (result) { result.className = 'small text-danger align-self-center'; result.textContent = error.message || 'Unable to save notes.'; }
                                    }
                                };
                                if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(saveButton, run, { busyLabel: 'Saving…' });
                                return run();
                            });
                            card.scrollIntoView({behavior: 'smooth', block: 'nearest'});
                        } catch (error) {
                            window.alert(error.message || 'Unable to load request details.');
                        }
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load connection requests.') + '</td></tr>';
                return false;
            }
        };


        window.loadHRModule = async function(section = 'employees', editEmployeeId = null) {
            const valid = ['departments', 'employees', 'added'];
            section = valid.includes(String(section)) ? String(section) : 'employees';
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            const title = section === 'departments' ? 'Human Resource — Department' : section === 'added' ? 'Human Resource — Add Employee' : 'Human Resource — All Employees';
            setPageTitleSafe(title);
            root.innerHTML = '<section class="p-2 p-md-3"><div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap align-items-center gap-3 mb-4"><div class="rounded-4 d-flex align-items-center justify-content-center" style="width:50px;height:50px;background:#ecfdf5;color:#065f46;font-size:23px"><i class="bi bi-person-badge"></i></div><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Human Resource</div><h2 class="h5 fw-bold mb-0">' + escapeHtml(title) + '</h2><div class="small text-muted">Manage HR records independently from customer billing and MikroTik accounts.</div></div></div><div id="hrModuleContent"><div class="text-center text-muted py-5"><span class="spinner-border spinner-border-sm me-2"></span>Loading HR records…</div></div></div></div></section>';
            const content = root.querySelector('#hrModuleContent');
            try {
                if (section === 'departments') {
                    const data = await window.jsonFetchStrict('/api/hr/departments');
                    const departments = Array.isArray(data.departments) ? data.departments : [];
                    content.innerHTML =
                        '<div class="card border rounded-4 mb-4"><div class="card-header bg-white fw-bold">Add / Edit Department</div><div class="card-body"><form id="hrDepartmentForm" class="row g-3"><input type="hidden" id="hrDepartmentId"><div class="col-12 col-lg-4"><label class="form-label" for="hrDepartmentName">Department name</label><input id="hrDepartmentName" class="form-control" maxlength="120" required></div><div class="col-12 col-lg-5"><label class="form-label" for="hrDepartmentDescription">Description</label><input id="hrDepartmentDescription" class="form-control" maxlength="500"></div><div class="col-12 col-sm-6 col-lg-1"><label class="form-label" for="hrDepartmentStatus">Status</label><select id="hrDepartmentStatus" class="form-select"><option value="active">Active</option><option value="inactive">Inactive</option></select></div><div class="col-12 col-sm-6 col-lg-2 d-flex align-items-end gap-2"><button id="hrDepartmentSave" class="btn btn-success flex-grow-1" type="submit">Save</button><button id="hrDepartmentCancel" class="btn btn-outline-secondary" type="button">Clear</button></div><div id="hrDepartmentResult" class="col-12 small" role="status"></div></form></div></div>' +
                        '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2"><h3 class="h6 fw-bold mb-0">Departments</h3><span class="badge text-bg-light border">' + departments.length + ' records</span></div><div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Department</th><th>Description</th><th>Status</th><th>Employees</th><th>Actions</th></tr></thead><tbody id="hrDepartmentsBody">' +
                        (departments.length ? departments.map(d => '<tr><td class="fw-semibold">' + escapeHtml(d.name) + '</td><td>' + escapeHtml(d.description || '—') + '</td><td><span class="badge ' + (d.status === 'active' ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(d.status) + '</span></td><td>' + Number(d.employee_count || 0) + '</td><td><div class="d-flex gap-1"><button type="button" class="btn btn-sm btn-outline-success" data-hr-dept-edit="' + Number(d.id) + '">Edit</button><button type="button" class="btn btn-sm btn-outline-danger" data-hr-dept-delete="' + Number(d.id) + '"' + (Number(d.employee_count || 0) ? ' disabled title="Move employees first"' : '') + '>Delete</button></div></td></tr>').join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No departments yet. Add the first department above.</td></tr>') +
                        '</tbody></table></div>';
                    const form = document.getElementById('hrDepartmentForm');
                    const result = document.getElementById('hrDepartmentResult');
                    const deptSaveBtn = document.getElementById('hrDepartmentSave');
                    let deptDirtyApi = null;
                    const saveDept = async () => {
                        if (!form.reportValidity()) throw new Error('Enter department name.');
                        const id = document.getElementById('hrDepartmentId').value;
                        const payload = {name:document.getElementById('hrDepartmentName').value,description:document.getElementById('hrDepartmentDescription').value,status:document.getElementById('hrDepartmentStatus').value};
                        await window.jsonFetchStrict('/api/hr/departments' + (id ? '/' + id : ''), {method:id ? 'PUT' : 'POST',body:JSON.stringify(payload)});
                        await window.loadHRModule('departments');
                    };
                    if (window.FazDirtySave && deptSaveBtn) {
                        deptDirtyApi = window.FazDirtySave.attach({ container: form, button: deptSaveBtn, mode: 'create', createLabel: 'Save', errorElement: result, onSave: saveDept });
                    } else {
                        form.addEventListener('submit', async event => {
                            event.preventDefault();
                            deptSaveBtn.disabled = true;
                            try { await saveDept(); }
                            catch(error) { result.textContent = error.message || 'Unable to save department.'; result.className = 'col-12 small text-danger'; }
                            finally { deptSaveBtn.disabled = false; }
                        });
                    }
                    const clearForm = () => { form.reset(); document.getElementById('hrDepartmentId').value = ''; result.textContent = ''; result.className = 'col-12 small'; if (deptDirtyApi) { deptDirtyApi.setMode('create', 'Save'); deptDirtyApi.refreshBaseline(); } else deptSaveBtn.textContent = 'Save'; };
                    document.getElementById('hrDepartmentCancel').addEventListener('click', clearForm);
                    content.querySelectorAll('[data-hr-dept-edit]').forEach(button => button.addEventListener('click', () => {
                        const d = departments.find(item => Number(item.id) === Number(button.dataset.hrDeptEdit)); if (!d) return;
                        document.getElementById('hrDepartmentId').value = d.id; document.getElementById('hrDepartmentName').value = d.name || '';
                        document.getElementById('hrDepartmentDescription').value = d.description || ''; document.getElementById('hrDepartmentStatus').value = d.status || 'active';
                        if (deptDirtyApi) { deptDirtyApi.setMode('edit'); deptDirtyApi.refreshBaseline(); } else deptSaveBtn.textContent = 'Update';
                        document.getElementById('hrDepartmentName').focus();
                    }));
                    content.querySelectorAll('[data-hr-dept-delete]').forEach(button => button.addEventListener('click', () => {
                        if (!window.confirm('Delete this department?')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/hr/departments/' + button.dataset.hrDeptDelete, {method:'DELETE'}); await window.loadHRModule('departments'); }
                            catch(error) { window.alert(error.message || 'Unable to delete department.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                        return run();
                    }));
                    return true;
                }

                const sort = section === 'added' ? 'added' : 'name';
                const data = await window.jsonFetchStrict('/api/hr/employees?sort=' + sort);
                const employees = Array.isArray(data.employees) ? data.employees : [];
                const departments = Array.isArray(data.departments) ? data.departments : [];
                let panelLoginByEmail = new Map(); let invitePendingByEmail = new Map();
                if (section === 'employees') {
                    const [panelUsers, panelInvites] = await Promise.all([window.jsonFetchStrict('/api/admin/users'), window.jsonFetchStrict('/api/admin/users/invitations')]);
                    (Array.isArray(panelUsers.users) ? panelUsers.users : []).forEach(u => { if (u.email) panelLoginByEmail.set(String(u.email).trim().toLowerCase(), u); });
                    (Array.isArray(panelInvites.invitations) ? panelInvites.invitations : []).filter(i => i.status === 'pending').forEach(i => { if (i.email) invitePendingByEmail.set(String(i.email).trim().toLowerCase(), i); });
                }
                const hrPanelLoginCell = (e) => {
                    const email = String(e.email || '').trim().toLowerCase();
                    if (!email) return '<span class="badge text-bg-light border">No email</span>';
                    if (panelLoginByEmail.has(email)) return '<span class="badge text-bg-success">Has Panel Login</span>';
                    if (invitePendingByEmail.has(email)) return '<span class="badge text-bg-warning">Invite Pending</span>';
                    return '<button type="button" class="btn btn-sm btn-outline-success" data-hr-invite-staff="' + escapeHtml(email) + '">Invite as Sub-Staff</button>';
                };
                const departmentOptions = '<option value="">No department</option>' + departments.map(d => '<option value="' + Number(d.id) + '">' + escapeHtml(d.name + (d.status === 'active' ? '' : ' (Inactive)')) + '</option>').join('');
                const formHtml =
                    '<div class="card border rounded-4 mb-4"><div class="card-header bg-white fw-bold">Add / Edit Employee</div><div class="card-body"><form id="hrEmployeeForm" class="row g-3"><input type="hidden" id="hrEmployeeId"><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeName">Full name</label><input id="hrEmployeeName" class="form-control" maxlength="160" required></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeCode">Employee code</label><input id="hrEmployeeCode" class="form-control" maxlength="40"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeDepartment">Department</label><select id="hrEmployeeDepartment" class="form-select">' + departmentOptions + '</select></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeDesignation">Designation</label><input id="hrEmployeeDesignation" class="form-control" maxlength="120"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeePhone">Phone</label><input id="hrEmployeePhone" class="form-control" maxlength="40" inputmode="tel"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeEmail">Email</label><input id="hrEmployeeEmail" class="form-control" maxlength="254" type="email"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeJoiningDate">Joining date</label><input id="hrEmployeeJoiningDate" class="form-control" type="date"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeStatus">Status</label><select id="hrEmployeeStatus" class="form-select"><option value="active">Active</option><option value="inactive">Inactive</option></select></div><div class="col-12"><label class="form-label" for="hrEmployeeNotes">Notes</label><textarea id="hrEmployeeNotes" class="form-control" rows="2" maxlength="2000"></textarea></div><div class="col-12 d-flex flex-wrap align-items-center gap-3"><div class="form-check mb-0"><input id="hrEmployeeTechnician" class="form-check-input" type="checkbox"><label class="form-check-label fw-semibold" for="hrEmployeeTechnician">Technician</label></div><div class="ms-auto d-flex gap-2"><button id="hrEmployeeSave" class="btn btn-success px-4" type="submit">Save</button><button id="hrEmployeeCancel" class="btn btn-outline-secondary" type="button">Clear</button></div></div><div id="hrEmployeeResult" class="col-12 small" role="status"></div></form></div></div>';
                const listHtml =
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3"><h3 class="h6 fw-bold mb-0">' + escapeHtml(title) + ' <span class="badge text-bg-light border">' + employees.length + ' records</span></h3><button type="button" class="btn btn-success" id="hrAddEmployeeBtn">+ Add Employee</button></div>' +
                    '<div class="row g-2 mb-3"><div class="col-12 col-md-6"><input id="hrEmployeeSearch" class="form-control" placeholder="Search name, phone, code…"></div><div class="col-6 col-md-3"><select id="hrEmployeeTechFilter" class="form-select"><option value="">All</option><option value="tech">Technicians</option><option value="nontech">Non-technicians</option></select></div><div class="col-6 col-md-3"><select id="hrEmployeeStatusFilter" class="form-select"><option value="">All status</option><option value="active">Active</option><option value="inactive">Inactive</option></select></div></div>' + '<div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Employee</th><th>Department</th><th>Contact</th><th>Designation</th><th>Joining date</th><th>Status</th><th>Panel Login</th><th>Actions</th></tr></thead><tbody id="hrEmployeesBody">' +
                    (employees.length ? employees.map(e => '<tr data-hr-search="' + escapeHtml(((e.full_name||'')+' '+(e.phone||'')+' '+(e.employee_code||'')).toLowerCase()) + '" data-hr-tech="' + (e.is_technician?'tech':'nontech') + '" data-hr-status="' + escapeHtml(e.status||'') + '"><td><div class="fw-semibold">' + escapeHtml(e.full_name) + '</div><div class="small text-muted">' + escapeHtml(e.employee_code || 'No code') + '</div></td><td>' + escapeHtml(e.department_name || '—') + '</td><td>' + escapeHtml(e.phone || '—') + '<div class="small text-muted">' + escapeHtml(e.email || '') + '</div></td><td>' + escapeHtml(e.designation || '—') + (e.is_technician ? ' <span class="badge text-bg-success">Technician</span>' : '') + '</td><td class="text-nowrap">' + escapeHtml(e.joining_date ? String(e.joining_date).slice(0,10) : '—') + '</td><td><span class="badge ' + (e.status === 'active' ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(e.status) + '</span></td><td>' + hrPanelLoginCell(e) + '</td><td><div class="d-flex gap-1"><button type="button" class="btn btn-sm btn-outline-success" data-hr-employee-edit="' + Number(e.id) + '">Edit</button><button type="button" class="btn btn-sm btn-outline-danger" data-hr-employee-delete="' + Number(e.id) + '">Delete</button></div></td></tr>').join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No employee records found.</td></tr>') +
                    '</tbody></table></div>';
                content.innerHTML = section === 'added' ? formHtml : listHtml;
                if (section !== 'added') {
                    document.getElementById('hrAddEmployeeBtn').addEventListener('click', () => window.loadHRModule('added'));
                    const applyFilter = () => {
                        const q = document.getElementById('hrEmployeeSearch').value.trim().toLowerCase();
                        const tech = document.getElementById('hrEmployeeTechFilter').value;
                        const st = document.getElementById('hrEmployeeStatusFilter').value;
                        content.querySelectorAll('#hrEmployeesBody tr[data-hr-search]').forEach(row => {
                            row.style.display = (!q || row.dataset.hrSearch.includes(q)) && (!tech || row.dataset.hrTech === tech) && (!st || row.dataset.hrStatus === st) ? '' : 'none';
                        });
                    };
                    ['hrEmployeeSearch','hrEmployeeTechFilter','hrEmployeeStatusFilter'].forEach(id => document.getElementById(id).addEventListener('input', applyFilter));
                    content.querySelectorAll('[data-hr-employee-edit]').forEach(button => button.addEventListener('click', () => window.loadHRModule('added', Number(button.dataset.hrEmployeeEdit))));
                    content.querySelectorAll('[data-hr-invite-staff]').forEach(button => button.addEventListener('click', () => {
                        const email = button.dataset.hrInviteStaff;
                        if (!window.confirm('Invite ' + email + ' as Sub-Staff? An invitation link will be emailed.')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/admin/users', {method:'POST',body:JSON.stringify({email, role:'staff'})}); await window.loadHRModule('employees'); }
                            catch(error) { window.alert(error.message || 'Unable to send Sub-Staff invitation.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                        return run();
                    }));
                    content.querySelectorAll('[data-hr-employee-delete]').forEach(button => button.addEventListener('click', () => {
                        if (!window.confirm('Delete this employee record?')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/hr/employees/' + button.dataset.hrEmployeeDelete, {method:'DELETE'}); await window.loadHRModule('employees'); }
                            catch(error) { window.alert(error.message || 'Unable to delete employee.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                        return run();
                    }));
                    return true;
                }
                const form = document.getElementById('hrEmployeeForm');
                const result = document.getElementById('hrEmployeeResult');
                const empSaveBtn = document.getElementById('hrEmployeeSave');
                let empDirtyApi = null;
                const saveEmp = async () => {
                    if (!form.reportValidity()) throw new Error('Enter required employee fields.');
                    const id = document.getElementById('hrEmployeeId').value;
                    const payload = {
                        full_name:document.getElementById('hrEmployeeName').value,
                        employee_code:document.getElementById('hrEmployeeCode').value,
                        department_id:document.getElementById('hrEmployeeDepartment').value,
                        designation:document.getElementById('hrEmployeeDesignation').value,is_technician:document.getElementById('hrEmployeeTechnician').checked,
                        phone:document.getElementById('hrEmployeePhone').value,
                        email:document.getElementById('hrEmployeeEmail').value,
                        joining_date:document.getElementById('hrEmployeeJoiningDate').value,
                        status:document.getElementById('hrEmployeeStatus').value,
                        notes:document.getElementById('hrEmployeeNotes').value
                    };
                    await window.jsonFetchStrict('/api/hr/employees' + (id ? '/' + id : ''), {method:id ? 'PUT' : 'POST',body:JSON.stringify(payload)});
                    await window.loadHRModule('employees');
                };
                if (window.FazDirtySave && empSaveBtn) {
                    empDirtyApi = window.FazDirtySave.attach({ container: form, button: empSaveBtn, mode: 'create', createLabel: 'Save', errorElement: result, onSave: saveEmp });
                } else {
                    form.addEventListener('submit', async event => {
                        event.preventDefault();
                        empSaveBtn.disabled = true;
                        try { await saveEmp(); }
                        catch(error) { result.textContent = error.message || 'Unable to save employee.'; result.className = 'col-12 small text-danger'; }
                        finally { empSaveBtn.disabled = false; }
                    });
                }
                const clearForm = () => { form.reset(); document.getElementById('hrEmployeeId').value = ''; result.textContent = ''; result.className = 'col-12 small'; if (empDirtyApi) { empDirtyApi.setMode('create', 'Save'); empDirtyApi.refreshBaseline(); } else empSaveBtn.textContent = 'Save'; };
                document.getElementById('hrEmployeeCancel').addEventListener('click', clearForm);
                if (editEmployeeId) {
                    const e = employees.find(item => Number(item.id) === Number(editEmployeeId));
                    if (e) {
                    document.getElementById('hrEmployeeId').value = e.id; document.getElementById('hrEmployeeName').value = e.full_name || '';
                    document.getElementById('hrEmployeeCode').value = e.employee_code || ''; document.getElementById('hrEmployeeDepartment').value = e.department_id || '';
                    document.getElementById('hrEmployeeDesignation').value = e.designation || ''; document.getElementById('hrEmployeeTechnician').checked = Boolean(e.is_technician); document.getElementById('hrEmployeePhone').value = e.phone || '';
                    document.getElementById('hrEmployeeEmail').value = e.email || ''; document.getElementById('hrEmployeeJoiningDate').value = e.joining_date ? String(e.joining_date).slice(0,10) : '';
                    document.getElementById('hrEmployeeStatus').value = e.status || 'active'; document.getElementById('hrEmployeeNotes').value = e.notes || '';
                    if (empDirtyApi) { empDirtyApi.setMode('edit'); empDirtyApi.refreshBaseline(); } else empSaveBtn.textContent = 'Update';
                    document.getElementById('hrEmployeeName').focus();
                    }
                }
                return true;
            } catch(error) {
                content.innerHTML = '<div class="alert alert-danger mb-0" role="alert">' + escapeHtml(error.message || 'Unable to load HR records.') + '</div>';
                return false;
            }
        };


        window.loadNetworkDiagram = async function() {
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            setPageTitleSafe('Network Diagram');
            root.innerHTML = '<section class="p-2 p-md-3"><div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-4"><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Network Overview</div><h2 class="h5 fw-bold mb-1">Network Diagram</h2><p class="small text-muted mb-0">Shows recorded devices and explicit topology relationships; unknown links are not guessed.</p></div><button type="button" class="btn btn-outline-success" onclick="window.loadNetworkDiagram()"><i class="bi bi-arrow-clockwise me-2"></i>Refresh</button></div><div id="networkDiagramContent"><div class="text-center text-muted py-5"><span class="spinner-border spinner-border-sm me-2"></span>Loading network inventory…</div></div></div></div></section>';
            const content = root.querySelector('#networkDiagramContent');
            try {
                const data = await window.jsonFetch('/api/network-map/diagram');
                const devices = Array.isArray(data.devices) ? data.devices : [];
                const links = Array.isArray(data.links) ? data.links : [];
                const latest = data.latestRun || null;
                const labels = {mikrotik:'MikroTik',olt:'OLT',onu:'ONU',ont:'ONT',access_point:'Access Point',cpe:'CPE',other:'Other'};
                const icons = {mikrotik:'bi-router',olt:'bi-hdd-network',onu:'bi-hdd-stack',ont:'bi-hdd-stack',access_point:'bi-wifi',cpe:'bi-router-fill',other:'bi-diagram-3'};
                const runStatus = latest ? escapeHtml(latest.status) + ' · ' + Number(latest.discoveredCount || 0) + ' discovered' : 'No discovery runs recorded';
                const cards = devices.map(device => {
                    const kind = labels[device.deviceType] || 'Device';
                    const icon = icons[device.deviceType] || 'bi-diagram-3';
                    const ip = device.managementIp || 'No management IP';
                    const mac = device.macAddress || 'No MAC recorded';
                    const location = device.location || 'Location not recorded';
                    const lastSeen = device.lastSeenAt ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(device.lastSeenAt) : device.lastSeenAt) : 'Not observed yet';
                    return '<div class="col-12 col-md-6 col-xxl-4"><article class="card h-100 border rounded-4"><div class="card-body p-3"><div class="d-flex align-items-start gap-3"><div class="rounded-3 d-flex align-items-center justify-content-center flex-shrink-0" style="width:42px;height:42px;background:#ecfdf5;color:#065f46;font-size:20px"><i class="bi ' + icon + '"></i></div><div class="min-w-0 flex-grow-1"><div class="fw-bold text-break">' + escapeHtml(device.name) + '</div><span class="badge text-bg-light border">' + escapeHtml(kind) + '</span></div></div><dl class="row small mt-3 mb-0"><dt class="col-4 text-muted">IP</dt><dd class="col-8 text-break">' + escapeHtml(ip) + '</dd><dt class="col-4 text-muted">MAC</dt><dd class="col-8 text-break">' + escapeHtml(mac) + '</dd><dt class="col-4 text-muted">Vendor / Model</dt><dd class="col-8">' + escapeHtml([device.vendor,device.model].filter(Boolean).join(' · ') || 'Not recorded') + '</dd><dt class="col-4 text-muted">Location</dt><dd class="col-8">' + escapeHtml(location) + '</dd><dt class="col-4 text-muted">Last observed</dt><dd class="col-8">' + escapeHtml(lastSeen) + '</dd></dl></div></article></div>';
                }).join('');
                const linkRows = links.map(link => '<tr><td class="fw-semibold">' + escapeHtml(link.fromName) + ' <i class="bi bi-arrow-right mx-1 text-success"></i> ' + escapeHtml(link.toName) + '</td><td>' + escapeHtml(link.relationship) + '</td><td><span class="badge ' + (link.matchStatus === 'verified' ? 'text-bg-success' : link.matchStatus === 'disputed' ? 'text-bg-danger' : 'text-bg-secondary') + '">' + escapeHtml(link.matchStatus) + '</span></td><td class="text-nowrap">' + escapeHtml(link.lastSeenAt ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(link.lastSeenAt) : link.lastSeenAt) : '—') + '</td></tr>').join('');
                content.innerHTML =
                    '<div class="row g-3 mb-4"><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Devices loaded</div><div class="h3 fw-bold mb-0">' + Number(devices.length) + '</div></div></div><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Topology links</div><div class="h3 fw-bold mb-0">' + Number(links.length) + '</div></div></div><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Latest discovery</div><div class="fw-bold text-break">' + runStatus + '</div></div></div></div>' +
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3"><h3 class="h6 fw-bold mb-0">Device inventory</h3><span class="small text-muted">Device details only · no credentials exposed</span></div>' +
                    (devices.length ? '<div class="row g-3 mb-4">' + cards + '</div>' : '<div class="alert alert-info">No network devices have been recorded yet. Configure a supported discovery source or add devices in MikroTik / OLT management first.</div>') +
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2"><h3 class="h6 fw-bold mb-0">Recorded topology relationships</h3><span class="small text-muted">Verified and unverified links are labelled separately.</span></div>' +
                    '<div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Connection</th><th>Relationship</th><th>Evidence status</th><th>Last observed</th></tr></thead><tbody>' +
                    (links.length ? linkRows : '<tr><td colspan="4" class="text-center text-muted py-4">No topology relationships recorded yet. The diagram will not invent connections.</td></tr>') +
                    '</tbody></table></div>';
                return true;
            } catch (error) {
                content.innerHTML = '<div class="alert alert-danger mb-0" role="alert">' + escapeHtml(error.message || 'Unable to load network diagram.') + '</div>';
                return false;
            }
        };




        const currentAdminCanInvitePrivileged = (function(){var r=String(document.body.dataset.userRole||'');return r.toLowerCase().replace(/[\s_-]/g,'')==='superadmin'||r==='tenant_admin';})();
        let currentStaffMode = 'all';
        window.loadStaffInvitations = async function(mode = currentStaffMode) {
            const body = document.getElementById('rbacInvitationsBody');
            if (!body) return false;
            currentStaffMode = ['sub-staff','account-manage'].includes(mode) ? mode : 'all';
            window.__fazStaffMode = currentStaffMode;
            body.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading invitations…</td></tr>';
            try {
                const data = await window.jsonFetchStrict('/api/admin/users/invitations');
                let invitations = Array.isArray(data.invitations) ? data.invitations : [];
                if (currentStaffMode === 'sub-staff') invitations = invitations.filter(item => item.role === 'staff');
                body.innerHTML = invitations.length ? invitations.map(item => {
                    const created = item.created_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(item.created_at) : item.created_at) : '—';
                    const expires = item.expires_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(item.expires_at) : item.expires_at) : '—';
                    const action = item.status === 'pending' ? '<button type="button" class="btn btn-sm btn-outline-danger" data-invitation-cancel="' + Number(item.id) + '">Cancel</button>' : '<span class="badge text-bg-warning">Needs attention</span>';
                    return '<tr><td class="text-break fw-semibold">' + escapeHtml(item.email) + '</td><td>' + escapeHtml(item.role) + '</td><td class="text-nowrap">' + escapeHtml(created) + '</td><td class="text-nowrap">' + escapeHtml(expires) + '</td><td>' + action + '</td></tr>';
                }).join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No pending invitations.</td></tr>';
                body.querySelectorAll('[data-invitation-cancel]').forEach(button => button.addEventListener('click', () => {
                    if (!window.confirm('Cancel this invitation? Its link will no longer work.')) return;
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/invitations/' + button.dataset.invitationCancel, {method:'DELETE'}); await window.loadStaffInvitations(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to cancel invitation.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Cancelling…' });
                    return run();
                }));
                return true;
            } catch(error) {
                body.innerHTML = '<tr><td colspan="5" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load invitations.') + '</td></tr>';
                return false;
            }
        };

        window.loadStaffManagement = async function(mode = 'all') {
            currentStaffMode = ['sub-staff','account-manage'].includes(mode) ? mode : 'all';
            window.__fazStaffMode = currentStaffMode;
            if (typeof window.switchView === 'function') window.switchView('staff-management');
            const title = currentStaffMode === 'sub-staff' ? 'Sub-Staff' : currentStaffMode === 'account-manage' ? 'Account Management' : 'Staff Management';
            setPageTitleSafe(title);
            const heading = document.getElementById('rbacStaffHeading');
            const createHeading = document.getElementById('rbacCreateAccountHeading');
            const accountsHeading = document.getElementById('rbacAccountsHeading');
            const invitesHeading = document.getElementById('rbacInvitationsHeading');
            if (heading) heading.textContent = title;
            if (createHeading) createHeading.textContent = currentStaffMode === 'sub-staff' ? 'Create Sub-Staff Account' : currentStaffMode === 'account-manage' ? 'Create Account' : 'Create Admin / Staff Account';
            if (accountsHeading) accountsHeading.textContent = currentStaffMode === 'sub-staff' ? 'Sub-Staff Accounts' : currentStaffMode === 'account-manage' ? 'Managed Accounts' : 'Accounts';
            const inviteFocusLabel = document.getElementById('rbacInviteFocusLabel'); if (inviteFocusLabel) inviteFocusLabel.textContent = currentStaffMode === 'sub-staff' ? 'Invite / Create Sub-Staff' : 'Invite / Create Account';
            if (invitesHeading) invitesHeading.textContent = currentStaffMode === 'sub-staff' ? 'Sub-Staff Invitations' : currentStaffMode === 'account-manage' ? 'Account Invitations' : 'Pending Invitations';
            const roleSelect = document.getElementById('rbacRole');
            if (roleSelect) {
                Array.from(roleSelect.options).forEach(option => {
                    const hidden = option.value !== 'staff' && (!currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff');
                    option.hidden = hidden; option.disabled = hidden;
                });
                if (!currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff') roleSelect.value = 'staff';
                roleSelect.disabled = !currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff';
            }
            const usersBody = document.getElementById('rbacUsersBody');
            if (!usersBody) return false;
            usersBody.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading accounts…</td></tr>';
            try {
                const data = await window.jsonFetchStrict('/api/admin/users');
                let users = Array.isArray(data.users) ? data.users : [];
                if (currentStaffMode === 'sub-staff') users = users.filter(user => user.role === 'staff');
                usersBody.innerHTML = users.length ? users.map(user => {
                    const created = user.created_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(user.created_at) : user.created_at) : '—';
                    const firstLogin = user.is_first_login ? '<span class="badge text-bg-warning">Pending verification</span>' : '<span class="badge text-bg-success">Complete</span>';
                    const status = user.status === 'disabled' ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success">Active</span>';
                    const nextStatus = user.status === 'disabled' ? 'active' : 'disabled';
                    const statusLabel = user.status === 'disabled' ? 'Activate' : 'Disable';
                    const resend = user.is_first_login ? '<button type="button" class="btn btn-sm btn-outline-primary" data-user-resend="' + Number(user.id) + '">Resend invite</button>' : '';
                    return '<tr><td class="fw-semibold">' + escapeHtml(user.username) + '</td><td class="text-break">' + escapeHtml(user.email) + '</td><td><span class="badge text-bg-light border">' + escapeHtml(user.role) + '</span></td><td>' + firstLogin + '</td><td>' + status + '</td><td class="text-nowrap">' + escapeHtml(created) + '</td><td><div class="d-flex flex-wrap gap-1">' + resend + '<button type="button" class="btn btn-sm btn-outline-success" data-user-status="' + Number(user.id) + '" data-next-status="' + nextStatus + '">' + statusLabel + '</button><button type="button" class="btn btn-sm btn-outline-danger" data-user-delete="' + Number(user.id) + '">Delete</button></div></td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No accounts found for this view.</td></tr>';
                usersBody.querySelectorAll('[data-user-status]').forEach(button => button.addEventListener('click', () => {
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userStatus + '/status', {method:'PATCH',body:JSON.stringify({status:button.dataset.nextStatus})}); await window.loadStaffManagement(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to update account status.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Updating…' });
                    return run();
                }));
                usersBody.querySelectorAll('[data-user-delete]').forEach(button => button.addEventListener('click', () => {
                    if (!window.confirm('Delete this account? This action cannot be undone.')) return;
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userDelete, {method:'DELETE'}); await window.loadStaffManagement(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to delete account.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                    return run();
                }));
                usersBody.querySelectorAll('[data-user-resend]').forEach(button => button.addEventListener('click', () => {
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userResend + '/resend-invitation', {method:'POST',body:JSON.stringify({})}); window.alert('Invitation resent.'); await window.loadStaffInvitations(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to resend invitation.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                    return run();
                }));
                await window.loadStaffInvitations(currentStaffMode);
                const form = document.getElementById('rbacCreateUserForm');
                if (form && !form.dataset.rbacSubmitBound) {
                    form.dataset.rbacSubmitBound = '1';
                    form.addEventListener('submit', event => {
                        event.preventDefault();
                        const result = document.getElementById('rbacCreateUserResult');
                        const button = document.getElementById('rbacCreateUserBtn');
                        const usernameInput = document.getElementById('rbacUsername');
                        const payload = {
                            ...(usernameInput && usernameInput.value ? { username: usernameInput.value } : {}),
                            email:document.getElementById('rbacEmail')?.value || '',
                            role:currentStaffMode === 'sub-staff' || !currentAdminCanInvitePrivileged ? 'staff' : (document.getElementById('rbacRole')?.value || 'staff')
                        };
                        const run = async () => {
                            if (result) { result.className = 'small'; result.textContent = ''; }
                            try {
                                await window.jsonFetchStrict('/api/admin/users', {method:'POST',body:JSON.stringify(payload)});
                                if (result) { result.className = 'small text-success'; result.textContent = 'Invitation sent successfully. The account activates after email verification.'; }
                                form.reset();
                                if (roleSelect) roleSelect.value = 'staff';
                                await window.loadStaffManagement(currentStaffMode);
                            } catch(error) {
                                if (result) { result.className = 'small text-danger'; result.textContent = error.message || 'Unable to send invitation.'; }
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction && button) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                        return run();
                    });
                }
                return true;
            } catch(error) {
                usersBody.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load accounts.') + '</td></tr>';
                await window.loadStaffInvitations(currentStaffMode);
                return false;
            }
        };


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
            const fmtTime = (v) => v ? new Date(v).toLocaleString() : '—';
            let currentTab = 'ipdr';
            let currentPage = 1;

            dynamic.innerHTML = `<section class="admin-view p-3" id="ipdrReportsView">
              <style>
                #ipdrReportsView input.form-control::placeholder { color: #94a3b8; opacity: 1; }
                #ipdrReportsView input[type="date"]:invalid, #ipdrReportsView input[type="date"]:not(:focus):placeholder-shown { color: #64748b; }
              </style>
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div class="small text-success fw-bold">REGULATORY &amp; COMPLIANCE</div>
                  <h3 class="mb-1">IPDR Session Logs &amp; BTRC Reports</h3>
                  <div class="text-muted small">Historical PPPoE &amp; Hotspot IP/MAC session archive and dynamic BTRC subscriber compliance breakdown.</div>
                </div>
                <div class="d-flex flex-wrap gap-2">
                  <button type="button" class="btn btn-outline-secondary btn-sm" id="ipdrPrintBtn"><i class="bi bi-printer me-1"></i>Print Report</button>
                </div>
              </div>
              <div id="ipdrErrorBanner" class="alert alert-danger py-2 px-3 small d-none" role="alert"></div>
              <ul class="nav nav-tabs mb-3" role="tablist">
                <li class="nav-item"><button type="button" class="nav-link active" data-ipdr-tab="ipdr"><i class="bi bi-search me-1"></i>IPDR Lookup &amp; Export</button></li>
                <li class="nav-item"><button type="button" class="nav-link" data-ipdr-tab="btrc"><i class="bi bi-file-earmark-spreadsheet me-1"></i>BTRC Subscriber Summary</button></li>
              </ul>

              <div id="ipdrTabPanel">
                <div class="card border-0 shadow-sm mb-3"><div class="card-body">
                  <form id="ipdrFilterForm" class="row g-2 align-items-end">
                    <div class="col-6 col-md-2"><label class="form-label small fw-semibold" for="ipdrFilterIp">Framed IP</label><input id="ipdrFilterIp" class="form-control form-control-sm" placeholder="e.g. 103.x.x.x" autocomplete="off"></div>
                    <div class="col-6 col-md-2"><label class="form-label small fw-semibold" for="ipdrFilterMac">MAC Address</label><input id="ipdrFilterMac" class="form-control form-control-sm" placeholder="AA:BB:CC:..." autocomplete="off"></div>
                    <div class="col-6 col-md-2"><label class="form-label small fw-semibold" for="ipdrFilterUser">Username</label><input id="ipdrFilterUser" class="form-control form-control-sm" placeholder="PPPoE / Hotspot ID" autocomplete="off"></div>
                    <div class="col-6 col-md-1"><label class="form-label small fw-semibold" for="ipdrFilterService">Service</label><select id="ipdrFilterService" class="form-select form-select-sm"><option value="all">All</option><option value="pppoe">PPPoE</option><option value="hotspot">Hotspot</option></select></div>
                    <div class="col-6 col-md-1"><label class="form-label small fw-semibold" for="ipdrFilterStatus">Status</label><select id="ipdrFilterStatus" class="form-select form-select-sm"><option value="all">All</option><option value="active">Active</option><option value="closed">Closed</option></select></div>
                    <div class="col-6 col-md-2"><label class="form-label small fw-semibold" for="ipdrFilterFrom">From</label><input id="ipdrFilterFrom" type="date" class="form-control form-control-sm"></div>
                    <div class="col-6 col-md-2"><label class="form-label small fw-semibold" for="ipdrFilterTo">To</label><input id="ipdrFilterTo" type="date" class="form-control form-control-sm"></div>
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
                <div class="card border-0 shadow-sm"><div class="table-responsive">
                  <table class="table table-sm table-hover align-middle mb-0">
                    <thead class="table-light"><tr><th>Service</th><th>Username / Customer</th><th>Framed IP</th><th>MAC (Calling Station)</th><th>Status</th><th>Started</th><th>Ended / Last Seen</th><th>Data (↓ / ↑)</th></tr></thead>
                    <tbody id="ipdrRowsBody"><tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading IPDR sessions…</td></tr></tbody>
                  </table>
                </div>
                <div class="card-footer bg-white d-flex justify-content-between align-items-center">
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
                  <div class="col-lg-7"><div class="card border-0 shadow-sm h-100"><div class="card-header bg-white fw-bold small">Subscribers by Package / Bandwidth Tier</div><div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th>Package</th><th>Speed / Rate</th><th>Price</th><th class="text-end">Total</th><th class="text-end">Active</th><th class="text-end">Expired</th></tr></thead><tbody id="btrcPackageBody"></tbody></table></div></div></div>
                  <div class="col-lg-5"><div class="card border-0 shadow-sm h-100"><div class="card-header bg-white fw-bold small">Subscribers by Area / Zone</div><div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead class="table-light"><tr><th>Area / Zone</th><th class="text-end">Total</th><th class="text-end">Active</th><th class="text-end">Expired</th></tr></thead><tbody id="btrcAreaBody"></tbody></table></div></div></div>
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
                const metaEl = document.getElementById('ipdrMetaSummary');
                setBtnLoading(triggerBtn, true, loadingLabel);
                if (metaEl) metaEl.innerHTML = `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${esc(loadingLabel)}`;
                if (body) body.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>${esc(loadingLabel)}</td></tr>`;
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
                        return;
                    }
                    body.innerHTML = rows.map(r => `<tr>
                      <td><span class="badge ${r.service_type === 'pppoe' ? 'text-bg-primary' : 'text-bg-info'}">${esc(String(r.service_type || '').toUpperCase())}</span></td>
                      <td><div class="fw-semibold">${esc(r.username)}</div><div class="small text-muted">${esc(r.customer_name && r.customer_name !== r.username ? r.customer_name : (r.package_name || ''))}</div></td>
                      <td><code>${esc(r.framed_ip || '—')}</code></td>
                      <td><code class="small">${esc(r.calling_station_id || '—')}</code></td>
                      <td><span class="badge ${r.status === 'active' ? 'text-bg-success' : 'text-bg-secondary'}">${esc(r.status)}</span></td>
                      <td class="small">${esc(fmtTime(r.started_at))}</td>
                      <td class="small">${esc(fmtTime(r.ended_at || r.last_seen_at))}</td>
                      <td class="small">↓ ${esc(fmtBytes(r.rx_bytes))} · ↑ ${esc(fmtBytes(r.tx_bytes))}</td>
                    </tr>`).join('');
                } catch (err) {
                    const errMsg = err?.message || 'Failed to load IPDR logs';
                    showIpdrError(errMsg);
                    if (metaEl) metaEl.textContent = `Error at ${nowClock()}: ${errMsg}`;
                    if (body) body.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-3">${esc(errMsg)}</td></tr>`;
                } finally {
                    setBtnLoading(triggerBtn, false);
                }
            };

            const loadBtrc = async ({ triggerBtn = null } = {}) => {
                showIpdrError('');
                const subEl = document.getElementById('btrcOrgSub');
                const pkgBody = document.getElementById('btrcPackageBody');
                const areaBody = document.getElementById('btrcAreaBody');
                setBtnLoading(triggerBtn, true, 'Refreshing…');
                if (subEl) subEl.innerHTML = '<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Refreshing BTRC summary…';
                if (pkgBody && !pkgBody.children.length) pkgBody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr>';
                if (areaBody && !areaBody.children.length) areaBody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr>';
                try {
                    const res = await jsonFetch('/api/reports/btrc-summary');
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load BTRC summary');
                    const m = res.meta || {};
                    const s = res.summary || {};
                    document.getElementById('btrcOrgTitle').textContent = `${m.companyName || ''} — BTRC Compliance Summary`;
                    if (subEl) subEl.textContent = `Updated at ${nowClock()} · License: ${m.btrcLicense || 'Not set in Brand Identity'} · IPDR Archived Sessions: ${s.ipdrStats?.total_sessions || 0} (${s.ipdrStats?.active_sessions || 0} active)`;
                    document.getElementById('btrcServiceCards').innerHTML = (s.byService || []).map(row => `<div class="col-md-6"><div class="card border-0 shadow-sm"><div class="card-body d-flex justify-content-between align-items-center"><div><div class="small text-muted fw-semibold">${esc(row.service_type)} SUBSCRIBERS</div><div class="fs-3 fw-bold">${esc(row.total)}</div><div class="small"><span class="text-success fw-semibold">${esc(row.active)} Active</span> · <span class="text-danger">${esc(row.expired)} Expired</span></div></div><i class="bi ${row.service_type === 'PPPoE' ? 'bi-ethernet' : 'bi-wifi'} fs-1 text-success opacity-50"></i></div></div></div>`).join('');
                    pkgBody.innerHTML = (s.byPackage || []).length
                        ? s.byPackage.map(p => `<tr><td class="fw-semibold">${esc(p.package_name)}</td><td class="small text-muted">${esc(p.rate_limit || '—')}</td><td class="small">${p.price != null ? '৳' + esc(p.price) : '—'}</td><td class="text-end fw-semibold">${esc(p.total)}</td><td class="text-end text-success">${esc(p.active)}</td><td class="text-end text-danger">${esc(p.expired)}</td></tr>`).join('')
                        : '<tr><td colspan="6" class="text-center text-muted py-3">No subscriber package data.</td></tr>';
                    areaBody.innerHTML = (s.byArea || []).length
                        ? s.byArea.map(a => `<tr><td class="fw-semibold">${esc(a.area_zone)}</td><td class="text-end fw-semibold">${esc(a.total)}</td><td class="text-end text-success">${esc(a.active)}</td><td class="text-end text-danger">${esc(a.expired)}</td></tr>`).join('')
                        : '<tr><td colspan="4" class="text-center text-muted py-3">No area data.</td></tr>';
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
            const state = {
                type: initialType === 'hotspot' ? 'hotspot' : 'pppoe',
                period: 'today', startDate: '', endDate: '',
                popId: '', search: '', sort: 'desc', page: 1, limit: 50,
                pops: [], maxTotal: 0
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
            const periodPills = [
                ['today', tr('usage_today', 'Today')],
                ['yesterday', tr('usage_yesterday', 'Yesterday')],
                ['month', tr('usage_this_month', 'This Month')],
                ['30d', tr('usage_last_30_days', 'Last 30 Days')],
                ['custom', tr('usage_custom', 'Custom')]
            ];
            dynamic.innerHTML = `<section class="admin-view p-3" id="usageAnalyticsView">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div class="small text-success fw-bold text-uppercase">${esc(tr('report', 'Report'))}</div>
                  <h3 class="mb-1">${esc(tr('usage_analytics', 'Data Usage Report'))}</h3>
                  <div class="text-muted small" id="uaRangeLabel"></div>
                </div>
                <button type="button" class="btn btn-success btn-sm" id="uaExportBtn"><i class="bi bi-download me-1"></i>${esc(tr('usage_export_csv', 'Export CSV'))}</button>
              </div>
              <div class="d-flex flex-wrap gap-2 mb-3" role="tablist" aria-label="Usage type">
                <button type="button" class="btn btn-sm" id="uaTabPppoe" role="tab"><i class="bi bi-router me-1"></i>${esc(tr('usage_pppoe', 'PPPoE Usage'))}</button>
                <button type="button" class="btn btn-sm" id="uaTabHotspot" role="tab"><i class="bi bi-wifi me-1"></i>${esc(tr('usage_hotspot', 'Hotspot Usage'))}</button>
              </div>
              <div class="card border-0 shadow-sm mb-3"><div class="card-body py-3">
                <div class="d-flex flex-wrap align-items-end gap-2">
                  <div class="d-flex flex-wrap gap-1" id="uaPeriodPills">
                    ${periodPills.map(([value, label]) => `<button type="button" class="btn btn-sm btn-outline-success" data-ua-period="${value}">${esc(label)}</button>`).join('')}
                  </div>
                  <div id="uaCustomWrap" class="d-none flex-wrap align-items-end gap-2">
                    <div><label class="form-label small fw-semibold mb-1" for="uaStartDate">${esc(tr('start_date', 'Start Date'))}</label><input type="date" class="form-control form-control-sm" id="uaStartDate"></div>
                    <div><label class="form-label small fw-semibold mb-1" for="uaEndDate">${esc(tr('end_date', 'End Date'))}</label><input type="date" class="form-control form-control-sm" id="uaEndDate"></div>
                    <button type="button" class="btn btn-sm btn-success" id="uaCustomApply">${esc(tr('apply', 'Apply'))}</button>
                  </div>
                  <div class="ms-md-auto d-flex flex-wrap gap-2">
                    <input type="search" class="form-control form-control-sm" id="uaSearch" style="min-width:210px" placeholder="${esc(tr('usage_search_placeholder', 'Search name, username or phone'))}" aria-label="${esc(tr('search', 'Search'))}">
                    <select class="form-select form-select-sm" id="uaPopFilter" style="min-width:150px" aria-label="POP"><option value="">${esc(tr('usage_all_pops', 'All POPs'))}</option></select>
                    <select class="form-select form-select-sm" id="uaSort" style="min-width:140px" aria-label="Sort">
                      <option value="desc">${esc(tr('usage_sort_highest', 'Highest first'))}</option>
                      <option value="asc">${esc(tr('usage_sort_lowest', 'Lowest first'))}</option>
                    </select>
                  </div>
                </div>
              </div></div>
              <div id="uaFeedback" class="small mb-2" role="status" aria-live="polite"></div>
              <div class="row g-3 mb-3" id="uaKpiRow"></div>
              <div class="card border-0 shadow-sm">
                <div class="table-responsive"><table class="table table-hover align-middle mb-0">
                  <thead class="table-light" id="uaTableHead"></thead>
                  <tbody id="uaTableBody"><tr><td class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</td></tr></tbody>
                </table></div>
                <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 p-3">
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
                if (state.search) p.set('search', state.search);
                Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v));
                return p;
            };
            const syncControls = () => {
                const pppoeTab = document.getElementById('uaTabPppoe');
                const hotspotTab = document.getElementById('uaTabHotspot');
                if (pppoeTab) { pppoeTab.className = 'btn btn-sm ' + (state.type === 'pppoe' ? 'btn-success' : 'btn-outline-success'); pppoeTab.setAttribute('aria-selected', state.type === 'pppoe' ? 'true' : 'false'); }
                if (hotspotTab) { hotspotTab.className = 'btn btn-sm ' + (state.type === 'hotspot' ? 'btn-success' : 'btn-outline-success'); hotspotTab.setAttribute('aria-selected', state.type === 'hotspot' ? 'true' : 'false'); }
                document.querySelectorAll('[data-ua-period]').forEach(btn => {
                    const active = btn.dataset.uaPeriod === state.period;
                    btn.classList.toggle('btn-success', active);
                    btn.classList.toggle('btn-outline-success', !active);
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
                const quotaHead = state.type === 'hotspot' ? `<th class="text-end">${esc(tr('usage_quota', 'Quota / Limit'))}</th>` : '';
                const fupHead = state.type === 'pppoe' ? `<th>${esc(tr('fup_status', 'FUP Status'))}</th>` : '';
                const cycleHead = state.type === 'pppoe' ? `<th class="text-end" style="min-width:150px">${esc(tr('usage_billing_cycle', 'Billing Cycle Usage'))}</th>` : '';
                if (head) head.innerHTML = `<tr><th>#</th><th>${esc(tr('customer', 'Customer'))}</th><th>POP / ${esc(tr('package', 'Package'))}</th><th class="text-end">${esc(tr('usage_download', 'Download'))}</th><th class="text-end">${esc(tr('usage_upload', 'Upload'))}</th><th style="min-width:170px">${esc(tr('usage_total_used', 'Total Used'))}</th>${quotaHead}${cycleHead}${fupHead}<th>${esc(tr('status', 'Status'))}</th></tr>`;
                if (body) {
                    if (!rows.length) {
                        body.innerHTML = `<tr><td colspan="${state.type === 'pppoe' ? 9 : 8}" class="text-center text-muted py-4">${esc(tr('usage_no_data', 'No usage recorded for this period.'))}</td></tr>`;
                    } else {
                        body.innerHTML = rows.map((row, index) => {
                            const name = row.full_name || row.customer_name || row.username || '—';
                            const nameCell = state.type === 'pppoe' && row.customer_id
                                ? `<a href="/admin/customers/${encodeURIComponent(row.customer_id)}" class="fw-semibold text-decoration-none">${esc(name)}</a>`
                                : `<span class="fw-semibold">${esc(name)}</span>`;
                            const pct = state.maxTotal > 0 ? Math.max(2, Math.round(Number(row.total_bytes || 0) / state.maxTotal * 100)) : 0;
                            const quotaCell = state.type === 'hotspot'
                                ? `<td class="text-end">${Number(row.quota_bytes || 0) > 0 ? esc(fmtBytes(row.quota_bytes)) : esc(tr('usage_unlimited', 'Unlimited'))}</td>` : '';
                            const fupCell = state.type === 'pppoe'
                                ? (row.fup_throttled
                                    ? `<td><span class="badge text-bg-danger">${esc(tr('fup_throttled_badge', 'Throttled (FUP)'))}</span><div class="small text-muted mt-1">${esc(fmtBytes(row.fup_cycle_bytes))} / ${esc(fmtBytes(row.fup_cap_bytes))}</div></td>`
                                    : (row.fup_enabled
                                        ? `<td><span class="badge text-bg-light border">${esc(tr('fup_on', 'FUP on'))} ${esc(String(row.fup_percent ?? 0))}%</span><div class="progress mt-1" style="height:5px"><div class="progress-bar ${Number(row.fup_percent||0)>=Number(row.fup_warn_percent||80)?'bg-warning':'bg-success'}" style="width:${Math.min(100,Number(row.fup_percent||0))}%"></div></div></td>`
                                        : `<td class="text-muted">—</td>`))
                                : '';
                            const cycleCell = state.type === 'pppoe'
                                ? `<td class="text-end"><div class="fw-semibold">${esc(fmtBytes(row.cycle_total_bytes))}</div><div class="small text-muted mt-1">${esc(row.cycle_start_date || '—')} → ${esc(row.cycle_end_date || '—')}</div></td>` : '';
                            const onlineBadge = row.is_online
                                ? `<span class="badge text-bg-success">${esc(tr('online', 'Online'))}</span>`
                                : `<span class="badge text-bg-secondary">${esc(tr('offline', 'Offline'))}</span>`;
                            return `<tr>
                              <td class="text-muted">${(state.page - 1) * state.limit + index + 1}</td>
                              <td>${nameCell}<div class="small text-muted">${esc(row.username || '')}${row.phone ? ' · ' + esc(row.phone) : ''}</div></td>
                              <td><span class="badge text-bg-light border">${esc(row.pop_name || '—')}</span><div class="small text-muted mt-1">${esc(row.package_name || row.profile || '')}</div></td>
                              <td class="text-end">${esc(fmtBytes(row.download_bytes))}</td>
                              <td class="text-end">${esc(fmtBytes(row.upload_bytes))}</td>
                              <td><div class="fw-semibold">${esc(fmtBytes(row.total_bytes))}</div><div class="progress" style="height:6px"><div class="progress-bar bg-success" style="width:${pct}%"></div></div></td>
                              ${quotaCell}${cycleCell}${fupCell}
                              <td>${onlineBadge}</td>
                            </tr>`;
                        }).join('');
                    }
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
                    if (body) body.innerHTML = '<tr><td colspan="' + (state.type === 'pppoe' ? 9 : 8) + '" class="text-center text-danger py-4">' + esc(error.message || 'Unable to load usage analytics.') + '</td></tr>';
                }
            };
            document.getElementById('uaTabPppoe')?.addEventListener('click', () => { state.type = 'pppoe'; state.page = 1; void loadData(); });
            document.getElementById('uaTabHotspot')?.addEventListener('click', () => { state.type = 'hotspot'; state.page = 1; void loadData(); });
            document.querySelectorAll('[data-ua-period]').forEach(btn => btn.addEventListener('click', () => {
                state.period = btn.dataset.uaPeriod;
                state.page = 1;
                if (state.period === 'custom') { syncControls(); return; }
                void loadData();
            }));
            document.getElementById('uaCustomApply')?.addEventListener('click', () => {
                state.startDate = document.getElementById('uaStartDate')?.value || '';
                state.endDate = document.getElementById('uaEndDate')?.value || '';
                state.page = 1;
                void loadData();
            });
            let searchTimer = null;
            document.getElementById('uaSearch')?.addEventListener('input', (event) => {
                window.clearTimeout(searchTimer);
                searchTimer = window.setTimeout(() => { state.search = event.target.value.trim(); state.page = 1; void loadData(); }, 350);
            });
            document.getElementById('uaPopFilter')?.addEventListener('change', (event) => { state.popId = event.target.value; state.page = 1; void loadData(); });
            document.getElementById('uaSort')?.addEventListener('change', (event) => { state.sort = event.target.value; state.page = 1; void loadData(); });
            document.getElementById('uaPrevPage')?.addEventListener('click', () => { if (state.page > 1) { state.page--; void loadData(); } });
            document.getElementById('uaNextPage')?.addEventListener('click', () => { state.page++; void loadData(); });
            document.getElementById('uaExportBtn')?.addEventListener('click', () => {
                window.location.assign('/api/reports/usage-analytics?' + params({ format: 'csv' }).toString());
            });
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
            await loadData();
        };
        window.loadTenantWorkspaceWidget = async function loadTenantWorkspaceWidget() {
            const host = document.getElementById('tenantWorkspaceWidgetHost');
            if (!host) return;
            try {
                const res = await fetch('/api/saas/workspace-status', { credentials: 'same-origin', headers: { Accept: 'application/json' }, cache: 'no-store' });
                const data = await res.json().catch(() => ({}));
                const ws = data?.workspace;
                if (!res.ok || !data.success || !ws || ws.isRoot) {
                    host.style.display = 'none';
                    return;
                }
                const esc = escapeHtml;
                const custUsed = Number(ws.quotas?.customers?.used || 0);
                const custMax = Math.max(1, Number(ws.quotas?.customers?.max || 500));
                const custPct = Math.min(100, Math.round((custUsed / custMax) * 100));
                const rtrUsed = Number(ws.quotas?.routers?.used || 0);
                const rtrMax = Math.max(1, Number(ws.quotas?.routers?.max || 5));
                const rtrPct = Math.min(100, Math.round((rtrUsed / rtrMax) * 100));
                const days = ws.daysRemaining == null ? '—' : ws.daysRemaining;
                const c = ws.checklist || {};
                const steps = [
                    { ok: Boolean(c.brandConfigured), label: 'Brand Identity', href: '/admin/settings/brand-identity' },
                    { ok: Boolean(c.routerConfigured), label: 'MikroTik Router', href: '/admin/network/mikrotik-devices' },
                    { ok: Boolean(c.packagesConfigured), label: 'Plans & Packages', href: '/admin/network/packages' },
                    { ok: Boolean(c.pgwConfigured), label: 'Payment Gateway', href: '/admin/api-webhooks/payment-webhooks' }
                ];
                const doneCount = steps.filter(s => s.ok).length;
                host.style.display = 'block';
                host.innerHTML =
                    '<div class="card border-0 shadow-sm"><div class="card-body p-3">' +
                    '<div class="row g-3 align-items-center">' +
                    '<div class="col-12 col-lg-5">' +
                    '<div class="d-flex align-items-center justify-content-between mb-2"><span class="fw-bold small text-dark"><i class="bi bi-building-check text-primary me-1"></i>' + esc(ws.name) + ' · ' + esc(ws.planName || 'Standard') + '</span><span class="badge ' + (Number(days) <= 5 ? 'text-bg-warning' : 'text-bg-primary') + '">Expires in ' + esc(days) + ' day(s)</span></div>' +
                    '<div class="small text-muted d-flex justify-content-between"><span>Customers</span><strong>' + custUsed + ' / ' + custMax + '</strong></div>' +
                    '<div class="progress mb-2" style="height:6px"><div class="progress-bar ' + (custPct >= 90 ? 'bg-danger' : 'bg-primary') + '" style="width:' + custPct + '%"></div></div>' +
                    '<div class="small text-muted d-flex justify-content-between"><span>MikroTik Routers</span><strong>' + rtrUsed + ' / ' + rtrMax + '</strong></div>' +
                    '<div class="progress" style="height:6px"><div class="progress-bar ' + (rtrPct >= 90 ? 'bg-danger' : 'bg-success') + '" style="width:' + rtrPct + '%"></div></div>' +
                    '</div>' +
                    '<div class="col-12 col-lg-7">' +
                    '<div class="d-flex align-items-center justify-content-between mb-2"><span class="fw-bold small text-dark"><i class="bi bi-list-check text-success me-1"></i>Setup Checklist (' + doneCount + '/4)</span><span class="small text-muted">Complete to launch your ISP</span></div>' +
                    '<div class="d-flex flex-wrap gap-2">' +
                    steps.map(s => '<a href="' + s.href + '" class="btn btn-sm ' + (s.ok ? 'btn-outline-success' : 'btn-outline-primary') + '"><i class="bi ' + (s.ok ? 'bi-check-circle-fill' : 'bi-circle') + ' me-1"></i>' + esc(s.label) + '</a>').join('') +
                    '</div></div></div></div></div>';
            } catch (_) {}
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => { window.loadTenantWorkspaceWidget(); }, { once: true });
        } else {
            window.loadTenantWorkspaceWidget();
        }

        window.loadSaasTenantsModule = async function loadSaasTenantsModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('SaaS Tenants & Plans');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            let baseDomain = '';
            let cachedPlans = [];
            let cachedTenants = [];
            let cachedRequests = [];
            let editingTenantId = null;
            let editingPlanId = null;
            let activeTab = 'tenants';

            dynamic.innerHTML =
                '<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">' +
                '<div><h2 class="h4 fw-bold mb-1"><i class="bi bi-buildings text-primary me-2"></i>Commercial White-Label SaaS Platform</h2><p class="text-muted small mb-0">Manage ISP tenants, customer-based pricing tiers, and incoming 14-day trial / workspace signup requests.</p></div>' +
                '<div class="d-flex flex-wrap gap-2">' +
                '<a href="/saas-pricing" target="_blank" rel="noopener" class="btn btn-outline-primary btn-sm"><i class="bi bi-box-arrow-up-right me-1"></i>Public Pricing Page</a>' +
                '<button id="saasRefreshBtn" type="button" class="btn btn-outline-secondary btn-sm"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
                '<button id="saasToggleCreateBtn" type="button" class="btn btn-primary btn-sm"><i class="bi bi-plus-circle me-1"></i>Create &amp; Invite Tenant</button>' +
                '</div></div>' +
                '<div id="saasFeedback" class="small mb-3"></div>' +
                '<ul class="nav nav-tabs mb-3" id="saasTabs">' +
                '<li class="nav-item"><button type="button" class="nav-link active fw-semibold" data-saas-tab="tenants"><i class="bi bi-buildings me-1"></i>Tenants</button></li>' +
                '<li class="nav-item"><button type="button" class="nav-link fw-semibold" data-saas-tab="plans"><i class="bi bi-tags me-1"></i>SaaS Plans</button></li>' +
                '<li class="nav-item"><button type="button" class="nav-link fw-semibold" data-saas-tab="requests"><i class="bi bi-inbox me-1"></i>Signup Requests <span id="saasPendingReqBadge" class="badge text-bg-warning ms-1 d-none">0</span></button></li>' +
                '</ul>' +

                /* TAB 1: TENANTS */
                '<div id="saasTabTenants">' +
                '<div id="saasCreateCard" class="card border-0 shadow-sm mb-3 d-none"><div class="card-body">' +
                '<h6 class="fw-bold mb-3" id="saasTenantFormTitle">Create &amp; Invite New ISP Tenant</h6>' +
                '<form id="saasCreateForm" class="row g-3" novalidate autocomplete="off">' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasPlanSelect">Select SaaS Plan (Auto-fills Quotas)</label><select id="saasPlanSelect" class="form-select form-select-sm"><option value="">— Custom / Manual —</option></select></div>' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasName">ISP / Company Name *</label><input id="saasName" class="form-control form-control-sm" maxlength="160" placeholder="SpeedNet ISP" required></div>' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasSlug">Subdomain Slug *</label><div class="input-group input-group-sm"><input id="saasSlug" class="form-control" maxlength="50" placeholder="speednet" required><span id="saasBaseDomainSuffix" class="input-group-text">.domain</span></div></div>' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasEmail">Owner Email *</label><input id="saasEmail" type="email" class="form-control form-control-sm" maxlength="254" placeholder="owner@speednet.com" required></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasPlan">Plan Name</label><input id="saasPlan" class="form-control form-control-sm" maxlength="80" value="Standard"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasFee">Monthly Fee (৳)</label><input id="saasFee" type="number" min="0" step="1" class="form-control form-control-sm" value="500"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasMaxCustomers">Max Customers</label><input id="saasMaxCustomers" type="number" min="1" max="1000000" class="form-control form-control-sm" value="120"></div>' +
                '<div class="col-md-1"><label class="form-label small fw-semibold" for="saasMaxRouters">Routers</label><input id="saasMaxRouters" type="number" min="1" max="500" class="form-control form-control-sm" value="5"></div>' +
                '<div class="col-md-1"><label class="form-label small fw-semibold" for="saasValidityDays">Days</label><input id="saasValidityDays" type="number" min="1" max="3650" class="form-control form-control-sm" value="30"></div>' +
                '<div class="col-md-6"><label class="form-label small fw-semibold" for="saasCustomDomain">Custom Domain (Optional)</label><input id="saasCustomDomain" class="form-control form-control-sm" maxlength="253" placeholder="billing.speednet.com"></div>' +
                '<div class="col-md-6 d-flex align-items-end justify-content-end gap-2"><button type="button" id="saasCancelCreateBtn" class="btn btn-sm btn-outline-secondary">Cancel</button><button type="submit" id="saasSubmitCreateBtn" class="btn btn-sm btn-primary"><i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite</button></div>' +
                '</form></div></div>' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>ISP / Workspace</th><th>Domain</th><th>Owner</th><th>Plan &amp; Fee</th><th>Quotas</th><th>Validity</th><th>Status</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasTenantsBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading SaaS tenants…</td></tr></tbody></table></div></div></div>' +

                /* TAB 2: SAAS PLANS */
                '<div id="saasTabPlans" class="d-none">' +
                '<div class="d-flex justify-content-between align-items-center mb-2">' +
                '<div class="small text-muted">Configure customer-based SaaS pricing tiers shown on <code>/saas-pricing</code> and available when creating or upgrading tenants.</div>' +
                '<button id="saasNewPlanBtn" type="button" class="btn btn-success btn-sm"><i class="bi bi-plus-lg me-1"></i>Add SaaS Plan</button>' +
                '</div>' +
                '<div id="saasPlanFormCard" class="card border-0 shadow-sm mb-3 d-none"><div class="card-body">' +
                '<h6 class="fw-bold mb-3" id="saasPlanFormTitle">Create SaaS Plan</h6>' +
                '<form id="saasPlanForm" class="row g-2" novalidate>' +
                '<div class="col-md-3"><label class="form-label small fw-semibold" for="spName">Plan Name (EN) *</label><input id="spName" class="form-control form-control-sm" required placeholder="20–120 Customers"></div>' +
                '<div class="col-md-3"><label class="form-label small fw-semibold" for="spNameBn">Plan Name (বাংলা)</label><input id="spNameBn" class="form-control form-control-sm" placeholder="২০–১২০ গ্রাহক"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spSlug">Slug *</label><input id="spSlug" class="form-control form-control-sm font-monospace" required placeholder="tier-20-120"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spPrice">Monthly Price (৳)</label><input id="spPrice" type="number" min="0" step="1" class="form-control form-control-sm" value="500"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spValidity">Validity (Days)</label><input id="spValidity" type="number" min="1" max="3650" class="form-control form-control-sm" value="30"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMinCust">Min Customers</label><input id="spMinCust" type="number" min="0" class="form-control form-control-sm" value="20"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMaxCust">Max Customers</label><input id="spMaxCust" type="number" min="1" class="form-control form-control-sm" placeholder="Blank = Custom"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMaxRouters">Max Routers</label><input id="spMaxRouters" type="number" min="1" class="form-control form-control-sm" value="5"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spSort">Sort Order</label><input id="spSort" type="number" class="form-control form-control-sm" value="10"></div>' +
                '<div class="col-md-4 d-flex align-items-end gap-3 pb-1">' +
                '<div class="form-check"><input class="form-check-input" type="checkbox" id="spIsTrial"><label class="form-check-label small" for="spIsTrial">Trial</label></div>' +
                '<div class="form-check"><input class="form-check-input" type="checkbox" id="spIsCustom"><label class="form-check-label small" for="spIsCustom">Custom</label></div>' +
                '<div class="form-check"><input class="form-check-input" type="checkbox" id="spIsActive" checked><label class="form-check-label small" for="spIsActive">Active</label></div>' +
                '</div>' +
                '<div class="col-12"><label class="form-label small fw-semibold" for="spFeatures">Features (comma or newline separated)</label><textarea id="spFeatures" rows="2" class="form-control form-control-sm" placeholder="PPPoE & Hotspot Billing, OLT Management, Reseller Portal"></textarea></div>' +
                '<div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" id="spCancelBtn" class="btn btn-sm btn-outline-secondary">Cancel</button><button type="submit" id="spSubmitBtn" class="btn btn-sm btn-success">Save Plan</button></div>' +
                '</form></div></div>' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>Order</th><th>Plan Name</th><th>Customer Range</th><th>Routers</th><th>Price / Validity</th><th>Flags</th><th>Status</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasPlansBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading SaaS plans…</td></tr></tbody></table></div></div></div>' +

                /* TAB 3: PENDING SIGNUP REQUESTS */
                '<div id="saasTabRequests" class="d-none">' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>ISP / Desired Subdomain</th><th>Owner &amp; Contact</th><th>Requested Plan</th><th>Notes</th><th>Status</th><th>Submitted</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasRequestsBody"><tr><td colspan="7" class="text-center text-muted py-4">Loading signup requests…</td></tr></tbody></table></div></div></div>';

            const fb = document.getElementById('saasFeedback');
            const setFb = (msg, ok = true) => {
                if (!fb) return;
                fb.className = 'alert py-2 px-3 small mb-3 ' + (ok ? 'alert-success' : 'alert-danger');
                fb.textContent = msg;
            };

            function switchTab(tab) {
                activeTab = tab;
                document.querySelectorAll('#saasTabs [data-saas-tab]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.saasTab === tab);
                });
                document.getElementById('saasTabTenants')?.classList.toggle('d-none', tab !== 'tenants');
                document.getElementById('saasTabPlans')?.classList.toggle('d-none', tab !== 'plans');
                document.getElementById('saasTabRequests')?.classList.toggle('d-none', tab !== 'requests');
            }
            document.querySelectorAll('#saasTabs [data-saas-tab]').forEach((b) => {
                b.addEventListener('click', () => switchTab(b.dataset.saasTab));
            });

            function populatePlanDropdown(selectedId = '') {
                const sel = document.getElementById('saasPlanSelect');
                if (!sel) return;
                sel.innerHTML = '<option value="">— Custom / Manual —</option>' + cachedPlans.map((p) => {
                    const range = p.max_customers ? (p.min_customers + '–' + p.max_customers + ' cust') : 'Custom/Unlimited';
                    return '<option value="' + p.id + '"' + (String(selectedId) === String(p.id) ? ' selected' : '') + '>' +
                        esc(p.name) + ' (' + esc(range) + ' · ৳' + Number(p.monthly_price || 0) + ' / ' + Number(p.validity_days || 30) + 'd)</option>';
                }).join('');
            }

            let saasTenantDirtyApi = null;
            let saasPlanDirtyApi = null;

            function resetTenantForm() {
                editingTenantId = null;
                document.getElementById('saasCreateForm')?.reset();
                document.getElementById('saasTenantFormTitle').textContent = 'Create & Invite New ISP Tenant';
                document.getElementById('saasSubmitCreateBtn').innerHTML = '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite';
                document.getElementById('saasSlug').disabled = false;
                document.getElementById('saasEmail').disabled = false;
                document.getElementById('saasValidityDays').disabled = false;
                populatePlanDropdown('');
                if (saasTenantDirtyApi) saasTenantDirtyApi.setMode('create', '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite');
            }

            async function loadPlans() {
                const body = document.getElementById('saasPlansBody');
                try {
                    const r = await jsonFetch('/api/saas/plans');
                    cachedPlans = Array.isArray(r.plans) ? r.plans : [];
                    populatePlanDropdown(document.getElementById('saasPlanSelect')?.value || '');
                    if (!cachedPlans.length) {
                        body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No SaaS plans configured yet.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedPlans.map((p) => {
                        const range = p.max_customers ? (p.min_customers + ' – ' + p.max_customers) : (p.min_customers + '+ (Custom)');
                        const flags = [
                            p.is_trial ? '<span class="badge text-bg-info">Trial</span>' : '',
                            p.is_custom ? '<span class="badge text-bg-secondary">Custom</span>' : ''
                        ].filter(Boolean).join(' ') || '<span class="text-muted">Standard</span>';
                        return '<tr>' +
                            '<td class="font-monospace">' + Number(p.sort_order || 0) + '</td>' +
                            '<td><div class="fw-semibold">' + esc(p.name) + '</div><div class="text-muted">' + esc(p.name_bn || '') + ' <span class="font-monospace">(' + esc(p.slug) + ')</span></div></td>' +
                            '<td>' + esc(range) + '</td>' +
                            '<td>' + Number(p.max_routers || 5) + '</td>' +
                            '<td><strong>৳' + Number(p.monthly_price || 0).toLocaleString('en-BD') + '</strong> / ' + Number(p.validity_days || 30) + 'd</td>' +
                            '<td>' + flags + '</td>' +
                            '<td><span class="badge ' + (p.is_active ? 'text-bg-success' : 'text-bg-secondary') + '">' + (p.is_active ? 'Active' : 'Disabled') + '</span></td>' +
                            '<td class="text-end"><div class="btn-group btn-group-sm">' +
                            '<button type="button" class="btn btn-outline-primary sp-edit-btn" data-id="' + p.id + '">Edit</button>' +
                            '<button type="button" class="btn btn-outline-danger sp-del-btn" data-id="' + p.id + '">Delete</button>' +
                            '</div></td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load plans.') + '</td></tr>';
                }
            }

            async function loadSignupRequests() {
                const body = document.getElementById('saasRequestsBody');
                const badge = document.getElementById('saasPendingReqBadge');
                try {
                    const r = await jsonFetch('/api/saas/signup-requests');
                    cachedRequests = Array.isArray(r.requests) ? r.requests : [];
                    const pendingCount = cachedRequests.filter((x) => x.status === 'pending').length;
                    if (badge) {
                        badge.textContent = String(pendingCount);
                        badge.classList.toggle('d-none', pendingCount === 0);
                    }
                    if (!cachedRequests.length) {
                        body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4">No ISP signup requests yet.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedRequests.map((rq) => {
                        const badgeCls = rq.status === 'approved' ? 'text-bg-success' : rq.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning';
                        const actions = rq.status === 'pending'
                            ? '<div class="btn-group btn-group-sm"><button type="button" class="btn btn-success sr-approve-btn" data-id="' + rq.id + '"><i class="bi bi-check2-circle me-1"></i>Approve &amp; Send Invite</button><button type="button" class="btn btn-outline-danger sr-reject-btn" data-id="' + rq.id + '">Reject</button></div>'
                            : '<span class="text-muted small">' + esc(rq.status) + '</span>';
                        return '<tr>' +
                            '<td><div class="fw-semibold">' + esc(rq.isp_name) + '</div><div class="font-monospace text-primary">' + esc(rq.desired_slug) + (baseDomain ? ('.' + esc(baseDomain)) : '') + '</div></td>' +
                            '<td><div>' + esc(rq.owner_name) + '</div><div class="text-muted">' + esc(rq.owner_email) + (rq.owner_phone ? (' · ' + esc(rq.owner_phone)) : '') + '</div></td>' +
                            '<td><div>' + esc(rq.plan_name || 'Standard') + '</div><div class="text-muted">৳' + Number(rq.plan_monthly_price || 0).toLocaleString('en-BD') + ' · ' + Number(rq.plan_validity_days || 30) + 'd</div></td>' +
                            '<td class="text-muted">' + esc(rq.notes || '—') + '</td>' +
                            '<td><span class="badge ' + badgeCls + '">' + esc(rq.status) + '</span></td>' +
                            '<td class="text-muted">' + esc(String(rq.created_at || '').slice(0, 10)) + '</td>' +
                            '<td class="text-end">' + actions + '</td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load signup requests.') + '</td></tr>';
                }
            }

            async function loadTenants() {
                const body = document.getElementById('saasTenantsBody');
                try {
                    const r = await jsonFetch('/api/saas/tenants');
                    baseDomain = r.baseDomain || '';
                    const suffixEl = document.getElementById('saasBaseDomainSuffix');
                    if (suffixEl) suffixEl.textContent = baseDomain ? ('.' + baseDomain) : '.subdomain';
                    cachedTenants = Array.isArray(r.tenants) ? r.tenants : [];
                    if (!cachedTenants.length) {
                        body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No tenants found.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedTenants.map(t => {
                        const isRoot = Boolean(t.is_root);
                        const domainText = isRoot ? (baseDomain || 'Root Domain') : (t.custom_domain || (baseDomain ? (t.slug + '.' + baseDomain) : t.slug));
                        const badgeCls = t.status === 'active' ? 'text-bg-success' : t.status === 'pending_invite' ? 'text-bg-info' : t.status === 'trial' ? 'text-bg-primary' : 'text-bg-danger';
                        const expLabel = isRoot ? '<span class="text-muted">Never (Root)</span>' : ('<div>' + esc(String(t.expires_at || '').slice(0, 10)) + '</div><div class="text-muted">' + Number(t.days_remaining || 0) + ' day(s) left</div>');
                        const actions = isRoot
                            ? '<span class="badge text-bg-light border text-muted">Root Platform</span>'
                            : '<div class="btn-group btn-group-sm">' +
                              '<button type="button" class="btn btn-outline-secondary saas-edit-btn" data-id="' + t.id + '">Edit Plan</button>' +
                              (t.status === 'pending_invite' ? '<button type="button" class="btn btn-outline-primary saas-resend-btn" data-id="' + t.id + '">Resend Invite</button>' : '') +
                              '<button type="button" class="btn btn-outline-success saas-renew-btn" data-id="' + t.id + '" data-fee="' + Number(t.monthly_fee || 0) + '">+30d Renew</button>' +
                              '<button type="button" class="btn ' + (t.status === 'suspended' ? 'btn-outline-primary' : 'btn-outline-danger') + ' saas-status-btn" data-id="' + t.id + '" data-next="' + (t.status === 'suspended' ? 'active' : 'suspended') + '">' + (t.status === 'suspended' ? 'Activate' : 'Suspend') + '</button>' +
                              '<button type="button" class="btn btn-danger saas-delete-btn" data-id="' + t.id + '" data-slug="' + esc(t.slug) + '" data-name="' + esc(t.name) + '">Delete</button>' +
                              '</div>';
                        return '<tr>' +
                            '<td><div class="fw-semibold">' + esc(t.name) + '</div><div class="text-muted font-monospace">' + esc(t.slug) + '</div></td>' +
                            '<td class="font-monospace">' + esc(domainText) + '</td>' +
                            '<td>' + esc(t.owner_email) + '</td>' +
                            '<td><div>' + esc(t.plan_name || 'Standard') + '</div><div class="text-muted">৳' + Number(t.monthly_fee || 0).toLocaleString('en-BD') + '/mo</div></td>' +
                            '<td><div>Cust: <strong>' + Number(t.customer_count || 0) + '</strong>/' + Number(t.max_customers || 0) + '</div><div>Routers: <strong>' + Number(t.router_count || 0) + '</strong>/' + Number(t.max_routers || 0) + '</div></td>' +
                            '<td>' + expLabel + '</td>' +
                            '<td><span class="badge ' + badgeCls + '">' + esc(t.status) + '</span></td>' +
                            '<td class="text-end">' + actions + '</td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load tenants.') + '</td></tr>';
                }
            }

            async function refreshAll() {
                await Promise.all([loadPlans(), loadTenants()]);
                await loadSignupRequests();
            }

            document.getElementById('saasPlanSelect')?.addEventListener('change', (e) => {
                const pid = Number(e.target.value || 0);
                const plan = cachedPlans.find((p) => Number(p.id) === pid);
                if (!plan) return;
                document.getElementById('saasPlan').value = plan.name || 'Standard';
                document.getElementById('saasFee').value = Number(plan.monthly_price || 0);
                document.getElementById('saasMaxCustomers').value = Number(plan.max_customers || 1000);
                document.getElementById('saasMaxRouters').value = Number(plan.max_routers || 5);
                if (!editingTenantId) {
                    document.getElementById('saasValidityDays').value = Number(plan.validity_days || 30);
                }
            });

            document.getElementById('saasToggleCreateBtn')?.addEventListener('click', () => {
                switchTab('tenants');
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.toggle('d-none');
            });
            document.getElementById('saasCancelCreateBtn')?.addEventListener('click', () => {
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.add('d-none');
            });
            document.getElementById('saasRefreshBtn')?.addEventListener('click', refreshAll);

            const saveSaasTenant = async () => {
                const selectedPlanId = document.getElementById('saasPlanSelect').value;
                const payload = {
                    plan_id: selectedPlanId ? Number(selectedPlanId) : null,
                    name: document.getElementById('saasName').value.trim(),
                    slug: document.getElementById('saasSlug').value.trim(),
                    owner_email: document.getElementById('saasEmail').value.trim(),
                    plan_name: document.getElementById('saasPlan').value.trim(),
                    monthly_fee: Number(document.getElementById('saasFee').value || 0),
                    max_customers: Number(document.getElementById('saasMaxCustomers').value || 500),
                    max_routers: Number(document.getElementById('saasMaxRouters').value || 5),
                    validity_days: Number(document.getElementById('saasValidityDays').value || 30),
                    custom_domain: document.getElementById('saasCustomDomain').value.trim()
                };
                const isEdit = Boolean(editingTenantId);
                const url = isEdit ? ('/api/saas/tenants/' + encodeURIComponent(editingTenantId)) : '/api/saas/tenants';
                const resp = await fetch(url, {
                    method: isEdit ? 'PUT' : 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(payload)
                });
                const d = await resp.json().catch(() => ({}));
                if (!resp.ok || !d.success) throw new Error(d.message || 'Failed to save tenant.');
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.add('d-none');
                setFb((d.message || 'Tenant saved.') + (d.inviteUrl ? (' Activation link: ' + d.inviteUrl) : ''), true);
                await loadTenants();
            };

            if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('saasCreateForm') && document.getElementById('saasSubmitCreateBtn')) {
                saasTenantDirtyApi = window.FazDirtySave.attach({
                    container: '#saasCreateForm',
                    button: '#saasSubmitCreateBtn',
                    mode: 'create',
                    createLabel: '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite',
                    onSave: async () => {
                        try {
                            await saveSaasTenant();
                        } catch (err) {
                            setFb(err.message || 'Failed to save tenant.', false);
                            throw err;
                        }
                    }
                });
            } else {
                document.getElementById('saasCreateForm')?.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const btn = document.getElementById('saasSubmitCreateBtn');
                    if (btn) btn.disabled = true;
                    try {
                        await saveSaasTenant();
                    } catch (err) {
                        setFb(err.message || 'Failed to save tenant.', false);
                    } finally {
                        if (btn) btn.disabled = false;
                    }
                });
            }

            document.getElementById('saasTenantsBody')?.addEventListener('click', async (e) => {
                const editBtn = e.target.closest('.saas-edit-btn');
                if (editBtn) {
                    const t = cachedTenants.find((x) => String(x.id) === String(editBtn.dataset.id));
                    if (!t) return;
                    editingTenantId = t.id;
                    const matchedPlan = cachedPlans.find((p) => Number(p.id) === Number(t.plan_id));
                    const hydratedValidityDays = Number(t.validity_days ?? t.days_remaining ?? matchedPlan?.validity_days ?? 30);
                    document.getElementById('saasTenantFormTitle').textContent = 'Edit / Upgrade Tenant: ' + t.name;
                    document.getElementById('saasSubmitCreateBtn').innerHTML = '<i class="bi bi-check2 me-1"></i>Save Tenant Changes';
                    document.getElementById('saasName').value = t.name || '';
                    document.getElementById('saasSlug').value = t.slug || '';
                    document.getElementById('saasSlug').disabled = true;
                    document.getElementById('saasEmail').value = t.owner_email || '';
                    document.getElementById('saasEmail').disabled = true;
                    document.getElementById('saasPlan').value = t.plan_name || 'Standard';
                    document.getElementById('saasFee').value = Number(t.monthly_fee || 0);
                    document.getElementById('saasMaxCustomers').value = Number(t.max_customers || 500);
                    document.getElementById('saasMaxRouters').value = Number(t.max_routers || 5);
                    document.getElementById('saasValidityDays').value = Number.isFinite(hydratedValidityDays) && hydratedValidityDays > 0 ? hydratedValidityDays : 30;
                    document.getElementById('saasValidityDays').disabled = true;
                    document.getElementById('saasCustomDomain').value = t.custom_domain || '';
                    populatePlanDropdown(t.plan_id || '');
                    document.getElementById('saasCreateCard')?.classList.remove('d-none');
                    if (saasTenantDirtyApi) {
                        saasTenantDirtyApi.setMode('edit');
                        saasTenantDirtyApi.refreshBaseline();
                    }
                    return;
                }
                const resendBtn = e.target.closest('.saas-resend-btn');
                if (resendBtn) {
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(resendBtn.dataset.id) + '/resend-invite', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Resend failed.');
                            setFb((d.message || 'Invitation resent.') + (d.inviteUrl ? (' Link: ' + d.inviteUrl) : ''), true);
                        } catch (err) { setFb(err.message || 'Resend failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(resendBtn, run, { busyLabel: 'Sending…' });
                    else await run();
                    return;
                }
                const renewBtn = e.target.closest('.saas-renew-btn');
                if (renewBtn) {
                    if (!window.confirm('Extend this tenant subscription by +30 days?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(renewBtn.dataset.id) + '/renew', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ days: 30, amount: Number(renewBtn.dataset.fee || 0), note: '30-day renewal' })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Renewal failed.');
                            setFb(d.message || 'Tenant renewed by +30 days.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Renewal failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(renewBtn, run, { busyLabel: 'Renewing…' });
                    else await run();
                    return;
                }
                const statusBtn = e.target.closest('.saas-status-btn');
                if (statusBtn) {
                    const nextStatus = statusBtn.dataset.next;
                    if (!window.confirm('Set tenant status to "' + nextStatus + '"?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(statusBtn.dataset.id) + '/status', {
                                method: 'PATCH',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ status: nextStatus })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Status update failed.');
                            setFb(d.message || 'Status updated.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Status update failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(statusBtn, run, { busyLabel: 'Updating…' });
                    else await run();
                    return;
                }
                const deleteBtn = e.target.closest('.saas-delete-btn');
                if (deleteBtn) {
                    const slug = deleteBtn.dataset.slug || '';
                    const typed = window.prompt('PERMANENTLY delete tenant "' + (deleteBtn.dataset.name || slug) + '" (' + slug + ')?\n\nThis deletes the subdomain, all tenant users, customers and ALL tenant data. This cannot be undone.\n\nType the tenant slug "' + slug + '" to confirm:');
                    if (typed === null) return;
                    if (typed.trim().toLowerCase() !== slug.toLowerCase()) { setFb('Slug did not match. Tenant was not deleted.', false); return; }
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(deleteBtn.dataset.id), {
                                method: 'DELETE',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ confirmSlug: typed.trim() })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Tenant delete failed.');
                            setFb(d.message || 'Tenant deleted.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Tenant delete failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(deleteBtn, run, { busyLabel: 'Deleting…' });
                    else await run();
                }
            });

            /* SaaS Plans CRUD handlers */
            document.getElementById('saasNewPlanBtn')?.addEventListener('click', () => {
                editingPlanId = null;
                document.getElementById('saasPlanForm')?.reset();
                document.getElementById('spIsActive').checked = true;
                document.getElementById('saasPlanFormTitle').textContent = 'Create SaaS Plan';
                document.getElementById('saasPlanFormCard')?.classList.toggle('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
            });
            document.getElementById('spCancelBtn')?.addEventListener('click', () => {
                editingPlanId = null;
                document.getElementById('saasPlanFormCard')?.classList.add('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
            });
            const saveSaasPlan = async () => {
                const payload = {
                    name: document.getElementById('spName').value.trim(),
                    name_bn: document.getElementById('spNameBn').value.trim(),
                    slug: document.getElementById('spSlug').value.trim(),
                    monthly_price: Number(document.getElementById('spPrice').value || 0),
                    validity_days: Number(document.getElementById('spValidity').value || 30),
                    min_customers: Number(document.getElementById('spMinCust').value || 0),
                    max_customers: document.getElementById('spMaxCust').value === '' ? null : Number(document.getElementById('spMaxCust').value),
                    max_routers: Number(document.getElementById('spMaxRouters').value || 5),
                    sort_order: Number(document.getElementById('spSort').value || 0),
                    is_trial: document.getElementById('spIsTrial').checked,
                    is_custom: document.getElementById('spIsCustom').checked,
                    is_active: document.getElementById('spIsActive').checked,
                    features_json: document.getElementById('spFeatures').value
                };
                const isEdit = Boolean(editingPlanId);
                const resp = await fetch(isEdit ? ('/api/saas/plans/' + encodeURIComponent(editingPlanId)) : '/api/saas/plans', {
                    method: isEdit ? 'PUT' : 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(payload)
                });
                const d = await resp.json().catch(() => ({}));
                if (!resp.ok || !d.success) throw new Error(d.message || 'Could not save SaaS plan.');
                editingPlanId = null;
                document.getElementById('saasPlanForm')?.reset();
                document.getElementById('saasPlanFormCard')?.classList.add('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
                setFb(d.message || 'SaaS plan saved.', true);
                await loadPlans();
            };
            if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('saasPlanForm') && document.getElementById('spSubmitBtn')) {
                saasPlanDirtyApi = window.FazDirtySave.attach({
                    container: '#saasPlanForm',
                    button: '#spSubmitBtn',
                    mode: 'create',
                    onSave: async () => {
                        try {
                            await saveSaasPlan();
                        } catch (err) {
                            setFb(err.message || 'Could not save SaaS plan.', false);
                            throw err;
                        }
                    }
                });
            } else {
                document.getElementById('saasPlanForm')?.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const btn = document.getElementById('spSubmitBtn');
                    if (btn) btn.disabled = true;
                    try {
                        await saveSaasPlan();
                    } catch (err) {
                        setFb(err.message || 'Could not save SaaS plan.', false);
                    } finally {
                        if (btn) btn.disabled = false;
                    }
                });
            }
            document.getElementById('saasPlansBody')?.addEventListener('click', async (e) => {
                const editBtn = e.target.closest('.sp-edit-btn');
                if (editBtn) {
                    const p = cachedPlans.find((x) => String(x.id) === String(editBtn.dataset.id));
                    if (!p) return;
                    editingPlanId = p.id;
                    document.getElementById('saasPlanFormTitle').textContent = 'Edit SaaS Plan: ' + p.name;
                    document.getElementById('spName').value = p.name || '';
                    document.getElementById('spNameBn').value = p.name_bn || '';
                    document.getElementById('spSlug').value = p.slug || '';
                    document.getElementById('spPrice').value = Number(p.monthly_price || 0);
                    document.getElementById('spValidity').value = Number(p.validity_days || 30);
                    document.getElementById('spMinCust').value = Number(p.min_customers || 0);
                    document.getElementById('spMaxCust').value = p.max_customers == null ? '' : Number(p.max_customers);
                    document.getElementById('spMaxRouters').value = Number(p.max_routers || 5);
                    document.getElementById('spSort').value = Number(p.sort_order || 0);
                    document.getElementById('spIsTrial').checked = Boolean(p.is_trial);
                    document.getElementById('spIsCustom').checked = Boolean(p.is_custom);
                    document.getElementById('spIsActive').checked = Boolean(p.is_active);
                    document.getElementById('spFeatures').value = Array.isArray(p.features_json) ? p.features_json.join('\n') : '';
                    document.getElementById('saasPlanFormCard')?.classList.remove('d-none');
                    if (saasPlanDirtyApi) {
                        saasPlanDirtyApi.setMode('edit');
                        saasPlanDirtyApi.refreshBaseline();
                    }
                    return;
                }
                const delBtn = e.target.closest('.sp-del-btn');
                if (delBtn) {
                    if (!window.confirm('Delete this SaaS plan? Existing tenants will keep their current quotas.')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/plans/' + encodeURIComponent(delBtn.dataset.id), { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Delete failed.');
                            setFb(d.message || 'SaaS plan deleted.', true);
                            await loadPlans();
                        } catch (err) { setFb(err.message || 'Delete failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(delBtn, run, { busyLabel: 'Deleting…' });
                    else await run();
                }
            });

            /* Signup Request Approve / Reject handlers */
            document.getElementById('saasRequestsBody')?.addEventListener('click', async (e) => {
                const appBtn = e.target.closest('.sr-approve-btn');
                if (appBtn) {
                    if (!window.confirm('Approve this ISP request, create their workspace, and send the activation email?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/signup-requests/' + encodeURIComponent(appBtn.dataset.id) + '/approve', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({})
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Approval failed.');
                            setFb((d.message || 'Approved!') + (d.inviteUrl ? (' Activation link: ' + d.inviteUrl) : ''), true);
                            await refreshAll();
                        } catch (err) { setFb(err.message || 'Approval failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(appBtn, run, { busyLabel: 'Approving…' });
                    else await run();
                    return;
                }
                const rejBtn = e.target.closest('.sr-reject-btn');
                if (rejBtn) {
                    const reason = window.prompt('Optional rejection note:', '');
                    if (reason === null) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/signup-requests/' + encodeURIComponent(rejBtn.dataset.id) + '/reject', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ notes: reason })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Reject failed.');
                            setFb(d.message || 'Request rejected.', true);
                            await loadSignupRequests();
                        } catch (err) { setFb(err.message || 'Reject failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(rejBtn, run, { busyLabel: 'Rejecting…' });
                    else await run();
                }
            });

            await refreshAll();
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };

        window.loadStockInventoryModule = async function loadStockInventoryModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('Stock Inventory');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            const role = String(document.body?.dataset?.userRole || '').toLowerCase();
            const canEdit = role === 'super_admin' || role === 'tenant_admin' || role === 'admin';
            const fmtTk = (v) => '৳' + Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

            dynamic.innerHTML = `<section class="admin-view p-3" id="stockInventoryView">
              <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div class="small text-success fw-bold">CORE SYSTEM / WAREHOUSE OPERATIONS</div>
                  <h3 class="mb-1">Hardware &amp; Warehouse Stock Inventory</h3>
                  <div class="text-muted small">Track ONUs, routers, splitters, fiber drop cable, atomic stock movements, and low-stock alerts.</div>
                </div>
                <div class="d-flex gap-2">
                  <button type="button" class="btn btn-outline-secondary btn-sm" id="invRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                  ${canEdit ? '<button type="button" class="btn btn-success btn-sm" id="invToggleAddBtn"><i class="bi bi-plus-lg me-1"></i>Add Stock Item</button>' : ''}
                  ${canEdit ? '<button type="button" class="btn btn-primary btn-sm" id="invToggleMoveBtn"><i class="bi bi-arrow-left-right me-1"></i>Record Movement</button>' : ''}
                </div>
              </div>
              <div id="invFeedback" class="small mb-2" role="status" aria-live="polite"></div>

              <div id="invAddCard" class="card border shadow-sm mb-3 d-none"><div class="card-body">
                <h6 class="fw-bold mb-3">Add Hardware / Stock Item</h6>
                <form id="invAddForm" class="row g-2 align-items-end">
                  <div class="col-md-3"><label class="form-label small fw-semibold" for="invName">Item Name</label><input id="invName" class="form-control form-control-sm" required placeholder="e.g. V-SOL EPON ONU"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invCategory">Category</label><select id="invCategory" class="form-select form-select-sm"><option value="onu">ONU</option><option value="router">Router</option><option value="splitter">Splitter</option><option value="cable">Cable</option><option value="accessory">Accessory</option></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invSku">SKU / Model</label><input id="invSku" class="form-control form-control-sm" placeholder="Optional"></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invUnit">Unit</label><select id="invUnit" class="form-select form-select-sm"><option value="pcs">pcs</option><option value="meters">meters</option><option value="boxes">boxes</option></select></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invQty">Stock</label><input id="invQty" type="number" step="0.01" min="0" class="form-control form-control-sm" value="0"></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invLow">Low ≤</label><input id="invLow" type="number" step="0.01" min="0" class="form-control form-control-sm" value="5"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invCost">Unit Cost (৳)</label><input id="invCost" type="number" step="0.01" min="0" class="form-control form-control-sm" value="0"></div>
                  <div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" class="btn btn-outline-secondary btn-sm" id="invAddCancel">Cancel</button><button type="submit" class="btn btn-success btn-sm" id="invAddSubmitBtn">Save Item</button></div>
                </form>
              </div></div>

              <div id="invMoveCard" class="card border shadow-sm mb-3 d-none"><div class="card-body">
                <h6 class="fw-bold mb-3">Record Stock Movement (Atomic Transaction)</h6>
                <form id="invMoveForm" class="row g-2 align-items-end">
                  <div class="col-md-3"><label class="form-label small fw-semibold" for="invMoveItem">Item</label><select id="invMoveItem" class="form-select form-select-sm" required></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveType">Movement</label><select id="invMoveType" class="form-select form-select-sm"><option value="stock_in">Stock In (+)</option><option value="assign_customer">Assign Customer (−)</option><option value="issue_tech">Issue to Tech (−)</option><option value="return">Return (+)</option><option value="damaged">Damaged (−)</option></select></div>
                  <div class="col-md-1"><label class="form-label small fw-semibold" for="invMoveQty">Qty</label><input id="invMoveQty" type="number" step="0.01" min="0.01" class="form-control form-control-sm" value="1" required></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveOwnership">Ownership</label><select id="invMoveOwnership" class="form-select form-select-sm"><option value="internal">Internal</option><option value="company_asset">Company Asset</option><option value="sold">Sold</option></select></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveSerial">Serial / MAC</label><input id="invMoveSerial" class="form-control form-control-sm" placeholder="Optional"></div>
                  <div class="col-md-2"><label class="form-label small fw-semibold" for="invMoveNote">Note</label><input id="invMoveNote" class="form-control form-control-sm" placeholder="Customer / Tech ref"></div>
                  <div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" class="btn btn-outline-secondary btn-sm" id="invMoveCancel">Cancel</button><button type="submit" class="btn btn-primary btn-sm" id="invMoveSubmitBtn">Apply Movement</button></div>
                </form>
              </div></div>

              <div class="row g-3 mb-3" id="invKpiRow"></div>
              <div class="card border-0 shadow-sm mb-3">
                <div class="card-header bg-white d-flex flex-wrap align-items-center justify-content-between gap-2"><strong class="small">Warehouse Stock Items</strong><select id="invCatFilter" class="form-select form-select-sm" style="width:auto;min-width:165px;padding-right:2.1rem"><option value="all">All Categories</option><option value="onu">ONU</option><option value="router">Router</option><option value="splitter">Splitter</option><option value="cable">Cable</option><option value="accessory">Accessory</option></select></div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Item</th><th>Category</th><th>SKU / Model</th><th class="text-end">In Stock</th><th class="text-end">Low Alert ≤</th><th class="text-end">Unit Cost</th><th>Status</th><th class="text-end">Action</th></tr></thead><tbody id="invItemsBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading inventory…</td></tr></tbody></table></div>
              </div>
              <div class="card border-0 shadow-sm">
                <div class="card-header bg-white fw-bold small">Recent Stock Movements</div>
                <div class="table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead class="table-light"><tr><th>Time</th><th>Item</th><th>Movement</th><th class="text-end">Qty</th><th>Ownership</th><th>Serial / MAC</th><th>Note</th><th>By</th></tr></thead><tbody id="invMovesBody"></tbody></table></div>
              </div>
            </section>`;

            const loadInv = async () => {
                const cat = document.getElementById('invCatFilter')?.value || 'all';
                const fb = document.getElementById('invFeedback');
                try {
                    const res = await jsonFetch('/api/inventory?category=' + encodeURIComponent(cat));
                    if (!res || res.success === false) throw new Error(res?.message || 'Unable to load inventory');
                    const s = res.summary || {};
                    document.getElementById('invKpiRow').innerHTML = `
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Total SKUs</div><div class="fs-4 fw-bold">${esc(s.totalItems || 0)}</div></div></div></div>
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Low Stock Alerts</div><div class="fs-4 fw-bold ${(s.lowStockCount || 0) > 0 ? 'text-danger' : 'text-success'}">${esc(s.lowStockCount || 0)}</div></div></div></div>
                      <div class="col-4"><div class="card border-0 shadow-sm"><div class="card-body"><div class="small text-muted">Warehouse Value</div><div class="fs-4 fw-bold text-primary">${esc(fmtTk(s.totalValue || 0))}</div></div></div></div>`;
                    const items = Array.isArray(res.items) ? res.items : [];
                    const sel = document.getElementById('invMoveItem');
                    if (sel) sel.innerHTML = items.map(i => `<option value="${esc(i.id)}">${esc(i.name)} (${esc(i.quantity_in_stock)} ${esc(i.unit)})</option>`).join('');
                    document.getElementById('invItemsBody').innerHTML = items.length ? items.map(i => {
                        const low = Number(i.quantity_in_stock) <= Number(i.low_stock_threshold);
                        return `<tr>
                          <td class="fw-semibold">${esc(i.name)}</td>
                          <td><span class="badge text-bg-light border text-uppercase">${esc(i.category)}</span></td>
                          <td class="small text-muted">${esc(i.sku_or_model || '—')}</td>
                          <td class="text-end fw-bold ${low ? 'text-danger' : 'text-success'}">${esc(i.quantity_in_stock)} ${esc(i.unit)}</td>
                          <td class="text-end small text-muted">${esc(i.low_stock_threshold)}</td>
                          <td class="text-end small">${esc(fmtTk(i.unit_cost))}</td>
                          <td><span class="badge ${low ? 'text-bg-danger' : 'text-bg-success'}">${low ? 'Low Stock' : 'Healthy'}</span></td>
                          <td class="text-end">${canEdit ? `<button type="button" class="btn btn-sm btn-outline-danger" data-inv-del="${esc(i.id)}"><i class="bi bi-trash"></i></button>` : '—'}</td>
                        </tr>`;
                    }).join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No inventory items yet. Click Add Stock Item to begin.</td></tr>';
                    const moves = Array.isArray(res.movements) ? res.movements : [];
                    document.getElementById('invMovesBody').innerHTML = moves.length ? moves.map(m => `<tr>
                      <td class="small">${esc(m.created_at ? new Date(m.created_at).toLocaleString() : '—')}</td>
                      <td class="fw-semibold">${esc(m.item_name)}</td>
                      <td><span class="badge ${['stock_in','return'].includes(m.movement_type) ? 'text-bg-success' : 'text-bg-warning text-dark'}">${esc(m.movement_type)}</span></td>
                      <td class="text-end fw-semibold">${esc(m.quantity)} ${esc(m.item_unit || '')}</td>
                      <td class="small text-muted">${esc(m.ownership_type)}</td>
                      <td class="small"><code>${esc(m.serial_or_mac || '—')}</code></td>
                      <td class="small text-muted">${esc(m.note || '—')}</td>
                      <td class="small text-muted">${esc(m.created_by || '—')}</td>
                    </tr>`).join('') : '<tr><td colspan="8" class="text-center text-muted py-3">No stock movements recorded yet.</td></tr>';
                    dynamic.querySelectorAll('[data-inv-del]').forEach(btn => {
                        btn.addEventListener('click', async () => {
                            if (!confirm('Delete this inventory item and its movement history?')) return;
                            const run = async () => {
                                try {
                                    await window.jsonFetchStrict('/api/inventory/items/' + encodeURIComponent(btn.dataset.invDel), { method: 'DELETE' });
                                    await loadInv();
                                } catch (err) {
                                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Delete failed'; }
                                }
                            };
                            if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Deleting…' });
                            else await run();
                        });
                    });
                } catch (err) {
                    if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Unable to load inventory'; }
                }
            };

            document.getElementById('invToggleAddBtn')?.addEventListener('click', () => document.getElementById('invAddCard')?.classList.toggle('d-none'));
            document.getElementById('invAddCancel')?.addEventListener('click', () => document.getElementById('invAddCard')?.classList.add('d-none'));
            document.getElementById('invToggleMoveBtn')?.addEventListener('click', () => document.getElementById('invMoveCard')?.classList.toggle('d-none'));
            document.getElementById('invMoveCancel')?.addEventListener('click', () => document.getElementById('invMoveCard')?.classList.add('d-none'));
            document.getElementById('invRefreshBtn')?.addEventListener('click', () => void loadInv());
            document.getElementById('invCatFilter')?.addEventListener('change', () => void loadInv());
            document.getElementById('invAddForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const btn = document.getElementById('invAddSubmitBtn') || form.querySelector('button[type="submit"]');
                const fb = document.getElementById('invFeedback');
                const run = async () => {
                    try {
                        const r = await window.jsonFetchStrict('/api/inventory/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                            name: document.getElementById('invName').value,
                            category: document.getElementById('invCategory').value,
                            skuOrModel: document.getElementById('invSku').value,
                            unit: document.getElementById('invUnit').value,
                            quantityInStock: document.getElementById('invQty').value,
                            lowStockThreshold: document.getElementById('invLow').value,
                            unitCost: document.getElementById('invCost').value
                        }) });
                        form.reset();
                        document.getElementById('invAddCard')?.classList.add('d-none');
                        if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Item added.'; }
                        await loadInv();
                    } catch (err) { if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Save failed'; } }
                };
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Saving…' });
                else await run();
            });
            document.getElementById('invMoveForm')?.addEventListener('submit', async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const btn = document.getElementById('invMoveSubmitBtn') || form.querySelector('button[type="submit"]');
                const fb = document.getElementById('invFeedback');
                const run = async () => {
                    try {
                        const r = await window.jsonFetchStrict('/api/inventory/movements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                            itemId: document.getElementById('invMoveItem').value,
                            movementType: document.getElementById('invMoveType').value,
                            quantity: document.getElementById('invMoveQty').value,
                            ownershipType: document.getElementById('invMoveOwnership').value,
                            serialOrMac: document.getElementById('invMoveSerial').value,
                            note: document.getElementById('invMoveNote').value
                        }) });
                        form.reset();
                        document.getElementById('invMoveCard')?.classList.add('d-none');
                        if (fb) { fb.className = 'small mb-2 text-success'; fb.textContent = r.message || 'Movement saved.'; }
                        await loadInv();
                    } catch (err) { if (fb) { fb.className = 'small mb-2 text-danger'; fb.textContent = err.message || 'Movement failed'; } }
                };
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Applying…' });
                else await run();
            });
            await loadInv();
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };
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
                const [clientsData, routerVpnData] = await Promise.all([
                    window.jsonFetch('/api/vpn/clients'),
                    window.jsonFetch('/api/router/vpn').catch(err => ({ degraded: true, error: err?.message || 'connection failed', sections: {}, warnings: [] }))
                ]);
                const cfg = clientsData?.config || {};
                const clients = Array.isArray(clientsData?.clients) ? clientsData.clients : [];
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
                        + '<td class="font-monospace">' + esc(c.sstpUsername) + '</td>'
                        + '<td class="font-monospace fw-semibold">' + esc(c.staticIp) + '</td>'
                        + '<td>' + fwds + '</td>'
                        + '<td><div>' + esc(expDate) + '</div><div class="small ' + (fmtDaysLeft(c.expiresAt) === 'Expired' ? 'text-danger fw-semibold' : 'text-muted') + '">' + esc(fmtDaysLeft(c.expiresAt)) + '</div></td>'
                        + '<td><span class="badge ' + badgeForStatus(c.status) + '">' + esc(String(c.status || 'pending_chr').replace(/_/g, ' ')) + '</span></td>'
                        + '<td class="text-nowrap"><div class="d-flex flex-wrap gap-1">'
                        + '<button type="button" class="btn btn-sm btn-outline-primary" data-vpn-action="script" data-vpn-id="' + esc(c.id) + '" title="Copy MikroTik SSTP client script">Copy Script</button>'
                        + '<button type="button" class="btn btn-sm btn-outline-success" data-vpn-action="renew" data-vpn-id="' + esc(c.id) + '">Renew +30d</button>'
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
                      <div class="small text-success fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · Multi-Tenant SSTP Hub</div>
                      <h2 class="h4 fw-bold mb-1">VPN Server (MikroTik CHR Hub)</h2>
                      <p class="small text-muted mb-0">Centralized SSTP tunnel hub, auto Static IP allocation, 30-day auto-expiry, and client script generator.</p>
                    </div>
                    <div class="d-flex flex-wrap gap-2">
                      <button type="button" class="btn btn-outline-success" id="vpnRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      <button type="button" class="btn btn-success" id="vpnAddClientBtn"><i class="bi bi-plus-lg me-1"></i>Assign Tenant VPN</button>
                      <button type="button" class="btn btn-outline-primary" id="vpnProvisionAllBtn" ${cfg.configured ? '' : 'disabled'}><i class="bi bi-cloud-upload me-1"></i>Provision All Pending (${pendingCount})</button>
                    </div>
                  </div>

                  ${cfg.configured ? '' : '<div class="alert alert-warning d-flex align-items-start gap-2"><i class="bi bi-hourglass-split fs-5"></i><div><strong>Waiting for Cloud VPS Public IP (Pending CHR Mode).</strong> You can already create tenant VPN accounts, auto-allocate Static IPs &amp; ports, and preview client scripts. As soon as you enter the CHR Public IP &amp; API credentials below and click <strong>Bootstrap SSTP Server</strong> or <strong>Provision All Pending</strong>, all staged accounts will sync automatically.</div></div>'}

                  <div class="row g-3 mb-4">
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">CHR Status</div><div class="mt-1"><span class="badge ${chrBadgeCls} fs-6">${esc(chrStatusText)}</span></div><div class="small text-muted mt-1 font-monospace">${esc(cfg.publicHost ? cfg.publicHost + ':' + cfg.sstpPort : 'No Public IP set')}</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Tenant VPN Accounts</div><div class="fs-3 fw-bold">${clients.length}</div><div class="small text-muted">${activeCount} active · ${pendingCount} pending CHR</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">Next Auto Static IP</div><div class="fs-5 fw-bold font-monospace mt-1">${esc(clientsData?.nextStaticIp || 'Pool full')}</div><div class="small text-muted">Next port: ${esc(clientsData?.nextPublicPort || '—')}</div></div></div></div>
                    <div class="col-6 col-xl-3"><div class="card border-0 shadow-sm h-100"><div class="card-body"><div class="small text-muted">30-Day Auto-Expiry</div><div class="fs-5 fw-bold text-success mt-1">Enabled</div><div class="small text-muted">Auto-disables expired SSTP secrets</div></div></div></div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2 py-3">
                      <strong><i class="bi bi-hdd-network text-success me-2"></i>CHR Hub Configuration &amp; SSTP Bootstrap</strong>
                      <div class="d-flex flex-wrap gap-2">
                        <button type="button" class="btn btn-sm btn-outline-primary" id="vpnTestChrBtn">Test CHR Connection</button>
                        <button type="button" class="btn btn-sm btn-outline-success" id="vpnBootstrapChrBtn">Bootstrap SSTP Server</button>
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
                          <button type="submit" class="btn btn-sm btn-success" id="vpnChrConfigSaveBtn">Save CHR Configuration</button>
                        </div>
                      </form>
                    </div>
                  </div>

                  <div id="vpnAddClientDrawer" class="card border-success shadow-sm rounded-4 mb-4 d-none">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center"><strong>Assign New Tenant VPN Account</strong><button type="button" class="btn btn-sm btn-outline-secondary" id="vpnCloseDrawerBtn">Close</button></div>
                    <div class="card-body">
                      <form id="vpnCreateClientForm">
                        <div class="row g-3">
                          <div class="col-md-4"><label class="form-label small fw-semibold">Tenant / ISP Label *</label><input class="form-control form-control-sm" name="label" required maxlength="160" placeholder="e.g. Dhaka North POP"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">SSTP Username <span class="text-muted fw-normal">(auto if blank)</span></label><input class="form-control form-control-sm font-monospace" name="sstpUsername" maxlength="80" placeholder="vpn-tenant-01"></div>
                          <div class="col-md-3"><label class="form-label small fw-semibold">SSTP Password <span class="text-muted fw-normal">(auto if blank)</span></label><input class="form-control form-control-sm font-monospace" name="sstpPassword" maxlength="120" placeholder="Auto-generated strong key"></div>
                          <div class="col-md-2"><label class="form-label small fw-semibold">Validity (Days)</label><input class="form-control form-control-sm" type="number" name="validityDays" value="30" min="1" max="3650"></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoApiPort" id="vpnAutoApiPort" checked><label class="form-check-label small" for="vpnAutoApiPort">Auto-allocate API port (8728)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoOltPort" id="vpnAutoOltPort" checked><label class="form-check-label small" for="vpnAutoOltPort">Auto-allocate OLT port (443)</label></div></div>
                          <div class="col-md-3"><div class="form-check mt-2"><input class="form-check-input" type="checkbox" name="autoSuspend" id="vpnAutoSuspend" checked><label class="form-check-label small" for="vpnAutoSuspend">30-day auto-suspend</label></div></div>
                          <div class="col-md-3 text-end"><button type="submit" class="btn btn-sm btn-success" id="vpnCreateClientSaveBtn">Create Tenant VPN</button></div>
                        </div>
                        <div id="vpnCreateClientMsg" class="small mt-2" role="status"></div>
                      </form>
                    </div>
                  </div>

                  <div id="vpnScriptBox" class="card border-primary shadow-sm rounded-4 mb-4 d-none">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center"><strong><i class="bi bi-terminal me-2"></i>MikroTik SSTP Client Script</strong><div class="d-flex gap-2"><button type="button" class="btn btn-sm btn-primary" id="vpnCopyScriptBtn">Copy to Clipboard</button><button type="button" class="btn btn-sm btn-outline-secondary" id="vpnCloseScriptBtn">Close</button></div></div>
                    <div class="card-body"><pre id="vpnScriptPre" class="bg-dark text-light p-3 rounded-3 small mb-0" style="white-space:pre-wrap;word-break:break-all"></pre></div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4 mb-4">
                    <div class="card-header bg-white d-flex justify-content-between align-items-center py-3"><strong>Tenant VPN Accounts</strong><span class="badge text-bg-light border">${clients.length} accounts</span></div>
                    <div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Tenant / ISP</th><th>Username</th><th>Fixed Static IP</th><th>Forwarded Ports</th><th>Expiry</th><th>Status</th><th>Actions</th></tr></thead><tbody>${clientRows}</tbody></table></div>
                  </div>

                  <details class="card border-0 shadow-sm rounded-4">
                    <summary class="card-header bg-white py-3 fw-bold" style="cursor:pointer"><i class="bi bi-shield-lock text-success me-2"></i>Connected Router VPN Inventory (Read-Only)</summary>
                    <div class="card-body">
                      <div class="alert alert-warning small"><i class="bi bi-shield-lock me-2"></i>Read-only for production safety. VPN configuration changes are disabled here to avoid disconnecting remote users.</div>
                      ${routerVpnData.degraded ? '<div class="alert alert-danger">Router VPN inventory is unavailable: ' + esc(routerVpnData.error || 'connection failed') + '</div>' : ''}
                      ${warnings.length ? '<div class="alert alert-info small"><strong>Some sections were unavailable:</strong><ul class="mb-0 mt-1">' + warnings.map(w => '<li>' + esc(w.section) + ': ' + esc(w.message) + '</li>').join('') + '</ul></div>' : ''}
                      ${configs.map(renderRouterSection).join('')}
                    </div>
                  </details>
                </section>`;

                const showScript = text => {
                    const box = root.querySelector('#vpnScriptBox'), pre = root.querySelector('#vpnScriptPre');
                    if (pre) pre.textContent = text;
                    if (box) { box.classList.remove('d-none'); box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
                };

                root.querySelector('#vpnRefreshBtn')?.addEventListener('click', () => void window.loadVpnModule());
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
                        if (msg) msg.innerHTML = '<span class="text-success">' + esc(r.message || 'Saved.') + '</span>';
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
                                if (msg) msg.innerHTML = '<span class="text-success">Connected to ' + esc(r.identity || 'CHR') + ' · SSTP ' + (r.sstpEnabled ? 'enabled' : 'disabled') + '</span>';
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
                    const payload = {
                        label: form.elements.label.value.trim(),
                        sstpUsername: form.elements.sstpUsername.value.trim(),
                        sstpPassword: form.elements.sstpPassword.value.trim(),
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
                            await window.loadVpnModule();
                            if (r.script) {
                                const box = document.querySelector('#vpnScriptBox'), pre = document.querySelector('#vpnScriptPre');
                                if (pre) pre.textContent = r.script;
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
                                    const r = await window.jsonFetchStrict('/api/vpn/clients/' + encodeURIComponent(id) + '/script');
                                    showScript(r.script || '');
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
                const [chrData, routerNatData] = await Promise.all([
                    window.jsonFetch('/api/vpn/port-forwards'),
                    window.jsonFetch('/api/router/port-forwarding').catch(err => ({ degraded: true, error: err?.message || 'connection failed', rules: [] }))
                ]);
                const cfg = chrData?.config || {};
                const forwards = Array.isArray(chrData?.forwards) ? chrData.forwards : [];
                const clients = Array.isArray(chrData?.clients) ? chrData.clients : [];
                const rules = Array.isArray(routerNatData?.rules) ? routerNatData.rules : [];

                const managedRows = forwards.length ? forwards.map(f => '<tr>'
                    + '<td><div class="fw-semibold">' + esc(f.clientLabel) + '</div><div class="small text-muted font-monospace">' + esc(f.sstpUsername) + '</div></td>'
                    + '<td><span class="badge text-bg-light border text-uppercase">' + esc(f.purpose) + '</span></td>'
                    + '<td class="font-monospace fw-bold">' + esc(cfg.publicHost ? cfg.publicHost + ':' + f.publicPort : '<CHR_IP>:' + f.publicPort) + '</td>'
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
                        <div><div class="small text-success fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · CHR Multi-Tenant NAT</div><h2 class="h5 fw-bold mb-1">Managed CHR Port Forwards</h2><p class="small text-muted mb-0">Map unique CHR public ports to each tenant&apos;s fixed SSTP VPN IP (API, OLT, Winbox, Custom).</p></div>
                        <button type="button" class="btn btn-outline-success" onclick="window.loadPortForwarding()"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
                      </div>
                      ${cfg.configured ? '' : '<div class="alert alert-warning small"><i class="bi bi-hourglass-split me-2"></i><strong>Pending CHR Mode:</strong> New port forwards are staged in PostgreSQL and will auto-provision to CHR once Public IP &amp; API credentials are saved in VPN Server.</div>'}
                      <form id="vpnAddForwardForm" class="row g-2 align-items-end mb-3">
                        <div class="col-md-3"><label class="form-label small fw-semibold mb-1">Tenant VPN Client *</label><select class="form-select form-select-sm" name="vpnClientId" required><option value="">Select tenant…</option>${clients.map(c => '<option value="' + esc(c.id) + '">' + esc(c.label) + ' (' + esc(c.static_ip) + ')</option>').join('')}</select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Purpose</label><select class="form-select form-select-sm" name="purpose"><option value="api">API (8728)</option><option value="olt">OLT (443)</option><option value="winbox">Winbox (8291)</option><option value="custom">Custom</option></select></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Target Port *</label><input class="form-control form-control-sm" type="number" name="targetPort" value="8728" min="1" max="65535" required></div>
                        <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1">Public Port (auto)</label><input class="form-control form-control-sm" type="number" name="publicPort" placeholder="${esc(chrData?.nextPublicPort || 10000)}" min="1" max="65535"></div>
                        <div class="col-6 col-md-1"><label class="form-label small fw-semibold mb-1">Proto</label><select class="form-select form-select-sm" name="protocol"><option value="tcp">TCP</option><option value="udp">UDP</option></select></div>
                        <div class="col-md-2"><button type="submit" class="btn btn-sm btn-success w-100" id="vpnAddForwardSaveBtn">Add Forward</button></div>
                      </form>
                      <div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Tenant</th><th>Purpose</th><th>Public Endpoint</th><th>Target IP:Port</th><th>Proto</th><th>Status</th><th>Actions</th></tr></thead><tbody>${managedRows}</tbody></table></div>
                    </div>
                  </div>

                  <div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4">
                    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                      <div><div class="small text-success fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · Firewall NAT</div><h3 class="h6 fw-bold mb-0">Live Router dstnat Rules</h3></div>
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

        window.showSection = function(sectionId) {
            const id = String(sectionId || '').trim();
            if (!id) return;

            const viewName = id.replace(/^view-/, '');
            const directTarget = document.getElementById(id) ||
                document.querySelector('[data-section="' + CSS.escape(id) + '"]');
            const viewTarget = document.getElementById('view-' + viewName);

            if (viewTarget && typeof window.switchView === 'function') {
                window.switchView(viewName);
                return;
            }

            document.querySelectorAll('.admin-view, .admin-section, .content-section, [data-section]').forEach(function(el) {
                el.style.display = 'none';
                el.classList.remove('active');
            });

            const target = directTarget || viewTarget;
            if (target) {
                target.style.display = 'block';
                target.classList.add('active');
            }

            document.querySelectorAll('.sidebar .nav-link, .nav-item a, .menu-item a').forEach(function(link) {
                link.classList.remove('active');
                const onclick = link.getAttribute('onclick') || '';
                if (onclick.includes(id) || onclick.includes(viewName) || link.getAttribute('data-target') === id) {
                    link.classList.add('active');
                }
            });

            if (id === 'plans' || id === 'packagesSection') {
                if (typeof window.loadPlans === 'function') window.loadPlans();
            } else if (id === 'customers' || id === 'pppoeSection') {
                if (typeof window.loadCustomers === 'function') window.loadCustomers();
            }
        };

        // Phase 4A: delegates to the centralized /js/i18n.js engine (FazI18n), which
        // persists `faz_lang`, syncs <html lang> and the language control, and applies
        // [data-key] / [data-placeholder-key] translations (including dynamic content).
        function updateLanguage(lang) {
            if (window.FazI18n) window.FazI18n.setLang(lang);
            var t = window.FazI18n ? window.FazI18n.t : function (key) { return translations[lang]?.[key] || translations.en[key] || key; };
            if (currentCustomerTitleKey) {
                var customerTitle = t(currentCustomerTitleKey);
                if (customerTitle && customerTitle !== currentCustomerTitleKey) setPageTitleSafe(customerTitle);
            }
            if (currentPaymentTitleKey) {
                var paymentTitle = t(currentPaymentTitleKey);
                if (paymentTitle && paymentTitle !== currentPaymentTitleKey) setPageTitleSafe(paymentTitle);
            }
            if (document.getElementById('paymentSearch')) {
                document.getElementById('paymentSearch').placeholder = t('search_payments') === 'search_payments' ? '' : t('search_payments');
            }
        }

        refreshAdminDbHealth();

        const langSelect = document.getElementById('langSelect');
        const savedLang = (window.FazI18n ? window.FazI18n.getLang() : (localStorage.getItem('faz_lang') || localStorage.getItem('faz_preferred_lang') || 'en'));
        langSelect.value = savedLang;
        langSelect.addEventListener('change', function() { updateLanguage(this.value); });
        updateLanguage(savedLang);

        function escapeHtml(value) {
            return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[ch]));
        }

        let adminDbConnected = document.body.dataset.dbConnected === 'true';

        function hideAdminDbWarning() {
            const toast = document.getElementById('adminDbWarningToast');
            if (toast) toast.remove();
            clearTimeout(window.__adminDbWarningTimer);
        }

        async function refreshAdminDbHealth() {
            try {
                const response = await fetch('/api/health/database', { cache: 'no-store' });
                const data = await response.json().catch(() => ({}));
                adminDbConnected = Boolean(response.ok && data.success && data.database?.connected);
                if (adminDbConnected) hideAdminDbWarning();
                return adminDbConnected;
            } catch (_) { return false; }
        }

        function showAdminDbWarning(message) {
            if (adminDbConnected) { hideAdminDbWarning(); return; }
            const text = message || 'Database not connected. Please set DATABASE_URL in Render environment.';
            let toast = document.getElementById('adminDbWarningToast');
            if (!toast) {
                toast = document.createElement('div');
                toast.id = 'adminDbWarningToast';
                toast.className = 'alert alert-warning shadow position-fixed top-0 end-0 m-3';
                toast.style.zIndex = '99999';
                toast.style.maxWidth = '420px';
                document.body.appendChild(toast);
            }
            toast.innerHTML = '<i class="bi bi-database-exclamation me-2"></i>' + escapeHtml(text);
            toast.style.display = 'block';
            clearTimeout(window.__adminDbWarningTimer);
            window.__adminDbWarningTimer = setTimeout(() => { toast.style.display = 'none'; }, 6000);
        }

        function showAddCustomerForm() {
            switchView('add-customer');
        }

        function paymentTitle(key) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            return translations[lang]?.[key] || translations.en[key] || key;
        }

        function paymentGatewayClass(channel) {
            return channel === 'bkash' ? 'gateway-bkash' : channel === 'nagad' ? 'gateway-nagad' : channel === 'rocket' ? 'gateway-rocket' : 'bg-secondary';
        }

        function paymentStatusBadge(status, t) {
            const normalized = String(status || '').toUpperCase();
            if (normalized === 'PAID' || normalized === 'PROCESSED') return '<span class="badge bg-success">' + escapeHtml(t.processed || status || '-') + '</span>';
            if (normalized === 'DUPLICATE') return '<span class="badge bg-danger">' + escapeHtml(t.duplicate || status || '-') + '</span>';
            return '<span class="badge bg-secondary">' + escapeHtml(status || '-') + '</span>';
        }

        function filterPaymentRows(query) {
            const q = String(query || '').trim().toLowerCase();
            document.querySelectorAll('#paymentLedgerBody tr[data-payment-row]').forEach(row => {
                row.style.display = row.innerText.toLowerCase().includes(q) ? '' : 'none';
            });
        }

        function renderPaymentLedger(data) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const rows = data.transactions || [];
            const summary = data.summary || {};
            currentPaymentRows = rows;
            const content = document.getElementById('dynamicPageContent');
            if (!content) return;

            const totalReceived = Number(summary.total_received || 0);
            const totalTransactions = Number(summary.total_transactions || data.total || 0);

            content.innerHTML = `
                <section id="view-payment-ledger" class="admin-view">
                    <div class="row g-3 mb-4">
                        <div class="col-md-6"><div class="card card-custom payment-kpi h-100"><div class="card-body"><div class="text-muted small" data-key="total_received">${escapeHtml(t.total_received)}</div><div class="fs-4 fw-bold text-success mt-1">৳${totalReceived.toFixed(2)}</div></div></div></div>
                        <div class="col-md-6"><div class="card card-custom payment-kpi h-100"><div class="card-body"><div class="text-muted small" data-key="total_transactions">${escapeHtml(t.total_transactions)}</div><div class="fs-4 fw-bold mt-1">${totalTransactions}</div></div></div></div>
                    </div>
                    <div class="card card-custom">
                        <div class="card-custom-header flex-wrap">
                            <div class="d-flex align-items-center gap-2"><i class="bi bi-journal-text text-success fs-5"></i><span data-key="payment_ledger">${escapeHtml(t.payment_ledger)}</span><span class="badge bg-success">${data.total || rows.length}</span></div>
                            <div class="payment-search-wrap ms-auto mt-2 mt-md-0"><div class="input-group input-group-sm"><span class="input-group-text bg-white"><i class="bi bi-search"></i></span><input id="paymentSearch" type="search" class="form-control" placeholder="${escapeHtml(t.search_payments)}" oninput="filterPaymentRows(this.value)"></div></div>
                            <button class="btn btn-outline-success btn-sm mt-2 mt-md-0" onclick="openManualMatchModal('')"><i class="bi bi-person-check me-1"></i>${escapeHtml(t.manual_match)}</button>
                            <button class="btn btn-outline-success btn-sm mt-2 mt-md-0" onclick="refreshPaymentsSection()"><i class="bi bi-arrow-clockwise"></i></button>
                        </div>
                        <div class="card-body p-0 table-responsive">
                            <table class="table table-hover mb-0 payment-ledger-table">
                                <thead class="table-light"><tr>
                                    <th>#</th><th data-key="trx_txnid">${escapeHtml(t.trx_txnid)}</th><th data-key="gateway">${escapeHtml(t.gateway)}</th><th data-key="amount">${escapeHtml(t.amount)}</th><th data-key="sender_phone">${escapeHtml(t.sender_phone)}</th><th data-key="matched_customer">${escapeHtml(t.matched_customer)}</th><th data-key="customer_type">${escapeHtml(t.customer_type)}</th><th data-key="status_badge">${escapeHtml(t.status_badge)}</th><th data-key="date_time">${escapeHtml(t.date_time)}</th><th data-key="actions">${escapeHtml(t.actions)}</th>
                                </tr></thead>
                                <tbody id="paymentLedgerBody">${rows.length ? rows.map((tx,i)=>paymentRowHtml(tx, ((data.page||1)-1)*(data.limit||50)+i+1, t)).join('') : '<tr><td colspan="10" class="text-center py-5 text-muted" data-key="no_payments">' + escapeHtml(t.no_payments) + '</td></tr>'}</tbody>
                            </table>
                        </div>
                        <div class="card-footer bg-white d-flex justify-content-between align-items-center">
                            <button class="btn btn-sm btn-outline-success" onclick="changePaymentsPage(-1)" ${(data.page||1)<=1?'disabled':''}><i class="bi bi-chevron-left"></i> <span data-key="previous">${escapeHtml(t.previous)}</span></button>
                            <span class="small text-muted"><span data-key="page">${escapeHtml(t.page)}</span> ${data.page||1} <span data-key="of">${escapeHtml(t.of)}</span> ${data.total_pages||1}</span>
                            <button class="btn btn-sm btn-outline-success" onclick="changePaymentsPage(1)" ${(data.page||1)>=(data.total_pages||1)?'disabled':''}><span data-key="next">${escapeHtml(t.next)}</span> <i class="bi bi-chevron-right"></i></button>
                        </div>
                    </div>`;
            content.style.display = 'block';
            content.hidden = false;
            updateLanguage(lang);
        }

        function paymentCustomerTypeBadge(value, t) {
            const requestedType = String(value || '').trim().toLowerCase();
            const type = ['pppoe', 'hotspot', 'unassigned'].includes(requestedType) ? requestedType : 'unassigned';
            const labels = { pppoe: t.type_pppoe || 'PPPoE', hotspot: t.type_hotspot || 'Hotspot', unassigned: t.type_unassigned || 'Unassigned' };
            const classes = { pppoe: 'bg-primary', hotspot: 'bg-success', unassigned: 'bg-secondary' };
            return '<span class="badge ' + classes[type] + '">' + escapeHtml(labels[type]) + '</span>';
        }

        function paymentRowHtml(tx, index, t) {
            const gateway = String(tx.channel || '').toLowerCase();
            const gatewayLabel = gateway === 'bkash' ? 'bKash' : gateway === 'nagad' ? 'Nagad' : gateway === 'rocket' ? 'Rocket' : gateway || '-';
            // The ledger lists verified payments only. Manual matching is
            // claim-by-TrxID against the raw-SMS inbox, via the toolbar
            // "Manual Match" button above — not a per-row action.
            const action = '<span class="text-muted">—</span>';
            return '<tr data-payment-row>' +
                '<td>' + index + '</td>' +
                '<td><strong>' + escapeHtml(tx.trx_id || '-') + '</strong></td>' +
                '<td><span class="badge payment-gateway-badge ' + paymentGatewayClass(gateway) + '">' + escapeHtml(gatewayLabel) + '</span></td>' +
                '<td class="fw-semibold">৳' + Number(tx.amount || 0).toFixed(2) + '</td>' +
                '<td>' + escapeHtml(tx.sender_phone || '-') + '</td>' +
                '<td>' + escapeHtml(tx.matched_username || '-') + '</td>' +
                '<td>' + paymentCustomerTypeBadge(tx.customer_type, t) + '</td>' +
                '<td>' + paymentStatusBadge(tx.status, t) + '</td>' +
                '<td>' + escapeHtml(tx.created_at ? FazDate.formatDateTime(tx.created_at) : '-') + '</td>' +
                '<td><div class="payment-action-group">' + action + '</div></td>' +
                '</tr>';
        }

        async function loadPaymentsSection(gatewayType, titleKey, serviceType = '') {
            purgeStuckBackdrops();
            currentPaymentGateway = gatewayType;
            currentPaymentServiceType = ['pppoe', 'hotspot'].includes(String(serviceType || '').toLowerCase()) ? String(serviceType).toLowerCase() : '';
            currentPaymentTitleKey = titleKey;
            currentPaymentPage = 1;
            currentCustomerTitleKey = '';
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            setPageTitleSafe(paymentTitle(titleKey));
            document.getElementById('dynamicPageContent').innerHTML = '<div class="card card-custom"><div class="card-custom-header"><i class="bi bi-hourglass-split text-success me-2"></i>Loading financial ledger...</div><div class="card-body text-center py-5"><div class="spinner-border text-success"></div></div></div>';
            await fetchPaymentsSection();
            if (window.innerWidth <= 768) document.getElementById('sidebar').classList.remove('show');
        }

        async function fetchPaymentsSection() {
            try {
                const serviceQuery = currentPaymentServiceType ? '&service_type=' + encodeURIComponent(currentPaymentServiceType) : '';
                const data = await jsonFetch('/api/payments/transactions?gateway=' + encodeURIComponent(currentPaymentGateway) + serviceQuery + '&page=' + currentPaymentPage + '&limit=50');
                renderPaymentLedger(data);
            } catch (error) {
                document.getElementById('dynamicPageContent').innerHTML = '<div class="alert alert-danger"><i class="bi bi-exclamation-triangle me-2"></i>' + escapeHtml(error.message) + '</div>';
            }
        }

        async function refreshPaymentsSection() {
            await fetchPaymentsSection();
        }

        async function changePaymentsPage(delta) {
            currentPaymentPage = Math.max(1, currentPaymentPage + delta);
            await fetchPaymentsSection();
        }

        // Use delegated clicks and data attributes rather than inline onclick strings.
        // This safely handles TrxIDs without breaking HTML attribute quoting.
        if (!window.__fazManualMatchClickBound) {
            window.__fazManualMatchClickBound = true;
            document.addEventListener('click', function(event) {
                const button = event.target.closest('[data-manual-match-trx]');
                if (!button) return;
                event.preventDefault();
                const trxId = button.getAttribute('data-manual-match-trx') || '';
                if (trxId && typeof openManualMatchModal === 'function') {
                    void openManualMatchModal(trxId);
                }
            });
        }


        async function openManualMatchModal(trxId) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const tx = (currentPaymentRows || []).find(row => String(row.trx_id || '').trim().toLowerCase() === String(trxId || '').trim().toLowerCase()) || {};
            const senderPhone = formatBdPhoneNumber(tx.sender_phone || '');
            const txAmount = Number(tx.amount || 0);
            const defaultType = String(tx.customer_type || '').toLowerCase() === 'hotspot' ? 'hotspot' : 'pppoe';
            const modal = document.createElement('div');
            modal.className = 'modal fade';
            modal.innerHTML = `
                <div class="modal-dialog modal-dialog-centered">
                    <div class="modal-content">
                        <div class="modal-header"><h5 class="modal-title"><i class="bi bi-person-check text-success me-2"></i>${escapeHtml(t.manual_match)}</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>
                        <div class="modal-body">
                            <div class="mb-3"><label class="form-label" data-key="trx_txnid">${escapeHtml(t.trx_txnid)}</label><input class="form-control" id="manualMatchTrx" value="${escapeHtml(trxId || '')}"${trxId ? ' readonly' : ''} placeholder="Enter TrxID to claim"></div>
                            <div class="mb-3">
                                <label class="form-label">Service Type</label>
                                <div class="btn-group w-100" role="group" aria-label="Manual assignment service type">
                                    <input type="radio" class="btn-check" name="manualMatchServiceType" id="manualMatchTypePppoe" value="pppoe" ${defaultType === 'pppoe' ? 'checked' : ''}>
                                    <label class="btn btn-outline-success" for="manualMatchTypePppoe">PPPoE</label>
                                    <input type="radio" class="btn-check" name="manualMatchServiceType" id="manualMatchTypeHotspot" value="hotspot" ${defaultType === 'hotspot' ? 'checked' : ''}>
                                    <label class="btn btn-outline-success" for="manualMatchTypeHotspot">Hotspot</label>
                                </div>
                            </div>
                            <div class="mb-3" id="manualMatchPppoeFields">
                                <label class="form-label" data-key="username">${escapeHtml(t.username)}</label>
                                <input class="form-control" id="manualMatchUsername" placeholder="${escapeHtml(t.enter_username)}" autocomplete="off">
                            </div>
                            <div id="manualMatchHotspotFields" class="d-none">
                                <div class="mb-3">
                                    <label class="form-label">Customer Mobile Number / Voucher Phone</label>
                                    <input class="form-control" id="manualMatchPhone" inputmode="numeric" maxlength="11" placeholder="017XXXXXXXX" value="${escapeHtml(senderPhone === '—' ? '' : senderPhone)}" autocomplete="tel">
                                    <div class="form-text">Transaction sender: ${escapeHtml(senderPhone)}. Confirm the customer's number before assigning.</div>
                                </div>
                                <div class="mb-3">
                                    <label class="form-label">Hotspot Package</label>
                                    <select class="form-select" id="manualMatchPackage"><option value="">Loading active packages…</option></select>
                                    <div class="form-text">Transaction amount: ৳${txAmount.toFixed(2)}. Matching-price packages are listed first; you may select another package, but the backend requires an exact amount match.</div>
                                </div>
                                <div class="small text-muted">Voucher will be staged for activation on the customer's first Wi-Fi login; no RouterOS changes are made by manual assignment.</div>
                            </div>
                        </div>
                        <div class="modal-footer"><button class="btn btn-light border" data-bs-dismiss="modal" data-key="cancel">${escapeHtml(t.cancel)}</button><button class="btn btn-theme" id="manualMatchSubmit" onclick="submitManualMatch()" data-key="match_payment">${escapeHtml(t.match_payment)}</button></div>
                    </div>
                </div>`;
            document.body.appendChild(modal);
            const instance = getOrCreateModal(modal);
            modal.addEventListener('hidden.bs.modal', () => modal.remove());
            const typeInputs = modal.querySelectorAll('input[name="manualMatchServiceType"]');
            const updateType = () => {
                const selected = modal.querySelector('input[name="manualMatchServiceType"]:checked')?.value || 'pppoe';
                document.getElementById('manualMatchPppoeFields').classList.toggle('d-none', selected !== 'pppoe');
                document.getElementById('manualMatchHotspotFields').classList.toggle('d-none', selected !== 'hotspot');
                if (selected === 'hotspot') void loadManualMatchHotspotPackages(txAmount);
            };
            typeInputs.forEach(input => input.addEventListener('change', updateType));
            instance.show();
            updateType();
            setTimeout(() => document.getElementById(defaultType === 'hotspot' ? 'manualMatchPhone' : 'manualMatchUsername')?.focus(), 300);
        }

        let manualMatchPackagesPromise = null;
        async function loadManualMatchHotspotPackages(transactionAmount) {
            const select = document.getElementById('manualMatchPackage');
            if (!select) return;
            select.innerHTML = '<option value="">Loading active packages…</option>';
            try {
                if (!manualMatchPackagesPromise) {
                    manualMatchPackagesPromise = jsonFetch('/api/hotspot/profiles').then(data => (data.profiles || []).filter(profile => profile && profile.name && Number(profile.price) > 0).map(profile => ({
                            id: String(profile.profile_id || profile.profileId || profile.id || profile.name),
                            name: String(profile.name),
                            price: Number(profile.price),
                            validity: String(profile.validityLabel || profile.validity || '')
                        })));
                }
                const packages = await manualMatchPackagesPromise;
                if (!document.getElementById('manualMatchPackage')) return;
                const sorted = packages.slice().sort((a, b) => {
                    const aMatch = Math.round(a.price * 100) === Math.round(Number(transactionAmount) * 100) ? 0 : 1;
                    const bMatch = Math.round(b.price * 100) === Math.round(Number(transactionAmount) * 100) ? 0 : 1;
                    return aMatch - bMatch || a.price - b.price || a.name.localeCompare(b.name);
                });
                select.innerHTML = '<option value="">Select Hotspot package</option>' + sorted.map(profile => {
                    const matches = Math.round(profile.price * 100) === Math.round(Number(transactionAmount) * 100);
                    const label = profile.name + ' — ৳' + profile.price.toFixed(2) + (profile.validity ? ' (' + profile.validity + ')' : '') + (matches ? ' ✓ amount matches' : '');
                    return '<option value="' + escapeHtml(profile.id) + '">' + escapeHtml(label) + '</option>';
                }).join('');
                const exact = sorted.find(profile => Math.round(profile.price * 100) === Math.round(Number(transactionAmount) * 100));
                if (exact) select.value = exact.id;
            } catch (error) {
                manualMatchPackagesPromise = null;
                if (document.getElementById('manualMatchPackage')) select.innerHTML = '<option value="">Could not load packages — retry by switching service type</option>';
                console.error('[Manual Match] Hotspot package load failed:', error);
            }
        }

        async function submitManualMatch() {
            const trxId = document.getElementById('manualMatchTrx')?.value.trim();
            const serviceType = document.querySelector('input[name="manualMatchServiceType"]:checked')?.value || 'pppoe';
            const payload = { trxId, service_type: serviceType };
            if (serviceType === 'hotspot') {
                payload.phone = document.getElementById('manualMatchPhone')?.value.trim();
                payload.package_id = document.getElementById('manualMatchPackage')?.value;
                if (!trxId || !payload.phone || !payload.package_id) return alert('Transaction ID, customer phone and Hotspot package are required.');
            } else {
                payload.username = document.getElementById('manualMatchUsername')?.value.trim();
                if (!trxId || !payload.username) return alert('Transaction ID and PPPoE username are required.');
            }
            const submit = document.getElementById('manualMatchSubmit');
            if (submit) { submit.disabled = true; submit.textContent = 'Matching…'; }
            try {
                const result = await jsonFetch('/api/payments/manual-match', {
                    method:'POST',
                    timeout:120000,
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(payload)
                });
                if (!result || result.success !== true) {
                    const reason = result?.message || result?.error || 'The server did not confirm that this payment was matched.';
                    throw new Error(reason);
                }
                const successMessage = result.message || 'Payment matched and customer renewal completed.';
                document.querySelector('.modal.show .btn-close')?.click();
                alert(successMessage);
                try {
                    await fetchPaymentsSection();
                } catch (refreshError) {
                    console.error('[Manual Match] Payment succeeded, but the transaction list refresh failed:', refreshError);
                    alert('Payment was matched successfully, but the payment list could not refresh. Please refresh the page.');
                }
            } catch (error) {
                console.error('[Manual Match] Request did not complete successfully:', error);
                alert(error?.message || 'Manual payment matching failed. Please check the transaction and try again.');
                if (submit) { submit.disabled = false; submit.textContent = tSafeManualMatchLabel(); }
            }
        }

        function tSafeManualMatchLabel() {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            return t.match_payment || 'Match Payment';
        }

        emergencyUiUnfreeze();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', emergencyUiUnfreeze, { once: true });
        } else {
            emergencyUiUnfreeze();
        }

        function customerTitle(key) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            return translations[lang]?.[key] || translations.en[key] || key;
        }

        function getOrCreateModal(modalElement) {
            if (!modalElement || !window.bootstrap?.Modal) return null;
            return bootstrap.Modal.getInstance(modalElement) || new bootstrap.Modal(modalElement);
        }

        function formatBdPhoneNumber(phone) {
            if (!phone) return '—';
            try {
                let clean = String(phone).replace(/[^0-9]/g, '');
                if (clean.startsWith('00880')) clean = clean.substring(4);
                else if (clean.startsWith('880')) clean = clean.substring(2);
                else if (clean.startsWith('00')) clean = clean.substring(1);
                if (!clean.startsWith('0') && clean.length === 10) clean = '0' + clean;
                return clean || '—';
            } catch (e) {
                return String(phone || '—');
            }
        }

        function parseCustomerMetadata(user) {
            const rawComment = String(user?.comment || user?.full_name || user?.fullName || user?.name || '').trim();
            let displayName = String(user?.full_name || user?.fullName || user?.name || '-').trim() || '-';
            let displayPhone = formatBdPhoneNumber(user?.phone || user?.phoneNumber || '');
            if (rawComment.includes('|') || /Customer:/i.test(rawComment)) {
                const nameMatch = rawComment.match(/Customer:\s*([^|]+)/i);
                const phoneMatch = rawComment.match(/Phone:\s*([^|]+)/i);
                if (nameMatch?.[1]) displayName = nameMatch[1].trim();
                if (phoneMatch?.[1] && displayPhone === '—') displayPhone = formatBdPhoneNumber(phoneMatch[1].trim());
            }
            return { rawComment, displayName, displayPhone };
        }

        function formatDhakaExpiration(value, rawComment = '') {
            let raw = String(value ?? '').trim();
            if (!raw) {
                const expMatch = rawComment.match(/EXP:\s*([^|]+)/i);
                raw = expMatch?.[1]?.trim() || '';
            }
            if (!raw) return '-';
            if (/^(?:EXPIRED_|UNLIMITED)/i.test(raw)) return 'EXP: ' + raw;
            if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) return 'EXP: ' + FazDate.formatDate(raw);
            try {
                const source = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + 'T00:00:00+06:00' : raw;
                const date = new Date(source);
                if (Number.isNaN(date.getTime())) return 'EXP: ' + raw;
                const dateFormatted = new Intl.DateTimeFormat('en-GB', {
                    timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric'
                }).format(date);
                return 'EXP: ' + dateFormatted;
            } catch (_) {
                return 'EXP: ' + raw;
            }
        }

        function customerStatus(user) {
            const expiry = String(user?.expiration_date || user?.expiry_date || '').trim();
            let expired = false;
            if (/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
                const expDateObj = new Date(expiry + 'T23:59:59.999+06:00');
                expired = !Number.isNaN(expDateObj.getTime()) && Date.now() > expDateObj.getTime();
            } else if (/^\d{2}\/\d{2}\/\d{4}$/.test(expiry)) {
                const parsed = FazDate.parse(expiry);
                if (parsed) {
                    const endOfDay = new Date(parsed.getTime() + 86400000 - 1);
                    expired = Date.now() > endOfDay.getTime();
                }
            }
            // Ignore stale router/computed flags when the canonical customer expiry is still valid.
            if (expired || (!expiry && String(user?.computed_status || '').toLowerCase() === 'expired')) return { key: 'expired_status', cls: 'bg-danger', online: Boolean(user?.online) };
            if (user?.online) return { key: 'online_status', cls: 'bg-success', online: true };
            return { key: 'offline_status', cls: 'bg-secondary', online: false };
        }

        function isCustomerPaidCurrentCycle(user) {
            const billingStatus = String(user?.billing_status || '').trim().toLowerCase();
            const paidUntil = String(user?.paid_until || '').slice(0, 10);
            const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
            const expiryRaw = String(user?.expiry_date || '').slice(0, 10);
            const expired = /^\d{4}-\d{2}-\d{2}$/.test(expiryRaw) && Date.now() > new Date(expiryRaw + 'T23:59:59.999+06:00').getTime();
            const accountState = String(user?.status || '').trim().toLowerCase();
            const suspended = Boolean(user?.disabled) || ['expired','suspended','disabled','left','terminated','due'].includes(accountState);
            return billingStatus === 'paid' && /^\d{4}-\d{2}-\d{2}$/.test(paidUntil) && paidUntil >= today && !suspended && !expired;
        }

        let customerSearchDebounceTimer = null;
        function scheduleCustomerSearch(query) {
            if (customerSearchDebounceTimer) clearTimeout(customerSearchDebounceTimer);
            customerSearchDebounceTimer = setTimeout(() => filterCustomerRows(query), 180);
        }
        function syncCustomerListQuery(query, status, pop) {
            try {
                if (!/^\/admin\/customers\//.test(window.location.pathname)) return;
                const params = new URLSearchParams(window.location.search);
                const page = params.get('page') || '';
                const next = window.FazAdminReturn
                    ? window.FazAdminReturn.withListState(window.location.pathname + window.location.search + window.location.hash,
                        { search: query || '', status: status || 'all', pop: pop || '', page }, window.location.origin)
                    : window.location.pathname;
                if (next !== window.location.pathname + window.location.search + window.location.hash) {
                    window.history.replaceState(window.history.state, '', next);
                }
            } catch (_) {}
        }
        function filterCustomerRows(query) {
            const q = String(query || '').trim().toLowerCase();
            const activeTab = document.querySelector('#customerBillingTabs button[data-billing-filter].active');
            const wanted = String(activeTab?.getAttribute('data-billing-filter') || 'all').toLowerCase();
            document.querySelectorAll('#customerFilterBody tr[data-customer-row]').forEach(row => {
                const rowStatus = String(row.getAttribute('data-billing-status') || 'unpaid').toLowerCase();
                const isOnline = String(row.getAttribute('data-online') || 'false') === 'true';
                const matchesStatus = wanted === 'all' ||
                    (wanted === 'online' ? isOnline : wanted === 'offline' ? !isOnline : rowStatus === wanted);
                const searchIndex = String(row.dataset.search || row.innerText || '').toLowerCase();
                const matchesSearch = !q || searchIndex.includes(q);
                const selectedPop=String(document.getElementById('customerPopFilter')?.value||'');
                const matchesPop=!selectedPop||String(row.dataset.popId||'')===selectedPop;
                const selectedZone=String(document.getElementById('customerZoneFilter')?.value||'');
                const matchesZone=!selectedZone||String(row.dataset.zoneId||'')===selectedZone;
                row.style.display=matchesStatus&&matchesSearch&&matchesPop&&matchesZone?'':'none';
            });
            syncCustomerListQuery(query, wanted, document.getElementById('customerPopFilter')?.value || '');
        }

        async function openCustomerEditModal(customerId, usernameFallback) {
            const id=String(customerId||usernameFallback||'').trim();
            if(!id)return;
            try{
                let data;
                try { data=await jsonFetch('/api/customers/'+encodeURIComponent(id)+'/profile',{timeout:30000}); }
                catch(firstError) {
                    if(!usernameFallback)throw firstError;
                    data=await jsonFetch('/api/customers/profile?username='+encodeURIComponent(usernameFallback),{timeout:30000});
                }
                const customer=data.customer||{};
                const username=String(customer.username||usernameFallback||id).trim();
                if(!username)throw new Error('Customer username is missing.');
                await openCustomerProfile(username,data);
            }catch(error){alert(error.message||'Unable to open Customer 360 / Master Management Hub.');}
        }

        let customerEditFormOrigin=null;
        function ensureCustomerEditFormModal(){
            const form=document.getElementById('addCustomerForm'),modalEl=document.getElementById('customerEditFormModal'),body=document.getElementById('customerEditFormModalBody');
            if(!form||!modalEl||!body)throw new Error('Customer edit form modal is unavailable.');
            if(!customerEditFormOrigin)customerEditFormOrigin={parent:form.parentNode,next:form.nextSibling};
            if(form.parentNode!==body)body.appendChild(form);
            if(!modalEl.dataset.restoreBound){
                modalEl.addEventListener('hidden.bs.modal',()=>{
                    const f=document.getElementById('addCustomerForm'),origin=customerEditFormOrigin;
                    if(f&&origin?.parent)origin.parent.insertBefore(f,origin.next&&origin.next.parentNode===origin.parent?origin.next:null);
                    const editId=document.getElementById('customerEditId');if(editId)editId.value='';
                    const title=document.getElementById('customerEditFormModalTitle');if(title)title.textContent='Edit Customer';
                    const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>';
                    if(window.__customerFormDirtyApi)window.__customerFormDirtyApi.setMode('create','<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>');
                    customerEditFormOrigin=null;
                });
                modalEl.dataset.restoreBound='1';
            }
            return window.bootstrap?.Modal?.getOrCreateInstance(modalEl);
        }
        async function openCustomerEditForm(customerId,usernameFallback){
            // RouterOS IDs are not customer-table IDs and can collide with a
            // panel-created customer's numeric database ID. Resolve edits by
            // the selected PPPoE username, never by the row's router ID.
            const username=String(usernameFallback||customerId||'').trim();
            if(!username){alert('Customer ID or PPPoE username is missing.');return;}
            try{
                const data=await jsonFetch('/api/customers/profile?username='+encodeURIComponent(username)),customer=data.customer||{};
                if(!customer.username)throw new Error('Customer details could not be loaded for '+username+'.');
                await populateCustomerEditForm(customer,customer.username);
                const modal=ensureCustomerEditFormModal();
                if(!modal)throw new Error('Bootstrap modal is unavailable. Refresh the admin panel and try again.');
                modal.show();
            }catch(error){console.error('[Customer Edit Form]',error);alert(error.message||'Unable to open customer edit form.');}
        }

        async function deleteCustomer(customerId, username) {
            const id=String(customerId||'').trim(), name=String(username||'').trim();
            if(!id && !name)return;
            if(!name){alert('Cannot safely delete this customer: PPPoE username is missing. No records were changed.');return;}
            if(!confirm('Are you sure you want to permanently delete "'+name+'" from MikroTik and Database?'))return;
            const typedUsername=prompt('Type the exact PPPoE username "'+name+'" to confirm permanent deletion:');
            if(typedUsername===null)return;
            if(String(typedUsername).trim().toLowerCase()!==name.toLowerCase()){
                alert('Username did not match. No customer records were deleted.');
                return;
            }
            const row=Array.from(document.querySelectorAll('#customerFilterBody tr[data-customer-row]')).find(function(el){
                return String(el.dataset.customerId||el.dataset.id||'')===id;
            });
            const button=row?.querySelector('.action-delete-btn');
            if(button?.disabled)return;
            const run=async()=>{
                try{
                    // Await the server transaction completely before mutating local state.
                    const data=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id||name),{
                        method:'DELETE',
                        headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({username:name})
                    });

                    window.__deletedCustomerIds = window.__deletedCustomerIds instanceof Set ? window.__deletedCustomerIds : new Set();
                    window.__deletedCustomerUsernames = window.__deletedCustomerUsernames instanceof Set ? window.__deletedCustomerUsernames : new Set();
                    if(id)window.__deletedCustomerIds.add(id);
                    if(name)window.__deletedCustomerUsernames.add(name.toLowerCase());

                    currentCustomerUsers = (currentCustomerUsers||[]).filter(function(user){
                        return String(user?.customer_id||user?.id||'')!==id && String(user?.username||'').toLowerCase()!==name.toLowerCase();
                    });
                    if(Array.isArray(window.cachedCustomers)){
                        window.cachedCustomers = window.cachedCustomers.filter(function(user){
                            return String(user?.customer_id||user?.id||'')!==id && String(user?.username||'').toLowerCase()!==name.toLowerCase();
                        });
                    }

                    // Remove the exact row immediately; the deleted-id guard also blocks
                    // a stale in-flight polling response from rendering it again.
                    document.querySelectorAll('#customerFilterBody tr[data-customer-row]').forEach(function(el){
                        const rowId=String(el.dataset.customerId||el.dataset.id||'');
                        const rowUsername=String(el.dataset.username||'').toLowerCase();
                        if((id&&rowId===id)||(name&&rowUsername===name.toLowerCase()))el.remove();
                    });

                    if(typeof showCustomerActionToast==='function')showCustomerActionToast(data.message||'Customer deleted successfully.');
                    else alert(data.message||'Customer deleted successfully.');
                }catch(error){
                    alert(error.message||'Unable to delete customer.');
                }
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Deleting…'});
            return run();
        }

        window.openCustomerRenewalModal = function(customerId, username, price) {
            const id = String(customerId || '').trim();
            if (!id) { alert('Customer ID is missing.'); return; }
            const modalEl = document.getElementById('mobileCustomerRenewalModal');
            const form = document.getElementById('mobileCustomerRenewalForm');
            if (!modalEl || !form || !window.bootstrap?.Modal) { alert('Payment modal is unavailable. Please refresh the admin panel.'); return; }
            form.reset();
            document.getElementById('mobileRenewCustomerId').value = id;
            document.getElementById('mobileRenewCustomerName').textContent = String(username || id);
            document.getElementById('mobileRenewAmount').value = Number(price) > 0 ? Number(price).toFixed(2) : '';
            document.getElementById('mobileRenewTrx').required = false;
            document.getElementById('mobileRenewMethod').onchange = function() {
                document.getElementById('mobileRenewTrx').required = this.value !== 'CASH';
            };
            window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
        };
        document.addEventListener('DOMContentLoaded', function bindMobileCustomerRenewalForm() {
            const form = document.getElementById('mobileCustomerRenewalForm');
            if (!form || form.dataset.bound === '1') return;
            form.dataset.bound = '1';
            form.addEventListener('submit', async function(event) {
                event.preventDefault();
                event.stopPropagation();
                const id = String(document.getElementById('mobileRenewCustomerId').value || '').trim();
                const amount = Number(document.getElementById('mobileRenewAmount').value);
                const method = String(document.getElementById('mobileRenewMethod').value || 'CASH').toUpperCase();
                const trx = String(document.getElementById('mobileRenewTrx').value || '').trim();
                if (!id || !Number.isFinite(amount) || amount <= 0) { alert('Enter a valid customer and payment amount.'); return; }
                if (method !== 'CASH' && !trx) { alert('Transaction ID is required for mobile banking.'); return; }
                const button = document.getElementById('mobileRenewSubmit');
                const run = async () => {
                    try {
                        const data = window.assertJsonOk(await jsonFetch('/api/customers/' + encodeURIComponent(id) + '/renew', {
                            method: 'POST',
                            timeout: 120000,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ amount, paymentMethod: method, trxId: trx || 'CASH-RENEW-' + Date.now() })
                        }));
                        window.bootstrap.Modal.getInstance(document.getElementById('mobileCustomerRenewalModal'))?.hide();
                        if (typeof showCustomerActionToast === 'function') showCustomerActionToast(data.message || 'Payment recorded and customer renewed.');
                        await refreshCustomerSection();
                    } catch (error) {
                        alert(error.message || 'Unable to record payment / renew customer.');
                    }
                };
                if (button && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(button, run, { busyLabel: 'Renewing…' });
                else await run();
            });
        });

        function renewalDateIso(value){const raw=String(value||'').trim();if(/^\d{4}-\d{2}-\d{2}$/.test(raw))return raw;const m=raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(m)return m[3]+'-'+m[2]+'-'+m[1];if(/^\d{4}-\d{2}-\d{2}[T\s]/.test(raw)){const d=new Date(raw);if(!Number.isNaN(d.getTime()))return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}return '';}
        function previewRenewalExpiry(expiry,cycleValue,durationValue){const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());let base=renewalDateIso(expiry);if(!base||base<today)base=today;const cycle=String(cycleValue||'monthly').trim().toLowerCase(),fixed=cycle==='15_days'?15:cycle==='30_days'?30:null;if(cycle==='custom_days'||fixed!==null){const days=fixed===null?Number.parseInt(durationValue,10):fixed;if(Number.isInteger(days)&&days>0&&days<=3650){const [y,m,d]=base.split('-').map(Number),n=new Date(Date.UTC(y,m-1,d+days));return [n.getUTCFullYear(),String(n.getUTCMonth()+1).padStart(2,'0'),String(n.getUTCDate()).padStart(2,'0')].join('-');}}const [y,m,d]=base.split('-').map(Number),n=new Date(Date.UTC(y,m,1)),ty=n.getUTCFullYear(),tm=n.getUTCMonth()+1;return [ty,String(tm).padStart(2,'0'),String(Math.min(d,new Date(Date.UTC(ty,tm,0)).getUTCDate())).padStart(2,'0')].join('-');}
        function renewalDateLabel(value){const iso=renewalDateIso(value);if(!iso)return 'Not available';const [y,m,d]=iso.split('-').map(Number);return new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'short',year:'numeric'}).format(new Date(Date.UTC(y,m-1,d,6)));}
        window.handleOpenRenewConfirm=async function(customer,triggerButton){if(window.__renewConfirmLoading)return;const selected=customer||{},id=String(selected.id||'').trim();if(!id){alert('Customer ID is missing.');return;}const modal=document.getElementById('customerRenewConfirmModal'),submit=document.getElementById('renewConfirmSubmit');if(!modal||!submit||!window.bootstrap?.Modal){alert('Renewal confirmation is unavailable. Please refresh the page.');return;}const state={id,username:String(selected.username||id),name:String(selected.name||selected.username||'Customer'),price:Number(selected.price||0),expiry:String(selected.expiry||''),cycle:'monthly',duration:null,button:triggerButton||null,ready:false};window.__renewConfirmState=state;document.getElementById('renewConfirmName').textContent=state.name;document.getElementById('renewConfirmUsername').textContent=state.username;document.getElementById('renewConfirmRate').textContent=state.price>0?'৳ '+state.price.toFixed(2):'Loading…';document.getElementById('renewConfirmExpiry').textContent=renewalDateLabel(previewRenewalExpiry(state.expiry,'monthly'));document.getElementById('renewConfirmStatus').textContent='Loading current package and billing details…';submit.disabled=true;submit.innerHTML='<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Loading…';window.bootstrap.Modal.getOrCreateInstance(modal).show();window.__renewConfirmLoading=true;try{const details=await jsonFetch('/api/customers/'+encodeURIComponent(id)+'/profile'),c=details.customer||{},pkg=details.package||{};state.name=String(c.fullName||c.full_name||c.name||c.username||state.name);state.username=String(c.username||c.pppoeUsername||c.pppoe_username||state.username);state.price=Number(pkg.price??c.monthly_bill??c.monthlyBill??state.price);state.expiry=String(c.expirationDate||c.expiration_date||c.expiry_date||c.billing_expiry_date||state.expiry);state.cycle=String(c.billingCycle||c.billing_cycle||'monthly');state.duration=c.billingDurationDays??c.billing_duration_days??null;if(!Number.isFinite(state.price)||state.price<=0)throw new Error('Package rate is unavailable for this customer.');document.getElementById('renewConfirmName').textContent=state.name;document.getElementById('renewConfirmUsername').textContent=state.username;document.getElementById('renewConfirmRate').textContent='৳ '+state.price.toFixed(2);document.getElementById('renewConfirmExpiry').textContent=renewalDateLabel(previewRenewalExpiry(state.expiry,state.cycle,state.duration));document.getElementById('renewConfirmStatus').textContent='This will record a cash payment and renew the current package for one billing period.';state.ready=true;submit.disabled=false;submit.innerHTML='<i class="bi bi-check2-circle me-1"></i>Confirm Renewal';}catch(error){document.getElementById('renewConfirmStatus').textContent=error.message||'Unable to load renewal details.';submit.disabled=true;submit.innerHTML='<i class="bi bi-exclamation-circle me-1"></i>Unavailable';}finally{window.__renewConfirmLoading=false;}};
        document.addEventListener('DOMContentLoaded',function bindRenewConfirmation(){const modal=document.getElementById('customerRenewConfirmModal'),submit=document.getElementById('renewConfirmSubmit');if(!modal||!submit)return;submit.addEventListener('click',async function(){const state=window.__renewConfirmState;if(!state||!state.ready||submit.disabled)return;const run=async()=>{const ok=await quickRenewCustomer(state.id,state.price,{skipConfirm:true,button:state.button});if(ok){window.bootstrap.Modal.getInstance(modal)?.hide();state.ready=false;}return ok;};if(window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(submit,run,{busyLabel:'Renewing…'});else await run();});modal.addEventListener('hidden.bs.modal',function(){window.__renewConfirmState=null;window.__renewConfirmLoading=false;});});

        async function quickRenewCustomer(customerId, packagePrice, options) {
            const opts=options||{},id=String(customerId||'').trim();if(!id)return false;
            let price=Number(packagePrice||0),name='Customer';
            const localUser=currentCustomerUsers.find(function(u){return String(u.customer_id||u.id||'')===id;});
            name=String(localUser?.full_name||localUser?.fullName||localUser?.name||localUser?.username||name);
            if(!Number.isFinite(price)||price<=0){try{const details=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/profile');price=Number(details.package?.price||details.customer?.monthly_bill||0);name=String(details.customer?.fullName||details.customer?.full_name||details.customer?.name||details.customer?.username||name);}catch(error){alert(error.message||'Unable to load customer package price.');return false;}}
            if(!Number.isFinite(price)||price<=0){alert('Package price is unavailable.');return false;}
            if(!opts.skipConfirm&&!confirm('Renew '+name+' for 1 Month (৳'+price.toFixed(2)+')?'))return false;
            const row=Array.from(document.querySelectorAll('#customerFilterBody tr[data-customer-row]')).find(function(el){return String(el.dataset.id||'')===id;});
            const button=opts.button||row?.querySelector('.action-renew-btn, .mc-pay');
            const run=async()=>{
                try{const data=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({amount:price,paymentMethod:'CASH',trxId:'CASH-RENEW-'+Date.now()}),timeout:120000});await refreshCustomerSection();if(typeof showCustomerActionToast==='function')showCustomerActionToast(data.message||'Customer renewed successfully.');else alert(data.message||'Customer renewed successfully.');return true;}
                catch(error){alert(error.message||'Unable to renew customer.');return false;}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction){const res=await window.FazDirtySave.runAction(button,run,{busyLabel:'Renewing…'});return Boolean(res);}
            return run();
        }

        try {
            window.openCustomerEditModal=openCustomerEditModal;
        window.openCustomerEditForm=openCustomerEditForm;
            window.deleteCustomer=deleteCustomer;
            window.quickRenewCustomer=quickRenewCustomer;
        } catch (actionInitError) {
            console.error('[Customer Actions] Initialization failed:', actionInitError);
        }

        try {
        window.deleteCustomer=deleteCustomer;
        window.quickRenewCustomer=quickRenewCustomer;

        if(!window.__customerActionDelegationBound){
            document.addEventListener('click',async function(event){
                const profileLink=event.target.closest('.customer-profile-link');
                const editBtn=event.target.closest('.action-edit-btn');
                const paidBtn=event.target.closest('.action-paid-btn');
                const viewBtn=event.target.closest('.action-view-btn');
                if(editBtn){
                    event.preventDefault();
                    event.stopPropagation();
                    const customerId=String(editBtn.dataset.id||'').trim();
                    const username=String(editBtn.dataset.username||'').trim();
                    if(editBtn.disabled)return;
                    if(typeof window.openCustomerEditModal==='function'&&(customerId||username)){
                        window.openCustomerEditModal(customerId,username);
                    }else if(username){
                        window.openCustomerProfile(username);
                    }else{
                        alert('Customer ID or PPPoE username is missing.');
                    }
                    return;
                }
                const username=String((profileLink||paidBtn||viewBtn)?.dataset?.username||'').trim();
                if(!username)return;
                if(profileLink){
                    // Customer 360 is a dedicated page, not the missing editCustomerModal.
                    // Follow the standard server route so the browser requests /admin/customers/:username.
                    event.preventDefault();
                    if(window.FazAdminReturn)window.FazAdminReturn.saveCurrent();
                    window.location.href=profileLink.href;
                    return;
                }
                if(paidBtn){
                    event.preventDefault();
                    event.stopPropagation();
                    if(String(paidBtn.dataset.status||'').toLowerCase()==='paid')return;
                    if(!confirm('Mark "'+username+'" as paid for the current billing cycle?'))return;
                    const prevHtml=paidBtn.innerHTML;
                    let marked=false;
                    const run=async()=>{
                        try{
                            const data=window.assertJsonOk(await jsonFetch('/api/customers/mark-paid',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));
                            marked=true;
                            paidBtn.innerHTML='Paid';paidBtn.dataset.status='Paid';paidBtn.title='Already paid for current cycle';
                            paidBtn.classList.remove('btn-danger','btn-outline-success');paidBtn.classList.add('btn-success','text-white');
                            const billingBadge=paidBtn.closest('tr')?.querySelector('.customer-billing-badge');
                            if(billingBadge){billingBadge.className='badge bg-success-subtle text-success border customer-billing-badge ms-1';billingBadge.textContent='Paid';}
                            if(data.message)console.info(data.message);
                        }catch(error){alert(error.message||'Unable to mark bill as paid.');}
                    };
                    if(window.FazDirtySave&&window.FazDirtySave.runAction){
                        await window.FazDirtySave.runAction(paidBtn,run,{busyLabel:'Saving…',keepHtmlOnSuccess:true});
                        if(!marked&&paidBtn.isConnected&&paidBtn.dataset.status!=='Paid')paidBtn.innerHTML=prevHtml;
                    }else await run();
                    return;
                }
                if(viewBtn){event.preventDefault();viewCustomerDetails(encodeURIComponent(username));}
            });
            window.__customerActionDelegationBound=true;
        }
        } catch (actionBindingError) {
            console.error('[Customer Actions] Event binding failed:', actionBindingError);
        }

        function customerBillingCounts(users) {
            return (users || []).reduce(function(counts, user) {
                const status = String(user?.billing_status || 'unpaid').toLowerCase();
                if (status === 'paid') counts.paid++; else if (status === 'due') counts.due++; else counts.unpaid++;
                if (customerStatus(user).online) counts.online++; else counts.offline++;
                counts.all++; return counts;
            }, {all:0,paid:0,due:0,unpaid:0,offline:0,online:0});
        }

        function setCustomerBillingFilter(status, button) {
            const wanted = String(status || 'all').toLowerCase();
            document.querySelectorAll('#customerBillingTabs button[data-billing-filter]').forEach(function(btn) {
                const active = btn.getAttribute('data-billing-filter') === wanted;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            // One combined filtering path prevents search from revealing rows excluded by the tab.
            filterCustomerRows(document.getElementById('customerLiveSearch')?.value || '');
        }
        function exportAllCustomersCsv() {
            const users = Array.isArray(window.cachedCustomers) ? window.cachedCustomers : currentCustomerUsers;
            if (!Array.isArray(users) || !users.length) {
                alert('There are no customer records to export.');
                return;
            }
            const columns = [
                ['Customer Name', user => parseCustomerMetadata(user).displayName || user.full_name || user.name || ''],
                ['Phone', user => parseCustomerMetadata(user).displayPhone || user.phone || ''],
                ['PPPoE Username', user => user.username || ''],
                ['Package / Profile', user => user.package_name || user.profile || ''],
                ['IP Address', user => user.session_ip || user.remote_address || user.remoteAddress || ''],
                ['MAC / Caller ID', user => user.session_caller_id || user.caller_id || user.mac || user.router_mac || ''],
                ['Status', user => String(user.billing_status || 'unpaid')],
                ['Validity Date', user => user.expiry_date || user.expiration_date || '']
            ];
            const csvCell = value => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
            const csv = [columns.map(column => csvCell(column[0])).join(',')].concat(
                users.map(user => columns.map(column => csvCell(column[1](user))).join(','))
            ).join('\r\n');
            const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'faz-network-customers-' + new Date().toISOString().slice(0, 10) + '.csv';
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
        }

        // ---- P0-4 Customer CSV Import Wizard (4 steps) ----
        const CUSTOMER_IMPORT_FIELDS = [
            ['fullName', 'Customer Name', ['customer name', 'name', 'full name', 'fullname']],
            ['phone', 'Phone', ['phone', 'mobile', 'phone number', 'contact']],
            ['username', 'PPPoE Username', ['pppoe username', 'username', 'user name', 'user id', 'userid']],
            ['password', 'PPPoE Password', ['pppoe password', 'password', 'pass']],
            ['package', 'Package', ['package', 'package name', 'profile', 'plan']],
            ['pop', 'POP', ['pop', 'pop name']],
            ['connectionDate', 'Connection Date', ['connection date', 'activation date', 'start date', 'join date']],
            ['expirationDate', 'Expiry Date', ['expiry date', 'expiration date', 'expire date', 'validity date', 'validity']],
            ['email', 'Email', ['email', 'e-mail']],
            ['address', 'Address', ['address', 'installation address']],
            ['areaZone', 'Area', ['area', 'area zone', 'zone']],
            ['nid', 'NID', ['nid', 'national id']],
            ['remarks', 'Remarks', ['remarks', 'note', 'notes', 'comment']]
        ];
        let customerImportState = { headers: [], rows: [], mapping: {}, validation: null };

        function customerImportT(key, fallback) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const dict = (translations && (translations[lang] || translations.en)) || {};
            return dict[key] || fallback;
        }

        // Minimal RFC-4180 CSV parser: quoted cells, escaped quotes, CRLF.
        function parseCustomerImportCsv(text) {
            const rows = [];
            let row = [], cell = '', inQuotes = false;
            const src = String(text || '').replace(/^﻿/, '');
            for (let i = 0; i < src.length; i++) {
                const ch = src[i];
                if (inQuotes) {
                    if (ch === '"') {
                        if (src[i + 1] === '"') { cell += '"'; i++; }
                        else inQuotes = false;
                    } else cell += ch;
                } else if (ch === '"') inQuotes = true;
                else if (ch === ',') { row.push(cell); cell = ''; }
                else if (ch === '\n' || ch === '\r') {
                    if (ch === '\r' && src[i + 1] === '\n') i++;
                    row.push(cell); cell = '';
                    if (row.some(c => String(c).trim() !== '')) rows.push(row);
                    row = [];
                } else cell += ch;
            }
            row.push(cell);
            if (row.some(c => String(c).trim() !== '')) rows.push(row);
            return rows;
        }

        function openCustomerImportWizard() {
            let modal = document.getElementById('customerImportModal');
            if (!modal) {
                modal = document.createElement('div');
                modal.className = 'modal fade';
                modal.id = 'customerImportModal';
                modal.tabIndex = -1;
                modal.innerHTML = '<div class="modal-dialog modal-dialog-centered modal-xl modal-dialog-scrollable"><div class="modal-content">' +
                    '<div class="modal-header"><h5 class="modal-title fw-bold">' + escapeHtml(customerImportT('customer_import_title', 'Import Customers (CSV)')) + '</h5>' +
                    '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
                    '<div class="modal-body" id="customerImportBody"></div>' +
                    '<div class="modal-footer" id="customerImportFooter"></div></div></div>';
                document.body.appendChild(modal);
            }
            customerImportState = { headers: [], rows: [], mapping: {}, validation: null };
            renderCustomerImportStep(1);
            (bootstrap.Modal.getInstance(modal) || new bootstrap.Modal(modal)).show();
        }

        function renderCustomerImportStep(step) {
            const body = document.getElementById('customerImportBody');
            const footer = document.getElementById('customerImportFooter');
            if (!body || !footer) return;
            const t = customerImportT;
            const steps = [t('customer_import_step_upload', 'Upload'), t('customer_import_step_mapping', 'Column Mapping'), t('customer_import_step_preview', 'Validation Preview'), t('customer_import_step_done', 'Result')];
            const stepper = '<div class="d-flex flex-wrap gap-2 mb-3">' + steps.map((label, i) =>
                '<span class="badge ' + (i + 1 === step ? 'text-bg-primary' : 'text-bg-secondary') + '">' + (i + 1) + '. ' + escapeHtml(label) + '</span>').join('') + '</div>';

            if (step === 1) {
                body.innerHTML = stepper +
                    '<p class="text-muted">' + escapeHtml(t('customer_import_csv_only', 'CSV files only. XLSX is not supported yet — save the sheet as CSV first.')) + '</p>' +
                    '<div class="mb-3"><a class="btn btn-outline-secondary btn-sm" href="/api/customers/import/template"><i class="bi bi-download me-1"></i>' + escapeHtml(t('customer_import_template', 'Download sample template')) + '</a></div>' +
                    '<input type="file" id="customerImportWizardFile" class="form-control" accept=".csv,text/csv">' +
                    '<div id="customerImportFileError" class="alert alert-warning py-2 mt-3 d-none" role="alert"></div>';
                footer.innerHTML = '<button type="button" class="btn btn-light border" data-bs-dismiss="modal">' + escapeHtml(t('cancel', 'Cancel')) + '</button>' +
                    '<button type="button" class="btn btn-primary" id="customerImportNext1">' + escapeHtml(t('customer_import_next', 'Next')) + '</button>';
                document.getElementById('customerImportNext1').onclick = async () => {
                    const input = document.getElementById('customerImportWizardFile');
                    const file = input && input.files && input.files[0];
                    if (!file) { const e = document.getElementById('customerImportFileError'); if (e) { e.textContent = t('customer_import_choose_file', 'Choose a CSV file first.'); e.classList.remove('d-none'); } input && input.focus(); return; }
                    const parsed = parseCustomerImportCsv(await file.text());
                    if (parsed.length < 2) { alert(t('customer_import_empty', 'The CSV has no data rows.')); return; }
                    customerImportState.headers = parsed[0].map(h => String(h).trim());
                    customerImportState.rows = parsed.slice(1);
                    customerImportState.mapping = {};
                    CUSTOMER_IMPORT_FIELDS.forEach(([field, , aliases]) => {
                        const idx = customerImportState.headers.findIndex(h => aliases.includes(h.toLowerCase()));
                        if (idx >= 0) customerImportState.mapping[field] = idx;
                    });
                    renderCustomerImportStep(2);
                };
            } else if (step === 2) {
                const options = selected => '<option value="-1">—</option>' + customerImportState.headers.map((h, i) =>
                    '<option value="' + i + '"' + (selected === i ? ' selected' : '') + '>' + escapeHtml(h) + '</option>').join('');
                body.innerHTML = stepper + '<div class="row g-3">' + CUSTOMER_IMPORT_FIELDS.map(([field, label]) =>
                    '<div class="col-md-4"><label class="form-label">' + escapeHtml(label) + '</label>' +
                    '<select class="form-select customer-import-map" data-field="' + field + '">' + options(customerImportState.mapping[field]) + '</select></div>').join('') + '</div>' +
                    '<p class="text-muted mt-3 mb-0">' + customerImportState.rows.length + ' ' + escapeHtml(t('customer_import_rows_found', 'rows found')) + '</p>';
                footer.innerHTML = '<button type="button" class="btn btn-light border" id="customerImportBack2">' + escapeHtml(t('customer_import_back', 'Back')) + '</button>' +
                    '<button type="button" class="btn btn-primary" id="customerImportNext2">' + escapeHtml(t('customer_import_validate', 'Validate')) + '</button>';
                document.getElementById('customerImportBack2').onclick = () => renderCustomerImportStep(1);
                const next2Btn = document.getElementById('customerImportNext2');
                if (next2Btn) next2Btn.onclick = async () => {
                    const run = async () => {
                        document.querySelectorAll('.customer-import-map').forEach(sel => {
                            const idx = Number(sel.value);
                            if (idx >= 0) customerImportState.mapping[sel.dataset.field] = idx;
                            else delete customerImportState.mapping[sel.dataset.field];
                        });
                        try {
                            const data = await window.jsonFetchStrict('/api/customers/import/dry-run', { method: 'POST', timeout: 120000, body: JSON.stringify({ rows: customerImportMappedRows() }) });
                            customerImportState.validation = data;
                            renderCustomerImportStep(3);
                        } catch (err) {
                            alert(err.message || 'Validation failed.');
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(next2Btn, run, { busyLabel: 'Validating…' });
                    else await run();
                };
            } else if (step === 3) {
                const v = customerImportState.validation || { rows: [], validCount: 0, errorCount: 0 };
                const shown = v.rows.slice(0, 200);
                body.innerHTML = stepper +
                    '<div class="alert alert-info py-2">' + escapeHtml(t('customer_import_valid', 'Valid')) + ': <strong>' + v.validCount + '</strong> · ' +
                    escapeHtml(t('customer_import_errors', 'Errors')) + ': <strong>' + v.errorCount + '</strong></div>' +
                    '<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>#</th><th>' + escapeHtml(t('customer_import_col_name', 'Name')) + '</th><th>' + escapeHtml(t('customer_import_col_phone', 'Phone')) + '</th><th>' + escapeHtml(t('customer_import_col_username', 'Username')) + '</th><th>' + escapeHtml(t('customer_import_col_package', 'Package')) + '</th><th>' + escapeHtml(t('customer_import_col_status', 'Status')) + '</th></tr></thead><tbody>' +
                    shown.map(r => '<tr><td>' + r.row + '</td><td>' + escapeHtml(r.fullName) + '</td><td>' + escapeHtml(r.phone) + '</td><td>' + escapeHtml(r.username) + '</td><td>' + escapeHtml(r.package) + '</td><td>' +
                        (r.valid ? '<span class="badge text-bg-success">OK</span>' : '<span class="badge text-bg-danger">' + escapeHtml(r.errors.join(', ')) + '</span>') + '</td></tr>').join('') +
                    '</tbody></table></div>' +
                    (v.errorCount ? '<button type="button" class="btn btn-outline-danger btn-sm" id="customerImportErrorCsv"><i class="bi bi-download me-1"></i>' + escapeHtml(t('customer_import_error_csv', 'Download error CSV')) + '</button>' : '');
                footer.innerHTML = '<button type="button" class="btn btn-light border" id="customerImportBack3">' + escapeHtml(t('customer_import_back', 'Back')) + '</button>' +
                    '<button type="button" class="btn btn-success" id="customerImportCommit"' + (v.validCount ? '' : ' disabled') + '>' + escapeHtml(t('customer_import_commit', 'Import valid rows')) + ' (' + v.validCount + ')</button>';
                document.getElementById('customerImportBack3').onclick = () => renderCustomerImportStep(2);
                const errorBtn = document.getElementById('customerImportErrorCsv');
                if (errorBtn) errorBtn.onclick = downloadCustomerImportErrors;
                const commitBtn = document.getElementById('customerImportCommit');
                if (commitBtn) commitBtn.onclick = async () => {
                    const run = async () => {
                        try {
                            const data = await window.jsonFetchStrict('/api/customers/import/commit', { method: 'POST', timeout: 120000, body: JSON.stringify({ rows: customerImportMappedRows() }) });
                            customerImportState.result = data;
                            renderCustomerImportStep(4);
                        } catch (err) {
                            alert(err.message || 'Import failed.');
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(commitBtn, run, { busyLabel: 'Importing…' });
                    else await run();
                };
            } else {
                const r = customerImportState.result || {};
                body.innerHTML = stepper + '<div class="alert alert-success">' +
                    escapeHtml(t('customer_import_inserted', 'Imported')) + ': <strong>' + (r.inserted || 0) + '</strong> · ' +
                    escapeHtml(t('customer_import_skipped', 'Skipped (errors/conflicts)')) + ': <strong>' + ((r.errorCount || 0) + (r.skippedConflicts || 0)) + '</strong></div>' +
                    '<p class="text-muted mb-0">' + escapeHtml(t('customer_import_unverified_note', 'Imported customers are unverified and pending router provisioning. Use Sync from Panel to push them to MikroTik.')) + '</p>';
                footer.innerHTML = '<button type="button" class="btn btn-primary" data-bs-dismiss="modal">' + escapeHtml(t('customer_import_close', 'Close')) + '</button>';
                if (typeof refreshCustomerSection === 'function') refreshCustomerSection();
            }
        }

        function customerImportMappedRows() {
            return customerImportState.rows.map(cells => {
                const row = {};
                CUSTOMER_IMPORT_FIELDS.forEach(([field]) => {
                    const idx = customerImportState.mapping[field];
                    row[field] = idx == null ? '' : String(cells[idx] == null ? '' : cells[idx]).trim();
                });
                return row;
            });
        }

        function downloadCustomerImportErrors() {
            const v = customerImportState.validation || { rows: [] };
            const cell = value => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
            const lines = [['Row', 'Name', 'Phone', 'Username', 'Package', 'POP', 'Errors'].map(cell).join(',')];
            v.rows.filter(r => !r.valid).forEach(r => lines.push([r.row, r.fullName, r.phone, r.username, r.package, r.pop, r.errors.join('; ')].map(cell).join(',')));
            const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'customer-import-errors.csv';
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
        }

        function handleCustomerImportSelection(input) {
            if (input) input.value = '';
            openCustomerImportWizard();
        }

        function renderCustomerTable(users) {
            const sourceUsers = Array.isArray(users) ? users : [];
            const deletedIds = window.__deletedCustomerIds instanceof Set ? window.__deletedCustomerIds : new Set();
            const deletedUsernames = window.__deletedCustomerUsernames instanceof Set ? window.__deletedCustomerUsernames : new Set();
            const visibleUsers = sourceUsers.filter(function(user) {
                const id = String(user?.customer_id || user?.id || '').trim();
                const username = String(user?.username || '').trim().toLowerCase();
                return !deletedIds.has(id) && !deletedUsernames.has(username);
            });
            currentCustomerUsers = visibleUsers;
            window.cachedCustomers = visibleUsers.slice();
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const counts=customerBillingCounts(visibleUsers);
            const content = document.getElementById('view-customer-filter');
            if (!content) return;
            content.innerHTML = `
                    <div class="card card-custom">
                        <div class="card-custom-header customer-enterprise-header">
                            <div class="customer-header-left">
                                <i class="bi bi-people text-success fs-5"></i>
                                <span class="fw-bold" data-key="customer_table">${escapeHtml(t.customer_table)}</span>
                                <span class="customer-count-pill">${visibleUsers.length}</span>
                                <span class="customer-router-pill"><i class="bi bi-circle-fill"></i><span data-key="router_live">${escapeHtml(t.router_live)}</span></span>
                            </div>
                            <div class="customer-header-right">
                                <div class="customer-search-wrap customer-toolbar-search">
                                    <div class="input-group">
                                        <span class="input-group-text bg-white border-end-0"><i class="bi bi-search text-secondary"></i></span>
                                        <input id="customerLiveSearch" name="customer-filter-query" type="search" value="" readonly autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other" autocapitalize="none" spellcheck="false" class="form-control border-start-0 ps-0" placeholder="${escapeHtml(t.search_customers)}" data-placeholder-key="search_customers" oninput="scheduleCustomerSearch(this.value)" aria-label="Search by customer name, phone, PPPoE username or IP">
                                    </div>
                                </div>
                                <div class="customer-toolbar-actions">
                                    <a href="/admin/reports/usage?type=pppoe" class="btn btn-outline-success btn-sm" title="PPPoE data usage report"><i class="bi bi-graph-up-arrow me-1"></i><span data-key="usage_report">Usage Report</span></a>
                                    <button type="button" class="btn btn-outline-primary btn-sm" onclick="openCustomerImportWizard()" title="Import customers from CSV"><i class="bi bi-upload me-1"></i>Import</button>
                                    <input id="customerImportFile" type="file" accept=".csv,text/csv" hidden onchange="handleCustomerImportSelection(this)">
                                    <button type="button" class="btn btn-outline-secondary btn-sm" onclick="exportAllCustomersCsv()" title="Export customer records to CSV"><i class="bi bi-download me-1"></i>Export</button>
                                    <button type="button" class="btn btn-success btn-add-customer" onclick="showAddCustomerForm()"><i class="bi bi-plus-lg me-1"></i>Add Customer</button>
                                    <button type="button" class="btn btn-success btn-sm" title="Push current Billing Panel customers: update existing PPPoE secrets and create missing ones." onclick="syncPanelCustomersToMikroTik(this)"><i class="bi bi-cloud-arrow-up me-1"></i>Sync from Panel</button>
                                    <button type="button" class="btn btn-outline-success btn-sm" onclick="refreshCustomerSection()" title="Refresh customer records" aria-label="Refresh customer records"><i class="bi bi-arrow-clockwise"></i></button>
                                </div>
                            </div>
                        </div>
                        <div id="customerBillingTabs" class="customer-filter-tabs px-3 pt-3 d-flex flex-wrap gap-2">
                            <button type="button" class="btn btn-sm btn-outline-secondary active" data-billing-filter="all" aria-pressed="true" onclick="setCustomerBillingFilter('all',this)">All Customers (<span>${counts.all}</span>)</button>
                            <button type="button" class="btn btn-sm btn-outline-success" data-billing-filter="paid" aria-pressed="false" onclick="setCustomerBillingFilter('paid',this)">Paid / Active (<span>${counts.paid}</span>)</button>
                            <button type="button" class="btn btn-sm btn-outline-warning" data-billing-filter="due" aria-pressed="false" onclick="setCustomerBillingFilter('due',this)">Due Soon (<span>${counts.due}</span>)</button>
                            <button type="button" class="btn btn-sm btn-outline-danger" data-billing-filter="unpaid" aria-pressed="false" onclick="setCustomerBillingFilter('unpaid',this)">Unpaid / Expired (<span>${counts.unpaid}</span>)</button>
                            <button type="button" class="btn btn-sm btn-outline-secondary customer-offline-filter" data-billing-filter="offline" aria-pressed="false" onclick="setCustomerBillingFilter('offline',this)">Offline <span class="customer-filter-count customer-filter-count-offline">${counts.offline}</span></button>
                            <button type="button" class="btn btn-sm btn-outline-success customer-online-filter" data-billing-filter="online" aria-pressed="false" onclick="setCustomerBillingFilter('online',this)">Online <span class="customer-filter-count customer-filter-count-online">${counts.online}</span></button>
                            <div class="d-flex flex-wrap gap-2 ms-md-auto px-3 pb-2 pb-md-0" role="group" aria-label="Filter customers by POP and zone">
                <select id="customerPopFilter" class="form-select form-select-sm" style="min-width:170px;max-width:240px" aria-label="Filter by assigned POP"><option value="">All POPs</option>
                                    ${(Array.isArray(customerFilterPopOptions)&&customerFilterPopOptions.length?customerFilterPopOptions.map(pop=>[String(pop.id),String(pop.name||('POP #'+pop.id))]):Array.from(new Map(visibleUsers.filter(user=>user.pop_id!=null&&user.pop_name).map(user=>[String(user.pop_id),String(user.pop_name)])).entries())).sort((x,y)=>x[1].localeCompare(y[1])).map(([id,label])=>'<option value="'+escapeHtml(id)+'">'+escapeHtml(label)+'</option>').join('')}
                                </select>
                <select id="customerZoneFilter" class="form-select form-select-sm" style="min-width:160px;max-width:220px" aria-label="Filter by assigned Zone"><option value="">All Zones</option>
                                    ${(Array.isArray(customerZoneOptions)&&customerZoneOptions.length?customerZoneOptions.filter(z=>z.is_active!==false).map(z=>[String(z.id),String(z.name||('Zone #'+z.id))]):Array.from(new Map(visibleUsers.filter(user=>user.zone_id!=null&&user.zone_name).map(user=>[String(user.zone_id),String(user.zone_name)])).entries())).sort((x,y)=>x[1].localeCompare(y[1])).map(([id,label])=>'<option value="'+escapeHtml(id)+'">'+escapeHtml(label)+'</option>').join('')}
                                </select>
                            </div>
                        </div>
                        <div class="card-body p-0 mt-2 table-responsive">
                            <table class="table table-hover mb-0 customer-live-table">
                                <thead class="table-light">
                                    <tr>
                                        <th class="ps-3">#</th>
                                        <th>Customer</th>
                                        <th>POP</th>
                                        <th>Reseller</th>
                                        <th>PPPoE Username</th>
                                        <th>Package / Profile</th>
                                        <th>Connection</th>
                                        <th>Status</th>
                                        <th>Validity</th>
                                        <th class="text-end pe-3">Actions</th>
                                    </tr>
                                </thead>
                                <tbody id="customerFilterBody">
                                    ${visibleUsers.length ? visibleUsers.map((user, index) => customerRowHtml(user, index + 1, t)).join('') : `<tr><td colspan="10" class="text-center py-5 text-muted" data-key="no_customers">${escapeHtml(t.no_customers)}</td></tr>`}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </section>`;
            // Keep this dynamically rendered filter read-only until a real user focuses it.
            // Browser autofill/password managers can ignore autocomplete hints; readonly prevents
            // them from injecting a saved login such as "admin" during initial render.
            // Preserve search only when the URL explicitly contains ?search=...
            const customerSearchInput = content.querySelector('#customerLiveSearch');
            if (customerSearchInput) {
                const params = new URLSearchParams(window.location.search);
                const hasExplicitSearch = params.has('search');
                customerSearchInput.value = hasExplicitSearch ? String(params.get('search') || '') : '';
                const popFilter = document.getElementById('customerPopFilter');
                if (popFilter && params.has('pop')) popFilter.value = String(params.get('pop') || '');
                const wantedStatus = String(params.get('status') || 'all').toLowerCase();
                document.querySelectorAll('#customerBillingTabs button[data-billing-filter]').forEach(function(btn) {
                    const active = btn.getAttribute('data-billing-filter') === wantedStatus;
                    btn.classList.toggle('active', active);
                    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
                });
                filterCustomerRows(customerSearchInput.value);
                // One-time scroll restore after returning from a standalone
                // page; consumed here so fresh menu clicks start at the top.
                if (window.FazAdminReturn) {
                    const restoreState = window.FazAdminReturn.consumeRestoreState(window.sessionStorage, window.location);
                    if (restoreState) {
                        const y = Math.max(0, Number(restoreState.scrollY) || 0);
                        requestAnimationFrame(() => window.scrollTo(0, y));
                        setTimeout(() => window.scrollTo(0, y), 250);
                    }
                }

                const enableCustomerSearch = () => {
                    if (customerSearchInput.readOnly) {
                        if (!hasExplicitSearch) {
                            customerSearchInput.value = '';
                            filterCustomerRows('');
                        }
                        customerSearchInput.readOnly = false;
                    }
                };
                customerSearchInput.addEventListener('pointerdown', enableCustomerSearch, { once: true });
                customerSearchInput.addEventListener('keydown', event => {
                    if (!event.ctrlKey && !event.metaKey && (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')) enableCustomerSearch();
                });
            }
            document.getElementById('customerPopFilter')?.addEventListener('change',()=>filterCustomerRows(document.getElementById('customerLiveSearch')?.value||''));
            document.getElementById('customerZoneFilter')?.addEventListener('change',()=>filterCustomerRows(document.getElementById('customerLiveSearch')?.value||''));
            updateLanguage(lang);
        }

        function customerRowHtml(user, index, t) {
            const serial = Number(index) || 1;
            const networkStatus = customerStatus(user);
            const metadata = parseCustomerMetadata(user);
            const billingStatus = String(user?.billing_status || 'unpaid').toLowerCase();
            const billingLabel = String(user?.billing_label || 'Unpaid / Expired');
            const ip = user.session_ip || user.remote_address || user.remoteAddress || '-';
            const caller = user.session_caller_id || user.caller_id || '-';
            const expiryRaw = String(user?.expiry_date || user?.expiration_date || '').trim();
            const displayExp = formatDhakaExpiration(expiryRaw, metadata.rawComment);
            const expiryDateMatch = expiryRaw.match(/^\d{4}-\d{2}-\d{2}$/);
            let validityLabel = displayExp.replace(/^EXP:\s*/i, '');
            let daysLabel = '';
            let daysClass = 'days-positive';
            if (expiryDateMatch) {
                const todayDhaka = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
                const todayStart = new Date(todayDhaka + 'T00:00:00+06:00');
                const expiryEnd = new Date(expiryRaw + 'T23:59:59+06:00');
                const diffDays = Math.ceil((expiryEnd.getTime() - todayStart.getTime()) / 86400000);
                validityLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(expiryRaw + 'T00:00:00+06:00'));
                if (diffDays < 0) { daysLabel = 'Expired'; daysClass = 'days-expired'; }
                else if (diffDays === 0) { daysLabel = 'Expires today'; daysClass = 'days-today'; }
                else { daysLabel = diffDays + ' day' + (diffDays === 1 ? '' : 's') + ' left'; }
            }
            const initials = metadata.displayName.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part.charAt(0).toUpperCase()).join('') || 'CU';
            const photoUrl = String(user?.photo_url || '').trim();
            const isVerified = Boolean(user?.phone_verified_at);
            const avatarImg = photoUrl ? '<img src="' + escapeHtml(photoUrl) + '" alt="' + escapeHtml(metadata.displayName || 'Customer') + '" loading="lazy" style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block" onerror="this.style.display=\'none\';if(this.nextElementSibling)this.nextElementSibling.style.display=\'\';">' : '';
            const verifiedBadge = isVerified ? ' <span class="badge badge-verified" title="Verified"><i class="bi bi-patch-check-fill" aria-hidden="true"></i>Verified</span>' : ' <span class="customer-unverified-badge" title="Unverified"><i class="bi bi-patch-exclamation" aria-hidden="true"></i><span class="customer-unverified-label">Unverified</span></span>';
            const walletBalance=Number(user?.wallet_balance||0);
            const walletBadge=walletBalance>0?' <span class="badge text-bg-success-subtle border border-success-subtle text-success-emphasis" title="Wallet balance">৳'+walletBalance.toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2})+'</span>':'';
            const sessionMeta = networkStatus.online ? '<div class="customer-session text-success"><i class="bi bi-broadcast"></i> ' + escapeHtml(t.uptime) + ': ' + escapeHtml(user.session_uptime || '-') + '</div>' : '';
            const routerStatusBadge = '<br><span class="customer-status-badge ' + (networkStatus.online ? 'status-paid' : 'status-unpaid') + '"><i class="bi ' + (networkStatus.online ? 'bi-wifi' : 'bi-wifi-off') + '"></i>' + (networkStatus.online ? 'Router Online' : 'Router Offline') + '</span>';
            const isExpired = billingStatus === 'expired' || networkStatus.key === 'expired_status';
            const statusLabel = isExpired ? 'Expired' : 'Active';
            const statusClass = isExpired ? 'status-expired' : 'status-paid';
            const customerId = user.customer_id || user.id || '';
            const popId=user.pop_id==null?'':String(user.pop_id),zoneId=user.zone_id==null?'':String(user.zone_id),resellerId=user.reseller_id==null?'':String(user.reseller_id);
            const popName=String(user.pop_name||'Unassigned POP'),zoneName=String(user.zone_name||''),resellerName=String(user.reseller_name||'Direct / No reseller');
            const zoneBadgeHtml=zoneName?' <span class="badge rounded-pill text-bg-warning-subtle border border-warning-subtle text-warning-emphasis mt-1"><i class="bi bi-geo-alt me-1"></i>'+escapeHtml(zoneName)+'</span>':'';
            const networkBadges='<div class="d-flex flex-wrap gap-1 mt-2"><span class="badge rounded-pill text-bg-success-subtle border border-success-subtle text-success-emphasis"><i class="bi bi-diagram-3 me-1"></i>'+escapeHtml(popName)+'</span>'+(zoneName?'<span class="badge rounded-pill text-bg-warning-subtle border border-warning-subtle text-warning-emphasis"><i class="bi bi-geo-alt me-1"></i>'+escapeHtml(zoneName)+'</span>':'')+'<span class="badge rounded-pill text-bg-primary-subtle border border-primary-subtle text-primary-emphasis"><i class="bi bi-person-check me-1"></i>'+escapeHtml(resellerName)+'</span></div>';
            return '<tr data-search="' + escapeHtml([metadata.displayName, metadata.displayPhone, user.username || '', ip, caller, user.package_name || user.profile || '',popName,zoneName,resellerName].join(' ')) + '" data-customer-row data-customer-id="' + escapeHtml(customerId) + '" data-billing-status="' + escapeHtml(billingStatus === 'expired' ? 'unpaid' : billingStatus) + '" data-online="' + (networkStatus.online ? 'true' : 'false') + '" data-pop-id="'+escapeHtml(popId)+'" data-zone-id="'+escapeHtml(zoneId)+'" data-reseller-id="'+escapeHtml(resellerId)+'" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' +
                '<td class="ps-3 px-4 py-4 customer-serial-cell"><span class="customer-serial">#' + String(serial).padStart(2, '0') + '</span></td>' +
                '<td class="customer-identity-cell px-4 py-4"><div class="d-flex align-items-center gap-2"><span class="customer-avatar" aria-hidden="true">' + avatarImg + '<span' + (photoUrl ? ' style="display:none"' : '') + '>' + escapeHtml(initials) + '</span></span><div class="min-w-0">' +
                    '<a href="/admin/customers/' + encodeURIComponent(user.username || customerId) + '" class="customer-profile-link fw-semibold text-decoration-none d-inline-flex align-items-center" data-customer-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' + escapeHtml(metadata.displayName) + verifiedBadge + walletBadge + '</a>' +
                    '<div class="customer-phone mt-1"><i class="bi bi-telephone-fill me-1"></i>' + escapeHtml(metadata.displayPhone) + '</div></div></div></td>' +
                '<td class="px-3 py-4"><div>' + escapeHtml(popName) + '</div>' + zoneBadgeHtml + '</td>' +
                '<td class="px-3 py-4">' + escapeHtml(resellerName) + '</td>' +
                '<td class="customer-pppoe-cell px-4 py-4"><span class="customer-username" title="' + escapeHtml(user.username || '') + '"><i class="bi bi-key-fill me-1 text-secondary"></i>' + escapeHtml(user.username || '-') + '</span></td>' +
                '<td class="customer-package-cell px-4 py-4"><span class="customer-package"><i class="bi bi-box-seam me-1"></i>' + escapeHtml(user.package_name || user.profile || 'N/A') + '</span></td>' +
                '<td class="customer-connection-cell px-4 py-4"><div class="customer-connection-value">' + escapeHtml(ip) + '</div><div class="customer-connection-meta"><i class="bi bi-broadcast-pin me-1"></i>' + escapeHtml(caller) + '</div></td>' +
                '<td class="customer-status-cell px-4 py-4"><span class="customer-status-badge ' + statusClass + '"><i class="bi ' + (billingStatus === 'paid' ? 'bi-check-circle-fill' : 'bi-exclamation-circle-fill') + '"></i>' + escapeHtml(statusLabel) + '</span>' + routerStatusBadge + sessionMeta + '</td>' +
                '<td class="customer-validity-cell px-4 py-4"><span class="customer-validity-date"><i class="bi bi-calendar3 me-1 text-primary"></i>' + escapeHtml(validityLabel) + '</span>' + (daysLabel ? '<span class="customer-days-pill ' + daysClass + '">' + escapeHtml(daysLabel) + '</span>' : '') + '</td>' +
                '<td class="text-end pe-3 px-4 py-4 text-nowrap customer-actions-cell"><div class="customer-action-group">' +
                    '<button type="button" class="btn btn-sm ' + (billingStatus === 'paid' ? 'btn-success text-white' : 'btn-outline-danger') + ' px-2 py-1 action-paid-btn" data-username="' + escapeHtml(user.username || '') + '" data-status="' + escapeHtml(billingStatus) + '" title="' + (billingStatus === 'paid' ? 'Already paid / active' : 'Mark as Paid') + '">' + (billingStatus === 'paid' ? '<i class="bi bi-check2"></i>' : '<i class="bi bi-cash-coin"></i>') + '</button>' +
                    '<button type="button" class="btn btn-sm btn-outline-success px-2 py-1 action-renew-btn" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-price="' + Number(user.monthly_bill || user.monthlyBill || 0) + '" data-expiry="' + escapeHtml(expiryRaw) + '" title="Renew for 1 Month" aria-label="Renew customer for one month" onclick="event.preventDefault(); event.stopPropagation(); window.handleOpenRenewConfirm({id:this.dataset.id,name:this.dataset.name,username:this.dataset.username,price:Number(this.dataset.price||0),expiry:this.dataset.expiry},this)"><i class="bi bi-arrow-repeat"></i></button>' +
                    '<button type="button" class="btn btn-sm btn-outline-info px-2 py-1 action-view-btn" data-username="' + escapeHtml(user.username || '') + '" title="View Summary"><i class="bi bi-eye"></i></button>' +
                    '<button type="button" class="btn btn-sm btn-outline-primary px-2 py-1 action-edit-btn" data-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" title="Edit Customer" aria-label="Edit ' + escapeHtml(metadata.displayName || user.username || 'customer') + '" ><i class="bi bi-pencil-square"></i></button>' +
                    '<button type="button" class="btn btn-sm btn-outline-danger px-2 py-1 action-delete-btn" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '" title="Delete from MikroTik & DB" onclick="window.deleteCustomer(this.dataset.id, this.dataset.username)"><i class="bi bi-trash3"></i></button>' +
                '</div></td>' +
                '<td class="mobile-customer-card-cell" colspan="10">' +
                  '<div class="mc-row mc-head"><span class="mc-avatar">' + avatarImg + '<span' + (photoUrl ? ' style="display:none"' : '') + '>' + escapeHtml(initials) + '</span></span><div class="mc-identity"><a href="/admin/customers/' + encodeURIComponent(user.username || customerId) + '" class="customer-profile-link mc-name fw-bold text-decoration-none" data-customer-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' + escapeHtml(metadata.displayName) + verifiedBadge + walletBadge + '</a><a class="mc-call mc-call-inline" href="tel:' + escapeHtml(metadata.displayPhone || '') + '" aria-label="Call ' + escapeHtml(metadata.displayName || 'customer') + '"><i class="bi bi-telephone-fill"></i></a><a class="mc-phone" href="tel:' + escapeHtml(metadata.displayPhone || '') + '"><i class="bi bi-telephone-fill"></i> ' + escapeHtml(metadata.displayPhone || '-') + '</a>' + networkBadges + '</div><div class="mc-dock"><span class="mc-live ' + (networkStatus.online ? 'online' : 'offline') + '"><i></i>' + escapeHtml(networkStatus.online ? (user.session_uptime || 'Online') : 'Router Offline') + '</span><span class="mc-package">⚡ ' + escapeHtml(user.package_name || user.profile || 'N/A') + '</span></div></div>' +
                  '<div class="mc-telemetry-grid"><div class="mc-telemetry-item"><span>🔑 PPPoE</span><code>' + escapeHtml(user.username || '-') + '</code></div><div class="mc-telemetry-item"><span>🌐 IP</span><code>' + escapeHtml(ip || 'Dynamic') + '</code></div><div class="mc-telemetry-item mc-mac"><span>MAC</span><code>' + escapeHtml(user.mac || user.router_mac || user.routerMac || caller || '--') + '</code><span class="mc-session-status ' + (networkStatus.online ? 'is-online' : 'is-offline') + '"><i></i>' + escapeHtml(networkStatus.online ? 'ROUTER ONLINE' : 'ROUTER OFFLINE') + '</span></div></div>' +
                  '<div class="mc-row mc-foot"><div class="mc-validity"><span>📅 Exp: ' + escapeHtml(validityLabel || '—') + '</span>' + (daysLabel ? '<small class="' + daysClass + '">' + escapeHtml(daysLabel) + '</small>' : '') + '</div><div class="mc-actions">' +
                    '<button type="button" class="btn mc-pay action-paid-btn" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-status="' + escapeHtml(billingStatus) + '" title="' + (billingStatus === 'paid' ? 'Already paid for current cycle' : 'Mark as Paid') + '" aria-label="' + (billingStatus === 'paid' ? 'Already paid' : 'Mark customer as paid') + '"><i class="bi ' + (billingStatus === 'paid' ? 'bi-check2' : 'bi-cash-coin') + '"></i></button>' +
                    '<button type="button" class="btn mc-sync" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-price="' + Number(user.monthly_bill || user.monthlyBill || 0) + '" data-expiry="' + escapeHtml(expiryRaw) + '" title="Renew for 1 Month" aria-label="Renew customer for one month" onclick="event.preventDefault();event.stopPropagation();if(typeof window.handleOpenRenewConfirm===\'function\')window.handleOpenRenewConfirm({id:this.dataset.id,name:this.dataset.name,username:this.dataset.username,price:Number(this.dataset.price||0),expiry:this.dataset.expiry},this);else alert(\'Renewal confirmation is unavailable. Please refresh the page.\')"><i class="bi bi-arrow-repeat"></i></button>' +
                    '<button type="button" class="btn mc-view action-view-btn" data-username="' + escapeHtml(user.username || '') + '" title="View Summary" aria-label="View customer summary"><i class="bi bi-eye"></i></button>' +
                    '<button type="button" class="btn mc-edit action-edit-btn" data-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" title="Edit Customer" aria-label="Edit customer" ><i class="bi bi-pencil-square"></i></button>' +
                    '<button type="button" class="btn mc-delete action-delete-btn" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '" title="Delete from MikroTik & DB" aria-label="Delete customer" onclick="window.deleteCustomer(this.dataset.id, this.dataset.username)"><i class="bi bi-trash3"></i></button>' +
                  '</div></div></td>' +
            '</tr>';
        }
        // Offline duration for the Customer 360 pill: "2h 15m" / "3d 4h".
        // Never invents a time: null/empty/invalid input returns "" and the
        // pill stays plain "Offline".
        function formatOfflineDuration(lastSeenAt){
            const ms=Date.parse(String(lastSeenAt||''));
            if(!Number.isFinite(ms))return '';
            const diff=Date.now()-ms;
            if(diff<0)return '';
            const mins=Math.floor(diff/60000);
            if(mins<1)return 'just now';
            const days=Math.floor(mins/1440),hours=Math.floor((mins%1440)/60),rest=mins%60;
            if(days>0)return days+'d '+hours+'h';
            if(hours>0)return hours+'h '+rest+'m';
            return mins+'m';
        }
        async function loadCustomer360Usage(customerId){
            const modalEl=document.getElementById('editCustomerModal');if(!modalEl||!customerId)return;
            const fmtBytes=(v)=>{const n=Number(v||0);if(!Number.isFinite(n)||n<=0)return '0 B';const u=['B','KB','MB','GB','TB'];const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return (n/Math.pow(1024,i)).toFixed(i>=3?2:1)+' '+u[i];};
            const setUsageText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value;};
            setUsageText('cpUsageDownload','Loading…');setUsageText('cpUsageUpload','Loading…');setUsageText('cpUsageTotal','Loading…');setUsageText('cpUsagePeriod','Loading usage…');
            try{
                const d=await jsonFetch('/api/customers/'+encodeURIComponent(customerId)+'/usage-records',{timeout:15000});
                if(!d||d.success===false)throw new Error(d?.message||'Usage response is empty.');
                const cycle=d.cycle||{},summary=d.summary||{},monthly=Array.isArray(d.monthly)?d.monthly:[];
                setUsageText('cpUsageDownload',fmtBytes(summary.downloadBytes));setUsageText('cpUsageUpload',fmtBytes(summary.uploadBytes));setUsageText('cpUsageTotal',fmtBytes(summary.totalBytes));
                setUsageText('cpUsagePeriod',(cycle.startDate&&cycle.endDate?FazDate.formatDate(cycle.startDate)+' – '+FazDate.formatDate(cycle.endDate):'Current cycle')+' · '+Number(summary.recordedDays||0)+' days recorded');
                const fupBox=modalEl.querySelector('#cpFupBox');
                if(fupBox){
                    const fup=d.fup;
                    if(fup&&fup.enabled){
                        const pct=Math.min(100,Number(fup.percentUsed||0));
                        const barCls=fup.throttled?'bg-danger':(pct>=Number(fup.warnPercent||80)?'bg-warning':'bg-success');
                        fupBox.innerHTML='<div class="d-flex justify-content-between align-items-center gap-2"><span class="fw-semibold small" data-key="fup_title">FUP (Data Cap)</span>'+(fup.throttled?'<span class="badge text-bg-danger" data-key="fup_throttled_badge">Throttled (FUP)</span>':'<span class="badge text-bg-success" data-key="fup_on">FUP on</span>')+'</div>'
                          +'<div class="progress mt-2" style="height:8px" role="progressbar" aria-valuenow="'+pct+'" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar '+barCls+'" style="width:'+pct+'%"></div></div>'
                          +'<div class="small text-muted mt-1">'+escapeHtml(fmtBytes(fup.usedBytes))+' / '+escapeHtml(fmtBytes(fup.capBytes))+' ('+escapeHtml(String(fup.percentUsed??0))+'%)'+(fup.rateLimit?' · '+escapeHtml(fup.rateLimit):'')+'</div>';
                    }else if(fup&&fup.throttled){
                        fupBox.innerHTML='<span class="badge text-bg-danger" data-key="fup_throttled_badge">Throttled (FUP)</span>';
                    }else fupBox.innerHTML='';
                }
                const list=modalEl.querySelector('#cpUsageMonthlyList');
                if(list)list.innerHTML=monthly.length?'<div class="fw-semibold mb-1">Monthly history</div>'+monthly.slice(0,6).map(r=>'<div class="d-flex justify-content-between gap-2"><span>'+escapeHtml(r.month)+'</span><span class="text-end">'+escapeHtml(fmtBytes(r.totalBytes))+' ('+escapeHtml(fmtBytes(r.downloadBytes))+' down / '+escapeHtml(fmtBytes(r.uploadBytes))+' up)</span></div>').join(''):'<span class="text-muted">No monthly history yet.</span>';
            }catch(e){setUsageText('cpUsageDownload','—');setUsageText('cpUsageUpload','—');setUsageText('cpUsageTotal','—');setUsageText('cpUsagePeriod','Usage is temporarily unavailable.');const list=modalEl.querySelector('#cpUsageMonthlyList');if(list)list.textContent='';}
        }

        // Live OLT telemetry for the Customer 360 modal. Non-blocking: any failure
        // leaves the saved-inventory placeholders in place.
        function oltHealthInfo(rxPowerDbm,status){
            if(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function'){
                return window.OltSignalHealth.classifyOpticalSignal(rxPowerDbm,status);
            }
            return {band:'unknown',tier:'unknown',label:'No OPM data',shortLabel:'No OPM data',hint:'No optical power reading',badgeClass:'text-bg-secondary',textClass:'text-muted'};
        }
        function oltStatusLabel(status){
            const s=String(status||'').toLowerCase();
            if(s==='online'||s==='up')return 'Online';
            if(s==='offline'||s==='down')return 'Offline';
            if(s==='los')return 'LOS';
            if(s==='power_off'||s==='poweroff'||s==='dying_gasp')return 'Power Off';
            return status?String(status):'—';
        }
        function oltStatusBadgeClass(status){
            const s=String(status||'').toLowerCase();
            if(s==='online'||s==='up')return 'text-bg-success';
            if(s==='los'||s==='power_off'||s==='poweroff')return 'text-bg-danger';
            return 'text-bg-secondary';
        }
        function oltDbm(value){const n=Number(value);return Number.isFinite(n)?n.toFixed(1)+' dBm':'—';}
        function oltFreshnessLabel(freshness,observedAt){
            const when=observedAt?new Date(observedAt):null;
            const whenText=when&&!Number.isNaN(when.getTime())?when.toLocaleString():'';
            if(freshness==='live')return 'Live'+(whenText?' · '+whenText:'');
            if(freshness==='stale')return 'Last known (stale)'+(whenText?' · '+whenText:'');
            return 'Awaiting OLT reading';
        }
        async function loadCustomer360OltTelemetry(customerId){
            const modalEl=document.getElementById('editCustomerModal');if(!modalEl||!customerId)return;
            try{
                const d=await jsonFetch('/api/olt/customers/'+encodeURIComponent(customerId)+'/telemetry',{timeout:8000});
                if(!d||d.success===false)return;
                const setText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value;};
                const hasReading=d.onuMac||d.onuId||d.ponPort||d.rxPowerDbm!=null;
                if(d.onuMac)setText('cpOnuIdentityMac',d.onuMac);
                if(d.onuId)setText('cpOnuIdentityId',String(d.onuId));
                if(d.ponPort)setText('cpOnuIdentityPon',String(d.ponPort));
                const statusEl=modalEl.querySelector('#cpOnuStatus');
                if(statusEl){statusEl.textContent=oltStatusLabel(d.status);statusEl.className='badge '+oltStatusBadgeClass(d.status);}
                const health=oltHealthInfo(d.rxPowerDbm,d.status);
                const onuRxEl=modalEl.querySelector('#cpOnuRxPower');
                if(onuRxEl){onuRxEl.textContent=oltDbm(d.rxPowerDbm);onuRxEl.className='fw-semibold '+(hasReading?health.textClass:'');}
                setText('cpOnuTxPower',oltDbm(d.txPowerDbm));
                const badge=modalEl.querySelector('#cpOnuHealthBadge');
                if(badge){badge.textContent=hasReading?health.label:'Awaiting reading';badge.className='badge '+(hasReading?health.badgeClass:'text-bg-secondary');}
                const opticalBadge=modalEl.querySelector('#cpOpticalHealthBadge');
                if(opticalBadge){opticalBadge.textContent=hasReading?health.label:'Awaiting reading';opticalBadge.className='badge '+(hasReading?health.badgeClass:'text-bg-secondary');}
                const optRxEl=modalEl.querySelector('#cpOpticalRx');
                if(optRxEl){optRxEl.textContent=oltDbm(d.rxPowerDbm);optRxEl.className='fs-5 fw-bold '+(hasReading?health.textClass:'');}
                setText('cpOpticalTx',oltDbm(d.txPowerDbm));
                setText('cpOpticalObservedAt',hasReading?oltFreshnessLabel(d.freshness,d.observedAt):'Awaiting OLT reading');
                setText('cpOnuIdentitySource',hasReading?oltFreshnessLabel(d.freshness,d.observedAt)+(d.deviceName?' · '+d.deviceName:''):'Awaiting OLT reading');
            }catch(e){console.warn('[Customer 360] OLT telemetry unavailable:',e.message||e);}
        }
        function renderCustomer360Wallet(modalEl,wallet){
            const balanceEl=modalEl.querySelector('#cpWalletBalance');
            const headerBadge=modalEl.querySelector('#cpWalletHeaderBadge');
            const body=modalEl.querySelector('#cpWalletBody');
            if(!wallet||typeof wallet!=='object'){
                if(balanceEl)balanceEl.textContent='—';
                if(headerBadge)headerBadge.textContent='Wallet —';
                if(body)body.innerHTML='<tr><td colspan="6" class="text-center text-muted py-3">Wallet data unavailable.</td></tr>';
                return;
            }
            const bal=Number(wallet.balance);
            const hasBal=Number.isFinite(bal);
            if(balanceEl)balanceEl.textContent=hasBal?('৳'+bal.toFixed(2)):'—';
            if(headerBadge)headerBadge.textContent=hasBal?('Wallet ৳'+bal.toFixed(2)):'Wallet —';
            if(body)body.innerHTML=Array.isArray(wallet.history)&&wallet.history.length?wallet.history.map(h=>'<tr><td>'+escapeHtml(h.createdAt?FazDate.formatDate(h.createdAt):'—')+'</td><td>'+escapeHtml(h.type||'—')+'</td><td>৳'+Number(h.amount||0).toFixed(2)+'</td><td>'+escapeHtml(h.referenceTrxId||'—')+'</td><td>৳'+Number(h.balanceAfter||0).toFixed(2)+'</td><td>'+escapeHtml(h.note||'—')+'</td></tr>').join(''):'<tr><td colspan="6" class="text-center text-muted py-3">No wallet activity yet.</td></tr>';
        }
        // Consistent customer opening: name/profile links open the full
        // Customer 360 page; eye/edit actions open this in-shell summary/edit
        // modal with the same customer data. Neither path uses replace().
        async function openCustomerProfile(username,prefetchedData){
            const name=String(username||'').trim();
            const modalEl=document.getElementById('editCustomerModal');
            if(!modalEl){console.error('[Customer 360] Modal element #editCustomerModal was not found.');return;}
            let modal=null;
            const forceModalVisible=()=>{
                try{
                    if(window.bootstrap?.Modal){
                        modal=modal||window.bootstrap.Modal.getOrCreateInstance(modalEl);
                        modal.show();
                        return;
                    }
                }catch(showError){console.error('[Customer 360] Bootstrap modal show failed; using DOM fallback.',showError);}
                modalEl.style.display='block';
                modalEl.classList.add('show');
                modalEl.removeAttribute('aria-hidden');
                modalEl.setAttribute('aria-modal','true');
                modalEl.setAttribute('role','dialog');
                document.body.classList.add('modal-open');
                if(!document.getElementById('customer360FallbackBackdrop')){
                    const backdrop=document.createElement('div');
                    backdrop.id='customer360FallbackBackdrop';
                    backdrop.className='modal-backdrop fade show';
                    backdrop.addEventListener('click',()=>{
                        modalEl.classList.remove('show');
                        modalEl.style.display='none';
                        modalEl.setAttribute('aria-hidden','true');
                        document.body.classList.remove('modal-open');
                        backdrop.remove();
                    });
                    document.body.appendChild(backdrop);
                }
            };
            const loading=modalEl.querySelector('#customerProfileLoading');
            if(loading)loading.classList.remove('d-none');
            const earlyTitle=modalEl.querySelector('#modalCustomerTitle');
            if(earlyTitle)earlyTitle.textContent='Customer 360 · '+(name||'Customer');
            forceModalVisible();
            try{
                if(!name)throw new Error('Customer username is missing.');
                const data=prefetchedData||await jsonFetch('/api/customers/profile?username='+encodeURIComponent(name),{timeout:30000});
                if(!data||data.success===false||!data.customer||typeof data.customer!=='object')throw new Error(data?.message||'Customer profile response is empty or invalid.');
                const customer=data.customer||{},live=data.live&&typeof data.live==='object'?data.live:{online:false,bytesIn:0,bytesOut:0},plans=Array.isArray(data.plans)?data.plans:[],payments=Array.isArray(data.payments)?data.payments:[];
                const setText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value??'—';};
                const setVal=(id,value)=>{const el=modalEl.querySelector('#'+id);if(!el)return;if(id==='cpExpiration'){setCustomerDateValue(el,value);return;}el.value=value??'';};
                const opticalBadge=modalEl.querySelector('#cpOpticalHealthBadge');
                setText('cpOnuIdentityMac',customer.onuMac||'ONU MAC not assigned');
                setText('cpOnuIdentityId','—');
                setText('cpOnuIdentityPon',customer.oltPonPort||'—');
                setText('cpOpticalRx','—');
                setText('cpOpticalTx','—');
                setText('cpOpticalObservedAt','Awaiting OLT reading');
                setText('cpOnuIdentitySource','Awaiting OLT reading');
                if(opticalBadge){opticalBadge.textContent='Awaiting reading';opticalBadge.className='badge text-bg-secondary';}
                const cpOnuStatusEl=modalEl.querySelector('#cpOnuStatus');if(cpOnuStatusEl){cpOnuStatusEl.textContent='—';cpOnuStatusEl.className='badge text-bg-secondary';}
                const cpOnuHealthEl=modalEl.querySelector('#cpOnuHealthBadge');if(cpOnuHealthEl){cpOnuHealthEl.textContent='Awaiting reading';cpOnuHealthEl.className='badge text-bg-secondary';}
                setText('cpOnuRxPower','—');setText('cpOnuTxPower','—');
                const safeDate=dateInputToIso(customer.expirationDate||customer.expiration_date||customer.billing_expiry_date||customer.billingExpiryDate)||'';
                const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
                const days=safeDate?Math.ceil((Date.parse(safeDate+'T00:00:00Z')-Date.parse(today+'T00:00:00Z'))/86400000):null;
                const statusText=live.online?'Online':'Offline';
                const statusClass=live.online?'bg-success':'bg-secondary';
                const uptime=String(live.uptime||'');
                const bytes=(v)=>{const n=Number(v||0);if(!Number.isFinite(n)||n<=0)return '0 B';const u=['B','KB','MB','GB','TB'];const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return (n/Math.pow(1024,i)).toFixed(i>=3?1:i?1:0)+' '+u[i];};
                const remaining=days===null?'—':days<0?'Expired '+Math.abs(days)+' day'+(Math.abs(days)===1?'':'s')+' ago':days===0?'Expires today':'Remaining: '+days+' day'+(days===1?'':'s');
                const selectedPlan=plans.find(p=>String(p.profileName||'').toLowerCase()===String(customer.profile||'').toLowerCase())||plans.find(p=>String(p.name||'').toLowerCase()===String(customer.package_name||'').toLowerCase());
                setText('modalCustomerTitle',(customer.fullName||customer.full_name||name)+' · '+(customer.username||name));modalEl.dataset.customerVerifiedAt=customer.phone_verified_at||'';modalEl.dataset.customerEmailVerifiedAt=customer.email_verified_at||'';const cpVerified=Boolean(customer.phone_verified_at);const cpVerifyBtn=modalEl.querySelector('#cpVerifyCustomerBtn'),cpVerifiedBadge=modalEl.querySelector('#cpCustomerVerifiedBadge'),cpUnverifiedBadge=modalEl.querySelector('#cpCustomerUnverifiedBadge');if(cpVerifyBtn)cpVerifyBtn.classList.toggle('d-none',cpVerified);if(cpVerifiedBadge)cpVerifiedBadge.classList.toggle('d-none',!cpVerified);if(cpUnverifiedBadge)cpUnverifiedBadge.classList.toggle('d-none',cpVerified);
                const cpPhotoImg=modalEl.querySelector('#cpCustomerPhoto'),cpPhotoInitials=modalEl.querySelector('#cpCustomerPhotoInitials');
                if(cpPhotoImg&&cpPhotoInitials){const cpPhotoUrl=String(customer.photo_url||'').trim();cpPhotoImg.onerror=()=>{cpPhotoImg.removeAttribute('src');cpPhotoImg.classList.add('d-none');cpPhotoInitials.classList.remove('d-none');cpPhotoInitials.textContent=identityInitials(customer.fullName||customer.full_name||name);};if(cpPhotoUrl){cpPhotoImg.src=cpPhotoUrl;cpPhotoImg.classList.remove('d-none');cpPhotoInitials.classList.add('d-none');}else{cpPhotoImg.onerror=null;cpPhotoImg.removeAttribute('src');cpPhotoImg.classList.add('d-none');cpPhotoInitials.classList.remove('d-none');cpPhotoInitials.textContent=identityInitials(customer.fullName||customer.full_name||name);}}
                setText('cpNidNumber',customer.nid||'—');
                const cpNidThumb=(imgId,linkId,emptyId,url)=>{const img=modalEl.querySelector('#'+imgId),link=modalEl.querySelector('#'+linkId),empty=modalEl.querySelector('#'+emptyId);if(!img||!link||!empty)return;const u=String(url||'').trim();img.onerror=()=>{img.removeAttribute('src');link.classList.add('d-none');empty.classList.remove('d-none');};if(u){img.src=u;link.href=u;link.classList.remove('d-none');empty.classList.add('d-none');}else{img.onerror=null;img.removeAttribute('src');link.classList.add('d-none');empty.classList.remove('d-none');}};
                cpNidThumb('cpNidFrontImg','cpNidFrontLink','cpNidFrontEmpty',customer.nid_front_url);
                cpNidThumb('cpNidBackImg','cpNidBackLink','cpNidBackEmpty',customer.nid_back_url);
                setText('cpPopName',customer.pop_name||'Unassigned POP');setText('cpResellerName',customer.reseller_name||'Direct / No reseller');
                setText('cpVlanId',customer.vlan_id==null?'—':String(customer.vlan_id));setText('cpMikrotikPool',customer.mikrotik_ip_pool||'—');
                const commissionType=String(customer.commission_type||'').toLowerCase();setText('cpCommissionType',commissionType==='percentage'?'Percentage':commissionType==='fixed'?'Fixed':'—');
                const commissionRate=customer.commission_rate;setText('cpCommissionRate',commissionRate==null?'—':commissionType==='percentage'?Number(commissionRate).toLocaleString('en-US')+'%':commissionType==='fixed'?'৳'+Number(commissionRate).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}):String(commissionRate));
                const pill=modalEl.querySelector('#modalCustomerLivePill');if(pill){pill.className='badge '+statusClass+' rounded-pill px-3 py-2';pill.innerHTML=(live.online?'● Online':'○ Offline')+(live.online&&uptime?' · Uptime: '+escapeHtml(uptime):(!live.online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?' · Offline: '+escapeHtml(formatOfflineDuration(live.lastSeenAt)):''));}
                setText('cpLiveStatus',live.online?statusText:(live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline · '+formatOfflineDuration(live.lastSeenAt):statusText));const liveBadge=modalEl.querySelector('#cpLiveStatus');if(liveBadge)liveBadge.className='badge '+statusClass;
                setText('cpAssignedIp',live.ip||customer.remote_address||'—');setText('cpCallerId',live.mac||customer.caller_id||'—');setText('cpUptime',uptime||(!live.online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline '+formatOfflineDuration(live.lastSeenAt):'—'));setText('cpRx',bytes(live.bytesIn));setText('cpTx',bytes(live.bytesOut));
                const macLock=data.macLock&&typeof data.macLock==='object'?data.macLock:{};setText('cpLockedMac',macLock.lockedMac||'—');const macBadge=modalEl.querySelector('#cpMacLockBadge');if(macBadge){macBadge.className='badge '+(macLock.locked?'bg-warning text-dark':'bg-secondary');macBadge.textContent=macLock.locked?'Locked':'Unlocked';}const macLockBtn=modalEl.querySelector('#cpMacLockBtn'),macUnlockBtn=modalEl.querySelector('#cpMacUnlockBtn');if(macLockBtn)macLockBtn.classList.toggle('d-none',Boolean(macLock.locked));if(macUnlockBtn)macUnlockBtn.classList.toggle('d-none',!macLock.locked);
                setText('cpRemaining',remaining);setText('cpBilling',customer.billing_status||'Unpaid');setText('cpLiveIp',live.ip||'—');
                const bill=modalEl.querySelector('#cpBillingStatus');if(bill)bill.value=String(customer.billing_status||'Unpaid').toLowerCase();
                const disabled=Boolean(customer.disabled);const toggle=modalEl.querySelector('#cpSecretToggle');if(toggle){toggle.checked=!disabled;toggle.dataset.username=customer.username||name;}
                const accountStatus=modalEl.querySelector('#cpAccountStatus');if(accountStatus)accountStatus.value=['active','suspended','expired','left'].includes(String(customer.status||'').toLowerCase())?String(customer.status).toLowerCase():(disabled?'suspended':(safeDate&&safeDate<today?'expired':'active'));const leftWrap=modalEl.querySelector('#cpLeftReasonWrap');if(leftWrap)leftWrap.classList.toggle('d-none',accountStatus.value!=='left');const leftReasonEl=modalEl.querySelector('#cpLeftReason');if(leftReasonEl)leftReasonEl.value=customer.leftReason||customer.left_reason||'';const leftNoteEl=modalEl.querySelector('#cpLeftNote');if(leftNoteEl)leftNoteEl.value=customer.leftNote||customer.left_note||'';
                setVal('cpFullName',customer.fullName||customer.full_name||'');setVal('cpPhone',customer.phone||'');setVal('cpEmail',customer.email||'');setVal('cpWhatsappNumber',customer.whatsapp_phone||customer.whatsappPhone||'');hubPhoneVerification.setOriginal(customer.phone||'',customer.phone_verified_at);hubEmailVerification.setOriginal(customer.email||'',customer.email_verified_at);setVal('cpAltPhone',customer.alternative_phone||'');
                const contactStatus=modalEl.querySelector('#cpNotificationReadiness');if(contactStatus){const validPhone=/^(?:\+?8801[3-9]\d{8}|01[3-9]\d{8})$/.test(String(customer.whatsapp_phone||customer.phone||'').replace(/[\s()-]/g,''));contactStatus.className='alert '+((customer.email||validPhone)?'alert-success':'alert-info')+' py-2 mb-0 small';contactStatus.innerHTML='<i class="bi '+((customer.email||validPhone)?'bi-check-circle':'bi-info-circle')+' me-1"></i>'+((customer.email||validPhone)?'Contact details saved. Actual delivery still depends on the corresponding sender being configured.':'Add a valid email or phone number. Sender configuration is managed separately.');}
                setVal('cpAddress',customer.installation_address||'');setVal('cpAreaZone',customer.area_zone||'');renderCustomer360MapLink(customer);setVal('cpOltPon',customer.olt_pon_port||'');setVal('cpDistribution',customer.distribution_box||'');
                setVal('cpOnuMac',customer.onu_mac||'');setVal('cpOnuSerial',customer.onu_serial||'');setVal('cpFiberCore',customer.fiber_drop_core||'');
                setVal('cpUsername',customer.username||name);const savedRemoteAddress=String(customer.remoteAddress||customer.remote_address||'');setVal('cpRemoteAddress',/^(?:\d{1,3}\.){3}\d{1,3}$/.test(savedRemoteAddress)?savedRemoteAddress:'');setVal('cpPassword',customer.password||'');setVal('cpRemarks',customer.remarks||'');
                setVal('cpExpiration',formatDateForInput(safeDate));
                const storedCycle=String(customer.billing_cycle||customer.billingCycle||'monthly').trim().toLowerCase().replace(/[\s-]+/g,'_');const storedDays=customer.billing_duration_days??customer.billingDurationDays??'';const billingCycle=['monthly','month','1_month'].includes(storedCycle)?'monthly':['15_days','15_day'].includes(storedCycle)?'15_days':['30_days','30_day'].includes(storedCycle)?'30_days':Number(storedDays)===15?'15_days':Number(storedDays)===30?'30_days':'custom_days';
                const cycleInput=modalEl.querySelector('#cpBillingCycle'),daysInput=modalEl.querySelector('#cpBillingDays'),autoExpire=modalEl.querySelector('#cpAutoExpire');
                if(cycleInput)cycleInput.value=billingCycle;
                if(daysInput)daysInput.value=storedDays;
                if(autoExpire)autoExpire.checked=!(customer.billing_expiry_override||customer.billingExpiryOverride);
                const formatExpiry=value=>value?FazDate.formatDate(value):'Not set';
                setText('cpCurrentExpiry',formatExpiry(safeDate));
                setText('cpCurrentCycle',billingCycle==='monthly'?'Billing cycle: Monthly (30-day renewal)':billingCycle==='15_days'?'Billing cycle: 15 Days':billingCycle==='30_days'?'Billing cycle: 30 Days':'Billing cycle: Custom Days ('+(storedDays||'—')+' days)');
                const expiryInput=modalEl.querySelector('#cpExpiration'),cycleEl=modalEl.querySelector('#cpBillingCycle'),daysEl=modalEl.querySelector('#cpBillingDays');
                if(expiryInput)expiryInput.dataset.initialValue=formatDateForInput(safeDate);
                if(cycleEl)cycleEl.dataset.initialValue=billingCycle;
                if(daysEl)daysEl.dataset.initialValue=String(customer.billing_duration_days??customer.billingDurationDays??'');
                if(autoExpire)autoExpire.dataset.initialValue=String(autoExpire.checked);
                const daysWrap=modalEl.querySelector('#cpCustomDaysWrap');if(daysWrap)daysWrap.classList.toggle('d-none',billingCycle!=='custom_days');
                const planSelect=modalEl.querySelector('#cpPlan');if(planSelect){
                    planSelect.innerHTML=plans.length?plans.map(p=>'<option value="'+escapeHtml(p.profileName||p.name)+'" data-price="'+Number(p.price||0)+'">'+escapeHtml(p.name||p.profileName||'Plan')+(p.rateLimit?' · '+escapeHtml(p.rateLimit):'')+' — ৳'+Number(p.price||0).toFixed(2)+'</option>').join(''):'<option value="">No plans configured</option>';
                    planSelect.value=selectedPlan?.profileName||selectedPlan?.name||customer.profile||customer.package_name||'';
                    if(!planSelect.value&&planSelect.options.length)planSelect.selectedIndex=0;
                }
                const priceEl=modalEl.querySelector('#cpBillAmount');if(priceEl){const p=plans.find(x=>String(x.profileName||x.name)===String(planSelect?.value||''));priceEl.value=p?'৳ '+Number(p.price||0).toFixed(2):'৳ 0.00';}
                setText('cpPackageLabel',customer.package_name||customer.profile||'—');
                const wa=modalEl.querySelector('#cpWhatsapp');if(wa){const rawWa=String(customer.whatsapp_phone||customer.phone||'').trim();let phone=rawWa.replace(/\D/g,'');if(phone.startsWith('00880'))phone=phone.slice(2);if(phone.startsWith('0'))phone='88'+phone;if(phone&&!phone.startsWith('880'))phone='880'+phone;const valid=/^8801[3-9]\d{8}$/.test(phone);wa.href=valid?'https://wa.me/'+phone:'#';wa.classList.toggle('disabled',!valid);wa.setAttribute('aria-disabled',String(!valid));wa.title=valid?'Open WhatsApp chat':'A valid Bangladesh mobile number is required';}
                const paymentBody=modalEl.querySelector('#cpPaymentsBody');if(paymentBody)paymentBody.innerHTML=payments.length?payments.map(p=>'<tr><td>'+escapeHtml(p.date?FazDate.formatDate(p.date):'—')+'</td><td>৳'+Number(p.amount||0).toFixed(2)+'</td><td>'+escapeHtml(p.gateway||'—')+'</td><td>'+escapeHtml(p.trxId||'—')+'</td></tr>').join(''):'<tr><td colspan="4" class="text-center text-muted py-3">No recent payments.</td></tr>';
                renderCustomer360Wallet(modalEl,data.wallet);const walletAmountEl=modalEl.querySelector('#cpWalletAmount');if(walletAmountEl)walletAmountEl.value='';const walletNoteEl=modalEl.querySelector('#cpWalletNote');if(walletNoteEl)walletNoteEl.value='';const walletStatusEl=modalEl.querySelector('#cpWalletStatus');if(walletStatusEl)walletStatusEl.textContent='';
                loadCustomer360Usage(customer.id||name);
                loadCustomer360OltTelemetry(customer.id);
                modalEl.dataset.username=customer.username||name;
                modalEl.dataset.customerId=customer.id||'';
                modalEl.dataset.loaded='1';
                if(window.__cpDirtyApi)window.__cpDirtyApi.refreshBaseline();
                if(loading)loading.classList.add('d-none');
            }catch(error){
                console.error('[Customer Hub] Profile load failed:',error);
                // Keep the hub open even if the profile API or optional data is unavailable.
                // The user can still see a clear error instead of a silently closing modal.
                modalEl.dataset.username=name;modalEl.querySelector('#cpVerifyCustomerBtn')?.classList.add('d-none');modalEl.querySelector('#cpCustomerVerifiedBadge')?.classList.add('d-none');modalEl.querySelector('#cpCustomerUnverifiedBadge')?.classList.add('d-none');const cpWalletBadge=modalEl.querySelector('#cpWalletHeaderBadge');if(cpWalletBadge)cpWalletBadge.textContent='Wallet —';const cpWalletBal=modalEl.querySelector('#cpWalletBalance');if(cpWalletBal)cpWalletBal.textContent='—';
                modalEl.dataset.loaded='0';
                const title=modalEl.querySelector('#modalCustomerTitle');
                if(title)title.textContent='Customer 360 · '+name;
                const cpPhotoImgErr=modalEl.querySelector('#cpCustomerPhoto'),cpPhotoInitialsErr=modalEl.querySelector('#cpCustomerPhotoInitials');if(cpPhotoImgErr){cpPhotoImgErr.removeAttribute('src');cpPhotoImgErr.classList.add('d-none');}if(cpPhotoInitialsErr){cpPhotoInitialsErr.classList.remove('d-none');cpPhotoInitialsErr.textContent=identityInitials(name);}
                const pill=modalEl.querySelector('#modalCustomerLivePill');
                if(pill){pill.className='badge bg-secondary rounded-pill px-3 py-2';pill.textContent='○ Status unavailable';}
                const liveBadge=modalEl.querySelector('#cpLiveStatus');
                if(liveBadge){liveBadge.className='badge bg-secondary';liveBadge.textContent='Offline / unavailable';}
                ['cpAssignedIp','cpCallerId','cpLockedMac','cpUptime','cpLiveIp'].forEach(id=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent='—';});
                const macBadgeReset=modalEl.querySelector('#cpMacLockBadge');if(macBadgeReset){macBadgeReset.className='badge bg-secondary';macBadgeReset.textContent='Unlocked';}modalEl.querySelector('#cpMacLockBtn')?.classList.add('d-none');modalEl.querySelector('#cpMacUnlockBtn')?.classList.add('d-none');
                ['cpRx','cpTx'].forEach(id=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent='0 B';});
                const body=modalEl.querySelector('.modal-body');
                if(body){
                    let errorBox=body.querySelector('#customerProfileLoadError');
                    if(!errorBox){errorBox=document.createElement('div');errorBox.id='customerProfileLoadError';errorBox.className='alert alert-warning mx-3 mt-3';body.prepend(errorBox);}
                    errorBox.textContent='Customer details could not be loaded right now. The Customer 360 panel is open; please retry. '+String(error?.message||'Temporary API/database error').slice(0,180);
                }
                if(loading)loading.classList.add('d-none');
                forceModalVisible();
            }
        }

        async function populateCustomerEditForm(customer,name){
            initializeCustomerDatePickers(document.getElementById('addCustomerForm')||document);
            window.__lastEditCustomer = customer;
            const set=(id,value)=>{const el=document.getElementById(id);if(!el)return;if(['connectionDate','activationDate','expirationDate'].includes(id)){setCustomerDateValue(el,value);return;}el.value=value??'';};
            // Submit the selected PPPoE username as the edit key; database/RouterOS IDs may collide.
            set('customerEditId',customer.username||name);set('username',customer.username||name);
            await loadCustomerPopOptions(customer.pop_id, true);
            await loadCustomerZoneOptions(customer.zone_id, customer.pop_id);
            if (!isCustomerAdmin) {
                const lockedLabel = document.getElementById('customerPopLockedLabel');
                const popName = customer.pop_name || customer.popName || '';
                if (lockedLabel) lockedLabel.textContent = popName ? popName + ' · Locked' : (customer.pop_id ? 'Assigned POP #' + customer.pop_id + ' · Locked' : 'No assigned POP · Locked');
            }
            bindCustomerPopSearch();
            set('fullName',customer.fullName||customer.full_name||customer.name||'');set('phoneNumber',customer.phone||customer.rawPhone||'');
            const activationIso=dateInputToIso(customer.activationDate||customer.activation_date||customer.connectionDate||customer.connection_date)||localDateValue();
            const connectionIso=dateInputToIso(customer.connectionDate||customer.connection_date)||activationIso;
            const expirationIso=dateInputToIso(customer.expirationDate||customer.expiration_date)||addCalendarMonths(activationIso,1);
            set('connectionDate',formatDateForInput(connectionIso));set('activationDate',formatDateForInput(activationIso));
            set('expirationDate',formatDateForInput(expirationIso));
            set('password',customer.password||'');set('nidNumber',customer.nid||'');setIdentityPhotos(customer);
            set('installationAddress',customer.installationAddress||customer.installation_address||'');set('areaZone',customer.areaZone||customer.area_zone||'');
            setCustomerLocationFromCustomer(customer);
            set('fiberBox',customer.distributionBox||customer.distribution_box||customer.fiberBox||customer.fiber_box||customer.splitterBox||'');
            set('customerEmail',customer.email||'');phoneVerification.setOriginal(customer.phone||customer.rawPhone||'',customer.phone_verified_at);emailVerification.setOriginal(customer.email||'',customer.email_verified_at);
            set('alternativePhone',customer.alternativePhone||customer.alternative_phone||'');
            set('fiberDropCore',customer.fiberDropCore||customer.fiber_drop_core||'');
            if(typeof window.loadCustomerNetworkOptions==='function')void window.loadCustomerNetworkOptions();
            set('customerBillingCycle',customer.billingCycle||customer.billing_cycle||'monthly');set('customerBillingDays',customer.billingDurationDays??customer.billing_duration_days??'');
            set('customerBillingStatus',customer.billingStatus||customer.billing_status||'unpaid');
            const autoExpire=document.getElementById('customerAutoExpire');if(autoExpire)autoExpire.checked=!(customer.billingExpiryOverride??customer.billing_expiry_override);
            const accountEnabled=document.getElementById('customerAccountEnabled');if(accountEnabled)accountEnabled.checked=!(customer.disabled);
            const daysWrap=document.getElementById('customerBillingDaysWrap');if(daysWrap)daysWrap.classList.toggle('d-none',document.getElementById('customerBillingCycle')?.value!=='custom_days');
            set('customerRemarks',customer.remarks||'');
            const title=document.getElementById('customerEditFormModalTitle');if(title)title.textContent='Edit Customer — '+(customer.fullName||customer.full_name||customer.username||name);
            const form=document.getElementById('addCustomerForm');if(form)form.classList.remove('was-validated');
            await loadCustomerPackages(customer.profile||'');
            const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-save me-1"></i><span>Update Customer</span>';
            updateCustomerValidityStatus();
            if(window.__customerFormDirtyApi){window.__customerFormDirtyApi.setMode('edit');window.__customerFormDirtyApi.refreshBaseline();}
        }

        function initializeCustomerHub(){
            if(window.__customerHubBound)return;
            window.__customerHubBound=true;
            window.__customerHubBound=true;
            const hub=()=>document.getElementById('editCustomerModal');
            const hubSetText=(id,v)=>{const e=hub()?.querySelector('#'+id);if(e)e.textContent=v??'—';};
            const refreshHubLive=async()=>{const m=hub(),username=m?.dataset.username;if(!m||!username||m.getAttribute('aria-hidden')==='true')return;try{const d=await jsonFetch('/api/customers/profile?username='+encodeURIComponent(username),{timeout:30000});const live=d.live||{},online=Boolean(live.online),pill=m.querySelector('#modalCustomerLivePill'),badge=m.querySelector('#cpLiveStatus');if(pill){pill.className='badge '+(online?'bg-success':'bg-secondary')+' rounded-pill px-3 py-2 ms-auto';pill.textContent=(online?'● Online':'○ Offline')+(online&&live.uptime?' · Uptime: '+live.uptime:(!online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?' · Offline: '+formatOfflineDuration(live.lastSeenAt):''));}if(badge){badge.className='badge '+(online?'bg-success':'bg-secondary');badge.textContent=online?'Online':(live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline · '+formatOfflineDuration(live.lastSeenAt):'Offline');}hubSetText('cpAssignedIp',live.ip||'—');hubSetText('cpCallerId',live.mac||'—');const ml=d.macLock||{};hubSetText('cpLockedMac',ml.lockedMac||'—');const mb=m.querySelector('#cpMacLockBadge');if(mb){mb.className='badge '+(ml.locked?'bg-warning text-dark':'bg-secondary');mb.textContent=ml.locked?'Locked':'Unlocked';}const lb=m.querySelector('#cpMacLockBtn'),ub=m.querySelector('#cpMacUnlockBtn');if(lb)lb.classList.toggle('d-none',Boolean(ml.locked));if(ub)ub.classList.toggle('d-none',!ml.locked);hubSetText('cpUptime',live.uptime||(!online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline '+formatOfflineDuration(live.lastSeenAt):'—'));hubSetText('cpRx',(()=>{const n=Number(live.bytesIn||0);if(!n)return'0 B';const u=['B','KB','MB','GB','TB'],i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return(n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i];})());hubSetText('cpTx',(()=>{const n=Number(live.bytesOut||0);if(!n)return'0 B';const u=['B','KB','MB','GB','TB'],i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return(n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i];})());hubSetText('cpLiveIp',live.ip||'—');}catch(_){/* keep last live state */}};
            const modalElement=hub();
            if(modalElement&&!modalElement.dataset.liveBound){modalElement.dataset.liveBound='1';modalElement.addEventListener('shown.bs.modal',()=>{refreshHubLive();clearInterval(modalElement._liveTimer);modalElement._liveTimer=setInterval(refreshHubLive,5000);});modalElement.addEventListener('hidden.bs.modal',()=>{clearInterval(modalElement._liveTimer);modalElement._liveTimer=null;});}
            const hubLoading=(button,on,label)=>{if(!button)return;if(on){button.dataset.originalText=button.innerHTML;button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>'+label;}else{button.disabled=false;button.innerHTML=button.dataset.originalText||label;}};
            hub()?.querySelector('#cpPasswordToggle')?.addEventListener('click',()=>{const input=hub().querySelector('#cpPassword'),icon=hub().querySelector('#cpPasswordToggle i');if(input.type==='password'){input.type='text';icon.className='bi bi-eye-slash';}else{input.type='password';icon.className='bi bi-eye';}});
            hub()?.querySelector('#cpPlan')?.addEventListener('change',function(){const option=this.selectedOptions[0],price=Number(option?.dataset.price||0);const e=hub()?.querySelector('#cpBillAmount');if(e)e.value='৳ '+price.toFixed(2);});
            hub()?.querySelector('#cpKickBtn')?.addEventListener('click',async()=>{const m=hub(),username=m?.dataset.username;if(!username)return;if(!confirm('Disconnect active session for '+username+'?'))return;const b=m.querySelector('#cpKickBtn');const run=async()=>{try{const d=window.assertJsonOk(await jsonFetch('/api/customers/kick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));alert(d.message||'Active session disconnected.');await openCustomerProfile(username);}catch(e){alert(e.message||'Unable to disconnect session.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Disconnecting…'});else await run();});
            hub()?.querySelector('#cpMacUnlockBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId||m?.dataset.username;if(!m||!id)return;if(!confirm('Remove the MAC lock for '+(m.dataset.username||'this customer')+'? The customer will then be able to connect from a new router.'))return;const b=m.querySelector('#cpMacUnlockBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});alert(d.message||'MAC lock removed.');await openCustomerProfile(m.dataset.username||id);}catch(e){alert(e.message||'Unable to remove MAC lock.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Unlocking…'});else await run();});
            hub()?.querySelector('#cpMacLockBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId||m?.dataset.username;if(!m||!id)return;const b=m.querySelector('#cpMacLockBtn');const online=(m.querySelector('#modalCustomerLivePill')?.textContent||'').includes('Online');if(online){const liveMac=(m.querySelector('#cpCallerId')?.textContent||'').trim();if(liveMac&&liveMac!=='—'&&!confirm('Lock this line to the connected MAC '+liveMac+'? Only this router will be able to connect.'))return;}const run=async()=>{try{let d;try{d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-lock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});}catch(firstError){if(!/offline/i.test(String(firstError?.message||'')))throw firstError;const typed=window.prompt('Customer is offline. Enter the MAC address to lock (AA:BB:CC:DD:EE:FF):','');if(!typed)return;d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-lock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mac:typed}),timeout:120000});}alert(d.message||'MAC locked.');await openCustomerProfile(m.dataset.username||id);}catch(e){alert(e.message||'Unable to lock MAC.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Locking…'});else await run();});
            hub()?.querySelector('#cpSecretToggle')?.addEventListener('change',async function(){const m=hub(),username=m?.dataset.username;if(!username)return;const enabled=this.checked;const statusInput=hub()?.querySelector('#cpAccountStatus');const prevStatus=statusInput?statusInput.value:'';if(statusInput)statusInput.value=enabled?'active':'suspended';this.disabled=true;try{window.assertJsonOk(await jsonFetch('/api/customers/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,disabled:!enabled,accountStatus:enabled?'active':'suspended'}),timeout:120000}));if(window.__cpDirtyApi)window.__cpDirtyApi.refreshBaseline();}catch(e){this.checked=!enabled;if(statusInput)statusInput.value=prevStatus||(this.checked?'active':'suspended');if(window.__cpDirtyApi)window.__cpDirtyApi.check();alert(e.message||'Unable to update secret state.');}finally{this.disabled=false;}});
            const accountStatusInput=hub()?.querySelector('#cpAccountStatus');
            accountStatusInput?.addEventListener('change',()=>{const status=accountStatusInput.value,toggle=hub()?.querySelector('#cpSecretToggle');if(toggle){toggle.checked=!['suspended','left'].includes(status);}const wrap=hub()?.querySelector('#cpLeftReasonWrap');if(wrap)wrap.classList.toggle('d-none',status!=='left');});
            const cycleInput=hub()?.querySelector('#cpBillingCycle'),daysInput=hub()?.querySelector('#cpBillingDays'),expiryInput=hub()?.querySelector('#cpExpiration'),autoExpire=hub()?.querySelector('#cpAutoExpire');
            cycleInput?.addEventListener('change',()=>{const wrap=hub()?.querySelector('#cpCustomDaysWrap');if(wrap)wrap.classList.toggle('d-none',cycleInput.value!=='custom_days');if(cycleInput.value==='15_days'&&daysInput)daysInput.value='15';else if(cycleInput.value==='30_days'&&daysInput)daysInput.value='30';if(autoExpire&&cycleInput.value!==cycleInput.dataset.initialValue)autoExpire.checked=false;});
            expiryInput?.addEventListener('change',()=>{if(autoExpire&&expiryInput.value!==expiryInput.dataset.initialValue)autoExpire.checked=false;});
            daysInput?.addEventListener('input',()=>{if(autoExpire&&daysInput.value!==daysInput.dataset.initialValue)autoExpire.checked=false;});
            hub()?.querySelector('#cpSyncBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId||m?.dataset.username;if(!m||!id)return;if(!confirm('Sync '+(m.dataset.username||'this customer')+' credentials, expiry and Caller ID/MAC from the panel to MikroTik?'))return;const b=m.querySelector('#cpSyncBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/sync-mikrotik',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});alert(d.message||'Customer synced to MikroTik.');await openCustomerProfile(m.dataset.username||id);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){alert(e.message||'Unable to sync this customer.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Syncing…'});else await run();});
            const saveCpProfile=async()=>{const m=hub(),username=m?.dataset.username;if(!m||!username)throw new Error('Customer username is missing.');const expiry=m.querySelector('#cpExpiration'),cycle=m.querySelector('#cpBillingCycle'),days=m.querySelector('#cpBillingDays'),enforce=m.querySelector('#cpAutoExpire'),accountStatus=m.querySelector('#cpAccountStatus');const requestedStatus=String(accountStatus?.value||'active').toLowerCase();const expiryIso=dateInputToIso(expiry.value)||'';const todayDhaka=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());if(requestedStatus==='expired'&&(!expiryIso||expiryIso>=todayDhaka))throw new Error('To mark this account Expired, set its expiry date to a date before today.');if(requestedStatus==='active'&&expiryIso&&expiryIso<todayDhaka)throw new Error('This expiry date is already past. Update the expiry date before marking the account Active.');const leftReason=m.querySelector('#cpLeftReason')?.value||'';if(requestedStatus==='left'&&!leftReason)throw new Error('Select a reason for leaving.');const billingSettingsChanged=expiry.value!==expiry.dataset.initialValue||cycle.value!==cycle.dataset.initialValue||days.value!==days.dataset.initialValue||String(enforce.checked)!==enforce.dataset.initialValue;const rawPhone=m.querySelector('#cpPhone').value.trim(),phoneDigits=rawPhone.replace(/\D/g,'').replace(/^880(?=1[3-9]\d{8}$)/,'');if(!/^01[3-9]\d{8}$/.test(phoneDigits))throw new Error('Enter a valid 11-digit Bangladesh mobile number (01XXXXXXXXX).');const payload={id:m.dataset.customerId||username,username,fullName:m.querySelector('#cpFullName').value.trim(),phone:phoneDigits,email:m.querySelector('#cpEmail').value.trim(),whatsappPhone:m.querySelector('#cpWhatsappNumber').value.trim(),alternativePhone:m.querySelector('#cpAltPhone').value.trim(),installationAddress:m.querySelector('#cpAddress').value.trim(),areaZone:m.querySelector('#cpAreaZone').value.trim(),oltPonPort:m.querySelector('#cpOltPon').value.trim(),distributionBox:m.querySelector('#cpDistribution').value.trim(),onuMac:m.querySelector('#cpOnuMac').value.trim(),onuSerial:m.querySelector('#cpOnuSerial').value.trim(),fiberDropCore:m.querySelector('#cpFiberCore').value.trim(),profile:m.querySelector('#cpPlan').value,packageProfile:m.querySelector('#cpPlan').value,remoteAddress:m.querySelector('#cpRemoteAddress').value.trim(),expirationDate:dateInputToIso(expiry.value)||'',password:m.querySelector('#cpPassword').value,phoneVerificationToken:hubPhoneVerification.state.token||undefined,emailVerificationToken:hubEmailVerification.state.token||undefined,remarks:m.querySelector('#cpRemarks').value.trim(),billingStatus:m.querySelector('#cpBillingStatus').value,accountStatus:requestedStatus,leftReason:leftReason||undefined,leftNote:m.querySelector('#cpLeftNote')?.value.trim()||undefined,disabled:['suspended','left'].includes(requestedStatus)||(requestedStatus==='expired'?false:!m.querySelector('#cpSecretToggle').checked)};if(billingSettingsChanged){payload.billing_expiry_date=dateInputToIso(expiry.value)||'';payload.billing_cycle=cycle.value;payload.billing_duration_days=cycle.value==='15_days'?15:cycle.value==='30_days'?30:cycle.value==='custom_days'?days.value:null;payload.billing_expiry_override=!enforce.checked;}if(!hubPhoneVerification.isVerified())throw new Error('Verify the phone number first. Send the WhatsApp code and enter it before saving.');const hubEmailValue=m.querySelector('#cpEmail').value.trim();if(hubEmailValue&&!hubEmailVerification.isVerified())throw new Error('Verify the email address first. Send the code and enter it before saving.');const d=window.assertJsonOk(await jsonFetch('/api/customers/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),timeout:120000}));if(typeof showCustomerActionToast==='function')showCustomerActionToast(d.message||'Customer profile saved.');else alert(d.message||'Customer profile synchronized.');await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();};
            const cpSaveBtn=hub()?.querySelector('#cpSaveBtn');
            if(hub()&&cpSaveBtn&&window.FazDirtySave&&window.FazDirtySave.attach){
                window.__cpDirtyApi=window.FazDirtySave.attach({
                    container:hub(),
                    button:cpSaveBtn,
                    mode:'edit',
                    excludeIds:['cpWalletAmount','cpWalletNote','cpPhoneVerifyCode','cpEmailVerifyCode','cpAvatarFileInput','cpNidFrontFileInput','cpNidBackFileInput'],
                    onSave:saveCpProfile
                });
            }else{
                cpSaveBtn?.addEventListener('click',async()=>{const b=cpSaveBtn;hubLoading(b,true,'Saving & Syncing...');try{await saveCpProfile();}catch(e){alert(e.message||'Unable to save customer profile.');}finally{hubLoading(b,false,'Save & Sync');}});
            }
                        // ---- Customer 360 one-time verification + clickable avatar (items 1-2) ----
            const cpvModalEl=()=>document.getElementById('cpVerifyCustomerModal');
            function cpvTargetFromRaw(channel,raw){if(channel==='phone'){const d=String(raw||'').replace(/[^0-9]/g,'');if(/^8801[3-9]\d{8}$/.test(d))return d;if(/^01[3-9]\d{8}$/.test(d))return '88'+d;return '';}return String(raw||'').trim().toLowerCase();}
            function makeHubOneTimeVerify(channel,ids){
                const st={token:'',target:'',timer:null,cooldownUntil:0,done:false};
                const el=id=>document.getElementById(id);
                const setDone=()=>{el(ids.doneBadge)?.classList.toggle('d-none',!st.done);el(ids.codeBox)?.classList.toggle('d-none',st.done);el(ids.sendBtn)?.classList.toggle('d-none',st.done);if(st.done&&el(ids.status))el(ids.status).textContent='Verified.';};
                const startCooldown=s=>{st.cooldownUntil=Date.now()+s*1000;if(st.timer)clearInterval(st.timer);const tick=()=>{const left=Math.ceil((st.cooldownUntil-Date.now())/1000),resend=el(ids.resendBtn);if(left<=0){clearInterval(st.timer);st.timer=null;if(resend){resend.disabled=false;resend.textContent='Resend code';}return;}if(resend){resend.disabled=true;resend.textContent='Resend in '+left+'s';}};tick();st.timer=setInterval(tick,1000);};
                const send=async(btn)=>{const t=st.target,status=el(ids.status);if(!t){if(status)status.textContent=channel==='phone'?'No valid phone number stored for this customer.':'No email address stored for this customer.';return;}const run=async()=>{st.token='';if(status)status.textContent='Sending code...';try{const data=await window.jsonFetchStrict('/api/customers/verify/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',target:t})});el(ids.codeBox)?.classList.remove('d-none');if(status)status.textContent='Code sent. Enter the 6-digit code.';startCooldown(Number(data.retryAfterSeconds)||60);el(ids.codeInput)?.focus();}catch(e){if(status)status.textContent=e.message||'Could not send the code.';}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:'Sending…',restoreDisabled:()=>st.cooldownUntil>Date.now()});else await run();};
                const confirm=async(btn)=>{const code=String(el(ids.codeInput)?.value||'').trim(),status=el(ids.status),m=hub();if(!/^\d{6}$/.test(code)){if(status)status.textContent='Enter the 6-digit code.';return;}const run=async()=>{if(status)status.textContent='Checking code...';try{const checked=await window.jsonFetchStrict('/api/customers/verify/check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',target:st.target,code})});const customerId=m?.dataset.customerId||m?.dataset.username||'';await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/verify/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',token:checked.verificationToken||''})});st.done=true;st.token='';setDone();if(typeof showCustomerActionToast==='function')showCustomerActionToast('Customer verified.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);}catch(e){if(status)status.textContent=e.message||'Invalid code.';}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:'Verifying…'});else await run();};
                el(ids.sendBtn)?.addEventListener('click',function(){void send(this);});
                el(ids.confirmBtn)?.addEventListener('click',function(){void confirm(this);});
                el(ids.resendBtn)?.addEventListener('click',function(){void send(this);});
                return{setTarget(v,done){st.target=cpvTargetFromRaw(channel,v);st.done=Boolean(done);const text=el(ids.targetText);if(text)text.textContent=v||'—';setDone();}};
            }
            const hubOneTimePhoneVerify=makeHubOneTimeVerify('phone',{targetText:'cpvPhoneText',sendBtn:'cpvPhoneSendBtn',codeBox:'cpvPhoneCodeBox',codeInput:'cpvPhoneCode',confirmBtn:'cpvPhoneConfirmBtn',resendBtn:'cpvPhoneResendBtn',status:'cpvPhoneStatus',doneBadge:'cpvPhoneDone'});
            const hubOneTimeEmailVerify=makeHubOneTimeVerify('email',{targetText:'cpvEmailText',sendBtn:'cpvEmailSendBtn',codeBox:'cpvEmailCodeBox',codeInput:'cpvEmailCode',confirmBtn:'cpvEmailConfirmBtn',resendBtn:'cpvEmailResendBtn',status:'cpvEmailStatus',doneBadge:'cpvEmailDone'});
            hub()?.querySelector('#cpVerifyCustomerBtn')?.addEventListener('click',()=>{const m=hub();if(!m)return;const phone=m.querySelector('#cpPhone')?.value||'',email=m.querySelector('#cpEmail')?.value||'';hubOneTimePhoneVerify.setTarget(phone,Boolean(m.dataset.customerVerifiedAt));const emailRow=document.getElementById('cpvEmailRow');const hasEmail=Boolean(String(email).trim());if(emailRow){emailRow.classList.toggle('d-none',!hasEmail);if(hasEmail)hubOneTimeEmailVerify.setTarget(email,Boolean(m.dataset.customerEmailVerifiedAt));}const modal=cpvModalEl();if(!modal)return;if(window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(modal).show();else{modal.style.display='block';modal.classList.add('show');}});
            const cpAvatarInput=()=>document.getElementById('cpAvatarFileInput');
            hub()?.querySelector('#cpCustomerPhotoWrap')?.addEventListener('click',()=>cpAvatarInput()?.click());
            hub()?.querySelector('#cpCustomerPhotoWrap')?.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();cpAvatarInput()?.click();}});
            cpAvatarInput()?.addEventListener('change',async e=>{const file=e.target.files&&e.target.files[0];e.target.value='';if(!file)return;const m=hub(),customerId=m?.dataset.customerId||m?.dataset.username||'';if(!customerId)return;const triggerBtn=document.getElementById('cpvPhotoBtn');const run=async()=>{const form=new FormData();form.append('photo',file);try{const res=await fetch('/api/customers/'+encodeURIComponent(customerId)+'/identity-photos',{method:'POST',credentials:'include',body:form});const data=await res.json().catch(()=>({}));if(!res.ok||data.success===false)throw new Error(data.error||data.message||'Photo upload failed.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(err){alert(err.message||'Photo upload failed.');}};if(triggerBtn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(triggerBtn,run,{busyLabel:'Uploading…'});else await run();});
            const cpUploadIdentitySlot=async(slot,file)=>{const m=hub(),customerId=m?.dataset.customerId||m?.dataset.username||'';if(!customerId||!file)return;const triggerBtn=document.getElementById(slot==='nid_front'?'cpNidFrontUploadBtn':'cpNidBackUploadBtn');const run=async()=>{const form=new FormData();form.append(slot,file);try{const res=await fetch('/api/customers/'+encodeURIComponent(customerId)+'/identity-photos',{method:'POST',credentials:'include',body:form});const data=await res.json().catch(()=>({}));if(!res.ok||data.success===false)throw new Error(data.error||data.message||'Upload failed.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(err){alert(err.message||'Upload failed.');}};if(triggerBtn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(triggerBtn,run,{busyLabel:'Uploading…'});else await run();};
            const cpNidInput=(slot,inputId)=>{const input=document.getElementById(inputId);input?.addEventListener('change',async e=>{const file=e.target.files&&e.target.files[0];e.target.value='';if(file)await cpUploadIdentitySlot(slot,file);});};
            cpNidInput('nid_front','cpNidFrontFileInput');cpNidInput('nid_back','cpNidBackFileInput');
            document.getElementById('cpNidFrontUploadBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidFrontFileInput');input?.removeAttribute('capture');input?.click();});
            document.getElementById('cpNidBackUploadBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidBackFileInput');input?.removeAttribute('capture');input?.click();});
            document.getElementById('cpNidFrontCameraBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidFrontFileInput');if(input){input.setAttribute('capture','environment');input.click();}});
            document.getElementById('cpNidBackCameraBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidBackFileInput');if(input){input.setAttribute('capture','environment');input.click();}});
            document.getElementById('cpvPhotoBtn')?.addEventListener('click',()=>cpAvatarInput()?.click());
            hub()?.querySelector('#cpRenewBtn')?.addEventListener('click',async()=>{const m=hub(),username=m?.dataset.username;if(!username||!confirm('Renew '+username+' for the configured billing cycle?'))return;const b=m.querySelector('#cpRenewBtn');const run=async()=>{try{const d=window.assertJsonOk(await jsonFetch('/api/customers/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));alert(d.message||'Customer renewed.');await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){alert(e.message||'Unable to renew customer.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Renewing…'});else await run();});
            async function adjustCustomerWallet(type){const m=hub(),customerId=m?.dataset.customerId||m?.dataset.username;if(!m||!customerId)return;const amountEl=m.querySelector('#cpWalletAmount'),noteEl=m.querySelector('#cpWalletNote'),statusEl=m.querySelector('#cpWalletStatus');const amount=Number(amountEl?.value||0),note=String(noteEl?.value||'').trim();if(!Number.isFinite(amount)||amount<=0){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent='Enter an amount greater than ৳0.';}return;}if(!note){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent='A reason is required for a manual wallet adjustment.';}return;}const key='wallet-admin-'+Date.now()+'-'+Math.random().toString(36).slice(2,10);const btn=type==='admin_credit'?m.querySelector('#cpWalletCreditBtn'):m.querySelector('#cpWalletDebitBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/wallet/adjust',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({type,amount,note}),timeout:30000});try{const refreshed=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/wallet',{timeout:15000});if(refreshed&&refreshed.wallet)renderCustomer360Wallet(m,refreshed.wallet);}catch(_walletErr){if(Number.isFinite(Number(d.balance))){const balEl=m.querySelector('#cpWalletBalance');if(balEl)balEl.textContent='৳'+Number(d.balance).toFixed(2);const hb=m.querySelector('#cpWalletHeaderBadge');if(hb)hb.textContent='Wallet ৳'+Number(d.balance).toFixed(2);}}if(amountEl)amountEl.value='';if(noteEl)noteEl.value='';if(statusEl){statusEl.className='small mt-2 text-success fw-semibold';statusEl.textContent=(type==='admin_credit'?'Credited ৳':'Debited ৳')+Number(amount).toFixed(2)+(Number.isFinite(Number(d.balance))?'. New balance: ৳'+Number(d.balance).toFixed(2)+'.':'.');}if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent=e.message||'Wallet adjustment failed.';}}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:type==='admin_credit'?'Crediting…':'Debiting…'});else await run();}
        hub()?.querySelector('#cpWalletCreditBtn')?.addEventListener('click',()=>adjustCustomerWallet('admin_credit'));
        hub()?.querySelector('#cpWalletDebitBtn')?.addEventListener('click',()=>adjustCustomerWallet('admin_debit'));
        }

        if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initializeCustomerHub,{once:true});else initializeCustomerHub();
        window.openCustomerProfile=openCustomerProfile;
         window.openCustomerEditModal=openCustomerEditModal;

        async function editCustomer(encodedUsername) {
            return openCustomerProfile(decodeURIComponent(encodedUsername||''));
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
                const data = await jsonFetch('/api/customers?status=all', { cache: 'no-store', timeout: 20000 });
                if (!data || data.success === false || !Array.isArray(data.users || data.customers)) {
                    throw new Error(data?.message || data?.error || 'Unable to load current customer records.');
                }
                let users = Array.isArray(data.users) ? data.users.slice() : data.customers.slice();

                if (filterType === 'online' || filterType === 'offline') {
                    // Require a successful live-session response; never guess network state.
                    const liveData = await jsonFetch('/api/pppoe/active', { cache: 'no-store', timeout: 20000 });
                    if (!liveData || liveData.success === false || !Array.isArray(liveData.sessions)) {
                        throw new Error(liveData?.message || liveData?.error || 'Live MikroTik sessions are unavailable. Online/offline status was not guessed.');
                    }
                    const sessionByUsername = new Map();
                    liveData.sessions.forEach(function(session) {
                        const name = String(session?.username || session?.name || '').trim().toLowerCase();
                        if (name && !sessionByUsername.has(name)) sessionByUsername.set(name, session);
                    });
                    users = users.map(function(user) {
                        const username = String(user?.username || '').trim().toLowerCase();
                        const session = username ? (sessionByUsername.get(username) || null) : null;
                        return {
                            ...user,
                            online: Boolean(session),
                            active: Boolean(session),
                            session: session,
                            session_ip: session?.address || null,
                            session_uptime: session?.uptime || null,
                            session_caller_id: session?.callerId || session?.caller_id || null
                        };
                    }).filter(function(user) {
                        return filterType === 'online' ? user.online : !user.online;
                    });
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
                renderCustomerTable(users);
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
            const online = Boolean(customerStatus(user).online || user.session_ip || live.ip || user.online || user.is_online);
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
                      <span id="quickViewStatus" class="quick-status ${online?'online':'offline'}"><i class="bi bi-circle-fill"></i>${online?'Online':'Offline'}</span>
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
                const liveAvailable = response.liveStatusAvailable !== false && !['timeout','unavailable'].includes(String(response.live_sync||'').toLowerCase());
                const status = modalEl.querySelector('#quickViewStatus');
                if (status) { status.className = 'quick-status ' + (isOnline?'online':'offline'); status.innerHTML = '<i class="bi bi-circle-fill"></i>' + (liveAvailable?(isOnline?'Online':'Offline'):'Live status unavailable'); }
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

        // Customer-facing dates are DD/MM/YYYY; API and date arithmetic use YYYY-MM-DD.
        // Slash dates default to DMY; unambiguous dates are resolved automatically.
        function parseCustomerDate(value, slashOrder = 'DMY') {
            if (value == null || value === '') return null;
            if (value instanceof Date) {
                if (Number.isNaN(value.getTime())) return null;
                return validateCustomerDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
            }
            const raw = String(value).trim();
            if (!raw) return null;
            let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
            if (match) return validateCustomerDate(Number(match[1]), Number(match[2]), Number(match[3]));
            match = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
            if (!match) return null;
            const first = Number(match[1]), second = Number(match[2]), year = Number(match[3]);
            let day, month;
            if (first > 12) { day = first; month = second; }
            else if (second > 12) { month = first; day = second; }
            else if (String(slashOrder).toUpperCase() === 'MDY') { month = first; day = second; }
            else { day = first; month = second; }
            return validateCustomerDate(year, month, day);
        }
        function validateCustomerDate(year, month, day) {
            if (year < 1000 || year > 9999) return null;
            const date = new Date(Date.UTC(year, month - 1, day));
            if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
            return { year, month, day };
        }
        function dateInputToIso(value) {
            const parts = parseCustomerDate(value, 'DMY');
            if (!parts) return '';
            return String(parts.year).padStart(4, '0') + '-' + String(parts.month).padStart(2, '0') + '-' + String(parts.day).padStart(2, '0');
        }
        // Display-only formatter. Never use this result as the RouterOS/API payload.
        function formatMikrotikDate(dateStr) {
            if (!dateStr || dateStr === '-') return '-';
            const parts = parseCustomerDate(dateStr, 'DMY');
            if (!parts) return '';
            const iso = String(parts.year).padStart(4, '0') + '-' +
                String(parts.month).padStart(2, '0') + '-' +
                String(parts.day).padStart(2, '0');
            // Format only a validated calendar date; preserve the canonical date separately.
            const match = iso.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
            return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
        }
        function formatDateForInput(value) {
            const formatted = formatMikrotikDate(value);
            return formatted === '-' ? '' : formatted;
        }
        function initializeCustomerDatePickers(root = document) {
            if (typeof window.flatpickr !== 'function') {
                console.error('[Customer Date Picker] Flatpickr did not load.');
                return;
            }
            const selectors = '#connectionDate, #activationDate, #expirationDate, #cpExpiration';
            const candidates = [];
            if (root instanceof Element && root.matches?.(selectors)) candidates.push(root);
            if (root.querySelectorAll) root.querySelectorAll(selectors).forEach(input => candidates.push(input));
            candidates.forEach(input => {
                if (!(input instanceof HTMLInputElement)) return;
                if (input.type !== 'text') input.type = 'text';
                input.placeholder = 'DD/MM/YYYY';
                input.inputMode = 'numeric';
                input.autocomplete = 'off';
                input.maxLength = 10;
                input.setAttribute('pattern', '\\d{2}/\\d{2}/\\d{4}');
                input.dataset.dateFormat = 'DD/MM/YYYY';
                if (input._flatpickr) return;
                const prior = input.value;
                window.flatpickr(input, {
                    dateFormat: 'd/m/Y',
                    allowInput: true,
                    disableMobile: true,
                    clickOpens: true,
                    onClose(selectedDates, dateStr, instance) {
                        if (!dateStr) {
                            instance.input.setCustomValidity('');
                            return;
                        }
                        const iso = dateInputToIso(dateStr);
                        instance.input.setCustomValidity(iso ? '' : 'Enter a valid date in DD/MM/YYYY format.');
                        if (iso) instance.setDate(iso, false, 'Y-m-d');
                    }
                });
                const iso = dateInputToIso(prior);
                if (iso) input._flatpickr.setDate(iso, false, 'Y-m-d');
            });
        }
        function setCustomerDateValue(input, value) {
            if (!input) return;
            const iso = dateInputToIso(value);
            if (input._flatpickr) input._flatpickr.setDate(iso || '', false, 'Y-m-d');
            else input.value = iso ? formatDateForInput(iso) : '';
            input.setCustomValidity('');
        }
        function localDateValue() {
            const now = new Date();
            const offset = now.getTimezoneOffset();
            return new Date(now.getTime() - offset * 60000).toISOString().slice(0, 10);
        }
        function addCalendarMonths(dateString, months) {
            const base=new Date(String(dateString||"")+"T00:00:00Z"); if(Number.isNaN(base.getTime())) return "";
            const day=base.getUTCDate(), target=new Date(Date.UTC(base.getUTCFullYear(),base.getUTCMonth()+Number(months),1));
            const last=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate(); target.setUTCDate(Math.min(day,last));
            return target.toISOString().slice(0,10);
        }
        let selectedBillingDurationLabel = '1 Month';
        function yesterdayLocalDateValue() {
            const d = new Date(localDateValue() + 'T00:00:00Z');
            d.setUTCDate(d.getUTCDate() - 1);
            return d.toISOString().slice(0, 10);
        }
        function updateCustomerValidityStatus() {
            const input=document.getElementById('expirationDate'), badge=document.getElementById('customerStatusPreview'); if(!input||!badge) return;
            const expirationIso=dateInputToIso(input.value);
            if(!expirationIso){badge.className='badge bg-secondary-subtle text-secondary border border-secondary-subtle px-3 py-2';badge.textContent=input.value?'Status: Enter DD/MM/YYYY':'Status: Select expiration date';return;}
            const expired=expirationIso<=localDateValue(); badge.className=expired?'badge bg-danger-subtle text-danger border border-danger-subtle px-3 py-2':'badge bg-success-subtle text-success border border-success-subtle px-3 py-2'; badge.textContent=expired?'Status: Expired (Expired Profile)':'Status: Active';
        }
        function applyBillingPreset(months, label) {
            const activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'); if(!activation||!expiration)return;
            const activationIso=dateInputToIso(activation.value)||localDateValue();
            setCustomerDateValue(activation,activationIso);
            setCustomerDateValue(expiration,addCalendarMonths(activationIso,months));
            selectedBillingDurationLabel=label||(months===12?'1 Year':months+' Month'+(months===1?'':'s'));
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',Number(btn.dataset.months)===Number(months)));
            updateCustomerValidityStatus();
        }
        function applyExpiredPreset() {
            const activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'); if(!activation||!expiration)return;
            const activationIso=dateInputToIso(activation.value)||localDateValue();
            setCustomerDateValue(activation,activationIso);
            setCustomerDateValue(expiration,yesterdayLocalDateValue());
            const billingStatus=document.getElementById('customerBillingStatus');
            if(billingStatus)billingStatus.value='unpaid';
            selectedBillingDurationLabel='Expired';
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',btn.dataset.preset==='expired'));
            updateCustomerValidityStatus();
        }
        async function prefillNextPppoeUsername() {
            const editId=document.getElementById('customerEditId')?.value||'';
            const input=document.getElementById('username');
            if(editId||!input||input.value.trim())return;
            try{
                const data=await jsonFetch('/api/customers/next-username',{timeout:8000});
                if(data&&data.success&&data.nextUsername&&!input.value.trim()&&!(document.getElementById('customerEditId')?.value)){
                    input.value=String(data.nextUsername);
                }
            }catch(_){/* keep field empty and editable if lookup fails */}
        }
        function syncActivationDate(){const activation=document.getElementById('activationDate'),expiration=document.getElementById('expirationDate');if(!activation||!expiration)return;const activationIso=dateInputToIso(activation.value)||localDateValue();if(!dateInputToIso(activation.value))setCustomerDateValue(activation,activationIso);setCustomerDateValue(expiration,addCalendarMonths(activationIso,1));document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));updateCustomerValidityStatus();}


        async function loadCustomerPackages(selectedProfile = '') {
            const select = document.getElementById('packageSelect');
            if (!select) return;
            select.innerHTML = '<option value="">Loading packages...</option>';
            try {
                const data = await jsonFetch('/api/packages');
                const packages = data.packages || [];
                if (!packages.length) {
                    select.innerHTML = '<option value="">No packages configured</option>';
                    applyCustomerPackagePrice();
                    return;
                }
                select.innerHTML = '<option value="">Select a package / profile</option>' + packages.map(pkg => {
                    const price = Number(pkg.price || 0);
                    return '<option value="' + escapeHtml(pkg.profile || pkg.name) + '" data-price="' + price.toFixed(2) + '" data-pool-name="' + escapeHtml(pkg.poolName || '') + '" data-pool-range="' + escapeHtml(pkg.poolRanges || '') + '">' +
                        escapeHtml(pkg.name || pkg.profile) + ' — ৳' + price.toFixed(2) + (pkg.poolRanges ? ' · ' + escapeHtml(pkg.poolRanges) : '') + '</option>';
                }).join('');
                if (selectedProfile) select.value = selectedProfile;
                applyCustomerPackagePrice();
            } catch (error) {
                select.innerHTML = '<option value="">Unable to load packages</option>';
                const hint = document.getElementById('packagePriceHint');
                if (hint) hint.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>' + escapeHtml(error.message);
            }
        }

        let selectedCustomerPackageRate = 0;
        function applyCustomerPackagePrice() {
            const select = document.getElementById('packageSelect');
            const hint = document.getElementById('packagePriceHint');
            if (!select) return;
            const option = select.options[select.selectedIndex];
            selectedCustomerPackageRate = option ? Number(option.dataset.price || 0) : 0;
            const poolRange = option ? (option.dataset.poolRange || '') : '';
            if (select.value) {
                if (hint) hint.innerHTML = '<i class="bi bi-check-circle-fill me-1 text-success"></i>Package rate: <strong>৳' + selectedCustomerPackageRate.toFixed(2) + '</strong>' + (poolRange ? ' · IP Pool: <span class="font-monospace">' + escapeHtml(poolRange) + '</span>' : '') + '. Rate is linked automatically.';
            } else {
                if (hint) hint.innerHTML = '<i class="bi bi-info-circle me-1"></i>Select a package/profile to load its linked rate and IP pool.';
            }
        }

        async function showAddCustomerForm() {
            purgeStuckBackdrops(); switchView('add-customer');
            const form=document.getElementById('addCustomerForm'); if(form){form.reset();form.classList.remove('was-validated');}
            phoneVerification.reset();emailVerification.reset();
            const today=localDateValue(), connection=document.getElementById('connectionDate'), activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'), editId=document.getElementById('customerEditId');
            setCustomerDateValue(connection,today);setCustomerDateValue(activation,today);setCustomerDateValue(expiration,addCalendarMonths(today,1));if(editId)editId.value='';
            selectedBillingDurationLabel='1 Month';
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',Number(btn.dataset.months)===1));updateCustomerValidityStatus();
            await Promise.all([loadCustomerPackages(), prefillNextPppoeUsername()]);
            const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-person-plus-fill me-1"></i><span>Save & Provision Customer</span>';
            if(window.__customerFormDirtyApi)window.__customerFormDirtyApi.setMode('create','<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>');
            if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
        }

        document.getElementById('packageSelect')?.addEventListener('change', applyCustomerPackagePrice);
        document.getElementById('customerBillingCycle')?.addEventListener('change',function(){const w=document.getElementById('customerBillingDaysWrap');if(w)w.classList.toggle('d-none',this.value!=='custom_days');});
        document.getElementById('activationDate')?.addEventListener('change', syncActivationDate);
        document.getElementById('expirationDate')?.addEventListener('change', function(){selectedBillingDurationLabel='';document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));updateCustomerValidityStatus();});
        document.querySelectorAll('.billing-preset').forEach(btn=>btn.addEventListener('click',function(){if(this.dataset.preset==='expired'){applyExpiredPreset();}else{applyBillingPreset(Number(this.dataset.months),this.dataset.label);}}));
        document.getElementById('toggleCustomerPassword')?.addEventListener('click', function(){
            const input=document.getElementById('password');
            if(!input) return;
            const visible=input.type==='text';
            input.type=visible?'password':'text';
            this.innerHTML='<i class="bi '+(visible?'bi-eye':'bi-eye-slash')+'"></i>';
        });

        document.getElementById('addCustomerForm').addEventListener('reset', function(){
            setTimeout(function(){
                const dateInput=document.getElementById('connectionDate');
                if(dateInput) setCustomerDateValue(dateInput,localDateValue());
                applyCustomerPackagePrice();
                if(identityPhotosPreserveAfterReset){identityPhotosPreserveAfterReset=false;}else{clearIdentityPhotos();}
                phoneVerification.reset();emailVerification.reset();
                clearDuplicatePhoneError();clearNidOcrState();clearCustomerLocation();
                document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));
                document.getElementById('addCustomerForm').querySelectorAll('#connectionDate, #activationDate, #expirationDate').forEach(input => { if (input._flatpickr) input._flatpickr.clear(); });
                void prefillNextPppoeUsername();
            },0);
        });

        const customerActorRole = String(document.body?.dataset?.userRole || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        const isCustomerAdmin = ['super_admin', 'admin'].includes(customerActorRole) || customerActorRole === 'tenant_admin';
        let customerPopOptions = [];
        let customerPopOptionsLoaded = false;
        let customerPopOptionsPromise = null;
        let customerFilterPopOptions = [];
        let customerFilterPopOptionsLoaded = false;
        let customerFilterPopOptionsPromise = null;

        function setCustomerPopStatus(message, state) {
            const status = document.getElementById('customerPopStatus');
            if (!status) return;
            status.className = 'small mt-2 ' + (state === 'error' ? 'text-danger' : state === 'success' ? 'text-success' : 'text-muted');
            status.textContent = message || '';
        }

        function renderCustomerPopOptions(selectedId, isEdit) {
            const select = document.getElementById('customerPopSelect');
            if (!select) return;
            const selected = selectedId == null ? '' : String(selectedId);
            const sorted = [...customerPopOptions].sort((a,b) => String(a.name || '').localeCompare(String(b.name || '')));
            select.replaceChildren(new Option('Select an active POP…', ''));
            sorted.forEach(pop => select.add(new Option(String(pop.name || ('POP #' + pop.id)) + (pop.area_zone ? ' · ' + pop.area_zone : ''), String(pop.id))));
            if (selected && sorted.some(pop => String(pop.id) === selected)) select.value = selected;
            else if (!isEdit) {
                setCustomerPopStatus('Choose a reseller-owned POP to assign this customer. Leave the selection empty to use the core/direct default.', 'success');
            } else if (selected) {
                select.add(new Option('Current assignment · POP #' + selected, selected, true, true));
                setCustomerPopStatus('Current POP is not in the active options list; its assignment is preserved unless an administrator selects another POP.', 'error');
            }
            select.dataset.initialValue = selected;
        }

        async function ensureCustomerPopOptions() {
            if (customerPopOptionsLoaded) return customerPopOptions;
            if (!customerPopOptionsPromise) {
                customerPopOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/pops/options', {
                            credentials: 'include',
                            headers: { Accept: 'application/json' }
                        });
                        const data = await response.json();
                        if (!response.ok || data.success === false) {
                            throw new Error(data.message || 'POP options request failed (HTTP ' + response.status + ').');
                        }
                        if (!Array.isArray(data.pops)) {
                            throw new Error('POP options response is invalid.');
                        }
                        customerPopOptions = data.pops;
                        customerPopOptionsLoaded = true;
                        return customerPopOptions;
                    } catch (error) {
                        console.error('[CUSTOMER POP UI] Unable to load active POP options:', error);
                        customerPopOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerPopOptionsPromise;
        }

        async function ensureCustomerFilterPopOptions() {
            if (customerFilterPopOptionsLoaded) return customerFilterPopOptions;
            if (!customerFilterPopOptionsPromise) {
                customerFilterPopOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/pops', { credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } });
                        const data = await response.json();
                        if (!response.ok || data.success === false || !Array.isArray(data.pops)) throw new Error(data.message || 'POP filter list is unavailable.');
                        customerFilterPopOptions = data.pops;
                        customerFilterPopOptionsLoaded = true;
                        return customerFilterPopOptions;
                    } catch (error) {
                        customerFilterPopOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerFilterPopOptionsPromise;
        }

        let customerZoneOptions = [];
        let customerZoneOptionsLoaded = false;
        let customerZoneOptionsPromise = null;
        window.invalidateCustomerZonesCache = function() { customerZoneOptionsLoaded = false; customerZoneOptionsPromise = null; };

        async function ensureCustomerZoneOptions() {
            if (customerZoneOptionsLoaded) return customerZoneOptions;
            if (!customerZoneOptionsPromise) {
                customerZoneOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/zones', { credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } });
                        const data = await response.json();
                        if (!response.ok || data.success === false || !Array.isArray(data.zones)) throw new Error(data.message || 'Zone list unavailable.');
                        customerZoneOptions = data.zones;
                        customerZoneOptionsLoaded = true;
                        return customerZoneOptions;
                    } catch (error) {
                        customerZoneOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerZoneOptionsPromise;
        }

        function renderCustomerZoneOptions(selectedZoneId, filterPopId) {
            const select = document.getElementById('customerZoneSelect');
            if (!select) return;
            const selected = selectedZoneId == null ? '' : String(selectedZoneId);
            const popKey = filterPopId == null ? '' : String(filterPopId).trim();
            const activeZones = customerZoneOptions.filter(z => z && (z.is_active !== false || String(z.id) === selected));
            const visible = popKey
                ? activeZones.filter(z => z.pop_id == null || String(z.pop_id) === popKey || String(z.id) === selected)
                : activeZones;
            select.replaceChildren(new Option('All / No zone assigned', ''));
            visible.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).forEach(z => {
                const label = String(z.name || ('Zone #' + z.id)) + (z.pop_name && !popKey ? ' · ' + z.pop_name : '');
                const opt = new Option(label, String(z.id));
                if (z.pop_id != null) opt.dataset.popId = String(z.pop_id);
                opt.dataset.zoneName = String(z.name || '');
                select.add(opt);
            });
            if (selected && Array.from(select.options).some(o => o.value === selected)) select.value = selected;
            else select.value = '';
        }

        async function loadCustomerZoneOptions(selectedZoneId, filterPopId) {
            try {
                await ensureCustomerZoneOptions();
                renderCustomerZoneOptions(selectedZoneId, filterPopId);
                bindCustomerZoneCascade();
            } catch (_) {}
        }

        function bindCustomerZoneCascade() {
            const popSel = document.getElementById('customerPopSelect');
            const zoneSel = document.getElementById('customerZoneSelect');
            if (popSel && !popSel.dataset.zoneCascadeBound) {
                popSel.dataset.zoneCascadeBound = '1';
                popSel.addEventListener('change', () => {
                    const currentZone = zoneSel ? zoneSel.value : '';
                    renderCustomerZoneOptions(currentZone, popSel.value);
                });
            }
            if (zoneSel && !zoneSel.dataset.zoneCascadeBound) {
                zoneSel.dataset.zoneCascadeBound = '1';
                zoneSel.addEventListener('change', () => {
                    const opt = zoneSel.options[zoneSel.selectedIndex];
                    if (opt && opt.dataset && opt.dataset.popId && popSel && popSel.value !== opt.dataset.popId) {
                        if (Array.from(popSel.options).some(o => o.value === opt.dataset.popId)) {
                            popSel.value = opt.dataset.popId;
                        }
                    }
                    const areaInput = document.getElementById('areaZone');
                    if (areaInput && opt && opt.dataset && opt.dataset.zoneName && !areaInput.value.trim()) {
                        areaInput.value = opt.dataset.zoneName;
                    }
                });
            }
            const quickBtn = document.getElementById('customerQuickAddZoneBtn');
            const quickBox = document.getElementById('customerQuickZoneBox');
            const quickSave = document.getElementById('customerQuickZoneSave');
            const quickCancel = document.getElementById('customerQuickZoneCancel');
            const quickName = document.getElementById('customerQuickZoneName');
            const quickStatus = document.getElementById('customerQuickZoneStatus');
            if (quickBtn && !quickBtn.dataset.bound) {
                quickBtn.dataset.bound = '1';
                quickBtn.addEventListener('click', () => {
                    if (quickBox) { quickBox.classList.toggle('d-none'); if (!quickBox.classList.contains('d-none') && quickName) quickName.focus(); }
                });
                quickCancel?.addEventListener('click', () => {
                    if (quickBox) quickBox.classList.add('d-none');
                    if (quickName) quickName.value = '';
                    if (quickStatus) quickStatus.textContent = '';
                });
                quickSave?.addEventListener('click', async () => {
                    const name = String(quickName?.value || '').trim();
                    if (!name) { if (quickStatus) { quickStatus.className = 'small mt-1 text-danger'; quickStatus.textContent = 'Enter a zone name.'; } return; }
                    const run = async () => {
                        const popIdVal = popSel && popSel.value ? Number(popSel.value) : null;
                        const resp = await fetch('/api/zones', {
                            method: 'POST', credentials: 'include',
                            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                            body: JSON.stringify({ name, pop_id: popIdVal })
                        });
                        const data = await resp.json();
                        if (!resp.ok || data.success === false || !data.zone) throw new Error(data.message || 'Unable to create zone.');
                        window.invalidateCustomerZonesCache();
                        await ensureCustomerZoneOptions();
                        renderCustomerZoneOptions(String(data.zone.id), popSel ? popSel.value : '');
                        const areaInput = document.getElementById('areaZone');
                        if (areaInput && !areaInput.value.trim()) areaInput.value = data.zone.name;
                        if (quickName) quickName.value = '';
                        if (quickStatus) { quickStatus.className = 'small mt-1 text-success'; quickStatus.textContent = 'Zone "' + data.zone.name + '" added & selected.'; }
                        setTimeout(() => { if (quickBox) quickBox.classList.add('d-none'); if (quickStatus) quickStatus.textContent = ''; }, 900);
                    };
                    try {
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(quickSave, run, { busyLabel: 'Adding…' });
                        else await run();
                    } catch (err) {
                        if (quickStatus) { quickStatus.className = 'small mt-1 text-danger'; quickStatus.textContent = err.message || 'Unable to add zone.'; }
                    }
                });
            }
        }

        async function loadCustomerPopOptions(selectedId, isEdit) {
            const adminControls = document.getElementById('customerPopAdminControls');
            const resellerView = document.getElementById('customerPopResellerView');
            if (!isCustomerAdmin) {
                adminControls?.classList.add('d-none');
                resellerView?.classList.remove('d-none');
                const locked = document.getElementById('customerPopLockedLabel');
                if (locked) locked.textContent = selectedId ? 'Assigned POP #' + selectedId + ' · Locked' : 'Assigned POP unavailable · Locked';
                return false;
            }
            adminControls?.classList.remove('d-none');
            resellerView?.classList.add('d-none');
            try {
                setCustomerPopStatus('Loading active POPs…');
                await ensureCustomerPopOptions();
                renderCustomerPopOptions(selectedId, isEdit);
                if (!document.getElementById('customerPopStatus')?.classList.contains('text-danger')) {
                    setCustomerPopStatus(isEdit ? 'Current customer POP loaded. Review before changing.' : 'Active POPs loaded. Choose one to assign; leave empty for the core/direct default.', 'success');
                }
                if (!isEdit) void loadCustomerZoneOptions('', selectedId || '');
                return true;
            } catch (error) {
                const select = document.getElementById('customerPopSelect');
                if (select) select.replaceChildren(new Option(isEdit ? 'Keep current assignment (POP #' + (selectedId || 'unknown') + ')' : 'Use core/direct default routing', ''));
                setCustomerPopStatus((error.message || 'POP options could not be loaded.') + ' The customer form remains available. ' + (isEdit ? 'Existing assignment will be preserved.' : 'The server will apply its canonical core/direct default when no reseller POP is selected.') + ' Use Retry POP list when ready.', 'error');
                return false;
            }
        }

        function bindCustomerPopSearch() {
            const search = document.getElementById('customerPopSearch'), select = document.getElementById('customerPopSelect');
            if (!search || !select || search.dataset.bound) return;
            search.dataset.bound = '1';
            search.addEventListener('input', () => {
                const term = search.value.trim().toLowerCase();
                Array.from(select.options).forEach(option => {
                    const pop = customerPopOptions.find(item => String(item.id) === option.value);
                    option.hidden = Boolean(term) && Boolean(option.value) && !(String(pop?.name || '').toLowerCase().includes(term) || String(pop?.area_zone || '').toLowerCase().includes(term));
                });
            });
        }

        document.getElementById('customerPopRetry')?.addEventListener('click', async () => {
            customerPopOptionsLoaded = false;
            await loadCustomerPopOptions(document.getElementById('customerEditId')?.value ? document.getElementById('customerPopSelect')?.value : '', Boolean(document.getElementById('customerEditId')?.value));
        });

        async function handleCustomerSubmit(e, opts) {
            if (e) e.preventDefault();
            const managedByDirtySave = Boolean(opts && opts.managedByDirtySave);

            const form = e?.currentTarget || document.getElementById('addCustomerForm');
            const submitBtn = document.getElementById('saveCustomerBtn') || document.querySelector('#addCustomerForm button[type="submit"]');
            const originalText = submitBtn ? submitBtn.innerHTML : 'Save';

            if (!managedByDirtySave && submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Saving to MikroTik...';
            }

            try {
                if (!form) throw new Error('Customer form was not found.');

                if (!form.checkValidity()) {
                    form.classList.add('was-validated');
                    throw new Error('Please complete all required customer fields.');
                }

                const valueOf = (id, fallback = '') => document.getElementById(id)?.value ?? fallback;
                const select = document.getElementById('packageSelect');
                const profile = String(valueOf('packageSelect')).trim();
                const option = select?.options?.[select.selectedIndex] || null;
                const editId = String(valueOf('customerEditId')).trim();

                const payload = {
                    ...(isCustomerAdmin && String(valueOf('customerPopSelect')).trim() && (!editId || String(valueOf('customerPopSelect')).trim() !== String(document.getElementById('customerPopSelect')?.dataset.initialValue || '').trim()) ? { pop_id: String(valueOf('customerPopSelect')).trim() } : {}),
                    ...(document.getElementById('customerZoneSelect') ? { zone_id: String(valueOf('customerZoneSelect')).trim() || null } : {}),
                    name: String(valueOf('fullName')).trim(),
                    fullName: String(valueOf('fullName')).trim(),
                    phone: String(valueOf('phoneNumber')).trim(),
                    connectionDate: dateInputToIso(valueOf('connectionDate')) || '',
                    activationDate: dateInputToIso(valueOf('activationDate')) || '',
                    expirationDate: dateInputToIso(valueOf('expirationDate')) || '',
                    username: String(valueOf('username')).trim(),
                    password: String(valueOf('password')).trim(),
                    package: option?.textContent?.split(' — ৳')[0]?.trim() || profile,
                    profile,
                    packageProfile: profile,
                    email: String(valueOf('customerEmail')).trim(),


                    package_id: option?.dataset?.packageId || option?.value || '',
                    nid: String(valueOf('nidNumber')).trim(),
                    installationAddress: String(valueOf('installationAddress')).trim(),
                    latitude: String(valueOf('customerLatitude')).trim(),
                    longitude: String(valueOf('customerLongitude')).trim(),
                    locationUrl: String(valueOf('customerLocationUrl')).trim(),
                    areaZone: String(valueOf('areaZone')).trim(),
                    fiberBox: String(valueOf('fiberBox')).trim(),
                    alternativePhone: String(valueOf('alternativePhone')).trim(),
                    oltDeviceId: String(valueOf('customerOltDevice')).trim() || undefined,
                    distributionBox: String(valueOf('fiberBox')).trim(),
                    fiberDropCore: String(valueOf('fiberDropCore')).trim(),
                    billingCycle: String(valueOf('customerBillingCycle')||'monthly'),
                    billingDurationDays: String(valueOf('customerBillingDays')).trim(),
                    durationLabel: selectedBillingDurationLabel || undefined,
                    billingStatus: String(valueOf('customerBillingStatus')||'unpaid'),
                    billingExpiryOverride: !Boolean(document.getElementById('customerAutoExpire')?.checked),
                    billing_expiry_override: !Boolean(document.getElementById('customerAutoExpire')?.checked),
                    disabled: !Boolean(document.getElementById('customerAccountEnabled')?.checked),
                    remarks: String(valueOf('customerRemarks')).trim(),
                    phoneVerificationToken: phoneVerification.state.token || undefined,
                    emailVerificationToken: emailVerification.state.token || undefined
                };

                const requiredFields = [
                    ['fullName', payload.fullName],
                    ['phoneNumber', payload.phone],
                    ['connectionDate', payload.connectionDate],
                    ['username', payload.username],
                    ['password', payload.password],
                    ['packageSelect', payload.profile],
                    ['activationDate', payload.activationDate],
                    ['expirationDate', payload.expirationDate]
                ];
                const missingField = requiredFields.find(([id, value]) =>
                    !document.getElementById(id) || !String(value || '').trim()
                );

                if (missingField) {
                    throw new Error('Customer form field is missing or empty: ' + missingField[0]);
                }

                if (duplicatePhoneState.exists) {
                    throw new Error(duplicatePhoneState.message || 'This phone number already belongs to an existing customer.');
                }

                if (!phoneVerification.isVerified()) {
                    throw new Error('Verify the phone number first. Send the WhatsApp code and enter it before saving.');
                }
                const emailValue = String(payload.email || '').trim();
                if (emailValue && !emailVerification.isVerified()) {
                    throw new Error('Verify the email address first. Send the code and enter it before saving.');
                }

                const endpoint = editId
                    ? '/api/customers/' + encodeURIComponent(editId)
                    : '/api/customers';

                const response = await fetch(endpoint, {
                    method: editId ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify(payload)
                });

                const data = await response.json().catch(() => ({}));

                if (!response.ok || data.success === false) {
                    throw new Error(data.message || data.error || ('Server returned HTTP ' + response.status));
                }
                const photoCustomerKey = (data.customer && data.customer.id) || editId || '';
                let identityPhotoWarning = '';
                if (photoCustomerKey) {
                    identityPhotoWarning = await uploadIdentityPhotos(photoCustomerKey);
                    if (identityPhotoWarning) identityPhotosPreserveAfterReset = true;
                } else if (identityPhotosHaveChanges()) {
                    identityPhotoWarning = 'The saved customer id is missing, so the identity photos were not uploaded.';
                    identityPhotosPreserveAfterReset = true;
                }

                // A successful API response means the customer record is saved. If RouterOS is
                // temporarily unavailable, keep the saved record and show its pending status instead
                // of treating the save as a failure (which could cause duplicate retries).
                alert((data.message || (editId
                    ? 'Customer updated successfully in MikroTik.'
                    : 'Customer saved and provisioned successfully in MikroTik.'))
                    + (identityPhotoWarning ? '\n\nIdentity photos were not uploaded: ' + identityPhotoWarning : ''));

                resetCustomerForm();
                if(editId){const editModalEl=document.getElementById('customerEditFormModal');if(editModalEl&&window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(editModalEl).hide();}

                if (typeof loadCustomerSection === 'function') {
                    await loadCustomerSection('all', 'all_customer');
                } else if (typeof window.loadCustomers === 'function') {
                    await window.loadCustomers();
                }
            } catch (error) {
                console.error('[CUSTOMER UI] Submission error:', error);
                alert('Failed to Provision: ' + (error?.message || 'Unknown server or MikroTik error'));
                if (managedByDirtySave) throw error;
            } finally {
                if (!managedByDirtySave && submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = originalText;
                }
            }
        }

        // ---- Dynamic OLT Device & Splitter/TJ-Box suggestions for Add/Edit Customer ----
        let customerOltDataCache = { devices: [], splitters: [], loadedAt: 0 };
        async function loadCustomerNetworkOptions(force = false) {
            const oltSel = document.getElementById('customerOltDevice');
            const splitterList = document.getElementById('splitterBoxSuggestions');
            if (!oltSel && !splitterList) return;

            const fresh = !force && customerOltDataCache.loadedAt && (Date.now() - customerOltDataCache.loadedAt < 30000);
            if (!fresh) {
                try {
                    const devRes = await jsonFetch('/api/devices', { timeout: 10000 });
                    const list = Array.isArray(devRes) ? devRes : (Array.isArray(devRes?.devices) ? devRes.devices : []);
                    const olts = list.filter(d => String(d.deviceType || '').toLowerCase() === 'olt');
                    const labels = new Set();
                    await Promise.all(olts.map(async d => {
                        try {
                            const inv = await jsonFetch('/api/olt/' + encodeURIComponent(d.id) + '/inventory', { timeout: 12000 });
                            for (const o of (Array.isArray(inv?.onus) ? inv.onus : [])) {
                                if (o.splitterLabel) labels.add(String(o.splitterLabel).trim());
                                if (o.customer?.fiberBox) labels.add(String(o.customer.fiberBox).trim());
                            }
                        } catch (_) {}
                    }));
                    customerOltDataCache = {
                        devices: olts,
                        splitters: [...labels].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
                        loadedAt: Date.now()
                    };
                } catch (e) {
                    console.warn('[Customer Form] Dynamic OLT/splitter options unavailable:', e?.message || e);
                    return;
                }
            }

            if (oltSel) {
                const prevOlt = oltSel.value;
                oltSel.innerHTML = '<option value="">Select registered OLT (optional)</option>' +
                    customerOltDataCache.devices.map(d => '<option value="' + escapeHtml(d.id) + '">' + escapeHtml(d.name || ('OLT #' + d.id)) + (d.managementIp ? ' (' + escapeHtml(d.managementIp) + ')' : '') + '</option>').join('');
                if (prevOlt && customerOltDataCache.devices.some(d => String(d.id) === prevOlt)) oltSel.value = prevOlt;
            }
            if (splitterList) {
                splitterList.innerHTML = customerOltDataCache.splitters.map(l => '<option value="' + escapeHtml(l) + '"></option>').join('');
            }
        }
        window.loadCustomerNetworkOptions = loadCustomerNetworkOptions;
        document.getElementById('customerComplianceCollapse')?.addEventListener('show.bs.collapse', () => {
            void loadCustomerNetworkOptions();
        });


        // ---- Customer contact verification: WhatsApp OTP for phone, email OTP for email ----
        // Verification is mandatory: the phone must be verified before a customer can be
        // created, and an email (when entered) must be verified too. A changed phone/email
        // needs a fresh code; an unchanged value keeps the stored stamp (legacy NULL included).
        function makeVerificationController(channel, ids) {
            const state = { verified: false, codeSent: false, token: '', target: '', original: '', originalVerified: false, cooldownUntil: 0, timer: null };
            const els = {};
            ['verifyBtn', 'badge', 'unverifiedBadge', 'box', 'codeInput', 'confirmBtn', 'resendBtn', 'status'].forEach(k => { els[k] = document.getElementById(ids[k]); });
            const input = () => document.getElementById(ids.input);
            function targetFromRaw(rawValue) {
                if (channel === 'phone') {
                    const digits = String(rawValue || '').replace(/[^0-9]/g, '');
                    if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
                    if (/^01[3-9]\d{8}$/.test(digits)) return '88' + digits;
                    return '';
                }
                return String(rawValue || '').trim().toLowerCase();
            }
            function target() { return targetFromRaw(input()?.value || ''); }
            function render() {
                const t = target();
                const showVerified = (state.verified && state.target && state.target === t) || (state.original && state.original === t && state.originalVerified);
                const showCodeBox = !showVerified && state.codeSent && Boolean(state.target) && state.target === t;
                if (els.badge) els.badge.classList.toggle('d-none', !showVerified);
                if (els.unverifiedBadge) els.unverifiedBadge.classList.toggle('d-none', showVerified || (channel === 'email' && !t));
                if (els.verifyBtn) els.verifyBtn.classList.toggle('d-none', showVerified);
                if (els.box) els.box.classList.toggle('d-none', !showCodeBox);
                if (els.status && showVerified) els.status.textContent = 'Verified.';
            }
            function clear() {
                state.verified = false; state.codeSent = false; state.token = ''; state.target = '';
                if (state.timer) { clearInterval(state.timer); state.timer = null; }
                if (els.codeInput) els.codeInput.value = '';
                if (els.resendBtn) { els.resendBtn.disabled = false; els.resendBtn.textContent = 'Resend code'; }
                render();
            }
            function startCooldown(seconds) {
                state.cooldownUntil = Date.now() + seconds * 1000;
                if (state.timer) clearInterval(state.timer);
                const tick = () => {
                    const left = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
                    if (left <= 0) { clearInterval(state.timer); state.timer = null; if (els.resendBtn) { els.resendBtn.disabled = false; els.resendBtn.textContent = 'Resend code'; } return; }
                    if (els.resendBtn) { els.resendBtn.disabled = true; els.resendBtn.textContent = 'Resend in ' + left + 's'; }
                };
                tick();
                state.timer = setInterval(tick, 1000);
            }
            async function send(triggerBtn) {
                const t = target();
                if (!t) {
                    if (els.box) els.box.classList.add('d-none');
                    alert(channel === 'phone' ? 'Enter a valid Bangladesh mobile number first.' : 'Enter a valid email address first.');
                    return;
                }
                const run = async () => {
                    state.verified = false; state.codeSent = false; state.token = ''; state.target = t;
                    try {
                        const res = await fetch('/api/customers/verify/send', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, credentials: 'include', body: JSON.stringify({ channel: channel === 'phone' ? 'whatsapp' : 'email', target: t }) });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || data.success === false) throw new Error(data.message || 'Could not send the code.');
                        state.codeSent = true;
                        render();
                        if (els.status) els.status.textContent = 'Code sent. Enter the 6-digit code.';
                        startCooldown(Number(data.retryAfterSeconds) || 60);
                        els.codeInput?.focus();
                    } catch (error) {
                        state.codeSent = false;
                        render();
                        alert(error.message || 'Could not send the code.');
                    }
                };
                const btn = triggerBtn || els.verifyBtn;
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) {
                    await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Sending…', restoreDisabled: () => btn === els.resendBtn && state.cooldownUntil > Date.now() });
                } else {
                    await run();
                }
            }
            async function confirm(triggerBtn) {
                const code = String(els.codeInput?.value || '').trim();
                if (!/^\d{6}$/.test(code)) { if (els.status) els.status.textContent = 'Enter the 6-digit code.'; return; }
                const run = async () => {
                    if (els.status) els.status.textContent = 'Checking code...';
                    try {
                        const res = await fetch('/api/customers/verify/check', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, credentials: 'include', body: JSON.stringify({ channel: channel === 'phone' ? 'whatsapp' : 'email', target: state.target || target(), code }) });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || data.success === false) throw new Error(data.message || 'Invalid code.');
                        state.verified = true; state.token = data.verificationToken || '';
                        render();
                    } catch (error) {
                        if (els.status) els.status.textContent = error.message || 'Invalid code.';
                    }
                };
                const btn = triggerBtn || els.confirmBtn;
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) {
                    await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Verifying…' });
                } else {
                    await run();
                }
            }
            function isVerified() {
                const t = target();
                if (state.verified && state.target && state.target === t) return true;
                if (state.original && state.original === t) return true;
                return false;
            }
            function setOriginal(rawValue, verifiedAt) {
                state.original = targetFromRaw(rawValue);
                state.originalVerified = Boolean(verifiedAt);
                state.verified = false; state.token = ''; state.target = '';
                render();
            }
            function reset() { state.original = ''; state.originalVerified = false; clear(); }
            els.verifyBtn?.addEventListener('click', function () { void send(this); });
            els.confirmBtn?.addEventListener('click', function () { void confirm(this); });
            els.resendBtn?.addEventListener('click', function () { void send(this); });
            input()?.addEventListener('input', () => {
                const t = target();
                if (state.verified && state.target === t) return;
                if (state.original && state.original === t) { state.verified = false; state.target = ''; render(); return; }
                if (state.verified) clear(); else render();
            });
            return { state, isVerified, setOriginal, reset, render };
        }
        const phoneVerification = makeVerificationController('phone', { input: 'phoneNumber', verifyBtn: 'phoneVerifyBtn', badge: 'phoneVerifiedBadge', unverifiedBadge: 'phoneUnverifiedBadge', box: 'phoneVerifyBox', codeInput: 'phoneVerifyCode', confirmBtn: 'phoneVerifyConfirmBtn', resendBtn: 'phoneVerifyResendBtn', status: 'phoneVerifyStatus' });
        const emailVerification = makeVerificationController('email', { input: 'customerEmail', verifyBtn: 'emailVerifyBtn', badge: 'emailVerifiedBadge', unverifiedBadge: 'emailUnverifiedBadge', box: 'emailVerifyBox', codeInput: 'emailVerifyCode', confirmBtn: 'emailVerifyConfirmBtn', resendBtn: 'emailVerifyResendBtn', status: 'emailVerifyStatus' });
        const hubPhoneVerification = makeVerificationController('phone', { input: 'cpPhone', verifyBtn: 'cpPhoneVerifyBtn', badge: 'cpPhoneVerifiedBadge', box: 'cpPhoneVerifyBox', codeInput: 'cpPhoneVerifyCode', confirmBtn: 'cpPhoneVerifyConfirmBtn', resendBtn: 'cpPhoneVerifyResendBtn', status: 'cpPhoneVerifyStatus' });
        const hubEmailVerification = makeVerificationController('email', { input: 'cpEmail', verifyBtn: 'cpEmailVerifyBtn', badge: 'cpEmailVerifiedBadge', box: 'cpEmailVerifyBox', codeInput: 'cpEmailVerifyCode', confirmBtn: 'cpEmailVerifyConfirmBtn', resendBtn: 'cpEmailVerifyResendBtn', status: 'cpEmailVerifyStatus' });
        if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('addCustomerForm') && document.getElementById('saveCustomerBtn')) {
            window.__customerFormDirtyApi = window.FazDirtySave.attach({
                container: '#addCustomerForm',
                button: '#saveCustomerBtn',
                mode: 'create',
                excludeIds: ['customerPopSearch', 'phoneVerifyCode', 'emailVerifyCode'],
                createLabel: '<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>',
                onSave: () => handleCustomerSubmit(null, { managedByDirtySave: true })
            });
        } else {
            document.getElementById('addCustomerForm')?.addEventListener('submit', handleCustomerSubmit);
        }
        // ---- Duplicate phone check (real-time + submit block) ----
        // The backend enforces the same check; this is the live warning.
        const duplicatePhoneState = { exists: false, message: '', customer: null, timer: null, lastChecked: '' };
        function clearDuplicatePhoneError() {
            duplicatePhoneState.exists = false; duplicatePhoneState.message = ''; duplicatePhoneState.customer = null; duplicatePhoneState.lastChecked = '';
            const err = document.getElementById('phoneDuplicateError');
            if (err) { err.textContent = ''; err.classList.add('d-none'); }
            const input = document.getElementById('phoneNumber');
            if (input) input.classList.remove('is-invalid');
        }
        function canonicalPhoneForCheck(rawValue) {
            const H = window.CustomerFormHelpers;
            if (H && H.canonicalBdPhone880) return H.canonicalBdPhone880(rawValue);
            const digits = String(rawValue || '').replace(/[^0-9]/g, '');
            if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
            if (/^01[3-9]\d{8}$/.test(digits)) return '88' + digits;
            return '';
        }
        async function checkDuplicatePhoneNow() {
            const input = document.getElementById('phoneNumber');
            const err = document.getElementById('phoneDuplicateError');
            if (!input || !err) return;
            const canonical = canonicalPhoneForCheck(input.value);
            if (!canonical) { clearDuplicatePhoneError(); return; }
            if (duplicatePhoneState.lastChecked === canonical && duplicatePhoneState.exists) return;
            duplicatePhoneState.lastChecked = canonical;
            const editId = String(document.getElementById('customerEditId')?.value || '').trim();
            try {
                const url = '/api/customers/check-phone?phone=' + encodeURIComponent(canonical) + (editId ? '&excludeId=' + encodeURIComponent(editId) : '');
                const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || data.success === false) return;
                if (data.exists && data.customer) {
                    const name = data.customer.full_name || data.customer.username || '';
                    duplicatePhoneState.exists = true;
                    duplicatePhoneState.customer = data.customer;
                    duplicatePhoneState.message = 'This phone number already belongs to an existing customer' + (name ? ' (' + name + ', ' + data.customer.username + ')' : '') + '.';
                    err.textContent = duplicatePhoneState.message;
                    err.classList.remove('d-none');
                    input.classList.add('is-invalid');
                } else {
                    clearDuplicatePhoneError();
                    duplicatePhoneState.lastChecked = canonical;
                }
            } catch (_) { /* duplicate check is advisory; the backend still enforces it */ }
        }
        function scheduleDuplicatePhoneCheck() {
            if (duplicatePhoneState.timer) clearTimeout(duplicatePhoneState.timer);
            duplicatePhoneState.timer = setTimeout(checkDuplicatePhoneNow, 600);
        }
        document.getElementById('phoneNumber')?.addEventListener('input', () => { clearDuplicatePhoneError(); scheduleDuplicatePhoneCheck(); });
        document.getElementById('phoneNumber')?.addEventListener('blur', checkDuplicatePhoneNow);

        // ---- Google Maps location picker (no API key) ----
        const customerLocationState = { latitude: null, longitude: null, locationUrl: '' };
        function setCustomerLocation(lat, lng, url) {
            customerLocationState.latitude = (lat === null || lat === undefined || lat === '') ? null : Number(lat);
            customerLocationState.longitude = (lng === null || lng === undefined || lng === '') ? null : Number(lng);
            customerLocationState.locationUrl = String(url || '').trim();
            const latEl = document.getElementById('customerLatitude');
            const lngEl = document.getElementById('customerLongitude');
            const urlEl = document.getElementById('customerLocationUrl');
            if (latEl) latEl.value = customerLocationState.latitude === null ? '' : String(customerLocationState.latitude);
            if (lngEl) lngEl.value = customerLocationState.longitude === null ? '' : String(customerLocationState.longitude);
            if (urlEl) urlEl.value = customerLocationState.locationUrl;
            renderCustomerLocationStatus();
        }
        function setCustomerLocationFromCustomer(customer) {
            setCustomerLocation(customer?.latitude, customer?.longitude, customer?.location_url || customer?.locationUrl || '');
        }
        function customerLocationMapsUrl() {
            const H = window.CustomerFormHelpers;
            if (H && H.customerMapsUrl) return H.customerMapsUrl({ latitude: customerLocationState.latitude, longitude: customerLocationState.longitude, location_url: customerLocationState.locationUrl });
            if (customerLocationState.locationUrl) return customerLocationState.locationUrl;
            if (customerLocationState.latitude !== null && customerLocationState.longitude !== null) return 'https://www.google.com/maps/search/?api=1&query=' + customerLocationState.latitude + ',' + customerLocationState.longitude;
            return '';
        }
        function renderCustomerLocationStatus() {
            const el = document.getElementById('customerLocationStatus');
            if (!el) return;
            const url = customerLocationMapsUrl();
            if (!url) { el.classList.add('d-none'); el.textContent = ''; return; }
            const label = customerLocationState.latitude !== null ? customerLocationState.latitude + ', ' + customerLocationState.longitude : 'Saved location';
            el.classList.remove('d-none');
            el.textContent = '';
            const icon = document.createElement('i'); icon.className = 'bi bi-geo-alt-fill me-1 text-success';
            el.appendChild(icon);
            el.appendChild(document.createTextNode('Pinned: ' + label + ' · '));
            const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open in Google Maps';
            el.appendChild(a);
        }
        function renderCustomer360MapLink(customer) {
            const link = document.getElementById('cpAddressMapLink');
            if (!link) return;
            const H = window.CustomerFormHelpers;
            const url = H && H.customerMapsUrl ? H.customerMapsUrl(customer || {}) : '';
            if (url) { link.href = url; link.classList.remove('d-none'); }
            else { link.removeAttribute('href'); link.classList.add('d-none'); }
        }
        function clearCustomerLocation() {
            setCustomerLocation(null, null, '');
            const paste = document.getElementById('customerLocationPaste');
            if (paste) paste.value = '';
            const status = document.getElementById('customerLocationModalStatus');
            if (status) status.textContent = '';
        }
        function openCustomerLocationModal() {
            const modalEl = document.getElementById('customerLocationModal');
            if (!modalEl) return;
            const paste = document.getElementById('customerLocationPaste');
            const status = document.getElementById('customerLocationModalStatus');
            if (paste) paste.value = customerLocationState.locationUrl || (customerLocationState.latitude !== null ? customerLocationState.latitude + ', ' + customerLocationState.longitude : '');
            if (status) status.textContent = '';
            if (window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
            else { modalEl.style.display = 'block'; modalEl.classList.add('show'); }
        }
        function saveCustomerLocationFromModal() {
            const paste = document.getElementById('customerLocationPaste');
            const status = document.getElementById('customerLocationModalStatus');
            const H = window.CustomerFormHelpers;
            const raw = String(paste?.value || '').trim();
            if (!raw) { if (status) status.textContent = 'Paste a Google Maps link or coordinates first.'; return; }
            if (!H || !H.parseMapsInput) { if (status) status.textContent = 'Location helper is unavailable. Paste coordinates like 23.8103, 90.4125.'; return; }
            const parsed = H.parseMapsInput(raw);
            if (parsed.error) { if (status) status.textContent = parsed.error; return; }
            setCustomerLocation(parsed.latitude, parsed.longitude, parsed.locationUrl);
            if (status) status.textContent = 'Location saved for this customer.';
            const modalEl = document.getElementById('customerLocationModal');
            if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        }
        document.getElementById('installationMapBtn')?.addEventListener('click', openCustomerLocationModal);
        document.getElementById('customerLocationSaveBtn')?.addEventListener('click', saveCustomerLocationFromModal);
        document.getElementById('customerLocationClearBtn')?.addEventListener('click', () => { clearCustomerLocation(); const modalEl = document.getElementById('customerLocationModal'); if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide(); });
        document.getElementById('customerLocationOpenMapsBtn')?.addEventListener('click', () => { window.open('https://www.google.com/maps', '_blank', 'noopener'); });
        document.getElementById('customerLocationGpsBtn')?.addEventListener('click', () => {
            const status = document.getElementById('customerLocationModalStatus');
            if (!navigator.geolocation) { if (status) status.textContent = 'Geolocation is not available in this browser. Paste a Google Maps link instead.'; return; }
            if (status) status.textContent = 'Reading your current location…';
            navigator.geolocation.getCurrentPosition(
                (pos) => { setCustomerLocation(pos.coords.latitude, pos.coords.longitude, ''); const paste = document.getElementById('customerLocationPaste'); if (paste) paste.value = pos.coords.latitude + ', ' + pos.coords.longitude; if (status) status.textContent = 'Current location captured. Press “Save location”.'; },
                () => { if (status) status.textContent = 'Location access was denied. Paste a Google Maps link or coordinates instead.'; },
                { enableHighAccuracy: true, timeout: 15000 }
            );
        });

        // ---- NID OCR (lazy Tesseract.js, client-side only) ----
        // The NID image is read in the browser; nothing is uploaded for OCR.
        // Auto-fill only touches EMPTY fields; a typed value is never replaced.
        const nidOcrState = { running: false, loadFailed: false, pending: null, lastName: '', lastAddress: '' };
        function clearNidOcrState() {
            nidOcrState.running = false; nidOcrState.pending = null; nidOcrState.lastName = ''; nidOcrState.lastAddress = '';
            const status = document.getElementById('nidOcrStatus');
            if (status) { status.textContent = ''; status.classList.add('d-none'); }
            const hint = document.getElementById('fullNameNidHint');
            if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
            const nameInput = document.getElementById('fullName');
            if (nameInput) nameInput.classList.remove('border-warning');
        }
        function setNidOcrStatus(text) {
            const status = document.getElementById('nidOcrStatus');
            if (!status) return;
            if (!text) { status.textContent = ''; status.classList.add('d-none'); return; }
            status.textContent = text;
            status.classList.remove('d-none');
        }
        function applyNidOcr(result) {
            const H = window.CustomerFormHelpers;
            const nameInput = document.getElementById('fullName');
            const addressInput = document.getElementById('installationAddress');
            const hint = document.getElementById('fullNameNidHint');
            const filled = [];
            if (result.name) {
                nidOcrState.lastName = result.name;
                const typed = String(nameInput?.value || '').trim();
                if (!typed) {
                    if (nameInput) nameInput.value = result.name;
                    filled.push('name');
                } else if (H && H.nameSimilarity) {
                    const sim = H.nameSimilarity(typed, result.name);
                    if (sim < (H.NID_NAME_MISMATCH_THRESHOLD || 0.6)) {
                        if (nameInput) nameInput.classList.add('border-warning');
                        if (hint) { hint.textContent = 'NID shows a different name: ' + result.name + '. Check the spelling.'; hint.classList.remove('d-none'); }
                    } else {
                        if (nameInput) nameInput.classList.remove('border-warning');
                        if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
                    }
                }
            }
            if (result.address) {
                nidOcrState.lastAddress = result.address;
                if (!String(addressInput?.value || '').trim()) {
                    if (addressInput) addressInput.value = result.address;
                    filled.push('address');
                }
            }
            if (filled.length) setNidOcrStatus('NID read: ' + filled.join(' and ') + ' filled from the card. Check before saving.');
            else if (result.name || result.address) setNidOcrStatus('NID read. Nothing was overwritten — the fields already had values.');
            else setNidOcrStatus('Could not read this NID — enter the name and address manually.');
        }
        async function loadTesseract() {
            if (window.Tesseract) return window.Tesseract;
            if (nidOcrState.loadFailed) return null;
            if (nidOcrState._loading) return nidOcrState._loading;
            nidOcrState._loading = new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
                s.onload = () => resolve(window.Tesseract || null);
                s.onerror = () => { nidOcrState.loadFailed = true; resolve(null); };
                document.head.appendChild(s);
            });
            return nidOcrState._loading;
        }
        async function runNidOcr(slot, file) {
            if (!file) return;
            if (nidOcrState.running) { nidOcrState.pending = { slot, file }; return; }
            const H = window.CustomerFormHelpers;
            if (!H || !H.parseNidText) { setNidOcrStatus('Could not read this NID — enter the name and address manually.'); return; }
            nidOcrState.running = true;
            setNidOcrStatus('Reading NID…');
            try {
                const T = await loadTesseract();
                if (!T) { setNidOcrStatus('NID reader could not load (check internet). Enter the name and address manually.'); return; }
                const res = await T.recognize(file, 'eng+ben');
                const parsed = H.parseNidText(String(res?.data?.text || ''), slot);
                applyNidOcr(parsed);
            } catch (_) {
                setNidOcrStatus('Could not read this NID — enter the name and address manually.');
            } finally {
                nidOcrState.running = false;
                const next = nidOcrState.pending; nidOcrState.pending = null;
                if (next) runNidOcr(next.slot, next.file);
            }
        }
        document.getElementById('fullName')?.addEventListener('input', () => {
            const H = window.CustomerFormHelpers;
            const hint = document.getElementById('fullNameNidHint');
            const nameInput = document.getElementById('fullName');
            if (!nidOcrState.lastName || !H || !H.nameSimilarity) return;
            const typed = String(nameInput?.value || '').trim();
            if (!typed) { if (nameInput) nameInput.classList.remove('border-warning'); if (hint) { hint.textContent = ''; hint.classList.add('d-none'); } return; }
            const sim = H.nameSimilarity(typed, nidOcrState.lastName);
            if (sim < (H.NID_NAME_MISMATCH_THRESHOLD || 0.6)) {
                if (nameInput) nameInput.classList.add('border-warning');
                if (hint) { hint.textContent = 'NID shows a different name: ' + nidOcrState.lastName + '. Check the spelling.'; hint.classList.remove('d-none'); }
            } else {
                if (nameInput) nameInput.classList.remove('border-warning');
                if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
            }
        });

        // ---- Reset: one full reset for the Add/Edit form ----
        // Native form.reset() alone leaves JS state behind (verification
        // badges/tokens, photo previews, duplicate warning, OCR hints, map
        // pin, billing presets, flatpickr dates). In edit mode Reset restores
        // the loaded customer instead of blanking the form.
        function resetCustomerForm(options) {
            const opts = options || {};
            const form = document.getElementById('addCustomerForm');
            const editId = String(document.getElementById('customerEditId')?.value || '').trim();
            if (opts.restoreEdit && editId && window.__lastEditCustomer) {
                clearDuplicatePhoneError(); clearNidOcrState(); clearCustomerLocation();
                populateCustomerEditForm(window.__lastEditCustomer, window.__lastEditCustomer.username || editId);
                return;
            }
            if (form) { form.reset(); form.classList.remove('was-validated'); }
            phoneVerification.reset(); emailVerification.reset();
            clearDuplicatePhoneError(); clearNidOcrState(); clearCustomerLocation();
            document.querySelectorAll('.billing-preset').forEach(btn => btn.classList.remove('active'));
            updateCustomerValidityStatus(); applyCustomerPackagePrice();
            form?.querySelectorAll('#connectionDate, #activationDate, #expirationDate').forEach(input => { if (input._flatpickr) input._flatpickr.clear(); });
            const editField = document.getElementById('customerEditId');
            if (editField) editField.value = '';
            renderCustomerPopOptions('', false);
        }
        document.getElementById('customerFormResetBtn')?.addEventListener('click', async () => {
            resetCustomerForm({ restoreEdit: true });
            if (!String(document.getElementById('customerEditId')?.value || '').trim()) {
                const today = localDateValue();
                const connection = document.getElementById('connectionDate'), activation = document.getElementById('activationDate'), expiration = document.getElementById('expirationDate');
                if (connection) setCustomerDateValue(connection, today);
                if (activation) setCustomerDateValue(activation, today);
                if (expiration) setCustomerDateValue(expiration, addCalendarMonths(today, 1));
                updateCustomerValidityStatus();
                await loadCustomerPackages();
            }
        });
        // ---- Customer identity photos: upload from device or capture with camera ----
        const IDENTITY_PHOTO_SLOTS = ['photo', 'nid_front', 'nid_back'];
        const IDENTITY_PHOTO_COLUMNS = { photo: 'photo_url', nid_front: 'nid_front_url', nid_back: 'nid_back_url' };
        const IDENTITY_PHOTO_LABELS = { photo: 'Customer photo', nid_front: 'NID front', nid_back: 'NID back' };
        const identityPhotoState = {
            photo: { file: null, url: '', removed: false, objectUrl: null },
            nid_front: { file: null, url: '', removed: false, objectUrl: null },
            nid_back: { file: null, url: '', removed: false, objectUrl: null }
        };
        let identityPhotosPreserveAfterReset = false;
        function identityInitials(name) {
            const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
            const initials = ((parts[0] || '').charAt(0) + (parts[1] ? parts[1].charAt(0) : (parts[0] || '').charAt(1))).toUpperCase();
            return initials || '?';
        }
        function identitySlotEls(slot) {
            const prefix = slot === 'photo' ? 'identityPhoto' : slot === 'nid_front' ? 'identityNidFront' : 'identityNidBack';
            return {
                preview: document.getElementById(prefix + 'Preview'),
                placeholder: document.getElementById(prefix + 'Placeholder'),
                input: document.getElementById(prefix + 'Input'),
                removeBtn: document.querySelector('[data-identity-remove="' + slot + '"]')
            };
        }
        function identitySlotLabel(slot) { return IDENTITY_PHOTO_LABELS[slot] || slot; }
        function identityRevokeObjectUrl(slot) {
            const st = identityPhotoState[slot];
            if (st.objectUrl) { try { URL.revokeObjectURL(st.objectUrl); } catch (_) {} st.objectUrl = null; }
        }
        function renderIdentitySlot(slot) {
            const st = identityPhotoState[slot], els = identitySlotEls(slot);
            const src = st.objectUrl || st.url || '';
            if (els.preview) {
                if (src) { els.preview.src = src; els.preview.classList.remove('d-none'); }
                else { els.preview.removeAttribute('src'); els.preview.classList.add('d-none'); }
            }
            if (els.placeholder) els.placeholder.classList.toggle('d-none', Boolean(src));
            if (els.removeBtn) els.removeBtn.classList.toggle('d-none', !(st.file || st.url));
        }
        function setIdentitySlotFile(slot, file) {
            if (!file) return;
            if (!/^image\/(jpeg|png|webp)$/.test(file.type || '')) { alert(identitySlotLabel(slot) + ': upload a JPG, PNG, or WEBP image.'); return; }
            if (file.size > 2 * 1024 * 1024) { alert(identitySlotLabel(slot) + ': image must be 2 MB or smaller.'); return; }
            identityRevokeObjectUrl(slot);
            identityPhotoState[slot] = { file: file, url: '', removed: false, objectUrl: URL.createObjectURL(file) };
            renderIdentitySlot(slot);
            if (slot === 'nid_front' || slot === 'nid_back') runNidOcr(slot, file);
        }
        function removeIdentitySlot(slot) {
            const st = identityPhotoState[slot];
            identityRevokeObjectUrl(slot);
            identityPhotoState[slot] = { file: null, url: '', removed: Boolean(st.url), objectUrl: null };
            const els = identitySlotEls(slot);
            if (els.input) els.input.value = '';
            renderIdentitySlot(slot);
            if (slot === 'nid_front' || slot === 'nid_back') clearNidOcrState();
        }
        function setIdentityPhotos(customer) {
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                const column = IDENTITY_PHOTO_COLUMNS[slot];
                const url = String((customer && customer[column]) || '').trim();
                identityRevokeObjectUrl(slot);
                identityPhotoState[slot] = { file: null, url: url, removed: false, objectUrl: null };
                const els = identitySlotEls(slot);
                if (els.input) els.input.value = '';
                renderIdentitySlot(slot);
            }
        }
        function clearIdentityPhotos() {
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                identityRevokeObjectUrl(slot);
                identityPhotoState[slot] = { file: null, url: '', removed: false, objectUrl: null };
                const els = identitySlotEls(slot);
                if (els.input) els.input.value = '';
                renderIdentitySlot(slot);
            }
        }
        function identityPhotosHaveChanges() {
            return IDENTITY_PHOTO_SLOTS.some((slot) => identityPhotoState[slot].file || identityPhotoState[slot].removed);
        }
        async function uploadIdentityPhotos(customerKey) {
            const form = new FormData();
            let hasChange = false;
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                const st = identityPhotoState[slot];
                if (st.file) { form.append(slot, st.file); hasChange = true; }
                if (st.removed) { form.append('remove_' + slot, '1'); hasChange = true; }
            }
            if (!hasChange) return '';
            try {
                const response = await fetch('/api/customers/' + encodeURIComponent(customerKey) + '/identity-photos', { method: 'POST', credentials: 'include', body: form });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.success === false) return data.error || data.message || ('Photo upload failed (HTTP ' + response.status + ').');
                for (const slot of IDENTITY_PHOTO_SLOTS) {
                    const column = IDENTITY_PHOTO_COLUMNS[slot];
                    identityPhotoState[slot] = { file: null, url: String(data[column] || ''), removed: false, objectUrl: null };
                    renderIdentitySlot(slot);
                }
                return '';
            } catch (error) { return error?.message || 'Photo upload failed.'; }
        }
        IDENTITY_PHOTO_SLOTS.forEach((slot) => {
            const els = identitySlotEls(slot);
            if (els.input) els.input.addEventListener('change', () => { const f = els.input.files && els.input.files[0]; if (f) setIdentitySlotFile(slot, f); els.input.value = ''; });
            const uploadBtn = document.querySelector('[data-identity-upload="' + slot + '"]');
            if (uploadBtn) uploadBtn.addEventListener('click', () => { if (els.input) els.input.click(); });
            const cameraBtn = document.querySelector('[data-identity-camera="' + slot + '"]');
            if (cameraBtn) cameraBtn.addEventListener('click', () => openIdentityCamera(slot));
            if (els.removeBtn) els.removeBtn.addEventListener('click', () => removeIdentitySlot(slot));
            renderIdentitySlot(slot);
        });
        // ---- Camera capture (one shared modal) ----
        let identityCameraStream = null;
        let identityCameraSlot = null;
        let identityCameraShotBlob = null;
        function identityCameraEls() {
            return {
                video: document.getElementById('identityCameraVideo'),
                canvas: document.getElementById('identityCameraCanvas'),
                shot: document.getElementById('identityCameraShot'),
                error: document.getElementById('identityCameraError'),
                capture: document.getElementById('identityCameraCapture'),
                use: document.getElementById('identityCameraUse'),
                retake: document.getElementById('identityCameraRetake')
            };
        }
        function stopIdentityCamera() {
            if (identityCameraStream) { identityCameraStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} }); identityCameraStream = null; }
            const els = identityCameraEls();
            if (els.video) els.video.srcObject = null;
        }
        async function openIdentityCamera(slot) {
            identityCameraSlot = slot;
            identityCameraShotBlob = null;
            const els = identityCameraEls();
            const modalEl = document.getElementById('identityCameraModal');
            if (!modalEl || !els.video) return;
            els.shot.classList.add('d-none');
            els.video.classList.remove('d-none');
            els.error.classList.add('d-none');
            els.error.textContent = '';
            els.capture.classList.remove('d-none');
            els.use.classList.add('d-none');
            els.retake.disabled = true;
            if (window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
            else { modalEl.style.display = 'block'; modalEl.classList.add('show'); }
            try {
                if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera is not available in this browser. Use Upload instead.');
                stopIdentityCamera();
                identityCameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
                els.video.srcObject = identityCameraStream;
                await els.video.play();
            } catch (error) {
                els.error.textContent = error?.message || 'Camera could not be started. Use Upload instead.';
                els.error.classList.remove('d-none');
                els.capture.classList.add('d-none');
            }
        }
        function identityCameraCapture() {
            const els = identityCameraEls();
            if (!els.video || !els.canvas || !els.video.videoWidth) return;
            els.canvas.width = els.video.videoWidth;
            els.canvas.height = els.video.videoHeight;
            els.canvas.getContext('2d').drawImage(els.video, 0, 0);
            els.canvas.toBlob((blob) => {
                if (!blob) { els.error.textContent = 'Could not capture the photo. Try again.'; els.error.classList.remove('d-none'); return; }
                identityCameraShotBlob = blob;
                els.shot.src = URL.createObjectURL(blob);
                els.shot.classList.remove('d-none');
                els.video.classList.add('d-none');
                els.capture.classList.add('d-none');
                els.use.classList.remove('d-none');
                els.retake.disabled = false;
            }, 'image/jpeg', 0.9);
        }
        function identityCameraUsePhoto() {
            if (!identityCameraShotBlob || !identityCameraSlot) return;
            const file = new File([identityCameraShotBlob], 'camera-' + identityCameraSlot + '.jpg', { type: 'image/jpeg' });
            setIdentitySlotFile(identityCameraSlot, file);
            const modalEl = document.getElementById('identityCameraModal');
            if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            stopIdentityCamera();
        }
        function identityCameraRetake() {
            const els = identityCameraEls();
            identityCameraShotBlob = null;
            els.shot.classList.add('d-none');
            els.video.classList.remove('d-none');
            els.capture.classList.remove('d-none');
            els.use.classList.add('d-none');
            els.retake.disabled = true;
        }
        document.getElementById('identityCameraCapture')?.addEventListener('click', identityCameraCapture);
        document.getElementById('identityCameraUse')?.addEventListener('click', identityCameraUsePhoto);
        document.getElementById('identityCameraRetake')?.addEventListener('click', identityCameraRetake);
        document.getElementById('identityCameraModal')?.addEventListener('hidden.bs.modal', () => { stopIdentityCamera(); identityCameraShotBlob = null; });

        bindCustomerPopSearch();
        loadCustomerPopOptions('', false).catch(error => {
            console.error('[CUSTOMER POP UI] Initial POP selector setup failed:', error);
            setCustomerPopStatus('POP selector unavailable. Customer form remains usable; retry when the service is restored.', 'error');
        });



        async function fetchPayments(channel = '') {
            const body = document.getElementById('paymentsBody');
            if (!body) return;
            try {
                const gateway = channel || 'all';
                const data = await jsonFetch('/api/payments/transactions?gateway=' + encodeURIComponent(gateway));
                const rows = (data.transactions || []).slice(0, 500);
                safeSetText('paymentFilterLabel', gateway.toUpperCase());
                body.innerHTML = rows.length ? rows.map(t =>
                    '<tr><td><strong>' + escapeHtml(t.trx_id) + '</strong></td>' +
                    '<td>' + escapeHtml(t.channel || '-') + '</td>' +
                    '<td>৳' + Number(t.amount || 0).toFixed(2) + '</td>' +
                    '<td>' + escapeHtml(t.sender_phone || '-') + '</td>' +
                    '<td><span class="badge ' + (String(t.status || '').toLowerCase() === 'processed' || String(t.status || '').toUpperCase() === 'PAID' ? 'bg-success' : 'bg-secondary') + '">' + escapeHtml(t.status || 'unknown') + '</span></td>' +
                    '<td>' + escapeHtml(t.created_at ? FazDate.formatDateTime(t.created_at) : '-') + '</td></tr>'
                ).join('') : '<tr><td colspan="6" class="text-center py-3 text-muted">No payment records found.</td></tr>';
            } catch (error) {
                body.innerHTML = '<tr><td colspan="6" class="text-center py-3 text-danger">' + escapeHtml(error.message) + '</td></tr>';
            }
        }

        function isAdminDashboardRoute() {
            const path = String(window.location.pathname || '').replace(/\/$/, '') || '/';
            return path === '/admin' || path === '/admin/dashboard';
        }

        async function ensureActiveGatewayVerified() {
            const now = Date.now();
            if (now < Number(window.__fazGatewayCheckUntil || 0)) return window.__fazGatewayVerified;
            if (window.__fazGatewayCheckPromise) return window.__fazGatewayCheckPromise;
            window.__fazGatewayCheckPromise = (async () => {
                const result = await jsonFetch('/api/router/test', { cache: 'no-store', timeout: 12000, silent: true });
                if (result?.checking === true) {
                    window.__fazGatewayVerified = null;
                    window.__fazGatewayCheckUntil = Date.now() + 5000;
                    return null;
                }
                const verified = result?.success === true && result?.degraded !== true;
                window.__fazGatewayVerified = verified;
                window.__fazGatewayCheckUntil = Date.now() + (verified ? 15000 : 5000);
                return verified;
            })();
            try {
                return await window.__fazGatewayCheckPromise;
            } catch (_) {
                window.__fazGatewayVerified = false;
                window.__fazGatewayCheckUntil = Date.now() + 5000;
                return false;
            } finally {
                window.__fazGatewayCheckPromise = null;
            }
        }

        async function refreshDashboard() {
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none') return;
            if (!isAdminDashboardRoute()) return;
            try {
                const gatewayVerified = await ensureActiveGatewayVerified();
                const summaryPromise = jsonFetch('/api/payments/summary', { timeout: 10000, silent: true });
                let users = null;
                let active = null;
                let summary;
                if (gatewayVerified) {
                    [users, active, summary] = await Promise.all([
                        jsonFetch('/api/pppoe/users', { timeout: 12000, silent: true }),
                        jsonFetch('/api/pppoe/active', { timeout: 12000, silent: true }),
                        summaryPromise
                    ]);
                } else {
                    summary = await summaryPromise;
                    safeSetText('metricCustomers', '—');
                    safeSetText('metricSessions', '—');
                    safeSetText('metricOffline', '—');
                    safeSetText('metricCpu', '—');
                    safeSetText('metricRam', '—');
                    safeSetText('dashboardRouterStatus', gatewayVerified === null ? 'Checking…' : 'Unavailable');
                    safeSetText('dashboardRoundRouterStatus', gatewayVerified === null ? 'Checking…' : 'Unavailable');
                    const status = document.getElementById('dashboardRouterStatus');
                    if (status) status.className = 'badge bg-secondary ms-auto';
                }
                const customerRows = Array.isArray(users?.users) ? users.users : null;
                const sessionRows = Array.isArray(active?.sessions) ? active.sessions : (Array.isArray(active?.active) ? active.active : null);
                const usersAvailable = gatewayVerified && users?.success !== false && customerRows !== null;
                const sessionsAvailable = gatewayVerified && active?.success !== false && sessionRows !== null;
                safeSetText('metricCustomers', usersAvailable ? customerRows.length : '—');
                safeSetText('metricSessions', sessionsAvailable ? sessionRows.length : '—');
                safeSetText('metricOffline', usersAvailable ? customerRows.filter(user => user.online === false || user.active === false).length : '—');
                safeSetText('metricCollection', '৳' + Number(summary?.summary?.today_collection || 0).toFixed(2));
                const recent = Array.isArray(summary?.recent) ? summary.recent : [];
                const recentPaymentsBody = document.getElementById('recentPaymentsBody');
                if (recentPaymentsBody) {
                    recentPaymentsBody.innerHTML = recent.slice(0,5).map(t =>
                        '<tr><td>' + escapeHtml(t.trx_id) + '</td><td>' + escapeHtml(t.channel) + '</td><td>৳' + Number(t.amount || 0).toFixed(2) + '</td><td><span class="badge ' + (String(t.status || '').toLowerCase() === 'processed' || String(t.status || '').toUpperCase() === 'PAID' ? 'bg-success' : 'bg-secondary') + '">' + escapeHtml(t.status) + '</span></td><td>' + escapeHtml(FazDate.formatDateTime(t.created_at)) + '</td></tr>'
                    ).join('') || '<tr><td colspan="5" class="text-center py-3 text-muted">No recent payments.</td></tr>';
                }
                if (gatewayVerified) await loadRouterMetrics();
            } catch (error) {
                safeSetText('metricCustomers', '—');
                safeSetText('metricSessions', '—');
                safeSetText('metricOffline', '—');
                console.warn('[Dashboard] Refresh unavailable:', error?.message || error);
            }
        }

        async function loadRouterMetrics() {
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none' || !isAdminDashboardRoute()) return;
            const gatewayVerified = await ensureActiveGatewayVerified();
            if (gatewayVerified === null) {
                safeSetText('metricCpu', '—');
                safeSetText('metricRam', '—');
                safeSetText('dashboardRoundRouterStatus', 'Checking…');
                const status = document.getElementById('dashboardRouterStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'Checking…'; }
                return;
            }
            if (!gatewayVerified) {
                safeSetText('metricCpu', '—');
                safeSetText('metricRam', '—');
                safeSetText('dashboardRoundRouterStatus', 'Unavailable');
                const status = document.getElementById('dashboardRouterStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'Unavailable'; }
                return;
            }
            try {
                const data = await jsonFetch('/api/router/resources', { cache: 'no-store', timeout: 10000, silent: true });
                if (!data || data.success === false || !data.resources) {
                    safeSetText('metricCpu', '—');
                    safeSetText('metricRam', '—');
                    safeSetText('dashboardRoundRouterStatus', 'Metrics unavailable');
                    return;
                }
                const r = data.resources;
                const cpu = Number(r.cpuLoad || 0);
                const ram = Number(r.memoryUsagePercent || 0);
                safeSetText('metricCpu', cpu + '%');
                safeSetText('metricRam', ram + '%');
                const cpuBar = document.getElementById('cpuBar');
                const ramBar = document.getElementById('ramBar');
                if (cpuBar) cpuBar.style.width = Math.min(cpu,100) + '%';
                if (ramBar) ramBar.style.width = Math.min(ram,100) + '%';
                const status = document.getElementById('dashboardRouterStatus');
                if (status) status.className = 'badge bg-success ms-auto';
                safeSetText('dashboardRouterStatus', 'Online');
                safeSetText('dashboardRoundRouterStatus', 'Online');
            } catch (error) {
                safeSetText('metricCpu', '—');
                safeSetText('metricRam', '—');
                safeSetText('dashboardRoundRouterStatus', 'Metrics unavailable');
            }
        }

        function trafficInterfaceRole(item) {
            const signature = [item && item.name, item && item.type, item && item.comment].filter(Boolean).join(' ').toLowerCase();
            if (/(wan|ether|sfp|starlink|pppoe-out|eoip|wireguard|l2tp|sstp|ovpn|openvpn|gre|ipip|ipsec|lte|tunnel|(^|[\s_-])wg(?:\d|[\s_-]|$))/i.test(signature)) return 'wan';
            if (/(bridge|lan|wlan|wifi|wireless)/i.test(signature)) return 'lan';
            return 'wan';
        }

        async function loadInterfaces() {
            if (!(await ensureActiveGatewayVerified())) {
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'UNAVAILABLE'; }
                return;
            }
            try {
                const data = await jsonFetch('/api/router/interfaces', { cache: 'no-store', timeout: 12000, silent: true });
                const interfaces = Array.isArray(data.interfaces) ? data.interfaces.filter(item => item && item.name) : [];
                const select = document.getElementById('dashboardInterface');
                if (!select) return;

                const current = select.value;
                const usable = interfaces.map(item => ({
                    ...item,
                    role: trafficInterfaceRole(item),
                    isRunning: item.running === true || String(item.running).toLowerCase() === 'true',
                    isDisabled: item.disabled === true || String(item.disabled).toLowerCase() === 'true'
                }));
                select.innerHTML = usable.map(item =>
                    '<option value="' + escapeHtml(item.name) + '" data-role="' + item.role + '" data-running="' + (item.isRunning ? '1' : '0') + '">' +
                    escapeHtml(item.name) + ' · ' + item.role.toUpperCase() + (item.isRunning ? ' · RUNNING' : '') +
                    (item.isDisabled ? ' · DISABLED' : '') + '</option>'
                ).join('');

                const isPreferredWan = item => /(starlink|pppoe-out|wireguard|eoip|(^|[\s_-])wg(?:\d|[\s_-]|$))/i.test([item.name, item.type, item.comment].join(' '));
                const isPhysicalWan = item => /(ether|sfp)/i.test([item.name, item.type].join(' '));
                const running = usable.filter(item => item.isRunning && !item.isDisabled);
                const candidates = [
                    usable.find(item => item.name === current && !item.isDisabled),
                    running.filter(item => item.role === 'wan').sort((a, b) =>
                        (isPreferredWan(a) ? 0 : isPhysicalWan(a) ? 1 : 2) -
                        (isPreferredWan(b) ? 0 : isPhysicalWan(b) ? 1 : 2)
                    )[0],
                    running.find(isPhysicalWan),
                    running[0],
                    usable.find(item => !item.isDisabled),
                    usable[0]
                ].filter(Boolean);
                const selected = candidates[0];
                if (!selected) {
                    select.innerHTML = '<option value="">No interfaces returned by MikroTik</option>';
                    safeSetText('nocInterfacePill', 'No interfaces detected');
                    const status = document.getElementById('dashboardTrafficStatus');
                    if (status) { status.className = 'badge bg-warning text-dark'; status.textContent = 'NO INTERFACES'; }
                    return;
                }

                select.value = selected.name;
                select.dataset.nocOptionsLoaded = '1';
                safeSetText('nocInterfacePill', 'Interface: ' + selected.name);
                void pollTraffic();
            } catch (error) {
                console.error('[Traffic] Interface inventory unavailable:', error);
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-warning text-dark'; status.textContent = 'RETRYING'; }
            }
        }

        async function pollTraffic() {
            if (trafficPollInFlight) return;
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none' || !isAdminDashboardRoute()) return;
            if (!(await ensureActiveGatewayVerified())) {
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'UNAVAILABLE'; }
                return;
            }
            const select = document.getElementById('dashboardInterface');
            if (!select || !select.value) return;

            trafficPollInFlight = true;
            try {
                const selectedOption = select.options[select.selectedIndex];
                const role = selectedOption && selectedOption.dataset.role || trafficInterfaceRole({ name: select.value });
                safeSetText('nocInterfacePill', 'Interface: ' + select.value);
                const data = await jsonFetch('/api/router/traffic?interface=' + encodeURIComponent(select.value) + '&role=' + encodeURIComponent(role), { cache: 'no-store', timeout: 8000, silent: true });
                const downloadBps = Number(data.downloadBps);
                const uploadBps = Number(data.uploadBps);
                if (!Number.isFinite(downloadBps) || downloadBps < 0 || !Number.isFinite(uploadBps) || uploadBps < 0) {
                    throw new Error('Traffic response did not include valid numeric downloadBps/uploadBps.');
                }

                const downloadMbps = downloadBps / 1000000;
                const uploadMbps = uploadBps / 1000000;
                safeSetText('dashboardTrafficRx', downloadMbps.toFixed(2));
                safeSetText('dashboardTrafficTx', uploadMbps.toFixed(2));
                if (typeof nocTrafficHistory !== 'undefined') {
                    nocTrafficHistory.push({ rx: downloadMbps, tx: uploadMbps });
                    if (nocTrafficHistory.length > 60) nocTrafficHistory.shift();
                    nocChart();
                }
                const trafficStatus = document.getElementById('dashboardTrafficStatus');
                if (trafficStatus) { trafficStatus.className = 'badge bg-success ms-auto'; trafficStatus.textContent = 'LIVE'; }
            } catch (error) {
                console.warn('[Traffic] sample failed; retaining last good values:', error.message || error);
                const trafficStatus = document.getElementById('dashboardTrafficStatus');
                if (trafficStatus) { trafficStatus.className = 'badge bg-warning text-dark ms-auto'; trafficStatus.textContent = 'RETRYING'; }
            } finally {
                trafficPollInFlight = false;
            }
        }


        let trafficInterfaceRetryTimer = null;
        let trafficInterfaceLoadInFlight = false;
        async function retryLoadTrafficInterfaces() {
            const select = document.getElementById('dashboardInterface');
            if (trafficInterfaceLoadInFlight || (select && select.value && select.dataset.nocOptionsLoaded === '1')) return;
            trafficInterfaceLoadInFlight = true;
            try { await loadInterfaces(); }
            catch (error) { console.warn('[Traffic] interface retry failed:', error && error.message || error); }
            finally { trafficInterfaceLoadInFlight = false; }
        }

        function startTrafficPolling() {
            if (trafficTimer) clearInterval(trafficTimer);
            if (trafficInterfaceRetryTimer) clearInterval(trafficInterfaceRetryTimer);
            const status = document.getElementById('dashboardTrafficStatus');
            if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'CONNECTING'; }
            // Keep interface discovery retries independent from traffic samples. A transient
            // router/API failure during initial inventory must not permanently stop telemetry.
            void retryLoadTrafficInterfaces();
            trafficTimer = setInterval(() => { void pollTraffic(); }, 1000);
            trafficInterfaceRetryTimer = setInterval(() => {
                const dashboard = document.getElementById('view-main-dashboard');
                const select = document.getElementById('dashboardInterface');
                if (dashboard && dashboard.style.display !== 'none' && (!select || !select.value || select.dataset.nocOptionsLoaded !== '1')) {
                    void retryLoadTrafficInterfaces();
                }
            }, 5000);
        }

const nocTrafficHistory=[];let nocStatsBusy=false;function nocEsc(v){return String(v==null?'':v).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));}function nocMoney(v){return '৳'+Number(v||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2});}
function nocChart(){const a=nocTrafficHistory.map(x=>x.rx),b=nocTrafficHistory.map(x=>x.tx),max=Math.max(1,...a,...b)*1.15,pts=v=>v.map((n,i)=>[48+836*(v.length<2?1:i/(v.length-1)),230-Math.max(0,n)/max*200]),path=v=>pts(v).map((p,i)=>(i?'L':'M')+p[0]+' '+p[1]).join(' '),area=v=>{const p=pts(v);return p.length?path(v)+' L '+p[p.length-1][0]+' 230 L '+p[0][0]+' 230 Z':'';};[['nocRxLine',path(a)],['nocTxLine',path(b)],['nocRxArea',area(a)],['nocTxArea',area(b)]].forEach(([id,d])=>document.getElementById(id)?.setAttribute('d',d));const e=document.getElementById('nocChartEmpty');if(e)e.style.display=a.length?'none':'block';safeSetText('nocPeakRx',a.length?Math.max(...a).toFixed(2)+' Mbps':'— Mbps');safeSetText('nocAvgRx',a.length?(a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+' Mbps':'— Mbps');}
function nocUrgent(rows){const b=document.getElementById('nocUrgentBody');if(!b)return;safeSetText('nocUrgentCount',rows.length+' alerts');b.innerHTML=rows.length?rows.slice(0,30).map(r=>{const st=String(r.status||'').toLowerCase(),rx=r.rxPowerDbm==null?'RX unavailable':Number(r.rxPowerDbm).toFixed(2)+' dBm',cl=['offline','los'].includes(st)?'noc-signal-offline':r.rxPowerDbm==null?'noc-signal-offline':Number(r.rxPowerDbm)<-27?'noc-signal-critical':Number(r.rxPowerDbm)<=-25?'noc-signal-warning':'noc-signal-normal',act=r.customerId?'<a class="btn btn-outline-success btn-sm" href="/admin/customers/'+encodeURIComponent(r.customerId)+'">Customer 360</a>':'<button disabled class="btn btn-sm">Unmapped</button>';return '<tr><td><strong>'+nocEsc(r.customerName||r.pppoeUsername||'Unmapped ONU')+'</strong><span class="noc-subline">'+nocEsc(r.pppoeUsername||'PPPoE mapping unavailable')+'</span></td><td>'+nocEsc((r.ponPort||'PON —')+' / '+(r.onuId||'ONU —'))+'</td><td><span class="noc-signal '+cl+'">'+nocEsc(rx)+'</span></td><td>'+act+'</td></tr>';}).join(''):'<tr><td colspan="4" class="noc-empty">No urgent optical alerts.</td></tr>';}
function nocExpiring(rows){const b=document.getElementById('nocExpiringBody');if(!b)return;safeSetText('nocExpiringCount',rows.length+' due');b.innerHTML=rows.length?rows.slice(0,30).map(r=>{const h=Number(r.hoursRemaining||0),left=h<1?'Due now':h<24?Math.max(1,Math.round(h))+'h left':Math.ceil(h/24)+'d left';return '<tr><td><strong>'+nocEsc(r.fullName||r.username)+'</strong><span class="noc-subline">'+nocEsc(r.username)+' · '+nocEsc(r.phone||'No phone')+'</span></td><td>'+nocEsc(r.packageName||'Package')+'<span class="noc-subline">'+nocMoney(r.price)+'</span></td><td>'+nocEsc(left)+'</td><td><button class="btn btn-success btn-sm" data-noc-renew="'+nocEsc(r.id)+'" data-price="'+nocEsc(r.price)+'" data-name="'+nocEsc(r.fullName||r.username)+'">Renew + SMS</button></td></tr>';}).join(''):'<tr><td colspan="4" class="noc-empty">No renewals due in the next 48 hours.</td></tr>';b.querySelectorAll('[data-noc-renew]').forEach(btn=>btn.addEventListener('click',async()=>{const amount=Number(btn.dataset.price);if(!confirm('Renew '+btn.dataset.name+' for '+nocMoney(amount)+'? This records cash collection and queues SMS if configured.'))return;btn.disabled=true;try{const d=await jsonFetch('/api/customers/'+encodeURIComponent(btn.dataset.nocRenew)+'/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({amount,method:'cash',paymentMethod:'cash'}),timeout:120000});if(d.success===false)throw Error(d.message||'Renewal failed');btn.textContent='Renewed · SMS queued';void pollNocStats();}catch(e){alert(e.message||'Renewal failed');btn.disabled=false;btn.textContent='Renew + SMS';}}));}

/* Read-only Hotspot billing snapshot. It uses PostgreSQL-backed voucher/payment records
   and intentionally does not call RouterOS or mutate subscriber/payment records. */
const dashboardKpiConfig = [
  {id:'total-users',title:'Active Subscribers',gradientClass:'kpi-gradient-violet',icon:'bi-people-fill',apiEndpoint:'/api/hotspot/voucher-records?status=subscribers',targetRoute:'/users',subtitle:'Valid active subscribers'},
  {id:'active-users',title:'Online Now',gradientClass:'kpi-gradient-cyan',icon:'bi-wifi',apiEndpoint:'/api/hotspot/voucher-records?status=online',targetRoute:'/users?status=online',subtitle:'Live MikroTik sessions'},
  {id:'expired-users',title:'Unused Vouchers',gradientClass:'kpi-gradient-crimson',icon:'bi-ticket-perforated',apiEndpoint:'/api/hotspot/voucher-records?status=unused',targetRoute:'/vouchers',subtitle:'Unclaimed scratch vouchers'},
  {id:'recharge-today',title:'Today Recharge',gradientClass:'kpi-gradient-amber',icon:'bi-lightning-charge-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=today',targetRoute:'/recharges?filter=today',period:'today',subtitle:'Successful Hotspot recharges'},
  {id:'recharge-yesterday',title:'Yesterday Recharge',gradientClass:'kpi-gradient-pink',icon:'bi-calendar-minus-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=yesterday',targetRoute:'/recharges?filter=yesterday',period:'yesterday',subtitle:'Successful Hotspot recharges'},
  {id:'recharge-last7days',title:'Last 7 Days Recharge',gradientClass:'kpi-gradient-emerald',icon:'bi-calendar-week-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=last7days',targetRoute:'/recharges?filter=last7days',period:'last7days',subtitle:'Rolling 7-day total'},
  {id:'recharge-thismonth',title:'This Month Recharge',gradientClass:'kpi-gradient-indigo',icon:'bi-calendar2-check-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=thismonth',targetRoute:'/recharges?filter=thismonth',period:'thismonth',subtitle:'Current calendar month'},
  {id:'recharge-last30days',title:'Last 30 Days Recharge',gradientClass:'kpi-gradient-teal',icon:'bi-calendar-range-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=last30days',targetRoute:'/recharges?filter=last30days',period:'last30days',subtitle:'Rolling 30-day total'},
  {id:'recharge-thisyear',title:'This Year Recharge',gradientClass:'kpi-gradient-purple',icon:'bi-graph-up-arrow',apiEndpoint:'/api/dashboard/hotspot-overview?filter=thisyear',targetRoute:'/recharges?filter=thisyear',period:'thisyear',subtitle:'Current calendar year'}
];
const dashboardKpiPeriods = [
  {id:'today',label:'Today'},{id:'yesterday',label:'Yesterday'},{id:'last7days',label:'Last 7 days'},
  {id:'thismonth',label:'This month'},{id:'last30days',label:'Last 30 days'},{id:'thisyear',label:'This year'}
];
let dashboardOverviewBusy=false;
let dashboardOverviewData=null;
function dashboardMoney(value){return '৳'+Number(value||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2});}
function dashboardOverviewDate(value){
  if(!value)return '—';
  try{return window.FazDate&&typeof window.FazDate.formatDateTime==='function'?window.FazDate.formatDateTime(value):new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(value));}
  catch(_){return String(value);}
}
function dashboardOverviewEmpty(icon,title,detail){
  return '<div class="dashboard-activity-empty" role="status"><i class="bi '+icon+'" aria-hidden="true"></i><strong>'+escapeHtml(title)+'</strong><span>'+escapeHtml(detail||'')+'</span></div>';
}
function renderDashboardKpiCards(){
  const grid=document.getElementById('dashboardKpiGrid');if(!grid)return;
  grid.innerHTML=dashboardKpiConfig.map(card=>'<button type="button" class="dashboard-kpi-card '+card.gradientClass+' is-loading" data-kpi-id="'+card.id+'" data-target-route="'+card.targetRoute+'" aria-label="'+escapeHtml(card.title)+'. Open filtered records" aria-busy="true"><span class="dashboard-kpi-top"><span class="dashboard-kpi-icon" aria-hidden="true"><i class="bi '+card.icon+'"></i></span><i class="bi bi-arrow-up-right dashboard-kpi-open" aria-hidden="true"></i></span><span class="dashboard-kpi-value-wrap"><span class="dashboard-kpi-skeleton" aria-hidden="true"></span><span class="dashboard-kpi-value">—</span></span><span class="dashboard-kpi-copy"><span class="dashboard-kpi-title">'+escapeHtml(card.title)+'</span><span class="dashboard-kpi-subtitle">'+escapeHtml(card.subtitle)+'</span></span></button>').join('');
  grid.setAttribute('aria-busy','true');
}
function animateDashboardKpiValue(element,nextValue,formatter){
  if(!element)return;
  const target=Number(nextValue||0),start=Number(element.dataset.numericValue||0),duration=420;
  element.dataset.numericValue=String(target);
  if(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches){element.textContent=formatter(target);return;}
  if(typeof window.requestAnimationFrame!=='function'){element.textContent=formatter(target);return;}
  const started=performance.now();
  const tick=now=>{const progress=Math.min(1,(now-started)/duration),eased=1-Math.pow(1-progress,3);element.textContent=formatter(start+(target-start)*eased);if(progress<1)window.requestAnimationFrame(tick);};
  window.requestAnimationFrame(tick);
}
function updateDashboardKpiValues(payload){
  const counts=payload.counts||{},totals=payload.rechargeTotals||{};
  const values={
    'total-users':{value:counts.activeSubscribers??counts.totalUsers,format:n=>Math.round(n).toLocaleString('en-BD')},
    'active-users':{value:counts.onlineNow??counts.activeUsers,format:n=>Math.round(n).toLocaleString('en-BD')},
    'expired-users':{value:counts.unusedVouchers??0,format:n=>Math.round(n).toLocaleString('en-BD')},
    'recharge-today':{value:totals.today,format:dashboardMoney},
    'recharge-yesterday':{value:totals.yesterday,format:dashboardMoney},
    'recharge-last7days':{value:totals.last7days,format:dashboardMoney},
    'recharge-thismonth':{value:totals.thismonth,format:dashboardMoney},
    'recharge-last30days':{value:totals.last30days,format:dashboardMoney},
    'recharge-thisyear':{value:totals.thisyear,format:dashboardMoney}
  };
  Object.entries(values).forEach(([id,item])=>{const card=document.querySelector('[data-kpi-id="'+id+'"]');if(!card)return;const value=card.querySelector('.dashboard-kpi-value');animateDashboardKpiValue(value,item.value,item.format);card.classList.remove('is-loading');card.setAttribute('aria-busy','false');});
  const grid=document.getElementById('dashboardKpiGrid');if(grid)grid.setAttribute('aria-busy','false');
}
function renderDashboardRecentCustomers(rows){
  const root=document.getElementById('dashboardRecentCustomers');if(!root)return;
  if(!Array.isArray(rows)||!rows.length){root.innerHTML=dashboardOverviewEmpty('bi-people','No Hotspot customers yet','Newly saved Hotspot accounts will appear here.');return;}
  root.innerHTML='<table class="dashboard-activity-table"><thead><tr><th>Username</th><th>Phone</th><th>Profile</th><th>Status</th></tr></thead><tbody>'+rows.map(row=>{
    const status=String(row.status||'unused').toLowerCase(),statusClass=status==='active'?'status-active':status==='expired'?'status-expired':'status-unused';
    return '<tr><td><span class="dashboard-user-cell">'+escapeHtml(row.username||'—')+'</span><div class="dashboard-secondary-cell">'+escapeHtml(dashboardOverviewDate(row.created_at))+'</div></td><td>'+escapeHtml(row.phone||'—')+'</td><td>'+escapeHtml(row.profile||'—')+'</td><td><span class="dashboard-activity-status '+statusClass+'">'+escapeHtml(status.charAt(0).toUpperCase()+status.slice(1))+'</span></td></tr>';
  }).join('')+'</tbody></table>';
}
function renderDashboardRecentRecharges(rows){
  const root=document.getElementById('dashboardRecentRecharges');if(!root)return;
  if(!Array.isArray(rows)||!rows.length){root.innerHTML=dashboardOverviewEmpty('bi-receipt','No successful Hotspot recharges yet','Successful Hotspot payments will appear here.');return;}
  root.innerHTML='<table class="dashboard-activity-table"><thead><tr><th>User</th><th>Profile</th><th>Amount</th><th>Date &amp; Time</th></tr></thead><tbody>'+rows.map(row=>'<tr><td><span class="dashboard-user-cell">'+escapeHtml(row.matched_username||'—')+'</span><div class="dashboard-secondary-cell">'+escapeHtml(row.channel||'')+(row.trx_id?' · '+escapeHtml(row.trx_id):'')+'</div></td><td>'+escapeHtml(row.profile||'—')+'</td><td><strong>'+escapeHtml(dashboardMoney(row.amount))+'</strong></td><td>'+escapeHtml(dashboardOverviewDate(row.created_at))+'</td></tr>').join('')+'</tbody></table>';
}
async function pollHotspotOverview(){
  if(dashboardOverviewBusy||document.hidden)return;
  const view=document.getElementById('view-hotspot-dashboard');if(!view||view.style.display==='none'||view.classList.contains('hidden'))return;
  dashboardOverviewBusy=true;
  try{
    const data=await jsonFetch('/api/dashboard/hotspot-overview',{cache:'no-store',timeout:10000});
    if(!data||data.success===false)throw new Error(data?.message||'Dashboard overview unavailable');
    dashboardOverviewData=data;updateDashboardKpiValues(data);
    renderDashboardRecentCustomers(data.recentCustomers||[]);renderDashboardRecentRecharges(data.recentRecharges||[]);
  }catch(error){
    console.warn('[Dashboard Overview]',error.message||error);
    const grid=document.getElementById('dashboardKpiGrid');
    if(grid&&grid.getAttribute('aria-busy')==='true'){grid.querySelectorAll('.dashboard-kpi-card').forEach(card=>{card.classList.remove('is-loading');card.querySelector('.dashboard-kpi-value').textContent='Unavailable';card.setAttribute('aria-busy','false');});grid.setAttribute('aria-busy','false');}
    const c=document.getElementById('dashboardRecentCustomers'),r=document.getElementById('dashboardRecentRecharges');
    if(c&&c.querySelector('.dashboard-activity-empty'))c.innerHTML=dashboardOverviewEmpty('bi-exclamation-circle','Unable to load customers','Refresh to retry.');
    if(r&&r.querySelector('.dashboard-activity-empty'))r.innerHTML=dashboardOverviewEmpty('bi-exclamation-circle','Unable to load recharges','Refresh to retry.');
  }finally{dashboardOverviewBusy=false;}
}
async function loadDashboardRechargeFilter(period,configuredEndpoint){
  const allowed=new Set(['all','today','yesterday','last7days','thismonth','last30days','thisyear']);
  const filter=allowed.has(String(period||'all'))?String(period||'all'):'all';
  const content=document.getElementById('dynamicPageContent');if(!content)return;
  document.querySelectorAll('.admin-view').forEach(view=>view.style.display='none');
  content.style.display='block';content.hidden=false;
  if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
  safeSetText('pageTitle','Hotspot Recharges · '+(dashboardKpiPeriods.find(x=>x.id===filter)?.label||'All recent'));
  content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-hourglass-split text-success me-2"></i>Loading filtered Hotspot recharges…</div><div class="card-body text-center py-5"><div class="spinner-border text-success" role="status" aria-label="Loading"></div></div></div></section>';
  try{
    const expectedEndpoint='/api/dashboard/hotspot-overview'+(filter==='all'?'':'?filter='+encodeURIComponent(filter));const endpoint=configuredEndpoint===expectedEndpoint?configuredEndpoint:expectedEndpoint;
    const data=await jsonFetch(endpoint,{cache:'no-store',timeout:10000});
    if(!data||data.success===false)throw new Error(data?.message||'Could not load recharges');
    const rows=Array.isArray(data.filteredRecharges)?data.filteredRecharges:[];
    const title=filter==='all'?'Recent Hotspot Recharges':(dashboardKpiPeriods.find(x=>x.id===filter)?.label||filter)+' Hotspot Recharges';
    const filters='<div class="d-flex flex-wrap gap-2 mb-3">'+dashboardKpiPeriods.map(p=>'<button type="button" class="btn btn-sm '+(p.id===filter?'btn-success':'btn-outline-success')+'" data-recharge-filter="'+p.id+'">'+p.label+'</button>').join('')+'<button type="button" class="btn btn-sm '+(filter==='all'?'btn-success':'btn-outline-secondary')+'" data-recharge-filter="all">All recent</button></div>';
    const table=rows.length?'<div class="table-responsive dashboard-activity-table-wrap"><table class="table table-hover align-middle mb-0"><thead class="table-light" style="position:sticky;top:0;z-index:2"><tr><th>User</th><th>Profile</th><th>Amount</th><th>Gateway</th><th>Transaction ID</th><th>Date &amp; Time</th></tr></thead><tbody>'+rows.map(row=>'<tr><td>'+escapeHtml(row.matched_username||'—')+'</td><td>'+escapeHtml(row.profile||'—')+'</td><td><strong>'+escapeHtml(dashboardMoney(row.amount))+'</strong></td><td>'+escapeHtml(row.channel||'—')+'</td><td>'+escapeHtml(row.trx_id||'—')+'</td><td>'+escapeHtml(dashboardOverviewDate(row.created_at))+'</td></tr>').join('')+'</tbody></table></div>':dashboardOverviewEmpty('bi-receipt','No recharges found','No successful Hotspot recharge transactions match this period.');
    content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-3"><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Read-only ledger</div><h2 class="h5 fw-bold mb-1">'+escapeHtml(title)+'</h2><p class="small text-muted mb-0">Database-backed successful Hotspot recharge records · '+rows.length+' shown</p></div><button type="button" class="btn btn-outline-secondary btn-sm" id="dashboardRechargeBack"><i class="bi bi-arrow-left me-1"></i>Back to Dashboard</button></div>'+filters+'<div class="border rounded-3 overflow-hidden">'+table+'</div></div></div></section>';
    content.querySelectorAll('[data-recharge-filter]').forEach(button=>button.addEventListener('click',()=>void loadDashboardRechargeFilter(button.dataset.rechargeFilter)));
    const back=document.getElementById('dashboardRechargeBack');if(back)back.addEventListener('click',()=>{if(typeof switchView==='function')switchView('hotspot-dashboard');});
  }catch(error){content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="alert alert-danger">'+escapeHtml(error.message||'Unable to load filtered recharges.')+'</div><button type="button" class="btn btn-outline-success" onclick="switchView(\'dashboard\')">Back to Dashboard</button></section>';}
}
window.loadDashboardRechargeFilter=loadDashboardRechargeFilter;
function dashboardKpiRipple(button,event){
  const rect=button.getBoundingClientRect(),ripple=document.createElement('span');
  ripple.className='dashboard-kpi-ripple';ripple.style.left=((event.clientX||rect.width/2)-rect.left)+'px';ripple.style.top=((event.clientY||rect.height/2)-rect.top)+'px';button.appendChild(ripple);
  window.setTimeout(()=>ripple.remove(),650);
}
async function loadDashboardKpiTarget(card){
  if(!card)return;
  const button=document.querySelector('[data-kpi-id="'+card.id+'"]');if(button){button.classList.add('is-navigating');button.setAttribute('aria-busy','true');}
  try{
    if(card.id==='total-users'){
      if(typeof window.loadHotspotSection==='function') await window.loadHotspotSection('all','all_user');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('all');
    }else if(card.id==='active-users'){
      if(typeof window.loadHotspotSection==='function') await window.loadHotspotSection('active','active_user');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('active');
    }else if(card.id==='expired-users'){
      if(typeof window.loadHotspotVoucherRecords==='function') await window.loadHotspotVoucherRecords('cleanup','Expired & Cleanup');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('expired');
    }else if(card.id.startsWith('recharge-')){
      await loadDashboardRechargeFilter(card.period,card.apiEndpoint);
    }
  }catch(error){
    // Navigation failures must not block the panel with a placeholder alert.
    console.error('[Dashboard KPI navigation]',error);
  }
  finally{if(button){button.classList.remove('is-navigating');button.setAttribute('aria-busy','false');}}
}
function bindDashboardKpiEvents(){
  const grid=document.getElementById('dashboardKpiGrid');if(!grid||grid.dataset.bound==='1')return;grid.dataset.bound='1';
  grid.addEventListener('click',event=>{const button=event.target.closest('.dashboard-kpi-card');if(!button)return;dashboardKpiRipple(button,event);const card=dashboardKpiConfig.find(item=>item.id===button.dataset.kpiId);if(card)void loadDashboardKpiTarget(card);});
  const refresh=document.getElementById('refreshDashboardOverview');if(refresh)refresh.addEventListener('click',()=>void pollHotspotOverview());
  const allCustomers=document.getElementById('viewAllDashboardCustomers');if(allCustomers)allCustomers.addEventListener('click',()=>void window.loadHotspotVoucherRecords('all','All Hotspot Users'));
  const allRecharges=document.getElementById('viewAllDashboardRecharges');if(allRecharges)allRecharges.addEventListener('click',()=>void loadDashboardRechargeFilter('all'));
}
renderDashboardKpiCards();
bindDashboardKpiEvents();

const businessCardActions={monthlyIncome:'collection',yearlyIncome:'collection',todayCollection:'collection',outstandingDue:'due',activeHotspot:'hotspot',activePppoe:'pppoe',activePops:'pops',activeResellers:'resellers',activeStaff:'staff',expiringSoon:'expiring',openTickets:'support'};
const businessCardLabels={collection:'Open collections',due:'Open unpaid customers',hotspot:'Open active Hotspot users',pppoe:'Open PPPoE customers',pops:'Open POP management',resellers:'Open reseller accounts',staff:'Open employee directory',expiring:'View subscribers expiring soon',support:'Open support tickets',online:'View online subscribers',throughput:'Refresh network telemetry',fiber:'Open OLT status'};
function bindDashboardBusinessCardActions(){
  const root=document.getElementById('view-main-dashboard');
  if(!root)return;
  root.querySelectorAll('.business-kpi').forEach(card=>{
    const key=card.querySelector('[data-business-kpi]')?.dataset.businessKpi;
    const action=businessCardActions[key];
    if(!action)return;
    card.dataset.dashboardAction=action;
    card.setAttribute('role',key==='activePppoe'?'group':'button');
    card.tabIndex=0;
    card.setAttribute('aria-label',(businessCardLabels[action]||'Open dashboard details')+'. '+(card.querySelector('.business-kpi-label')?.textContent||'')+' '+(card.querySelector('.business-kpi-value')?.textContent||''));
  });
  const nocActions=['collection','fiber'];
  const nocIcons=['bi-cash-stack','bi-hdd-network'];
  root.querySelectorAll('.noc-kpi').forEach((card,index)=>{
    const top=card.querySelector('.noc-kpi-top');
    if(top&&!top.querySelector('.noc-kpi-icon')){
      const icon=document.createElement('span');
      icon.className='noc-kpi-icon';
      icon.setAttribute('aria-hidden','true');
      icon.innerHTML='<i class="bi '+nocIcons[index]+'"></i>';
      top.appendChild(icon);
    }
    const action=nocActions[index];
    if(!action)return;
    card.dataset.dashboardAction=action;
    card.setAttribute('role','button');
    card.tabIndex=0;
    card.setAttribute('aria-label',(businessCardLabels[action]||'Open dashboard details')+'. '+(top?.textContent||''));
  });
  if(root.dataset.businessActionsBound==='1')return;
  root.dataset.businessActionsBound='1';
  const run=async action=>{
    switch(action){
      case'collection':return window.loadPaymentsSection?.('all','all_payments');
      case'due':return window.loadCustomerSection?.('due','due_customer');
      case'hotspot':return window.loadHotspotSection?.('active','active_user');
      case'pppoe':return window.loadCustomerSection?.('active','active_customer');
      case'pops':return window.loadPopManagement?.();
      case'resellers':return window.loadResellerAccess?.();
      case'staff':return window.loadHRModule?.('employees');
      case'expiring':await pollNocStats();document.querySelector('#nocExpiringBody')?.closest('.noc-panel')?.scrollIntoView({behavior:'smooth',block:'center'});return true;
      case'support':return window.loadSupportTickets?.('all');
      case'fiber':return window.loadOltManagement?.('overview');
      default:return false;
    }
  };
  root.addEventListener('click',event=>{
    if(event.target.closest('button,a,input,select,textarea'))return;
    const card=event.target.closest('[data-dashboard-action]');
    if(card&&root.contains(card))void run(card.dataset.dashboardAction).catch(error=>console.warn('[Dashboard card action]',error?.message||error));
  });
  root.addEventListener('keydown',event=>{
    if(event.key!=='Enter'&&event.key!==' ')return;
    const card=event.target.closest('[data-dashboard-action]');
    if(!card||!root.contains(card)||event.target.closest('button,a,input,select,textarea'))return;
    event.preventDefault();
    void run(card.dataset.dashboardAction).catch(error=>console.warn('[Dashboard card action]',error?.message||error));
  });
}

async function pollBusinessOverview(){const view=document.getElementById('view-main-dashboard');if(document.hidden||!view||view.style.display==='none')return;const grid=document.getElementById('businessOverviewGrid');if(!grid)return;try{const d=await jsonFetch('/api/dashboard/business-overview',{cache:'no-store',timeout:10000});if(!d||d.success===false)throw new Error(d?.message||'Business metrics unavailable');const f=d.financial||{},c=d.customers||{},i=d.infrastructure||{},o=d.operations||{},money=v=>'৳ '+Number(v||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2}),count=v=>Number(v||0).toLocaleString('en-BD');const values={monthlyIncome:money(f.monthlyIncome),yearlyIncome:money(f.yearlyIncome),todayCollection:money(f.todayCollection),outstandingDue:money(f.outstandingDue),activeHotspot:count(c.activeHotspot),activePppoe:count(c.activePppoe),activePops:count(i.activePops),activeResellers:count(i.activeResellers),activeStaff:count(i.activeStaff),expiringSoon:count(o.expiringSoon),openTickets:count(o.openTickets)};Object.entries(values).forEach(([key,value])=>{const node=grid.querySelector('[data-business-kpi="'+key+'"]');if(node)node.textContent=value;});const dueBadge=grid.querySelector('[data-business-badge="outstandingDue"]');if(dueBadge)dueBadge.textContent=count(f.dueAccounts)+' unpaid accounts';const hotspotBadge=grid.querySelector('[data-business-badge="activeHotspot"]');if(hotspotBadge)hotspotBadge.textContent=count(c.activeHotspot)+' active · '+count(c.totalHotspot)+' total';const pppoeBadge=grid.querySelector('[data-business-badge="activePppoe"]');if(pppoeBadge)pppoeBadge.textContent=count(c.activePppoe)+' active · '+count(c.totalPppoe)+' total';safeSetText('businessOverviewUpdated','Updated '+new Date(d.generatedAt||Date.now()).toLocaleTimeString());grid.setAttribute('aria-busy','false');}catch(error){safeSetText('businessOverviewUpdated','Metrics temporarily unavailable');console.warn('[Business Overview]',error.message||error);}}

function oltRelativeTime(value){const ms=Date.parse(String(value||''));if(!Number.isFinite(ms))return '';const diff=Date.now()-ms;if(diff<0)return 'just now';const mins=Math.floor(diff/60000);if(mins<1)return 'just now';const days=Math.floor(mins/1440),hours=Math.floor((mins%1440)/60),rest=mins%60;if(days>0)return days+'d '+hours+'h ago';if(hours>0)return hours+'h '+rest+'m ago';return mins+' min ago';}
// Live OLT status for the NOC dashboard. Non-blocking: on any failure the
// dashboard-stats placeholders stay in place and the panel is untouched.
async function refreshNocOltStatus(){
    try{
        const d=await jsonFetch('/api/olt/status',{timeout:8000});
        if(!d||d.success===false||!Array.isArray(d.devices))return;
        const devices=d.devices;
        const ob=document.getElementById('nocOltStatus');
        if(!devices.length){
            if(ob){ob.className='badge bg-secondary';ob.textContent='Not configured';}
            safeSetText('nocOltName','No OLT configured');
            safeSetText('nocOltAddress','Add an OLT in OLT Management to enable live fiber telemetry');
            safeSetText('nocOnuTotal','—');safeSetText('nocPonActive','—');
            safeSetText('nocOltSeen','No telemetry yet');
            safeSetText('nocFiberSub','Direct OLT polling not configured');
            return;
        }
        const totalOnline=devices.reduce((n,x)=>n+Number(x.onuOnline||0),0);
        const totalLos=devices.reduce((n,x)=>n+Number(x.onuLos||0),0);
        const totalOffline=devices.reduce((n,x)=>n+Number(x.onuOffline||0),0);
        const totalOnu=devices.reduce((n,x)=>n+Number(x.onuTotal||0),0);
        const totalPon=devices.reduce((n,x)=>n+Number(x.ponActive||0),0);
        safeSetText('nocFiberValue',totalOnline+' Online • '+(totalLos+totalOffline)+' Alert');
        safeSetText('nocFiberSub',totalOnu+' ONUs registered'+(totalLos?' · '+totalLos+' LOS':'')+(totalOffline?' · '+totalOffline+' offline':''));
        safeSetText('nocPonSummary','PON '+totalPon+' active');
        const first=devices[0];
        const testStatus=String(first.lastTestStatus||'').toLowerCase();
        const ok=testStatus==='ok'||testStatus==='success'||testStatus==='reachable';
        const bad=testStatus==='failed'||testStatus==='error'||testStatus==='unreachable';
        if(ob){ob.className='badge '+(ok?'bg-success':bad?'bg-danger':'bg-secondary');ob.textContent=ok?'Online':bad?'Unreachable':'Checking…';}
        safeSetText('nocOltName',[first.name,first.model].filter(Boolean).join(' · ')||'OLT device');
        safeSetText('nocOltAddress',first.managementIp?String(first.managementIp):'IP not configured');
        safeSetText('nocOnuTotal',String(totalOnu));
        safeSetText('nocPonActive',String(totalPon));
        const seenAt=first.lastObservedAt||first.lastTestAt;
        const seenAgo=seenAt?oltRelativeTime(seenAt):'';
        safeSetText('nocOltSeen',seenAt?(seenAgo?'Last seen '+seenAgo:'Last seen '+new Date(seenAt).toLocaleString()):'No telemetry yet');
    }catch(e){console.warn('[NOC OLT status]',e.message||e);}
}
async function pollNocStats(){if(nocStatsBusy||document.hidden||!isAdminDashboardRoute())return;const v=document.getElementById('view-main-dashboard');if(!v||v.style.display==='none')return;const gatewayVerified=await ensureActiveGatewayVerified();if(gatewayVerified===null){safeSetText('nocSubscriberValue','Subscriber status unavailable');safeSetText('businessPppoeLive','Live status unavailable');safeSetText('nocRouterModel','Router unavailable');safeSetText('nocRouterUptime','Connection not verified');const rb0=document.getElementById('dashboardRouterStatus');if(rb0){rb0.className='badge bg-secondary';rb0.textContent='Checking…';}return;}if(!gatewayVerified){safeSetText('nocSubscriberValue','Subscriber status unavailable');safeSetText('businessPppoeLive','Live status unavailable');safeSetText('nocRouterModel','Router unavailable');safeSetText('nocRouterUptime','Connection not verified');safeSetText('dashboardRouterStatus','Unavailable');return;}nocStatsBusy=true;try{const sel=document.getElementById('dashboardInterface'),iface=sel&&sel.value||'aggregate',d=await jsonFetch('/api/dashboard/stats?interface='+encodeURIComponent(iface)),s=d.subscribers||{},t=d.traffic||{},b=d.billing||{},f=d.fiber||{},r=d.router||{};const subscriberMetricsAvailable=s.available!==false;safeSetText('nocSubscriberValue',subscriberMetricsAvailable?Number(s.online||0)+' / '+Number(s.total||0)+' Online':'Subscriber status unavailable');safeSetText('nocAvailability',subscriberMetricsAvailable&&Number(s.total)>0?Number(s.availability||0).toFixed(1)+'% Network Availability':'Network Availability unavailable');safeSetText('businessPppoeLive',subscriberMetricsAvailable?Number(s.online||0).toLocaleString('en-BD')+' online · '+Number(s.offline||0).toLocaleString('en-BD')+' offline':'Live status unavailable');safeSetText('nocInterfacePill','Interface: '+(t.interface||iface));safeSetText('nocBillingToday','৳ '+Number(b.todayAmount||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2}));safeSetText('nocBillingSub',Number(b.todayTransactions||0)+' Transactions Today • MTD '+nocMoney(b.mtdAmount));safeSetText('nocFiberValue',Number(f.online||0)+' Online • '+Number(f.warnings||0)+' Alert');safeSetText('nocFiberSub',Number(f.lowSignalCount||0)+' ONU with Low Optical Signal (≤ −25 dBm)');safeSetText('nocPonSummary','PON '+Number(f.activePonPorts||0)+'/'+Number(f.totalPonPorts||0));safeSetText('nocRouterModel',r.model||'RouterOS device');safeSetText('nocRouterUptime','Uptime '+(r.uptime||'unavailable'));safeSetText('metricCpu',r.cpuLoad==null?'—':Number(r.cpuLoad).toFixed(0)+'%');safeSetText('metricRam',r.memoryUsagePercent==null?'—':Number(r.memoryUsagePercent).toFixed(1)+'%');const cpu=document.getElementById('cpuBar'),ram=document.getElementById('ramBar');if(cpu)cpu.style.width=Math.max(0,Math.min(100,Number(r.cpuLoad)||0))+'%';if(ram)ram.style.width=Math.max(0,Math.min(100,Number(r.memoryUsagePercent)||0))+'%';const rb=document.getElementById('dashboardRouterStatus');if(rb){rb.className='badge '+(r.online===null?'bg-secondary':r.online?'bg-success':'bg-danger');rb.textContent=r.online===null?'Checking…':r.online?'Online':'Unavailable';}refreshNocOltStatus();nocUrgent(f.urgent||[]);nocExpiring(d.expiring||[]);safeSetText('nocTransferred',t.transferredTodayLabel||'Not available');safeSetText('nocLastUpdated','Updated '+new Date(d.generatedAt||Date.now()).toLocaleTimeString());if(Array.isArray(d.recentPayments)){const body=document.getElementById('recentPaymentsBody');if(body)body.innerHTML=d.recentPayments.map(p=>'<tr><td>'+nocEsc(p.trx_id)+'</td><td>'+nocEsc(p.channel)+'</td><td>'+nocMoney(p.amount)+'</td><td>'+nocEsc(p.status)+'</td><td>'+nocEsc(p.created_at?FazDate.formatDateTime(p.created_at):'—')+'</td></tr>').join('')||'<tr><td colspan="5" class="text-center py-3 text-muted">No recent payments.</td></tr>';}}catch(e){console.warn('[NOC Dashboard]',e.message||e);}finally{nocStatsBusy=false;}}
function startNocPolling(){if(window.nocStatsTimer)clearInterval(window.nocStatsTimer);if(window.hotspotOverviewTimer)clearInterval(window.hotspotOverviewTimer);if(window.businessOverviewTimer)clearInterval(window.businessOverviewTimer);bindDashboardBusinessCardActions();void pollNocStats();void pollHotspotOverview();void pollBusinessOverview();window.nocStatsTimer=setInterval(()=>void pollNocStats(),5000);window.hotspotOverviewTimer=setInterval(()=>void pollHotspotOverview(),30000);window.businessOverviewTimer=setInterval(()=>void pollBusinessOverview(),30000);}document.addEventListener('visibilitychange',()=>{if(!document.hidden){void pollNocStats();void pollBusinessOverview();}});

        async function safeAdminBootStep(label, task) {
            try { return await Promise.resolve().then(task); }
            catch (error) { console.error('[Admin Boot] ' + label + ' failed:', error); return null; }
        }

        // Defensive guard: customer date fields use text + Flatpickr, never native date controls.
        function enforceCustomerDateDisplay(root) {
            const scope = root && root.querySelectorAll ? root : document;
            const selector = '#connectionDate, #activationDate, #expirationDate, #cpExpiration, #editCustomerModal input[type="date"], #customerEditFormModal input[type="date"], #customerProfileModal input[type="date"]';
            const candidates = [];
            if (scope.matches && scope.matches(selector)) candidates.push(scope);
            if (scope.querySelectorAll) scope.querySelectorAll(selector).forEach(input => candidates.push(input));
            candidates.forEach(input => {
                if (!(input instanceof HTMLInputElement)) return;
                const previousValue = String(input.value || '').trim();
                if (input.type === 'date') input.type = 'text';
                if (!['connectionDate', 'activationDate', 'expirationDate', 'cpExpiration'].includes(input.id) && !previousValue) return;
                input.placeholder = 'DD/MM/YYYY';
                input.inputMode = 'numeric';
                input.autocomplete = 'off';
                input.maxLength = 10;
                input.setAttribute('pattern', '\\d{2}/\\d{2}/\\d{4}');
                input.dataset.dateFormat = 'DD/MM/YYYY';
                const iso = dateInputToIso(previousValue);
                if (iso) input.value = formatDateForInput(iso);
            });
            initializeCustomerDatePickers(scope);
        }

        function initializeCustomerDateFormatGuard() {
            enforceCustomerDateDisplay(document);
            if (document.documentElement.dataset.customerDateGuardBound === '1') return;
            document.documentElement.dataset.customerDateGuardBound = '1';
            document.addEventListener('show.bs.modal', event => enforceCustomerDateDisplay(event.target), true);
            document.addEventListener('shown.bs.modal', event => enforceCustomerDateDisplay(event.target), true);
            const observer = new MutationObserver(records => {
                records.forEach(record => {
                    // Catch scripts that change an existing date field back to type="date".
                    if (record.type === 'attributes' && record.target instanceof HTMLInputElement) {
                        enforceCustomerDateDisplay(record.target);
                        return;
                    }
                    record.addedNodes?.forEach(node => {
                        if (node.nodeType === Node.ELEMENT_NODE) enforceCustomerDateDisplay(node);
                    });
                });
            });
            observer.observe(document.documentElement, {
                childList: true, subtree: true, attributes: true, attributeFilter: ['type']
            });
        }

        // Bangladesh customer-address map with cascading administrative dropdowns.
        // Location catalogue is loaded from BDAPIS; free-text details remain for house/village/landmarks.
        // This searches an entered address and is not GPS-based live tracking.
        window.loadGoogleMapTracking = function() {
            purgeStuckBackdrops();
            currentCustomerTitleKey = '';
            currentPaymentTitleKey = '';
            setPageTitleSafe('Google Maps');
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.innerHTML = `
                <section class="admin-view p-3">
                    <div class="d-flex flex-wrap align-items-center gap-3 mb-4">
                        <div class="rounded-4 d-flex align-items-center justify-content-center shadow-sm" style="width:58px;height:58px;background:linear-gradient(135deg,#dcfce7,#d1fae5);color:#065f46;font-size:26px"><i class="bi bi-geo-alt-fill"></i></div>
                        <div class="me-auto"><div class="small text-success fw-bold text-uppercase">Live Tracking / Bangladesh</div><h3 class="mb-1 fw-bold">Google Maps — Customer Location</h3><div class="text-muted">বিভাগ থেকে ইউনিয়ন পর্যন্ত ড্রপডাউন থেকে নির্বাচন করুন, তারপর বাড়ি/গ্রামের বিস্তারিত দিন।</div></div>
                        <span class="badge rounded-pill text-bg-light border px-3 py-2"><i class="bi bi-map me-1"></i>Bangladesh address finder</span>
                    </div>
                    <div class="card border-0 shadow-sm rounded-4 mb-4">
                        <div class="card-body p-3 p-lg-4">
                            <div class="d-flex align-items-center gap-2 mb-3"><i class="bi bi-list-check text-success fs-5"></i><h5 class="fw-bold mb-0">ঠিকানা নির্বাচন</h5><span id="bdGeoStatus" class="small text-muted ms-auto">লোকেশনের তালিকা লোড হচ্ছে…</span></div>
                            <form id="bdGoogleMapSearchForm">
                                <div class="row g-3">
                                    <div class="col-12"><label for="bdMapCustomerName" class="form-label fw-semibold">Customer name / location label <span class="text-muted fw-normal">(optional)</span></label><input id="bdMapCustomerName" class="form-control" maxlength="120" placeholder="যেমন: Rahim Uddin — Home connection"></div>
                                    <div class="col-md-6"><label for="bdMapDivision" class="form-label fw-semibold">বিভাগ (Division) <span class="text-danger">*</span></label><select id="bdMapDivision" class="form-select" required><option value="">বিভাগ নির্বাচন করুন</option></select></div>
                                    <div class="col-md-6"><label for="bdMapDistrict" class="form-label fw-semibold">জেলা (District) <span class="text-danger">*</span></label><select id="bdMapDistrict" class="form-select" required disabled><option value="">আগে বিভাগ নির্বাচন করুন</option></select></div>
                                    <div class="col-md-6"><label for="bdMapUpazila" class="form-label fw-semibold">উপজেলা / থানা (Upazila / Thana) <span class="text-danger">*</span></label><select id="bdMapUpazila" class="form-select" required disabled><option value="">আগে জেলা নির্বাচন করুন</option></select></div>
                                    <div class="col-md-6"><label for="bdMapUnion" class="form-label fw-semibold">ইউনিয়ন / স্থানীয় এলাকা (Union)</label><select id="bdMapUnion" class="form-select" disabled><option value="">আগে উপজেলা নির্বাচন করুন</option></select></div>
                                    <div class="col-md-4"><label for="bdMapWard" class="form-label fw-semibold">ওয়ার্ড নম্বর (Ward)</label><select id="bdMapWard" class="form-select"><option value="">ওয়ার্ড নির্বাচন করুন</option>${Array.from({length:9},(_,i)=>`<option value="${i+1}">${i+1} নং ওয়ার্ড</option>`).join('')}<option value="other">তালিকায় নেই / Other</option></select><input id="bdMapWardOther" class="form-control mt-2 d-none" maxlength="60" placeholder="ওয়ার্ড নম্বর / নাম লিখুন"></div>
                                    <div class="col-md-4"><label for="bdMapLocality" class="form-label fw-semibold">গ্রাম / মহল্লা / বাজার</label><input id="bdMapLocality" class="form-control" maxlength="180" placeholder="গ্রাম, পাড়া বা বাজারের নাম"></div>
                                    <div class="col-md-4"><label for="bdMapHouseRoad" class="form-label fw-semibold">বাড়ি / রোড / হোল্ডিং</label><input id="bdMapHouseRoad" class="form-control" maxlength="180" placeholder="বাড়ি নম্বর, রোড বা হোল্ডিং"></div>
                                    <div class="col-md-6"><label for="bdMapMunicipality" class="form-label fw-semibold">পৌরসভা / সিটি কর্পোরেশন <span class="text-muted fw-normal">(optional)</span></label><input id="bdMapMunicipality" class="form-control" maxlength="120" placeholder="প্রযোজ্য হলে নাম লিখুন"></div>
                                    <div class="col-md-6"><label for="bdMapExtraAddress" class="form-label fw-semibold">ল্যান্ডমার্ক / পোস্টকোড <span class="text-muted fw-normal">(optional)</span></label><input id="bdMapExtraAddress" class="form-control" maxlength="220" placeholder="মসজিদ, স্কুল, বাজার বা পোস্টকোড"></div>
                                    <div class="col-12 d-flex flex-wrap gap-2 align-items-center"><button class="btn btn-success px-4" type="submit"><i class="bi bi-search me-2"></i>Find on Google Maps</button><button class="btn btn-outline-secondary" type="reset"><i class="bi bi-arrow-counterclockwise me-1"></i>Clear</button><span class="small text-muted">যত বেশি সঠিক বিবরণ দেবেন, ম্যাপে সঠিক অবস্থান পাওয়ার সম্ভাবনা তত বাড়বে।</span></div>
                                </div>
                            </form>
                        </div>
                    </div>
                    <div id="bdMapResult" class="card border-0 shadow-sm rounded-4 overflow-hidden">
                        <div class="card-body p-5 text-center text-muted"><i class="bi bi-map fs-1 d-block mb-3"></i><h5 class="fw-bold text-dark">Bangladesh customer map</h5><p class="mb-0">বিভাগ, জেলা ও উপজেলা নির্বাচন করে ঠিকানার বিস্তারিত দিন, তারপর Google Maps-এ খুঁজুন।</p></div>
                    </div>
                    <div class="small text-muted mt-3"><i class="bi bi-info-circle me-1"></i>এটি নির্বাচিত ঠিকানা Google Maps-এ খুঁজে দেখায়; গ্রাহকের ফোনের GPS থেকে লাইভ অবস্থান সংগ্রহ করে না। গ্রাম বা ওয়ার্ডের নির্ভুল পিন Google Maps-এর তথ্যের ওপরও নির্ভর করে।</div>
                </section>`;
            const form = document.getElementById('bdGoogleMapSearchForm');
            const result = document.getElementById('bdMapResult');
            const status = document.getElementById('bdGeoStatus');
            const divisionSelect = document.getElementById('bdMapDivision');
            const districtSelect = document.getElementById('bdMapDistrict');
            const upazilaSelect = document.getElementById('bdMapUpazila');
            const unionSelect = document.getElementById('bdMapUnion');
            const wardSelect = document.getElementById('bdMapWard');
            const wardOther = document.getElementById('bdMapWardOther');
            const apiBases = ['https://bdapis.vercel.app/geo/v2.0', 'https://bdopenapi.vercel.app/api/geo'];
            const knownDivisions = [
                {id:'1',name:'Barishal',bn_name:'বরিশাল'},
                {id:'2',name:'Chattogram',bn_name:'চট্টগ্রাম'},
                {id:'3',name:'Dhaka',bn_name:'ঢাকা'},
                {id:'4',name:'Khulna',bn_name:'খুলনা'},
                {id:'5',name:'Rajshahi',bn_name:'রাজশাহী'},
                {id:'6',name:'Rangpur',bn_name:'রংপুর'},
                {id:'7',name:'Sylhet',bn_name:'সিলেট'},
                {id:'8',name:'Mymensingh',bn_name:'ময়মনসিংহ'}
            ];
            const unwrap = payload => {
                if (Array.isArray(payload)) return payload;
                for (const key of ['data','results','items','divisions','districts','upazilas','unions']) {
                    if (Array.isArray(payload?.[key])) return payload[key];
                }
                return [];
            };
            const getId = item => String(item?.id ?? item?._id ?? item?.division_id ?? item?.district_id ?? item?.upazila_id ?? item?.union_id ?? item?.code ?? '');
            const getName = item => {
                const bn = item?.name_bn ?? item?.bn_name ?? item?.name?.bn ?? item?.name?.local ?? item?.bangla ?? item?.nameBangla ?? '';
                const en = item?.name_en ?? item?.en_name ?? item?.name?.en ?? item?.english ?? item?.nameEnglish ?? (typeof item?.name === 'string' ? item.name : '');
                return {bn:String(bn || ''), en:String(en || '')};
            };
            const setPlaceholder = (select, text, disabled = true) => {
                select.replaceChildren(new Option(text, ''));
                select.disabled = disabled;
            };
            const fillSelect = (select, items, placeholder) => {
                setPlaceholder(select, placeholder, false);
                const fragment = document.createDocumentFragment();
                items.forEach(item => {
                    const id = getId(item);
                    const names = getName(item);
                    const label = [names.bn, names.en].filter((v,i,a)=>v && a.indexOf(v)===i).join(' — ') || names.en || names.bn || String(item?.name || id);
                    if (!id || !label) return;
                    fragment.appendChild(new Option(label, id));
                });
                select.appendChild(fragment);
                if (select.options.length <= 1) setPlaceholder(select, 'তথ্য পাওয়া যায়নি', true);
            };
            const fetchLocations = async path => {
                let lastError;
                for (const base of apiBases) {
                    try {
                        const response = await fetch(base + path, {headers:{'Accept':'application/json'}, signal:AbortSignal.timeout(7000)});
                        if (!response.ok) throw new Error('Location list request failed (' + response.status + ')');
                        const items = unwrap(await response.json());
                        if (items.length) return items;
                        throw new Error('Location API returned an empty list');
                    } catch (error) { lastError = error; }
                }
                throw lastError || new Error('Location list unavailable');
            };
            const loadChildren = async (path, select, placeholder) => {
                setPlaceholder(select, 'তালিকা লোড হচ্ছে…', true);
                try {
                    const items = await fetchLocations(path);
                    fillSelect(select, items, placeholder);
                    return items.length;
                } catch (error) {
                    setPlaceholder(select, 'তালিকা লোড হয়নি — আবার চেষ্টা করুন', true);
                    throw error;
                }
            };
            const resetBelowDivision = () => {
                setPlaceholder(districtSelect,'আগে বিভাগ নির্বাচন করুন');
                setPlaceholder(upazilaSelect,'আগে জেলা নির্বাচন করুন');
                setPlaceholder(unionSelect,'আগে উপজেলা নির্বাচন করুন');
            };
            const resetBelowDistrict = () => {
                setPlaceholder(upazilaSelect,'আগে জেলা নির্বাচন করুন');
                setPlaceholder(unionSelect,'আগে উপজেলা নির্বাচন করুন');
            };
            divisionSelect.addEventListener('change', async () => {
                resetBelowDivision();
                if (!divisionSelect.value) return;
                try {
                    await loadChildren('/districts/' + encodeURIComponent(divisionSelect.value), districtSelect, 'জেলা নির্বাচন করুন');
                    status.textContent = 'বিভাগ ও জেলার তালিকা প্রস্তুত';
                } catch (error) {
                    status.textContent = 'লোকেশনের তালিকা লোড করা যায়নি';
                    console.warn('[Google Maps] districts list unavailable:', error);
                }
            });
            districtSelect.addEventListener('change', async () => {
                resetBelowDistrict();
                if (!districtSelect.value) return;
                try {
                    await loadChildren('/upazilas/' + encodeURIComponent(districtSelect.value), upazilaSelect, 'উপজেলা / থানা নির্বাচন করুন');
                } catch (error) {
                    status.textContent = 'উপজেলার তালিকা লোড করা যায়নি';
                    console.warn('[Google Maps] upazila list unavailable:', error);
                }
            });
            upazilaSelect.addEventListener('change', async () => {
                setPlaceholder(unionSelect,'তালিকা লোড হচ্ছে…',true);
                if (!upazilaSelect.value) { setPlaceholder(unionSelect,'আগে উপজেলা নির্বাচন করুন'); return; }
                try {
                    const count = await loadChildren('/unions/' + encodeURIComponent(upazilaSelect.value), unionSelect, 'ইউনিয়ন নির্বাচন করুন');
                    if (!count) setPlaceholder(unionSelect,'ইউনিয়নের তথ্য নেই',true);
                } catch (error) {
                    setPlaceholder(unionSelect,'ইউনিয়নের তালিকা লোড হয়নি',true);
                    status.textContent = 'ইউনিয়নের তালিকা লোড করা যায়নি';
                    console.warn('[Google Maps] union list unavailable:', error);
                }
            });
            wardSelect.addEventListener('change', () => wardOther.classList.toggle('d-none', wardSelect.value !== 'other'));
            const selectedLabel = select => select?.selectedOptions?.[0] && select.value ? select.selectedOptions[0].textContent.trim() : '';
            const makeQuery = () => {
                const division = selectedLabel(divisionSelect);
                const district = selectedLabel(districtSelect);
                const upazila = selectedLabel(upazilaSelect);
                if (!division || !district || !upazila) throw new Error('বিভাগ, জেলা এবং উপজেলা / থানা ড্রপডাউন থেকে নির্বাচন করুন।');
                const ward = wardSelect.value === 'other' ? wardOther.value.trim() : wardSelect.value ? wardSelect.value + ' নং ওয়ার্ড' : '';
                return [
                    document.getElementById('bdMapHouseRoad').value.trim(),
                    document.getElementById('bdMapLocality').value.trim(),
                    selectedLabel(unionSelect),
                    ward,
                    document.getElementById('bdMapMunicipality').value.trim(),
                    upazila, district, division,
                    document.getElementById('bdMapExtraAddress').value.trim(),
                    'Bangladesh'
                ].filter(Boolean).join(', ');
            };
            const showMap = (query, label) => {
                const encoded = encodeURIComponent(query);
                const embedUrl = 'https://maps.google.com/maps?q=' + encoded + '&z=16&output=embed';
                const openUrl = 'https://www.google.com/maps/search/?api=1&query=' + encoded;
                result.innerHTML = '<div class="p-3 p-lg-4 border-bottom d-flex flex-wrap align-items-center gap-2"><div class="me-auto"><div class="small text-success fw-bold">ADDRESS SEARCH RESULT</div><h5 class="fw-bold mb-1">' + escapeHtml(label || 'Customer location') + '</h5><div class="small text-muted">' + escapeHtml(query) + '</div></div><a class="btn btn-outline-primary" href="' + openUrl + '" target="_blank" rel="noopener noreferrer"><i class="bi bi-box-arrow-up-right me-1"></i>Open in Google Maps</a></div><div style="width:100%;height:clamp(360px,62vh,680px);background:#e5e7eb"><iframe title="Google Maps customer address" src="' + embedUrl + '" width="100%" height="100%" style="border:0" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe></div><div class="p-3 bg-light small text-muted"><i class="bi bi-crosshair me-1"></i>ম্যাপের অবস্থান মিলিয়ে দেখুন। পিন সঠিক না হলে গ্রাম, ওয়ার্ড, রোড বা ল্যান্ডমার্কের তথ্য যোগ করুন।</div>';
            };
            form?.addEventListener('submit', event => {
                event.preventDefault();
                try {
                    const query = makeQuery();
                    showMap(query, String(document.getElementById('bdMapCustomerName')?.value || '').trim());
                } catch (error) {
                    window.alert(error.message || 'সঠিক বাংলাদেশি ঠিকানা নির্বাচন করুন।');
                }
            });
            form?.addEventListener('reset', () => {
                window.setTimeout(() => {
                    resetBelowDivision();
                    wardOther.classList.add('d-none');
                    if (result) result.innerHTML = '<div class="card-body p-5 text-center text-muted"><i class="bi bi-map fs-1 d-block mb-3"></i><h5 class="fw-bold text-dark">Bangladesh customer map</h5><p class="mb-0">বিভাগ, জেলা ও উপজেলা নির্বাচন করে ঠিকানার বিস্তারিত দিন।</p></div>';
                }, 0);
            });
            (async () => {
                try {
                    let items;
                    try { items = await fetchLocations('/divisions'); }
                    catch (error) {
                        // Keep the first dropdown usable even if both public geo APIs are temporarily unavailable.
                        console.warn('[Google Maps] using built-in division fallback:', error);
                        items = knownDivisions;
                    }
                    fillSelect(divisionSelect, items, 'বিভাগ নির্বাচন করুন');
                    status.textContent = items === knownDivisions
                        ? 'বিভাগ নির্বাচন চালু; জেলা/উপজেলা তালিকার জন্য নেটওয়ার্ক দরকার'
                        : 'বিভাগ ও প্রশাসনিক তালিকা প্রস্তুত';
                } catch (error) {
                    status.textContent = 'বিভাগের তালিকা প্রস্তুত করা যায়নি';
                    setPlaceholder(divisionSelect,'বিভাগের তালিকা পাওয়া যায়নি',false);
                    console.warn('[Google Maps] divisions list unavailable:', error);
                }
            })();
        };


        /*
         * FAZ NETWORK admin SPA navigation:
         * - URL is the source of truth for the active view.
         * - Existing view loaders remain responsible for data and rendering.
         * - Route wrappers are intentionally UI-only; API/backend contracts are unchanged.
         */
        (function installPersistentAdminRouting() {
            if (window.__fazAdminRoutingInstalled) return;
            const adminPath = window.location.pathname.replace(/\/+$/, '') || '/';
            if (!/^\/admin(?:\/|$)/.test(adminPath)) return;
            window.__fazAdminRoutingInstalled = true;

            const allowed = {
                pages: ['dashboard', 'add-customer', 'all-customer', 'payments', 'general-settings'],
                customerFilters: ['all', 'online', 'offline', 'active', 'expire', 'expire_today_yesterday', 'expire_7_days', 'new', 'due'],
                customerTitles: ['all_customer', 'online_customer', 'offline_customer', 'active_customer', 'expire_customer', 'expire_today_yesterday', 'expire_7_days', 'new_customer', 'due_collection'],
                paymentFilters: ['all', 'bkash', 'nagad', 'rocket'],
                paymentTitles: ['all_payments', 'bkash_payments', 'nagad_payments', 'rocket_payments', 'PPPoE Payments', 'Hotspot Payments'],
                paymentServiceTypes: ['pppoe', 'hotspot'],
                hotspotSections: ['dashboard', 'users', 'add-user', 'profiles', 'server-profiles', 'voucher-generator', 'vouchers', 'sales'],
                hotspotFilters: ['all', 'active', 'offline'],
                hotspotTitles: ['all_user', 'active_user', 'offline_user'],
                voucherFilters: ['all', 'cleanup'],
                oltModes: ['overview', 'pon-ports', 'onts', 'alarms', 'topology']
            };
            const customerTitleByFilter = {
                all: 'all_customer', online: 'online_customer', offline: 'offline_customer',
                active: 'active_customer', expire: 'expire_customer',
                expire_today_yesterday: 'expire_today_yesterday', expire_7_days: 'expire_7_days',
                new: 'new_customer', due: 'due_collection'
            };
            const paymentTitleByFilter = {
                all: 'all_payments',
                bkash: 'bkash_payments', nagad: 'nagad_payments', rocket: 'rocket_payments'
            };
            const moduleTitles = {
            };
            const state = { depth: 0, restoring: false, current: null };

            function has(list, value) {
                return list.indexOf(String(value || '')) !== -1;
            }
            function isSuperAdminRole(role) {
                return String(role || '').toLowerCase().replace(/[\s_-]/g, '') === 'superadmin';
            }
            function cleanRoute(route) {
                if (!route || typeof route !== 'object') return { view: 'not-found', path: window.location.pathname };
                if (route.view === 'dashboard') return { view: 'dashboard' };
                if (route.view === 'page' && has(allowed.pages, route.page)) {
                    if (route.page === 'dashboard') return { view: 'dashboard' };
                    if (route.page === 'all-customer') return { view: 'customers', filter: 'all', title: 'all_customer' };
                    if (route.page === 'payments') return { view: 'payments', filter: 'all', title: 'all_payments', channel: route.channel || '' };
                    if (route.page === 'general-settings') return { view: 'settings', section: 'brand' };
                    return { view: 'page', page: route.page, channel: route.channel || '' };
                }
                if (route.view === 'settings') {
                    const sections = ['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'];
                    return { view: 'settings', section: sections.includes(String(route.section || '')) ? String(route.section) : 'brand' };
                }
                if (route.view === 'customers') {
                    const filter = has(allowed.customerFilters, route.filter) ? route.filter : 'all';
                    const title = has(allowed.customerTitles, route.title) ? route.title : customerTitleByFilter[filter];
                    return { view: 'customers', filter, title };
                }
                if (route.view === 'payments') {
                    const filter = has(allowed.paymentFilters, route.filter) ? route.filter : 'all';
                    const title = has(allowed.paymentTitles, route.title) ? route.title : paymentTitleByFilter[filter];
                    const serviceType = has(allowed.paymentServiceTypes, route.serviceType) ? route.serviceType : '';
                    return { view: 'payments', filter, title, serviceType };
                }
                if (route.view === 'hotspot') {
                    const section = has(allowed.hotspotSections, route.section) ? route.section : 'dashboard';
                    const filter = has(allowed.hotspotFilters, route.filter) ? route.filter : 'all';
                    const title = has(allowed.hotspotTitles, route.title) ? route.title : (filter === 'active' ? 'active_user' : filter === 'offline' ? 'offline_user' : 'all_user');
                    const voucherFilter = has(allowed.voucherFilters, route.filter) ? route.filter : 'all';
                    return { view: 'hotspot', section, filter: section === 'vouchers' ? voucherFilter : filter, title };
                }
                if (route.view === 'olt') return { view: 'olt', mode: has(allowed.oltModes, route.mode) ? route.mode : 'overview' };
                if (route.view === 'support') {
                    const category = ['all','software','website'].includes(String(route.category || 'all')) ? String(route.category || 'all') : 'all';
                    return { view: 'support', category };
                }
                if (route.view === 'hr') {
                    const section = ['departments','employees','added'].includes(String(route.section || 'employees')) ? String(route.section || 'employees') : 'employees';
                    return { view: 'hr', section };
                }
                if (route.view === 'network-diagram') return { view: 'network-diagram' };
                if (route.view === 'live-logs') {
                    return isSuperAdminRole(document.body.dataset.userRole)
                        ? { view: 'live-logs' }
                        : { view: 'not-found', path: window.location.pathname };
                }
                if (route.view === 'sub-staff') return { view: 'sub-staff' };
                if (route.view === 'pop-management') return { view: 'pop-management' };
                if (route.view === 'reseller-accounts') return { view: 'reseller-accounts' };
                if (route.view === 'account-dashboard') return { view: 'account-dashboard' };
                if (route.view === 'account-manage') return { view: 'account-manage' };
                if (route.view === 'vpn') return { view: 'vpn' };
                if (route.view === 'vpn-port-forwarding') return { view: 'vpn-port-forwarding' };
                if (route.view === 'ipdr-reports') return { view: 'ipdr-reports' };
                if (route.view === 'cash-handovers') return { view: 'cash-handovers' };
                if (route.view === 'usage-analytics') return { view: 'usage-analytics', type: String(route.type || '') === 'hotspot' ? 'hotspot' : 'pppoe' };
                if (route.view === 'stock-inventory') return { view: 'stock-inventory' };
                if (route.view === 'saas-tenants') return { view: 'saas-tenants' };
                if (['devices', 'packages', 'ip-pools', 'staff', 'audit', 'maps', 'connection-requests', 'mac-reset-requests', 'package-change-requests'].indexOf(route.view) !== -1) {
                    return { view: route.view };
                }
                if (route.view === 'module' && Object.prototype.hasOwnProperty.call(moduleTitles, String(route.module || ''))) {
                    return { view: 'module', module: String(route.module) };
                }
                return { view: 'not-found', path: String(route.path || window.location.pathname) };
            }
            const isSuperAdmin = (r) => String(r || '').toLowerCase().replace(/[\s_-]/g, '') === 'superadmin';
                function routeFromPath(path) {
                const routes = {
                    '/admin/dashboard': { view: 'dashboard' },
                    '/admin/customers/add': { view: 'page', page: 'add-customer' },
                    '/admin/customers/all': { view: 'customers', filter: 'all', title: 'all_customer' },
                    '/admin/customers/online': { view: 'customers', filter: 'online', title: 'online_customer' },
                    '/admin/customers/offline': { view: 'customers', filter: 'offline', title: 'offline_customer' },
                    '/admin/customers/active': { view: 'customers', filter: 'active', title: 'active_customer' },
                    '/admin/customers/expired': { view: 'customers', filter: 'expire', title: 'expire_customer' },
                    '/admin/customers/expiring-today-yesterday': { view: 'customers', filter: 'expire_today_yesterday', title: 'expire_today_yesterday' },
                    '/admin/customers/expiring-next-7-days': { view: 'customers', filter: 'expire_7_days', title: 'expire_7_days' },
                    '/admin/customers/new': { view: 'customers', filter: 'new', title: 'new_customer' },
                    '/admin/customers/due': { view: 'customers', filter: 'due', title: 'due_collection' },
                    '/admin/payments/all': { view: 'payments', filter: 'all', title: 'all_payments' },
                    '/admin/payments/pppoe': { view: 'payments', filter: 'all', title: 'PPPoE Payments', serviceType: 'pppoe' },
                    '/admin/payments/hotspot': { view: 'payments', filter: 'all', title: 'Hotspot Payments', serviceType: 'hotspot' },
                    '/admin/payments/bkash': { view: 'payments', filter: 'bkash', title: 'bkash_payments' },
                    '/admin/payments/nagad': { view: 'payments', filter: 'nagad', title: 'nagad_payments' },
                    '/admin/payments/rocket': { view: 'payments', filter: 'rocket', title: 'rocket_payments' },
                    '/admin/hotspot/dashboard': { view: 'hotspot', section: 'dashboard' },
                    '/admin/hotspot/users/all': { view: 'hotspot', section: 'users', filter: 'all', title: 'all_user' },
                    '/admin/hotspot/users/active': { view: 'hotspot', section: 'users', filter: 'active', title: 'active_user' },
                    '/admin/hotspot/profiles': { view: 'hotspot', section: 'profiles' },
                    '/admin/hotspot/server-profiles': { view: 'hotspot', section: 'server-profiles' },
                    '/admin/hotspot/vouchers/generate': { view: 'hotspot', section: 'voucher-generator' },
                    '/admin/hotspot/vouchers/manage': { view: 'hotspot', section: 'vouchers', filter: 'all' },
                    '/admin/hotspot/vouchers/cleanup': { view: 'hotspot', section: 'vouchers', filter: 'cleanup' },
                    '/admin/hotspot/sales': { view: 'hotspot', section: 'sales' },
                    '/admin/network/mikrotik-devices': { view: 'devices' },
                    '/admin/packages': { view: 'packages' },
                    '/admin/network/ip-pools': { view: 'ip-pools' },
                    '/admin/olt': { view: 'olt', mode: 'overview' },
                    '/admin/olt/overview': { view: 'olt', mode: 'overview' },
                    '/admin/olt/pon-ports': { view: 'olt', mode: 'pon-ports' },
                    '/admin/olt/onus': { view: 'olt', mode: 'onts' },
                    '/admin/olt/alarms': { view: 'olt', mode: 'alarms' },
                    '/admin/olt/topology': { view: 'olt', mode: 'topology' },
                    '/admin/network/olt': { view: 'olt', mode: 'overview' },
                    '/admin/network/olt/onts': { view: 'olt', mode: 'onts' },
                    '/admin/network/olt/topology': { view: 'olt', mode: 'topology' },
                    '/admin/staff': { view: 'staff' },
                    '/admin/audit-logs': { view: 'audit' },
                    '/admin/live-logs': { view: 'live-logs' },
                    '/admin/network/maps': { view: 'maps' },
                    '/admin/connection-requests': { view: 'connection-requests' },
                    '/admin/package-change-requests': { view: 'package-change-requests' },
                    '/admin/mac-reset-requests': { view: 'mac-reset-requests' },
                    '/admin/support/tickets': { view: 'support', category: 'all' },
                    '/admin/settings': { view: 'settings', section: 'brand' },
                    '/admin/settings/general': { view: 'settings', section: 'brand' },
                    '/admin/settings/brand-identity': { view: 'settings', section: 'brand' },
                    '/admin/settings/billing-expiry': { view: 'settings', section: 'billing' },
                    '/admin/settings/payment-webhooks': { view: 'settings', section: 'payments' },
                    '/admin/settings/sms-alerts': { view: 'settings', section: 'sms' },
                    '/admin/settings/hotspot-portal': { view: 'settings', section: 'hotspot-portal' },
                    '/admin/settings/webhooks': { view: 'settings', section: 'webhooks' },
                    '/admin/api-webhooks': { view: 'settings', section: 'payments' },
                    '/admin/api-webhooks/payment-webhooks': { view: 'settings', section: 'payments' },
                    '/admin/api-webhooks/api-keys': { view: 'settings', section: 'webhooks' },
                    '/admin/api-webhooks/logs': { view: 'settings', section: 'webhook-logs' },
                    '/admin/settings/automation-call': { view: 'settings', section: 'automation-call' },
                    '/admin/network/diagram': { view: 'network-diagram' },
                    '/admin/vpn': { view: 'vpn' },
                    '/admin/vpn/port-forwarding': { view: 'vpn-port-forwarding' },
                    '/admin/account/dashboard': { view: 'account-dashboard' },
                    '/admin/account/manage': { view: 'account-manage' },
                    '/admin/support/software': { view: 'support', category: 'software' },
                    '/admin/support/website': { view: 'support', category: 'website' },
                    '/admin/hr/departments': { view: 'hr', section: 'departments' },
                    '/admin/hr/employees': { view: 'hr', section: 'employees' },
                    '/admin/hr/employees/added': { view: 'hr', section: 'added' },
                    '/admin/resellers/sub-staff': { view: 'sub-staff' },
                    '/admin/network/pop-management': { view: 'pop-management' },
                    '/admin/resellers/accounts': { view: 'reseller-accounts' },
                    '/admin/reports/ipdr': { view: 'ipdr-reports' },
                    '/admin/reports/cash-handovers': { view: 'cash-handovers' },
                    '/admin/reports/usage': { view: 'usage-analytics' },
                    '/admin/operations/stock-inventory': { view: 'stock-inventory' },
                    '/admin/saas/tenants': { view: 'saas-tenants' }
                };
                return Object.prototype.hasOwnProperty.call(routes, path) ? cleanRoute(routes[path]) : null;
            }
            function readRoute() {
                const path = window.location.pathname.replace(/\/+$/, '') || '/admin';
                const pathRoute = routeFromPath(path);
                if (pathRoute && pathRoute.view === 'usage-analytics') {
                    const typeParam = new URLSearchParams(window.location.search).get('type');
                    return cleanRoute({ view: 'usage-analytics', type: typeParam === 'hotspot' ? 'hotspot' : 'pppoe' });
                }
                if (pathRoute) return pathRoute;
                if (path === '/admin' && window.location.hash === '#hotspot-webhook') return { view: 'page', page: 'general-settings' };
                if (/^\/admin(?:\/|$)/.test(path) && path !== '/admin') return { view: 'not-found', path };

                // Backward compatibility: older shared links with ?view=... resolve once,
                // then commitRoute replaces them with the canonical path-based URL.
                const params = new URLSearchParams(window.location.search);
                const view = params.get('view');
                if (!view) return { view: 'dashboard' };
                if (view === 'page') return cleanRoute({ view, page: params.get('page'), channel: params.get('channel') });
                if (view === 'customers') return cleanRoute({ view, filter: params.get('filter'), title: params.get('title') });
                if (view === 'payments') return cleanRoute({ view, filter: params.get('filter'), title: params.get('title') });
                if (view === 'hotspot') return cleanRoute({ view, section: params.get('section'), filter: params.get('filter'), title: params.get('title') });
                if (view === 'olt') return cleanRoute({ view, mode: params.get('mode') });
                return cleanRoute({ view });
            }
            function routeUrl(route) {
                const normalized = cleanRoute(route);
                if (normalized.view === 'not-found') return String(normalized.path || window.location.pathname);
                if (normalized.view === 'dashboard') return '/admin/dashboard';
                if (normalized.view === 'page') {
                    if (normalized.page === 'add-customer') return '/admin/customers/add';
                    if (normalized.page === 'general-settings') return '/admin/settings/brand-identity';
                    if (normalized.page === 'all-customer') return '/admin/customers/all';
                    if (normalized.page === 'payments') return '/admin/payments/' + (normalized.channel || 'all');
                }
                if (normalized.view === 'settings') {
                    const paths = {
                        brand: '/admin/settings/brand-identity',
                        billing: '/admin/settings/billing-expiry',
                        payments: '/admin/api-webhooks/payment-webhooks',
                        sms: '/admin/settings/sms-alerts',
                        'hotspot-portal': '/admin/settings/hotspot-portal',
                        webhooks: '/admin/api-webhooks/api-keys',
                        'webhook-logs': '/admin/api-webhooks/logs',
                        'automation-call': '/admin/settings/automation-call'
                    };
                    return paths[normalized.section] || paths.brand;
                }
                if (normalized.view === 'customers') {
                    const paths = {
                        all: 'all', online: 'online', offline: 'offline', active: 'active',
                        expire: 'expired', expire_today_yesterday: 'expiring-today-yesterday',
                        expire_7_days: 'expiring-next-7-days', new: 'new', due: 'due'
                    };
                    return '/admin/customers/' + (paths[normalized.filter] || 'all');
                }
                if (normalized.view === 'payments') {
                    if (normalized.serviceType === 'pppoe') return '/admin/payments/pppoe';
                    if (normalized.serviceType === 'hotspot') return '/admin/payments/hotspot';
                    return '/admin/payments/' + (normalized.filter || 'all');
                }
                if (normalized.view === 'hotspot') {
                    if (normalized.section === 'dashboard') return '/admin/hotspot/dashboard';
                    if (normalized.section === 'users') return '/admin/hotspot/users/' + (normalized.filter === 'active' ? 'active' : 'all');
                    if (normalized.section === 'profiles') return '/admin/hotspot/profiles';
                    if (normalized.section === 'server-profiles') return '/admin/hotspot/server-profiles';
                    if (normalized.section === 'voucher-generator') return '/admin/hotspot/vouchers/generate';
                    if (normalized.section === 'vouchers') return '/admin/hotspot/vouchers/' + (normalized.filter === 'cleanup' ? 'cleanup' : 'manage');
                    if (normalized.section === 'sales') return '/admin/hotspot/sales';
                }
                if (normalized.view === 'devices') return '/admin/network/mikrotik-devices';
                if (normalized.view === 'packages') return '/admin/packages';
                if (normalized.view === 'ip-pools') return '/admin/network/ip-pools';
                if (normalized.view === 'olt') {
                    if (normalized.mode === 'pon-ports') return '/admin/olt/pon-ports';
                    if (normalized.mode === 'onts') return '/admin/olt/onus';
                    if (normalized.mode === 'alarms') return '/admin/olt/alarms';
                    if (normalized.mode === 'topology') return '/admin/olt/topology';
                    return '/admin/olt/overview';
                }
                if (normalized.view === 'staff') return '/admin/staff';
                if (normalized.view === 'audit') return '/admin/audit-logs';
                if (normalized.view === 'maps') return '/admin/network/maps';
                if (normalized.view === 'connection-requests') return '/admin/connection-requests';
                if (normalized.view === 'package-change-requests') return '/admin/package-change-requests';
                if (normalized.view === 'mac-reset-requests') return '/admin/mac-reset-requests';
                if (normalized.view === 'support') return normalized.category === 'software' ? '/admin/support/software' : normalized.category === 'website' ? '/admin/support/website' : '/admin/support/tickets';
                if (normalized.view === 'hr') return normalized.section === 'departments' ? '/admin/hr/departments' : normalized.section === 'added' ? '/admin/hr/employees/added' : '/admin/hr/employees';
                if (normalized.view === 'network-diagram') return '/admin/network/diagram';
                if (normalized.view === 'sub-staff') return '/admin/resellers/sub-staff';
                if (normalized.view === 'pop-management') return '/admin/network/pop-management';
                if (normalized.view === 'reseller-accounts') return '/admin/resellers/accounts';
                if (normalized.view === 'account-dashboard') return '/admin/account/dashboard';
                if (normalized.view === 'account-manage') return '/admin/account/manage';
                if (normalized.view === 'vpn') return '/admin/vpn';
                if (normalized.view === 'vpn-port-forwarding') return '/admin/vpn/port-forwarding';
                if (normalized.view === 'ipdr-reports') return '/admin/reports/ipdr';
                if (normalized.view === 'cash-handovers') return '/admin/reports/cash-handovers';
                if (normalized.view === 'usage-analytics') return '/admin/reports/usage' + (normalized.type === 'hotspot' ? '?type=hotspot' : '');
                if (normalized.view === 'stock-inventory') return '/admin/operations/stock-inventory';
                if (normalized.view === 'saas-tenants') return '/admin/saas/tenants';
                if (normalized.view === 'module' && Object.prototype.hasOwnProperty.call(moduleTitles, normalized.module)) {
                    const modulePaths = {
                        'network-diagram': '/admin/network/diagram',
                        'vpn': '/admin/vpn',
                        'vpn-port-forwarding': '/admin/vpn/port-forwarding',
                        'account-dashboard': '/admin/account/dashboard',
                        'account-manage': '/admin/account/manage',
                        'hr-departments': '/admin/hr/departments',
                        'hr-employees': '/admin/hr/employees',
                        'hr-added-employees': '/admin/hr/employees/added',
                        'sub-staff': '/admin/resellers/sub-staff'
                    };
                    return modulePaths[normalized.module];
                }
                return '/admin/dashboard';
            }
            function commitRoute(route, replace) {
                const normalized = cleanRoute(route);
                const url = routeUrl(normalized);
                if (window.location.pathname + window.location.search !== url) {
                    const method = replace ? 'replaceState' : 'pushState';
                    window.history[method]({ fazAdminRoute: normalized }, '', url);
                } else if (replace) {
                    window.history.replaceState({ fazAdminRoute: normalized }, '', url);
                }
                state.current = normalized;
                return normalized;
            }
            function callIfAvailable(name, args) {
                const fn = window[name];
                if (typeof fn !== 'function') {
                    console.error('[Admin Routing] Required view handler is unavailable:', name);
                    return false;
                }
                return fn.apply(window, args || []);
            }
            function dispatchRoute(route) {
                const r = cleanRoute(route);
                switch (r.view) {
                    case 'not-found': return showAdminNotFound(r.path);
                    case 'dashboard':
                        return callIfAvailable('switchView', ['dashboard']);
                    case 'page':
                        if (r.page === 'add-customer') return callIfAvailable('showAddCustomerForm');
                        if (r.page === 'all-customer') return callIfAvailable('loadCustomerSection', ['all', 'all_customer']);
                        if (r.page === 'payments') return callIfAvailable('loadPaymentsSection', [r.channel || 'all', 'all_payments']);
                        return callIfAvailable('switchView', [r.page, r.channel || '']);
                    case 'customers':
                        return callIfAvailable('loadCustomerSection', [r.filter, r.title]);
                    case 'payments':
                        return callIfAvailable('loadPaymentsSection', [r.filter, r.title, r.serviceType || '']);
                    case 'hotspot':
                        if (r.section === 'dashboard') return callIfAvailable('loadHotspotDashboard');
                        if (r.section === 'users') return callIfAvailable('loadHotspotSection', [r.filter, r.title]);
                        if (r.section === 'add-user') return callIfAvailable('loadAddHotspotUserView');
                        if (r.section === 'profiles') return callIfAvailable('loadHotspotProfiles', ['hotspot_profile']);
                        if (r.section === 'server-profiles') return callIfAvailable('loadHotspotServerProfiles');
                        if (r.section === 'voucher-generator') return callIfAvailable('loadVoucherGeneratorSection');
                        if (r.section === 'vouchers') return callIfAvailable('loadHotspotVoucherRecords', [r.filter, r.filter === 'cleanup' ? 'Expired & Cleanup' : 'Vouchers & Cleanup']);
                        if (r.section === 'sales') return callIfAvailable('loadHotspotVoucherSales');
                        break;
                    case 'devices': return callIfAvailable('loadDevices');
                    case 'packages': return callIfAvailable('loadPlanPackages');
                    case 'ip-pools': return callIfAvailable('loadIpPools');
                    case 'olt': return callIfAvailable('loadOltManagement', [r.mode]);
                    case 'staff': return callIfAvailable('loadStaffManagement', ['all']);
                    case 'sub-staff': return callIfAvailable('loadStaffManagement', ['sub-staff']);
                    case 'pop-management': return callIfAvailable('loadPopManagement');
                    case 'reseller-accounts': return callIfAvailable('loadResellerAccess');
                    case 'account-dashboard': return callIfAvailable('loadAccountDashboard');
                    case 'account-manage': return callIfAvailable('loadStaffManagement', ['account-manage']);
                    case 'vpn': return callIfAvailable('loadVpnModule');
                    case 'vpn-port-forwarding': return callIfAvailable('loadPortForwarding');
                    case 'audit': return callIfAvailable('loadAuditLogs');
                    case 'live-logs':
                        if (!isSuperAdmin(document.body?.dataset?.userRole)) {
                            console.warn('[Admin Routing] Live Server Console requires SuperAdmin access.');
                            return showAdminNotFound('/admin/live-logs');
                        }
                        if(window.FazAdminReturn)window.FazAdminReturn.saveCurrent();
                        window.location.href='/admin/live-logs';
                        return true;
                    case 'maps': return callIfAvailable('loadGoogleMapTracking');
                    case 'support': return callIfAvailable('loadSupportTickets', [r.category || 'all']);
                    case 'package-change-requests': return callIfAvailable('loadPackageChangeRequests');
                    case 'mac-reset-requests': return callIfAvailable('loadMacResetRequests');
                    case 'connection-requests': return callIfAvailable('loadConnectionRequests');
                    case 'hr': return callIfAvailable('loadHRModule', [r.section]);
                    case 'network-diagram': return callIfAvailable('loadNetworkDiagram');
                    case 'ipdr-reports': return callIfAvailable('loadIpdrReportsModule');
                    case 'cash-handovers': return callIfAvailable('loadCashHandoverModule');
                    case 'usage-analytics': return callIfAvailable('loadUsageAnalyticsModule', [r.type || 'pppoe']);
                    case 'stock-inventory': return callIfAvailable('loadStockInventoryModule');
                    case 'saas-tenants': return callIfAvailable('loadSaasTenantsModule');
                    case 'settings':
                        if (typeof window.switchView !== 'function' || typeof window.showGeneralSettingsSection !== 'function') return false;
                        window.switchView('general-settings');
                        if (!window.showGeneralSettingsSection(r.section)) return false;
                        if (typeof window.syncGeneralSettingsSidebar === 'function') window.syncGeneralSettingsSidebar(r.section);
                        return true;
                    case 'module': return showAdminModulePlaceholder(r.module);
                }
                return false;
            }
            function showAdminNotFound(path) {
                const dynamic = document.getElementById('dynamicPageContent');
                if (!dynamic) {
                    console.error('[Admin Routing] Cannot render not-found view: #dynamicPageContent is missing.');
                    return false;
                }
                document.querySelectorAll('.admin-view').forEach(view => { view.style.display = 'none'; view.hidden = true; });
                dynamic.style.display = 'block';
                dynamic.hidden = false;
                dynamic.innerHTML = '<section class="p-3"><div class="card border-0 shadow-sm"><div class="card-body p-4"><div class="text-danger fw-bold mb-2">404 · Admin page not found</div><p class="text-muted mb-3">No admin view is registered for <code>' + escapeHtml(String(path || window.location.pathname)) + '</code>.</p><a class="btn btn-outline-success" href="/admin/dashboard">Return to Dashboard</a></div></div></section>';
                if (typeof setPageTitleSafe === 'function') setPageTitleSafe('Admin page not found');
                return true;
            }

            function showAdminModulePlaceholder(moduleKey) {
                const title = moduleTitles[moduleKey];
                const dynamic = document.getElementById('dynamicPageContent');
                if (!title || !dynamic) return false;
                if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
                if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
                let root = document.getElementById('fazDynamicModuleRoot');
                if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
                document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
                root.style.display = 'block';
                if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
                if (typeof setPageTitleSafe === 'function') setPageTitleSafe(title);
                root.innerHTML = `
                    <section class="p-2 p-md-3">
                        <div class="card border-0 shadow-sm rounded-4 overflow-hidden">
                            <div class="card-body p-3 p-md-5">
                                <div class="d-flex flex-wrap align-items-center gap-3 mb-3">
                                    <div class="rounded-4 d-flex align-items-center justify-content-center flex-shrink-0" style="width:52px;height:52px;background:#ecfdf5;color:#065f46;font-size:24px"><i class="bi bi-cone-striped"></i></div>
                                    <div><div class="small text-success fw-bold text-uppercase">${(document.body.dataset.voucherBrand || 'FAZ NETWORK')} · Admin Module</div><h3 class="h5 fw-bold mb-0">${escapeHtml(title)}</h3></div>
                                </div>
                                <div class="alert alert-info d-flex align-items-start gap-2 mb-3" role="status">
                                    <i class="bi bi-info-circle-fill mt-1"></i>
                                    <div><strong>এই মডিউলটি এখনো কার্যকরভাবে তৈরি হয়নি।</strong><div class="small mt-1">URL ও navigation প্রস্তুত করা হয়েছে, কিন্তু data/API ও save/edit functionality যুক্ত না হওয়া পর্যন্ত এখানে কোনো তথ্য পরিবর্তন হবে না।</div></div>
                                </div>
                                <p class="text-muted mb-4">মোবাইল ও ডেস্কটপ—দুই স্ক্রিনেই ব্যবহারযোগ্য করে পরবর্তী ধাপে এই মডিউলটি বাস্তব কার্যকারিতাসহ তৈরি করা হবে।</p>
                                <a href="/admin/dashboard" class="btn btn-success"><i class="bi bi-grid me-2"></i>ড্যাশবোর্ডে ফিরুন</a>
                            </div>
                        </div>
                    </section>`;
                return true;
            }

            function restoreRoute(route, replace) {
                const normalized = commitRoute(route, Boolean(replace));
                if (normalized.view !== 'dashboard') {
                    const dashEl = document.getElementById('view-main-dashboard');
                    if (dashEl) {
                        dashEl.classList.add('hidden');
                        dashEl.style.display = 'none';
                    }
                } else {
                    document.documentElement.classList.remove('admin-route-initial');
                }
                state.restoring = true;
                try {
                    const result = dispatchRoute(normalized);
                    if (result && typeof result.catch === 'function') {
                        result.catch(error => console.error('[Admin Routing] View restore failed:', error));
                    }
                    return result;
                } catch (error) {
                    console.error('[Admin Routing] View restore failed:', error);
                    return false;
                } finally {
                    state.restoring = false;
                    document.documentElement.classList.remove('admin-route-initial', 'admin-route-restoring');
                    if (typeof restoreActiveSidebarMenu === 'function') restoreActiveSidebarMenu();
                }
            }
            function routeForCall(name, args) {
                switch (name) {
                    case 'switchView': {
                        const page = String(args[0] || 'dashboard');
                        if (page === 'dashboard') return { view: 'dashboard' };
                        if (page === 'add-customer') return { view: 'page', page: 'add-customer' };
                        if (page === 'all-customer') return { view: 'customers', filter: 'all', title: 'all_customer' };
                        if (page === 'payments') return { view: 'payments', filter: args[1] || 'all', title: paymentTitleByFilter[args[1] || 'all'] || 'all_payments' };
                        if (page === 'general-settings') return { view: 'settings', section: 'brand' };
                        return null;
                    }
                    case 'showAddCustomerForm': return { view: 'page', page: 'add-customer' };
                    case 'loadCustomerSection': {
                        const filter = has(allowed.customerFilters, args[0]) ? args[0] : 'all';
                        return { view: 'customers', filter, title: has(allowed.customerTitles, args[1]) ? args[1] : customerTitleByFilter[filter] };
                    }
                    case 'loadPaymentsSection': {
                        const filter = has(allowed.paymentFilters, args[0]) ? args[0] : 'all';
                        const serviceType = has(allowed.paymentServiceTypes, args[2]) ? args[2] : '';
                        const title = has(allowed.paymentTitles, args[1]) ? args[1] : paymentTitleByFilter[filter];
                        return { view: 'payments', filter, title, serviceType };
                    }
                    case 'loadHotspotDashboard': return { view: 'hotspot', section: 'dashboard' };
                    case 'loadHotspotSection': {
                        const filter = has(allowed.hotspotFilters, args[0]) ? args[0] : 'all';
                        return { view: 'hotspot', section: 'users', filter, title: has(allowed.hotspotTitles, args[1]) ? args[1] : (filter === 'active' ? 'active_user' : filter === 'offline' ? 'offline_user' : 'all_user') };
                    }
                    case 'loadAddHotspotUserView': return { view: 'hotspot', section: 'add-user' };
                    case 'loadHotspotProfiles': return { view: 'hotspot', section: 'profiles' };
                    case 'loadHotspotServerProfiles': return { view: 'hotspot', section: 'server-profiles' };
                    case 'loadVoucherGeneratorSection': return { view: 'hotspot', section: 'voucher-generator' };
                    case 'loadHotspotVoucherRecords': {
                        const filter = has(allowed.voucherFilters, args[0]) ? args[0] : 'all';
                        return { view: 'hotspot', section: 'vouchers', filter };
                    }
                    case 'loadHotspotVoucherSales': return { view: 'hotspot', section: 'sales' };
                    case 'loadDevices': return { view: 'devices' };
                    case 'loadPlanPackages': return { view: 'packages' };
                    case 'loadIpPools': return { view: 'ip-pools' };
                    case 'loadOltManagement': return { view: 'olt', mode: args[0] || 'overview' };
                    case 'loadStaffManagement': return { view: String(args[0] || 'all') === 'sub-staff' ? 'sub-staff' : String(args[0] || 'all') === 'account-manage' ? 'account-manage' : 'staff' };
                    case 'loadAuditLogs': return { view: 'audit' };
                    case 'loadGoogleMapTracking': return { view: 'maps' };
                    case 'loadSupportTickets': return { view: 'support', category: ['all','general','software','website','customer'].includes(String(args[0] || 'all')) ? String(args[0] || 'all') : 'all' };
                    case 'loadHRModule': return { view: 'hr', section: ['departments','employees','added'].includes(String(args[0] || 'employees')) ? String(args[0] || 'employees') : 'employees' };
                    case 'loadNetworkDiagram': return { view: 'network-diagram' };
                    case 'loadAccountDashboard': return { view: 'account-dashboard' };
                    case 'loadUsageAnalyticsModule': return { view: 'usage-analytics', type: args[0] === 'hotspot' ? 'hotspot' : 'pppoe' };
                    case 'loadVpnModule': return { view: 'vpn' };
                    case 'loadPortForwarding': return { view: 'vpn-port-forwarding' };
                    default: return null;
                }
            }
            function closeDrawerAfterNavigation() {
                if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') {
                    window.closeSidebarMobile();
                }
            }
            function wrapNavigation(name) {
                const original = window[name];
                if (typeof original !== 'function' || original.__fazRouteWrapped) return;
                const wrapped = function() {
                    const args = Array.prototype.slice.call(arguments);
                    const isTopLevel = state.depth === 0;
                    const route = routeForCall(name, args);
                    if (isTopLevel && route && !state.restoring) commitRoute(route, false);
                    state.depth++;
                    let result;
                    try {
                        result = original.apply(this, args);
                    } catch (error) {
                        state.depth--;
                        throw error;
                    }
                    state.depth--;
                    if (isTopLevel && !state.restoring) closeDrawerAfterNavigation();
                    return result;
                };
                wrapped.__fazRouteWrapped = true;
                window[name] = wrapped;
            }
            [
                'switchView', 'showAddCustomerForm', 'loadCustomerSection', 'loadPaymentsSection',
                'loadHotspotDashboard', 'loadHotspotSection', 'loadAddHotspotUserView',
                'loadHotspotProfiles', 'loadHotspotServerProfiles', 'loadVoucherGeneratorSection', 'loadHotspotVoucherRecords',
                'loadHotspotVoucherSales', 'loadDevices', 'loadPlanPackages', 'loadIpPools',
                'loadOltManagement', 'loadStaffManagement', 'loadAuditLogs',
            ].forEach(wrapNavigation);

            window.__fazRestoreAdminRoute = function() {
                restoreRoute(readRoute(), true);
            };
            window.addEventListener('popstate', function() {
                restoreRoute(readRoute(), true);
                closeDrawerAfterNavigation();
            });
        })();

        function initializeAdminRuntime() {
            try { initializeCustomerDateFormatGuard(); }
            catch (error) { console.error('[Customer Date Format] guard initialization failed:', error); }
            try {
                const dashboardInterface = document.getElementById('dashboardInterface');
                if (dashboardInterface && !dashboardInterface.dataset.runtimeBound) {
                    dashboardInterface.dataset.runtimeBound = '1';
                    dashboardInterface.addEventListener('change', function() {
                        try {
                            if (trafficChart) {
                                trafficChart.data.labels = [];
                                trafficChart.data.datasets.forEach(d => d.data = []);
                                trafficChart.update('none');
                            }
                            void safeAdminBootStep('traffic refresh', () => pollTraffic());
                        } catch (error) {
                            console.error('[Admin Boot] traffic change handler failed:', error);
                        }
                    });
                }
            } catch (error) {
                console.error('[Admin Boot] event binding failed:', error);
            }

            // Restore the URL-selected view on first load; dashboard is only the default.
            // The selected loader owns its existing data fetches and polling behavior.
            try { void safeAdminBootStep('restore URL-selected view', () => window.__fazRestoreAdminRoute ? window.__fazRestoreAdminRoute() : switchView('dashboard')); }
            catch (error) { console.error('[Admin Boot] switch dashboard failed:', error); }

            try {
                startNocPolling();
                if (metricsTimer) clearInterval(metricsTimer);
                metricsTimer = setInterval(() => {
                    if (document.hidden) return;
                    if (metricsPollInFlight) return;
                    metricsPollInFlight = true;
                    (async () => {
                        try {
                            if (document.getElementById('view-main-dashboard')?.style.display !== 'none') {
                                // refreshDashboard also updates router metrics; call it once per cycle.
                                await safeAdminBootStep('dashboard refresh', () => refreshDashboard());
                            }
                            if (currentHotspotMode === 'dashboard' && document.getElementById('hotspotDashboardSessions')) {
                                await safeAdminBootStep('hotspot metrics', () => refreshHotspotDashboardMetrics());
                            }
                            if (currentPaymentTitleKey && document.getElementById('view-payment-ledger')) {
                                await safeAdminBootStep('payment refresh', () => fetchPaymentsSection());
                            }
                        } catch (error) {
                            console.error('[Admin Poll] metrics cycle failed:', error);
                        } finally {
                            metricsPollInFlight = false;
                        }
                    })();
                }, 30000);
            } catch (error) {
                console.error('[Admin Boot] metrics timer failed:', error);
            }
        }

        function safeInitializeAdminRuntime() {
            try {
                initializeAdminRuntime();
            } catch (error) {
                console.error('[Admin Init Guard] Admin runtime initialization failed:', error);
            }
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', safeInitializeAdminRuntime, { once: true });
        } else {
            safeInitializeAdminRuntime();
        }

/* Router onboarding block: originally after its modal markup, so defer until DOM ready. */
document.addEventListener('DOMContentLoaded', function () {
(function(){
      const form=document.getElementById('mikrotikAddRouterForm');
      if(!form || form.dataset.initialized==='1') return;
      form.dataset.initialized='1';
      const $=id=>document.getElementById(id);
      const modalElement=$('mikrotikAddRouterModal');
      let modalOpener=null;
      modalElement?.addEventListener('show.bs.modal',()=>{
        modalOpener=document.activeElement;
      });
      modalElement?.addEventListener('hide.bs.modal',()=>{
        if(modalElement.contains(document.activeElement)) document.activeElement.blur();
      });
      let testedFingerprint='',testedVerificationToken='',routerDirtyApi=null;
      const fields=['routerDeviceName','routerDeviceHost','routerDevicePort','routerDeviceUsername','routerDevicePassword','routerDeviceTimeout'];
      function fingerprint(){return fields.map(id=>$(id).type==='checkbox'?String($(id).checked):String($(id).value||'')).join('|');}
      function isTestVerified(){return Boolean(testedFingerprint&&testedFingerprint===fingerprint()&&testedVerificationToken);}
      function invalidateTest(){testedFingerprint='';testedVerificationToken='';$('routerDeviceSaveBtn').disabled=true;$('routerDeviceTestDetails').classList.add('d-none');if(routerDirtyApi)routerDirtyApi.check();}
      function result(message,kind,icon){const el=$('routerDeviceTestResult');el.className='alert alert-'+kind+' mb-0 py-2';el.textContent='';const i=document.createElement('i');i.className='bi '+icon+' me-1';el.appendChild(i);el.appendChild(document.createTextNode(message));}
      fields.forEach(id=>$(id).addEventListener('input',invalidateTest));
      $('routerDeviceTogglePassword').addEventListener('click',()=>{const p=$('routerDevicePassword'),show=p.type==='password';p.type=show?'text':'password';$('routerDeviceTogglePassword').innerHTML='<i class="bi '+(show?'bi-eye-slash':'bi-eye')+'"></i>';$('routerDeviceTogglePassword').setAttribute('aria-label',show?'Hide password':'Show password');});
      function validHost(value){const h=String(value||'').trim();if(!h||/[\s/@?#]/.test(h)||h.includes('://'))return false;const ipv4=/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h);if(ipv4)return h.split('.').every(x=>Number(x)<=255);return /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/.test(h);}
      function payload(){return {router_name:$('routerDeviceName').value.trim(),host:$('routerDeviceHost').value.trim(),api_port:Number($('routerDevicePort').value),username:$('routerDeviceUsername').value.trim(),password:$('routerDevicePassword').value,timeout:Math.min(Number($('routerDeviceTimeout').value)||30000,30000)};}
      $('routerDeviceTestBtn').addEventListener('click',async()=>{
        invalidateTest();
        const data=payload();
        if(!data.router_name||!validHost(data.host)||!data.username||!data.password){result('Enter a router name, valid IPv4/hostname, username and password.','warning','bi-exclamation-triangle');return;}
        if(!Number.isInteger(data.api_port)||data.api_port<1||data.api_port>65535){result('API port must be between 1 and 65535.','warning','bi-exclamation-triangle');return;}
        const button=$('routerDeviceTestBtn');
        const run=async()=>{
          result('Connecting to RouterOS and reading identity/resources…','info','bi-arrow-repeat');
          const requestController=new AbortController();
          const requestTimeout=setTimeout(()=>requestController.abort(),120000);
          try{
            const response=await fetch('/api/mikrotik/test-connection',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',cache:'no-store',signal:requestController.signal,body:JSON.stringify(data)});
            const body=await response.json().catch(()=>({message:'Invalid server response'}));
            if(!response.ok||!body.success){const message=body.message||'Connection failed.';result(((body.status==='unreachable'||body.code==='CONNECTION_REFUSED'||body.errorCode==='PORT_UNREACHABLE'||body.errorCode==='TIMEOUT')?'Router unreachable: ':(body.status==='auth_failed'||body.code==='AUTH_FAILED'||body.errorCode==='INVALID_CREDENTIALS')?'Invalid credentials: ':'')+message,body.status==='auth_failed'?'danger':'warning',body.status==='auth_failed'?'bi-shield-x':'bi-exclamation-triangle');return;}
            if(!body.verification_token){result('Connection succeeded but the save verification token was missing. Test again.','danger','bi-x-circle');return;}
            testedFingerprint=fingerprint();
            testedVerificationToken=body.verification_token;
            $('routerDeviceLatency').textContent=body.latency_ms+' ms';
            $('routerDeviceBoard').textContent=body.board_model||'Unknown';
            $('routerDeviceVersion').textContent=body.ros_version||'Unknown';
            $('routerDeviceCpu').textContent=body.cpu_load===null?'N/A':body.cpu_load+'%';
            $('routerDeviceArchitecture').textContent=body.architecture||'Unknown';
            $('routerDeviceUptime').textContent=body.uptime||'Unknown';
            $('routerDeviceTestDetails').classList.remove('d-none');
            $('routerDeviceSaveBtn').disabled=false;
            if(routerDirtyApi)routerDirtyApi.check();
            result('Connected to '+(body.identity||'MikroTik')+' successfully. Save is enabled.','success','bi-check-circle-fill');
          }catch(error){
            result(error.name==='AbortError'?'Connection test timed out. Please retry.':(error.message||'Could not reach the server.'),'danger','bi-x-circle');
          }finally{
            clearTimeout(requestTimeout);
          }
        };
        if(window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(button,run,{busyLabel:'Testing…'});
        else await run();
      });
      const saveRouterDevice=async()=>{
        if(!isTestVerified()){invalidateTest();const msg='Test the current settings successfully before saving.';result(msg,'warning','bi-exclamation-triangle');throw new Error(msg);}
        const routerId=String(form.dataset.routerId||'').trim();
        const editing=Boolean(routerId);
        const url=editing?'/api/mikrotik/devices/'+encodeURIComponent(routerId):'/api/mikrotik/add-device';
        const response=await fetch(url,{method:editing?'PUT':'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',cache:'no-store',body:JSON.stringify({...payload(),verification_token:testedVerificationToken})});
        const body=await response.json().catch(()=>({message:'Invalid server response'}));
        if(!response.ok||!body.success)throw new Error(body.message||'Router could not be saved.');
        const savedRouterId=String(body.router?.id||routerId||'');
        if(savedRouterId){
          const remoteResponse=await fetch('/api/mikrotik/devices/'+encodeURIComponent(savedRouterId)+'/remote-access-settings',{method:'PUT',headers:{'Content-Type':'application/json'},credentials:'same-origin',cache:'no-store',body:JSON.stringify({public_access_host:$('routerPublicAccessHost')?.value.trim()||'',temp_forward_port_range:$('routerTempForwardRange')?.value.trim()||''})});
          const remoteBody=await remoteResponse.json().catch(()=>({message:'Invalid server response'}));
          if(!remoteResponse.ok||!remoteBody.success)throw new Error(remoteBody.message||'Router saved, but public access settings could not be saved.');
        }
        result(editing?'Router updated successfully. Its current Active / Inactive state was preserved.':'Router saved successfully as Inactive. The live gateway was not changed.','success','bi-check-circle-fill');
        const modal=bootstrap.Modal.getInstance($('mikrotikAddRouterModal'));
        if(modal)modal.hide();
        form.reset();
        delete form.dataset.routerId;
        invalidateTest();
        if(typeof window.loadDevices==='function')await window.loadDevices();
        else window.location.reload();
      };
      if(window.FazDirtySave&&window.FazDirtySave.attach&&$('routerDeviceSaveBtn')){
        routerDirtyApi=window.FazDirtySave.attach({
          container:form,
          button:$('routerDeviceSaveBtn'),
          mode:'create',
          createLabel:'<i class="bi bi-check2-circle me-1"></i>Save Router',
          isDisabled:()=>!isTestVerified(),
          onSave:async()=>{
            try{await saveRouterDevice();}
            catch(error){result(error.message||'Router could not be saved.','danger','bi-x-circle');throw error;}
          }
        });
      }else{
        form.addEventListener('submit',async event=>{
          event.preventDefault();
          const button=$('routerDeviceSaveBtn');
          button.disabled=true;
          button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
          let savedOk=false;
          try{
            await saveRouterDevice();
            savedOk=true;
          }catch(error){
            result(error.message||'Router could not be saved.','danger','bi-x-circle');
          }finally{
            button.innerHTML='<i class="bi bi-check2-circle me-1"></i>Save Router';
            button.disabled=savedOk||!isTestVerified();
          }
        });
      }
      $('mikrotikAddRouterModal').addEventListener('hidden.bs.modal',()=>{
        if(modalOpener?.isConnected) modalOpener.focus({preventScroll:true});
        modalOpener=null;
        form.reset();
        delete form.dataset.routerId;
        const title=$('mikrotikAddRouterTitle');
        if(title)title.textContent='Add MikroTik Router';
        $('routerDevicePassword').required=true;
        $('routerDevicePassword').placeholder='RouterOS API password';
        if(routerDirtyApi)routerDirtyApi.setMode('create','<i class="bi bi-check2-circle me-1"></i>Save Router');
        invalidateTest();
        result('Enter the connection details, then test the connection before saving.','secondary','bi-info-circle');
      });
    })();
});

/* FAZ theme toggle (P0-2) */
(function () {
  function syncIcon() {
    var btn = document.getElementById('fazThemeToggle');
    if (!btn) return;
    var dark = document.documentElement.dataset.theme === 'dark';
    btn.innerHTML = '<i class="bi ' + (dark ? 'bi-sun' : 'bi-moon-stars') + '" aria-hidden="true"></i>';
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
  }
  document.addEventListener('DOMContentLoaded', function () {
    syncIcon();
    var btn = document.getElementById('fazThemeToggle');
    if (!btn || btn.dataset.fazBound === '1') return;
    btn.dataset.fazBound = '1';
    btn.addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      document.documentElement.setAttribute('data-bs-theme', next);
      try { localStorage.setItem('faz-theme', next); } catch (e) {}
      syncIcon();
    });
  });
})();
// Static IP: Pin All Active + individual pin
window.setStaticIp=async function(id,ip,kick){var r=await fetch('/api/customers/'+id+'/static-ip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ip:ip,kick:!!kick})});var d=await r.json().catch(function(){return {};});if(!r.ok||d.success===false)throw new Error(d.message||'Failed');return d;};

// Global Save feedback for all Save/Update/Submit buttons

// Collapse blank gap above customer toolbar
(function(){var st=document.createElement('style');st.textContent='.customer-toolbar{margin-top:0!important;padding-top:0!important}.customer-toolbar-actions{margin-top:0!important}';document.head.appendChild(st);})();

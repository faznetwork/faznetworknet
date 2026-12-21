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

        function customer360ProfileUrl(customerId, username) {
            const id = typeof customerId === 'string' ? customerId.trim()
                : Number.isSafeInteger(customerId) ? String(customerId) : '';
            if (/^[1-9][0-9]*$/.test(id)) return '/admin/customers/' + encodeURIComponent(id);
            const name = typeof username === 'string' || Number.isSafeInteger(username) ? String(username).trim() : '';
            return name ? '/admin/customers/' + encodeURIComponent(name) + '?by=username' : '';
        }

        window.navigateToCustomerProfile = function(customerId, username){
            const target = customer360ProfileUrl(customerId, username);
            if (!target || window.location.pathname + window.location.search === target) return;
            purgeStuckBackdrops();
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

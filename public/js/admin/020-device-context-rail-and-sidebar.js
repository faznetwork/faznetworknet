        const DEVICE_CONTEXT_GROUPS = {
            olt: {
                eyebrow: 'Device List',
                title: 'OLT Management',
                sidebarHref: '/admin/olt/dashboard',
                items: [
                    { href: '/admin/olt/dashboard', icon: 'bi-grid-1x2', key: 'olt_dashboard', label: 'OLT Dashboard' },
                    { href: '/admin/olt/pon-ports', icon: 'bi-diagram-2', key: 'olt_pon_ports', label: 'PON Ports' },
                    { href: '/admin/olt/onus', icon: 'bi-hdd-stack', key: 'olt_onu_list', label: 'ONU / ONT List' },
                    { href: '/admin/olt/alarms', icon: 'bi-bell', key: 'olt_alarms_logs', label: 'Alarms & Logs' },
                    { href: '/admin/olt/topology', icon: 'bi-bezier2', key: 'fiber_topology', label: 'Fiber Topology' }
                ]
            },
            mikrotik: {
                eyebrow: 'Device List',
                title: 'MikroTik & Network',
                sidebarHref: '/admin/network/mikrotik-devices',
                items: [
                    { href: '/admin/network/mikrotik-devices', icon: 'bi-router', key: 'mikrotik_routers', label: 'MikroTik Routers' },
                    { href: '/admin/network/servers', icon: 'bi-hdd-rack', key: 'network_servers', label: 'PPPoE & Hotspot Servers' },
                    { href: '/admin/network/vlans-bridges', icon: 'bi-diagram-2', key: 'network_vlans_bridges', label: 'VLANs & Bridges' },
                    { href: '/admin/network/firewall', icon: 'bi-shield-lock', key: 'network_firewall', label: 'Firewall & Mangle' },
                    { href: '/admin/packages', icon: 'bi-box-seam', key: 'plan_packages', label: 'Plan & Packages' },
                    { href: '/admin/network/ip-pools', icon: 'bi-diagram-3', key: 'ip_pools', label: 'IP Pools' },
                    { href: '/admin/network/diagram', icon: 'bi-share', key: 'network_diagram', label: 'Network Diagram' },
                    { href: '/admin/network/zones-areas', icon: 'bi-map', key: 'zones_areas', label: 'Zones & Areas' }
                ]
            }
        };
        function resolveDeviceContextGroup(path) {
            const p = String(path || '/').replace(/\/$/, '') || '/';
            if (p === '/admin/devices/olts' || p.startsWith('/admin/olt/') || p === '/admin/olt' || p.startsWith('/admin/network/olt')) {
                return { groupKey: 'olt', group: DEVICE_CONTEXT_GROUPS.olt, activeHref: (p === '/admin/olt/overview' || p === '/admin/network/olt') ? '/admin/devices/olts' : (p === '/admin/network/olt/onts' ? '/admin/olt/onus' : (p === '/admin/network/olt/topology' ? '/admin/olt/topology' : p)) };
            }
            const mkMatch = DEVICE_CONTEXT_GROUPS.mikrotik.items.find(it => it.href === p);
            if (mkMatch) {
                return { groupKey: 'mikrotik', group: DEVICE_CONTEXT_GROUPS.mikrotik, activeHref: mkMatch.href };
            }
            return null;
        }
        function syncDeviceContextRail(currentPath) {
            const rail = document.getElementById('deviceContextRightRail');
            if (!rail) return;
            const resolved = resolveDeviceContextGroup(currentPath);
            if (!resolved) {
                rail.classList.add('d-none');
                rail.innerHTML = '';
                delete rail.dataset.groupKey;
                return;
            }
            const { groupKey, group, activeHref } = resolved;
            const tFn = typeof window.mt === 'function' ? window.mt : ((_k, fb) => fb);
            if (rail.dataset.groupKey !== groupKey || !rail.querySelector('.device-context-rail-list')) {
                rail.dataset.groupKey = groupKey;
                rail.innerHTML =
                    '<div class="device-context-rail-header">' +
                        '<div class="device-context-rail-eyebrow">' + escapeHtml(group.eyebrow) + '</div>' +
                        '<div class="device-context-rail-title">' + escapeHtml(group.title) + '</div>' +
                    '</div>' +
                    '<ul class="device-context-rail-list" role="navigation" aria-label="' + escapeHtml(group.title) + '">' +
                        group.items.map(it => {
                            const label = tFn(it.key, it.label);
                            return '<li><a href="' + escapeHtml(it.href) + '" class="device-context-rail-link" data-rail-href="' + escapeHtml(it.href) + '"><i class="bi ' + escapeHtml(it.icon) + '" aria-hidden="true"></i><span data-key="' + escapeHtml(it.key) + '">' + escapeHtml(label) + '</span></a></li>';
                        }).join('') +
                    '</ul>';
            }
            rail.querySelectorAll('.device-context-rail-link').forEach(link => {
                const isMatch = link.getAttribute('data-rail-href') === activeHref;
                link.classList.toggle('active', isMatch);
                if (isMatch) link.setAttribute('aria-current', 'page');
                else link.removeAttribute('aria-current');
            });
            if (!rail.dataset.boundClick) {
                rail.dataset.boundClick = '1';
                rail.addEventListener('click', function(event) {
                    const link = event.target.closest('a.device-context-rail-link[href]');
                    if (!link) return;
                    const href = link.getAttribute('href');
                    if (!href || !href.startsWith('/admin')) return;
                    event.preventDefault();
                    if (window.location.pathname.replace(/\/$/, '') !== href.replace(/\/$/, '')) {
                        window.history.pushState({}, '', href);
                    }
                    if (typeof window.__fazRestoreAdminRoute === 'function') {
                        window.__fazRestoreAdminRoute();
                    } else {
                        window.location.href = href;
                    }
                });
            }
            rail.classList.remove('d-none');
        }
        function restoreActiveSidebarMenu(){
            const currentPath=window.location.pathname.replace(/\/$/,'')||'/';
            const deviceCtx=resolveDeviceContextGroup(currentPath);
            const sidebarTargetPath=deviceCtx?deviceCtx.group.sidebarHref:currentPath;
            const links=Array.from(document.querySelectorAll('#sidebar a[href]'));
            links.forEach(link=>{link.classList.remove('active');link.removeAttribute('aria-current');});
            const matches=links.filter(link=>{try{const url=new URL(link.getAttribute('href'),window.location.origin);return url.origin===window.location.origin&&url.pathname.replace(/\/$/,'')===sidebarTargetPath&&!/^javascript:/i.test(link.getAttribute('href')||'');}catch(_){return false;}});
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
            syncDeviceContextRail(currentPath);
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
            'network-incidents': 'Network Incidents',
            'package-change-requests': 'Package Change Requests',
            'mac-reset-requests': 'MAC Reset Requests',
            'pop-management': 'POP Management',
            'zones-areas': 'Zones & Areas',
        };


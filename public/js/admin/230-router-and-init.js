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
                oltModes: ['dashboard', 'pon-ports', 'onts', 'alarms', 'topology']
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
                if (route.view === 'olt-devices') return { view: 'olt-devices' };
                if (route.view === 'olt') return { view: 'olt', mode: has(allowed.oltModes, route.mode) ? route.mode : 'dashboard' };
                if (route.view === 'network-incidents') return { view: 'network-incidents' };
                if (route.view === 'support') {
                    const category = ['all','software','website'].includes(String(route.category || 'all')) ? String(route.category || 'all') : 'all';
                    return { view: 'support', category };
                }
                if (route.view === 'hr') {
                    const section = ['departments','employees','added'].includes(String(route.section || 'employees')) ? String(route.section || 'employees') : 'employees';
                    return { view: 'hr', section };
                }
                if (route.view === 'network-diagram') return { view: 'network-diagram' };
                if (route.view === 'network-servers') return { view: route.view, routerId: route.routerId ?? null };
                if (route.view === 'network-vlans-bridges') return { view: route.view, routerId: route.routerId ?? null };
                if (route.view === 'network-firewall') return { view: route.view, routerId: route.routerId ?? null };
                if (route.view === 'live-logs') {
                    return isSuperAdminRole(document.body.dataset.userRole)
                        ? { view: 'live-logs' }
                        : { view: 'not-found', path: window.location.pathname };
                }
                if (route.view === 'sub-staff') return { view: 'sub-staff' };
                if (route.view === 'pop-management') return { view: 'pop-management' };
                if (route.view === 'zones-areas') return { view: 'zones-areas' };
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
                    '/admin/payments': { view: 'payments', filter: 'all', title: 'all_payments' },
                    '/admin/payments/all': { view: 'payments', filter: 'all', title: 'all_payments' },
                    '/admin/payments/pppoe': { view: 'payments', filter: 'all', title: 'PPPoE Payments', serviceType: 'pppoe' },
                    '/admin/payments/hotspot': { view: 'payments', filter: 'all', title: 'Hotspot Payments', serviceType: 'hotspot' },
                    '/admin/payments/bkash': { view: 'payments', filter: 'bkash', title: 'bkash_payments' },
                    '/admin/payments/nagad': { view: 'payments', filter: 'nagad', title: 'nagad_payments' },
                    '/admin/payments/rocket': { view: 'payments', filter: 'rocket', title: 'rocket_payments' },
                    '/admin/hotspot': { view: 'hotspot', section: 'dashboard' },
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
                    '/admin/network/servers': { view: 'network-servers' },
                    '/admin/network/vlans-bridges': { view: 'network-vlans-bridges' },
                    '/admin/network/firewall': { view: 'network-firewall' },
                    '/admin/packages': { view: 'packages' },
                    '/admin/network/ip-pools': { view: 'ip-pools' },
                    '/admin/devices/olts': { view: 'olt-devices' },
                    '/admin/olt': { view: 'olt', mode: 'dashboard' },
                    '/admin/olt/dashboard': { view: 'olt', mode: 'dashboard' },
                    '/admin/olt/overview': { view: 'olt', mode: 'dashboard' },
                    '/admin/olt/pon-ports': { view: 'olt', mode: 'pon-ports' },
                    '/admin/olt/onus': { view: 'olt', mode: 'onts' },
                    '/admin/olt/alarms': { view: 'olt', mode: 'alarms' },
                    '/admin/olt/topology': { view: 'olt', mode: 'topology' },
                    '/admin/network/olt': { view: 'olt', mode: 'dashboard' },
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
                    '/admin/support/incidents': { view: 'network-incidents' },
                    '/admin/support/service-requests': { view: 'package-change-requests' },
                    '/admin/support/software': { view: 'support', category: 'software' },
                    '/admin/support/website': { view: 'support', category: 'website' },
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
                    '/admin/network/zones-areas': { view: 'zones-areas' },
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
                if (path === '/admin/reports/churn') {
                    window.location.replace('/admin/reports/growth-churn' + location.search);
                    return { view: 'dashboard' };
                }
                if (path === '/admin/hotspot') window.history.replaceState(window.history.state, '', '/admin/hotspot/dashboard' + location.search + location.hash);
                const pathRoute = routeFromPath(path);
                if (['network-servers','network-vlans-bridges','network-firewall'].includes(pathRoute?.view)) {
                    const ids = new URLSearchParams(window.location.search).getAll('routerId');
                    return cleanRoute({ ...pathRoute, routerId: ids.length > 1 ? '' : ids[0] });
                }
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
                if (normalized.view === 'network-servers') return '/admin/network/servers' + (normalized.routerId == null ? '' : '?routerId=' + encodeURIComponent(normalized.routerId));
                if (normalized.view === 'network-vlans-bridges') return '/admin/network/vlans-bridges' + (normalized.routerId == null ? '' : '?routerId=' + encodeURIComponent(normalized.routerId));
                if (normalized.view === 'network-firewall') return '/admin/network/firewall' + (normalized.routerId == null ? '' : '?routerId=' + encodeURIComponent(normalized.routerId));
                if (normalized.view === 'packages') return '/admin/packages';
                if (normalized.view === 'ip-pools') return '/admin/network/ip-pools';
                if (normalized.view === 'olt-devices') return '/admin/devices/olts';
                if (normalized.view === 'olt') {
                    if (normalized.mode === 'dashboard') return '/admin/olt/dashboard';
                    if (normalized.mode === 'pon-ports') return '/admin/olt/pon-ports';
                    if (normalized.mode === 'onts') return '/admin/olt/onus';
                    if (normalized.mode === 'alarms') return '/admin/olt/alarms';
                    if (normalized.mode === 'topology') return '/admin/olt/topology';
                    return '/admin/olt/dashboard';
                }
                if (normalized.view === 'staff') return '/admin/staff';
                if (normalized.view === 'audit') return '/admin/audit-logs';
                if (normalized.view === 'maps') return '/admin/network/maps';
                if (normalized.view === 'connection-requests') return '/admin/connection-requests';
                if (normalized.view === 'package-change-requests') return '/admin/package-change-requests';
                if (normalized.view === 'mac-reset-requests') return '/admin/mac-reset-requests';
                if (normalized.view === 'network-incidents') return '/admin/support/incidents';
                if (normalized.view === 'support') return normalized.category === 'software' ? '/admin/support/software' : normalized.category === 'website' ? '/admin/support/website' : '/admin/support/tickets';
                if (normalized.view === 'hr') return normalized.section === 'departments' ? '/admin/hr/departments' : normalized.section === 'added' ? '/admin/hr/employees/added' : '/admin/hr/employees';
                if (normalized.view === 'network-diagram') return '/admin/network/diagram';
                if (normalized.view === 'sub-staff') return '/admin/resellers/sub-staff';
                if (normalized.view === 'pop-management') return '/admin/network/pop-management';
                if (normalized.view === 'zones-areas') return '/admin/network/zones-areas';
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
                let url = routeUrl(normalized);
                // Keep explicit zone/sub-zone links when restoring the same customer
                // page. A regular menu navigation still clears the area filter.
                if (replace && url === '/admin/customers/all' && customerCoverageScope()) url += window.location.search;
                if (replace && url === '/admin/customers/add' && customerAddCoverageScope()) url += window.location.search;
                if (window.location.pathname + window.location.search !== url) {
                    const method = replace ? 'replaceState' : 'pushState';
                    window.history[method]({ fazAdminRoute: normalized }, '', url);
                } else if (replace) {
                    window.history.replaceState({ fazAdminRoute: normalized }, '', url);
                }
                const tabs=document.getElementById('hotspotTabs');
                if(tabs){
                    const hotspot=normalized.view==='hotspot';
                    tabs.hidden=!hotspot;
                    const activePath=normalized.section==='vouchers'?'/admin/hotspot/vouchers/manage':url;
                    for(const a of tabs.querySelectorAll('a')){
                        const selected=hotspot && a.pathname===activePath;
                        a.classList.toggle('active',selected);
                        if(selected)a.setAttribute('aria-current','page');
                        else a.removeAttribute('aria-current');
                    }
                    window.hotspotViewSequence=(window.hotspotViewSequence||0)+1;
                    if(!hotspot || normalized.section!=='dashboard') window.clearHotspotCharts?.();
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
                if (r.view !== 'devices' && typeof window.stopMikrotikLivePolling === 'function') {
                    window.stopMikrotikLivePolling();
                }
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
                    case 'network-servers': return callIfAvailable('loadNetworkServers', [r.routerId]);
                    case 'network-vlans-bridges': return callIfAvailable('loadNetworkVlansBridges', [r.routerId]);
                    case 'network-firewall': return callIfAvailable('loadNetworkFirewall', [r.routerId]);
                    case 'packages': return callIfAvailable('loadPlanPackages');
                    case 'ip-pools': return callIfAvailable('loadIpPools');
                    case 'olt-devices': return callIfAvailable('loadOltDevicesList');
                    case 'olt': return callIfAvailable('loadOltManagement', [r.mode]);
                    case 'staff': return callIfAvailable('loadStaffManagement', ['all']);
                    case 'sub-staff': return callIfAvailable('loadStaffManagement', ['sub-staff']);
                    case 'pop-management': return callIfAvailable('loadPopManagement');
                    case 'zones-areas': return callIfAvailable('loadZonesAreas');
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
                    case 'network-incidents': return callIfAvailable('loadNetworkIncidents');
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
                    case 'loadOltManagement': return { view: 'olt', mode: args[0] || 'dashboard' };
                    case 'loadStaffManagement': return { view: String(args[0] || 'all') === 'sub-staff' ? 'sub-staff' : String(args[0] || 'all') === 'account-manage' ? 'account-manage' : 'staff' };
                    case 'loadAuditLogs': return { view: 'audit' };
                    case 'loadGoogleMapTracking': return { view: 'maps' };
                    case 'loadNetworkIncidents': return { view: 'network-incidents' };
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
                'loadOltManagement', 'loadStaffManagement', 'loadAuditLogs', 'loadNetworkIncidents',
            ].forEach(wrapNavigation);

            // Dynamic tools replace their host's innerHTML. Keep the Hotspot shell alive across swaps.
            const dynamicHost = document.getElementById('dynamicPageContent');
            for (const id of ['hotspotTabs', 'view-hotspot-dashboard']) {
                const element = document.getElementById(id);
                if (element && dynamicHost?.contains(element)) dynamicHost.before(element);
            }

            document.addEventListener('click',event=>{
                if(event.button!==0||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey)return;
                const link=event.target.closest('#hotspotTabs a, #sidebar a[href^="/admin/hotspot/"], #sidebar a[href="/admin/settings/hotspot-portal"]');
                if(!link)return;
                const route=routeFromPath(link.pathname);
                if(route?.view!=='hotspot' && route?.section!=='hotspot-portal')return;
                event.preventDefault();
                event.stopImmediatePropagation();
                if(link.pathname!==location.pathname)restoreRoute(route,false);
                closeDrawerAfterNavigation();
            },true);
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


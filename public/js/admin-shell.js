/* Admin shell behaviour for standalone admin pages embedded via
   partials/admin-shell-open.ejs (Phase 2). Mirrors the sidebar/topbar
   behaviour admin-app.js provides inside the SPA shell, without loading
   the SPA router. Loaded once by partials/admin-shell-close.ejs. */
(function () {
  'use strict';
  if (window.__fazAdminShellBound) return;
  window.__fazAdminShellBound = true;

  function syncMobileSidebarState() {
    var sidebar = document.getElementById('sidebar');
    var backdrop = document.getElementById('sidebarBackdrop');
    var button = document.getElementById('mobileSidebarToggle');
    var isMobile = window.innerWidth <= 768;
    var open = isMobile
      ? Boolean(sidebar && sidebar.classList.contains('show'))
      : !document.documentElement.classList.contains('admin-sidebar-collapsed');
    if (backdrop) backdrop.classList.toggle('show', isMobile && open);
    if (document.body) document.body.classList.toggle('sidebar-open', isMobile && open);
    if (button) {
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      var label = isMobile
        ? (open ? 'Close navigation' : 'Open navigation')
        : (open ? 'Collapse navigation' : 'Expand navigation');
      button.setAttribute('aria-label', label);
      button.setAttribute('title', label);
    }
  }
  window.closeSidebarMobile = function () {
    var sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.classList.remove('show');
    var backdrop = document.getElementById('sidebarBackdrop');
    if (backdrop) backdrop.classList.remove('show');
    if (document.body) document.body.classList.remove('sidebar-open');
    syncMobileSidebarState();
  };
  window.toggleSidebar = function () {
    var sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    if (window.innerWidth <= 768) {
      sidebar.classList.toggle('show');
      syncMobileSidebarState();
      return;
    }
    var collapsed = document.documentElement.classList.toggle('admin-sidebar-collapsed');
    try { localStorage.setItem('fazAdminSidebarCollapsed:v1', collapsed ? '1' : '0'); } catch (_) {}
    syncMobileSidebarState();
  };

  /* Active menu highlighting by pathname (+hash for Accounts tabs).
     Customer 360 detail URLs highlight Customer > All Customer. */
  function activeHrefFor(pathname, hash, search) {
    var p = String(pathname || '/').replace(/\/+$/, '') || '/';
    if (/^\/admin\/customers\/[^/]+$/.test(p) &&
        !/^\/admin\/customers\/(add|all|online|offline|active|expired|expiring-today-yesterday|expiring-next-7-days|new|due)$/.test(p)) {
      return '/admin/customers/all';
    }
    if (p === '/admin/accounts') {
      var h = String(hash || '').toLowerCase();
      if (h === '#handovers') h = '#handover';
      if (h === '#journal' || h === '#chart' || h === '#reports' || h === '#period' || h === '#close') return '/admin/accounts#ledger';
      var validHashes = { '#dashboard': 1, '#revenue': 1, '#expenses': 1, '#handover': 1, '#vat-return': 1, '#ledger': 1 };
      return validHashes[h] ? '/admin/accounts' + h : '/admin/accounts#dashboard';
    }
    if (p === '/admin/manage-customer-router') return p + (search || '?mode=remote');
    if (p === '/admin/reports/collection' || p === '/reports/collection' || p === '/admin/reports/hotspot-revenue' || p === '/admin/hotspot/sales') return '/admin/accounts#revenue';
    if (p === '/admin/reports/vat-return' || p === '/reports/vat-return') return '/admin/accounts#vat-return';
    if (p === '/admin/reports/expenses' || /^\/admin\/expenses\//.test(p)) return '/admin/accounts#expenses';
    if (p === '/admin/reports/cash-handovers') return '/admin/accounts#handover';
    if (p === '/admin/settings/payment-webhooks') return '/admin/api-webhooks/payment-webhooks';
    if (p === '/admin/settings/webhooks') return '/admin/api-webhooks/api-keys';
    return p;
  }
  function restoreActiveSidebarMenu() {
    var target = activeHrefFor(window.location.pathname, window.location.hash, window.location.search);
    document.querySelectorAll('#sidebar a[href]').forEach(function (link) {
      link.classList.remove('active');
      link.removeAttribute('aria-current');
      var href = link.getAttribute('href') || '';
      var url;
      try { url = new URL(href, window.location.origin); } catch (_) { return; }
      if (url.origin !== window.location.origin) return;
      var linkTarget = (url.pathname.replace(/\/+$/, '') || '/') + (url.search || '') + (url.hash || '');
      if (linkTarget !== target) return;
      link.classList.add('active');
      link.setAttribute('aria-current', 'page');
      var submenu = link.closest('ul.submenu');
      while (submenu) {
        submenu.classList.add('show');
        var toggle = submenu.previousElementSibling;
        if (toggle && toggle.matches('button.dropdown-toggle')) {
          toggle.setAttribute('aria-expanded', 'true');
          var arrow = toggle.querySelector('.arrow-icon');
          if (arrow) { arrow.classList.add('bi-chevron-up'); arrow.classList.remove('bi-chevron-down'); }
        }
        submenu = submenu.parentElement ? submenu.parentElement.closest('ul.submenu') : null;
      }
    });
  }

  /* Dark mode toggle (same storage key/attrs as admin-app.js). */
  function syncThemeIcon() {
    var btn = document.getElementById('fazThemeToggle');
    if (!btn) return;
    var dark = document.documentElement.dataset.theme === 'dark';
    btn.innerHTML = '<i class="bi ' + (dark ? 'bi-sun' : 'bi-moon-stars') + '" aria-hidden="true"></i>';
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
  }
  function bindThemeToggle() {
    syncThemeIcon();
    var btn = document.getElementById('fazThemeToggle');
    if (!btn || btn.dataset.fazBound === '1') return;
    btn.dataset.fazBound = '1';
    btn.addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      document.documentElement.setAttribute('data-bs-theme', next);
      try { localStorage.setItem('faz-theme', next); } catch (_) {}
      syncThemeIcon();
    });
  }

  function init() {
    try {
      if (window.innerWidth > 768 && localStorage.getItem('fazAdminSidebarCollapsed:v1') === '1') {
        document.documentElement.classList.add('admin-sidebar-collapsed');
      }
    } catch (_) {}
    restoreActiveSidebarMenu();
    syncMobileSidebarState();
    bindThemeToggle();
    document.addEventListener('click', function (event) {
      if (window.innerWidth >= 768) return;
      var sidebar = document.getElementById('sidebar');
      if (!sidebar || !sidebar.classList.contains('show')) return;
      if (event.target.closest && event.target.closest('#sidebar .submenu a, #sidebar .sidebar-menu > .menu-item > a')) {
        window.closeSidebarMobile();
      }
    });
    window.addEventListener('resize', function () {
      if (window.innerWidth >= 768) window.closeSidebarMobile();
      else syncMobileSidebarState();
    });
    window.fazRestoreActiveSidebarMenu = restoreActiveSidebarMenu;
    window.addEventListener('hashchange', restoreActiveSidebarMenu);
    window.addEventListener('popstate', restoreActiveSidebarMenu);
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { activeHrefFor: activeHrefFor };
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

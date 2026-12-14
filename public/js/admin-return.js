/* Phase 1 admin navigation return-context.
   Shell -> standalone pages save where the operator came from; standalone
   Back buttons return there instead of resetting to bare /admin. */
(function (global) {
  'use strict';
  var KEY = 'faz_admin_return_state';
  var CUSTOMER_SECTIONS = ['add','all','online','offline','active','expired','expiring-today-yesterday','expiring-next-7-days','new','due'];
  var STANDALONE = [
    /^\/admin\/reports\/(collection|due|hotspot-revenue|expenses|growth-churn|vat-return)$/,
    /^\/admin\/expenses\/(add|all|report)$/,
    /^\/admin\/(accounts|billing-plan|live-logs)$/
  ];

  function cleanPath(pathname) {
    var p = String(pathname || '/').split('?')[0].split('#')[0];
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p || '/';
  }
  function isStandalonePath(pathname) {
    var p = cleanPath(pathname);
    var m = p.match(/^\/admin\/customers\/([^/]+)$/);
    if (m) return CUSTOMER_SECTIONS.indexOf(decodeURIComponent(m[1]).toLowerCase()) === -1;
    return STANDALONE.some(function (re) { return re.test(p); });
  }
  function isAdminPath(pathname) {
    var p = cleanPath(pathname);
    return p === '/admin' || p.indexOf('/admin/') === 0;
  }
  function safeReturnUrl(value, origin) {
    try {
      var url = new URL(String(value || ''), origin || 'http://localhost');
      if (origin && url.origin !== origin) return '';
      if (!isAdminPath(url.pathname)) return '';
      if (isStandalonePath(url.pathname)) return '';
      return url.pathname + url.search + url.hash;
    } catch (_) { return ''; }
  }
  function captureListState(doc, loc) {
    var state = {};
    try {
      var params = new URLSearchParams((loc && loc.search) || '');
      ['search','pop','status','page'].forEach(function (k) { if (params.has(k)) state[k] = params.get(k); });
      if (doc) {
        var search = doc.getElementById('customerLiveSearch');
        if (search && !search.readOnly) state.search = search.value || '';
        var pop = doc.getElementById('customerPopFilter');
        if (pop) state.pop = pop.value || '';
        var tab = doc.querySelector('#customerBillingTabs button[data-billing-filter].active');
        if (tab) state.status = tab.getAttribute('data-billing-filter') || 'all';
      }
    } catch (_) {}
    return state;
  }
  function withListState(urlValue, listState, origin) {
    try {
      var url = new URL(String(urlValue || ''), origin || 'http://localhost');
      var state = listState || {};
      [['search', state.search], ['pop', state.pop], ['status', state.status], ['page', state.page]].forEach(function (pair) {
        var v = pair[1] == null ? '' : String(pair[1]).trim();
        if (!v || (pair[0] === 'status' && v === 'all') || (pair[0] === 'page' && v === '1')) url.searchParams.delete(pair[0]);
        else url.searchParams.set(pair[0], v);
      });
      return url.pathname + url.search + url.hash;
    } catch (_) { return String(urlValue || ''); }
  }
  function saveReturnState(storage, loc, doc, scrollY) {
    try {
      if (!storage || !loc || isStandalonePath(loc.pathname) || !isAdminPath(loc.pathname)) return null;
      var listState = captureListState(doc, loc);
      var returnUrl = withListState(loc.pathname + (loc.search || '') + (loc.hash || ''), listState, loc.origin);
      var state = {
        returnUrl: returnUrl,
        listState: listState,
        scrollY: Math.max(0, Number(scrollY) || 0),
        restorePending: false,
        savedAt: Date.now()
      };
      storage.setItem(KEY, JSON.stringify(state));
      return state;
    } catch (_) { return null; }
  }
  function readReturnState(storage, origin) {
    try {
      var raw = storage && storage.getItem(KEY);
      if (!raw) return null;
      var state = JSON.parse(raw);
      var returnUrl = safeReturnUrl(state && state.returnUrl, origin);
      if (!returnUrl) return null;
      state.returnUrl = returnUrl;
      return state;
    } catch (_) { return null; }
  }
  function resolveBackUrl(state, fallback, referrer, origin) {
    var saved = state && safeReturnUrl(state.returnUrl, origin);
    if (saved) return saved;
    var ref = safeReturnUrl(referrer, origin);
    if (ref && cleanPath(ref) !== '/admin') return ref;
    var fb = safeReturnUrl(fallback, origin);
    return fb && cleanPath(fb) !== '/admin' ? fb : '/admin/customers/all';
  }
  function markRestorePending(storage, origin) {
    try {
      var state = readReturnState(storage, origin);
      if (!state) return null;
      state.restorePending = true;
      storage.setItem(KEY, JSON.stringify(state));
      return state;
    } catch (_) { return null; }
  }
  function consumeRestoreState(storage, loc) {
    try {
      var state = readReturnState(storage, loc && loc.origin);
      if (!state || !state.restorePending) return null;
      if (cleanPath(state.returnUrl) !== cleanPath(loc.pathname)) return null;
      storage.removeItem(KEY);
      return state;
    } catch (_) { return null; }
  }

  var api = {
    KEY: KEY,
    isStandalonePath: isStandalonePath,
    isAdminPath: isAdminPath,
    safeReturnUrl: safeReturnUrl,
    captureListState: captureListState,
    withListState: withListState,
    saveReturnState: saveReturnState,
    readReturnState: readReturnState,
    resolveBackUrl: resolveBackUrl,
    markRestorePending: markRestorePending,
    consumeRestoreState: consumeRestoreState,
    saveCurrent: function () {
      if (typeof window === 'undefined') return null;
      return saveReturnState(window.sessionStorage, window.location, document, window.scrollY || window.pageYOffset || 0);
    },
    restoreScrollOnce: function () {
      if (typeof window === 'undefined') return null;
      if (/^\/admin\/customers\//.test(window.location.pathname)) return null; // admin-app restores after list render
      var state = consumeRestoreState(window.sessionStorage, window.location);
      if (!state) return null;
      var y = Math.max(0, Number(state.scrollY) || 0);
      [0, 150, 600].forEach(function (delay) {
        window.setTimeout(function () { window.scrollTo(0, y); }, delay);
      });
      return state;
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  global.FazAdminReturn = api;

  // Capture shell -> standalone navigation (sidebar links, customer links,
  // report/account/billing/live-logs links) without changing normal menus.
  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
    var url;
    try { url = new URL(anchor.getAttribute('href'), window.location.origin); } catch (_) { return; }
    if (url.origin !== window.location.origin) return;
    if (anchor.hasAttribute('data-admin-back')) return;
    if (isStandalonePath(url.pathname) && !isStandalonePath(window.location.pathname)) api.saveCurrent();
  }, true);

  function wireBackButtons() {
    document.querySelectorAll('[data-admin-back]').forEach(function (el) {
      var fallback = el.getAttribute('data-admin-back-fallback') || el.getAttribute('href') || '/admin/customers/all';
      var state = readReturnState(window.sessionStorage, window.location.origin);
      el.setAttribute('href', resolveBackUrl(state, fallback, document.referrer, window.location.origin));
      el.addEventListener('click', function (event) {
        var current = readReturnState(window.sessionStorage, window.location.origin);
        var target = resolveBackUrl(current, fallback, document.referrer, window.location.origin);
        markRestorePending(window.sessionStorage, window.location.origin);
        var refPath = '';
        try { refPath = document.referrer ? new URL(document.referrer).pathname : ''; } catch (_) {}
        // Browser Back only when it provably returns to the saved origin;
        // otherwise go directly to the saved/fallback URL.
        if (current && refPath && cleanPath(refPath) === cleanPath(current.returnUrl) && window.history.length > 1) {
          event.preventDefault();
          window.history.back();
        } else {
          el.setAttribute('href', target);
        }
      });
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { wireBackButtons(); api.restoreScrollOnce(); }, { once: true });
  } else {
    wireBackButtons();
    api.restoreScrollOnce();
  }
})(typeof window !== 'undefined' ? window : globalThis);

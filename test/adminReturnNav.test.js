const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nav = require('../public/js/admin-return.js');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test('standalone detection: customer profile and standalone pages, not shell sections', () => {
  assert.equal(nav.isStandalonePath('/admin/customers/10009'), true);
  assert.equal(nav.isStandalonePath('/admin/customers/muslim1234'), true);
  for (const slug of ['all','online','offline','active','expired','due','add','new']) {
    assert.equal(nav.isStandalonePath('/admin/customers/' + slug), false, slug);
  }
  for (const p of ['/admin/reports/collection','/admin/reports/growth-churn','/admin/reports/vat-return','/admin/expenses/all','/admin/accounts','/admin/billing-plan','/admin/live-logs']) {
    assert.equal(nav.isStandalonePath(p), true, p);
  }
  for (const p of ['/admin/dashboard','/admin/reports/usage','/admin/reports/ipdr','/admin/customers/all','/admin/network/olt']) {
    assert.equal(nav.isStandalonePath(p), false, p);
  }
});

test('return state save/read: exact origin, list state, scroll; standalone origin never saved', () => {
  const storage = memStorage();
  const loc = { pathname: '/admin/customers/expired', search: '?search=rahim&pop=3&status=due&page=2', hash: '', origin: 'https://faznetwork.com' };
  const saved = nav.saveReturnState(storage, loc, null, 640);
  assert.equal(saved.returnUrl, '/admin/customers/expired?search=rahim&pop=3&status=due&page=2');
  assert.deepEqual(saved.listState, { search: 'rahim', pop: '3', status: 'due', page: '2' });
  assert.equal(saved.scrollY, 640);
  assert.equal(nav.readReturnState(storage, loc.origin).returnUrl, saved.returnUrl);
  // Navigating standalone -> standalone must not overwrite the shell origin.
  assert.equal(nav.saveReturnState(storage, { pathname: '/admin/reports/due', search: '', hash: '', origin: loc.origin }, null, 0), null);
  assert.equal(nav.readReturnState(storage, loc.origin).returnUrl, saved.returnUrl);
});

test('back fallback: saved origin wins, then referrer, then section fallback, never bare /admin', () => {
  const origin = 'https://faznetwork.com';
  const state = { returnUrl: '/admin/customers/due?search=x' };
  assert.equal(nav.resolveBackUrl(state, '/admin/customers/all', '', origin), '/admin/customers/due?search=x');
  assert.equal(nav.resolveBackUrl(null, '/admin/customers/all', origin + '/admin/customers/online?pop=2', origin), '/admin/customers/online?pop=2');
  assert.equal(nav.resolveBackUrl(null, '/admin/customers/all', origin + '/admin', origin), '/admin/customers/all');
  assert.equal(nav.resolveBackUrl(null, '/admin', 'https://evil.example/admin/customers/all', origin), '/admin/customers/all');
  assert.equal(nav.resolveBackUrl({ returnUrl: 'https://evil.example/admin/customers/all' }, '/admin/reports/usage', '', origin), '/admin/reports/usage');
});

test('restore is one-time and only on the originating path', () => {
  const storage = memStorage();
  const loc = { pathname: '/admin/customers/all', search: '?search=a', hash: '', origin: 'https://faznetwork.com' };
  nav.saveReturnState(storage, loc, null, 300);
  assert.equal(nav.consumeRestoreState(storage, loc), null); // not marked yet
  nav.markRestorePending(storage, loc.origin);
  assert.equal(nav.consumeRestoreState(storage, { ...loc, pathname: '/admin/dashboard' }), null);
  const restored = nav.consumeRestoreState(storage, loc);
  assert.equal(restored.scrollY, 300);
  assert.equal(nav.consumeRestoreState(storage, loc), null); // cleared
});

test('query sync: search/pop/status/page written, defaults removed', () => {
  const origin = 'https://faznetwork.com';
  assert.equal(
    nav.withListState('/admin/customers/all', { search: 'rahim', pop: '3', status: 'due', page: '2' }, origin),
    '/admin/customers/all?search=rahim&pop=3&status=due&page=2');
  assert.equal(
    nav.withListState('/admin/customers/all?search=rahim&pop=3&status=due&page=2', { search: '', pop: '', status: 'all', page: '1' }, origin),
    '/admin/customers/all');
});

test('wiring: no replace navigation, back buttons, cache versions, i18n parity', () => {
  const app = read('public/js/admin-app.js');
  assert.ok(!app.includes('location.replace'), 'no location.replace in admin-app');
  assert.ok(app.includes('window.FazAdminReturn.saveCurrent()'));
  assert.ok(app.includes('window.location.href=target'));
  assert.ok(app.includes('syncCustomerListQuery'));
  assert.ok(app.includes('consumeRestoreState'));
  const admin = read('views/admin.ejs');
  assert.ok(admin.includes('/js/admin-return.js?v=fix-admin-nav-20261214'));
  assert.ok(admin.includes('/js/admin-app.js?v=static-ip-pool-modal-20261218'));
  // Phase 2: Accounts/Reports/Billing/Live Logs also sit inside the shell;
  // no standalone back bars, admin-return still loaded once per page.
  for (const file of ['views/accounts.ejs', 'views/billing-plan.ejs', 'views/reports.ejs', 'views/live-logs.ejs']) {
    const html = read(file);
    assert.ok(html.includes("include('partials/admin-shell-open'"), file);
    assert.ok(html.includes("include('partials/admin-shell-close')"), file);
    assert.ok(!html.includes('data-admin-back'), file);
    assert.ok(html.includes('/js/admin-return.js?v=fix-admin-nav-20261214'), file);
    assert.ok(!html.includes('href="/admin"'), file + ' bare /admin back');
  }
  // Phase 2: Customer 360 sits inside the admin shell (sidebar nav +
  // browser Back with saved state), so it has no standalone back bar.
  const profile = read('views/customer-profile.ejs');
  assert.ok(profile.includes("include('partials/admin-shell-open'"));
  assert.ok(profile.includes("include('partials/admin-shell-close')"));
  assert.ok(!profile.includes('data-admin-back'));
  assert.ok(profile.includes('/js/admin-return.js?v=fix-admin-nav-20261214'));
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
});

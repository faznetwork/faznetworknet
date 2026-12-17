'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('shell partials: sidebar/topbar contract, RBAC attrs, no SPA router', () => {
  const open = read('views/partials/admin-shell-open.ejs');
  const close = read('views/partials/admin-shell-close.ejs');
  assert.ok(open.includes('id="sidebar"'));
  assert.ok(open.includes('id="adminTopBar"'));
  assert.ok(open.includes('id="fazThemeToggle"'));
  assert.ok(open.includes('id="langSelect"'));
  assert.ok(open.includes('data-rbac-roles'));
  assert.ok(open.includes('href="/admin/customers/all"'));
  assert.ok(open.includes('href="/admin/accounts#dashboard"'));
  assert.ok(open.includes('id="adminShellContent"'));
  assert.ok(close.includes('/js/admin-shell.js?v=per-pool-static-20261217'));
  assert.ok(close.includes('/js/rbac-sidebar.js'));
  assert.ok(!close.includes('admin-app.js'), 'shell must not load SPA router');
  assert.ok(!close.includes('src="/js/admin-return.js'), 'return state loaded once by page');
});

test('customer 360 renders inside shell, no back bar, no duplicate ids', async () => {
  const html = await ejs.renderFile(path.join(root, 'views/customer-profile.ejs'), {
    customerId: '10009', currentRole: 'super_admin',
    currentAdminUser: 'rabbi', currentAdminId: 1,
    brandSettings: { company_name: 'FAZ NETWORK' }, isRootTenant: true
  });
  assert.ok(html.includes('id="sidebar"'));
  assert.ok(html.includes('id="adminTopBar"'));
  assert.ok(!html.includes('Back to Customers'));
  assert.ok(!html.includes('data-admin-back'));
  assert.ok(html.includes('/css/admin-app.css?v=phase2-shell-20261214'));
  assert.ok(html.includes('/js/admin-return.js?v=fix-admin-nav-20261214'), 'browser-back state preserved');
  assert.ok(html.trim().endsWith('</html>'));
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  const dup = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  assert.deepEqual(dup, []);
  // staff render: super-admin-only live logs hidden by server markup
  const staff = await ejs.renderFile(path.join(root, 'views/customer-profile.ejs'), {
    customerId: '10009', currentRole: 'staff'
  });
  assert.ok(staff.includes('id="sidebar"'));
  assert.ok(!staff.includes('/admin/live-logs'));
});

test('admin-shell activeHrefFor: customer detail, accounts hash, exact', () => {
  global.window = { __fazAdminShellBound: false, innerWidth: 1200, addEventListener() {} };
  global.document = { readyState: 'loading', addEventListener() {} };
  delete require.cache[require.resolve('../public/js/admin-shell.js')];
  const { activeHrefFor } = require('../public/js/admin-shell.js');
  assert.equal(activeHrefFor('/admin/customers/10009', ''), '/admin/customers/all');
  assert.equal(activeHrefFor('/admin/customers/expired', ''), '/admin/customers/expired');
  assert.equal(activeHrefFor('/admin/accounts', '#journal'), '/admin/accounts#ledger');
  assert.equal(activeHrefFor('/admin/accounts', '#revenue'), '/admin/accounts#revenue');
  assert.equal(activeHrefFor('/admin/accounts', '#expenses'), '/admin/accounts#expenses');
  assert.equal(activeHrefFor('/admin/accounts', '#handover'), '/admin/accounts#handover');
  assert.equal(activeHrefFor('/admin/accounts', '#ledger'), '/admin/accounts#ledger');
  assert.equal(activeHrefFor('/admin/accounts', ''), '/admin/accounts#dashboard');
  assert.equal(activeHrefFor('/admin/reports/collection', ''), '/admin/accounts#revenue');
  assert.equal(activeHrefFor('/admin/reports/due', ''), '/admin/reports/due');
  delete global.window; delete global.document;
});

test('server customer route passes shell locals', () => {
  const server = read('server.js');
  assert.match(server, /render\("customer-profile",\{[^}]*currentAdminUser:req\.session\.adminUser/);
});

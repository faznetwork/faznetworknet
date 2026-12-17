'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const locals = {
  currentRole: 'admin', currentAdminUser: 'rabbi', currentAdminId: 1,
  brandSettings: { company_name: 'FAZ NETWORK' }, isRootTenant: true,
  deploymentInfo: null
};
const PAGES = [
  ['views/accounts.ejs', 'id="accTabs"'],
  ['views/reports.ejs', 'id="reportPageTitle"'],
  ['views/billing-plan.ejs', 'id="billContent"'],
  ['views/live-logs.ejs', 'id="terminal"']
];

test('accounts/reports/billing/live-logs render inside admin shell, no back bar, no dup ids', async () => {
  for (const [file, marker] of PAGES) {
    const html = await ejs.renderFile(path.join(root, file), { ...locals });
    assert.ok(html.includes('id="sidebar"'), file + ' sidebar');
    assert.ok(html.includes('id="adminTopBar"'), file + ' topbar');
    assert.ok(html.includes('id="fazThemeToggle"'), file + ' dark toggle');
    assert.ok(html.includes(marker), file + ' content');
    assert.ok(!html.includes('data-admin-back'), file + ' no standalone back bar');
    assert.ok(html.includes('/css/admin-app.css?v=phase2-shell-20261214'), file + ' shell css');
    assert.ok(html.includes('/js/admin-return.js?v=fix-admin-nav-20261214'), file + ' return state once');
    assert.equal((html.match(/admin-return\.js/g) || []).length, 1, file + ' admin-return once');
    assert.ok(!html.includes('/js/admin-app.js'), file + ' no SPA router');
    assert.ok(html.trim().endsWith('</html>'), file);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    const dup = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
    // reports inline templates reuse apply/csv ids across mutually exclusive
    // filter renders (pre-existing); shell ids must never collide.
    assert.deepEqual(dup.filter((d) => !['apply', 'csv'].includes(d)), [], file + ' dup ids');
  }
});

test('server routes pass shell locals, RBAC guards unchanged', () => {
  const server = read('server.js');
  for (const view of ['accounts', 'reports', 'billing-plan', 'live-logs']) {
    assert.match(server, new RegExp('render\\("' + view + '",adminShellLocals\\(req,'), view);
  }
  assert.match(server, /"\/admin\/accounts",requireRole\(\["super_admin","tenant_admin","admin"\]\)/);
  assert.match(server, /"\/admin\/billing-plan",requireRole\(\["super_admin","tenant_admin","admin"\]\)/);
  assert.match(server, /"\/admin\/live-logs",requireAdmin,requireRole\(\["super_admin"\]\)/);
  assert.match(server, /"\/admin\/reports\/due",requireRole\(\["super_admin","admin"\]\)/);
});

test('accounts tabs sync hash for sidebar active state and browser back', () => {
  const js = read('public/js/accounts.js');
  assert.ok(js.includes('history.pushState(null, "", "#" + tab)'));
  assert.ok(js.includes('addEventListener("hashchange"'));
  assert.ok(read('views/accounts.ejs').includes('/js/accounts.js?v=vat-hotspot-breakdown-20261217'));
});

test('rbac sidebar: admin role keeps Accounts menu, matched by data-key', () => {
  const js = read('public/js/rbac-sidebar.js');
  assert.ok(js.includes("'accounts'"), 'accounts in admin allowed keys');
  assert.ok(js.includes('allowedTopMenuKeys.has(menuKey)'));
  assert.ok(read('views/admin.ejs').includes('/js/rbac-sidebar.js?v=per-pool-static-20261217'));
});

test('live-logs css scoped to console, cannot restyle shell body', () => {
  const css = read('public/css/live-logs.css');
  assert.ok(!/^body\s*\{/m.test(css));
  assert.ok(!/^\*\s*\{/m.test(css));
  assert.ok(css.includes('.console-page .terminal'));
  assert.ok(read('views/live-logs.ejs').includes('/css/live-logs.css?v=phase2-shell-20261214'));
});

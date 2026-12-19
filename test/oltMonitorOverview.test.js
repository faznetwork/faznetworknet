'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { classifyRxBucket, RX_BUCKETS } = require('../public/js/olt-signal-health');
const oltController = require('../controllers/oltController');
const db = require('../db');
const tenantContext = require('../services/tenantContext');

test('classifyRxBucket classifies all 6 optical RX buckets accurately', () => {
  assert.equal(classifyRxBucket(-7.5, 'online'), 'high_rx');
  assert.equal(classifyRxBucket(-8.0, 'online'), 'best_rx');
  assert.equal(classifyRxBucket(-15.0, 'online'), 'best_rx');
  assert.equal(classifyRxBucket(-19.0, 'online'), 'best_rx');
  assert.equal(classifyRxBucket(-22.0, 'online'), 'good_rx');
  assert.equal(classifyRxBucket(-24.0, 'online'), 'good_rx');
  assert.equal(classifyRxBucket(-27.0, 'online'), 'low_rx');
  assert.equal(classifyRxBucket(-15.0, 'los'), 'offline');
  assert.equal(classifyRxBucket(-15.0, 'offline'), 'offline');
  assert.equal(classifyRxBucket(null, 'power_off'), 'offline');
  assert.equal(classifyRxBucket(null, 'online'), 'unknown');
  assert.equal(classifyRxBucket(-15.0, 'unknown'), 'unknown');
  assert.equal(RX_BUCKETS.length, 6);
});

test('GET /api/olt/overview and /api/olt/search enforce strict tenant_id isolation and aggregate 6 buckets', async () => {
  const origQuery = db.query;

  const queries = [];
  db.query = async (sql, params = []) => {
    queries.push({ sql, params });
    const tid = Number(params[0]);
    if (sql.includes('FROM network_devices') && sql.includes("LOWER(d.device_type) = 'olt'") && sql.includes('last_test_status')) {
      if (tid === 2) {
        return {
          rows: [{
            id: 21,
            tenant_id: 2,
            name: 'OLT-Tenant2',
            router_name: 'Main-RB4011',
            vendor: 'V-SOL',
            model: 'V1600D',
            management_ip: '10.10.2.2',
            management_port: 80,
            last_seen_at: new Date().toISOString(),
            last_test_status: 'ok'
          }]
        };
      }
      return {
        rows: [{
          id: 99,
          tenant_id: 3,
          name: 'OLT-Tenant3',
          vendor: 'C-DATA',
          management_ip: '10.10.3.2',
          last_test_status: 'ok'
        }]
      };
    }
    if (sql.includes('SELECT olt_device_id, status, rx_power_dbm')) {
      if (tid !== 2) return { rows: [] };
      return {
        rows: [
          { olt_device_id: 21, status: 'online', rx_power_dbm: -7.5, fetched_at: '2026-12-19T10:00:00Z' },
          { olt_device_id: 21, status: 'online', rx_power_dbm: -15.0, fetched_at: '2026-12-19T10:05:00Z' },
          { olt_device_id: 21, status: 'online', rx_power_dbm: -22.0, fetched_at: '2026-12-19T10:01:00Z' },
          { olt_device_id: 21, status: 'online', rx_power_dbm: -27.0, fetched_at: '2026-12-19T10:02:00Z' },
          { olt_device_id: 21, status: 'los', rx_power_dbm: null, fetched_at: '2026-12-19T10:03:00Z' },
          { olt_device_id: 21, status: 'online', rx_power_dbm: null, fetched_at: '2026-12-19T10:04:00Z' }
        ]
      };
    }
    if (sql.includes('COUNT(DISTINCT c.id)::int AS pppoe_count')) {
      return { rows: tid === 2 ? [{ olt_device_id: 21, pppoe_count: 14 }] : [] };
    }
    if (sql.includes('FROM network_devices') && sql.includes('ILIKE $2')) {
      return { rows: tid === 2 ? [{ id: 21 }] : [] };
    }
    if (sql.includes('FROM olt_onu_inventory i') && sql.includes('ILIKE $2')) {
      if (tid !== 2) return { rows: [] };
      return {
        rows: [{
          olt_device_id: 21,
          olt_name: 'OLT-Tenant2',
          pon_port: 'EPON0/1',
          onu_id: '3',
          onu_mac: 'aa:bb:cc:dd:ee:ff',
          serial: 'VSOL1234',
          status: 'online',
          rx_power_dbm: -15.2,
          pppoe_username: 'rahim_pppoe',
          customer_name: 'Rahim',
          ip_address: '100.64.1.15'
        }]
      };
    }
    return { rows: [] };
  };

  const mkRes = () => ({
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  });

  try {
    // Missing tenantId fails closed (never falls back to 1)
    const missingRes = mkRes();
    await oltController.oltOverview({ headers: {} }, missingRes);
    assert.equal(missingRes.statusCode, 400);
    const conflict = mkRes();
    await tenantContext.runWithTenant(3, () => oltController.oltSearch({ tenantId: 2, query: { q: 'rahim' } }, conflict));
    assert.equal(conflict.statusCode, 400);
    assert.equal(queries.length, 0);

    // Tenant 2 receives only Tenant 2 OLT + 6 exact buckets
    const ovRes = mkRes();
    await oltController.oltOverview({ tenantId: 2, headers: {} }, ovRes);
    assert.equal(ovRes.statusCode, 200);
    assert.equal(ovRes.body.devices.length, 1);
    const dev = ovRes.body.devices[0];
    assert.equal(dev.id, 21);
    assert.equal(dev.name, 'OLT-Tenant2');
    assert.equal(dev.router_name, 'Main-RB4011');
    assert.equal(dev.pppoe_count, 14);
    assert.equal(dev.total_onus, 6);
    assert.deepEqual(dev.buckets, {
      best_rx: 1,
      good_rx: 1,
      low_rx: 1,
      offline: 1,
      high_rx: 1,
      unknown: 1
    });

    // Search scoped to Tenant 2 returns matches; Tenant 3 sees zero Tenant 2 matches
    const s2 = mkRes();
    await oltController.oltSearch({ tenantId: 2, query: { q: 'rahim' } }, s2);
    assert.equal(s2.statusCode, 200);
    assert.deepEqual(s2.body.olts, [21]);
    assert.equal(s2.body.matches[0].pppoe_username, 'rahim_pppoe');
    assert.equal(s2.body.matches[0].rx_bucket, 'best_rx');

    const s3 = mkRes();
    await oltController.oltSearch({ tenantId: 3, query: { q: 'rahim' } }, s3);
    assert.equal(s3.statusCode, 200);
    assert.deepEqual(s3.body.olts, []);
    assert.deepEqual(s3.body.matches, []);
  } finally {
    db.query = origQuery;
  }
});

test('olt-monitor.js, admin.ejs, shell, server.js, and admin-app.js wire OLT Dashboard first under OLT Management', () => {
  const monitorJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'olt-monitor.js'), 'utf8');
  assert.ok(monitorJs.includes('id="oltDashboardSection"'));
  assert.ok(monitorJs.includes('Search OLT, PPPoE ID, IP or MAC...'));
  assert.ok(monitorJs.includes("cutout: '68%'"));
  assert.ok(monitorJs.includes('/api/olt/overview'));
  assert.ok(monitorJs.includes('/api/olt/search?q='));
  assert.ok(monitorJs.includes('Fetch data'));
  assert.ok(monitorJs.includes('chart.destroy()') || monitorJs.includes('prev.destroy()'));

  for (const viewPath of ['views/admin.ejs', 'views/partials/admin-shell-open.ejs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', viewPath), 'utf8');
    const subStart = src.indexOf('id="device-list-submenu"');
    const subEnd = src.indexOf('</ul>', subStart);
    const sub = src.slice(subStart, subEnd);
    assert.ok(sub.includes('href="/admin/network/mikrotik-devices"'), viewPath + ' must list MikroTik Routers');
    assert.ok(sub.includes('href="/admin/devices/olts"'), viewPath + ' must list OLT Devices');
  }
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  for (const href of ['/admin/devices/olts', '/admin/olt/dashboard', '/admin/olt/pon-ports', '/admin/olt/onus', '/admin/olt/alarms', '/admin/olt/topology']) {
    assert.ok(appJs.includes("href: '" + href + "'"), 'OLT right rail must include ' + href);
  }
  assert.ok(!appJs.includes("href: '/admin/olt/overview'"), 'OLT right rail must not include legacy /admin/olt/overview');

  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  assert.ok(adminEjs.includes('/js/olt-signal-health.js'));
  assert.ok(adminEjs.includes('/js/olt-monitor.js'));

  const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const redirect = serverJs.indexOf('app.get("/admin/olt/overview",requireRole(["super_admin","admin"]),(req,res)=>res.redirect(302,"/admin/olt/dashboard"))');
  assert.ok(redirect >= 0 && redirect < serverJs.indexOf('dashboard|pon-ports|onus|alarms|topology'));
  for (const control of ['oltRouterFilter', 'oltZoneFilter', 'oltDetailPanel', 'System Info', 'oltGlobalSearch']) {
    assert.ok(monitorJs.includes(control), control);
  }
  for (const script of ['olt-monitor', 'admin-app']) {
    assert.ok(adminEjs.split('/js/' + script + '.js?v=')[1].split('"')[0].endsWith('olt-noc-v4-20261220'));
  }

  assert.ok(monitorJs.includes('oltAutoRefreshSelect'));
  assert.ok(monitorJs.includes('All Healthy'));

  const adminApp = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  assert.ok(adminApp.includes("'/admin/olt/dashboard': { view: 'olt', mode: 'dashboard' }"));
  assert.ok(adminApp.includes("'/admin/devices/olts': { view: 'olt-devices' }"));
  assert.ok(adminApp.includes("onOpenDetail:openOltDetail"));
  assert.ok(adminApp.includes("void oltHubLoad(device.id,'system')"));
  assert.ok(adminApp.includes('Device &amp; Access Specs'));
  assert.ok(adminApp.includes('data-olt-tabs='));
  assert.ok(adminApp.includes('oltSpecModel-'));
  assert.ok(adminApp.includes('ontTriageChips'));
  assert.ok(adminApp.includes('data-olt-view-pon='));
  assert.ok(adminApp.includes('oltPopId'));
  assert.ok(adminApp.includes('ontFilterZone'));

  for (const viewPath of ['views/admin.ejs', 'views/partials/admin-shell-open.ejs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', viewPath), 'utf8');
    assert.ok(src.includes('id="device-list-submenu"'), viewPath + ' must render Device List menu');
    assert.ok(src.includes('href="/admin/devices/olts"'), viewPath + ' must link OLT Devices');
  }
  assert.ok(!adminApp.includes("navigate('/admin/olt/overview')"));
  for (const field of ['routerId', 'popId']) assert.ok(adminApp.includes('name="' + field + '"'));
});

test('admin routing canonicalizes legacy OLT links to the dashboard without the 404 fallback', () => {
  const vm = require('node:vm');
  const admin = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const start = app.indexOf('(function installPersistentAdminRouting()');
  const end = app.indexOf('function initializeAdminRuntime()', start);
  assert.ok(start >= 0 && end > start);
  const monitor = admin.indexOf('<script src="/js/olt-monitor.js?');
  assert.ok(monitor >= 0 && monitor < admin.indexOf('<script src="/js/admin-app.js?'));

  // Execute the real router, including cleanRoute and the history rewrite on page load.
  for (const pathname of ['/admin/olt/dashboard', '/admin/olt/overview', '/admin/network/olt', '/admin/olt']) {
    const calls = [];
    const content = { style: {}, innerHTML: '' };
    let canonicalUrl;
    const window = {
      location: { pathname, search: '' },
      history: { replaceState(_state, _title, url) { canonicalUrl = url; } },
      addEventListener() {},
      loadOltManagement(selected) { calls.push(selected); }
    };
    const document = {
      documentElement: { classList: { remove() {} } },
      getElementById: id => id === 'dynamicPageContent' ? content : null,
      querySelectorAll: () => []
    };
    vm.runInNewContext(app.slice(start, end), { window, document });
    window.__fazRestoreAdminRoute();
    assert.doesNotMatch(content.innerHTML, /No admin view is registered for/);
    assert.deepEqual(calls, ['dashboard']);
    assert.equal(canonicalUrl, '/admin/olt/dashboard');
  }
});

test('zoneController.remove ignores inactive customers (never references deleted_at) and supports unlink=1', async () => {
  const zoneController = require('../controllers/zoneController');
  const origQuery = db.query;
  const origTx = db.withTransaction;
  const sqlSeen = [];

  db.query = async (sql) => {
    sqlSeen.push(sql);
    assert.ok(!sql.includes('deleted_at'), 'SQL must never reference non-existent customers.deleted_at');
    if (sql.includes('FROM public.zones WHERE id=$1')) return { rows: [{ id: 10, name: 'North', is_active: true }] };
    if (sql.includes('SELECT COUNT(*)::int AS n FROM public.customers')) return { rows: [{ n: 0 }] };
    return { rows: [] };
  };
  db.withTransaction = async (fn) => fn({ query: db.query });

  try {
    const res = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; }
    };
    await zoneController.remove({ tenantId: 2, params: { id: '10' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.ok(sqlSeen.some((s) => s.includes('UPDATE public.customers SET zone_id=NULL')));
    assert.ok(sqlSeen.some((s) => s.includes('DELETE FROM public.zones WHERE id=$1 AND tenant_id=$2')));
  } finally {
    db.query = origQuery;
    db.withTransaction = origTx;
  }
});

test('devicesController.create requires routerId for OLT and validates popId belongs to same router', async () => {
  const devicesController = require('../controllers/devicesController');
  const origQuery = db.query;
  const origReqTenant = tenantContext.requireTenantId;
  tenantContext.requireTenantId = () => 2;
  db.query = async (sql, params = []) => {
    if (sql.includes('FROM router_devices WHERE tenant_id=$1 AND id=$2')) return { rowCount: 1, rows: [{ id: params[1] }] };
    if (sql.includes('FROM pops WHERE tenant_id=$1 AND id=$2')) return { rowCount: 1, rows: [{ id: params[1], router_id: 99 }] };
    return { rowCount: 0, rows: [] };
  };

  const mkRes = () => ({
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  });

  try {
    const noRouterRes = mkRes();
    await devicesController.create({ body: { deviceType: 'olt', name: 'OLT-1', managementIp: '10.0.0.2' } }, noRouterRes);
    assert.equal(noRouterRes.statusCode, 400);
    assert.match(noRouterRes.body.message, /MikroTik Router is required/);

    const badPopRes = mkRes();
    await devicesController.create({ body: { deviceType: 'olt', name: 'OLT-1', managementIp: '10.0.0.2', routerId: 1, popId: 5 } }, badPopRes);
    assert.equal(badPopRes.statusCode, 400);
    assert.match(badPopRes.body.message, /different MikroTik router/);
  } finally {
    db.query = origQuery;
    tenantContext.requireTenantId = origReqTenant;
  }
});

test('3-zone Device List workspace renders right-side context rail for OLT and MikroTik routes', () => {
  const admin = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  const shell = fs.readFileSync(path.join(__dirname, '..', 'views', 'partials', 'admin-shell-open.ejs'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin-app.css'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');

  assert.ok(admin.includes('id="adminWorkspaceShell"'));
  assert.ok(admin.includes('id="deviceContextRightRail"'));
  assert.ok(admin.indexOf('id="deviceContextRightRail"') < admin.indexOf('id="dynamicPageContent"'),
    '#deviceContextRightRail must sit outside #dynamicPageContent so dynamic.innerHTML never wipes it');
  assert.ok(css.includes('.device-context-rail-link.active'));
  assert.ok(!admin.includes('id="olt-management-submenu"'));
  assert.ok(!shell.includes('id="olt-management-submenu"'));
  assert.ok(!admin.includes('data-key="menu_network"'));
  assert.ok(!shell.includes('data-key="menu_network"'));

  for (const href of ['/admin/devices/olts', '/admin/olt/dashboard', '/admin/olt/pon-ports', '/admin/olt/onus', '/admin/olt/alarms', '/admin/olt/topology']) {
    assert.ok(app.includes("href: '" + href + "'"), 'OLT rail item ' + href);
  }
  for (const href of ['/admin/network/mikrotik-devices', '/admin/network/servers', '/admin/network/vlans-bridges', '/admin/network/firewall', '/admin/packages', '/admin/network/ip-pools', '/admin/network/diagram']) {
    assert.ok(app.includes("href: '" + href + "'"), 'MikroTik rail item ' + href);
  }

  // Runtime check: syncDeviceContextRail removes d-none and populates visible items for both MikroTik and OLT routes.
  const vm = require('node:vm');
  const start = app.indexOf('const DEVICE_CONTEXT_GROUPS =');
  const end = app.indexOf('function restoreActiveSidebarMenu()', start);
  assert.ok(start >= 0 && end > start);
  const railEl = {
    classList: {
      set: new Set(['device-context-rail', 'd-none']),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); }
    },
    dataset: {},
    innerHTML: '',
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelector(sel) { return sel === '.device-context-rail-list' && this.innerHTML ? {} : null; },
    querySelectorAll() { return []; }
  };
  const ctx = {
    escapeHtml: s => String(s ?? ''),
    window: { location: { pathname: '/admin/devices/olts' } },
    document: { getElementById: id => id === 'deviceContextRightRail' ? railEl : null }
  };
  vm.runInNewContext(app.slice(start, end), ctx);

  ctx.syncDeviceContextRail('/admin/devices/olts');
  assert.equal(railEl.classList.contains('d-none'), false, 'OLT route must show #deviceContextRightRail');
  assert.ok(railEl.innerHTML.includes('/admin/olt/dashboard'));

  ctx.syncDeviceContextRail('/admin/network/mikrotik-devices');
  assert.equal(railEl.classList.contains('d-none'), false, 'MikroTik route must show #deviceContextRightRail');
  assert.ok(railEl.innerHTML.includes('/admin/network/servers'));

  ctx.syncDeviceContextRail('/admin/dashboard');
  assert.equal(railEl.classList.contains('d-none'), true, 'Dashboard route must hide #deviceContextRightRail');
});

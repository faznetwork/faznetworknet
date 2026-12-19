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
  const origGetTenant = tenantContext.getCurrentTenantId;
  tenantContext.getCurrentTenantId = () => null;

  const queries = [];
  db.query = async (sql, params = []) => {
    queries.push({ sql, params });
    const tid = Number(params[0]);
    if (sql.includes('FROM network_devices') && sql.includes("LOWER(device_type) = 'olt'") && sql.includes('last_test_status')) {
      if (tid === 2) {
        return {
          rows: [{
            id: 21,
            tenant_id: 2,
            name: 'OLT-Tenant2',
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
    if (sql.includes('FROM router_devices')) {
      return { rows: tid === 2 ? [{ id: 5, name: 'Main-RB4011' }] : [] };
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
    tenantContext.getCurrentTenantId = origGetTenant;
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
    const subStart = src.indexOf('id="olt-management-submenu"');
    const subEnd = src.indexOf('</ul>', subStart);
    const sub = src.slice(subStart, subEnd);
    const dashIdx = sub.indexOf('href="/admin/olt/dashboard"');
    const overIdx = sub.indexOf('href="/admin/olt/overview"');
    assert.ok(dashIdx > 0 && overIdx > dashIdx, viewPath + ' must place OLT Dashboard first above Overview & System Info');
    assert.ok(sub.includes('data-key="olt_dashboard"'), viewPath + ' must use olt_dashboard locale key');
  }

  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  assert.ok(adminEjs.includes('/js/olt-signal-health.js'));
  assert.ok(adminEjs.includes('/js/olt-monitor.js'));

  const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(serverJs.includes('dashboard|overview|pon-ports|onus|alarms|topology'));

  const adminApp = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  assert.ok(adminApp.includes("'/admin/olt/dashboard': { view: 'olt', mode: 'dashboard' }"));
  assert.ok(adminApp.includes("if(activeMode==='dashboard'){"));
});

test('admin routing restores OLT Dashboard and Overview separately without the 404 fallback', () => {
  const vm = require('node:vm');
  const admin = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const start = app.indexOf('(function installPersistentAdminRouting()');
  const end = app.indexOf('function initializeAdminRuntime()', start);
  assert.ok(start >= 0 && end > start);
  const monitor = admin.indexOf('<script src="/js/olt-monitor.js?');
  assert.ok(monitor >= 0 && monitor < admin.indexOf('<script src="/js/admin-app.js?'));

  // Execute the real router, including cleanRoute and the history rewrite on page load.
  for (const mode of ['dashboard', 'overview']) {
    const pathname = '/admin/olt/' + mode;
    assert.ok(admin.includes('href="' + pathname + '"'));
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
    assert.deepEqual(calls, [mode]);
    assert.equal(canonicalUrl, pathname);
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const cacheService = require('../services/routerResourceCacheService');
const devicesController = require('../controllers/devicesController');

function mkRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
}

test('GET /api/devices/:id/live-telemetry enforces strict fail-closed tenant_id isolation', async () => {
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (/FROM router_devices/i.test(sql)) {
      const [id, tenantId] = params;
      if (String(id) === '5' && Number(tenantId) === 2) {
        return {
          rows: [{
            id: 5,
            tenant_id: 2,
            router_name: 'Tenant2-RB4011',
            host: '192.168.88.1',
            api_port: 8728,
            api_type: 'native_api',
            is_active: true,
            resource_cache_json: { interfaces: [{ name: 'ether1-wan', type: 'ether', running: true }] },
            telemetry_json: {}
          }]
        };
      }
      return { rows: [] };
    }
    return { rows: [] };
  };

  try {
    const missingTenant = mkRes();
    await devicesController.getLiveTelemetry({ params: { id: '5' }, query: {} }, missingTenant);
    assert.equal(missingTenant.statusCode, 400);
    assert.equal(missingTenant.body.code, 'TENANT_REQUIRED');

    const crossTenant = mkRes();
    await devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '5' }, query: {} }, crossTenant);
    assert.equal(crossTenant.statusCode, 404);
  } finally {
    db.query = origQuery;
    cacheService._clearTelemetryMemoryCache();
  }
});

test('GET /api/devices/:id/live-telemetry caches for 4.5s and deduplicates concurrent in-flight calls', async () => {
  cacheService._clearTelemetryMemoryCache();
  const origQuery = db.query;
  const origGetRuntime = mikrotikService.runtimePool.getRuntime;
  let routerCalls = 0;

  db.query = async (sql, params) => {
    if (/FROM router_devices/i.test(sql) && String(params[0]) === '7' && Number(params[1]) === 1) {
      return {
        rows: [{
          id: 7,
          tenant_id: 1,
          router_name: 'Main-RB4011',
          host: '10.0.0.1',
          api_port: 8728,
          api_type: 'native_api',
          is_active: true,
          resource_cache_json: { interfaces: [{ name: 'ether1-wan', type: 'ether', running: true }] },
          telemetry_json: {}
        }]
      };
    }
    return { rows: [] };
  };

  mikrotikService.runtimePool.getRuntime = async () => ({
    async getLiveTelemetrySnapshot() {
      routerCalls += 1;
      await new Promise(r => setTimeout(r, 20));
      return {
        cpuLoad: 12,
        usedMemoryMb: 256,
        totalMemoryMb: 1024,
        memoryUsagePercent: 25,
        uptime: '4d12h',
        boardName: 'RB4011iGS+',
        version: '7.24.4',
        identity: 'Main-RB4011',
        activePppoeSessions: 42,
        activeHotspotSessions: 3,
        checkedAt: new Date().toISOString()
      };
    },
    async getInterfaceTraffic() {
      return { rxBps: 25_000_000, txBps: 8_500_000 };
    }
  });

  try {
    const r1 = mkRes();
    const r2 = mkRes();
    await Promise.all([
      devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '7' }, query: {} }, r1),
      devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '7' }, query: {} }, r2)
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(routerCalls, 1, 'concurrent requests must deduplicate into 1 RouterOS call');
    assert.equal(r1.body.telemetry.rx_mbps, 25);
    assert.equal(r1.body.telemetry.tx_mbps, 8.5);

    const r3 = mkRes();
    await devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '7' }, query: {} }, r3);
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.body.cached, true);
    assert.equal(routerCalls, 1, 'second call within 4.5s TTL must hit memory cache');
  } finally {
    db.query = origQuery;
    mikrotikService.runtimePool.getRuntime = origGetRuntime;
    cacheService._clearTelemetryMemoryCache();
  }
});

test('GET /api/devices/:id/live-telemetry returns graceful offline fallback when router is unreachable', async () => {
  cacheService._clearTelemetryMemoryCache();
  const origQuery = db.query;
  const origGetRuntime = mikrotikService.runtimePool.getRuntime;

  db.query = async (sql) => {
    if (/FROM router_devices/i.test(sql)) {
      return {
        rows: [{
          id: 9,
          tenant_id: 1,
          router_name: 'Offline-RB',
          host: '10.0.0.9',
          api_port: 8728,
          api_type: 'native_api',
          is_active: true,
          resource_cache_json: { interfaces: [{ name: 'ether1', type: 'ether', running: true }] },
          telemetry_json: { cpuLoad: 9, uptime: '1d2h' }
        }]
      };
    }
    return { rows: [] };
  };
  mikrotikService.runtimePool.getRuntime = async () => {
    throw new Error('ETIMEDOUT');
  };

  try {
    const res = mkRes();
    await devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '9' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.offline, true);
    assert.equal(res.body.telemetry.rx_mbps, 0);
    assert.equal(res.body.telemetry.tx_mbps, 0);
    assert.equal(res.body.telemetry.cpu_load, 9);
  } finally {
    db.query = origQuery;
    mikrotikService.runtimePool.getRuntime = origGetRuntime;
    cacheService._clearTelemetryMemoryCache();
  }
});

test('MikroTik NOC live telemetry panel and anti-spam polling lifecycle are wired in admin-app.js', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  assert.ok(app.includes('id="mkLiveNocPanel"'));
  assert.ok(app.includes('id="mkNocBandwidthCanvas"'));
  assert.ok(app.includes('id="mkNocIfaceSelect"'));
  assert.ok(app.includes('id="mkNocLiveToggle"'));
  assert.ok(app.includes('/live-telemetry'));
  assert.ok(app.includes('stopMikrotikLivePolling()'));
  assert.ok(app.includes('visibilitychange'));
  assert.ok(app.includes('document.hidden'));
});

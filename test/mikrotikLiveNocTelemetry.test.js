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
      return { rxBitsPerSecond: 25_000_000, txBitsPerSecond: 8_500_000 };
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
    assert.equal(res.body.telemetry.rx_mbps, null);
    assert.equal(res.body.telemetry.tx_mbps, null);
    assert.equal(res.body.telemetry.cpu_load, 9);
  } finally {
    db.query = origQuery;
    mikrotikService.runtimePool.getRuntime = origGetRuntime;
    cacheService._clearTelemetryMemoryCache();
  }
});

test('GET /api/devices/:id/live-telemetry computes Mbps from rx-byte/tx-byte delta fallback when monitor-traffic returns 0', async () => {
  cacheService._clearTelemetryMemoryCache();
  const origQuery = db.query;
  const origGetRuntime = mikrotikService.runtimePool.getRuntime;
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  let rxBytes = 10_000_000;
  let txBytes = 2_000_000;

  Date.now = () => fakeNow;
  db.query = async (sql) => {
    if (/FROM router_devices/i.test(sql)) {
      return {
        rows: [{
          id: 12,
          tenant_id: 1,
          router_name: 'Delta-RB',
          host: '10.0.0.12',
          api_port: 8728,
          api_type: 'native_api',
          is_active: true,
          resource_cache_json: { interfaces: [{ name: 'ether2-ISP', type: 'ether', running: true }] },
          telemetry_json: {}
        }]
      };
    }
    return { rows: [] };
  };
  mikrotikService.runtimePool.getRuntime = async () => ({
    async getLiveTelemetrySnapshot() {
      return { cpuLoad: 5, usedMemoryMb: 200, totalMemoryMb: 1000, memoryUsagePercent: 20, uptime: '1d', activePppoeSessions: 10, activeHotspotSessions: 0, checkedAt: new Date(fakeNow).toISOString() };
    },
    async getInterfaceTraffic() {
      return { rxBitsPerSecond: 0, txBitsPerSecond: 0 };
    },
    async _withConnection(_label, fn) {
      return fn({
        write: async () => [{ name: 'ether2-ISP', type: 'ether', running: 'true', 'rx-byte': String(rxBytes), 'tx-byte': String(txBytes) }]
      });
    }
  });

  try {
    const first = mkRes();
    await devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '12' }, query: { iface: 'ether2-ISP', force: '1' } }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.telemetry.rx_mbps, 0);

    fakeNow += 5000;
    rxBytes += 6_250_000; // +50 Mbit over 5s = 10 Mbps
    txBytes += 1_250_000; // +10 Mbit over 5s = 2 Mbps
    const second = mkRes();
    await devicesController.getLiveTelemetry({ tenantId: 1, params: { id: '12' }, query: { iface: 'ether2-ISP', force: '1' } }, second);
    assert.equal(second.statusCode, 200);
    assert.equal(second.body.telemetry.rx_mbps, 10);
    assert.equal(second.body.telemetry.tx_mbps, 2);
  } finally {
    Date.now = origNow;
    db.query = origQuery;
    mikrotikService.runtimePool.getRuntime = origGetRuntime;
    cacheService._clearTelemetryMemoryCache();
  }
});

test('MikroTik compact digital live cards and anti-spam polling lifecycle are wired without duplicate graph', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const svc = fs.readFileSync(path.join(__dirname, '..', 'services', 'mikrotikService.js'), 'utf8');
  assert.ok(svc.includes('"=once="'), 'monitor-traffic must use native_api =once= flag');
  assert.ok(!app.includes('id="mkLiveNocPanel"'), 'oversized duplicate NOC panel must be removed');
  assert.ok(!app.includes('id="mkNocBandwidthCanvas"'), 'redundant Chart.js canvas must be removed');
  assert.ok(app.includes('id="mkGlobalLiveToggle"'));
  assert.ok(app.includes('data-router-iface='));
  assert.ok(app.includes('data-mk-rx='));
  assert.ok(app.includes('data-mk-tx='));
  assert.ok(app.includes('/live-telemetry'));
  assert.ok(app.includes('stopMikrotikLivePolling()'));
  assert.ok(app.includes('visibilitychange'));
  assert.ok(app.includes('document.hidden'));
});

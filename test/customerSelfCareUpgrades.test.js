'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || 'test-customer-secret-32chars-minimum!!';

const db = require('../db');
const controller = require('../controllers/customerSelfCareController');

function makeCustomerCookie(sub = '10009', tenantId = 2) {
  const token = controller.issueToken({ sub, type: 'pppoe', name: 'Test User', phone: '01700000000', tenantId });
  return `faz_customer_session=${encodeURIComponent(token)}`;
}

function makeRes() {
  const chunks = [];
  const res = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    body: null,
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(obj) { this.headersSent = true; this.body = obj; return this; },
    write(buf) { chunks.push(Buffer.from(buf)); return true; },
    end(buf) {
      if (buf) chunks.push(Buffer.from(buf));
      this.headersSent = true;
      this.rawBody = Buffer.concat(chunks);
      return this;
    }
  };
  return res;
}

test('classifySignalHealth classifies rxPowerDbm bands accurately', () => {
  const { classifySignalHealth } = controller._testHelpers;
  assert.equal(classifySignalHealth(null), 'unknown');
  assert.equal(classifySignalHealth(-20.5), 'good');
  assert.equal(classifySignalHealth(-25.0), 'good');
  assert.equal(classifySignalHealth(-26.5), 'warning');
  assert.equal(classifySignalHealth(-28.0), 'warning');
  assert.equal(classifySignalHealth(-28.1), 'critical');
});

test('GET /api/customer/onu scopes by tenant_id and handles unlinked vs linked ONU', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  const seenSql = [];
  t.mock.method(db, 'query', async (sql) => {
    seenSql.push(sql);
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF', router_mac: null, caller_id: null }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res = makeRes();
  await controller.getOnuStatus(req, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, linked: false });
  assert.ok(seenSql.some((s) => /FROM customers WHERE tenant_id=\$2/.test(s)));
  assert.ok(seenSql.some((s) => /FROM olt_onu_inventory o/.test(s) && /o\.tenant_id=\$1/.test(s)));

  // Now linked ONU
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF' }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return {
        rows: [{
          olt_device_id: 11,
          onu_id: 'EPON0/1:5',
          pon_port: 'EPON0/1',
          onu_mac: 'AA:BB:CC:DD:EE:FF',
          status: 'online',
          rx_power_dbm: -22.4,
          tx_power_dbm: 2.1,
          observed_at: '2026-12-26T04:00:00Z'
        }]
      };
    }
    return { rows: [] };
  });
  const res2 = makeRes();
  await controller.getOnuStatus(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.linked, true);
  assert.equal(res2.body.signalHealth, 'good');
  assert.equal(res2.body.rxPowerDbm, -22.4);
  assert.equal(res2.body.canReboot, true);
  assert.equal(res2.body.canReset, true);
});

test('POST /api/customer/onu/reboot and /reset ignore forged body IDs (zero IDOR) and enforce 120s cooldown', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  const called = [];
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF' }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return { rows: [{ olt_device_id: 11, onu_id: 'EPON0/1:5' }] };
    }
    return { rows: [] };
  });

  controller._testHelpers.setHardwareDeps({
    loadOltDevice: async (id, tid) => ({ id, tenantId: tid, host: '10.200.11.2' }),
    coordinator: { run: async (_d, _o, fn) => fn(null) },
    vsolCli: {
      instantRebootOnu: async (d, onuId) => { called.push({ op: 'reboot', d: d.id, onuId }); return { ok: true }; },
      resetOnu: async (d, onuId) => { called.push({ op: 'reset', d: d.id, onuId }); return { ok: true }; }
    },
    audit: async () => {}
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  // Forged oltDeviceId=999, onuId='EPON0/4:99' in req.body must be ignored
  const reqReboot = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, body: { oltDeviceId: 999, onuId: 'EPON0/4:99' } };
  const res1 = makeRes();
  await controller.rebootCustomerOnu(reqReboot, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.cooldownSec, 120);
  assert.deepEqual(called[0], { op: 'reboot', d: 11, onuId: 'EPON0/1:5' });

  // Second reboot within 120s -> 429
  const res2 = makeRes();
  await controller.rebootCustomerOnu(reqReboot, res2);
  assert.equal(res2.statusCode, 429);
  assert.ok(res2.body.retryAfterSec >= 1);

  // Reset succeeds once, then 429
  const res3 = makeRes();
  await controller.resetCustomerOnu(reqReboot, res3);
  assert.equal(res3.statusCode, 200);
  assert.deepEqual(called[1], { op: 'reset', d: 11, onuId: 'EPON0/1:5' });

  const res4 = makeRes();
  await controller.resetCustomerOnu(reqReboot, res4);
  assert.equal(res4.statusCode, 429);
});

test('POST /api/customer/pppoe/refresh kicks session and enforces 60s cooldown', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009', router_device_id: 3 }]
  }));
  let kickedUser = null;
  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getMikroTikService: async () => ({
        kickActiveUser: async (u) => { kickedUser = u; return { kicked: true, count: 1 }; }
      })
    },
    audit: async () => {}
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res1 = makeRes();
  await controller.refreshPppoeSession(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.kicked, true);
  assert.equal(kickedUser, '10009');

  const res2 = makeRes();
  await controller.refreshPppoeSession(req, res2);
  assert.equal(res2.statusCode, 429);
  assert.ok(res2.body.retryAfterSec >= 1);
});

test('GET /api/customer/live-speed returns Mbps online and falls back gracefully on timeout', async (t) => {
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009' }]
  }));
  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getPppoeLiveTraffic: async () => ({ txBitsPerSecond: 15_500_000, rxBitsPerSecond: 3_250_000 })
    }
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res1 = makeRes();
  await controller.getLiveSpeed(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.online, true);
  assert.equal(res1.body.downloadMbps, 15.5);
  assert.equal(res1.body.uploadMbps, 3.25);

  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getPppoeLiveTraffic: async () => { throw new Error('Router timeout'); }
    }
  });
  const res2 = makeRes();
  await controller.getLiveSpeed(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.online, false);
  assert.equal(res2.body.downloadMbps, 0);
});

test('Speed test ping, clamped download size, upload byte count and 413 cap', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009' }]
  }));

  // Ping
  const pingRes = makeRes();
  await controller.speedtestPing({ headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 }, pingRes);
  assert.equal(pingRes.statusCode, 200);
  assert.equal(pingRes.body.ok, true);

  // Download clamps 99MB -> 5MB
  const dlRes = makeRes();
  await controller.speedtestDownload(
    { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, query: { bytes: String(99 * 1024 * 1024) } },
    dlRes
  );
  assert.equal(dlRes.headers['content-length'], String(5 * 1024 * 1024));
  assert.equal(dlRes.rawBody.length, 5 * 1024 * 1024);

  // Second download within 15s -> 429
  const dlRes2 = makeRes();
  await controller.speedtestDownload(
    { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, query: {} },
    dlRes2
  );
  assert.equal(dlRes2.statusCode, 429);

  // Upload stream count
  const upReq = new EventEmitter();
  upReq.headers = { cookie: makeCustomerCookie('10009', 2) };
  upReq.tenantId = 2;
  const upRes = makeRes();
  const pUp = controller.speedtestUpload(upReq, upRes);
  setImmediate(() => {
    upReq.emit('data', Buffer.alloc(1024));
    upReq.emit('data', Buffer.alloc(2048));
    upReq.emit('end');
  });
  await pUp;
  assert.equal(upRes.statusCode, 200);
  assert.equal(upRes.body.receivedBytes, 3072);

  // Upload > 3MB -> 413
  const bigRes = makeRes();
  await controller.speedtestUpload(
    { headers: { cookie: makeCustomerCookie('10009', 2), 'content-length': String(4 * 1024 * 1024) }, tenantId: 2 },
    bigRes
  );
  assert.equal(bigRes.statusCode, 413);
});

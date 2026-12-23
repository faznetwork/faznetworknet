'use strict';

// POST /api/olt/:id/test — when the OLT host is a private LAN IP (10.x,
// 172.16-31.x, 192.168.x), Render cannot reach it, so probing always fails
// with "OLT probe timed out after 8000ms." and leaves a stale red error on
// the OLT card. The test must instead report whether the RouterOS collector
// push is delivering telemetry. No live DB, no live OLT, no real probe.

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const oltService = require('../services/olt');
const oltController = require('../controllers/oltController');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function req(params = {}) {
  return { tenantId:42, params, body: {}, query: {}, headers: {}, ip: '127.0.0.1', session: { adminUser: 'tester' } };
}

const DEVICE_ROW = {
  id: 11,
  tenantId:42, deviceType: 'olt',
  name: 'V-SOL-V1601E04-DP',
  vendor: 'V-SOL',
  model: 'V1601E04-DP',
  managementIp: '172.21.21.2',
  managementPort: null,
  managementUsername: null,
  hasManagementPassword: false,
  encryptedManagementPassword: null,
  snmpVersion: 'v2c',
  snmpPort: 161,
  snmpCommunityEncrypted: null,
  hasSnmpCommunity: false,
  technology: 'epon',
  oidOverrides: {},
  lastSeenAt: null,
  lastTestAt: null,
  lastTestStatus: 'failed',
  lastTestMessage: 'OLT probe timed out after 8000ms.'
};

function inventoryRows(agesMs) {
  const now = Date.now();
  return agesMs.map((age, i) => ({
    id: 300 + i,
    oltDeviceId: 11,
    onuId: 'EPON0/29:' + (28 + i),
    ponPort: 'EPON0/29',
    onuMac: 'A0:94:6A:0A:5C:8' + i,
    onuSerial: null,
    status: 'online',
    rxPowerDbm: -20.5,
    txPowerDbm: 1.2,
    learnedMacs: [],
    observedAt: new Date(now - age),
    receivedAt: new Date(now - age)
  }));
}

// Stub the DB and the probe. testDevice must NOT be called for a private
// LAN IP — the stub throws if it is.
function installStub(t, { device = DEVICE_ROW, inventory = [] } = {}) {
  const calls = [];
  const testCalls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("WHERE id=$1 AND device_type='olt'")) return { rows: [device] };
    if (sql.includes('DISTINCT ON (onu_id)')) return { rows: inventory };
    return { rows: [], rowCount: 1 };
  });
  t.mock.method(oltService, 'testDevice', async (...args) => {
    testCalls.push(args);
    throw new Error('testDevice must not be called for a private LAN IP');
  });
  return { calls, testCalls };
}

test('private LAN IP with recent collector telemetry reports live push, never probes', async (t) => {
  const { calls, testCalls } = installStub(t, { inventory: inventoryRows([2 * 60 * 1000, 3 * 60 * 1000]) });
  const res = mockRes();
  await oltController.testOlt(req({ id: '11' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.reachable, true);
  assert.equal(res.payload.collectorPush, true);
  assert.equal(res.payload.onuCount, 2);
  assert.equal(res.payload.ponPortsDetected, 1);
  assert.equal(res.payload.error, null);
  assert.ok(res.payload.lastSeenAt, 'must report the last-seen timestamp');
  assert.equal(testCalls.length, 0, 'must not probe a private LAN IP');
  const lastTest = calls.find((c) => c.sql.includes('UPDATE network_devices SET last_test_at'));
  assert.ok(lastTest, 'must record the test result on the device');
  assert.equal(lastTest.params[1], 'ok');
  assert.equal(lastTest.params[2], 'Receiving live RouterOS collector telemetry');
});

test('private LAN IP with stale collector telemetry reports the last-seen time', async (t) => {
  const { calls, testCalls } = installStub(t, { inventory: inventoryRows([60 * 60 * 1000]) });
  const res = mockRes();
  await oltController.testOlt(req({ id: '11' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.reachable, false);
  assert.equal(res.payload.collectorPush, true);
  assert.equal(res.payload.onuCount, 1);
  assert.match(res.payload.error, /No recent collector telemetry/);
  assert.match(res.payload.error, /last seen/);
  assert.ok(res.payload.lastSeenAt, 'must report the last-seen timestamp');
  assert.equal(testCalls.length, 0, 'must not probe a private LAN IP');
  const lastTest = calls.find((c) => c.sql.includes('UPDATE network_devices SET last_test_at'));
  assert.ok(lastTest, 'must record the test result on the device');
  assert.equal(lastTest.params[1], 'failed');
});

test('private LAN IP with no telemetry yet reports that none was received', async (t) => {
  const { testCalls } = installStub(t, { inventory: [] });
  const res = mockRes();
  await oltController.testOlt(req({ id: '11' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.error, 'No collector telemetry received yet');
  assert.equal(res.payload.lastSeenAt, null);
  assert.equal(res.payload.onuCount, 0);
  assert.equal(testCalls.length, 0, 'must not probe a private LAN IP');
});

test('public IP still probes through testDevice', async (t) => {
  const publicDevice = { ...DEVICE_ROW, managementIp: '192.0.2.10' };
  const calls = [];
  const testCalls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("WHERE id=$1 AND device_type='olt'")) return { rows: [publicDevice] };
    return { rows: [], rowCount: 1 };
  });
  t.mock.method(oltService, 'testDevice', async (...args) => {
    testCalls.push(args);
    return { reachable: true, verified: true, authOk: true, ponPortsDetected: 2, onuCount: 5 };
  });
  const res = mockRes();
  await oltController.testOlt(req({ id: '11' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.reachable, true);
  assert.equal(res.payload.onuCount, 5);
  assert.equal(res.payload.ponPortsDetected, 2);
  assert.equal(res.payload.collectorPush, undefined);
  assert.equal(testCalls.length, 1, 'must probe a public IP');
});

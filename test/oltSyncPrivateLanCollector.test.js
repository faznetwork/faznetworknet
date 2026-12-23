'use strict';

// POST /api/olt/:id/sync and GET /api/olt/:id/auto-match for a private-LAN
// OLT (172.21.21.2:161) fed by the RouterOS collector must never attempt a
// direct SNMP walk from the cloud (that returned 503 "SNMP walk timed out").

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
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

function install(t, { host = '172.21.21.2', inventory, lastSeenAt = null }) {
  const calls = [];
  let walked = 0;
  t.mock.method(oltService, 'pollDevice', async () => { walked += 1; return { __timeout: true, error: 'SNMP walk timed out after 15000ms' }; });
  t.mock.method(mikrotikService, 'getActiveSessionsSafe', async () => ({ sessions: [] }));
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM network_devices WHERE id=$1 AND device_type='olt'")) {
      return { rows: [{ id: 7, tenantId: 42, name: 'V-SOL', managementIp: host, snmpPort: 161, lastSeenAt }] };
    }
    if (sql.includes('FROM olt_onu_inventory')) return { rows: inventory };
    if (sql.includes('WHERE tenant_id=$1 AND ($2::text IS NULL')) return { rows: [] };
    return { rows: [] };
  });
  return { calls, walks: () => walked };
}

const INVENTORY = [1, 2, 3].map((n) => ({
  onuId: 'EPON0/1:' + n, onuMac: '4C:46:D1:B8:6A:5' + n, onuSerial: null, ponPort: 'EPON0/1',
  status: 'online', rxPowerDbm: '-20.5', txPowerDbm: '1.2', learnedMacs: [], observedAt: new Date().toISOString()
}));

for (const host of ['172.21.21.2', '10.1.2.3', '192.168.1.5', '172.16.0.9', '172.31.255.1']) {
  test('sync of private-LAN collector OLT ' + host + ' returns 200 without SNMP walk', async (t) => {
    const ctx = install(t, { host, inventory: INVENTORY });
    const res = mockRes();
    await oltController.syncOlt({ tenantId:42, params: { id: '7' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.counts.onus, 3);
    assert.equal(ctx.walks(), 0);
    const lastTest = ctx.calls.find((c) => c.sql.includes('UPDATE network_devices SET last_test_at'));
    assert.equal(lastTest, undefined, 'cached rows cannot pass a live test');
    assert.equal(res.payload.cached, true);
  });
}

test('sync of private-LAN OLT with no telemetry returns 409, not an SNMP 503', async (t) => {
  const ctx = install(t, { inventory: [] });
  const res = mockRes();
  await oltController.syncOlt({ tenantId:42, params: { id: '7' } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(ctx.walks(), 0);
});

test('sync of a public OLT still uses the SNMP poll', async (t) => {
  const ctx = install(t, { host: '8.8.8.8', inventory: [] });
  const res = mockRes();
  await oltController.syncOlt({ tenantId:42, params: { id: '7' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(ctx.walks(), 1);
});

test('auto-match on collector-pushed ONUs returns 200 without SNMP walk', async (t) => {
  const ctx = install(t, { inventory: INVENTORY });
  const res = mockRes();
  await oltController.autoMatch({ tenantId: 42, params: { id: '7' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.counts.unmatched, 3);
  assert.equal(ctx.walks(), 0);
});

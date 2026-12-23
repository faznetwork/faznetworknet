'use strict';

// Verifies that OLT Management, ONT Information, and Fiber Topology are three
// distinct, non-overlapping views backed by live APIs (ponSummary, enriched
// inventory with customer/splitter/signalHealth, and PATCH splitter label).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const oltController = require('../controllers/oltController');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('oltStatus includes per-PON-port summary counts for OLT Management cards', async (t) => {
  const now = new Date();
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes("FROM network_devices") && sql.includes("device_type='olt'")) {
      return { rows: [{ id: 11, tenantId: 1, name: 'V-SOL', vendor: 'VSOL', model: 'V1600D4', managementIp: '172.21.21.2', technology: 'epon', lastSeenAt: now }] };
    }
    if (sql.includes('FROM olt_onu_inventory')) {
      return {
        rows: [
          { oltDeviceId: 11, onuId: 'EPON0/1:1', ponPort: 'EPON0/1', onuMac: 'aa:bb:cc:dd:ee:01', status: 'online', observedAt: now, receivedAt: now },
          { oltDeviceId: 11, onuId: 'EPON0/1:2', ponPort: 'EPON0/1', onuMac: 'aa:bb:cc:dd:ee:02', status: 'offline', observedAt: now, receivedAt: now },
          { oltDeviceId: 11, onuId: 'EPON0/2:1', ponPort: 'EPON0/2', onuMac: 'aa:bb:cc:dd:ee:03', status: 'online', observedAt: now, receivedAt: now }
        ]
      };
    }
    return { rows: [] };
  });

  const res = mockRes();
  await oltController.oltStatus({ tenantId: 1 }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload.devices[0].ponSummary, [
    { ponPort: 'EPON0/1', total: 2, online: 1, offline: 1, los: 0 },
    { ponPort: 'EPON0/2', total: 1, online: 1, offline: 0, los: 0 }
  ]);
});

test('oltInventory enriches ONUs with bound customer, signalHealth, and splitterLabel', async (t) => {
  const now = new Date();
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes("FROM network_devices") && sql.includes("device_type='olt'")) {
      return { rows: [{ id: 11, tenantId: 1, name: 'V-SOL', vendor: 'VSOL', model: 'V1600D4', managementIp: '172.21.21.2', technology: 'epon' }] };
    }
    if (sql.includes('FROM olt_onu_inventory WHERE olt_device_id=$1')) {
      return {
        rows: [
          { id: 1, oltDeviceId: 11, onuId: 'EPON0/1:1', ponPort: 'EPON0/1', onuMac: 'a2:3e:02:26:ed:40', status: 'online', rxPowerDbm: -19.5, txPowerDbm: 2.1, learnedMacs: [], observedAt: now, receivedAt: now, opticalObservedAt: now, splitterLabel: 'TJ-01 (1:8)' },
          { id: 2, oltDeviceId: 11, onuId: 'EPON0/1:2', ponPort: 'EPON0/1', onuMac: '4c:f9:a6:48:2d:5d', status: 'online', rxPowerDbm: -24.5, txPowerDbm: 1.9, learnedMacs: [], observedAt: now, receivedAt: now, opticalObservedAt: now, splitterLabel: null }
        ]
      };
    }
    if (sql.includes('FROM customers')) {
      return {
        rows: [
          { id: 42, username: 'shafikul404', fullName: 'Shafikul Islam', phone: '01700000000', onuMac: 'A2:3E:02:26:ED:40', fiberBox: 'OLD-BOX' }
        ]
      };
    }
    return { rows: [] };
  });

  const res = mockRes();
  await oltController.oltInventory({ tenantId: 1, params: { id: '11' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.onus.length, 2);
  assert.equal(res.payload.onus[0].customer.username, 'shafikul404');
  assert.equal(res.payload.onus[0].splitterLabel, 'TJ-01 (1:8)');
  assert.equal(res.payload.onus[0].signalHealth.label, 'Good');
  assert.equal(res.payload.onus[1].customer, null);
  assert.equal(res.payload.onus[1].signalHealth.label, 'Warning');
});

test('updateOnuSplitter updates or clears splitter_label and handles invalid/missing IDs', async (t) => {
  t.mock.method(db, 'query', async (sql, params) => {
    if (params[0] === 999) return { rows: [] };
    return { rows: [{ id: params[0], onuId: 'EPON0/1:1', splitterLabel: params[1] }] };
  });

  const bad = mockRes();
  await oltController.updateOnuSplitter({ params: { id: 'abc' }, body: { splitterLabel: 'TJ-01' } }, bad);
  assert.equal(bad.statusCode, 400);

  const missing = mockRes();
  await oltController.updateOnuSplitter({ params: { id: '999' }, body: { splitterLabel: 'TJ-01' } }, missing);
  assert.equal(missing.statusCode, 404);

  const ok = mockRes();
  await oltController.updateOnuSplitter({ params: { id: '1' }, body: { splitterLabel: 'TJ-01 (1:8)' } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.payload.onu.splitterLabel, 'TJ-01 (1:8)');

  const cleared = mockRes();
  await oltController.updateOnuSplitter({ params: { id: '1' }, body: { splitterLabel: '   ' } }, cleared);
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.payload.onu.splitterLabel, null);
});

test('admin.ejs separates OLT Management, ONT Information, and Fiber Topology into distinct views', () => {
  const adminEjs = (fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8') + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(adminEjs, /async function renderOntInformationView\(dynamic\)/);
  assert.match(adminEjs, /async function renderFiberTopologyView\(dynamic\)/);
  assert.doesNotMatch(adminEjs, /id="oltManagementView"/);
  assert.match(adminEjs, /getElementById\('oltDetailPanel'\)/);
  assert.match(adminEjs, /id="oltCreateWrap"/);
  assert.match(adminEjs, /id="ontInformationView"/);
  assert.match(adminEjs, /id="fiberTopologyView"/);
  for (const id of ['ontFilterOlt', 'ontFilterPon', 'ontFilterStatus', 'ontFilterHealth', 'ontSearch', 'ontTableBody']) {
    assert.ok(adminEjs.includes('id="' + id + '"'), 'ONT Information missing #' + id);
  }
  assert.match(adminEjs, /oltPonSummary-/);
  assert.match(adminEjs, /\/api\/olt\/inventory\/.*\/splitter/);
});

test('PPPoE Add Customer form is decluttered: keeps practical fields + dynamic OLT & splitter suggestions, omits premature ONU/MAC fields', () => {
  const adminEjs = (fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8') + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  for (const id of [
    'nidNumber',
    'alternativePhone',
    'installationAddress',
    'subZone',
    'customerZoneSelect',
    'customerOltDevice',
    'fiberBox',
    'splitterBoxSuggestions',
    'fiberDropCore',
    'customerRemarks'
  ]) {
    assert.ok(adminEjs.includes('id="' + id + '"'), 'Customer form missing #' + id);
  }
  for (const removedId of ['customerPonSelect', 'oltPonPort', 'customerUnboundOnu', 'onuMac', 'routerMac', 'onuSerial']) {
    assert.ok(!adminEjs.includes('id="' + removedId + '"'), 'Add Customer form must not include premature field #' + removedId);
  }
  assert.match(adminEjs, /async function loadCustomerNetworkOptions/);
  // Backend still preserves optional routerMac / onuSerial compatibility.
  const customerController = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'customerController.js'), 'utf8');
  assert.match(customerController, /routerMac: clean\(body\.routerMac \|\| body\.router_mac, 100\)/);
});

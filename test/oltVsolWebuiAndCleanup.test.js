'use strict';

// Tests for:
//  1. V-SOL Web UI OPM Diag + MAC Address Table reader (services/olt/vsolWebui.js)
//  2. Stale/duplicate ONU cleanup & customer Bind migration on sync-telemetry / Sync ONUs
//  3. Private-LAN Sync ONUs merging Web UI RX dBm + downstream learned MACs for Auto-Match
//  4. Customer 360 /api/olt/customers/:id/telemetry with alphanumeric username & fresher RX dBm

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const oltService = require('../services/olt');
const vsolWebui = require('../services/olt/vsolWebui');
const oltController = require('../controllers/oltController');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

const SAMPLE_OPM_HTML = `
<html><body>
<form method=post action="onuopmdiag.html">
<select name="select"><option value="1">PON1</option><option value="2">PON2</option><option value="255">All</option></select>
<table border="1">
  <tr>
    <td class='hd'>ONU ID</td><td class='hd'>MAC Address</td><td class='hd'>Description</td>
    <td class='hd'>Distance(m)</td><td class='hd'>Temperature</td><td class='hd'>Supply Voltage</td>
    <td class='hd'>TX Bias Current</td><td class='hd'>TX Power(dBm)</td><td class='hd'>RX Power(dBm)</td>
  </tr>
  <tr><td class='hd'>EPON0/1:1</td><td>A2:3E:02:26:ED:40</td><td>10003</td><td>1138</td><td>34.00</td><td>3.30</td><td>16.00</td><td>2.24</td><td>-19.59</td></tr>
  <tr><td class='hd'>EPON0/1:2</td><td>4C:F9:A6:48:2D:5D</td><td></td><td>454</td><td>39.00</td><td>3.28</td><td>8.00</td><td>N/A</td><td>N/A</td></tr>
</table>
</form>
<script>SessionKey.value = 'abc12';</script>
</body></html>`;

const SAMPLE_MAC_HTML = `
<html><body>
<form method=post action="macinfo.html">
<select name="macport"><option value="0">ALL</option><option value="1">GE0/1</option><option value="9">EPON0/1</option></select>
<table border="1">
  <tr><td>VLAN ID</td><td>MAC Address</td><td>Type</td><td>Port ID</td></tr>
  <tr><td>500</td><td>30:68:93:10:4F:7A</td><td>Dynamic</td><td>GE0/6</td></tr>
  <tr><td>500</td><td>A2:4F:B2:00:A2:A0</td><td>Dynamic</td><td>EPON0/1</td></tr>
  <tr><td>500</td><td>B0:19:21:13:E3:9B</td><td>Dynamic</td><td>EPON0/1:1</td></tr>
  <tr><td>500</td><td>BC:E0:01:7C:CC:0B</td><td>Dynamic</td><td>EPON0/1:2</td></tr>
  <tr><td>500</td><td>AA:BB:CC:DD:EE:FF</td><td>Static</td><td>EPON0/1:1</td></tr>
</table>
</form>
<script>SessionKey.value = 'xyz99';</script>
</body></html>`;

test('webuiTarget resolves oid_overrides.webuiUrl, structured host/port, and per-tenant fallback; the global env var is ignored', () => {
  const prev = process.env.OLT_WEBUI_URL;
  try {
    delete process.env.OLT_WEBUI_URL;
    assert.deepEqual(
      vsolWebui.webuiTarget({ oid_overrides: { webuiUrl: 'https://103.54.37.182:1101' } }),
      { scheme: 'https', host: '103.54.37.182', port: 1101 }
    );
    assert.deepEqual(
      vsolWebui.webuiTarget({ oidOverrides: { webuiHost: '103.54.37.182', webuiPort: 1101 } }),
      { scheme: 'https', host: '103.54.37.182', port: 1101 }
    );
    assert.equal(vsolWebui.webuiTarget({ oid_overrides: {} }), null);

    // The tenant's own setting is the fallback when the device has none.
    assert.deepEqual(
      vsolWebui.webuiTarget({ oid_overrides: {} }, { tenantWebuiUrl: 'https://103.54.37.182:1101' }),
      { scheme: 'https', host: '103.54.37.182', port: 1101 }
    );
    // A per-device URL still beats the tenant setting.
    assert.deepEqual(
      vsolWebui.webuiTarget({ oid_overrides: { webuiUrl: 'https://192.0.2.10:8443' } }, { tenantWebuiUrl: 'https://103.54.37.182:1101' }),
      { scheme: 'https', host: '192.0.2.10', port: 8443 }
    );

    // P1-15: a global OLT_WEBUI_URL must never point a tenant's refresh at
    // another tenant's OLT Web UI.
    process.env.OLT_WEBUI_URL = 'https://103.54.37.182:1101';
    assert.equal(vsolWebui.webuiTarget({ oid_overrides: {} }), null);
    assert.equal(vsolWebui.webuiTarget({ oid_overrides: {} }, { tenantWebuiUrl: '' }), null);
  } finally {
    if (prev === undefined) delete process.env.OLT_WEBUI_URL;
    else process.env.OLT_WEBUI_URL = prev;
  }
});

test('parseOpmRows parses live RX/TX dBm and leaves N/A as null', () => {
  const rows = vsolWebui.parseOpmRows(SAMPLE_OPM_HTML);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    onuId: 'EPON0/1:1',
    ponPort: 'EPON0/1',
    onuMac: 'a2:3e:02:26:ed:40',
    description: '10003',
    distanceM: 1138,
    temperatureC: 34,
    voltageV: 3.3,
    biasMa: 16,
    rxPowerDbm: -19.59,
    txPowerDbm: 2.24
  });
  assert.equal(rows[1].onuId, 'EPON0/1:2');
  assert.equal(rows[1].rxPowerDbm, null);
  assert.equal(rows[1].txPowerDbm, null);
});

test('parseMacRows extracts only dynamic ONU-learned MACs and ignores uplinks', () => {
  const rows = vsolWebui.parseMacRows(SAMPLE_MAC_HTML);
  assert.equal(rows.length, 2);
  const grouped = vsolWebui.learnedMacsByOnu(rows);
  assert.deepEqual(grouped.get('EPON0/1:1'), ['b0:19:21:13:e3:9b']);
  assert.deepEqual(grouped.get('EPON0/1:2'), ['bc:e0:01:7c:cc:0b']);
});

test('fetchWebuiTelemetry logs in, reads OPM Diag + MAC table, and attaches learned clientMacs', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, body });
      if (req.url === '/action/main.html' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=test123; Path=/' });
        return res.end('<html><body>Welcome to OLT Management</body></html>');
      }
      if (req.url === '/action/onuopmdiag.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(SAMPLE_OPM_HTML);
      }
      if (req.url === '/action/macinfo.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(SAMPLE_MAC_HTML);
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const result = await vsolWebui.fetchWebuiTelemetry({
      management_username: 'rabbi',
      management_password: 'secret',
      oid_overrides: { webuiUrl: `http://127.0.0.1:${port}` }
    }, { timeoutMs: 5000 });
    assert.equal(result.readings.length, 2);
    assert.equal(result.readings[0].rxPowerDbm, -19.59);
    assert.equal(result.readings[0].status, 'online');
    assert.deepEqual(result.readings[0].raw.clientMacs, ['b0:19:21:13:e3:9b']);
    assert.equal(result.readings[1].rxPowerDbm, null);
    assert.equal(result.readings[1].status, 'unknown');
    assert.deepEqual(result.readings[1].raw.clientMacs, ['bc:e0:01:7c:cc:0b']);
    assert.ok(seen.some((r) => r.url === '/action/onuopmdiag.html' && r.body.includes('SessionKey=abc12')));
    assert.ok(seen.some((r) => r.url === '/action/macinfo.html' && r.body.includes('SessionKey=xyz99')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('dedupeInventoryByMac drops stale ghost onuId rows sharing a MAC', () => {
  const older = new Date('2026-12-08T10:00:00Z');
  const newer = new Date('2026-12-09T10:00:00Z');
  const deduped = oltController.dedupeInventoryByMac([
    { onuId: 'EPON0/29:28', onuMac: 'a0:94:6a:0a:5c:8e', receivedAt: older },
    { onuId: 'EPON0/1:29', onuMac: 'A0:94:6A:0A:5C:8E', receivedAt: newer },
    { onuId: 'EPON0/1:1', onuMac: 'a2:3e:02:26:ed:40', receivedAt: newer }
  ]);
  assert.deepEqual(deduped.map((r) => r.onuId), ['EPON0/1:29', 'EPON0/1:1']);
});

test('pruneStaleInventory migrates customer bindings and removes stale ghost rows', async (t) => {
  const queries = [];
  t.mock.method(db, 'query', async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('UPDATE customers c SET olt_pon_port')) return { rows: [], rowCount: 1 };
    if (sql.includes('DELETE FROM olt_onu_inventory')) return { rows: [], rowCount: 29 };
    return { rows: [], rowCount: 0 };
  });
  const summary = await oltController.pruneStaleInventory(11, [
    { onuId: 'EPON0/1:1', onuMac: 'a2:3e:02:26:ed:40' },
    { onuId: 'EPON0/1:2', onuMac: '4c:f9:a6:48:2d:5d' }
  ], { full: true });
  assert.deepEqual(summary, { migrated: 1, removed: 29 });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].params[2], true, 'full-snapshot prune passes full=true');
});

test('syncOlt on private-LAN OLT with webuiUrl merges Web UI RX + learned MACs and matches via PPPoE caller-id', async (t) => {
  let snmpWalks = 0;
  const customerUpdates = [];
  const inventoryState = new Map([
    ['EPON0/1:1', {
      id: 1, oltDeviceId: 11, onuId: 'EPON0/1:1', ponPort: 'EPON0/1',
      onuMac: 'a2:3e:02:26:ed:40', onuSerial: null, status: 'online',
      rxPowerDbm: null, txPowerDbm: null, learnedMacs: [],
      observedAt: new Date().toISOString(), receivedAt: new Date().toISOString(), opticalObservedAt: null
    }]
  ]);

  t.mock.method(oltService, 'pollDevice', async () => { snmpWalks += 1; throw new Error('must not SNMP poll private LAN'); });
  t.mock.method(vsolWebui, 'fetchWebuiTelemetry', async () => ({
    readings: [{
      onuId: 'EPON0/1:1', onuMac: 'a2:3e:02:26:ed:40', ponPort: 'EPON0/1',
      status: 'online', rxPowerDbm: -19.59, txPowerDbm: 2.24,
      observedAt: new Date().toISOString(), sourceAgent: vsolWebui.SOURCE_AGENT,
      raw: { clientMacs: ['b0:19:21:13:e3:9b'] }
    }],
    macRows: [{ mac: 'b0:19:21:13:e3:9b', onuId: 'EPON0/1:1', ponPort: 'EPON0/1' }],
    ponPages: 1,
    macPages: 1,
    notes: []
  }));
  t.mock.method(mikrotikService, 'getActiveSessionsSafe', async () => ({
    sessions: [{ username: 'shafikul404', callerId: 'B0:19:21:13:E3:9B' }]
  }));
  const hadGetMikroTikService = Object.prototype.hasOwnProperty.call(mikrotikService, 'getMikroTikService');
  const origGetMikroTikService = mikrotikService.getMikroTikService;
  mikrotikService.getMikroTikService = async () => ({
    getActiveSessionsSafe: async () => ({
      sessions: [{ username: 'shafikul404', callerId: 'B0:19:21:13:E3:9B' }]
    })
  });
  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes("FROM network_devices") && sql.includes("device_type='olt'")) {
      return {
        rows: [{
          id: 11, tenantId: 42, routerId: 1, name: 'V-SOL-V1601E04-DP', vendor: 'VSOL', technology: 'epon',
          managementIp: '172.21.21.2', managementPort: 161,
          managementUsername: 'rabbi', encryptedManagementPassword: null,
          oidOverrides: { webuiUrl: 'https://103.54.37.182:1101' },
          lastSeenAt: new Date().toISOString()
        }]
      };
    }
    if (sql.includes('INSERT INTO olt_onu_inventory')) {
      const [devId, onuId, ponPort, onuMac, onuSerial, status, rx, tx, learnedJson, obs] = params;
      inventoryState.set(onuId, {
        id: 1, oltDeviceId: devId, onuId, ponPort, onuMac, onuSerial, status,
        rxPowerDbm: rx, txPowerDbm: tx, learnedMacs: JSON.parse(learnedJson),
        observedAt: obs, receivedAt: new Date().toISOString(), opticalObservedAt: rx !== null ? obs : null
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM olt_onu_inventory WHERE olt_device_id=$1')) {
      return { rows: [...inventoryState.values()] };
    }
    if (sql.includes('FROM customers')) {
      return {
        rows: [{
          id: 42, username: 'shafikul404', fullName: 'Shafikul', phone: '01700000000',
          routerMac: null, onuMac: null, onuSerial: null, oltPonPort: null
        }]
      };
    }
    if (sql.includes('UPDATE customers AS c SET')) {
      customerUpdates.push(params);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  try {
    const res = mockRes();
    await oltController.syncOlt({ tenantId: 42, params: { id: '11' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.webui.ok, true);
    assert.equal(res.payload.webui.withRx, 1);
    assert.equal(res.payload.matched, 1, 'customer matched automatically via Web UI learned MAC == PPPoE caller-id');
    assert.equal(snmpWalks, 0);
    assert.equal(customerUpdates.length, 1);
    assert.equal(customerUpdates[0][0], 42);
  } finally {
    if (hadGetMikroTikService) mikrotikService.getMikroTikService = origGetMikroTikService;
    else delete mikrotikService.getMikroTikService;
  }
  assert.equal(customerUpdates[0][4], -19.59);
});

test('customerTelemetry accepts alphanumeric username shafikul404 and returns fresher Web UI RX dBm', async (t) => {
  const older = new Date(Date.now() - 20 * 60 * 1000);
  const newer = new Date(Date.now() - 60 * 1000);
  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes('FROM customers WHERE (id=$1 OR LOWER(username)=LOWER($2))')) {
      assert.equal(params[0], null);
      assert.equal(params[1], 'shafikul404');
      return {
        rows: [{
          id: 42, username: 'shafikul404', onuMac: 'a2:3e:02:26:ed:40',
          onuSerial: null, oltPonPort: 'EPON0/1',
          rxPowerDbm: null, observedAt: older, sourceDeviceId: 11
        }]
      };
    }
    if (sql.includes('FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2')) {
      return {
        rows: [{
          id: 1, oltDeviceId: 11, onuId: 'EPON0/1:1', ponPort: 'EPON0/1',
          onuMac: 'a2:3e:02:26:ed:40', onuSerial: null, status: 'online',
          rxPowerDbm: -19.59, txPowerDbm: 2.24, learnedMacs: ['b0:19:21:13:e3:9b'],
          observedAt: newer, receivedAt: newer, opticalObservedAt: newer
        }]
      };
    }
    if (sql.includes('SELECT name FROM network_devices WHERE id=$1')) {
      return { rows: [{ name: 'V-SOL-V1601E04-DP' }] };
    }
    return { rows: [] };
  });

  const res = mockRes();
  await oltController.customerTelemetry({ tenantId: 1, params: { id: 'shafikul404' }, query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.rxPowerDbm, -19.59);
  assert.equal(res.payload.txPowerDbm, 2.24);
  assert.equal(res.payload.onuId, 'EPON0/1:1');
  assert.equal(res.payload.deviceName, 'V-SOL-V1601E04-DP');
});

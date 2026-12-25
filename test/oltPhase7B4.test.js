'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const ctl = require('../controllers/oltController');
const observation = require('../services/olt/observation');
const signalHistory = require('../services/olt/signalHistory');
const vsolCli = require('../services/olt/vsolCli');
const bgSync = require('../jobs/oltBackgroundSync');
const tenants = require('../services/tenantContext');

const pilot = {
  id: 11,
  tenantId: 1,
  routerId: 3,
  deviceType: 'olt',
  name: 'V-SOL',
  vendor: 'V-SOL',
  technology: 'epon',
  managementIp: '10.200.11.2',
  managementPort: 161,
  snmpPort: 161,
  snmpVersion: 'v2c',
  connectionMode: 'direct',
  protocol: 'snmp',
  managementUsername: 'rabbi',
  hasManagementPassword: true,
  hasSnmpCommunity: true,
  oidOverrides: { webuiUrl: 'https://10.200.11.2' }
};

const res = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  set() { return this; },
  json(body) { this.body = body; return this; }
});
const req = { tenantId: 1, params: { id: '11' }, auth: { role: 'admin', id: 1 }, query: {} };

test('offline reason normalization maps Power Off / Dying Gasp and Wire Down / LOS accurately', () => {
  assert.equal(observation.normalizeOfflineReason('Power Off', 'offline'), 'dying_gasp');
  assert.equal(observation.normalizeOfflineReason('Dying Gasp', 'offline'), 'dying_gasp');
  assert.equal(observation.normalizeOfflineReason('Wire Down', 'offline'), 'los');
  assert.equal(observation.normalizeOfflineReason('LOS', 'offline'), 'los');
  assert.equal(observation.normalizeOfflineReason('Fiber Cut', 'offline'), 'los');
  assert.equal(observation.normalizeOfflineReason('MPCP Timeout', 'offline'), 'offline');
  assert.equal(observation.normalizeOfflineReason('Power Off', 'online'), null);

  const parsed = vsolCli.parseOnuStatusOutput([
    'EPON0/1:20  offline   4c:46:d1:81:0e:8e    347          308     2026/12/23 18:29:54     2026/12/23 20:14:57     Power Off         01:45:02     N/A',
    'EPON0/1:2   offline   4c:f9:a6:48:2d:5d    454          373     2026/12/23 05:00:53     2026/12/23 05:00:19     Wire Down         20:54:16     N/A',
    'EPON0/1:1   online    a2:3e:02:26:ed:40    1138         790     2026/12/24 00:19:40     2026/12/24 00:09:36     Power Off         01:35:28     N/A'
  ].join('\n'));
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].offlineReason, 'dying_gasp');
  assert.equal(parsed[1].offlineReason, 'los');
  assert.equal(parsed[2].offlineReason, null);
});

test('oltOverview and oltInventory expose offline_reason counts and per-ONU offline_reason', async t => {
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('SELECT d.id, d.tenant_id')) return { rows: [{ ...pilot, hasSnmpCommunity: true, last_test_status: 'ok' }] };
    if (sql.includes('SELECT olt_device_id, status, rx_power_dbm, offline_reason')) {
      return {
        rows: [
          { olt_device_id: 11, status: 'offline', offline_reason: 'dying_gasp', rx_power_dbm: null, fetched_at: new Date() },
          { olt_device_id: 11, status: 'offline', offline_reason: 'los', rx_power_dbm: null, fetched_at: new Date() }
        ]
      };
    }
    return { rows: [] };
  });
  const out = res();
  await ctl.oltOverview(req, out);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(out.body.devices[0].offline_reasons, { dying_gasp: 1, los: 1, offline: 0 });
});

test('background OLT sync respects 5-min floor, skips active devices, and runs per-tenant', async t => {
  const orig = process.env.OLT_BACKGROUND_SYNC_INTERVAL_MS;
  process.env.OLT_BACKGROUND_SYNC_INTERVAL_MS = '60000';
  assert.equal(bgSync.resolveIntervalMs(), bgSync.MIN_INTERVAL_MS);
  delete process.env.OLT_BACKGROUND_SYNC_INTERVAL_MS;
  assert.equal(bgSync.resolveIntervalMs(), bgSync.DEFAULT_INTERVAL_MS);
  if (orig !== undefined) process.env.OLT_BACKGROUND_SYNC_INTERVAL_MS = orig;

  t.mock.method(db, 'query', async () => ({
    rows: [
      { id: 11, tenantId: 1, managementIp: '10.200.11.2' },
      { id: 22, tenantId: 2, managementIp: '10.200.22.2' }
    ]
  }));
  bgSync.activeDeviceSyncs.add('1:11');
  const seenTenants = [];
  const summary = await bgSync.runOltBackgroundSyncOnce({
    syncFn: async (d) => {
      seenTenants.push({ id: d.id, tid: tenants.getCurrentTenantId() });
    }
  });
  bgSync.activeDeviceSyncs.delete('1:11');
  assert.equal(summary.skipped, 1);
  assert.equal(summary.synced, 1);
  assert.deepEqual(seenTenants, [{ id: 22, tid: 2 }]);
});

test('signalHistory records bulk snapshots, prunes >30d, and computes 7-day trend summary', async t => {
  const sqls = [];
  t.mock.method(db, 'query', async (sql) => {
    sqls.push(sql);
    if (sql.includes('INSERT INTO olt_onu_signal_history')) return { rowCount: 2 };
    if (sql.includes('DELETE FROM olt_onu_signal_history')) return { rowCount: 1 };
    if (sql.includes('SELECT rx_dbm')) {
      return {
        rows: [
          { rxDbm: '-20.5', txDbm: '2.1', status: 'online', offlineReason: null, recordedAt: '2026-12-20T10:00:00Z' },
          { rxDbm: '-19.0', txDbm: '2.2', status: 'online', offlineReason: null, recordedAt: '2026-12-23T10:00:00Z' }
        ]
      };
    }
    if (sql.includes('FROM network_devices')) return { rows: [pilot] };
    return { rows: [] };
  });

  const rec = await signalHistory.recordSignalHistory(1, 11, [
    { onuId: 'EPON0/1:1', rxPowerDbm: -19.5, txPowerDbm: 2.1, status: 'online' },
    { onuId: 'EPON0/1:2', rxPowerDbm: null, txPowerDbm: null, status: 'offline', offlineReason: 'dying_gasp' }
  ]);
  assert.equal(rec.inserted, 2);
  assert.ok(sqls.some((s) => s.includes('DELETE FROM olt_onu_signal_history')));

  const out = res();
  await ctl.oltSignalHistory({ ...req, query: { onu_id: 'EPON0/1:1', days: '7' } }, out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.points.length, 2);
  assert.deepEqual(out.body.summary, { min_rx: -20.5, max_rx: -19, latest_rx: -19, trend_delta_dbm: 1.5 });

  const bad = res();
  await ctl.oltSignalHistory({ ...req, query: {} }, bad);
  assert.equal(bad.statusCode, 400);

  const wrongTenant = res();
  await ctl.oltSignalHistory({ ...req, tenantId: 2, query: { onu_id: 'EPON0/1:1' } }, wrongTenant);
  assert.equal(wrongTenant.statusCode, 404);
});

test('unconfigured ONU discovery & 1-click provision validate, sanitize, and audit', async t => {
  assert.deepEqual(vsolCli.parseAutoFindOutput('no unauthorized onu information!', 'EPON0/1'), []);
  assert.deepEqual(
    vsolCli.parseAutoFindOutput('1  aa:bb:cc:dd:ee:ff  auto-find', 'EPON0/1'),
    [{ ponPort: 'EPON0/1', mac: 'aa:bb:cc:dd:ee:ff' }]
  );

  const updates = [];
  t.mock.method(db, 'query', async (sql, params) => {
    if (sql.includes('FROM network_devices')) return { rows: [pilot] };
    if (sql.includes('FROM olt_onu_inventory')) {
      return {
        rows: [
          { id: 1, onuId: 'EPON0/1:1', ponPort: 'EPON0/1', onuMac: 'a2:3e:02:26:ed:40', status: 'online', rxPowerDbm: -19 },
          { id: 2, onuId: 'EPON0/1:2', ponPort: 'EPON0/1', onuMac: '4c:f9:a6:48:2d:5d', status: 'online', rxPowerDbm: -21 }
        ]
      };
    }
    if (sql.includes('SELECT LOWER(onu_mac::text)')) return { rows: [{ mac: 'a2:3e:02:26:ed:40' }] };
    if (sql.includes('FROM customers')) return { rows: [{ id: 50, username: 'demo50', fullName: 'Demo', routerId: 3 }] };
    if (sql.includes('UPDATE customers')) { updates.push(params); return { rowCount: 1 }; }
    return { rows: [], rowCount: 1 };
  });
  t.mock.method(vsolCli, 'fetchUnauthOnus', async () => []);

  const disc = res();
  await ctl.oltUnconfiguredOnus(req, disc);
  assert.equal(disc.statusCode, 200);
  assert.equal(disc.body.mode, 'unbound');
  assert.equal(disc.body.unbound.length, 1);
  assert.equal(disc.body.unbound[0].onu_id, 'EPON0/1:2');

  const cliProv = t.mock.method(vsolCli, 'provisionOnuCli', async () => ({ ok: true, commands: ['onu 2 description demo50'] }));
  const prov = res();
  await ctl.oltProvisionOnu({
    ...req,
    body: { onu_id: 'EPON0/1:2', pon_port: 'EPON0/1', mac: '4c:f9:a6:48:2d:5d', customer_id: 'demo50', description: 'demo50' }
  }, prov);
  assert.equal(prov.statusCode, 200);
  assert.equal(cliProv.mock.calls.length, 1);
  assert.equal(updates.length, 1);

  const badVlan = res();
  await ctl.oltProvisionOnu({ ...req, body: { onu_id: 'EPON0/1:2', pon_port: 'EPON0/1', vlan_id: 9999 } }, badVlan);
  assert.equal(badVlan.statusCode, 400);
});

test('enrichOfflineReasons updates offline ONUs regardless of prior DB status or EPON prefix', async (t) => {
  const parsed = vsolCli.parseOnuStatusOutput([
    'EPON0/1:20  offline  aa:bb:cc:dd:ee:20  10  0  0  0  Power Off',
    '0/1:22      offline  aa:bb:cc:dd:ee:22  10  0  0  0  Wire Down',
    'EPON0/1:1   online   aa:bb:cc:dd:ee:01  10  0  0  0  N/A'
  ].join('\n'));
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].offlineReason, 'dying_gasp');
  assert.equal(parsed[1].onuId, 'EPON0/1:22');
  assert.equal(parsed[1].offlineReason, 'los');

  const updates = [];
  t.mock.method(vsolCli, 'fetchOnuStatusReasons', async () => new Map([
    ['EPON0/1:20', { onuId: 'EPON0/1:20', status: 'offline', offlineReason: 'dying_gasp' }],
    ['0/1:22', { onuId: '0/1:22', status: 'offline', offlineReason: 'los' }],
    ['EPON0/1:1', { onuId: 'EPON0/1:1', status: 'online', offlineReason: null }]
  ]));
  t.mock.method(db, 'query', async (sql, params) => {
    if (sql.includes('UPDATE olt_onu_inventory')) updates.push({ sql, params });
    return { rows: [], rowCount: 1 };
  });

  const dev = {
    id: 11, tenantId: 1, vendor: 'VSOL', protocol: 'cli',
    managementIp: '10.200.11.2', managementUsername: 'admin',
    hasManagementPassword: true
  };
  await ctl.enrichOfflineReasons(dev);
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0].params, [11, 'EPON0/1:20', 'offline', 'dying_gasp', '0/1:20']);
  assert.deepEqual(updates[1].params, [11, 'EPON0/1:22', 'offline', 'los', '0/1:22']);
  assert.ok(!updates[0].sql.includes("status<>'online'"));
});

test('Phase 7B-5: parseMacRows extracts valid VLAN IDs and learnedVlansByOnu maps primary VLAN', () => {
  const vsolWebui = require('../services/olt/vsolWebui');
  const html = `
    <table>
      <tr><th>VLAN</th><th>MAC</th><th>Type</th><th>Port</th></tr>
      <tr><td>500</td><td>aa:bb:cc:dd:ee:01</td><td>dynamic</td><td>EPON0/1:1</td></tr>
      <tr><td>0</td><td>aa:bb:cc:dd:ee:02</td><td>dynamic</td><td>EPON0/1:2</td></tr>
      <tr><td>400</td><td>aa:bb:cc:dd:ee:03</td><td>static</td><td>EPON0/1:3</td></tr>
    </table>
  `;
  const rows = vsolWebui.parseMacRows(html);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].vlanId, 500);
  assert.equal(rows[1].vlanId, null);
  const vlanMap = vsolWebui.learnedVlansByOnu(rows);
  assert.equal(vlanMap.get('EPON0/1:1'), 500);
  assert.equal(vlanMap.has('EPON0/1:2'), false);
});

test('Phase 7B-5: setOnuDescription sends verified CLI command and clears on blank', async (t) => {
  const { EventEmitter } = require('node:events');
  const vsolCli = require('../services/olt/vsolCli');
  const sent = [];
  class MockClient extends EventEmitter {
    connect() { setImmediate(() => this.emit('ready')); }
    shell(_opts, cb) {
      const stream = new EventEmitter();
      stream.write = (data) => {
        const line = String(data || '').trim();
        if (line) sent.push(line);
        setImmediate(() => stream.emit('data', Buffer.from('OLT# ')));
      };
      stream.end = () => {};
      stream.destroy = () => {};
      cb(null, stream);
      setImmediate(() => stream.emit('data', Buffer.from('OLT# ')));
    }
    end() {}
    destroy() {}
  }
  const dev = { managementIp: '10.200.11.2', managementUsername: 'admin', managementPassword: 'secret' };
  const resSet = await vsolCli.setOnuDescription(dev, 'EPON0/1:5', 'Customer Rahim!', { Client: MockClient, timeoutMs: 2000 });
  assert.equal(resSet.description, 'Customer Rahim');
  assert.ok(sent.includes('onu 5 description Customer Rahim'));

  sent.length = 0;
  const resClr = await vsolCli.setOnuDescription(dev, 'EPON0/1:5', '   ', { Client: MockClient, timeoutMs: 2000 });
  assert.equal(resClr.description, null);
  assert.ok(sent.includes('no onu 5 description'));
});

test('Phase 7B-5: normalizeIncomingReading & oltController preserve description and vlanId', () => {
  const ctl = require('../controllers/oltController');
  const norm = ctl.normalizeIncomingReading({
    onuId: 'EPON0/1:7',
    onuMac: 'aa:bb:cc:dd:ee:07',
    ponPort: 'EPON0/1',
    status: 'online',
    rxPowerDbm: -19.5,
    raw: { description: 'Shop-07', vlanId: 500 }
  });
  assert.equal(norm.description, 'Shop-07');
  assert.equal(norm.vlanId, 500);
});

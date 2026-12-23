'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const routerDeviceController = require('../controllers/routerDeviceController');
const {
  buildDiscoverySnapshot,
  collectRouterDiscovery
} = require('../services/mikrotikDiscoveryService');

test('buildDiscoverySnapshot dynamically classifies WAN/Input, Core Bridges/VLANs, and Output Services', () => {
  const snapshot = buildDiscoverySnapshot({
    identity: [{ name: 'FAZ-CORE-CCR' }],
    resources: [{
      'board-name': 'CCR2004-1G-12S+2XS',
      version: '7.15.3',
      'cpu-load': '14',
      'total-memory': String(4096 * 1048576),
      'free-memory': String(3072 * 1048576),
      uptime: '12d4h20m'
    }],
    interfaces: [
      { name: 'sfp-sfpplus1', type: 'ether', running: 'true', disabled: 'false', 'rx-byte': '5000000000', 'tx-byte': '1000000000' },
      { name: 'bridge-lan', type: 'bridge', running: 'true', disabled: 'false', 'rx-byte': '1000000000', 'tx-byte': '4500000000' },
      { name: 'sfp-sfpplus2', type: 'ether', running: 'true', disabled: 'false' },
      { name: 'vlan100-pppoe', type: 'vlan', running: 'true', disabled: 'false' },
      { name: 'vlan200-hotspot', type: 'vlan', running: 'true', disabled: 'false' },
      { name: 'sstp-out1', type: 'sstp-out', running: 'true', disabled: 'false' }
    ],
    interfaceLists: [
      { list: 'WAN', interface: 'sfp-sfpplus1', disabled: 'false' },
      { list: 'LAN', interface: 'bridge-lan', disabled: 'false' }
    ],
    addresses: [
      { address: '103.54.37.182/30', interface: 'sfp-sfpplus1', disabled: 'false' },
      { address: '172.21.21.1/24', interface: 'bridge-lan', disabled: 'false' },
      { address: '10.50.0.1/22', interface: 'vlan200-hotspot', disabled: 'false' }
    ],
    routes: [
      { 'dst-address': '0.0.0.0/0', gateway: '103.54.37.181', active: 'true', disabled: 'false', distance: '1' }
    ],
    bridges: [
      { name: 'bridge-lan', 'protocol-mode': 'rstp', 'vlan-filtering': 'true', running: 'true', disabled: 'false' }
    ],
    bridgePorts: [
      { bridge: 'bridge-lan', interface: 'sfp-sfpplus2', pvid: '1', hw: 'true', disabled: 'false' }
    ],
    vlans: [
      { name: 'vlan100-pppoe', 'vlan-id': '100', interface: 'bridge-lan', running: 'true', disabled: 'false' },
      { name: 'vlan200-hotspot', 'vlan-id': '200', interface: 'bridge-lan', running: 'true', disabled: 'false' }
    ],
    pppoeServers: [
      { 'service-name': 'pppoe-fiber', interface: 'vlan100-pppoe', 'default-profile': 'default', disabled: 'false' }
    ],
    pppActive: [
      { name: '10001', service: 'pppoe' },
      { name: '10002', service: 'pppoe' },
      { name: 'vpn-branch1', service: 'sstp' }
    ],
    hotspotServers: [
      { name: 'hs-main', interface: 'vlan200-hotspot', 'address-pool': 'hs-pool', disabled: 'false' }
    ],
    hotspotActive: [{ user: 'LM80' }],
    dhcpServers: [
      { name: 'dhcp-hs', interface: 'vlan200-hotspot', 'address-pool': 'hs-pool', 'lease-time': '1h', disabled: 'false' }
    ],
    sstpClients: [
      { name: 'sstp-out1', 'connect-to': '1.2.3.4:443', running: 'true', disabled: 'false' }
    ],
    traffic: [
      { name: 'sfp-sfpplus1', 'rx-bits-per-second': '125000000', 'tx-bits-per-second': '25000000' },
      { name: 'bridge-lan', 'rx-bits-per-second': '24000000', 'tx-bits-per-second': '120000000' }
    ]
  });

  assert.equal(snapshot.system.identity, 'FAZ-CORE-CCR');
  assert.equal(snapshot.system.cpuLoad, 14);
  assert.equal(snapshot.system.memoryUsagePercent, 25);

  // Input / WAN
  assert.equal(snapshot.flow.input.wanInterfaces.length, 1);
  assert.equal(snapshot.flow.input.wanInterfaces[0].name, 'sfp-sfpplus1');
  assert.equal(snapshot.flow.input.totalRxBps, 125000000);
  assert.equal(snapshot.flow.input.defaultRoutes[0].gatewayInterface, 'sfp-sfpplus1');

  // Core Bridges & VLANs
  assert.equal(snapshot.bridges.length, 1);
  assert.equal(snapshot.bridges[0].ports[0].interface, 'sfp-sfpplus2');
  assert.equal(snapshot.vlans.length, 2);
  assert.deepEqual(snapshot.vlans[0].services, ['PPPoE (pppoe-fiber)']);
  assert.deepEqual(snapshot.vlans[1].services, ['Hotspot (hs-main)', 'DHCP (dhcp-hs)']);

  // Output Services
  assert.equal(snapshot.flow.output.pppoe.activeSessions, 2);
  assert.equal(snapshot.flow.output.hotspot.activeSessions, 1);
  assert.equal(snapshot.flow.output.dhcp.serverCount, 1);
  assert.equal(snapshot.flow.output.vpn.activeSessions, 1);
});

test('collectRouterDiscovery degrades gracefully when optional RouterOS commands fail', async () => {
  const fakeRuntime = {
    _withConnection: async (_label, fn) => fn({
      write: async (path) => {
        if (path === '/interface/wireguard/print') throw new Error('no such command prefix');
        if (path === '/system/identity/print') return [{ name: 'RB4011-ROS6' }];
        if (path === '/system/resource/print') return [{ 'board-name': 'RB4011', version: '6.49.13', 'cpu-load': '5' }];
        if (path === '/interface/print') return [{ name: 'ether1', type: 'ether', running: 'true', disabled: 'false' }];
        return [];
      }
    })
  };
  const discovery = await collectRouterDiscovery(fakeRuntime);
  assert.equal(discovery.system.identity, 'RB4011-ROS6');
  assert.equal(discovery.interfaces.length, 1);
  assert.ok(discovery.warnings.some(w => w.includes('wireguard')));
});

test('discoverSavedDevice queries router_devices (not mikrotik_routers), returns 200 readOnly discovery and 404 for missing ID', async (t) => {
  const seenSql = [];
  t.mock.method(db, 'query', async (sql, params) => {
    seenSql.push(String(sql));
    if (params[0] === '999') return { rows: [] };
    return {
      rows: [{
        id: 3, router_name: 'Main Gateway', host: '103.54.37.182', api_port: 1039,
        username: 'api', password_encrypted: 'enc', use_ssl: false, api_type: 'native_api', is_active: true, status: 'online'
      }]
    };
  });
  t.mock.method(mikrotikService.runtimePool, 'getRuntime', async () => ({
    _withConnection: async (_label, fn) => fn({
      write: async (path) => {
        if (path === '/system/identity/print') return [{ name: 'FAZ-MAIN' }];
        if (path === '/system/resource/print') return [{ 'board-name': 'CCR1009', version: '7.14', 'cpu-load': '8' }];
        return [];
      }
    })
  }));

  const mockRes = () => ({
    statusCode: 200, headers: {}, body: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  });

  const res404 = mockRes();
  await routerDeviceController.discoverSavedDevice({ tenantId: 1, params: { id: '999' } }, res404);
  assert.equal(res404.statusCode, 404);

  const res200 = mockRes();
  await routerDeviceController.discoverSavedDevice({ tenantId: 1, params: { id: '3' } }, res200);
  assert.equal(res200.statusCode, 200);
  assert.equal(res200.body.success, true);
  assert.equal(res200.body.readOnly, true);
  assert.equal(res200.body.discovery.system.identity, 'FAZ-MAIN');
  assert.ok(seenSql.every(sql => sql.includes('FROM router_devices')), 'must query real router_devices table');
  assert.ok(seenSql.every(sql => !sql.includes('mikrotik_routers')), 'must never query non-existent mikrotik_routers table');
});

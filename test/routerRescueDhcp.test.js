'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../services/routerRescueDhcpService');

function makeMockRouterSvc(initialState) {
  const state = JSON.parse(JSON.stringify(initialState));
  const writes = [];
  const conn = {
    async write(cmd, params = []) {
      writes.push({ cmd, params });
      if (cmd === '/interface/pppoe-server/server/print') return state.pppoeServers || [];
      if (cmd === '/ip/pool/print') return state.pools || [];
      if (cmd === '/ip/address/print') return state.addresses || [];
      if (cmd === '/ip/dhcp-server/print') return state.dhcpServers || [];
      if (cmd === '/ip/dhcp-server/network/print') return state.dhcpNetworks || [];
      if (cmd === '/ip/firewall/address-list/print') return state.addressLists || [];
      if (cmd === '/ip/firewall/filter/print') return state.filters || [];
      if (cmd === '/ip/firewall/nat/print') return state.nats || [];
      return [];
    }
  };
  return {
    writes,
    runtime: {
      _writeParams(obj) { return obj; },
      async _withConnection(_label, fn) { return fn(conn); }
    }
  };
}

test('buildRescueCliScript generates complete RouterOS script with faz-rescue-dhcp tag', () => {
  const script = svc.buildRescueCliScript({ interfaceName: '500_PPP', portalHost: 'https://portal.example.com' });
  assert.match(script, /name=rescue-pool/);
  assert.match(script, /address=172\.30\.0\.1\/22 interface="500_PPP"/);
  assert.match(script, /name=dhcp-rescue/);
  assert.match(script, /list=faz-walled-garden address=portal\.example\.com/);
  assert.match(script, /list=faz-walled-garden address=isp\.faznetwork\.com/);
  assert.match(script, /dns-server=172\.30\.0\.1/);
  assert.match(script, /chain=input src-address=172\.30\.0\.0\/22 protocol=udp dst-port=53/);
  assert.match(script, /chain=srcnat src-address=172\.30\.0\.0\/22 dst-address-list=faz-walled-garden action=masquerade/);
  assert.match(script, /comment="faz-rescue-dhcp"/);
});

test('applyRescueDhcp rejects with 409 when a non-rescue IP or pool overlaps 172.30.0.0/22', async () => {
  const { runtime } = makeMockRouterSvc({
    pppoeServers: [{ interface: '500_PPP', disabled: 'false' }],
    addresses: [{ '.id': '*1', address: '172.30.1.1/24', interface: 'ether5', comment: 'office-lan' }],
    pools: [],
    dhcpServers: [],
    dhcpNetworks: [],
    addressLists: [],
    filters: []
  });
  const deps = {
    query: async () => ({ rows: [{ id: 3, router_name: 'RB4011', host: '10.190.0.11', api_type: 'native_api', status: 'online' }] }),
    getMikroTikService: async () => runtime,
    audit: async () => {}
  };

  await assert.rejects(
    () => svc.applyRescueDhcp({ tenantId: 1, routerId: 3, interfaceName: '500_PPP', portalHost: 'faznetwork.com' }, deps),
    (err) => err && err.statusCode === 409 && err.code === 'RESCUE_SUBNET_CONFLICT'
  );
});

test('applyRescueDhcp is idempotent and places filter rules before fasttrack-connection', async () => {
  const { runtime, writes } = makeMockRouterSvc({
    pppoeServers: [{ interface: '500_PPP', disabled: 'false' }],
    pools: [{ '.id': '*1', name: 'rescue-pool', ranges: '172.30.0.10-172.30.3.254' }],
    addresses: [],
    dhcpServers: [],
    dhcpNetworks: [],
    addressLists: [{ '.id': '*A', list: 'faz-walled-garden', address: 'isp.faznetwork.com', comment: 'faz-rescue-dhcp' }],
    filters: [{ '.id': '*F1', chain: 'forward', action: 'fasttrack-connection', comment: 'defconf: fasttrack' }]
  });
  const deps = {
    query: async () => ({ rows: [{ id: 3, router_name: 'RB4011', host: '10.190.0.11', api_type: 'native_api', status: 'online' }] }),
    getMikroTikService: async () => runtime,
    audit: async () => {}
  };

  await svc.applyRescueDhcp({ tenantId: 1, routerId: 3, interfaceName: '500_PPP', portalHost: 'faznetwork.com' }, deps);

  // Pool already existed -> no /ip/pool/add
  assert.equal(writes.some((w) => w.cmd === '/ip/pool/add'), false);
  // Address, dhcp network, dhcp server added
  assert.equal(writes.filter((w) => w.cmd === '/ip/address/add').length, 1);
  assert.equal(writes.filter((w) => w.cmd === '/ip/dhcp-server/add').length, 1);
  // isp.faznetwork.com skipped, faznetwork.com + 72.62.245.143 added
  const gardenAdds = writes.filter((w) => w.cmd === '/ip/firewall/address-list/add');
  assert.equal(gardenAdds.length, 2);
  assert.ok(!gardenAdds.some((w) => w.params.address === 'isp.faznetwork.com'));
  // All 5 forward filter rules + 2 input DNS rules placed before fasttrack *F1 / input drop
  const filterAdds = writes.filter((w) => w.cmd === '/ip/firewall/filter/add');
  assert.equal(filterAdds.length, 7);
  assert.ok(filterAdds.filter((w) => w.params.chain === 'forward').every((w) => w.params['place-before'] === '*F1'));
  assert.equal(writes.filter((w) => w.cmd === '/ip/firewall/nat/add').length, 1);
});

test('removeRescueDhcp removes ONLY faz-rescue-dhcp / dhcp-rescue / rescue-pool items', async () => {
  const { runtime, writes } = makeMockRouterSvc({
    pppoeServers: [{ interface: '500_PPP', disabled: 'false' }],
    pools: [
      { '.id': '*P1', name: 'rescue-pool' },
      { '.id': '*P2', name: 'pppoe-pool' }
    ],
    addresses: [
      { '.id': '*A1', address: '172.30.0.1/22', comment: 'faz-rescue-dhcp' },
      { '.id': '*A2', address: '10.20.0.1/24', comment: 'pppoe-gw' }
    ],
    dhcpServers: [
      { '.id': '*D1', name: 'dhcp-rescue', comment: 'faz-rescue-dhcp' },
      { '.id': '*D2', name: 'hotspot-dhcp', comment: 'hotspot' }
    ],
    dhcpNetworks: [{ '.id': '*N1', address: '172.30.0.0/22', comment: 'faz-rescue-dhcp' }],
    addressLists: [
      { '.id': '*L1', list: 'faz-walled-garden', address: 'faznetwork.com', comment: 'faz-rescue-dhcp' },
      { '.id': '*L2', list: 'blacklist', address: '1.2.3.4', comment: 'manual' }
    ],
    filters: [
      { '.id': '*F1', chain: 'forward', comment: 'faz-rescue-dhcp' },
      { '.id': '*F2', chain: 'forward', comment: 'defconf: drop all' }
    ],
    nats: [
      { '.id': '*NAT1', chain: 'srcnat', comment: 'faz-rescue-dhcp' }
    ]
  });
  const deps = {
    query: async () => ({ rows: [{ id: 3, router_name: 'RB4011', host: '10.190.0.11', api_type: 'native_api', status: 'online' }] }),
    getMikroTikService: async () => runtime,
    audit: async () => {}
  };

  await svc.removeRescueDhcp({ tenantId: 1, routerId: 3, portalHost: 'faznetwork.com' }, deps);

  const removedIds = writes.filter((w) => w.cmd.endsWith('/remove')).map((w) => w.params['.id']);
  assert.deepEqual(removedIds.sort(), ['*A1', '*D1', '*F1', '*L1', '*N1', '*NAT1', '*P1'].sort());
});

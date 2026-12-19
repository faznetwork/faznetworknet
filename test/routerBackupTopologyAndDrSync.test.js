'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const routerDeviceService = require('../services/routerDeviceService');
const routerBackupService = require('../services/routerBackupService');
const routerConfigHistoryService = require('../services/routerConfigHistoryService');
const topologyService = require('../services/routerTopologyMapService');
const cacheService = require('../services/routerResourceCacheService');
const panelSyncService = require('../services/routerPanelSyncService');

// =============================================================================
// PILLAR 1: Lossless Raw-Buffer /file/read + Dual Backup Engine (.rsc/.backup/Both)
// =============================================================================

function encodeRawSentence(wordBuffers) {
  const parts = [];
  for (const w of wordBuffers) {
    const buf = Buffer.isBuffer(w) ? w : Buffer.from(String(w), 'utf8');
    parts.push(routerDeviceService.encodeLength(buf.length), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

test('Pillar 1: readRouterFileBuffer downloads binary .backup bit-for-bit across chunks with zero UTF-8 corruption', async () => {
  // Construct a synthetic 70KB MikroTik binary .backup containing official 0xB1A1AC88 magic,
  // null bytes, invalid UTF-8 sequences (0x80..0xFF), and multi-chunk boundaries.
  const magic = Buffer.from([0x88, 0xac, 0xa1, 0xb1, 0xb5, 0xee, 0x00, 0x00]);
  const randomPayload = crypto.randomBytes(70000);
  // Guarantee invalid UTF-8 bytes exist in payload
  randomPayload[0] = 0xff;
  randomPayload[1] = 0xfe;
  randomPayload[2] = 0x80;
  randomPayload[3] = 0xc6;
  const originalBackup = Buffer.concat([magic, randomPayload]);

  const server = net.createServer((socket) => {
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const decoded = routerDeviceService.decodeRawSentences(rx);
      rx = decoded.remaining;
      for (const words of decoded.sentences) {
        const cmd = words[0].toString('utf8');
        if (cmd === '/login') {
          socket.write(encodeRawSentence([Buffer.from('!done')]));
        } else if (cmd === '/file/read') {
          const offsetWord = words.find((w) => w.toString('utf8').startsWith('=offset='));
          const sizeWord = words.find((w) => w.toString('utf8').startsWith('=chunk-size='));
          const offset = Number(offsetWord.toString('utf8').slice('=offset='.length));
          const chunkSize = Number(sizeWord.toString('utf8').slice('=chunk-size='.length));
          const slice = originalBackup.subarray(offset, offset + chunkSize);
          if (slice.length > 0) {
            socket.write(encodeRawSentence([
              Buffer.from('!re'),
              Buffer.concat([Buffer.from('=data='), slice])
            ]));
          }
          socket.write(encodeRawSentence([Buffer.from('!done')]));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const out = await routerDeviceService.readRouterFileBuffer(
      { host: '127.0.0.1', api_port: port, username: 'admin', password: 'secret', use_ssl: false },
      'test.backup',
      { chunkSize: 16384 }
    );
    assert.equal(out.totalBytes, originalBackup.length);
    assert.equal(out.chunks, Math.ceil(originalBackup.length / 16384));
    assert.ok(out.buffer.equals(originalBackup), 'Binary .backup bytes must be 100% bit-for-bit identical');
    assert.equal(out.buffer.readUInt32LE(0), 0xb1a1ac88);
    assert.equal(routerBackupService.isValidRouterOsBackupBuffer(out.buffer), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Pillar 1: exportRouterConfig & exportRouterBinaryBackup always delete temp files in finally and reject 187-byte empty headers', async () => {
  // 1. Reject 187-byte comment-only header (the exact live bug)
  const emptyHeader = '# FAZ NETWORK Automated MikroTik Configuration Snapshot (.rsc)\n# Router: RB 4011\n# Mode: RouterOS API structured export\n';
  assert.equal(routerBackupService.isValidRscContent(emptyHeader), false);
  assert.equal(routerBackupService.isValidRscContent('/ip pool\nadd name="100 Mbps" ranges=10.20.0.2-10.20.0.254\n'), true);

  // 2. Temp file MUST be deleted in finally even when readFileBufferFn throws
  const removedIds = [];
  const runtime = {
    _withConnection: async (_label, fn) => fn({
      write: async (cmd, params = []) => {
        if (cmd === '/system/backup/save') return [];
        if (cmd === '/file/print') return [{ '.id': '*TMP99', name: 'x.backup', size: '512' }];
        if (cmd === '/file/remove') {
          removedIds.push(params[0]);
          return [];
        }
        return [];
      }
    })
  };

  await assert.rejects(
    () => routerBackupService.exportRouterBinaryBackup(runtime, { id: 3 }, {
      readFileBufferFn: async () => { throw new Error('Simulated read failure'); },
      pollOptions: { maxWaitMs: 2000, pollIntervalMs: 10 }
    }),
    /Simulated read failure/
  );
  assert.deepEqual(removedIds, ['=.id=*TMP99'], 'Temp .backup file must be deleted on router flash even when download fails');
});

test('Pillar 1: Dual Backup (both) stores .rsc + binary .backup encrypted, returns raw Buffer on .backup download, and enforces fail-closed tenant_id', async () => {
  // Fail-closed tenant_id rejection (zero || 1 fallback)
  await assert.rejects(
    () => routerBackupService.listBackupsForRouter(3, { query: async () => ({ rows: [] }) }),
    (err) => err.code === 'TENANT_REQUIRED'
  );
  await assert.rejects(
    () => routerConfigHistoryService.listHistory(3, { query: async () => ({ rows: [] }) }),
    (err) => err.code === 'TENANT_REQUIRED'
  );

  const sampleRsc = '/system identity\nset name=RB4011\n/ip pool\nadd name="100 Mbps" ranges=10.20.0.2-10.20.0.254\n';
  const sampleBin = Buffer.concat([Buffer.from([0x88, 0xac, 0xa1, 0xb1]), crypto.randomBytes(256)]);
  const stored = [];
  let nextId = 1;
  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO router_config_backups')) {
      const fmt = s.includes("'backup'") ? 'backup' : 'rsc';
      const row = {
        id: nextId++,
        tenant_id: params[0],
        router_device_id: params[1],
        router_name: params[2],
        backup_type: params[3],
        format: fmt,
        size_bytes: params[4],
        sha256_hash: params[5],
        encrypted_content: params[6],
        status: 'success',
        created_by: params[7],
        created_at: new Date('2026-12-18T06:00:00Z')
      };
      stored.push(row);
      return { rows: [row] };
    }
    if (s.includes('FROM router_config_backups') && s.includes('encrypted_content') && s.includes('id = $1')) {
      const found = stored.find((r) => r.id === params[0] && r.tenant_id === params[1]);
      return { rows: found ? [found] : [] };
    }
    return { rows: [] };
  };

  const out = await routerBackupService.createRouterBackup({
    router: { id: 3, router_name: 'RB 4011', host: '103.54.37.182', api_port: 1039 },
    runtime: {},
    format: 'both',
    backupType: 'manual',
    createdBy: 'admin',
    tenantId: 7,
    query,
    exportFn: async () => sampleRsc,
    exportBinaryFn: async () => ({ buffer: sampleBin, sizeBytes: sampleBin.length })
  });

  assert.equal(out.format, 'both');
  assert.equal(stored.length, 2);
  assert.equal(stored[0].format, 'rsc');
  assert.equal(stored[1].format, 'backup');
  assert.ok(stored[1].encrypted_content.startsWith('enc:bin:v1:'));

  const dlRsc = await routerBackupService.getDecryptedBackup(stored[0].id, { query, tenantId: 7 });
  assert.equal(dlRsc.contentType, 'text/plain; charset=utf-8');
  assert.match(dlRsc.filename, /\.rsc$/);
  assert.equal(dlRsc.content, sampleRsc);

  const dlBin = await routerBackupService.getDecryptedBackup(stored[1].id, { query, tenantId: 7 });
  assert.equal(dlBin.contentType, 'application/octet-stream');
  assert.match(dlBin.filename, /\.backup$/);
  assert.ok(Buffer.isBuffer(dlBin.content));
  assert.ok(dlBin.content.equals(sampleBin), 'Decrypted binary .backup must match exact bytes');

  // Tenant isolation check
  const crossTenant = await routerBackupService.getDecryptedBackup(stored[1].id, { query, tenantId: 99 });
  assert.equal(crossTenant, null);
});

// =============================================================================
// PILLAR 2: Auto Topology Map, Mismatch Guard & Dynamic /ip/service Protection
// =============================================================================

test('Pillar 2: buildTopologyMap correlates live RB4011 topology, normalizes CIDR/ranges, flags overlapping pool, and never falsely warns PPPoE pools', () => {
  const rb4011Resources = {
    bridges: [{ name: 'Master_Lan', protocolMode: 'rstp', vlanFiltering: false }],
    bridgePorts: [{ bridge: 'Master_Lan', interface: 'ether8' }, { bridge: 'Master_Lan', interface: 'ether10' }],
    vlans: [
      { id: '*15', name: '400_Hotspot', vlanId: 400, interface: 'Master_Lan', running: true, disabled: false },
      { id: '*16', name: '500_PPP', vlanId: 500, interface: 'Master_Lan', running: true, disabled: false },
      { id: '*17', name: '600_MGMT', vlanId: 600, interface: 'Master_Lan', running: true, disabled: false }
    ],
    ipAddresses: [
      { address: '10.71.0.1/24', interface: '400_Hotspot', dynamic: false, disabled: false },
      { address: '10.20.0.1/24', interface: '500_PPP', dynamic: false, disabled: false },
      { address: '172.21.21.1/24', interface: '600_MGMT', dynamic: false, disabled: false },
      { address: '192.168.40.1/24', interface: 'ether6', dynamic: false, disabled: false }
    ],
    ipPools: [
      { name: '100 Mbps', ranges: '10.20.0.2-10.20.0.254' },
      { name: '150 Mbps', ranges: '10.82.0.2-10.82.0.254' },
      { name: 'EXPIRED-PROFILE', ranges: '100.65.96.2-100.65.111.254' },
      { name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254' },
      { name: 'dhcp_pool8', ranges: '10.71.0.2-10.71.0.254' },
      { name: 'PC Pool', ranges: '192.168.40.2/31' }
    ],
    pppoeServers: [
      { serviceName: 'service1', interface: 'Master_Lan', defaultProfile: 'default', disabled: false },
      { serviceName: 'service2', interface: '500_PPP', defaultProfile: 'default', disabled: false }
    ],
    pppProfiles: [
      { name: '45 Mbps', localAddress: '10.20.0.1', remoteAddress: '100 Mbps' },
      { name: '80 Mbps', localAddress: '10.82.0.1', remoteAddress: '150 Mbps' },
      { name: 'EXPIRED-PROFILE', localAddress: '100.65.96.1', remoteAddress: 'EXPIRED-PROFILE' }
    ],
    hotspotServers: [
      { name: 'hotspot1', interface: '400_Hotspot', addressPool: 'Hotspot', profile: 'hsprof1', disabled: false }
    ],
    dhcpServers: [
      { name: 'dhcp1', interface: '400_Hotspot', addressPool: 'Hotspot', disabled: false },
      { name: 'dhcp2', interface: 'ether6', addressPool: 'PC Pool', disabled: false }
    ],
    services: [
      { name: 'winbox', port: 1102, disabled: false },
      { name: 'api', port: 8728, disabled: false },
      { name: 'ssh', port: 22, disabled: false }
    ]
  };

  // CIDR 192.168.40.2/31 normalizes identically to 192.168.40.2-192.168.40.3
  const ivCidr = topologyService.parseRangeIntervals('192.168.40.2/31');
  const ivRange = topologyService.parseRangeIntervals('192.168.40.2-192.168.40.3');
  assert.deepEqual(ivCidr.map((x) => [x.start, x.end]), ivRange.map((x) => [x.start, x.end]));

  const topo = topologyService.buildTopologyMap(rb4011Resources);

  // Hotspot mapping
  const hsPool = topo.pools.find((p) => p.name === 'Hotspot');
  assert.equal(hsPool.serviceRole, 'hotspot');
  assert.ok(hsPool.summaryChip.includes('400_Hotspot'));
  assert.ok(hsPool.summaryChip.includes('10.71.0.1/24'));
  assert.ok(hsPool.summaryChip.includes('hotspot1'));
  assert.deepEqual(hsPool.overlaps, ['dhcp_pool8']);

  // Overlapping conflict flagged once
  assert.equal(topo.conflicts.some((c) => c.code === 'POOL_RANGE_OVERLAP'), true);

  // PPPoE pools with NO static /ip/address (150 Mbps, EXPIRED-PROFILE) have ZERO false mismatch errors!
  const p150 = topo.pools.find((p) => p.name === '150 Mbps');
  assert.equal(p150.serviceRole, 'pppoe');
  assert.equal(p150.mismatches.length, 0, 'PPPoE pool without static /ip/address must NOT raise false mismatch');

  const pExp = topo.pools.find((p) => p.name === 'EXPIRED-PROFILE');
  assert.equal(pExp.serviceRole, 'pppoe');
  assert.equal(pExp.mismatches.length, 0);

  // POP selection mismatch guard catches conflicting VLAN/Pool
  const badPop = topologyService.validatePopTopologySelection(
    { hotspotServer: 'hotspot1', vlanId: 500, hotspotPool: '100 Mbps' },
    topo
  );
  assert.equal(badPop.warnings.length, 2);
  assert.match(badPop.warnings[0], /VLAN 400/);
  assert.match(badPop.warnings[1], /pool "Hotspot"/);

  // Dynamic /ip/service custom Winbox port 1102 is automatically protected by firewall guardrail!
  const winboxRule = { table: 'filter', chain: 'input', action: 'accept', protocol: 'tcp', dstPort: '1102', disabled: false, dynamic: false };
  const guard = cacheService.classifyFirewallRuleProtection(winboxRule, { api_port: 1039, services: rb4011Resources.services }, [winboxRule]);
  assert.equal(guard.protected, true, 'Custom Winbox port 1102 from /ip/service must be automatically protected');
  assert.throws(
    () => cacheService.assertFirewallRuleMutationAllowed(winboxRule, 'delete', { api_port: 1039, services: rb4011Resources.services }, [winboxRule]),
    (err) => err.code === 'FIREWALL_LOCKOUT_PROTECTED'
  );
});

// =============================================================================
// PILLAR 3: 12-Phase Safe Sync from Panel DR Engine + Static IP Preservation
// =============================================================================

test('Pillar 3: 12-Phase Sync from Panel runs in strict dependency order, protects WAN/VPN/ip-binding, and preserves static_ip', async () => {
  const cachedRouter = {
    id: 3,
    tenant_id: 1,
    router_name: 'RB 4011 Replacement',
    host: '10.0.0.1',
    api_port: 8728,
    resource_cache_json: {
      bridges: [{ name: 'Master_Lan', protocolMode: 'rstp', vlanFiltering: false, disabled: false }],
      bridgePorts: [
        { bridge: 'Master_Lan', interface: 'ether8', pvid: 1, disabled: false, dynamic: false },
        { bridge: 'Master_Lan', interface: 'ether1-WAN', pvid: 1, disabled: false, dynamic: false }, // MUST be blocked!
        { bridge: 'Master_Lan', interface: 'ether10', pvid: 1, disabled: false, dynamic: false } // Missing on blank board -> NEEDS_MAPPING!
      ],
      vlans: [
        { name: '400_Hotspot', vlanId: 400, interface: 'Master_Lan', disabled: false },
        { name: '500_PPP', vlanId: 500, interface: 'Master_Lan', disabled: false }
      ],
      interfaceLists: [{ name: 'LAN', comment: '' }],
      interfaceListMembers: [{ list: 'LAN', interface: '400_Hotspot', disabled: false }],
      ipAddresses: [
        { address: '10.71.0.1/24', interface: '400_Hotspot', dynamic: false, disabled: false },
        { address: '10.20.0.1/24', interface: '500_PPP', dynamic: false, disabled: false },
        { address: '203.0.113.2/30', interface: 'ether1-WAN', dynamic: false, disabled: false } // Protected WAN -> BLOCKED!
      ],
      dhcpNetworks: [{ address: '10.71.0.0/24', gateway: '10.71.0.1', dnsServer: '8.8.8.8' }],
      dhcpServers: [{ name: 'dhcp1', interface: '400_Hotspot', addressPool: 'Hotspot', leaseTime: '30m', disabled: false }],
      pppoeServers: [{ serviceName: 'service2', interface: '500_PPP', defaultProfile: 'default', disabled: false }],
      hotspotServers: [{ name: 'hotspot1', interface: '400_Hotspot', addressPool: 'Hotspot', profile: 'hsprof1', disabled: false }],
      hotspotWalledGarden: [{ dstHost: 'app.faznetwork.com', action: 'allow', disabled: false }],
      firewall: {
        filter: [{ chain: 'input', action: 'drop', disabled: false, dynamic: false }], // Unconditional drop -> BLOCKED!
        nat: [],
        mangle: [{ chain: 'postrouting', action: 'change-ttl', comment: 'TTL 200', disabled: false, dynamic: false }]
      }
    }
  };

  const mockDbQuery = async (sql) => {
    const s = String(sql);
    if (s.includes('FROM ip_pools')) {
      return { rows: [
        { name: '100 Mbps', ranges: '10.20.0.2-10.20.0.254', local_address: '10.20.0.1', next_pool: 'none' },
        { name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254', local_address: '10.71.0.1', next_pool: 'none' }
      ] };
    }
    if (s.includes('FROM packages')) {
      return { rows: [
        { plan_name: '45 Mbps', profile_name: '45 Mbps', pool_name: '100 Mbps', local_address: '10.20.0.1', remote_address: '100 Mbps', rate_limit: '45M/45M', dns_server: '8.8.8.8', change_tcp_mss: 'yes' }
      ] };
    }
    if (s.includes('FROM customers')) {
      return { rows: [
        { id: 101, username: '10005', password: 'pw1', profile: '45 Mbps', static_ip: '10.20.0.55', router_mac: 'AA:BB:CC:DD:EE:FF', expiration_date: '2027-01-15', status: 'active' }
      ] };
    }
    if (s.includes('FROM hotspot_server_profiles')) {
      return { rows: [
        { name: 'hsprof1', hotspot_address: '10.71.0.1', dns_name: '', html_directory: 'hotspot', login_by: 'http-chap,http-pap' }
      ] };
    }
    if (s.includes("key='hotspot_profile_metadata'")) {
      return { rows: [{ value: JSON.stringify({ '1-Day': { price: 20, rateLimit: '10M/10M' } }) }] };
    }
    if (s.includes('FROM hotspot_vouchers')) {
      return { rows: [{ username: 'HS-001', password: 'p1', profile: '1-Day', mac_address: '', status: 'active' }] };
    }
    return { rows: [] };
  };

  const writtenCommands = [];
  const blankTargetRuntime = {
    _withConnection: async (_label, fn) => fn({
      write: async (cmd, params = []) => {
        if (cmd.endsWith('/print')) {
          if (cmd === '/interface/print') {
            return [
              { name: 'ether1-WAN', type: 'ether' },
              { name: 'ether8', type: 'ether' },
              { name: 'VPN', type: 'sstp-out' }
            ];
          }
          if (cmd === '/ip/route/print') {
            return [{ 'dst-address': '0.0.0.0/0', gateway: 'ether1-WAN', disabled: 'false' }];
          }
          return [];
        }
        writtenCommands.push({ cmd, params });
        return [];
      }
    })
  };

  // Step 1: Dry-Run Preview writes ZERO commands
  const preview = await panelSyncService.previewPanelSync({
    tenantId: 1,
    routerId: 3,
    query: mockDbQuery,
    resolveRouter: async () => cachedRouter,
    getRuntime: async () => blankTargetRuntime
  });
  assert.equal(preview.dryRun, true);
  assert.equal(writtenCommands.length, 0, 'Dry-run preview must NEVER write to MikroTik');
  assert.ok(preview.protectedInterfaces.includes('ether1-wan'));
  assert.ok(preview.protectedInterfaces.includes('vpn'));
  const p2 = preview.phases.find((p) => p.id === 'bridge_ports');
  assert.equal(p2.items.find((i) => i.key === 'Master_Lan:ether1-WAN').action, 'BLOCKED');
  assert.equal(p2.items.find((i) => i.key === 'Master_Lan:ether10').action, 'NEEDS_MAPPING');
  assert.equal(p2.items.find((i) => i.key === 'Master_Lan:ether8').action, 'CREATE');
  const p5 = preview.phases.find((p) => p.id === 'ip_addresses');
  assert.equal(p5.items.find((i) => i.key === '203.0.113.2/30@ether1-WAN').action, 'BLOCKED');
  const p12 = preview.phases.find((p) => p.id === 'firewall');
  assert.equal(p12.selected, false, 'Phase 12 firewall must be opt-in (unchecked by default)');
  assert.equal(p12.items.find((i) => i.key.includes('input/drop')).action, 'BLOCKED');

  // Step 2: Apply Phases 1-11 in strict dependency order
  const applied = await panelSyncService.applyPanelSync({
    tenantId: 1,
    routerId: 3,
    query: mockDbQuery,
    resolveRouter: async () => cachedRouter,
    getRuntime: async () => blankTargetRuntime
  });
  assert.equal(applied.totalFailed, 0);
  assert.deepEqual(applied.executionOrder, [
    'bridges', 'bridge_ports', 'vlans', 'interface_lists', 'ip_addresses',
    'ip_pools', 'dhcp', 'ppp_profiles', 'pppoe_servers', 'hotspot', 'subscribers'
  ]);

  // Verify ZERO destructive /remove calls and ZERO WAN/VPN/route/service/ip-binding mutations
  assert.equal(writtenCommands.some((w) => w.cmd.includes('/remove')), false);
  assert.equal(writtenCommands.some((w) => w.cmd.includes('ip-binding')), false);
  assert.equal(writtenCommands.some((w) => w.cmd.startsWith('/ip/route')), false);
  assert.equal(writtenCommands.some((w) => w.cmd.startsWith('/ip/service')), false);
  assert.equal(writtenCommands.some((w) => w.cmd.startsWith('/user')), false);

  // Verify PPPoE secret preserves static_ip (remote-address=10.20.0.55)
  const secretAdd = writtenCommands.find((w) => w.cmd === '/ppp/secret/add');
  assert.ok(secretAdd, 'PPPoE secret must be created');
  assert.ok(secretAdd.params.includes('=remote-address=10.20.0.55'), 'static_ip must be written as remote-address during DR restore');
});

test('Pillar 1-3 UI & route contract wiring', () => {
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const netJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mikrotik-network.js'), 'utf8');
  const popJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  const routesJs = fs.readFileSync(path.join(__dirname, '..', 'routes', 'routerDeviceRoutes.js'), 'utf8');
  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');

  assert.ok(adminJs.includes('mkBackupFormatSelect'), 'Backups format selector wired');
  assert.ok(adminJs.includes('mkDrSyncModal'), 'Sync from Panel 2-step modal wired');
  assert.ok(adminJs.includes('data-router-dr-sync'), 'Sync from Panel menu action wired');
  assert.ok(adminJs.includes('Overlap Conflict: '), 'IP Pools overlap conflict badge wired');
  assert.ok(netJs.includes('Topology Mapping'), 'VLANs table shows topology mapping column');
  assert.ok(popJs.includes('fprPopTopologyWarn'), 'POP Advanced topology mismatch guard wired');
  assert.ok(routesJs.includes('/devices/:id/sync-from-panel/preview'));
  assert.ok(routesJs.includes('/devices/:id/sync-from-panel/apply'));
  assert.ok(routesJs.includes('/devices/:id/backups/:backupId/download'));
  assert.ok(adminEjs.includes('admin-app.js?v=no-sync-expired-btn-20261219'));
  assert.ok(adminEjs.includes('pop-reseller-admin.js?v=pop-reseller-wa-diag-20261218'));
  assert.ok(adminEjs.includes('mikrotik-network.js?v=mikrotik-resilience-20261218'));
});

// =============================================================================
// IP Pools -> Sync from Router: unmanaged/overlapping router pools import
// =============================================================================

function loadIpPoolController(fixture) {
  const Module = require('node:module');
  const file = path.resolve(__dirname, '../controllers/ipPoolController.js');
  const original = Module._load;
  const f = fixture || {};
  const calls = { dbInsert: [], dbUpdate: [], dbRename: [], dbDelete: [], cacheUpdate: [], routerWrites: [] };
  const db = { async query(sql, params) {
    if (/UPDATE router_devices/i.test(sql)) { calls.cacheUpdate.push({ sql, params }); return { rowCount: 1 }; }
    if (/UPDATE ip_pools SET name=/i.test(sql)) { calls.dbRename.push({ sql, params }); return { rowCount: 1 }; }
    if (/UPDATE ip_pools SET ranges=/i.test(sql)) {
      const exists = (f.savedPools || []).some(r => String(r.name || '').toLowerCase() === String(params[5] || '').toLowerCase());
      calls.dbUpdate.push({ sql, params, rowCount: exists ? 1 : 0 });
      return { rowCount: exists ? 1 : 0 };
    }
    if (/INSERT INTO ip_pools/i.test(sql)) { calls.dbInsert.push({ sql, params }); return { rowCount: 1 }; }
    if (/DELETE FROM ip_pools/i.test(sql)) { calls.dbDelete.push({ sql, params }); return { rowCount: 1 }; }
    if (sql.includes('FROM ip_pools')) return { rows: f.savedPools || [] };
    return { rows: [] };
  } };
  const mikrotik = {
    async getIpPools() { return f.livePools || []; },
    async getUsedIpPools() { return []; },
    async getRouterIdentity() { return f.identity || 'RB4011'; },
    async createIpPool(data) { calls.routerWrites.push({ op: 'create', data }); return data; },
    async updateIpPool(id, data) { calls.routerWrites.push({ op: 'update', id, data }); return { id, ...data }; },
    async deleteIpPool(name) { calls.routerWrites.push({ op: 'delete', name }); return { name }; }
  };
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === file && request === '../db') return db;
    if (parent && parent.filename === file && request === '../services/mikrotikService') return mikrotik;
    return original.call(this, request, parent, isMain);
  };
  try { return { controller: require(file), calls }; }
  finally { Module._load = original; }
}
function poolRecorder() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('Sync from Router imports unmanaged overlapping dhcp_pool8 instead of skipping it', async () => {
  const savedPools = [
    { name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254', local_address: '10.71.0.1', subnet: '10.71.0.0/24', device_name: 'RB4011', next_pool: 'none' },
    { name: '100 Mbps', ranges: '10.20.0.2-10.20.0.254', local_address: '10.20.0.1', subnet: '10.20.0.0/24', device_name: 'RB4011', next_pool: 'none' }
  ];
  // dhcp_pool8 first on purpose: import must not depend on router list order.
  const livePools = [
    { id: '*8', name: 'dhcp_pool8', ranges: '10.71.0.2-10.71.0.254', nextPool: 'none' },
    { id: '*2', name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254', nextPool: 'none' },
    { id: '*3', name: '100 Mbps', ranges: '10.20.0.2-10.20.0.254', nextPool: 'none' }
  ];
  const { controller, calls } = loadIpPoolController({ livePools, savedPools });
  const res = poolRecorder();
  await controller.syncFromMikrotik({ tenantId: 1 }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.imported, 1);
  assert.deepEqual(res.body.importedNames, ['dhcp_pool8']);
  assert.equal(res.body.updated, 2);
  assert.equal(res.body.skipped, 0);
  assert.equal(res.body.failed, 0);
  assert.deepEqual(res.body.overlaps, [
    { name: 'dhcp_pool8', overlapsWith: ['Hotspot'] },
    { name: 'Hotspot', overlapsWith: ['dhcp_pool8'] }
  ]);
  assert.match(res.body.message, /Imported: 1 \(dhcp_pool8\), Updated: 2\./);
  assert.match(res.body.message, /Overlap Conflict: dhcp_pool8 overlaps Hotspot/);
  // Imported with its real name/range/device, tenant-scoped.
  assert.equal(calls.dbInsert.length, 1);
  assert.equal(calls.dbInsert[0].params[0], 'dhcp_pool8');
  assert.equal(calls.dbInsert[0].params[1], '10.71.0.2-10.71.0.254');
  assert.equal(calls.dbInsert[0].params[4], 'RB4011');
  assert.equal(calls.dbInsert[0].params[6], 1);
  // No rename of Hotspot, no router writes, no deletes.
  assert.equal(calls.dbRename.length, 0);
  assert.equal(calls.routerWrites.length, 0);
  assert.equal(calls.dbDelete.length, 0);
  // Topology cache ipPools slice refreshed from the same live fetch.
  assert.equal(res.body.cacheRefreshed, true);
  assert.equal(calls.cacheUpdate.length, 1);
  assert.match(calls.cacheUpdate[0].sql, /resource_cache_json=jsonb_set/);
  assert.match(calls.cacheUpdate[0].sql, /tenant_id=\$2/);
  assert.deepEqual(JSON.parse(calls.cacheUpdate[0].params[0]).map(p => p.name), ['dhcp_pool8', 'Hotspot', '100 Mbps']);
  assert.equal(calls.cacheUpdate[0].params[1], 1);
});

test('Sync from Router flags partial overlaps and reports all-up-to-date honestly', async () => {
  const savedPools = [
    { name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254', local_address: '10.71.0.1', subnet: '10.71.0.0/24', device_name: 'RB4011', next_pool: 'none' }
  ];
  const livePools = [
    { id: '*2', name: 'Hotspot', ranges: '10.71.0.2-10.71.0.254', nextPool: 'none' },
    { id: '*9', name: 'dhcp_pool9', ranges: '10.71.0.100-10.71.0.150', nextPool: 'none' }
  ];
  const first = loadIpPoolController({ livePools, savedPools });
  const res1 = poolRecorder();
  await first.controller.syncFromMikrotik({ tenantId: 1 }, res1);
  assert.equal(res1.body.imported, 1);
  assert.deepEqual(res1.body.overlaps[0], { name: 'Hotspot', overlapsWith: ['dhcp_pool9'] });
  assert.equal(first.controller.poolRangesOverlap('10.71.0.2-10.71.0.254', '10.71.1.0/24'), false);

  const second = loadIpPoolController({ livePools: [livePools[0]], savedPools });
  const res2 = poolRecorder();
  await second.controller.syncFromMikrotik({ tenantId: 1 }, res2);
  assert.equal(res2.body.imported, 0);
  assert.equal(res2.body.updated, 1);
  assert.match(res2.body.message, /All 1 pools up to date \(Updated: 1\)\./);
});

test('Delete removes only the target overlapping pool from router and panel', async () => {
  const { controller, calls } = loadIpPoolController({});
  const res = poolRecorder();
  await controller.remove({ tenantId: 1, params: { id: 'dhcp_pool8' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.deletedFrom, 'both');
  assert.deepEqual(calls.routerWrites, [{ op: 'delete', name: 'dhcp_pool8' }]);
  assert.equal(calls.dbDelete.length, 1);
  assert.deepEqual(calls.dbDelete[0].params, ['RB4011', 'dhcp_pool8', 1]);
  assert.match(calls.dbDelete[0].sql, /tenant_id=\$3/);
  assert.ok(!JSON.stringify(calls).includes('Hotspot'), 'Hotspot untouched');
});

test('IP Pools sync UI: runAction spinner, toast summary, red Overlap Conflict badge', () => {
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  assert.ok(adminJs.includes("window.jsonFetchStrict('/api/ip-pools/sync'"), 'sync uses strict fetch');
  assert.ok(adminJs.includes("FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'})"), 'sync button spinner via runAction');
  assert.ok(adminJs.includes('Imported: '), 'toast shows imported count');
  assert.ok(adminJs.includes('showCustomerActionToast(summary)'), 'inline toast summary');
  assert.ok(adminJs.includes('text-bg-danger'), 'overlap badge is red');
  assert.ok(adminJs.includes('Overlap Conflict: '), 'Overlap Conflict badge label');
  assert.ok(adminEjs.includes('admin-app.js?v=no-sync-expired-btn-20261219'), 'cache buster bumped');
});

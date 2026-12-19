'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const mikrotikService = require('../services/mikrotikService');
const cacheService = require('../services/routerResourceCacheService');
const networkController = require('../controllers/mikrotikNetworkController');
const popController = require('../controllers/popController');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

// =========================================================================
// 1. DB-First Resource Cache, Live Telemetry & Offline Fallback
// =========================================================================

test('DB-first resource cache serves cached resources without hitting MikroTik and falls back cleanly when offline', async () => {
  const origQuery = db.query;
  const origGetRuntime = mikrotikService.runtimePool.getRuntime;

  let runtimeCalls = 0;
  const cachedPayload = {
    interfaces: [{ id: '*1', name: 'ether1', type: 'ether', running: true, disabled: false, dynamic: false }],
    vlans: [{ id: '*A', name: 'vlan100', vlanId: 100, interface: 'ether1', running: true, disabled: false }],
    bridges: [{ id: '*B', name: 'bridge-lan', protocolMode: 'rstp', vlanFiltering: false, pvid: 1 }],
    bridgePorts: [{ id: '*C', bridge: 'bridge-lan', interface: 'ether2', pvid: 1, disabled: false, dynamic: false }],
    pppoeServers: [{ id: '*D', serviceName: 'pppoe-main', interface: 'vlan100', defaultProfile: 'default', disabled: false }],
    hotspotServers: [{ id: '*E', name: 'hs-main', interface: 'bridge-lan', addressPool: 'hs-pool', profile: 'default', disabled: false }],
    ipPools: [{ id: '*F', name: 'pppoe-pool', ranges: '10.10.0.2-10.10.0.254' }],
    firewall: {
      filter: [
        { id: '*10', chain: 'input', action: 'accept', connectionState: 'established,related', disabled: false, dynamic: false },
        { id: '*11', chain: 'forward', action: 'drop', dstPort: '25', disabled: false, dynamic: false }
      ],
      nat: [],
      mangle: []
    },
    syncedAt: '2026-12-18T05:00:00.000Z'
  };

  db.query = async (sql) => {
    if (/FROM\s+router_devices/i.test(sql)) {
      return {
        rows: [{
          id: 4, tenant_id: 2, router_name: 'Core-1', host: '10.0.0.1', api_port: 8728, api_type: 'native_api',
          is_active: true, status: 'online', board_model: 'CCR2004', ros_version: '7.15',
          resource_cache_json: cachedPayload, resource_cached_at: '2026-12-18T05:00:00.000Z',
          telemetry_json: { cpuLoad: 12, memoryUsagePercent: 34, uptime: '5d1h', activePppoeSessions: 42, activeHotspotSessions: 8 },
          telemetry_cached_at: '2026-12-18T05:00:00.000Z'
        }]
      };
    }
    return { rows: [] };
  };
  mikrotikService.runtimePool.getRuntime = async () => {
    runtimeCalls++;
    throw new Error('ETIMEDOUT router offline');
  };

  try {
    // 1. Default read (refresh=false): serves DB cache, ZERO MikroTik calls!
    const fast = await cacheService.getCachedResources({ tenantId: 2, routerId: 4, refresh: false });
    assert.equal(runtimeCalls, 0);
    assert.equal(fast.cached, true);
    assert.equal(fast.offline, false);
    assert.equal(fast.resources.pppoeServers[0].serviceName, 'pppoe-main');
    assert.equal(fast.resources.firewall.filter[0].protected, true, 'established,related input rule must be annotated as protected');
    assert.equal(fast.resources.firewall.filter[1].protected, false, 'normal forward smtp drop rule must not be locked');

    // 2. Explicit refresh when router is offline: returns offline=true with cached data (never crashes!)
    const offline = await cacheService.getCachedResources({ tenantId: 2, routerId: 4, refresh: true });
    assert.equal(runtimeCalls, 1);
    assert.equal(offline.offline, true);
    assert.equal(offline.cached, true);
    assert.equal(offline.resources.vlans[0].vlanId, 100);
    assert.match(offline.warning, /ETIMEDOUT/i);

    // 3. Telemetry offline fallback serves DB telemetry_json cleanly
    cacheService._clearTelemetryMemoryCache();
    const tel = await cacheService.getLiveTelemetry({ tenantId: 2, routerId: 4, force: true });
    assert.equal(tel.offline, true);
    assert.equal(tel.telemetry.cpuLoad, 12);
    assert.equal(tel.telemetry.activePppoeSessions, 42);
  } finally {
    db.query = origQuery;
    mikrotikService.runtimePool.getRuntime = origGetRuntime;
    cacheService._clearTelemetryMemoryCache();
  }
});

// =========================================================================
// 2. RouterOS 7 CRUD Methods in MikroTikService
// =========================================================================

test('MikroTikService RouterOS 7 CRUD methods emit exact native API commands for Servers, VLANs, Bridges & Firewall', async () => {
  const calls = [];
  const runtime = new mikrotikService.MikroTikService('9');
  runtime._withConnection = async (_op, fn) => {
    const fakeConn = {
      async write(cmd, params) {
        calls.push({ cmd, params });
        if (cmd.endsWith('/print')) return [];
        return [];
      }
    };
    return fn(fakeConn);
  };

  await runtime.createPppoeServer({ serviceName: 'pppoe-1', interface: 'vlan100', defaultProfile: 'default', oneSessionPerHost: true });
  await runtime.togglePppoeServer('*1', true);
  await runtime.deletePppoeServer('*1');

  await runtime.createHotspotServer({ name: 'hs-1', interface: 'bridge-hs', addressPool: 'hs-pool', profile: 'hsprof1' });
  await runtime.toggleHotspotServer('*2', false);
  await runtime.deleteHotspotServer('*2');

  await runtime.createVlan({ name: 'vlan200', vlanId: 200, interface: 'sfp-sfpplus1' });
  await runtime.updateVlan('*3', { vlanId: 201, comment: 'OLT-2' });
  await runtime.deleteVlan('*3');

  await runtime.createBridge({ name: 'bridge-core', protocolMode: 'rstp', vlanFiltering: false });
  await runtime.addBridgePort({ bridge: 'bridge-core', interface: 'ether3', pvid: 1 });
  await runtime.removeBridgePort('*4');
  await runtime.deleteBridge('*5');

  await runtime.addFirewallRule('filter', { chain: 'forward', action: 'drop', protocol: 'tcp', dstPort: '25', placeBefore: '*10', comment: 'block smtp' });
  await runtime.toggleFirewallRule('nat', '*6', true);
  await runtime.deleteFirewallRule('mangle', '*7');

  const cmds = calls.map(c => c.cmd);
  assert.deepEqual(cmds, [
    '/interface/pppoe-server/server/add',
    '/interface/pppoe-server/server/set',
    '/interface/pppoe-server/server/remove',
    '/ip/hotspot/add',
    '/ip/hotspot/set',
    '/ip/hotspot/remove',
    '/interface/vlan/add',
    '/interface/vlan/set',
    '/interface/vlan/remove',
    '/interface/bridge/add',
    '/interface/bridge/port/add',
    '/interface/bridge/port/remove',
    '/interface/bridge/remove',
    '/ip/firewall/filter/add',
    '/ip/firewall/nat/set',
    '/ip/firewall/mangle/remove'
  ]);

  // Verify place-before and RouterOS yes/no booleans
  const pppoeAdd = calls[0].params;
  assert.ok(pppoeAdd.includes('=service-name=pppoe-1'));
  assert.ok(pppoeAdd.includes('=one-session-per-host=yes'));
  const fwAdd = calls[13].params;
  assert.ok(fwAdd.includes('=place-before=*10'));
  assert.ok(fwAdd.includes('=dst-port=25'));
});

// =========================================================================
// 3. Firewall Lockout Guardrails & Bridge/VLAN Safety Checks
// =========================================================================

test('Firewall lockout guardrails strictly block disabling/deleting critical API, Winbox, SSH, VPN, established, dynamic & sole masquerade rules', () => {
  const router = { api_port: 18728 };

  // Dynamic rule -> 409 FIREWALL_RULE_DYNAMIC_READONLY
  assert.throws(
    () => cacheService.assertFirewallRuleMutationAllowed({ id: '*1', table: 'filter', chain: 'forward', action: 'accept', dynamic: true }, 'delete', router),
    err => err.statusCode === 409 && err.code === 'FIREWALL_RULE_DYNAMIC_READONLY'
  );

  // Critical management ports (custom API port 18728, standard 8728/8729, Winbox 8291, SSH 22, VPN 443/1723/13231)
  for (const port of ['18728', '8728', '8729', '8291', '22', '443', '1723', '13231', '8000-8300']) {
    assert.throws(
      () => cacheService.assertFirewallRuleMutationAllowed({ id: '*2', table: 'filter', chain: 'input', action: 'accept', dstPort: port, dynamic: false }, 'disable', router),
      err => err.statusCode === 403 && err.code === 'FIREWALL_LOCKOUT_PROTECTED',
      'Must protect port ' + port
    );
  }

  // input established,related
  assert.throws(
    () => cacheService.assertFirewallRuleMutationAllowed({ id: '*3', table: 'filter', chain: 'input', action: 'accept', connectionState: 'established,related', dynamic: false }, 'delete', router),
    err => err.statusCode === 403 && err.code === 'FIREWALL_LOCKOUT_PROTECTED'
  );

  // System comments (defconf, faz-system, faz-vpn, faz-temp-forward:)
  for (const comment of ['defconf: accept established', 'faz-system management', 'faz-vpn uplink', 'faz-temp-forward:99']) {
    assert.throws(
      () => cacheService.assertFirewallRuleMutationAllowed({ id: '*4', table: 'filter', chain: 'forward', action: 'accept', comment, dynamic: false }, 'delete', router),
      err => err.statusCode === 403 && err.code === 'FIREWALL_LOCKOUT_PROTECTED',
      'Must protect comment: ' + comment
    );
  }

  // Sole active srcnat masquerade rule
  const natList = [{ id: '*5', table: 'nat', chain: 'srcnat', action: 'masquerade', disabled: false, dynamic: false }];
  assert.throws(
    () => cacheService.assertFirewallRuleMutationAllowed(natList[0], 'disable', router, natList),
    err => err.statusCode === 403 && err.code === 'FIREWALL_LOCKOUT_PROTECTED'
  );

  // Unconditional input drop WITHOUT higher-priority management accept -> blocked!
  assert.throws(
    () => cacheService.assertFirewallRuleAddSafe('filter', { chain: 'input', action: 'drop' }, [], router),
    err => err.statusCode === 403 && err.code === 'FIREWALL_UNCONDITIONAL_INPUT_DROP_BLOCKED'
  );

  // Unconditional input drop WITH higher-priority established,related accept -> allowed!
  assert.doesNotThrow(() => {
    cacheService.assertFirewallRuleAddSafe('filter', { chain: 'input', action: 'drop' }, [
      { id: '*1', chain: 'input', action: 'accept', connectionState: 'established,related', disabled: false }
    ], router);
  });

  // Safe user rule mutation -> allowed!
  assert.doesNotThrow(() => {
    cacheService.assertFirewallRuleMutationAllowed({ id: '*9', table: 'filter', chain: 'forward', action: 'drop', dstPort: '25', comment: 'block spam', dynamic: false }, 'delete', router);
  });
});

test('Bridge vlan-filtering requires explicit confirmation and deleting in-use VLAN returns 409 INTERFACE_IN_USE', async () => {
  const origQuery = db.query;
  db.query = async (sql) => {
    if (/FROM\s+router_devices/i.test(sql)) {
      return {
        rows: [{
          id: 5, tenant_id: 1, router_name: 'Core', host: '10.0.0.1', api_port: 8728,
          resource_cache_json: {
            vlans: [{ id: '*V1', name: 'vlan100', vlanId: 100, interface: 'ether1' }],
            pppoeServers: [{ id: '*P1', serviceName: 'pppoe-main', interface: 'vlan100', disabled: false }]
          }
        }]
      };
    }
    return { rows: [] };
  };

  try {
    // Bridge vlan-filtering without confirmVlanFiltering -> 409
    const resBridge = makeRes();
    await tenantContext.runWithTenant({ tenantId: 1, slug: 'root' }, () =>
      networkController.createBridge({
        tenantId: 1, params: { routerId: '5' },
        body: { name: 'br-test', vlanFiltering: true }
      }, resBridge)
    );
    assert.equal(resBridge.statusCode, 409);
    assert.equal(resBridge.body.code, 'BRIDGE_VLAN_FILTERING_CONFIRM_REQUIRED');

    // Deleting VLAN referenced by active PPPoE server -> 409 INTERFACE_IN_USE
    const resVlan = makeRes();
    await tenantContext.runWithTenant({ tenantId: 1, slug: 'root' }, () =>
      networkController.deleteVlan({
        tenantId: 1, params: { routerId: '5', itemId: '*V1' }, query: {}, body: {}
      }, resVlan)
    );
    assert.equal(resVlan.statusCode, 409);
    assert.equal(resVlan.body.code, 'INTERFACE_IN_USE');
    assert.match(resVlan.body.message, /pppoe-main/);
  } finally {
    db.query = origQuery;
  }
});

// =========================================================================
// 4. POP Advanced Dynamic Dropdowns & /api/pops/router-resources
// =========================================================================

test('GET /api/pops/router-resources serves DB-cached router options + DB ip_pools and fails closed without tenant', async () => {
  // Missing tenant -> fail closed 400
  {
    const res = makeRes();
    await popController.routerResources({ query: {}, session: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'TENANT_REQUIRED');
  }

  const origQuery = db.query;
  db.query = async (sql) => {
    if (/FROM\s+ip_pools/i.test(sql)) {
      return { rows: [{ name: 'pool-db-1', ranges: '10.20.0.2-10.20.0.254' }] };
    }
    if (/FROM\s+router_devices/i.test(sql)) {
      return {
        rows: [{
          id: 7, tenant_id: 3, router_name: 'Edge-7', host: '10.0.0.7', api_port: 8728,
          resource_cached_at: '2026-12-18T05:00:00.000Z',
          resource_cache_json: {
            pppoeServers: [{ id: '*1', serviceName: 'pppoe-uttara', interface: 'vlan10', disabled: false }],
            hotspotServers: [{ id: '*2', name: 'hs-uttara', interface: 'bridge-hs', disabled: false }],
            vlans: [{ id: '*3', name: 'vlan10', vlanId: 10, interface: 'ether1' }],
            ipPools: [{ name: 'pool-router-2', ranges: '10.30.0.2-10.30.0.254' }],
            syncedAt: '2026-12-18T05:00:00.000Z'
          }
        }]
      };
    }
    return { rows: [] };
  };

  try {
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () =>
      popController.routerResources({ tenantId: 3, query: { routerId: '7' } }, res)
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.cached, true);
    assert.equal(res.body.pppoeServers[0].serviceName, 'pppoe-uttara');
    assert.equal(res.body.hotspotServers[0].name, 'hs-uttara');
    assert.equal(res.body.vlans[0].vlanId, 10);
    assert.deepEqual(res.body.ipPools.map(p => p.name), ['pool-db-1', 'pool-router-2']);
  } finally {
    db.query = origQuery;
  }
});

test('POP Network & Hardware UI uses 100% dynamic dropdowns, fixes /mikrotik/devices bug, and focuses on Reseller POPs', () => {
  const popJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.match(popJs, /apiRequest\('\/mikrotik\/devices'\)/, 'Must use /api/mikrotik/devices (not broken /api/mikrotik)');
  assert.doesNotMatch(popJs, /apiRequest\('\/mikrotik'\)/, 'Broken /api/mikrotik call must be gone');
  assert.doesNotMatch(popJs, /Company Own \(Direct\)/);
  assert.match(popJs, /Assigned Reseller/);
  assert.match(popJs, /Optional\. Leave unassigned now and invite or assign a reseller later\./);
  assert.match(popJs, /\/pops\/router-resources/);
  assert.doesNotMatch(popJs, /id="fprPopVlan"/, 'Manual/shared VLAN dropdown must be removed from POP modal');
  assert.match(popJs, /<select class="form-select" name="hotspot_server" id="fprHotspotServer"/, 'Hotspot Server must be a dynamic dropdown');
  assert.match(popJs, /<select class="form-select" name="pppoe_server" id="fprPppoeServer"/, 'PPPoE Server must be a dynamic dropdown');
  assert.doesNotMatch(popJs, /<input[^>]+id="fprHotspotServer"/, 'Manual text Hotspot Server input must be removed');
  assert.match(popJs, /id="fprPopRouterSyncBtn"/, 'Must provide 1-click Sync from Router button');
  assert.match(popJs, /routerSelectEl\.onchange/, 'Changing MikroTik Device must reload router resources dynamically');
});

// =========================================================================
// 5. Sidebar Parity, OLT Separation, i18n Parity & Runtime VM Render Test
// =========================================================================

test('Device List sidebar parity across admin.ejs and admin-shell-open.ejs keeps MikroTik & OLT in right-side context rail', () => {
  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  const shellOpen = fs.readFileSync(path.join(__dirname, '..', 'views', 'partials', 'admin-shell-open.ejs'), 'utf8');
  const adminAppJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  for (const [label, src] of [['admin.ejs', adminEjs], ['admin-shell-open.ejs', shellOpen]]) {
    assert.ok(src.includes('id="device-list-submenu"'), label + ' must keep Device List submenu');
    assert.ok(src.includes('href="/admin/network/mikrotik-devices"'), label + ' missing MikroTik Routers link');
    assert.ok(src.includes('href="/admin/olt/dashboard"'), label + ' missing OLT Devices link');
  }
  for (const href of ['/admin/network/mikrotik-devices', '/admin/network/servers', '/admin/network/vlans-bridges', '/admin/network/firewall', '/admin/packages', '/admin/network/ip-pools', '/admin/network/diagram']) {
    assert.ok(adminAppJs.includes("href: '" + href + "'"), 'admin-app.js missing MikroTik rail link ' + href);
  }
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'locales', 'en.json'), 'utf8'));
  const bn = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'locales', 'bn.json'), 'utf8'));
  for (const k of ['network_servers', 'network_vlans_bridges', 'network_firewall']) {
    assert.ok(en[k] && bn[k], 'Locale key missing: ' + k);
  }
});

test('mikrotik-network.js executes loadNetworkServers, loadNetworkVlansBridges & loadNetworkFirewall cleanly in vm', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mikrotik-network.js'), 'utf8');
  const byId = new Map();
  function makeEl(tag, id) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '',
      innerHTML: '',
      textContent: '',
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      setAttribute() {},
      appendChild(c) { if (c && c.id) byId.set(c.id, c); return c; },
      remove() {},
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
    if (id) byId.set(id, el);
    return el;
  }
  const dynamic = makeEl('div', 'dynamicPageContent');
  const head = makeEl('head', '');
  const body = makeEl('body', '');

  const sandbox = {
    window: null,
    location: { search: '?routerId=1', pathname: '/admin/network/servers' },
    document: {
      head, body,
      getElementById: id => byId.get(id) || null,
      createElement: tag => makeEl(tag, '')
    },
    fetch: async (url) => ({
      ok: true,
      status: 200,
      async json() {
        if (String(url).includes('/api/mikrotik/devices')) {
          return { success: true, devices: [{ id: 1, router_name: 'Core-1', host: '10.0.0.1', api_port: 8728, is_active: true }] };
        }
        return {
          success: true,
          cached: true,
          offline: false,
          cachedAt: '2026-12-18T05:00:00.000Z',
          router: { id: '1', router_name: 'Core-1', host: '10.0.0.1', api_port: 8728 },
          resources: {
            interfaces: [{ id: '*1', name: 'ether1', type: 'ether', running: true, disabled: false, dynamic: false }],
            vlans: [{ id: '*V1', name: 'vlan100', vlanId: 100, interface: 'ether1', running: true, disabled: false }],
            bridges: [{ id: '*B1', name: 'bridge-lan', protocolMode: 'rstp', vlanFiltering: false, pvid: 1 }],
            bridgePorts: [{ id: '*BP1', bridge: 'bridge-lan', interface: 'ether1', pvid: 1, disabled: false, dynamic: false }],
            pppoeServers: [{ id: '*P1', serviceName: 'pppoe-main', interface: 'vlan100', defaultProfile: 'default', disabled: false }],
            pppProfiles: [{ name: 'default' }],
            hotspotServers: [{ id: '*H1', name: 'hs1', interface: 'bridge-lan', addressPool: 'hs-pool', profile: 'default', disabled: false }],
            hotspotServerProfiles: [{ name: 'default' }],
            ipPools: [{ name: 'hs-pool', ranges: '10.50.0.2-10.50.0.254' }],
            firewall: {
              filter: [
                { id: '*F1', chain: 'input', action: 'accept', connectionState: 'established,related', protected: true, protectionReasons: ['Protects active sessions'], dynamic: false, disabled: false, bytes: 1024, packets: 12 },
                { id: '*F2', chain: 'forward', action: 'drop', dstPort: '25', protected: false, protectionReasons: [], dynamic: false, disabled: false, bytes: 0, packets: 0 }
              ],
              nat: [],
              mangle: []
            }
          }
        };
      }
    }),
    console, setTimeout, clearTimeout, URL, URLSearchParams, encodeURIComponent, decodeURIComponent,
    Number, String, Boolean, Array, Object, Date, Math, JSON, Error, Promise, Set, Map, RegExp
  };
  sandbox.window = sandbox;
  sandbox.hideAdminViews = () => {};
  sandbox.removeHotspotView = () => {};
  sandbox.setPageTitleSafe = () => {};
  sandbox.FazDirtySave = { attach() {}, runAction: (_b, fn) => fn() };

  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'public/js/mikrotik-network.js' });

  await sandbox.loadNetworkServers('1');
  assert.match(dynamic.innerHTML, /pppoe-main/);
  assert.match(dynamic.innerHTML, /PPPoE &amp; Hotspot Servers/);

  await sandbox.loadNetworkVlansBridges('1');
  assert.match(dynamic.innerHTML, /vlan100/);
  assert.match(dynamic.innerHTML, /VLANs &amp; Bridges/);

  await sandbox.loadNetworkFirewall('1');
  assert.match(dynamic.innerHTML, /Lockout Guard Active/);
  assert.match(dynamic.innerHTML, /Protected/);
});

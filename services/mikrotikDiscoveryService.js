'use strict';

function toBool(value) {
  if (value === true) return true;
  const s = String(value ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

function toNum(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toStr(value, fallback = '') {
  const s = String(value ?? '').trim();
  return s || fallback;
}

function parseIpv4(ip) {
  const clean = String(ip || '').split('/')[0].trim();
  const parts = clean.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function ipInCidr(ip, cidr) {
  const ipNum = parseIpv4(ip);
  if (ipNum === null) return false;
  const [netStr, prefixStr] = String(cidr || '').split('/');
  const netNum = parseIpv4(netStr);
  const prefix = Number(prefixStr);
  if (netNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipNum & mask) >>> 0) === ((netNum & mask) >>> 0);
}

function extractGatewayInterface(route, addresses) {
  const immediate = toStr(route['immediate-gw'] || route.immediateGw);
  if (immediate.includes('%')) {
    const iface = immediate.split('%').slice(1).join('%').trim();
    if (iface) return iface;
  }
  const gwField = toStr(route.gateway);
  if (gwField.includes('%')) {
    const iface = gwField.split('%').slice(1).join('%').trim();
    if (iface) return iface;
  }
  if (gwField && parseIpv4(gwField) === null && !gwField.includes(':')) {
    return gwField;
  }
  const gwIp = gwField.split(',')[0].trim();
  if (gwIp && parseIpv4(gwIp) !== null) {
    for (const addr of addresses) {
      if (!addr.disabled && ipInCidr(gwIp, addr.address)) {
        return addr.interface;
      }
    }
  }
  return '';
}

function buildDiscoverySnapshot(raw = {}, meta = {}) {
  const res = Array.isArray(raw.resources) ? (raw.resources[0] || {}) : (raw.resources || {});
  const identityRow = Array.isArray(raw.identity) ? (raw.identity[0] || {}) : (raw.identity || {});

  const totalMemBytes = toNum(res['total-memory'] ?? res.totalMemory, 0);
  const freeMemBytes = toNum(res['free-memory'] ?? res.freeMemory, 0);
  const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
  const memPct = totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 100) : 0;

  const system = {
    identity: toStr(identityRow.name || meta.identity || meta.router_name, 'MikroTik'),
    boardName: toStr(res['board-name'] || res.boardName || meta.board_model, 'RouterOS'),
    version: toStr(res.version, 'Unknown'),
    architecture: toStr(res['architecture-name'] || res.architectureName, ''),
    cpuLoad: toNum(res['cpu-load'] ?? res.cpuLoad, 0),
    cpuCount: toNum(res['cpu-count'] ?? res.cpuCount, 1),
    uptime: toStr(res.uptime, '—'),
    totalMemoryMb: totalMemBytes ? Math.round(totalMemBytes / 1048576) : 0,
    usedMemoryMb: usedMemBytes ? Math.round(usedMemBytes / 1048576) : 0,
    freeMemoryMb: freeMemBytes ? Math.round(freeMemBytes / 1048576) : 0,
    memoryUsagePercent: memPct
  };

  // Addresses
  const addresses = (Array.isArray(raw.addresses) ? raw.addresses : []).map(a => ({
    id: toStr(a['.id']),
    address: toStr(a.address),
    network: toStr(a.network),
    interface: toStr(a.interface),
    actualInterface: toStr(a['actual-interface'] || a.interface),
    disabled: toBool(a.disabled),
    dynamic: toBool(a.dynamic),
    comment: toStr(a.comment)
  })).filter(a => a.address);

  const addressesByIface = new Map();
  for (const a of addresses) {
    if (a.disabled) continue;
    const key = a.interface.toLowerCase();
    if (!addressesByIface.has(key)) addressesByIface.set(key, []);
    addressesByIface.get(key).push(a.address);
  }

  // Routes & default gateways
  const routes = (Array.isArray(raw.routes) ? raw.routes : []).map(r => {
    const dst = toStr(r['dst-address'] || r.dstAddress);
    const active = r.active !== undefined ? toBool(r.active) : !toBool(r.disabled);
    const disabled = toBool(r.disabled);
    const gateway = toStr(r.gateway);
    const gatewayInterface = extractGatewayInterface(r, addresses);
    return {
      dstAddress: dst,
      gateway,
      gatewayInterface,
      distance: toNum(r.distance, 1),
      active,
      disabled,
      dynamic: toBool(r.dynamic),
      routingTable: toStr(r['routing-table'] || r['routing-mark'], 'main'),
      comment: toStr(r.comment),
      isDefault: dst === '0.0.0.0/0'
    };
  });

  const defaultRoutes = routes.filter(r => r.isDefault && !r.disabled);
  const wanRouteInterfaces = new Set(
    defaultRoutes
      .filter(r => r.gatewayInterface)
      .map(r => r.gatewayInterface.toLowerCase())
  );

  // Interface list members (WAN / LAN classification)
  const wanListInterfaces = new Set();
  const lanListInterfaces = new Set();
  for (const m of (Array.isArray(raw.interfaceLists) ? raw.interfaceLists : [])) {
    if (toBool(m.disabled)) continue;
    const listName = toStr(m.list).toLowerCase();
    const ifaceName = toStr(m.interface).toLowerCase();
    if (!ifaceName) continue;
    if (/(wan|internet|uplink|isp|outside|ext)/i.test(listName)) wanListInterfaces.add(ifaceName);
    else if (/(lan|local|inside|internal|client|pppoe|hotspot|olt)/i.test(listName)) lanListInterfaces.add(ifaceName);
  }

  // Services: PPPoE, Hotspot, DHCP, VPN
  const pppActive = Array.isArray(raw.pppActive) ? raw.pppActive : [];
  const activePppoeCount = pppActive.filter(s => toStr(s.service, 'pppoe').toLowerCase() === 'pppoe').length;
  const activeVpnSessions = pppActive.filter(s => toStr(s.service).toLowerCase() !== 'pppoe');

  const pppoeServers = (Array.isArray(raw.pppoeServers) ? raw.pppoeServers : []).map(s => ({
    serviceName: toStr(s['service-name'] || s.serviceName, 'pppoe'),
    interface: toStr(s.interface),
    defaultProfile: toStr(s['default-profile'], 'default'),
    oneSessionPerHost: toBool(s['one-session-per-host']),
    disabled: toBool(s.disabled)
  }));

  const hotspotActiveCount = Array.isArray(raw.hotspotActive) ? raw.hotspotActive.length : 0;
  const hotspotServers = (Array.isArray(raw.hotspotServers) ? raw.hotspotServers : []).map(h => ({
    name: toStr(h.name),
    interface: toStr(h.interface),
    addressPool: toStr(h['address-pool']),
    profile: toStr(h.profile, 'default'),
    disabled: toBool(h.disabled)
  }));

  const dhcpServers = (Array.isArray(raw.dhcpServers) ? raw.dhcpServers : []).map(d => ({
    name: toStr(d.name),
    interface: toStr(d.interface),
    addressPool: toStr(d['address-pool']),
    leaseTime: toStr(d['lease-time']),
    disabled: toBool(d.disabled)
  }));

  const vpnTunnels = [];
  for (const s of (Array.isArray(raw.sstpClients) ? raw.sstpClients : [])) {
    vpnTunnels.push({
      type: 'sstp-client',
      name: toStr(s.name),
      connectTo: toStr(s['connect-to']),
      running: toBool(s.running),
      disabled: toBool(s.disabled)
    });
  }
  for (const w of (Array.isArray(raw.wireguard) ? raw.wireguard : [])) {
    vpnTunnels.push({
      type: 'wireguard',
      name: toStr(w.name),
      listenPort: toNum(w['listen-port'], 0),
      running: toBool(w.running),
      disabled: toBool(w.disabled)
    });
  }
  for (const l of (Array.isArray(raw.l2tpClients) ? raw.l2tpClients : [])) {
    vpnTunnels.push({
      type: 'l2tp-client',
      name: toStr(l.name),
      connectTo: toStr(l['connect-to']),
      running: toBool(l.running),
      disabled: toBool(l.disabled)
    });
  }

  // Bound services lookup by interface
  const servicesByIface = new Map();
  const addServiceTag = (ifaceName, label) => {
    const key = toStr(ifaceName).toLowerCase();
    if (!key) return;
    if (!servicesByIface.has(key)) servicesByIface.set(key, []);
    const arr = servicesByIface.get(key);
    if (!arr.includes(label)) arr.push(label);
  };
  pppoeServers.filter(s => !s.disabled).forEach(s => addServiceTag(s.interface, 'PPPoE (' + s.serviceName + ')'));
  hotspotServers.filter(h => !h.disabled).forEach(h => addServiceTag(h.interface, 'Hotspot (' + h.name + ')'));
  dhcpServers.filter(d => !d.disabled).forEach(d => addServiceTag(d.interface, 'DHCP (' + d.name + ')'));

  // Bridges & Bridge Ports
  const bridgePorts = (Array.isArray(raw.bridgePorts) ? raw.bridgePorts : []).map(p => ({
    bridge: toStr(p.bridge),
    interface: toStr(p.interface),
    pvid: toNum(p.pvid, 1),
    hw: toBool(p.hw),
    disabled: toBool(p.disabled),
    dynamic: toBool(p.dynamic),
    comment: toStr(p.comment)
  }));

  const bridgeMemberToBridge = new Map();
  for (const p of bridgePorts) {
    if (!p.disabled && p.interface) bridgeMemberToBridge.set(p.interface.toLowerCase(), p.bridge);
  }

  const bridges = (Array.isArray(raw.bridges) ? raw.bridges : []).map(b => {
    const name = toStr(b.name);
    const key = name.toLowerCase();
    const members = bridgePorts.filter(p => p.bridge.toLowerCase() === key && !p.disabled);
    return {
      name,
      macAddress: toStr(b['mac-address']),
      protocolMode: toStr(b['protocol-mode'], 'rstp'),
      vlanFiltering: toBool(b['vlan-filtering']),
      running: toBool(b.running),
      disabled: toBool(b.disabled),
      ports: members,
      ips: addressesByIface.get(key) || [],
      services: servicesByIface.get(key) || [],
      comment: toStr(b.comment)
    };
  });

  // VLANs
  const vlans = (Array.isArray(raw.vlans) ? raw.vlans : []).map(v => {
    const name = toStr(v.name);
    const key = name.toLowerCase();
    return {
      name,
      vlanId: toNum(v['vlan-id'], 0),
      parentInterface: toStr(v.interface),
      running: toBool(v.running),
      disabled: toBool(v.disabled),
      ips: addressesByIface.get(key) || [],
      services: servicesByIface.get(key) || [],
      comment: toStr(v.comment)
    };
  });

  // Live traffic snapshot map
  const trafficByIface = new Map();
  for (const t of (Array.isArray(raw.traffic) ? raw.traffic : [])) {
    const name = toStr(t.name || t.interface).toLowerCase();
    if (!name) continue;
    trafficByIface.set(name, {
      rxBps: toNum(t['rx-bits-per-second'] ?? t.rxBps, 0),
      txBps: toNum(t['tx-bits-per-second'] ?? t.txBps, 0)
    });
  }

  // Interfaces with dynamic role classification
  const interfaces = (Array.isArray(raw.interfaces) ? raw.interfaces : []).map(i => {
    const name = toStr(i.name);
    const key = name.toLowerCase();
    const type = toStr(i.type, 'ether').toLowerCase();
    const running = toBool(i.running);
    const disabled = toBool(i.disabled);
    const ips = addressesByIface.get(key) || [];
    const services = servicesByIface.get(key) || [];
    const parentBridge = bridgeMemberToBridge.get(key) || null;
    const live = trafficByIface.get(key) || { rxBps: 0, txBps: 0 };

    let role = 'other';
    let roleReason = 'unclassified';
    if (wanListInterfaces.has(key) || wanRouteInterfaces.has(key)) {
      role = 'wan';
      roleReason = wanRouteInterfaces.has(key) ? 'default-route' : 'wan-list';
    } else if (/(sstp|wireguard|l2tp|ovpn|gre|eoip|ipip|ipsec)/i.test(type)) {
      role = 'vpn';
      roleReason = 'vpn-type';
    } else if (type === 'pppoe-out' || type === 'lte') {
      role = 'wan';
      roleReason = 'uplink-type';
    } else if (lanListInterfaces.has(key) || services.length > 0 || parentBridge) {
      role = 'lan';
      roleReason = services.length > 0 ? 'service-bound' : (parentBridge ? 'bridge-port' : 'lan-list');
    } else if (type === 'bridge' || type === 'vlan' || type === 'wlan') {
      role = 'lan';
      roleReason = 'local-type';
    } else if (/(wan|isp|uplink|internet)/i.test(name + ' ' + toStr(i.comment))) {
      role = 'wan';
      roleReason = 'name-hint';
    } else if (/(lan|olt|hotspot|pppoe|local|switch)/i.test(name + ' ' + toStr(i.comment))) {
      role = 'lan';
      roleReason = 'name-hint';
    }

    return {
      name,
      type,
      running,
      disabled,
      macAddress: toStr(i['mac-address']),
      mtu: toNum(i['actual-mtu'] ?? i.mtu, 1500),
      rxBytes: toNum(i['rx-byte'], 0),
      txBytes: toNum(i['tx-byte'], 0),
      rxBps: live.rxBps,
      txBps: live.txBps,
      linkDowns: toNum(i['link-downs'], 0),
      comment: toStr(i.comment),
      ips,
      services,
      parentBridge,
      role,
      roleReason
    };
  });

  // Ensure WAN interfaces appear cleanly even if WAN is a VLAN/PPPoE-out
  const wanInterfaces = interfaces.filter(i => i.role === 'wan' && !i.disabled);
  const lanInterfaces = interfaces.filter(i => i.role === 'lan' && !i.disabled);
  const vpnInterfaces = interfaces.filter(i => i.role === 'vpn' && !i.disabled);

  const totalWanRxBps = wanInterfaces.reduce((sum, i) => sum + i.rxBps, 0);
  const totalWanTxBps = wanInterfaces.reduce((sum, i) => sum + i.txBps, 0);
  const totalLanRxBps = lanInterfaces.filter(i => !i.parentBridge).reduce((sum, i) => sum + i.rxBps, 0);
  const totalLanTxBps = lanInterfaces.filter(i => !i.parentBridge).reduce((sum, i) => sum + i.txBps, 0);

  return {
    checkedAt: new Date().toISOString(),
    system,
    flow: {
      input: {
        wanInterfaces: wanInterfaces.map(i => ({
          name: i.name, type: i.type, running: i.running, ips: i.ips,
          rxBps: i.rxBps, txBps: i.txBps, rxBytes: i.rxBytes, txBytes: i.txBytes,
          roleReason: i.roleReason, comment: i.comment
        })),
        defaultRoutes: defaultRoutes.map(r => ({
          gateway: r.gateway, gatewayInterface: r.gatewayInterface, distance: r.distance, active: r.active, comment: r.comment
        })),
        totalRxBps: totalWanRxBps,
        totalTxBps: totalWanTxBps
      },
      core: {
        identity: system.identity,
        boardName: system.boardName,
        version: system.version,
        cpuLoad: system.cpuLoad,
        memoryUsagePercent: system.memoryUsagePercent,
        uptime: system.uptime,
        bridgeCount: bridges.length,
        vlanCount: vlans.length,
        subnetCount: addresses.filter(a => !a.disabled).length,
        bridges: bridges.map(b => ({ name: b.name, portCount: b.ports.length, ips: b.ips, services: b.services })),
        vlans: vlans.map(v => ({ name: v.name, vlanId: v.vlanId, parentInterface: v.parentInterface, ips: v.ips, services: v.services }))
      },
      output: {
        lanInterfaces: lanInterfaces.filter(i => !i.parentBridge || i.running).slice(0, 12).map(i => ({
          name: i.name, type: i.type, running: i.running, rxBps: i.rxBps, txBps: i.txBps, services: i.services, parentBridge: i.parentBridge
        })),
        pppoe: { serverCount: pppoeServers.filter(s => !s.disabled).length, activeSessions: activePppoeCount, servers: pppoeServers },
        hotspot: { serverCount: hotspotServers.filter(h => !h.disabled).length, activeSessions: hotspotActiveCount, servers: hotspotServers },
        dhcp: { serverCount: dhcpServers.filter(d => !d.disabled).length, servers: dhcpServers },
        vpn: { tunnelCount: vpnTunnels.length + vpnInterfaces.length, activeSessions: activeVpnSessions.length, tunnels: vpnTunnels },
        totalRxBps: totalLanRxBps,
        totalTxBps: totalLanTxBps
      }
    },
    interfaces,
    bridges,
    vlans,
    addresses,
    routes: routes.slice(0, 100),
    services: {
      pppoeServers,
      activePppoeCount,
      hotspotServers,
      hotspotActiveCount,
      dhcpServers,
      vpnTunnels,
      activeVpnCount: activeVpnSessions.length
    },
    warnings: Array.isArray(raw.warnings) ? raw.warnings : []
  };
}

async function safeWrite(conn, path, params = [], warnings = [], label = path) {
  try {
    const rows = params.length ? await conn.write(path, params) : await conn.write(path);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    warnings.push(label + ': ' + String(err?.message || err || 'unavailable').slice(0, 140));
    return [];
  }
}

async function collectRouterDiscovery(runtime, meta = {}) {
  if (!runtime || typeof runtime._withConnection !== 'function') {
    throw new Error('MikroTik runtime is not available for discovery.');
  }
  const warnings = [];
  const raw = await runtime._withConnection('MikroTik A-to-Z discovery', async (conn) => {
    const identity = await safeWrite(conn, '/system/identity/print', [], warnings, 'identity');
    const resources = await safeWrite(conn, '/system/resource/print', [], warnings, 'resources');
    const interfaces = await safeWrite(conn, '/interface/print', [], warnings, 'interfaces');
    const interfaceLists = await safeWrite(conn, '/interface/list/member/print', [], warnings, 'interface-lists');
    const addresses = await safeWrite(conn, '/ip/address/print', [], warnings, 'ip-addresses');
    const routes = await safeWrite(conn, '/ip/route/print', [], warnings, 'ip-routes');
    const bridges = await safeWrite(conn, '/interface/bridge/print', [], warnings, 'bridges');
    const bridgePorts = await safeWrite(conn, '/interface/bridge/port/print', [], warnings, 'bridge-ports');
    const vlans = await safeWrite(conn, '/interface/vlan/print', [], warnings, 'vlans');
    const pppoeServers = await safeWrite(conn, '/interface/pppoe-server/server/print', [], warnings, 'pppoe-servers');
    const pppActive = await safeWrite(conn, '/ppp/active/print', [], warnings, 'ppp-active');
    const hotspotServers = await safeWrite(conn, '/ip/hotspot/print', [], warnings, 'hotspot-servers');
    const hotspotActive = await safeWrite(conn, '/ip/hotspot/active/print', [], warnings, 'hotspot-active');
    const dhcpServers = await safeWrite(conn, '/ip/dhcp-server/print', [], warnings, 'dhcp-servers');
    const sstpClients = await safeWrite(conn, '/interface/sstp-client/print', [], warnings, 'sstp-clients');
    const wireguard = await safeWrite(conn, '/interface/wireguard/print', [], warnings, 'wireguard');
    const l2tpClients = await safeWrite(conn, '/interface/l2tp-client/print', [], warnings, 'l2tp-clients');

    // Single non-blocking live traffic snapshot for up to 16 running non-dynamic interfaces
    const candidateNames = interfaces
      .filter(i => toBool(i.running) && !toBool(i.disabled) && !toBool(i.dynamic))
      .map(i => toStr(i.name))
      .filter(Boolean)
      .slice(0, 16);

    let traffic = [];
    if (candidateNames.length) {
      traffic = await safeWrite(
        conn,
        '/interface/monitor-traffic',
        ['=interface=' + candidateNames.join(','), '=once='],
        warnings,
        'monitor-traffic'
      );
    }

    return {
      identity,
      resources,
      interfaces,
      interfaceLists,
      addresses,
      routes,
      bridges,
      bridgePorts,
      vlans,
      pppoeServers,
      pppActive,
      hotspotServers,
      hotspotActive,
      dhcpServers,
      sstpClients,
      wireguard,
      l2tpClients,
      traffic,
      warnings
    };
  });
  return buildDiscoverySnapshot(raw, meta);
}

module.exports = {
  buildDiscoverySnapshot,
  collectRouterDiscovery,
  extractGatewayInterface,
  ipInCidr
};

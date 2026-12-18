'use strict';

const db = require('../db');
const tenantContext = require('./tenantContext');
const mikrotikService = require('./mikrotikService');
const cacheService = require('./routerResourceCacheService');
const topologyService = require('./routerTopologyMapService');

const PHASES = Object.freeze([
  { id: 'bridges', order: 1, label: 'Bridges', path: '/interface/bridge', defaultSelected: true },
  { id: 'bridge_ports', order: 2, label: 'Bridge Ports', path: '/interface/bridge/port', defaultSelected: true },
  { id: 'vlans', order: 3, label: 'VLAN Interfaces', path: '/interface/vlan', defaultSelected: true },
  { id: 'interface_lists', order: 4, label: 'Interface Lists', path: '/interface/list', defaultSelected: true },
  { id: 'ip_addresses', order: 5, label: 'Static IP Addresses', path: '/ip/address', defaultSelected: true },
  { id: 'ip_pools', order: 6, label: 'IP Pools', path: '/ip/pool', defaultSelected: true },
  { id: 'dhcp', order: 7, label: 'DHCP Networks & Servers', path: '/ip/dhcp-server', defaultSelected: true },
  { id: 'ppp_profiles', order: 8, label: 'PPP Profiles (Plans & FUP)', path: '/ppp/profile', defaultSelected: true },
  { id: 'pppoe_servers', order: 9, label: 'PPPoE Servers', path: '/interface/pppoe-server/server', defaultSelected: true },
  { id: 'hotspot', order: 10, label: 'Hotspot Profiles, Servers & Walled Garden', path: '/ip/hotspot', defaultSelected: true },
  { id: 'subscribers', order: 11, label: 'PPPoE Secrets (with Static IP) & Hotspot Users', path: '/ppp/secret + /ip/hotspot/user', defaultSelected: true },
  { id: 'firewall', order: 12, label: 'Safe Firewall / NAT / Mangle Rules (Opt-In)', path: '/ip/firewall/*', defaultSelected: false }
]);

const PROTECTED_WAN_TYPES = new Set(['pppoe-out', 'sstp-out', 'l2tp-out', 'ovpn-out', 'pptp-out', 'wireguard', 'lte', 'loopback']);

function lower(v) {
  return String(v || '').trim().toLowerCase();
}

function boolVal(v) {
  return v === true || String(v || '').trim().toLowerCase() === 'true' || String(v || '').trim().toLowerCase() === 'yes';
}

function isSystemName(name) {
  const n = lower(name);
  return !n || /^default(?:[-_].*)?$/.test(n) || n === 'vpn' || n.startsWith('template') || n.startsWith('internal') || n.startsWith('system');
}

function normalizeSelectedPhases(selectedPhases) {
  if (!Array.isArray(selectedPhases) || !selectedPhases.length) {
    return new Set(PHASES.filter((p) => p.defaultSelected).map((p) => p.id));
  }
  const valid = new Set(PHASES.map((p) => p.id));
  return new Set(selectedPhases.map((p) => String(p || '').trim()).filter((p) => valid.has(p)));
}

async function execConn(runtime, label, fn) {
  if (typeof runtime._withConnection === 'function') {
    return runtime._withConnection(label, fn, undefined, 30000, 15000);
  }
  if (typeof runtime.write === 'function') {
    return fn({ write: runtime.write.bind(runtime) });
  }
  throw new Error('MikroTik runtime does not support RouterOS commands.');
}

async function safePrint(conn, cmd) {
  try {
    const rows = await conn.write(cmd);
    return Array.isArray(rows) ? rows : [];
  } catch (_) {
    return [];
  }
}

async function readLiveTargetSnapshot(runtime) {
  return execConn(runtime, 'sync-from-panel target snapshot', async (conn) => {
    const [
      interfaces,
      bridges,
      bridgePorts,
      vlans,
      interfaceLists,
      interfaceListMembers,
      ipAddresses,
      routes,
      ipPools,
      dhcpNetworks,
      dhcpServers,
      pppProfiles,
      pppoeServers,
      hotspotServerProfiles,
      hotspotServers,
      hotspotUserProfiles,
      hotspotWalledGarden,
      pppSecrets,
      hotspotUsers,
      fwFilter,
      fwNat,
      fwMangle,
      services
    ] = await Promise.all([
      safePrint(conn, '/interface/print'),
      safePrint(conn, '/interface/bridge/print'),
      safePrint(conn, '/interface/bridge/port/print'),
      safePrint(conn, '/interface/vlan/print'),
      safePrint(conn, '/interface/list/print'),
      safePrint(conn, '/interface/list/member/print'),
      safePrint(conn, '/ip/address/print'),
      safePrint(conn, '/ip/route/print'),
      safePrint(conn, '/ip/pool/print'),
      safePrint(conn, '/ip/dhcp-server/network/print'),
      safePrint(conn, '/ip/dhcp-server/print'),
      safePrint(conn, '/ppp/profile/print'),
      safePrint(conn, '/interface/pppoe-server/server/print'),
      safePrint(conn, '/ip/hotspot/profile/print'),
      safePrint(conn, '/ip/hotspot/print'),
      safePrint(conn, '/ip/hotspot/user/profile/print'),
      safePrint(conn, '/ip/hotspot/walled-garden/print'),
      safePrint(conn, '/ppp/secret/print'),
      safePrint(conn, '/ip/hotspot/user/print'),
      safePrint(conn, '/ip/firewall/filter/print'),
      safePrint(conn, '/ip/firewall/nat/print'),
      safePrint(conn, '/ip/firewall/mangle/print'),
      safePrint(conn, '/ip/service/print')
    ]);

    return {
      interfaces,
      bridges,
      bridgePorts,
      vlans,
      interfaceLists,
      interfaceListMembers,
      ipAddresses,
      routes,
      ipPools,
      dhcpNetworks,
      dhcpServers,
      pppProfiles,
      pppoeServers,
      hotspotServerProfiles,
      hotspotServers,
      hotspotUserProfiles,
      hotspotWalledGarden,
      pppSecrets,
      hotspotUsers,
      firewall: { filter: fwFilter, nat: fwNat, mangle: fwMangle },
      services
    };
  });
}

function detectProtectedInterfaces(live) {
  const protectedSet = new Set();
  for (const iface of live.interfaces || []) {
    const name = String(iface.name || '').trim();
    const type = lower(iface.type);
    if (!name) continue;
    if (PROTECTED_WAN_TYPES.has(type) || /^(ether1|wan|isp|starlink|vpn)/i.test(name)) {
      protectedSet.add(lower(name));
    }
  }
  for (const r of live.routes || []) {
    if (String(r['dst-address'] || '').trim() === '0.0.0.0/0' && !boolVal(r.disabled)) {
      const gw = String(r.gateway || '').trim();
      if (gw && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(gw)) protectedSet.add(lower(gw));
    }
  }
  return protectedSet;
}

async function loadPanelDesiredState(tenantId, router, query) {
  const cached = cacheService.normalizeCachedResources(router.resource_cache_json);

  const [poolsRes, pkgsRes, custRes, hsProfRes, hsMetaRes, hsUsersRes] = await Promise.all([
    query('SELECT name, ranges, local_address, subnet, next_pool FROM ip_pools WHERE tenant_id=$1 ORDER BY name ASC', [tenantId]).catch(() => ({ rows: [] })),
    query('SELECT plan_name, pool_name, profile_name, rate_limit, local_address, remote_address, dns_server, change_tcp_mss, fup_enabled, fup_action_mode, fup_throttle_profile, fup_rate_limit FROM packages WHERE tenant_id=$1 ORDER BY plan_name ASC', [tenantId]).catch(() => ({ rows: [] })),
    query(
      `SELECT c.id, c.username, c.password, c.profile, c.static_ip, c.router_mac, c.expiration_date, c.status,
              c.billing_expiry_override, c.fup_throttled, c.fup_active_profile, c.fup_custom_rate_limit
         FROM customers c
        WHERE c.tenant_id=$1
          AND c.username IS NOT NULL AND BTRIM(c.username) <> ''
          AND NOT EXISTS (SELECT 1 FROM customer_deletion_tombstones t WHERE t.tenant_id=$1 AND LOWER(t.username)=LOWER(c.username))
        ORDER BY c.id ASC`,
      [tenantId]
    ).catch(() => ({ rows: [] })),
    query('SELECT name, hotspot_address, dns_name, html_directory, login_by, rate_limit, mac_auth_mode, mac_auth_password_encrypted FROM hotspot_server_profiles WHERE tenant_id=$1 ORDER BY name ASC', [tenantId]).catch(() => ({ rows: [] })),
    query("SELECT value FROM app_settings WHERE tenant_id=$1 AND key='hotspot_profile_metadata' LIMIT 1", [tenantId]).catch(() => ({ rows: [] })),
    query(
      `SELECT username, password, profile, mac_address, status, expires_at
         FROM hotspot_vouchers
        WHERE tenant_id=$1
          AND status IN ('active', 'unused')
          AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY id ASC`,
      [tenantId]
    ).catch(() => ({ rows: [] }))
  ]);

  let hotspotProfileMeta = {};
  try {
    const raw = hsMetaRes.rows?.[0]?.value;
    if (raw) hotspotProfileMeta = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {}

  return {
    cached,
    ipPools: (poolsRes.rows || []).filter((p) => p && !isSystemName(p.name)),
    packages: (pkgsRes.rows || []).filter((p) => p && !isSystemName(p.profile_name || p.plan_name)),
    customers: custRes.rows || [],
    hotspotServerProfiles: hsProfRes.rows || [],
    hotspotProfileMeta,
    hotspotVouchers: hsUsersRes.rows || []
  };
}

function buildPlan(desired, live, selectedSet, routerMeta) {
  const protectedIfaces = detectProtectedInterfaces(live);
  const liveIfaceNames = new Set((live.interfaces || []).map((i) => lower(i.name)));
  const liveBridgeNames = new Set((live.bridges || []).map((b) => lower(b.name)));
  const liveVlanNames = new Set((live.vlans || []).map((v) => lower(v.name)));
  const liveBridgePorts = new Set((live.bridgePorts || []).map((p) => `${lower(p.bridge)}|${lower(p.interface)}`));
  const liveListNames = new Set((live.interfaceLists || []).map((l) => lower(l.name)));
  const liveListMembers = new Set((live.interfaceListMembers || []).map((m) => `${lower(m.list)}|${lower(m.interface)}`));
  const liveStaticAddrs = new Set((live.ipAddresses || []).filter((a) => !boolVal(a.dynamic)).map((a) => `${lower(a.address)}|${lower(a.interface)}`));
  const livePoolsByName = new Map((live.ipPools || []).map((p) => [lower(p.name), p]));
  const livePoolIntervals = (live.ipPools || []).map((p) => ({
    name: String(p.name || ''),
    intervals: topologyService.parseRangeIntervals(p.ranges)
  }));
  const liveDhcpNets = new Set((live.dhcpNetworks || []).map((n) => lower(n.address)));
  const liveDhcpByName = new Map((live.dhcpServers || []).map((d) => [lower(d.name), d]));
  const livePppProfiles = new Map((live.pppProfiles || []).map((p) => [lower(p.name), p]));
  const livePppoeByName = new Map((live.pppoeServers || []).map((s) => [lower(s['service-name'] || s.name), s]));
  const liveHsProfByName = new Map((live.hotspotServerProfiles || []).map((p) => [lower(p.name), p]));
  const liveHsByName = new Map((live.hotspotServers || []).map((h) => [lower(h.name), h]));
  const liveHsUserProfByName = new Map((live.hotspotUserProfiles || []).map((p) => [lower(p.name), p]));
  const liveWgKeys = new Set((live.hotspotWalledGarden || []).map((w) => `${lower(w['dst-host'])}|${lower(w['dst-port'])}`));
  const liveSecretsByName = new Map((live.pppSecrets || []).map((s) => [lower(s.name), s]));
  const liveHsUsersByName = new Map((live.hotspotUsers || []).map((u) => [lower(u.name), u]));

  // Track interfaces/pools/profiles that will exist after earlier phases execute
  const projectedIfaces = new Set([...liveIfaceNames]);
  const projectedPools = new Set([...livePoolsByName.keys()]);
  const projectedProfiles = new Set([...livePppProfiles.keys()]);

  const phasePlans = [];
  const makePhase = (phaseDef) => {
    const plan = {
      id: phaseDef.id,
      order: phaseDef.order,
      label: phaseDef.label,
      path: phaseDef.path,
      selected: selectedSet.has(phaseDef.id),
      counts: { create: 0, update: 0, skip: 0, blocked: 0 },
      items: []
    };
    phasePlans.push(plan);
    return plan;
  };
  const pushItem = (phase, item) => {
    phase.items.push(item);
    if (item.action === 'CREATE') phase.counts.create += 1;
    else if (item.action === 'UPDATE') phase.counts.update += 1;
    else if (item.action === 'SKIP') phase.counts.skip += 1;
    else phase.counts.blocked += 1;
  };

  // PHASE 1: Bridges
  const p1 = makePhase(PHASES[0]);
  for (const b of desired.cached.bridges || []) {
    if (!b.name || b.disabled) continue;
    if (liveBridgeNames.has(lower(b.name))) {
      pushItem(p1, { action: 'SKIP', key: b.name, reason: 'Bridge already exists on target router.' });
    } else {
      projectedIfaces.add(lower(b.name));
      pushItem(p1, {
        action: 'CREATE',
        key: b.name,
        reason: 'Missing bridge (will be created with vlan-filtering=no for safety).',
        payload: { name: b.name, protocolMode: b.protocolMode || 'rstp', comment: b.comment || '' }
      });
    }
  }

  // PHASE 2: Bridge Ports (verified physical only; NEVER enslave WAN/VPN)
  const p2 = makePhase(PHASES[1]);
  for (const bp of desired.cached.bridgePorts || []) {
    if (!bp.bridge || !bp.interface || bp.disabled || bp.dynamic) continue;
    if (protectedIfaces.has(lower(bp.interface))) {
      pushItem(p2, { action: 'BLOCKED', key: `${bp.bridge}:${bp.interface}`, reason: 'Protected WAN/VPN interface cannot be enslaved into a bridge.' });
      continue;
    }
    if (!liveIfaceNames.has(lower(bp.interface))) {
      pushItem(p2, { action: 'NEEDS_MAPPING', key: `${bp.bridge}:${bp.interface}`, reason: `Physical interface "${bp.interface}" does not exist on target board (hardware remap needed).` });
      continue;
    }
    if (!projectedIfaces.has(lower(bp.bridge))) {
      pushItem(p2, { action: 'BLOCKED', key: `${bp.bridge}:${bp.interface}`, reason: `Target bridge "${bp.bridge}" is not present.` });
      continue;
    }
    if (liveBridgePorts.has(`${lower(bp.bridge)}|${lower(bp.interface)}`)) {
      pushItem(p2, { action: 'SKIP', key: `${bp.bridge}:${bp.interface}`, reason: 'Port already attached to bridge.' });
    } else {
      pushItem(p2, {
        action: 'CREATE',
        key: `${bp.bridge}:${bp.interface}`,
        reason: `Attach verified interface ${bp.interface} to ${bp.bridge}.`,
        payload: { bridge: bp.bridge, interface: bp.interface, pvid: bp.pvid || 1, comment: bp.comment || '' }
      });
    }
  }

  // PHASE 3: VLANs
  const p3 = makePhase(PHASES[2]);
  for (const v of desired.cached.vlans || []) {
    if (!v.name || !v.vlanId || v.disabled) continue;
    if (liveVlanNames.has(lower(v.name))) {
      pushItem(p3, { action: 'SKIP', key: v.name, reason: `VLAN ${v.vlanId} already exists.` });
    } else if (!projectedIfaces.has(lower(v.interface))) {
      pushItem(p3, { action: 'NEEDS_MAPPING', key: v.name, reason: `Parent interface "${v.interface}" is not present on target router.` });
    } else {
      projectedIfaces.add(lower(v.name));
      pushItem(p3, {
        action: 'CREATE',
        key: v.name,
        reason: `Create VLAN ${v.vlanId} on ${v.interface}.`,
        payload: { name: v.name, vlanId: Number(v.vlanId), interface: v.interface, comment: v.comment || '' }
      });
    }
  }

  // PHASE 4: Interface Lists & Members
  const p4 = makePhase(PHASES[3]);
  for (const l of desired.cached.interfaceLists || []) {
    if (!l.name) continue;
    if (liveListNames.has(lower(l.name))) {
      pushItem(p4, { action: 'SKIP', key: `list:${l.name}`, reason: 'Interface list already exists.' });
    } else {
      pushItem(p4, { action: 'CREATE', key: `list:${l.name}`, kind: 'list', reason: 'Create interface list.', payload: { name: l.name, comment: l.comment || '' } });
    }
  }
  for (const m of desired.cached.interfaceListMembers || []) {
    if (!m.list || !m.interface || m.disabled) continue;
    if (liveListMembers.has(`${lower(m.list)}|${lower(m.interface)}`)) {
      pushItem(p4, { action: 'SKIP', key: `${m.list}:${m.interface}`, reason: 'List member already exists.' });
    } else if (!projectedIfaces.has(lower(m.interface))) {
      pushItem(p4, { action: 'NEEDS_MAPPING', key: `${m.list}:${m.interface}`, reason: `Interface "${m.interface}" not found on target router.` });
    } else {
      pushItem(p4, { action: 'CREATE', key: `${m.list}:${m.interface}`, kind: 'member', reason: `Add ${m.interface} to list ${m.list}.`, payload: { list: m.list, interface: m.interface } });
    }
  }

  // PHASE 5: Static IP Addresses (skip dynamic & WAN/VPN)
  const p5 = makePhase(PHASES[4]);
  for (const a of desired.cached.ipAddresses || []) {
    if (!a.address || !a.interface || a.disabled || a.dynamic) continue;
    if (protectedIfaces.has(lower(a.interface))) {
      pushItem(p5, { action: 'BLOCKED', key: `${a.address}@${a.interface}`, reason: 'Protected WAN/VPN interface IP is never modified by panel sync.' });
      continue;
    }
    if (liveStaticAddrs.has(`${lower(a.address)}|${lower(a.interface)}`)) {
      pushItem(p5, { action: 'SKIP', key: `${a.address}@${a.interface}`, reason: 'Static IP already assigned.' });
    } else if (!projectedIfaces.has(lower(a.interface))) {
      pushItem(p5, { action: 'NEEDS_MAPPING', key: `${a.address}@${a.interface}`, reason: `Target interface "${a.interface}" does not exist.` });
    } else {
      pushItem(p5, { action: 'CREATE', key: `${a.address}@${a.interface}`, reason: `Assign ${a.address} to ${a.interface}.`, payload: { address: a.address, interface: a.interface, comment: a.comment || '' } });
    }
  }

  // PHASE 6: IP Pools (panel master — works on brand-new router regardless of identity!)
  const p6 = makePhase(PHASES[5]);
  for (const pool of desired.ipPools || []) {
    const key = lower(pool.name);
    const existing = livePoolsByName.get(key);
    if (existing) {
      const sameRange = topologyService.parseRangeIntervals(existing.ranges).map((x) => `${x.start}-${x.end}`).join(',') ===
        topologyService.parseRangeIntervals(pool.ranges).map((x) => `${x.start}-${x.end}`).join(',');
      if (sameRange) {
        pushItem(p6, { action: 'SKIP', key: pool.name, reason: `Pool already matches (${pool.ranges}).` });
      } else {
        pushItem(p6, { action: 'UPDATE', key: pool.name, reason: `Update range ${existing.ranges} → ${pool.ranges}.`, payload: { id: existing['.id'], name: pool.name, ranges: pool.ranges, nextPool: pool.next_pool || 'none' } });
      }
      projectedPools.add(key);
    } else {
      const desiredIv = topologyService.parseRangeIntervals(pool.ranges);
      const conflict = livePoolIntervals.find((lp) => topologyService.intervalsOverlap(desiredIv, lp.intervals));
      if (conflict) {
        pushItem(p6, { action: 'BLOCKED', key: pool.name, reason: `Range ${pool.ranges} overlaps existing live pool "${conflict.name}".` });
      } else {
        projectedPools.add(key);
        pushItem(p6, { action: 'CREATE', key: pool.name, reason: `Create IP pool (${pool.ranges}).`, payload: { name: pool.name, ranges: pool.ranges, nextPool: pool.next_pool || 'none' } });
      }
    }
  }

  // PHASE 7: DHCP Networks & Servers
  const p7 = makePhase(PHASES[6]);
  for (const net of desired.cached.dhcpNetworks || []) {
    if (!net.address) continue;
    if (liveDhcpNets.has(lower(net.address))) {
      pushItem(p7, { action: 'SKIP', key: `net:${net.address}`, reason: 'DHCP network already exists.' });
    } else {
      pushItem(p7, { action: 'CREATE', key: `net:${net.address}`, kind: 'network', reason: `Create DHCP network ${net.address}.`, payload: net });
    }
  }
  for (const srv of desired.cached.dhcpServers || []) {
    if (!srv.name || srv.disabled) continue;
    if (liveDhcpByName.has(lower(srv.name))) {
      pushItem(p7, { action: 'SKIP', key: `srv:${srv.name}`, reason: 'DHCP server already exists.' });
    } else if (!projectedIfaces.has(lower(srv.interface))) {
      pushItem(p7, { action: 'NEEDS_MAPPING', key: `srv:${srv.name}`, reason: `Interface "${srv.interface}" missing on target router.` });
    } else if (srv.addressPool && !projectedPools.has(lower(srv.addressPool))) {
      pushItem(p7, { action: 'BLOCKED', key: `srv:${srv.name}`, reason: `Pool "${srv.addressPool}" not available.` });
    } else {
      pushItem(p7, { action: 'CREATE', key: `srv:${srv.name}`, kind: 'server', reason: `Create DHCP server on ${srv.interface} (pool ${srv.addressPool || 'static'}).`, payload: srv });
    }
  }

  // PHASE 8: PPP Profiles (Plans + FUP throttle profiles)
  const p8 = makePhase(PHASES[7]);
  const fupProfileQueue = new Map();
  for (const pkg of desired.packages || []) {
    const name = String(pkg.profile_name || pkg.plan_name || '').trim();
    if (!name || isSystemName(name)) continue;
    const remote = String(pkg.remote_address || pkg.pool_name || '').trim();
    const existing = livePppProfiles.get(lower(name));
    projectedProfiles.add(lower(name));
    if (existing) {
      const same = String(existing['local-address'] || '') === String(pkg.local_address || '') &&
        String(existing['remote-address'] || '') === remote &&
        String(existing['rate-limit'] || '') === String(pkg.rate_limit || '');
      if (same) pushItem(p8, { action: 'SKIP', key: name, reason: 'PPP profile already matches.' });
      else pushItem(p8, { action: 'UPDATE', key: name, reason: `Update profile (local=${pkg.local_address || '—'}, remote=${remote || '—'}, rate=${pkg.rate_limit || 'unlimited'}).`, payload: { id: existing['.id'], name, localAddress: pkg.local_address || '', remoteAddress: remote, dnsServer: pkg.dns_server || '', rateLimit: pkg.rate_limit || '', changeTcpMss: pkg.change_tcp_mss || 'default' } });
    } else {
      pushItem(p8, { action: 'CREATE', key: name, reason: `Create PPP profile (remote=${remote || '—'}).`, payload: { name, localAddress: pkg.local_address || '', remoteAddress: remote, dnsServer: pkg.dns_server || '', rateLimit: pkg.rate_limit || '', changeTcpMss: pkg.change_tcp_mss || 'default' } });
    }
    if (pkg.fup_enabled === true && pkg.fup_throttle_profile && pkg.fup_rate_limit) {
      fupProfileQueue.set(lower(pkg.fup_throttle_profile), {
        name: String(pkg.fup_throttle_profile).trim(),
        localAddress: pkg.local_address || '',
        remoteAddress: remote,
        dnsServer: pkg.dns_server || '',
        rateLimit: String(pkg.fup_rate_limit).trim(),
        changeTcpMss: pkg.change_tcp_mss || 'default'
      });
    }
  }
  for (const c of desired.customers || []) {
    if (c.fup_throttled === true && c.fup_active_profile) {
      const fupName = String(c.fup_active_profile).trim();
      if (fupName && !fupProfileQueue.has(lower(fupName)) && !projectedProfiles.has(lower(fupName))) {
        const basePkg = (desired.packages || []).find((p) => lower(p.profile_name || p.plan_name) === lower(c.profile));
        fupProfileQueue.set(lower(fupName), {
          name: fupName,
          localAddress: basePkg?.local_address || '',
          remoteAddress: basePkg?.remote_address || basePkg?.pool_name || '',
          dnsServer: basePkg?.dns_server || '',
          rateLimit: String(c.fup_custom_rate_limit || basePkg?.fup_rate_limit || '1M/1M').trim(),
          changeTcpMss: basePkg?.change_tcp_mss || 'default'
        });
      }
    }
  }
  for (const [, fp] of fupProfileQueue) {
    projectedProfiles.add(lower(fp.name));
    if (livePppProfiles.has(lower(fp.name))) {
      pushItem(p8, { action: 'SKIP', key: fp.name, reason: 'FUP throttle profile already exists.' });
    } else {
      pushItem(p8, { action: 'CREATE', key: fp.name, reason: `Create FUP profile (${fp.rateLimit}).`, payload: fp });
    }
  }

  // PHASE 9: PPPoE Servers
  const p9 = makePhase(PHASES[8]);
  for (const s of desired.cached.pppoeServers || []) {
    if (!s.serviceName || s.disabled) continue;
    if (livePppoeByName.has(lower(s.serviceName))) {
      pushItem(p9, { action: 'SKIP', key: s.serviceName, reason: 'PPPoE server already exists.' });
    } else if (!projectedIfaces.has(lower(s.interface))) {
      pushItem(p9, { action: 'NEEDS_MAPPING', key: s.serviceName, reason: `Interface "${s.interface}" not found on target router.` });
    } else {
      pushItem(p9, { action: 'CREATE', key: s.serviceName, reason: `Create PPPoE server on ${s.interface}.`, payload: s });
    }
  }

  // PHASE 10: Hotspot Server Profiles -> Hotspot Servers -> User Profiles -> Walled Garden (NEVER ip-binding!)
  const p10 = makePhase(PHASES[9]);
  for (const hp of desired.hotspotServerProfiles || []) {
    const name = String(hp.name || '').trim();
    if (!name || isSystemName(name)) continue;
    if (liveHsProfByName.has(lower(name))) {
      pushItem(p10, { action: 'SKIP', key: `hs-profile:${name}`, reason: 'Hotspot server profile already exists.' });
    } else {
      pushItem(p10, { action: 'CREATE', key: `hs-profile:${name}`, kind: 'server_profile', reason: `Create Hotspot server profile (${hp.hotspot_address || 'default'}).`, payload: hp });
    }
  }
  for (const hs of desired.cached.hotspotServers || []) {
    if (!hs.name || hs.disabled) continue;
    if (liveHsByName.has(lower(hs.name))) {
      pushItem(p10, { action: 'SKIP', key: `hs-server:${hs.name}`, reason: 'Hotspot server already exists.' });
    } else if (!projectedIfaces.has(lower(hs.interface))) {
      pushItem(p10, { action: 'NEEDS_MAPPING', key: `hs-server:${hs.name}`, reason: `Interface "${hs.interface}" missing on target router.` });
    } else {
      pushItem(p10, { action: 'CREATE', key: `hs-server:${hs.name}`, kind: 'server', reason: `Create Hotspot server on ${hs.interface} (pool ${hs.addressPool || 'none'}).`, payload: hs });
    }
  }
  for (const [profileName, meta] of Object.entries(desired.hotspotProfileMeta || {})) {
    const cleanName = String(profileName || '').trim();
    if (!cleanName || isSystemName(cleanName)) continue;
    if (liveHsUserProfByName.has(lower(cleanName))) {
      pushItem(p10, { action: 'SKIP', key: `hs-user-profile:${cleanName}`, reason: 'Hotspot user profile already exists.' });
    } else {
      pushItem(p10, { action: 'CREATE', key: `hs-user-profile:${cleanName}`, kind: 'user_profile', reason: `Create Hotspot user profile (${meta?.rateLimit || 'unlimited'}).`, payload: { name: cleanName, rateLimit: String(meta?.rateLimit || '').trim(), sharedUsers: '1' } });
    }
  }
  for (const wg of desired.cached.hotspotWalledGarden || []) {
    if (wg.disabled || (!wg.dstHost && !wg.dstPort)) continue;
    const wgKey = `${lower(wg.dstHost)}|${lower(wg.dstPort)}`;
    if (liveWgKeys.has(wgKey)) {
      pushItem(p10, { action: 'SKIP', key: `wg:${wg.dstHost || wg.dstPort}`, reason: 'Walled-garden rule already exists.' });
    } else {
      pushItem(p10, { action: 'CREATE', key: `wg:${wg.dstHost || wg.dstPort}`, kind: 'walled_garden', reason: `Allow captive portal host ${wg.dstHost || '*'}.`, payload: wg });
    }
  }

  // PHASE 11: Subscribers (PPPoE Secrets WITH static_ip + Active Hotspot Vouchers)
  const p11 = makePhase(PHASES[10]);
  const fupService = require('./fupService');
  for (const c of desired.customers || []) {
    const username = String(c.username || '').trim();
    const password = String(c.password || '').trim();
    if (!username) continue;
    const baseProfile = String(c.profile || '').trim();
    const effectiveProfile = fupService.resolveRouterProfile ? fupService.resolveRouterProfile(c, baseProfile) : baseProfile;
    const staticIp = String(c.static_ip || '').trim();
    const callerId = String(c.router_mac || '').trim();
    const disabled = ['inactive', 'suspended'].includes(lower(c.status));
    const existing = liveSecretsByName.get(lower(username));
    if (!existing && !password) {
      pushItem(p11, { action: 'BLOCKED', key: `pppoe:${username}`, reason: 'Missing panel password; cannot create missing PPPoE secret.' });
      continue;
    }
    if (effectiveProfile && !projectedProfiles.has(lower(effectiveProfile))) {
      pushItem(p11, { action: 'BLOCKED', key: `pppoe:${username}`, reason: `PPP profile "${effectiveProfile}" is missing.` });
      continue;
    }
    if (existing) {
      const sameProfile = lower(existing.profile) === lower(effectiveProfile);
      const sameIp = !staticIp || String(existing['remote-address'] || '').trim() === staticIp;
      const sameDisabled = boolVal(existing.disabled) === disabled;
      if (sameProfile && sameIp && sameDisabled) {
        pushItem(p11, { action: 'SKIP', key: `pppoe:${username}`, reason: 'PPPoE secret already matches.' });
      } else {
        pushItem(p11, {
          action: 'UPDATE',
          key: `pppoe:${username}`,
          kind: 'pppoe_secret',
          reason: `Sync PPPoE secret (profile=${effectiveProfile}${staticIp ? `, static_ip=${staticIp}` : ''}).`,
          payload: { id: existing['.id'], username, password: password || existing.password, profile: effectiveProfile, staticIp, callerId, disabled, expirationDate: c.expiration_date }
        });
      }
    } else {
      pushItem(p11, {
        action: 'CREATE',
        key: `pppoe:${username}`,
        kind: 'pppoe_secret',
        reason: `Create PPPoE secret (profile=${effectiveProfile}${staticIp ? `, static_ip=${staticIp}` : ''}).`,
        payload: { username, password, profile: effectiveProfile, staticIp, callerId, disabled, expirationDate: c.expiration_date }
      });
    }
  }
  for (const v of desired.hotspotVouchers || []) {
    const username = String(v.username || '').trim();
    if (!username) continue;
    if (liveHsUsersByName.has(lower(username))) {
      pushItem(p11, { action: 'SKIP', key: `hotspot:${username}`, reason: 'Hotspot user already exists.' });
    } else {
      pushItem(p11, {
        action: 'CREATE',
        key: `hotspot:${username}`,
        kind: 'hotspot_user',
        reason: `Create active Hotspot user (profile=${v.profile || 'default'}).`,
        payload: { username, password: String(v.password || username), profile: String(v.profile || 'default'), macAddress: String(v.mac_address || '').trim() }
      });
    }
  }

  // PHASE 12: Safe Firewall / NAT / Mangle Rules (Opt-In Only, Lockout-Guarded)
  const p12 = makePhase(PHASES[11]);
  const liveFilterNormalized = (live.firewall?.filter || []).map((r) => ({
    id: r['.id'], chain: r.chain, action: r.action, disabled: boolVal(r.disabled),
    connectionState: r['connection-state'], dstPort: r['dst-port'], comment: r.comment
  }));
  const enrichedRouterMeta = { ...(routerMeta || {}), services: desired.cached.services || [] };

  for (const table of ['mangle', 'nat', 'filter']) {
    const cachedRules = Array.isArray(desired.cached.firewall?.[table]) ? desired.cached.firewall[table] : [];
    const liveRules = Array.isArray(live.firewall?.[table]) ? live.firewall[table] : [];
    for (const rule of cachedRules) {
      if (!rule || rule.dynamic || rule.disabled) continue;
      if (lower(rule.chain) === 'unused-hs-chain') continue;
      const alreadyExists = liveRules.some((lr) =>
        !boolVal(lr.dynamic) &&
        lower(lr.chain) === lower(rule.chain) &&
        lower(lr.action) === lower(rule.action) &&
        lower(lr.comment) === lower(rule.comment) &&
        lower(lr['dst-port']) === lower(rule.dstPort) &&
        lower(lr['out-interface-list']) === lower(rule.outInterfaceList)
      );
      const label = `${table}:${rule.chain}/${rule.action}${rule.comment ? ` (${rule.comment})` : ''}`;
      if (alreadyExists) {
        pushItem(p12, { action: 'SKIP', key: label, reason: 'Equivalent firewall rule already exists.' });
        continue;
      }
      if (table === 'filter') {
        try {
          cacheService.assertFirewallRuleAddSafe('filter', rule, liveFilterNormalized, enrichedRouterMeta);
        } catch (guardErr) {
          pushItem(p12, { action: 'BLOCKED', key: label, reason: guardErr.message });
          continue;
        }
      }
      pushItem(p12, { action: 'CREATE', key: label, kind: table, reason: `Add ${table} rule (${rule.chain} → ${rule.action}).`, payload: rule });
    }
  }

  const totals = phasePlans.reduce((acc, ph) => {
    if (ph.selected) {
      acc.create += ph.counts.create;
      acc.update += ph.counts.update;
      acc.skip += ph.counts.skip;
      acc.blocked += ph.counts.blocked;
    }
    return acc;
  }, { create: 0, update: 0, skip: 0, blocked: 0 });

  return {
    phases: phasePlans,
    totals,
    protectedInterfaces: [...protectedIfaces],
    notices: [
      'Strictly additive/upsert only: WAN uplinks, SSTP/VPN tunnels, /ip/route, /ip/service ports, /user accounts, /ip/hotspot/ip-binding, and dynamic rules are NEVER modified or deleted.',
      'Custom Hotspot HTML/logo files on router flash are restored via binary .backup, not structured Sync from Panel.'
    ]
  };
}

function writeParams(map) {
  const out = [];
  for (const [k, v] of Object.entries(map || {})) {
    if (v === undefined || v === null || String(v) === '') continue;
    out.push(`=${k}=${v}`);
  }
  return out;
}

async function previewPanelSync({
  tenantId,
  routerId,
  selectedPhases,
  query = db.query.bind(db),
  resolveRouter = cacheService.resolveTenantRouter,
  getRuntime = (router) => mikrotikService.runtimePool.getRuntime(router)
} = {}) {
  const tid = tenantContext.parseValidTenantId(tenantId);
  if (!tid) throw Object.assign(new Error('Valid tenant context is required.'), { statusCode: 400, code: 'TENANT_REQUIRED' });
  const router = await resolveRouter(tid, routerId);
  const runtime = await getRuntime(router);
  const [desired, live] = await Promise.all([
    loadPanelDesiredState(tid, router, query),
    readLiveTargetSnapshot(runtime)
  ]);
  const selectedSet = normalizeSelectedPhases(selectedPhases);
  const plan = buildPlan(desired, live, selectedSet, router);
  return {
    dryRun: true,
    router: { id: String(router.id), router_name: router.router_name, host: router.host, api_port: Number(router.api_port) },
    ...plan
  };
}

async function applyPanelSync({
  tenantId,
  routerId,
  selectedPhases,
  query = db.query.bind(db),
  resolveRouter = cacheService.resolveTenantRouter,
  getRuntime = (router) => mikrotikService.runtimePool.getRuntime(router)
} = {}) {
  const tid = tenantContext.parseValidTenantId(tenantId);
  if (!tid) throw Object.assign(new Error('Valid tenant context is required.'), { statusCode: 400, code: 'TENANT_REQUIRED' });
  const router = await resolveRouter(tid, routerId);
  const runtime = await getRuntime(router);
  const [desired, live] = await Promise.all([
    loadPanelDesiredState(tid, router, query),
    readLiveTargetSnapshot(runtime)
  ]);
  const selectedSet = normalizeSelectedPhases(selectedPhases);
  const plan = buildPlan(desired, live, selectedSet, router);

  const phaseResults = [];
  const executionOrder = [];

  for (const phase of plan.phases) {
    if (!phase.selected) {
      phaseResults.push({ id: phase.id, order: phase.order, label: phase.label, skippedPhase: true, applied: 0, failed: 0, items: [] });
      continue;
    }
    const actionable = phase.items.filter((i) => i.action === 'CREATE' || i.action === 'UPDATE');
    if (!actionable.length) {
      phaseResults.push({ id: phase.id, order: phase.order, label: phase.label, applied: 0, failed: 0, skipped: phase.counts.skip, blocked: phase.counts.blocked, items: [] });
      continue;
    }
    executionOrder.push(phase.id);
    const outcomes = [];
    let applied = 0;
    let failed = 0;

    for (const item of actionable) {
      try {
        await execConn(runtime, `sync-from-panel ${phase.id} ${item.key}`, async (conn) => {
          const p = item.payload || {};
          switch (phase.id) {
            case 'bridges':
              await conn.write('/interface/bridge/add', writeParams({ name: p.name, 'protocol-mode': p.protocolMode || 'rstp', 'vlan-filtering': 'no', comment: p.comment }));
              break;
            case 'bridge_ports':
              await conn.write('/interface/bridge/port/add', writeParams({ bridge: p.bridge, interface: p.interface, pvid: p.pvid || 1, comment: p.comment }));
              break;
            case 'vlans':
              await conn.write('/interface/vlan/add', writeParams({ name: p.name, 'vlan-id': p.vlanId, interface: p.interface, comment: p.comment }));
              break;
            case 'interface_lists':
              if (item.kind === 'list') await conn.write('/interface/list/add', writeParams({ name: p.name, comment: p.comment }));
              else await conn.write('/interface/list/member/add', writeParams({ list: p.list, interface: p.interface }));
              break;
            case 'ip_addresses':
              await conn.write('/ip/address/add', writeParams({ address: p.address, interface: p.interface, comment: p.comment }));
              break;
            case 'ip_pools':
              if (item.action === 'UPDATE' && p.id) {
                await conn.write('/ip/pool/set', writeParams({ '.id': p.id, ranges: p.ranges, 'next-pool': p.nextPool || 'none' }));
              } else {
                await conn.write('/ip/pool/add', writeParams({ name: p.name, ranges: p.ranges, 'next-pool': p.nextPool && p.nextPool !== 'none' ? p.nextPool : undefined }));
              }
              break;
            case 'dhcp':
              if (item.kind === 'network') {
                await conn.write('/ip/dhcp-server/network/add', writeParams({ address: p.address, gateway: p.gateway, 'dns-server': p.dnsServer, comment: p.comment }));
              } else {
                await conn.write('/ip/dhcp-server/add', writeParams({ name: p.name, interface: p.interface, 'address-pool': p.addressPool, 'lease-time': p.leaseTime || '30m', disabled: 'no', comment: p.comment }));
              }
              break;
            case 'ppp_profiles':
              if (item.action === 'UPDATE' && p.id) {
                await conn.write('/ppp/profile/set', writeParams({ '.id': p.id, 'local-address': p.localAddress, 'remote-address': p.remoteAddress, 'dns-server': p.dnsServer, 'rate-limit': p.rateLimit, 'change-tcp-mss': p.changeTcpMss }));
              } else {
                await conn.write('/ppp/profile/add', writeParams({ name: p.name, 'local-address': p.localAddress, 'remote-address': p.remoteAddress, 'dns-server': p.dnsServer, 'rate-limit': p.rateLimit, 'change-tcp-mss': p.changeTcpMss }));
              }
              break;
            case 'pppoe_servers':
              await conn.write('/interface/pppoe-server/server/add', writeParams({
                'service-name': p.serviceName, interface: p.interface, 'default-profile': p.defaultProfile || 'default',
                'one-session-per-host': p.oneSessionPerHost ? 'yes' : 'no', 'max-mtu': p.maxMtu, 'max-mru': p.maxMru, disabled: 'no', comment: p.comment
              }));
              break;
            case 'hotspot':
              if (item.kind === 'server_profile') {
                await conn.write('/ip/hotspot/profile/add', writeParams({
                  name: p.name, 'hotspot-address': p.hotspot_address, 'dns-name': p.dns_name,
                  'html-directory': p.html_directory || 'hotspot', 'login-by': p.login_by || 'http-chap,http-pap,mac-cookie',
                  'rate-limit': p.rate_limit
                }));
              } else if (item.kind === 'server') {
                await conn.write('/ip/hotspot/add', writeParams({
                  name: p.name, interface: p.interface, 'address-pool': p.addressPool, profile: p.profile || 'default',
                  'idle-timeout': p.idleTimeout || '5m', 'addresses-per-mac': p.addressesPerMac || '1', disabled: 'no', comment: p.comment
                }));
              } else if (item.kind === 'user_profile') {
                await conn.write('/ip/hotspot/user/profile/add', writeParams({ name: p.name, 'rate-limit': p.rateLimit, 'shared-users': p.sharedUsers || '1' }));
              } else if (item.kind === 'walled_garden') {
                await conn.write('/ip/hotspot/walled-garden/add', writeParams({ 'dst-host': p.dstHost, 'dst-port': p.dstPort, action: p.action || 'allow', comment: p.comment }));
              }
              break;
            case 'subscribers':
              if (item.kind === 'pppoe_secret') {
                const expDate = p.expirationDate ? String(p.expirationDate).slice(0, 10) : '';
                const comment = /^\d{4}-\d{2}-\d{2}$/.test(expDate) ? `EXP: ${expDate}` : '';
                const validStatic = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(p.staticIp || '')) ? String(p.staticIp) : '';
                if (item.action === 'UPDATE' && p.id) {
                  await conn.write('/ppp/secret/set', writeParams({
                    '.id': p.id, password: p.password, profile: p.profile,
                    'remote-address': validStatic || undefined,
                    'caller-id': p.callerId || undefined,
                    comment: comment || undefined,
                    disabled: p.disabled ? 'yes' : 'no'
                  }));
                } else {
                  await conn.write('/ppp/secret/add', writeParams({
                    name: p.username, password: p.password, service: 'pppoe', profile: p.profile,
                    'remote-address': validStatic || undefined,
                    'caller-id': p.callerId || undefined,
                    comment: comment || undefined,
                    disabled: p.disabled ? 'yes' : 'no'
                  }));
                }
              } else if (item.kind === 'hotspot_user') {
                await conn.write('/ip/hotspot/user/add', writeParams({
                  name: p.username, password: p.password, profile: p.profile || 'default',
                  'mac-address': p.macAddress || undefined
                }));
              }
              break;
            case 'firewall':
              await conn.write(`/ip/firewall/${item.kind}/add`, writeParams({
                chain: p.chain, action: p.action, protocol: p.protocol,
                'src-address': p.srcAddress, 'dst-address': p.dstAddress,
                'src-port': p.srcPort, 'dst-port': p.dstPort,
                'in-interface': p.inInterface, 'out-interface': p.outInterface,
                'in-interface-list': p.inInterfaceList, 'out-interface-list': p.outInterfaceList,
                'to-addresses': p.toAddresses, 'to-ports': p.toPorts,
                comment: p.comment
              }));
              break;
            default:
              break;
          }
        });
        applied += 1;
        outcomes.push({ key: item.key, action: item.action, status: 'applied' });
      } catch (err) {
        failed += 1;
        outcomes.push({ key: item.key, action: item.action, status: 'failed', error: String(err?.message || err).slice(0, 220) });
      }
    }

    phaseResults.push({
      id: phase.id,
      order: phase.order,
      label: phase.label,
      applied,
      failed,
      skipped: phase.counts.skip,
      blocked: phase.counts.blocked,
      items: outcomes
    });
  }

  const totalApplied = phaseResults.reduce((s, r) => s + Number(r.applied || 0), 0);
  const totalFailed = phaseResults.reduce((s, r) => s + Number(r.failed || 0), 0);

  return {
    dryRun: false,
    router: { id: String(router.id), router_name: router.router_name, host: router.host, api_port: Number(router.api_port) },
    executionOrder,
    totalApplied,
    totalFailed,
    phases: phaseResults,
    notices: plan.notices
  };
}

module.exports = {
  PHASES,
  previewPanelSync,
  applyPanelSync,
  buildPlan,
  detectProtectedInterfaces
};

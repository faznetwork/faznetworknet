'use strict';

function parseIpv4ToUint(ip) {
  const text = String(ip || '').trim();
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

function uintToIpv4(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) return '';
  return [
    (n >>> 24) & 255,
    (n >>> 16) & 255,
    (n >>> 8) & 255,
    n & 255
  ].join('.');
}

function parseCidr(cidrText) {
  const match = String(cidrText || '').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!match) return null;
  const ip = parseIpv4ToUint(match[1]);
  const prefix = Number(match[2]);
  if (ip === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const network = (ip & mask) >>> 0;
  const size = prefix === 32 ? 1 : Math.pow(2, 32 - prefix);
  const broadcast = (network + size - 1) >>> 0;
  return {
    raw: `${match[1]}/${prefix}`,
    ipText: match[1],
    ip,
    prefix,
    mask,
    network,
    broadcast,
    networkCidr: `${uintToIpv4(network)}/${prefix}`
  };
}

function parseRangeIntervals(rangeText) {
  const text = String(rangeText || '').trim();
  if (!text) return [];
  const intervals = [];
  for (const tokenRaw of text.split(',')) {
    const token = tokenRaw.trim();
    if (!token) continue;
    if (token.includes('/')) {
      const cidr = parseCidr(token);
      if (cidr) intervals.push({ start: cidr.network, end: cidr.broadcast, raw: token });
      continue;
    }
    if (token.includes('-')) {
      const [aRaw, bRaw] = token.split('-').map((s) => s.trim());
      const a = parseIpv4ToUint(aRaw);
      const b = parseIpv4ToUint(bRaw);
      if (a !== null && b !== null) {
        intervals.push({ start: Math.min(a, b), end: Math.max(a, b), raw: token });
      }
      continue;
    }
    const single = parseIpv4ToUint(token);
    if (single !== null) intervals.push({ start: single, end: single, raw: token });
  }
  return intervals;
}

function intervalsOverlap(aList, bList) {
  for (const a of aList || []) {
    for (const b of bList || []) {
      if (a.start <= b.end && b.start <= a.end) return true;
    }
  }
  return false;
}

function intervalContainedInCidr(intervals, cidr) {
  if (!cidr || !Array.isArray(intervals) || !intervals.length) return false;
  return intervals.every((iv) => iv.start >= cidr.network && iv.end <= cidr.broadcast);
}

function ipInCidr(ipText, cidr) {
  const n = parseIpv4ToUint(ipText);
  if (n === null || !cidr) return false;
  return n >= cidr.network && n <= cidr.broadcast;
}

function isSameGatewayNetwork(ipText, intervals) {
  const gw = parseIpv4ToUint(ipText);
  if (gw === null || !Array.isArray(intervals) || !intervals.length) return false;
  // Common ISP PPPoE pools are /24, /22, /20 where local-address is .1 right before pool start (.2)
  // or within the enclosing /24.. /16 subnet.
  for (const prefix of [24, 23, 22, 21, 20, 19, 18, 16]) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    const net = (gw & mask) >>> 0;
    const size = Math.pow(2, 32 - prefix);
    const bcast = (net + size - 1) >>> 0;
    if (intervals.every((iv) => iv.start >= net && iv.end <= bcast)) return true;
  }
  return false;
}

function lower(v) {
  return String(v || '').trim().toLowerCase();
}

function buildTopologyMap(resources = {}, { panelPools = [] } = {}) {
  const vlans = Array.isArray(resources.vlans) ? resources.vlans : [];
  const bridges = Array.isArray(resources.bridges) ? resources.bridges : [];
  const bridgePorts = Array.isArray(resources.bridgePorts) ? resources.bridgePorts : [];
  const ipAddresses = (Array.isArray(resources.ipAddresses) ? resources.ipAddresses : []).filter((a) => a && !a.disabled && !a.dynamic);
  const pppoeServers = Array.isArray(resources.pppoeServers) ? resources.pppoeServers : [];
  const pppProfiles = Array.isArray(resources.pppProfiles) ? resources.pppProfiles : [];
  const hotspotServers = Array.isArray(resources.hotspotServers) ? resources.hotspotServers : [];
  const dhcpServers = Array.isArray(resources.dhcpServers) ? resources.dhcpServers : [];
  const dhcpNetworks = Array.isArray(resources.dhcpNetworks) ? resources.dhcpNetworks : [];

  // Merge router cached pools with optional panel pools (router pools first)
  const poolSeen = new Map();
  for (const p of (Array.isArray(resources.ipPools) ? resources.ipPools : [])) {
    const name = String(p?.name || '').trim();
    if (!name) continue;
    poolSeen.set(lower(name), {
      name,
      ranges: String(p.ranges || '').trim(),
      nextPool: String(p.nextPool || p.next_pool || '').trim(),
      source: 'router'
    });
  }
  for (const p of (Array.isArray(panelPools) ? panelPools : [])) {
    const name = String(p?.name || '').trim();
    if (!name || poolSeen.has(lower(name))) continue;
    poolSeen.set(lower(name), {
      name,
      ranges: String(p.ranges || '').trim(),
      nextPool: String(p.nextPool || p.next_pool || '').trim(),
      source: 'panel'
    });
  }
  const allPools = [...poolSeen.values()].map((p) => ({
    ...p,
    intervals: parseRangeIntervals(p.ranges)
  }));

  const vlanByName = new Map(vlans.map((v) => [lower(v.name), v]));
  const vlanById = new Map(vlans.map((v) => [Number(v.vlanId), v]));

  const parsedAddresses = ipAddresses
    .map((a) => ({
      ...a,
      interface: String(a.interface || '').trim(),
      cidr: parseCidr(a.address)
    }))
    .filter((a) => a.cidr);

  const addrsByIface = new Map();
  for (const a of parsedAddresses) {
    const key = lower(a.interface);
    if (!addrsByIface.has(key)) addrsByIface.set(key, []);
    addrsByIface.get(key).push(a);
  }

  const conflicts = [];
  const seenOverlapPairs = new Set();

  // 1. Overlapping IP pool detection
  const poolOverlapMap = new Map();
  for (let i = 0; i < allPools.length; i++) {
    for (let j = i + 1; j < allPools.length; j++) {
      const a = allPools[i];
      const b = allPools[j];
      if (!a.intervals.length || !b.intervals.length) continue;
      if (intervalsOverlap(a.intervals, b.intervals)) {
        const pairKey = [lower(a.name), lower(b.name)].sort().join('|');
        if (!seenOverlapPairs.has(pairKey)) {
          seenOverlapPairs.add(pairKey);
          if (!poolOverlapMap.has(lower(a.name))) poolOverlapMap.set(lower(a.name), []);
          if (!poolOverlapMap.has(lower(b.name))) poolOverlapMap.set(lower(b.name), []);
          poolOverlapMap.get(lower(a.name)).push(b.name);
          poolOverlapMap.get(lower(b.name)).push(a.name);
          conflicts.push({
            severity: 'warning',
            code: 'POOL_RANGE_OVERLAP',
            title: `Overlapping IP pools: ${a.name} ↔ ${b.name}`,
            message: `IP pool "${a.name}" (${a.ranges}) overlaps with "${b.name}" (${b.ranges}). Remove or adjust unused duplicate pools to prevent IP collisions.`,
            entities: { pools: [a.name, b.name] }
          });
        }
      }
    }
  }

  // 2. Pool correlation map
  const activePppoeServers = pppoeServers.filter((s) => s && !s.disabled);
  const poolMappings = allPools.map((pool) => {
    const key = lower(pool.name);
    const linkedHotspots = hotspotServers.filter((h) => lower(h.addressPool) === key);
    const linkedDhcp = dhcpServers.filter((d) => lower(d.addressPool) === key);
    const linkedPppProfiles = pppProfiles.filter((p) => lower(p.remoteAddress) === key);

    const matchedSubnets = parsedAddresses.filter((a) => intervalContainedInCidr(pool.intervals, a.cidr));
    const vlanSet = new Map();
    const addVlan = (ifaceName) => {
      const v = vlanByName.get(lower(ifaceName));
      if (v) vlanSet.set(lower(v.name), { name: v.name, vlanId: Number(v.vlanId), parentInterface: v.interface });
    };

    for (const h of linkedHotspots) addVlan(h.interface);
    for (const d of linkedDhcp) addVlan(d.interface);
    for (const a of matchedSubnets) addVlan(a.interface);

    // PPPoE pools serve via PPPoE servers (do NOT require a static /ip/address!)
    const linkedPppoeServers = linkedPppProfiles.length > 0 ? activePppoeServers : [];
    for (const s of linkedPppoeServers) addVlan(s.interface);

    const mismatches = [];
    const overlaps = poolOverlapMap.get(key) || [];
    if (overlaps.length) {
      mismatches.push({
        code: 'POOL_RANGE_OVERLAP',
        severity: 'warning',
        message: `Overlaps with pool: ${overlaps.join(', ')}`
      });
    }

    // Hotspot/DHCP strict static subnet containment check
    for (const h of linkedHotspots) {
      const ifaceAddrs = addrsByIface.get(lower(h.interface)) || [];
      if (!ifaceAddrs.length) {
        const msg = `Hotspot server "${h.name}" on "${h.interface}" has no static /ip/address gateway for pool "${pool.name}".`;
        mismatches.push({ code: 'HOTSPOT_NO_STATIC_SUBNET', severity: 'error', message: msg });
        conflicts.push({ severity: 'error', code: 'HOTSPOT_NO_STATIC_SUBNET', title: `Hotspot gateway missing on ${h.interface}`, message: msg, entities: { pool: pool.name, hotspot: h.name, interface: h.interface } });
      } else if (!ifaceAddrs.some((a) => intervalContainedInCidr(pool.intervals, a.cidr))) {
        const msg = `Hotspot server "${h.name}" binds pool "${pool.name}" (${pool.ranges}), which is outside "${h.interface}" subnet (${ifaceAddrs.map((a) => a.address).join(', ')}).`;
        mismatches.push({ code: 'SUBNET_POOL_MISMATCH', severity: 'error', message: msg });
        conflicts.push({ severity: 'error', code: 'SUBNET_POOL_MISMATCH', title: `Subnet/Pool mismatch on ${h.name}`, message: msg, entities: { pool: pool.name, hotspot: h.name, interface: h.interface } });
      }
    }
    for (const d of linkedDhcp) {
      const ifaceAddrs = addrsByIface.get(lower(d.interface)) || [];
      if (ifaceAddrs.length && !ifaceAddrs.some((a) => intervalContainedInCidr(pool.intervals, a.cidr))) {
        const msg = `DHCP server "${d.name}" binds pool "${pool.name}" (${pool.ranges}), which is outside "${d.interface}" subnet (${ifaceAddrs.map((a) => a.address).join(', ')}).`;
        mismatches.push({ code: 'SUBNET_POOL_MISMATCH', severity: 'error', message: msg });
        conflicts.push({ severity: 'error', code: 'SUBNET_POOL_MISMATCH', title: `DHCP subnet/pool mismatch on ${d.name}`, message: msg, entities: { pool: pool.name, dhcp: d.name, interface: d.interface } });
      }
    }

    // PPPoE profile local-address sanity check (only flag if local-address is completely unrelated subnet)
    for (const p of linkedPppProfiles) {
      if (p.localAddress && pool.intervals.length && !isSameGatewayNetwork(p.localAddress, pool.intervals)) {
        const msg = `PPP profile "${p.name}" local-address (${p.localAddress}) does not align with pool "${pool.name}" (${pool.ranges}).`;
        mismatches.push({ code: 'PPP_LOCAL_ADDRESS_MISMATCH', severity: 'warning', message: msg });
      }
    }

    const serviceRole = linkedHotspots.length
      ? 'hotspot'
      : linkedPppProfiles.length
        ? 'pppoe'
        : linkedDhcp.length
          ? 'dhcp'
          : 'unmapped';

    // Concise human-readable chip
    let summaryChip = '';
    if (serviceRole === 'hotspot') {
      const h = linkedHotspots[0];
      const sub = (addrsByIface.get(lower(h.interface)) || [])[0]?.address || '';
      summaryChip = [h.interface, sub, `Pool: ${pool.name}`, `Server: ${h.name}`].filter(Boolean).join(' → ');
    } else if (serviceRole === 'pppoe') {
      const ifaces = [...new Set(linkedPppoeServers.map((s) => s.interface))].join(', ');
      const gw = linkedPppProfiles.find((p) => p.localAddress)?.localAddress || matchedSubnets[0]?.address || '';
      const profs = linkedPppProfiles.map((p) => p.name).slice(0, 2).join(', ');
      summaryChip = [ifaces ? `PPPoE (${ifaces})` : 'PPPoE', gw, `Pool: ${pool.name}`, profs ? `Profile: ${profs}` : ''].filter(Boolean).join(' → ');
    } else if (serviceRole === 'dhcp') {
      const d = linkedDhcp[0];
      const sub = (addrsByIface.get(lower(d.interface)) || [])[0]?.address || '';
      summaryChip = [d.interface, sub, `Pool: ${pool.name}`, `DHCP: ${d.name}`].filter(Boolean).join(' → ');
    } else {
      summaryChip = overlaps.length
        ? `Unmapped · overlaps ${overlaps.join(', ')}`
        : 'Unmapped pool (no server or profile bound)';
    }

    return {
      name: pool.name,
      ranges: pool.ranges,
      serviceRole,
      vlans: [...vlanSet.values()],
      subnets: matchedSubnets.map((a) => ({ address: a.address, interface: a.interface })),
      hotspotServers: linkedHotspots.map((h) => ({ name: h.name, interface: h.interface, disabled: Boolean(h.disabled) })),
      dhcpServers: linkedDhcp.map((d) => ({ name: d.name, interface: d.interface, disabled: Boolean(d.disabled) })),
      pppProfiles: linkedPppProfiles.map((p) => ({ name: p.name, localAddress: p.localAddress, rateLimit: p.rateLimit })),
      pppoeServers: linkedPppoeServers.map((s) => ({ serviceName: s.serviceName, interface: s.interface })),
      overlaps,
      mismatches,
      summaryChip
    };
  });

  // 3. VLAN correlation map
  const vlanMappings = vlans.map((v) => {
    const vKey = lower(v.name);
    const vAddrs = addrsByIface.get(vKey) || [];
    const vPppoe = pppoeServers.filter((s) => lower(s.interface) === vKey);
    const vHotspot = hotspotServers.filter((h) => lower(h.interface) === vKey);
    const vDhcp = dhcpServers.filter((d) => lower(d.interface) === vKey);
    const vPools = new Set();
    for (const h of vHotspot) if (h.addressPool) vPools.add(h.addressPool);
    for (const d of vDhcp) if (d.addressPool) vPools.add(d.addressPool);
    for (const pm of poolMappings) {
      if (pm.subnets.some((s) => lower(s.interface) === vKey)) vPools.add(pm.name);
    }
    if (vPppoe.length) {
      for (const pm of poolMappings) {
        if (pm.serviceRole === 'pppoe') vPools.add(pm.name);
      }
    }
    const poolList = [...vPools];
    const serverLabels = [
      ...vHotspot.map((h) => `Hotspot: ${h.name}`),
      ...vPppoe.map((s) => `PPPoE: ${s.serviceName}`),
      ...vDhcp.map((d) => `DHCP: ${d.name}`)
    ];
    const chipParts = [v.name];
    if (vAddrs.length) chipParts.push(vAddrs[0].address);
    if (poolList.length) chipParts.push(`Pool: ${poolList.slice(0, 2).join(', ')}${poolList.length > 2 ? ` +${poolList.length - 2}` : ''}`);
    if (serverLabels.length) chipParts.push(serverLabels[0]);
    if (chipParts.length === 1) chipParts.push(`Parent: ${v.interface}`);

    return {
      id: v.id,
      name: v.name,
      vlanId: Number(v.vlanId),
      parentInterface: v.interface,
      ipAddresses: vAddrs.map((a) => a.address),
      pppoeServers: vPppoe.map((s) => s.serviceName),
      hotspotServers: vHotspot.map((h) => h.name),
      dhcpServers: vDhcp.map((d) => d.name),
      ipPools: poolList,
      summaryChip: chipParts.join(' → ')
    };
  });

  // 4. Server correlation maps (for POP Advanced auto-match)
  const pppoeServerMappings = pppoeServers.map((s) => {
    const v = vlanByName.get(lower(s.interface));
    const ifaceAddrs = addrsByIface.get(lower(s.interface)) || [];
    const subnetPools = poolMappings.filter((pm) => pm.subnets.some((sub) => lower(sub.interface) === lower(s.interface))).map((pm) => pm.name);
    const pppoePools = poolMappings.filter((pm) => pm.serviceRole === 'pppoe').map((pm) => pm.name);
    const suggestedPools = subnetPools.length ? [...new Set([...subnetPools, ...pppoePools])] : pppoePools;
    return {
      serviceName: s.serviceName,
      interface: s.interface,
      vlanId: v ? Number(v.vlanId) : null,
      vlanName: v ? v.name : null,
      ipAddresses: ifaceAddrs.map((a) => a.address),
      suggestedPools,
      suggestedPool: suggestedPools[0] || ''
    };
  });

  const hotspotServerMappings = hotspotServers.map((h) => {
    const v = vlanByName.get(lower(h.interface));
    const ifaceAddrs = addrsByIface.get(lower(h.interface)) || [];
    const matchedPool = h.addressPool || (poolMappings.find((pm) => pm.subnets.some((sub) => lower(sub.interface) === lower(h.interface)))?.name || '');
    return {
      name: h.name,
      interface: h.interface,
      vlanId: v ? Number(v.vlanId) : null,
      vlanName: v ? v.name : null,
      ipAddresses: ifaceAddrs.map((a) => a.address),
      addressPool: h.addressPool || '',
      suggestedPool: matchedPool
    };
  });

  return {
    vlans: vlanMappings,
    pools: poolMappings,
    pppoeServers: pppoeServerMappings,
    hotspotServers: hotspotServerMappings,
    bridges: bridges.map((b) => ({
      name: b.name,
      ports: bridgePorts.filter((p) => lower(p.bridge) === lower(b.name)).map((p) => p.interface),
      vlans: vlans.filter((v) => lower(v.interface) === lower(b.name)).map((v) => ({ name: v.name, vlanId: Number(v.vlanId) }))
    })),
    dhcpNetworksCount: dhcpNetworks.length,
    conflicts,
    summary: {
      vlanCount: vlanMappings.length,
      poolCount: poolMappings.length,
      conflictCount: conflicts.length,
      overlapCount: conflicts.filter((c) => c.code === 'POOL_RANGE_OVERLAP').length
    }
  };
}

function validatePopTopologySelection(selection = {}, topology = null) {
  const warnings = [];
  if (!topology || typeof topology !== 'object') return { warnings };
  const pppoeName = lower(selection.pppoeServer);
  const hsName = lower(selection.hotspotServer);
  const chosenVlanId = selection.vlanId != null && String(selection.vlanId).trim() !== '' ? Number(selection.vlanId) : null;
  const chosenPppoePool = lower(selection.pppoePool);
  const chosenHsPool = lower(selection.hotspotPool);

  if (pppoeName) {
    const srv = (topology.pppoeServers || []).find((s) => lower(s.serviceName) === pppoeName);
    if (srv) {
      if (chosenVlanId && srv.vlanId && chosenVlanId !== srv.vlanId) {
        warnings.push(`PPPoE server "${srv.serviceName}" runs on VLAN ${srv.vlanId} (${srv.vlanName}), which conflicts with selected VLAN ${chosenVlanId}.`);
      }
      if (chosenPppoePool && Array.isArray(srv.suggestedPools) && srv.suggestedPools.length && !srv.suggestedPools.some((p) => lower(p) === chosenPppoePool)) {
        warnings.push(`Selected PPPoE pool "${selection.pppoePool}" is not bound to any PPP profile on this router (expected: ${srv.suggestedPools.join(', ')}).`);
      }
    }
  }

  if (hsName && hsName !== 'all') {
    const hs = (topology.hotspotServers || []).find((h) => lower(h.name) === hsName);
    if (hs) {
      if (chosenVlanId && hs.vlanId && chosenVlanId !== hs.vlanId) {
        warnings.push(`Hotspot server "${hs.name}" runs on VLAN ${hs.vlanId} (${hs.vlanName}), which conflicts with selected VLAN ${chosenVlanId}.`);
      }
      if (chosenHsPool && hs.suggestedPool && lower(hs.suggestedPool) !== chosenHsPool) {
        warnings.push(`Hotspot server "${hs.name}" uses pool "${hs.suggestedPool}", which differs from selected Hotspot pool "${selection.hotspotPool}".`);
      }
    }
  }

  return { warnings };
}

module.exports = {
  parseIpv4ToUint,
  uintToIpv4,
  parseCidr,
  parseRangeIntervals,
  intervalsOverlap,
  intervalContainedInCidr,
  ipInCidr,
  buildTopologyMap,
  validatePopTopologySelection
};

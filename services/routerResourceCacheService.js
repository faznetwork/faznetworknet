'use strict';

const db = require('../db');
const tenantContext = require('./tenantContext');
const mikrotikService = require('./mikrotikService');
const topologyMapService = require('./routerTopologyMapService');

// Bound simultaneous VPN reads across requests as well as within a single page.
let runningReads = 0;
const waiters = [];
async function limitedRead(read) {
  if (runningReads >= 4) {
    if (waiters.length >= 32) throw Object.assign(new Error('Telemetry busy'),{statusCode:503});
    await new Promise(resolve => waiters.push(resolve));
  } else runningReads++;
  try { return await read(); }
  finally {
    if (waiters.length) waiters.shift()();
    else runningReads--;
  }
}

function freshness(value, offline = false) {
  const cachedAt = value || null;
  const at = Date.parse(cachedAt);
  return {cachedAt,lastSuccessfulSync:cachedAt,stale:offline || !Number.isFinite(at) || Date.now()-at > 300000};
}

const TELEMETRY_TTL_MS = 15 * 1000;
const telemetryMemoryCache = new Map(); // key: `${tenantId}:${routerId}` -> { at, telemetry }
const NOC_TELEMETRY_TTL_MS = 4500;
const nocTelemetryCache = new Map(); // key: `${tenantId}:${routerId}:${iface}` -> { at, payload }
const nocTelemetryInFlight = new Map(); // key: `${tenantId}:${routerId}:${iface}` -> Promise
const nocByteCounterCache = new Map(); // key: `${tenantId}:${routerId}:${iface}` -> { at, rxByte, txByte }

const PROTECTED_MGMT_PORTS = new Set([22, 443, 1723, 8291, 8728, 8729, 13231]);
const PROTECTED_COMMENT_RE = /(?:^|\b)(defconf|faz-system|faz-vpn|faz-temp-forward:)/i;

function parseTenantId(req) {
  return tenantContext.parseValidTenantId(
    req?.tenantId ?? req?.tenant?.id ?? tenantContext.getTenantContext()?.tenantId
  );
}

function parseRouterId(value) {
  const s = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  return s;
}

function portMatchesSet(portSpec, portSet) {
  const text = String(portSpec || '').trim();
  if (!text) return false;
  for (const part of text.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const range = token.match(/^(\d+)-(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (Number.isInteger(a) && Number.isInteger(b) && a <= b) {
        for (const p of portSet) {
          if (p >= a && p <= b) return true;
        }
      }
      continue;
    }
    const single = Number(token);
    if (Number.isInteger(single) && portSet.has(single)) return true;
  }
  return false;
}

function collectProtectedMgmtPorts(routerMeta = {}) {
  const mgmtPorts = new Set(PROTECTED_MGMT_PORTS);
  const customApiPort = Number(routerMeta?.api_port ?? routerMeta?.apiPort);
  if (Number.isInteger(customApiPort) && customApiPort >= 1 && customApiPort <= 65535) {
    mgmtPorts.add(customApiPort);
  }
  const services = Array.isArray(routerMeta?.services)
    ? routerMeta.services
    : (Array.isArray(routerMeta?.resource_cache_json?.services) ? routerMeta.resource_cache_json.services : []);
  const mgmtServiceNames = new Set(['api', 'api-ssl', 'winbox', 'ssh']);
  for (const svc of services) {
    if (!svc || svc.disabled) continue;
    const name = String(svc.name || '').trim().toLowerCase();
    const port = Number(svc.port);
    if (mgmtServiceNames.has(name) && Number.isInteger(port) && port >= 1 && port <= 65535) {
      mgmtPorts.add(port);
    }
  }
  return mgmtPorts;
}

function classifyFirewallRuleProtection(rule, routerMeta = {}, allRulesInTable = []) {
  if (!rule || typeof rule !== 'object') return { protected: false, reasons: [] };
  const reasons = [];
  if (rule.dynamic === true) {
    reasons.push('Dynamic RouterOS rule (read-only)');
  }

  const comment = String(rule.comment || '').trim();
  if (comment && PROTECTED_COMMENT_RE.test(comment)) {
    reasons.push('Protected system/management comment (' + comment.slice(0, 60) + ')');
  }

  const table = String(rule.table || 'filter').toLowerCase();
  const chain = String(rule.chain || '').toLowerCase();
  const action = String(rule.action || '').toLowerCase();
  const connState = String(rule.connectionState || rule['connection-state'] || '').toLowerCase();
  const dstPort = String(rule.dstPort || rule['dst-port'] || '');
  const toPorts = String(rule.toPorts || rule['to-ports'] || '');

  const mgmtPorts = collectProtectedMgmtPorts(routerMeta);

  if (table === 'filter' || table === 'nat') {
    if (portMatchesSet(dstPort, mgmtPorts) || portMatchesSet(toPorts, mgmtPorts)) {
      reasons.push('Protects critical management/VPN port (API/Winbox/SSH/VPN)');
    }
    if (table === 'filter' && chain === 'input' && (connState.includes('established') || connState.includes('related'))) {
      reasons.push('Protects active established/related management sessions on input chain');
    }
    if (table === 'nat' && chain === 'srcnat' && action === 'masquerade' && !rule.disabled) {
      const activeMasq = (Array.isArray(allRulesInTable) ? allRulesInTable : []).filter(
        r => String(r.chain || '').toLowerCase() === 'srcnat' &&
          String(r.action || '').toLowerCase() === 'masquerade' &&
          !r.disabled
      );
      if (activeMasq.length <= 1) {
        reasons.push('Primary active NAT masquerade rule (removing/disabling breaks subscriber internet)');
      }
    }
  }

  return {
    protected: reasons.length > 0,
    dynamic: rule.dynamic === true,
    reasons
  };
}

function assertFirewallRuleMutationAllowed(rule, operation, routerMeta = {}, allRulesInTable = []) {
  const info = classifyFirewallRuleProtection(rule, routerMeta, allRulesInTable);
  if (info.dynamic) {
    throw Object.assign(
      new Error('Dynamic RouterOS firewall rules are read-only and cannot be modified or deleted.'),
      { statusCode: 409, code: 'FIREWALL_RULE_DYNAMIC_READONLY', reasons: info.reasons }
    );
  }
  const op = String(operation || '').toLowerCase();
  if (info.protected && ['delete', 'disable', 'update'].includes(op)) {
    throw Object.assign(
      new Error('Blocked by firewall lockout protection: ' + info.reasons[0] + '.'),
      { statusCode: 403, code: 'FIREWALL_LOCKOUT_PROTECTED', reasons: info.reasons }
    );
  }
  return info;
}

function assertFirewallRuleAddSafe(table, ruleInput, existingRules = [], routerMeta = {}) {
  const tbl = String(table || '').trim().toLowerCase();
  const chain = String(ruleInput?.chain || '').trim().toLowerCase();
  const action = String(ruleInput?.action || '').trim().toLowerCase();
  if (tbl !== 'filter') return;
  if (chain !== 'input' || !['drop', 'reject'].includes(action)) return;

  const hasNarrowMatcher = Boolean(
    String(ruleInput?.srcAddress ?? ruleInput?.src_address ?? '').trim() ||
    String(ruleInput?.dstAddress ?? ruleInput?.dst_address ?? '').trim() ||
    String(ruleInput?.srcAddressList ?? ruleInput?.src_address_list ?? '').trim() ||
    String(ruleInput?.dstAddressList ?? ruleInput?.dst_address_list ?? '').trim() ||
    String(ruleInput?.srcPort ?? ruleInput?.src_port ?? '').trim() ||
    String(ruleInput?.dstPort ?? ruleInput?.dst_port ?? '').trim() ||
    String(ruleInput?.inInterface ?? ruleInput?.in_interface ?? '').trim() ||
    String(ruleInput?.inInterfaceList ?? ruleInput?.in_interface_list ?? '').trim() ||
    String(ruleInput?.connectionState ?? ruleInput?.connection_state ?? '').trim()
  );
  if (hasNarrowMatcher) return;

  const placeBeforeId = String(ruleInput?.placeBefore ?? ruleInput?.place_before ?? '').trim();
  const list = Array.isArray(existingRules) ? existingRules : [];
  const cutIndex = placeBeforeId ? list.findIndex(r => String(r.id) === placeBeforeId) : list.length;
  const rulesAbove = cutIndex >= 0 ? list.slice(0, cutIndex) : list;

  const mgmtPorts = collectProtectedMgmtPorts(routerMeta);

  const hasMgmtAcceptAbove = rulesAbove.some(r => {
    if (r.disabled || String(r.chain || '').toLowerCase() !== 'input') return false;
    if (String(r.action || '').toLowerCase() !== 'accept') return false;
    const cs = String(r.connectionState || '').toLowerCase();
    const dp = String(r.dstPort || '');
    return cs.includes('established') || cs.includes('related') || portMatchesSet(dp, mgmtPorts);
  });

  if (!hasMgmtAcceptAbove) {
    throw Object.assign(
      new Error('Blocked by firewall lockout protection: cannot add an unconditional input drop/reject rule without an active higher-priority accept rule for established/related or RouterOS API management traffic.'),
      { statusCode: 403, code: 'FIREWALL_UNCONDITIONAL_INPUT_DROP_BLOCKED' }
    );
  }
}

function findInterfaceReferences(interfaceName, cachedResources = {}) {
  const target = String(interfaceName || '').trim().toLowerCase();
  if (!target) return [];
  const refs = [];
  for (const s of (Array.isArray(cachedResources.pppoeServers) ? cachedResources.pppoeServers : [])) {
    if (String(s.interface || '').trim().toLowerCase() === target && !s.disabled) {
      refs.push('Active PPPoE Server "' + s.serviceName + '"');
    }
  }
  for (const h of (Array.isArray(cachedResources.hotspotServers) ? cachedResources.hotspotServers : [])) {
    if (String(h.interface || '').trim().toLowerCase() === target && !h.disabled) {
      refs.push('Active Hotspot Server "' + h.name + '"');
    }
  }
  for (const v of (Array.isArray(cachedResources.vlans) ? cachedResources.vlans : [])) {
    if (String(v.interface || '').trim().toLowerCase() === target && !v.disabled) {
      refs.push('VLAN "' + v.name + '" (ID ' + v.vlanId + ')');
    }
  }
  return refs;
}

async function getLiveTraffic(tenantId, routerId, iface) {
  const router = await resolveTenantRouter(tenantId, routerId, true);
  const runtime = await mikrotikService.runtimePool.getRuntime(router);
  const rates = await runtime.getInterfaceTraffic(iface, { operationTimeoutMs: 5000 });
  return { rx_mbps: rates.rxBitsPerSecond / 1e6, tx_mbps: rates.txBitsPerSecond / 1e6 };
}

async function resolveTenantRouter(tenantId, routerId = null, connectionOnly = false) {
  const tid = tenantContext.parseValidTenantId(tenantId);
  if (!tid) throw Object.assign(new Error('Valid tenant context is required.'), { statusCode: 400, code: 'TENANT_REQUIRED' });
  const parsedId = routerId != null && String(routerId).trim() !== '' ? parseRouterId(routerId) : null;
  if (routerId != null && String(routerId).trim() !== '' && !parsedId) {
    throw Object.assign(new Error('A positive integer router ID is required.'), { statusCode: 400, code: 'INVALID_ROUTER_ID' });
  }
  const sql = connectionOnly
    ? `SELECT id, tenant_id, router_name, host, vpn_client_id, api_type, api_port, username,
              password_encrypted, use_ssl, timeout_ms, is_active
       FROM router_devices WHERE id=$1 AND tenant_id=$2 LIMIT 1`
    : parsedId
    ? `SELECT id, tenant_id, router_name, host, vpn_client_id, api_type, api_port, username, password_encrypted, use_ssl, timeout_ms,
              is_active, status, last_synced, board_model, ros_version, cpu_load, identity,
              COALESCE(to_jsonb(router_devices)->'resource_cache_json', '{}'::jsonb) AS resource_cache_json,
              (to_jsonb(router_devices)->>'resource_cached_at')::timestamptz AS resource_cached_at,
              COALESCE(to_jsonb(router_devices)->'telemetry_json', '{}'::jsonb) AS telemetry_json,
              (to_jsonb(router_devices)->>'telemetry_cached_at')::timestamptz AS telemetry_cached_at
       FROM router_devices
       WHERE id=$1 AND tenant_id=$2
       LIMIT 1`
    : `SELECT id, tenant_id, router_name, host, vpn_client_id, api_type, api_port, username, password_encrypted, use_ssl, timeout_ms,
              is_active, status, last_synced, board_model, ros_version, cpu_load, identity,
              COALESCE(to_jsonb(router_devices)->'resource_cache_json', '{}'::jsonb) AS resource_cache_json,
              (to_jsonb(router_devices)->>'resource_cached_at')::timestamptz AS resource_cached_at,
              COALESCE(to_jsonb(router_devices)->'telemetry_json', '{}'::jsonb) AS telemetry_json,
              (to_jsonb(router_devices)->>'telemetry_cached_at')::timestamptz AS telemetry_cached_at
       FROM router_devices
       WHERE tenant_id=$1
       ORDER BY is_active DESC, id ASC
       LIMIT 1`;
  const result = await db.query(sql, parsedId ? [parsedId, tid] : [tid]);
  const router = result.rows?.[0] || null;
  if (!router) {
    throw Object.assign(
      new Error(parsedId ? 'Saved MikroTik router not found.' : 'No MikroTik router is configured for this tenant.'),
      { statusCode: 404, code: 'ROUTER_NOT_FOUND' }
    );
  }
  await require('./routerEndpointPolicy').verifySaved(router,tid,db);
  return router;
}

function emptyResourceShape() {
  return {
    interfaces: [],
    vlans: [],
    bridges: [],
    bridgePorts: [],
    ipAddresses: [],
    dhcpServers: [],
    dhcpNetworks: [],
    interfaceLists: [],
    interfaceListMembers: [],
    pppoeServers: [],
    pppProfiles: [],
    hotspotServers: [],
    hotspotServerProfiles: [],
    hotspotUserProfiles: [],
    hotspotWalledGarden: [],
    ipPools: [],
    services: [],
    firewall: { filter: [], nat: [], mangle: [] },
    warnings: [],
    syncedAt: null
  };
}

function normalizeCachedResources(raw) {
  const base = emptyResourceShape();
  if (!raw || typeof raw !== 'object') return base;
  return {
    interfaces: Array.isArray(raw.interfaces) ? raw.interfaces : [],
    vlans: Array.isArray(raw.vlans) ? raw.vlans : [],
    bridges: Array.isArray(raw.bridges) ? raw.bridges : [],
    bridgePorts: Array.isArray(raw.bridgePorts) ? raw.bridgePorts : [],
    ipAddresses: Array.isArray(raw.ipAddresses) ? raw.ipAddresses : [],
    dhcpServers: Array.isArray(raw.dhcpServers) ? raw.dhcpServers : [],
    dhcpNetworks: Array.isArray(raw.dhcpNetworks) ? raw.dhcpNetworks : [],
    interfaceLists: Array.isArray(raw.interfaceLists) ? raw.interfaceLists : [],
    interfaceListMembers: Array.isArray(raw.interfaceListMembers) ? raw.interfaceListMembers : [],
    pppoeServers: Array.isArray(raw.pppoeServers) ? raw.pppoeServers : [],
    pppProfiles: Array.isArray(raw.pppProfiles) ? raw.pppProfiles : [],
    hotspotServers: Array.isArray(raw.hotspotServers) ? raw.hotspotServers : [],
    hotspotServerProfiles: Array.isArray(raw.hotspotServerProfiles) ? raw.hotspotServerProfiles : [],
    hotspotUserProfiles: Array.isArray(raw.hotspotUserProfiles) ? raw.hotspotUserProfiles : [],
    hotspotWalledGarden: Array.isArray(raw.hotspotWalledGarden) ? raw.hotspotWalledGarden : [],
    ipPools: Array.isArray(raw.ipPools) ? raw.ipPools : [],
    services: Array.isArray(raw.services) ? raw.services : [],
    firewall: {
      filter: Array.isArray(raw.firewall?.filter) ? raw.firewall.filter : [],
      nat: Array.isArray(raw.firewall?.nat) ? raw.firewall.nat : [],
      mangle: Array.isArray(raw.firewall?.mangle) ? raw.firewall.mangle : []
    },
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    syncedAt: raw.syncedAt || null
  };
}

function annotateFirewallRules(resources, routerMeta) {
  const out = normalizeCachedResources(resources);
  const enrichedMeta = { ...(routerMeta || {}), services: out.services };
  for (const tbl of ['filter', 'nat', 'mangle']) {
    const list = out.firewall[tbl];
    out.firewall[tbl] = list.map(rule => {
      const guard = classifyFirewallRuleProtection(rule, enrichedMeta, list);
      return {
        ...rule,
        protected: guard.protected,
        protectionReasons: guard.reasons
      };
    });
  }
  return out;
}

async function persistResourceCache(tenantId, routerId, resources) {
  try {
    await db.query(
      `UPDATE router_devices
       SET resource_cache_json=$1::jsonb, resource_cached_at=NOW(), status='online', last_synced=NOW(), updated_at=NOW()
       WHERE id=$2 AND tenant_id=$3`,
      [JSON.stringify(resources), routerId, tenantId]
    );
  } catch (err) {
    throw Object.assign(new Error('Resource cache update failed.'), {statusCode:503});
  }
}

async function persistTelemetryCache(tenantId, routerId, telemetry) {
  try {
    const cpu = telemetry?.cpuLoad != null && Number.isFinite(Number(telemetry?.cpuLoad)) ? Math.max(0, Math.min(100, Math.round(Number(telemetry.cpuLoad)))) : null;
    await db.query(
      `UPDATE router_devices
       SET telemetry_json=$1::jsonb, telemetry_cached_at=NOW(), status='online', last_synced=NOW(),
           board_model=COALESCE(NULLIF($2,''), board_model),
           ros_version=COALESCE(NULLIF($3,''), ros_version),
           identity=COALESCE(NULLIF($4,''), identity),
           cpu_load=COALESCE($5, cpu_load),
           updated_at=NOW()
       WHERE id=$6 AND tenant_id=$7`,
      [
        JSON.stringify(telemetry),
        String(telemetry?.boardName || ''),
        String(telemetry?.version || ''),
        String(telemetry?.identity || ''),
        cpu,
        routerId,
        tenantId
      ]
    );
  } catch (err) {
    throw Object.assign(new Error('Telemetry cache update failed.'), {statusCode:503});
  }
}

async function getCachedResources({ tenantId, routerId = null, refresh = false } = {}) {
  const router = await resolveTenantRouter(tenantId, routerId);
  const existing = normalizeCachedResources(router.resource_cache_json);
  const hasCache = Boolean(router.resource_cached_at || existing.syncedAt);

  if (!refresh && hasCache) {
    const annotated = annotateFirewallRules(existing, router);
    return {
      router: sanitizeRouterSummary(router),
      resources: annotated,
      topology: topologyMapService.buildTopologyMap(annotated),
      cached: true,
      offline: false,
      ...freshness(router.resource_cached_at || existing.syncedAt)
    };
  }

  try {
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const live = await limitedRead(() => runtime.collectManageableResources({ operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 }));
    const annotated = annotateFirewallRules(live, router);
    return {
      router: sanitizeRouterSummary({ ...router, status: 'online' }),
      resources: annotated,
      topology: topologyMapService.buildTopologyMap(annotated),
      cached: false,
      offline: false,
      ...freshness(live.syncedAt)
    };
  } catch (error) {
    const annotated = annotateFirewallRules(existing, router);
    return {
      router: sanitizeRouterSummary(router),
      resources: annotated,
      topology: topologyMapService.buildTopologyMap(annotated),
      cached: true,
      offline: true,
      ...freshness(router.resource_cached_at || existing.syncedAt,true),
      warning: error?.message || 'Router is unreachable; showing last cached resources.'
    };
  }
}

async function syncAndCacheResources({ tenantId, routerId }) {
  const router = await resolveTenantRouter(tenantId, routerId);
  const runtime = await mikrotikService.runtimePool.getRuntime(router);
  const live = await runtime.collectManageableResources({ operationTimeoutMs: 30000, handshakeTimeoutMs: 15000 });
  await persistResourceCache(router.tenant_id, router.id, live);
  const annotated = annotateFirewallRules(live, router);
  return {
    router: sanitizeRouterSummary({ ...router, status: 'online' }),
    resources: annotated,
    topology: topologyMapService.buildTopologyMap(annotated),
    cached: false,
    offline: false,
    ...freshness(live.syncedAt)
  };
}

async function getLiveTelemetry({ tenantId, routerId, force = false, persist = false } = {}) {
  const router = await resolveTenantRouter(tenantId, routerId);
  const cacheKey = `${router.tenant_id}:${router.id}`;
  const mem = telemetryMemoryCache.get(cacheKey);
  if (!force && !persist && mem && Date.now() - mem.at < TELEMETRY_TTL_MS) {
    return {
      router: sanitizeRouterSummary(router),
      telemetry: mem.telemetry,
      cached: true,
      offline: false,
      cachedAt: mem.telemetry.checkedAt
    };
  }
  try {
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const telemetry = await limitedRead(() => runtime.getLiveTelemetrySnapshot({ operationTimeoutMs: 15000, handshakeTimeoutMs: 10000 }));
    telemetryMemoryCache.set(cacheKey, { at: Date.now(), telemetry });
    if (persist) await persistTelemetryCache(router.tenant_id, router.id, telemetry);
    return {
      router: sanitizeRouterSummary({
        ...router,
        status: 'online',
        board_model: telemetry.boardName || router.board_model,
        ros_version: telemetry.version || router.ros_version,
        cpu_load: telemetry.cpuLoad,
        identity: telemetry.identity || router.identity
      }),
      telemetry,
      cached: false,
      offline: false,
      cachedAt: telemetry.checkedAt
    };
  } catch (error) {
    if (persist) throw error;
    const fallback = router.telemetry_json && Object.keys(router.telemetry_json).length ? router.telemetry_json : null;
    return {
      router: sanitizeRouterSummary({ ...router, status: 'offline' }),
      telemetry: fallback,
      cached: true,
      offline: true,
      cachedAt: router.telemetry_cached_at || fallback?.checkedAt || null,
      warning: error?.message || 'Router unreachable.'
    };
  }
}

async function getLiveNocTelemetry({ tenantId, routerId, iface = '', force = false } = {}) {
  const router = await resolveTenantRouter(tenantId, routerId);
  const rawIfaces = Array.isArray(router.resource_cache_json?.interfaces) ? router.resource_cache_json.interfaces : [];
  const interfaces = rawIfaces
    .filter(item => item && item.name && !item.disabled)
    .map(item => ({
      name: String(item.name).trim(),
      type: String(item.type || '').trim(),
      running: Boolean(item.running),
      comment: String(item.comment || '').trim()
    }));
  const cleanIface = String(iface || '').trim().slice(0, 100);
  if (/[\r\n\0]/.test(cleanIface)) {
    throw Object.assign(new Error('Invalid interface name.'), { statusCode: 400, code: 'VALIDATION_ERROR' });
  }
  const defaultIface =
    interfaces.find(i => i.running && /\b(wan|isp|uplink|pppoe-out)\b/i.test(`${i.name} ${i.comment}`))?.name ||
    interfaces.find(i => i.running && /^(ether\d+|sfp[^\s]*)$/i.test(i.name))?.name ||
    interfaces.find(i => i.running)?.name ||
    interfaces[0]?.name ||
    'ether1';
  const selectedIface = cleanIface || defaultIface;
  const cacheKey = `${router.tenant_id}:${router.id}:${selectedIface}`;
  const mem = nocTelemetryCache.get(cacheKey);
  if (!force && mem && Date.now() - mem.at < NOC_TELEMETRY_TTL_MS) {
    return { ...mem.payload, cached: true };
  }
  if (!force && nocTelemetryInFlight.has(cacheKey)) {
    const shared = await nocTelemetryInFlight.get(cacheKey);
    return { ...shared, cached: true };
  }
  const task = limitedRead(async () => {
    try {
      const runtime = await mikrotikService.runtimePool.getRuntime(router);
      const snapshot = await runtime.getLiveTelemetrySnapshot({ operationTimeoutMs: 12000, handshakeTimeoutMs: 8000 });
      const traffic = typeof runtime.getInterfaceTraffic === 'function'
        ? await runtime.getInterfaceTraffic(selectedIface, { operationTimeoutMs: 8000, handshakeTimeoutMs: 6000 }).catch(() => null)
        : null;
      const rate = v => v != null && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
      let rxBps = rate(traffic?.rxBitsPerSecond ?? traffic?.rxBps ?? traffic?.['rx-bits-per-second']);
      let txBps = rate(traffic?.txBitsPerSecond ?? traffic?.txBps ?? traffic?.['tx-bits-per-second']);

      // Safe read-only delta fallback using /interface/print rx-byte/tx-byte counters if monitor-traffic returned 0/null.
      let liveInterfaces = interfaces;
      if ((!rxBps && !txBps) || !liveInterfaces.length) {
        let ifaceRows = [];
        if (typeof runtime._withConnection === 'function') {
          ifaceRows = await runtime._withConnection('interface counters', async (conn) => {
            const rows = await conn.write('/interface/print');
            return Array.isArray(rows) ? rows : [];
          }, undefined, 8000, 6000).catch(() => []);
        } else if (typeof runtime.getInterfaces === 'function') {
          ifaceRows = await runtime.getInterfaces().catch(() => []);
        }
        if (Array.isArray(ifaceRows) && ifaceRows.length) {
          if (!liveInterfaces.length) {
            liveInterfaces = ifaceRows
              .filter(r => r && r.name && String(r.disabled) !== 'true' && r.disabled !== true)
              .map(r => ({
                name: String(r.name).trim(),
                type: String(r.type || '').trim(),
                running: String(r.running) === 'true' || r.running === true,
                comment: String(r.comment || '').trim()
              }));
          }
          const matchedRow = ifaceRows.find(r => String(r?.name || '').trim() === selectedIface);
          if (matchedRow && !rxBps && !txBps) {
            const rxByte = Number(matchedRow['rx-byte'] ?? matchedRow.rxByte);
            const txByte = Number(matchedRow['tx-byte'] ?? matchedRow.txByte);
            const nowMs = Date.now();
            const prev = nocByteCounterCache.get(cacheKey);
            if (Number.isFinite(rxByte) && Number.isFinite(txByte)) {
              if (prev && nowMs > prev.at && rxByte >= prev.rxByte && txByte >= prev.txByte) {
                const elapsedSec = (nowMs - prev.at) / 1000;
                if (elapsedSec >= 0.5) {
                  rxBps = Math.round(((rxByte - prev.rxByte) * 8) / elapsedSec);
                  txBps = Math.round(((txByte - prev.txByte) * 8) / elapsedSec);
                }
              }
              nocByteCounterCache.set(cacheKey, { at: nowMs, rxByte, txByte });
            }
          }
        }
      }

      const telemetry = {
        cpu_load: snapshot.cpuLoad ?? null,
        memory_used_mb: snapshot.usedMemoryMb ?? null,
        memory_total_mb: snapshot.totalMemoryMb ?? null,
        memory_percent: snapshot.memoryUsagePercent ?? null,
        uptime: snapshot.uptime || '—',
        board_name: snapshot.boardName || router.board_model || '—',
        version: snapshot.version || router.ros_version || '—',
        identity: snapshot.identity || router.identity || router.router_name,
        pppoe_active: snapshot.activePppoeSessions ?? null,
        hotspot_active: snapshot.activeHotspotSessions ?? null,
        interfaces: liveInterfaces,
        selected_iface: selectedIface,
        rx_bps: rxBps,
        tx_bps: txBps,
        rx_mbps: rxBps == null ? null : Number((rxBps / 1e6).toFixed(2)),
        tx_mbps: txBps == null ? null : Number((txBps / 1e6).toFixed(2)),
        checked_at: snapshot.checkedAt || new Date().toISOString()
      };
      const payload = {
        router: sanitizeRouterSummary({
          ...router,
          status: 'online',
          board_model: telemetry.board_name || router.board_model,
          ros_version: telemetry.version || router.ros_version,
          cpu_load: telemetry.cpu_load,
          identity: telemetry.identity || router.identity
        }),
        telemetry,
        cached: false,
        offline: false
      };
      nocTelemetryCache.set(cacheKey, { at: Date.now(), payload });
      return payload;
    } catch (error) {
      const fallback = router.telemetry_json && Object.keys(router.telemetry_json).length ? router.telemetry_json : {};
      return {
        router: sanitizeRouterSummary({ ...router, status: 'offline' }),
        telemetry: {
          cpu_load: fallback.cpuLoad ?? null,
          memory_used_mb: fallback.usedMemoryMb ?? null,
          memory_total_mb: fallback.totalMemoryMb ?? null,
          memory_percent: fallback.memoryUsagePercent ?? null,
          uptime: fallback.uptime || '—',
          board_name: router.board_model || fallback.boardName || '—',
          version: router.ros_version || fallback.version || '—',
          identity: router.identity || router.router_name,
          pppoe_active: fallback.activePppoeSessions ?? null,
          hotspot_active: fallback.activeHotspotSessions ?? null,
          interfaces,
          selected_iface: selectedIface,
          rx_bps: null,
          tx_bps: null,
          rx_mbps: null,
          tx_mbps: null,
          checked_at: router.telemetry_cached_at || fallback.checkedAt || null
        },
        cached: true,
        offline: true,
        warning: error?.message || 'Router unreachable.'
      };
    }
  }).finally(() => nocTelemetryInFlight.delete(cacheKey));
  nocTelemetryInFlight.set(cacheKey, task);
  return task;
}

function sanitizeRouterSummary(router) {
  return {
    id: String(router.id),
    router_name: router.router_name,
    host: router.host,
    api_port: Number(router.api_port),
    api_type: router.api_type || 'native_api',
    is_active: Boolean(router.is_active),
    status: router.status || 'offline',
    identity: router.identity || router.router_name,
    board_model: router.board_model || '',
    ros_version: router.ros_version || '',
    cpu_load: router.cpu_load != null ? Number(router.cpu_load) : null,
    last_synced: router.last_synced || null,
    resource_cached_at: router.resource_cached_at || null,
    telemetry_cached_at: router.telemetry_cached_at || null
  };
}

async function logNetworkAudit(req, action, details) {
  try {
    const adminId = String(req?.session?.adminUser || req?.auth?.username || req?.session?.username || 'admin').slice(0, 100);
    const ipAddress = String((req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req?.ip || '').slice(0, 50) || null;
    await db.query(
      'INSERT INTO audit_logs (customer_id, admin_id, action, details, ip_address) VALUES ($1,$2,$3,$4,$5)',
      [null, adminId, String(action || 'MIKROTIK_NETWORK_MUTATION').slice(0, 100), JSON.stringify(details || {}), ipAddress]
    );
  } catch (err) {
    console.warn('[MikroTik Network Audit] Failed to write audit log:', err?.message || err);
  }
}

module.exports = {
  TELEMETRY_TTL_MS,
  PROTECTED_MGMT_PORTS,
  collectProtectedMgmtPorts,
  parseTenantId,
  parseRouterId,
  classifyFirewallRuleProtection,
  assertFirewallRuleMutationAllowed,
  assertFirewallRuleAddSafe,
  findInterfaceReferences,
  resolveTenantRouter,
  normalizeCachedResources,
  annotateFirewallRules,
  getCachedResources,
  syncAndCacheResources,
  NOC_TELEMETRY_TTL_MS,
  getLiveTelemetry,
  getLiveTraffic,
  getLiveNocTelemetry,
  logNetworkAudit,
  _clearTelemetryMemoryCache: () => {
    telemetryMemoryCache.clear();
    nocTelemetryCache.clear();
    nocTelemetryInFlight.clear();
    nocByteCounterCache.clear();
  }
};

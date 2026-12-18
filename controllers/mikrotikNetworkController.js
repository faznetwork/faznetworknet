'use strict';

const mikrotikService = require('../services/mikrotikService');
const cacheService = require('../services/routerResourceCacheService');

function sendError(res, error, fallbackMsg) {
  const status = Number(error?.statusCode) || 503;
  return res.status(status).set('Cache-Control', 'no-store').json({
    success: false,
    code: error?.code || error?.errorCode || 'MIKROTIK_NETWORK_ERROR',
    reasons: Array.isArray(error?.reasons) ? error.reasons : undefined,
    message: error?.message || fallbackMsg || 'MikroTik network operation failed.'
  });
}

async function resolveContext(req) {
  const tenantId = cacheService.parseTenantId(req);
  if (!tenantId) throw Object.assign(new Error('Valid tenant context is required.'), { statusCode: 400, code: 'TENANT_REQUIRED' });
  const routerId = req.params.routerId ?? req.query.routerId ?? null;
  const router = await cacheService.resolveTenantRouter(tenantId, routerId);
  return { tenantId, router };
}

async function refreshCacheBestEffort(tenantId, routerId) {
  try {
    return await cacheService.syncAndCacheResources({ tenantId, routerId });
  } catch (err) {
    console.warn('[MikroTik Network] Post-mutation cache refresh failed:', err?.message || err);
    return null;
  }
}

exports.getResources = async (req, res) => {
  try {
    const tenantId = cacheService.parseTenantId(req);
    if (!tenantId) return res.status(400).json({ success: false, code: 'TENANT_REQUIRED', message: 'Valid tenant context is required.' });
    const routerId = req.params.routerId ?? req.query.routerId ?? null;
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await cacheService.getCachedResources({ tenantId, routerId, refresh });
    return res.set('Cache-Control', 'no-store').json({ success: true, ...data });
  } catch (error) {
    return sendError(res, error, 'Unable to load router network resources.');
  }
};

// =========================================================================
// PPPoE Servers (/interface/pppoe-server/server)
// =========================================================================
exports.createPppoeServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const created = await runtime.createPppoeServer(req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_PPPOE_SERVER_CREATE', { tenantId, routerId: router.id, ...created });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'PPPoE server "' + created.serviceName + '" created.' });
  } catch (error) {
    return sendError(res, error, 'Failed to create PPPoE server.');
  }
};

exports.updatePppoeServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const updated = await runtime.updatePppoeServer(req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_PPPOE_SERVER_UPDATE', { tenantId, routerId: router.id, itemId: req.params.itemId, body: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'PPPoE server updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update PPPoE server.');
  }
};

exports.togglePppoeServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const disabled = req.body?.disabled === true;
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.togglePppoeServer(req.params.itemId, disabled, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_PPPOE_SERVER_TOGGLE', { tenantId, routerId: router.id, itemId: req.params.itemId, disabled });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, disabled, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: disabled ? 'PPPoE server disabled.' : 'PPPoE server enabled.' });
  } catch (error) {
    return sendError(res, error, 'Failed to toggle PPPoE server.');
  }
};

exports.deletePppoeServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.deletePppoeServer(req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_PPPOE_SERVER_DELETE', { tenantId, routerId: router.id, itemId: req.params.itemId });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'PPPoE server deleted.' });
  } catch (error) {
    return sendError(res, error, 'Failed to delete PPPoE server.');
  }
};

// =========================================================================
// Hotspot Servers (/ip/hotspot)
// =========================================================================
exports.createHotspotServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const created = await runtime.createHotspotServer(req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_HOTSPOT_SERVER_CREATE', { tenantId, routerId: router.id, ...created });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Hotspot server "' + created.name + '" created.' });
  } catch (error) {
    return sendError(res, error, 'Failed to create Hotspot server.');
  }
};

exports.updateHotspotServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const updated = await runtime.updateHotspotServer(req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_HOTSPOT_SERVER_UPDATE', { tenantId, routerId: router.id, itemId: req.params.itemId, body: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Hotspot server updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update Hotspot server.');
  }
};

exports.toggleHotspotServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const disabled = req.body?.disabled === true;
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.toggleHotspotServer(req.params.itemId, disabled, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_HOTSPOT_SERVER_TOGGLE', { tenantId, routerId: router.id, itemId: req.params.itemId, disabled });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, disabled, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: disabled ? 'Hotspot server disabled.' : 'Hotspot server enabled.' });
  } catch (error) {
    return sendError(res, error, 'Failed to toggle Hotspot server.');
  }
};

exports.deleteHotspotServer = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.deleteHotspotServer(req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_HOTSPOT_SERVER_DELETE', { tenantId, routerId: router.id, itemId: req.params.itemId });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Hotspot server deleted.' });
  } catch (error) {
    return sendError(res, error, 'Failed to delete Hotspot server.');
  }
};

// =========================================================================
// VLANs (/interface/vlan)
// =========================================================================
exports.createVlan = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const created = await runtime.createVlan(req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_VLAN_CREATE', { tenantId, routerId: router.id, ...created });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'VLAN "' + created.name + '" (ID ' + created.vlanId + ') created.' });
  } catch (error) {
    return sendError(res, error, 'Failed to create VLAN.');
  }
};

exports.updateVlan = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const updated = await runtime.updateVlan(req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_VLAN_UPDATE', { tenantId, routerId: router.id, itemId: req.params.itemId, body: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'VLAN updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update VLAN.');
  }
};

exports.toggleVlan = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const disabled = req.body?.disabled === true;
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.toggleVlan(req.params.itemId, disabled, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_VLAN_TOGGLE', { tenantId, routerId: router.id, itemId: req.params.itemId, disabled });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, disabled, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: disabled ? 'VLAN disabled.' : 'VLAN enabled.' });
  } catch (error) {
    return sendError(res, error, 'Failed to toggle VLAN.');
  }
};

exports.deleteVlan = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const force = req.query.force === '1' || req.body?.force === true;
    const cached = cacheService.normalizeCachedResources(router.resource_cache_json);
    const targetVlan = cached.vlans.find(v => String(v.id) === String(req.params.itemId));
    if (targetVlan && !force) {
      const refs = cacheService.findInterfaceReferences(targetVlan.name, cached);
      if (refs.length) {
        return res.status(409).json({
          success: false,
          code: 'INTERFACE_IN_USE',
          references: refs,
          message: 'VLAN "' + targetVlan.name + '" is referenced by: ' + refs.join(', ') + '. Disable/reassign them first or confirm forced removal.'
        });
      }
    }
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.deleteVlan(req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_VLAN_DELETE', { tenantId, routerId: router.id, itemId: req.params.itemId, name: targetVlan?.name || null });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'VLAN deleted.' });
  } catch (error) {
    return sendError(res, error, 'Failed to delete VLAN.');
  }
};

// =========================================================================
// Bridges & Bridge Ports (/interface/bridge, /interface/bridge/port)
// =========================================================================
exports.createBridge = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    if ((req.body?.vlanFiltering === true || req.body?.vlan_filtering === true) && req.body?.confirmVlanFiltering !== true) {
      return res.status(409).json({
        success: false,
        code: 'BRIDGE_VLAN_FILTERING_CONFIRM_REQUIRED',
        message: 'Enabling VLAN Filtering on a bridge carrying management traffic can interrupt RouterOS API access. Confirm before proceeding.'
      });
    }
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const created = await runtime.createBridge(req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_CREATE', { tenantId, routerId: router.id, ...created });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Bridge "' + created.name + '" created.' });
  } catch (error) {
    return sendError(res, error, 'Failed to create Bridge.');
  }
};

exports.updateBridge = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    if ((req.body?.vlanFiltering === true || req.body?.vlan_filtering === true) && req.body?.confirmVlanFiltering !== true) {
      return res.status(409).json({
        success: false,
        code: 'BRIDGE_VLAN_FILTERING_CONFIRM_REQUIRED',
        message: 'Enabling VLAN Filtering on an active bridge can sever management connectivity if the CPU port is not tagged. Confirm before proceeding.'
      });
    }
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const updated = await runtime.updateBridge(req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_UPDATE', { tenantId, routerId: router.id, itemId: req.params.itemId, body: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Bridge updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update Bridge.');
  }
};

exports.deleteBridge = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const force = req.query.force === '1' || req.body?.force === true;
    const cached = cacheService.normalizeCachedResources(router.resource_cache_json);
    const target = cached.bridges.find(b => String(b.id) === String(req.params.itemId));
    if (target && !force) {
      const refs = cacheService.findInterfaceReferences(target.name, cached);
      if (refs.length) {
        return res.status(409).json({
          success: false,
          code: 'INTERFACE_IN_USE',
          references: refs,
          message: 'Bridge "' + target.name + '" is referenced by: ' + refs.join(', ') + '. Reassign them first or confirm forced removal.'
        });
      }
    }
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.deleteBridge(req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_DELETE', { tenantId, routerId: router.id, itemId: req.params.itemId, name: target?.name || null });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Bridge deleted.' });
  } catch (error) {
    return sendError(res, error, 'Failed to delete Bridge.');
  }
};

exports.addBridgePort = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const created = await runtime.addBridgePort(req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_PORT_ADD', { tenantId, routerId: router.id, ...created });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Port "' + created.interface + '" added to bridge "' + created.bridge + '".' });
  } catch (error) {
    return sendError(res, error, 'Failed to add bridge port.');
  }
};

exports.updateBridgePort = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const updated = await runtime.updateBridgePort(req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_PORT_UPDATE', { tenantId, routerId: router.id, itemId: req.params.itemId, body: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Bridge port updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update bridge port.');
  }
};

exports.removeBridgePort = async (req, res) => {
  try {
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    await runtime.removeBridgePort(req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_BRIDGE_PORT_REMOVE', { tenantId, routerId: router.id, itemId: req.params.itemId });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Bridge port removed.' });
  } catch (error) {
    return sendError(res, error, 'Failed to remove bridge port.');
  }
};

// =========================================================================
// Firewall Filter / NAT / Mangle (Strict Server-Side Lockout Guardrails)
// =========================================================================
async function loadLiveFirewallTable(runtime, table) {
  const rules = await runtime.getFirewallRules(table, { operationTimeoutMs: 20000, handshakeTimeoutMs: 12000 });
  return Array.isArray(rules) ? rules : [];
}

exports.addFirewallRule = async (req, res) => {
  try {
    const table = String(req.params.table || '').trim().toLowerCase();
    if (!['filter', 'nat', 'mangle'].includes(table)) {
      return res.status(400).json({ success: false, message: 'Firewall table must be filter, nat, or mangle.' });
    }
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const existing = await loadLiveFirewallTable(runtime, table);
    cacheService.assertFirewallRuleAddSafe(table, req.body || {}, existing, router);
    const created = await runtime.addFirewallRule(table, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_FIREWALL_ADD', { tenantId, routerId: router.id, table, rule: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.status(201).json({ success: true, created, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Firewall ' + table + ' rule added.' });
  } catch (error) {
    return sendError(res, error, 'Failed to add firewall rule.');
  }
};

exports.updateFirewallRule = async (req, res) => {
  try {
    const table = String(req.params.table || '').trim().toLowerCase();
    if (!['filter', 'nat', 'mangle'].includes(table)) {
      return res.status(400).json({ success: false, message: 'Firewall table must be filter, nat, or mangle.' });
    }
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const existing = await loadLiveFirewallTable(runtime, table);
    const target = existing.find(r => String(r.id) === String(req.params.itemId));
    if (!target) return res.status(404).json({ success: false, code: 'FIREWALL_RULE_NOT_FOUND', message: 'Firewall rule not found on router.' });
    cacheService.assertFirewallRuleMutationAllowed(target, 'update', router, existing);
    const updated = await runtime.updateFirewallRule(table, req.params.itemId, req.body || {}, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_FIREWALL_UPDATE', { tenantId, routerId: router.id, table, itemId: req.params.itemId, before: target, after: req.body });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, updated, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Firewall ' + table + ' rule updated.' });
  } catch (error) {
    return sendError(res, error, 'Failed to update firewall rule.');
  }
};

exports.toggleFirewallRule = async (req, res) => {
  try {
    const table = String(req.params.table || '').trim().toLowerCase();
    if (!['filter', 'nat', 'mangle'].includes(table)) {
      return res.status(400).json({ success: false, message: 'Firewall table must be filter, nat, or mangle.' });
    }
    const disabled = req.body?.disabled === true;
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const existing = await loadLiveFirewallTable(runtime, table);
    const target = existing.find(r => String(r.id) === String(req.params.itemId));
    if (!target) return res.status(404).json({ success: false, code: 'FIREWALL_RULE_NOT_FOUND', message: 'Firewall rule not found on router.' });
    cacheService.assertFirewallRuleMutationAllowed(target, disabled ? 'disable' : 'enable', router, existing);
    await runtime.toggleFirewallRule(table, req.params.itemId, disabled, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_FIREWALL_TOGGLE', { tenantId, routerId: router.id, table, itemId: req.params.itemId, disabled, rule: target });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, disabled, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: disabled ? 'Firewall rule disabled.' : 'Firewall rule enabled.' });
  } catch (error) {
    return sendError(res, error, 'Failed to toggle firewall rule.');
  }
};

exports.deleteFirewallRule = async (req, res) => {
  try {
    const table = String(req.params.table || '').trim().toLowerCase();
    if (!['filter', 'nat', 'mangle'].includes(table)) {
      return res.status(400).json({ success: false, message: 'Firewall table must be filter, nat, or mangle.' });
    }
    const { tenantId, router } = await resolveContext(req);
    const runtime = await mikrotikService.runtimePool.getRuntime(router);
    const existing = await loadLiveFirewallTable(runtime, table);
    const target = existing.find(r => String(r.id) === String(req.params.itemId));
    if (!target) return res.status(404).json({ success: false, code: 'FIREWALL_RULE_NOT_FOUND', message: 'Firewall rule not found on router.' });
    cacheService.assertFirewallRuleMutationAllowed(target, 'delete', router, existing);
    await runtime.deleteFirewallRule(table, req.params.itemId, { operationTimeoutMs: 25000, handshakeTimeoutMs: 12000 });
    await cacheService.logNetworkAudit(req, 'MIKROTIK_FIREWALL_DELETE', { tenantId, routerId: router.id, table, itemId: req.params.itemId, deletedRule: target });
    const refreshed = await refreshCacheBestEffort(tenantId, router.id);
    return res.json({ success: true, ...(refreshed ? { resources: refreshed.resources, cachedAt: refreshed.cachedAt } : {}), message: 'Firewall rule deleted.' });
  } catch (error) {
    return sendError(res, error, 'Failed to delete firewall rule.');
  }
};

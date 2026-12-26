"use strict";

// Customer 360 router remote access endpoints. Mounted admin-only
// (requireAdminOnly) with customer ownership checks in customerRoutes;
// router public settings live under /api/mikrotik (super_admin/admin).

const db = require("../db");
const service = require("../services/routerRemoteService");
const rescueDhcpService = require("../services/routerRescueDhcpService");
const { audit } = require("../services/auditService");

const { requestTenantId: tenantIdOf } = require('../utils/customerIdentity');

// requireCustomerOwnership already resolved id-or-username to the row.
function customerKeyOf(req) {
  return req.tenantCustomer?.id ?? req.params.id;
}

async function mikrotikForTenant() {
  // Proxy resolves the tenant's active native-API router runtime.
  return require("../services/mikrotikService");
}

function sendError(res, error) {
  const status = error?.statusCode || 500;
  if (status >= 500) console.error("[RouterRemote]", error?.message || error);
  return res.status(status).json({
    success: false,
    code: error?.code || "ROUTER_REMOTE_ERROR",
    liveIp: error?.liveIp || null,
    message: status >= 500 ? "Router remote access request failed." : error.message
  });
}

exports.getState = async (req, res) => {
  try {
    const state = await service.getCustomerRemoteState(db.query.bind(db), tenantIdOf(req), customerKeyOf(req));
    return res.json({ success: true, ...state });
  } catch (error) { return sendError(res, error); }
};

// Access Router click: resolve live IP + manual/cached/auto-detected port.
// 409 ROUTER_REMOTE_NO_PORT (with liveIp) when nothing answers, so the UI
// shows a clear message instead of opening a dead tab.
exports.accessRouter = async (req, res) => {
  try {
    const mikrotik = await mikrotikForTenant();
    const target = await service.resolveAccessTarget({
      query: db.query.bind(db),
      tenantId: tenantIdOf(req),
      customerId: customerKeyOf(req),
      mikrotik
    });
    service.rememberAccess(tenantIdOf(req), target.customer.id, target.liveIp, {
      portStatus: 'open', detectedPort: target.port, detectedProtocol: target.protocol
    });
    if (target.detected) {
      await audit(req, {
        action: "ROUTER_REMOTE_PORT_DETECTED",
        resourceType: "customer",
        resourceId: req.params.id,
        after: { port: target.port, protocol: target.protocol, method: target.method }
      });
    }
    return res.json({
      success: true,
      online: true,
      liveIp: target.liveIp,
      liveIpSource: target.liveIpSource,
      directUrl: target.directUrl,
      port: target.port,
      protocol: target.protocol,
      portSource: target.portSource,
      method: target.method,
      detected: target.detected
    });
  } catch (error) {
    if (error.code === 'ROUTER_REMOTE_NO_PORT' && error.customerId && error.liveIp) {
      service.rememberAccess(tenantIdOf(req), error.customerId, error.liveIp, { portStatus: 'closed' });
    }
    return sendError(res, error);
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const saved = await service.updateCustomerRemoteSettings(
      db.query.bind(db), tenantIdOf(req), customerKeyOf(req), req.body || {});
    await audit(req, {
      action: "ROUTER_REMOTE_SETTINGS_UPDATE",
      resourceType: "customer",
      resourceId: req.params.id,
      after: saved
    });
    const state = await service.getCustomerRemoteState(db.query.bind(db), tenantIdOf(req), customerKeyOf(req));
    return res.json({ success: true, ...state });
  } catch (error) { return sendError(res, error); }
};

exports.createTempLink = async (req, res) => {
  try {
    const mikrotik = await mikrotikForTenant();
    const forward = await service.createTempForward({
      query: db.query.bind(db),
      tenantId: tenantIdOf(req),
      customerId: customerKeyOf(req),
      ttlMinutes: req.body?.ttlMinutes ?? req.body?.ttl_minutes,
      createdBy: String(req.session?.adminUser || req.auth?.username || "admin").slice(0, 120),
      mikrotik
    });
    await audit(req, {
      action: "ROUTER_TEMP_FORWARD_CREATE",
      resourceType: "customer",
      resourceId: req.params.id,
      after: { forwardId: forward.id, publicPort: forward.publicPort, expiresAt: forward.expiresAt }
    });
    return res.status(201).json({ success: true, tempForward: forward });
  } catch (error) { return sendError(res, error); }
};

exports.closeTempLink = async (req, res) => {
  try {
    const mikrotik = await mikrotikForTenant();
    const closed = await service.closeTempForward({
      query: db.query.bind(db),
      tenantId: tenantIdOf(req),
      customerId: customerKeyOf(req),
      forwardId: req.params.forwardId,
      mikrotik
    });
    await audit(req, {
      action: "ROUTER_TEMP_FORWARD_CLOSE",
      resourceType: "customer",
      resourceId: req.params.id,
      after: closed
    });
    return res.json({ success: true, ...closed });
  } catch (error) { return sendError(res, error); }
};

exports.updateRouterPublicSettings = async (req, res) => {
  try {
    const saved = await service.updateRouterPublicSettings(
      db.query.bind(db), tenantIdOf(req), req.params.id, req.body || {});
    await audit(req, {
      action: "ROUTER_PUBLIC_ACCESS_SETTINGS_UPDATE",
      resourceType: "router_device",
      resourceId: req.params.id,
      after: saved
    });
    return res.json({ success: true, router: saved });
  } catch (error) { return sendError(res, error); }
};

function resolvePortalHost(req, res) {
  return (res && res.locals && res.locals.portalBaseUrl) || (req.get ? req.get("host") : "") || "";
}

exports.getRescueDhcpStatus = async (req, res) => {
  try {
    const status = await rescueDhcpService.getRescueDhcpStatus({
      tenantId: tenantIdOf(req),
      routerId: req.query.routerId,
      portalHost: resolvePortalHost(req, res)
    });
    return res.json({ success: true, ...status });
  } catch (error) { return sendError(res, error); }
};

exports.applyRescueDhcp = async (req, res) => {
  try {
    const status = await rescueDhcpService.applyRescueDhcp({
      tenantId: tenantIdOf(req),
      routerId: req.body?.routerId,
      interfaceName: req.body?.interfaceName,
      portalHost: resolvePortalHost(req, res),
      actor: req
    });
    return res.json({ success: true, ...status });
  } catch (error) { return sendError(res, error); }
};

exports.removeRescueDhcp = async (req, res) => {
  try {
    const status = await rescueDhcpService.removeRescueDhcp({
      tenantId: tenantIdOf(req),
      routerId: req.body?.routerId,
      portalHost: resolvePortalHost(req, res),
      actor: req
    });
    return res.json({ success: true, ...status });
  } catch (error) { return sendError(res, error); }
};

"use strict";

// Customer 360 router remote access endpoints. Mounted admin-only
// (requireAdminOnly) with customer ownership checks in customerRoutes;
// router public settings live under /api/mikrotik (super_admin/admin).

const db = require("../db");
const service = require("../services/routerRemoteService");
const proxyService = require("../services/routerRemoteProxyService");
const dnatService = require("../services/routerVpsDnatService");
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
    let proxyUrl = null;
    let proxyError = null;
    try {
      const proxySession = proxyService.createProxySession({
        tenantId: tenantIdOf(req),
        customerId: target.customer.id,
        targetIp: target.liveIp,
        targetPort: target.port,
        protocol: target.protocol,
        createdBy: req.session?.adminUser || req.session?.userId || null
      });
      proxyUrl = `/admin/router-proxy/${proxySession.token}/`;
    } catch (err) {
      proxyUrl = null;
      proxyError = err?.message || "Proxy session unavailable";
      console.error("[RouterProxy] createProxySession failed:", proxyError);
    }
    let dnatUrl = null;
    let dnatExpiresAt = null;
    let dnatPort = null;
    if (
      dnatService.isEnabled() &&
      dnatService.isAllowedCustomerSubnet(target.liveIp) &&
      dnatService.ALLOWED_TARGET_PORTS.has(Number(target.port))
    ) {
      try {
        const dnat = await dnatService.createOrReuseForward({
          tenantId: tenantIdOf(req),
          customerId: target.customer.id,
          targetIp: target.liveIp,
          targetPort: target.port
        });
        dnatUrl = dnat.dnatUrl;
        dnatExpiresAt = dnat.expiresAt;
        dnatPort = dnat.publicPort;
      } catch (err) {
        console.error("[RouterDnat] createOrReuseForward failed:", err?.message || err);
      }
    }
    return res.json({
      success: true,
      online: true,
      liveIp: target.liveIp,
      liveIpSource: target.liveIpSource,
      directUrl: target.directUrl,
      dnatUrl,
      dnatExpiresAt,
      dnatPort,
      proxyUrl,
      proxyError,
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

exports.handleProxyRequest = async (req, res) => {
  const startedAt = Date.now();
  const token = String(req.params.token || "").trim();
  const tokShort = token.slice(0, 6);
  try {
    const tenantId = tenantIdOf(req);
    const session = proxyService.getProxySession(token, tenantId);
    if (!session) {
      console.warn("[RouterProxy]", req.method, tokShort, "-> 404 session_not_found");
      return res.status(404).send("Router proxy session expired or not found.");
    }
    const prefix = `/admin/router-proxy/${token}`;
    const rawUrl = String(req.originalUrl || "/");
    let forwardPath = "/";
    if (rawUrl.startsWith(prefix)) {
      forwardPath = rawUrl.slice(prefix.length) || "/";
    } else if (req.params[0]) {
      forwardPath = "/" + String(req.params[0]);
    }
    if (!forwardPath.startsWith("/")) forwardPath = "/" + forwardPath;
    await proxyService.proxyHttpRequest(req, res, session, forwardPath);
    console.info("[RouterProxy]", req.method, tokShort, `${session.targetIp}:${session.targetPort}`, forwardPath, "->", res.statusCode || 200, `${Date.now() - startedAt}ms`);
    return undefined;
  } catch (error) {
    console.warn("[RouterProxy]", req.method, tokShort, "-> error:", error?.message || error, `${Date.now() - startedAt}ms`);
    return sendError(res, error);
  }
};

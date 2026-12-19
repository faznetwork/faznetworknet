"use strict";

const db = require("../db");
const tenantContext = require("../services/tenantContext");

const RESERVED_SUBDOMAINS = new Set(["www", "api"]);
const TENANT_CACHE_TTL_MS = 15_000;
const tenantLookupCache = new Map();

function stripPort(hostHeader) {
  const raw = String(hostHeader || "").split(",")[0].trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(1, end) : raw;
  }
  return raw.replace(/:\d+$/, "");
}

function resolveBaseDomain(req) {
  const envDomain = String(process.env.SAAS_BASE_DOMAIN || process.env.APP_BASE_DOMAIN || "").trim().toLowerCase();
  if (envDomain) {
    return envDomain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^www\./, "");
  }
  const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.BASE_URL || process.env.APP_URL || "").trim();
  if (baseUrl) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`);
      return parsed.hostname.toLowerCase().replace(/^www\./, "");
    } catch (_) {}
  }
  const host = stripPort(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "");
  if (!host || host === "localhost" || isIpAddress(host)) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length >= 2) {
    return parts.slice(-2).join(".");
  }
  return host;
}

function isIpAddress(host) {
  if (!host) return false;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function resolveSharedAppHosts() {
  const hosts = new Set(["isp.faznetwork.com"]);
  for (const raw of [process.env.APP_BASE_URL, process.env.PUBLIC_APP_URL]) {
    const val = String(raw || "").trim();
    if (!val) continue;
    try {
      const parsed = new URL(/^https?:\/\//i.test(val) ? val : `https://${val}`);
      const h = parsed.hostname.toLowerCase();
      if (h && h !== "faznetwork.com" && h !== "www.faznetwork.com") {
        hosts.add(h);
      }
    } catch (_) {}
  }
  return hosts;
}

function classifyHost(hostname, baseDomain) {
  const cleanHost = stripPort(hostname);
  if (!cleanHost || cleanHost === "localhost" || isIpAddress(cleanHost) || cleanHost.endsWith(".onrender.com")) {
    return { kind: "root", hostMode: "saas_app", host: cleanHost };
  }
  if (resolveSharedAppHosts().has(cleanHost)) {
    return { kind: "saas_app", hostMode: "saas_app", host: cleanHost };
  }
  const cleanBase = String(baseDomain || "").trim().toLowerCase().replace(/^www\./, "");
  if (
    cleanHost === "faznetwork.com" ||
    cleanHost === "www.faznetwork.com" ||
    cleanHost === "api.faznetwork.com" ||
    (cleanBase && (cleanHost === cleanBase || cleanHost === `www.${cleanBase}` || cleanHost === `api.${cleanBase}`))
  ) {
    return { kind: "root", hostMode: "isp_site", host: cleanHost };
  }
  // Per-tenant subdomain and custom_domain resolution is disabled; unknown hosts fail closed (404).
  return { kind: "disabled_subdomain", hostMode: "unknown", host: cleanHost };
}

function isStaticOrHealthPath(reqPath) {
  const p = String(reqPath || "");
  if (p === "/health" || p === "/healthz" || p === "/api/health/database" || p === "/favicon.ico") return true;
  if (/^\/(css|js|icons|assets|img|locales|uploads)\//i.test(p)) return true;
  return false;
}

function isSaasBillingPath(reqPath) {
  const p = String(reqPath || "");
  return p === "/admin/billing-plan" || p.startsWith("/api/saas/billing") ||
    p.startsWith("/api/pgw/callback/") || p === "/login" || p.startsWith("/api/auth/");
}

function isInviteBootstrapPath(reqPath) {
  const p = String(reqPath || "");
  return p === "/accept-tenant-invite" || p.startsWith("/api/saas/invite/");
}

async function lookupTenantByClassification(classification, dbModule = db) {
  if (classification.kind === "disabled_subdomain") {
    return null;
  }
  const cacheKey = classification.kind === "saas_app" ? "saas_app_root" : "root";
  const hit = tenantLookupCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.tenant;

  let tenant = null;
  try {
    const r = await dbModule.query("SELECT * FROM tenants WHERE is_root = TRUE OR id = 1 ORDER BY is_root DESC, id ASC LIMIT 1");
    tenant = r.rows?.[0] || { id: 1, slug: "default", name: "FAZ NETWORK", is_root: true, status: "active" };
  } catch (error) {
    // Graceful fallback before schema init completes on fresh boot
    if (classification.kind === "root" || classification.kind === "saas_app") {
      return { id: 1, slug: "default", name: "FAZ NETWORK", is_root: true, status: "active" };
    }
    throw error;
  }

  tenantLookupCache.set(cacheKey, { tenant, expiresAt: Date.now() + TENANT_CACHE_TTL_MS });
  return tenant;
}

async function lookupTenantById(tenantId, dbModule = db) {
  const id = tenantContext.parseValidTenantId(tenantId);
  if (!id) return null;
  const cacheKey = `id:${id}`;
  const hit = tenantLookupCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.tenant;
  const r = await dbModule.query("SELECT * FROM tenants WHERE id = $1 LIMIT 1", [id]);
  const tenant = r.rows?.[0] || null;
  if (tenant) {
    tenantLookupCache.set(cacheKey, { tenant, expiresAt: Date.now() + TENANT_CACHE_TTL_MS });
  }
  return tenant;
}

function readAuthenticatedCustomerTenantId(req) {
  try {
    const rawCookie = String(req.headers?.cookie || "")
      .split(";")
      .map(x => x.trim())
      .find(x => x.startsWith("faz_customer_session="));
    if (!rawCookie) return null;
    const token = decodeURIComponent(rawCookie.slice("faz_customer_session=".length));
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const rootSecret = String(process.env.CUSTOMER_SESSION_SECRET || "").trim();
    if (!rootSecret) return null;
    const crypto = require("crypto");
    const derivedKey = crypto.createHmac("sha256", rootSecret).update("faznetwork:customer-self-care:session-v1").digest("hex");
    const expected = crypto.createHmac("sha256", derivedKey).update(parts[0] + "." + parts[1]).digest("base64url");
    if (parts[2].length !== expected.length || !crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(expected))) {
      return null;
    }
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!payload.sub || Number(payload.exp) <= Math.floor(Date.now() / 1000)) return null;
    return tenantContext.parseValidTenantId(payload.tenantId);
  } catch (_) {
    return null;
  }
}

function invalidateTenantCache() {
  tenantLookupCache.clear();
}

function renderStatusResponse(req, res, statusCode, payload) {
  const isApi = String(req.originalUrl || req.path || "").startsWith("/api/");
  if (isApi || String(req.headers?.accept || "").includes("application/json")) {
    return res.status(statusCode).json({
      success: false,
      code: payload.code,
      message: payload.message
    });
  }
  return res.status(statusCode).render("tenant-status", {
    title: payload.title,
    heading: payload.heading,
    message: payload.message,
    code: payload.code,
    statusCode,
    tenantName: payload.tenantName || ""
  });
}

function createTenantResolver(options = {}) {
  const dbModule = options.db || db;
  return async function tenantResolver(req, res, next) {
    const rawHost = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
    const baseDomain = options.baseDomain !== undefined ? options.baseDomain : resolveBaseDomain(req);
    const classification = classifyHost(rawHost, baseDomain);
    req.tenantClassification = classification;
    req.hostMode = classification.hostMode || "isp_site";
    res.locals.hostMode = req.hostMode;

    // Session-authoritative tenant_id on shared SaaS host (and whenever authenticated):
    // never overwrite or shadow an authenticated user's tenant_id with root tenant 1.
    const sessionAuthTenantId = (req.session?.isAdmin === true || req.session?.auth?.isReseller === true)
      ? tenantContext.parseValidTenantId(req.session?.tenantId)
      : null;
    const customerCookieTenantId = !sessionAuthTenantId && (String(req.path || "").startsWith("/customer") || String(req.path || "").startsWith("/api/customer"))
      ? readAuthenticatedCustomerTenantId(req)
      : null;
    const authTenantId = sessionAuthTenantId || customerCookieTenantId;

    let tenant;
    try {
      if (classification.kind === "disabled_subdomain") {
        tenant = null;
      } else if (authTenantId) {
        tenant = await lookupTenantById(authTenantId, dbModule);
      } else {
        tenant = await lookupTenantByClassification(classification, dbModule);
      }
    } catch (error) {
      console.error("[TenantResolver] Lookup failed:", error?.message || error);
      // Fail CLOSED, never open: without a resolved tenant there is no ALS
      // store, so every tenant-scoped query would run unscoped against all
      // tenants with root defaults. Static/health paths carry no tenant
      // data and may still pass through.
      if (isStaticOrHealthPath(req.path)) return next();
      return renderStatusResponse(req, res, 503, {
        code: "TENANT_LOOKUP_FAILED",
        title: "Workspace Unavailable",
        heading: "Workspace Temporarily Unavailable",
        message: "The ISP workspace for this address could not be verified. Please try again in a moment."
      });
    }

    if (!tenant) {
      if (isStaticOrHealthPath(req.path)) return next();
      return renderStatusResponse(req, res, 404, {
        code: "TENANT_NOT_FOUND",
        title: "Workspace Not Found",
        heading: "ISP Workspace Not Found",
        message: "No active ISP workspace is configured for this subdomain or domain."
      });
    }

    const isRoot = tenant.is_root === true || Number(tenant.id) === 1;
    const status = String(tenant.status || "active").toLowerCase();
    const expired =
      !isRoot &&
      tenant.expires_at &&
      Number.isFinite(new Date(tenant.expires_at).getTime()) &&
      new Date(tenant.expires_at).getTime() <= Date.now();

    req.tenantId = Number(tenant.id);
    req.tenant = tenant;
    req.isRootTenant = isRoot;
    res.locals.tenant = tenant;
    res.locals.tenantId = Number(tenant.id);
    res.locals.isRootTenant = isRoot;

    if (!isRoot && !isStaticOrHealthPath(req.path)) {
      if (status === "pending_invite") {
        if (!isInviteBootstrapPath(req.path)) {
          return renderStatusResponse(req, res, 403, {
            code: "TENANT_PENDING_INVITE",
            title: "Workspace Pending Activation",
            heading: "Workspace Activation Required",
            message: "This ISP workspace has not been activated yet. Please open the invitation link sent to the owner email.",
            tenantName: tenant.name
          });
        }
      } else if (status === "suspended" && !(expired && isSaasBillingPath(req.path))) {
        // Expired-then-suspended tenants may still open Billing & Plan and
        // pay to reactivate; a manually suspended unexpired tenant cannot.
        return renderStatusResponse(req, res, 403, {
          code: "TENANT_SUSPENDED",
          title: "Workspace Suspended",
          heading: "Workspace Temporarily Suspended",
          message: "This ISP workspace is currently suspended. Please contact your platform administrator to restore access.",
          tenantName: tenant.name
        });
      } else if (expired && status !== "suspended") {
        // PR3 dunning grace: full access for 7 days past expiry, then the
        // expiration cron suspends and only billing paths stay open.
        const graceUntil = new Date(tenant.expires_at).getTime() + 7 * 86400000;
        if (Date.now() > graceUntil && !isSaasBillingPath(req.path)) {
          return renderStatusResponse(req, res, 403, {
            code: "TENANT_EXPIRED",
            title: "Subscription Expired",
            heading: "Workspace Subscription Expired",
            message: "This ISP workspace subscription has expired. Please renew your plan to restore dashboard and portal access.",
            tenantName: tenant.name
          });
        }
      }
    }

    return tenantContext.runWithTenant(
      { tenantId: Number(tenant.id), isRoot, slug: tenant.slug, tenant },
      () => next()
    );
  };
}

module.exports = {
  createTenantResolver,
  classifyHost,
  resolveBaseDomain,
  invalidateTenantCache,
  stripPort,
  isSaasBillingPath
};

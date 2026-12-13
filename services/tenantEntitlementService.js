"use strict";

/**
 * Plan entitlements from saas_plans.features_json.
 *
 * SAFE DEFAULT (load-bearing): a feature is locked ONLY when the plan
 * explicitly disables it. Missing key, empty/display-only features_json,
 * no plan, unknown tenant, or a DB error all mean ENABLED, so no existing
 * tenant loses a live feature when this ships. Root tenant: always all on.
 *
 * Explicit forms understood:
 *   object:  { "olt": false, "whatsapp": true, "quotas": {...} }
 *            { "entitlements": { "fup": false } }
 *   array:   "olt=false" | "olt:off" | "!olt" | "entitlement:api=false"
 *   (plain display strings like "OLT & ONT Management" never lock anything)
 */
const db = require("../db");
const tenantContext = require("./tenantContext");

const FEATURES = Object.freeze(["olt", "whatsapp", "accounting", "fup", "api"]);
const CACHE_TTL_MS = 60_000;
const cache = new Map(); // tenantId -> { at, value }

function allEnabled() {
  return Object.fromEntries(FEATURES.map((f) => [f, true]));
}

function parseExplicit(featuresJson) {
  const explicit = {};
  const set = (key, val) => {
    const k = String(key || "").trim().toLowerCase();
    if (!FEATURES.includes(k)) return;
    if (val === false || val === 0 || ["false", "off", "no", "disabled"].includes(String(val).trim().toLowerCase())) explicit[k] = false;
    else if (val === true || val === 1 || ["true", "on", "yes", "enabled"].includes(String(val).trim().toLowerCase())) explicit[k] = true;
  };
  let raw = featuresJson;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch (_) { raw = [raw]; }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object") { for (const [k, v] of Object.entries(item)) set(k, v); continue; }
      const s = String(item || "").trim();
      const m = s.match(/^(?:entitlement:)?([a-z]+)\s*[=:]\s*(true|false|on|off|yes|no|enabled|disabled)$/i);
      if (m) { set(m[1], m[2]); continue; }
      const neg = s.match(/^!([a-z]+)$/i);
      if (neg) set(neg[1], false);
    }
  } else if (raw && typeof raw === "object") {
    const src = raw.entitlements && typeof raw.entitlements === "object" ? { ...raw, ...raw.entitlements } : raw;
    for (const [k, v] of Object.entries(src)) set(k, v);
  }
  return explicit;
}

function resolveEntitlements({ isRoot = false, featuresJson = null } = {}) {
  const features = allEnabled();
  if (!isRoot) Object.assign(features, parseExplicit(featuresJson));
  return features;
}

async function getEntitlements(options = {}) {
  const tenantId = Number(options.tenantId || tenantContext.getTenantId());
  if (!Number.isSafeInteger(tenantId) || tenantId <= 1 || tenantContext.isRootTenant() && !options.tenantId) {
    return { tenantId: 1, isRoot: true, planSlug: null, features: allEnabled(), quotas: { maxCustomers: null, maxRouters: null } };
  }
  const now = Date.now();
  const hit = cache.get(tenantId);
  if (hit && now - hit.at < CACHE_TTL_MS && !options.noCache) return hit.value;
  let value;
  try {
    const dbModule = options.db || db;
    const res = await dbModule.query(
      `SELECT t.id, t.is_root, t.max_customers, t.max_routers, p.slug AS plan_slug, p.features_json
         FROM tenants t LEFT JOIN saas_plans p ON p.id = t.plan_id
        WHERE t.id = $1 LIMIT 1`,
      [tenantId]
    );
    const row = res.rows?.[0];
    if (!row || row.is_root) {
      value = { tenantId, isRoot: true, planSlug: row?.plan_slug || null, features: allEnabled(),
        quotas: { maxCustomers: row?.max_customers ?? null, maxRouters: row?.max_routers ?? null } };
    } else {
      value = { tenantId, isRoot: false, planSlug: row.plan_slug || null,
        features: resolveEntitlements({ featuresJson: row.features_json }),
        quotas: { maxCustomers: row.max_customers ?? null, maxRouters: row.max_routers ?? null } };
    }
  } catch (_) {
    // Fail open: an entitlement lookup error must never break live features.
    value = { tenantId, isRoot: false, planSlug: null, features: allEnabled(), quotas: { maxCustomers: null, maxRouters: null } };
  }
  cache.set(tenantId, { at: now, value });
  return value;
}

async function hasFeature(feature, options = {}) {
  if (!FEATURES.includes(feature)) return true;
  const ent = await getEntitlements(options);
  return ent.features[feature] !== false;
}

function invalidateEntitlements(tenantId) {
  if (tenantId == null) cache.clear();
  else cache.delete(Number(tenantId));
}

/** Express guard: 403 FEATURE_NOT_IN_PLAN with upgrade hint when locked. */
function requireFeature(feature) {
  return async (req, res, next) => {
    try {
      if (await hasFeature(feature)) return next();
      return res.status(403).json({
        success: false,
        code: "FEATURE_NOT_IN_PLAN",
        feature,
        upgrade: true,
        message: `This feature (${feature}) is not included in your current plan. Please upgrade your plan to use it.`
      });
    } catch (_) { return next(); } // fail open
  };
}

/** Guard only when predicate(req) is true (e.g. package save enabling FUP). */
function requireFeatureWhen(feature, predicate) {
  const guard = requireFeature(feature);
  return (req, res, next) => {
    let applies = false;
    try { applies = Boolean(predicate(req)); } catch (_) { applies = false; }
    return applies ? guard(req, res, next) : next();
  };
}

module.exports = {
  FEATURES, parseExplicit, resolveEntitlements, getEntitlements,
  hasFeature, invalidateEntitlements, requireFeature, requireFeatureWhen
};

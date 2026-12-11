"use strict";

const appSettings = require("../appSettings");
const { decryptEmailSecret } = require("../emailService");
const bkashProvider = require("./bkashProvider");
const sslcommerzProvider = require("./sslcommerzProvider");
const aamarpayProvider = require("./aamarpayProvider");

const PROVIDERS = {
  bkash_tokenized: bkashProvider,
  sslcommerz: sslcommerzProvider,
  aamarpay: aamarpayProvider
};

function getProvider(providerId) {
  return PROVIDERS[String(providerId || "").trim().toLowerCase()] || null;
}

function mapProviderToChannel(providerId) {
  const id = String(providerId || "").trim().toLowerCase();
  if (id === "bkash_tokenized") return "bkash";
  if (id === "sslcommerz") return "sslcommerz";
  if (id === "aamarpay") return "aamarpay";
  return "cash";
}

function buildProviderConfig(providerId, settings = {}) {
  const sandbox = appSettings.bool(settings.pgw_sandbox_mode ?? "true");
  const dec = (v) => {
    try { return decryptEmailSecret(v || ""); } catch (_) { return ""; }
  };
  if (providerId === "bkash_tokenized") {
    return {
      sandbox,
      appKey: dec(settings.pgw_bkash_app_key),
      appSecret: dec(settings.pgw_bkash_app_secret),
      username: String(settings.pgw_bkash_username || "").trim(),
      password: dec(settings.pgw_bkash_password)
    };
  }
  if (providerId === "sslcommerz") {
    return {
      sandbox,
      storeId: String(settings.pgw_sslcommerz_store_id || "").trim(),
      storePasswd: dec(settings.pgw_sslcommerz_store_passwd)
    };
  }
  if (providerId === "aamarpay") {
    return {
      sandbox,
      storeId: String(settings.pgw_aamarpay_store_id || "").trim(),
      signatureKey: dec(settings.pgw_aamarpay_signature_key)
    };
  }
  return { sandbox };
}

function resolveBaseUrl(req, settings = {}) {
  // The request host is authoritative for a tenant request: the checkout
  // was created on that tenant's own subdomain, and the gateway callback
  // must return to the same host — otherwise the resolver classifies the
  // callback as tenant 1 and the session lookup cannot see it. A global
  // PUBLIC_BASE_URL (the root host) must never override a tenant's host.
  const proto = String(req?.headers?.["x-forwarded-proto"] || req?.protocol || "https").split(",")[0].trim();
  const host = String(req?.headers?.["x-forwarded-host"] || (typeof req?.get === "function" ? req.get("host") : req?.headers?.host) || "localhost").split(",")[0].trim();
  const reqTenantId = Number(req?.tenantId ?? req?.tenant?.id ?? 0);
  if (Number.isSafeInteger(reqTenantId) && reqTenantId > 1 && host && host !== "localhost") {
    return `${proto}://${host}`;
  }
  const configured = String(
    settings.public_base_url ||
    process.env.PUBLIC_BASE_URL ||
    process.env.APP_BASE_URL ||
    process.env.BASE_URL ||
    process.env.APP_URL ||
    ""
  ).trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  return `${proto}://${host}`;
}

function buildCallbackUrls(baseUrl, providerId, tranId) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const p = encodeURIComponent(providerId);
  const q = `tran_id=${encodeURIComponent(tranId)}`;
  return {
    success: `${root}/api/pgw/callback/${p}/success?${q}`,
    fail: `${root}/api/pgw/callback/${p}/fail?${q}`,
    cancel: `${root}/api/pgw/callback/${p}/cancel?${q}`,
    ipn: `${root}/api/pgw/callback/${p}/ipn?${q}`
  };
}

function getPublicPgwConfig(settings = {}) {
  const enabled = appSettings.bool(settings.pgw_enabled ?? "false");
  const activeProvider = PROVIDERS[settings.pgw_active_provider] ? settings.pgw_active_provider : "none";
  const effectiveEnabled = enabled && activeProvider !== "none";
  const providerObj = PROVIDERS[activeProvider] || null;
  return {
    pgw_enabled: effectiveEnabled,
    pgw_active_provider: effectiveEnabled ? activeProvider : "none",
    pgw_provider_label: providerObj ? providerObj.label : "",
    pgw_sandbox_mode: appSettings.bool(settings.pgw_sandbox_mode ?? "true"),
    pgw_allow_personal_mfs_fallback: appSettings.bool(settings.pgw_allow_personal_mfs_fallback ?? "true")
  };
}

module.exports = {
  PROVIDERS,
  getProvider,
  mapProviderToChannel,
  buildProviderConfig,
  resolveBaseUrl,
  buildCallbackUrls,
  getPublicPgwConfig
};

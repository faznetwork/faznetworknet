"use strict";

const crypto = require("crypto");

// ---------------------------------------------------------------------------
// Signed public PDF links (no login required).
//
// Token format: <base64url(payload)>.<base64url(hmac-sha256(payload))>
// payload = JSON { c: customerId (internal id), t: trxId or "", exp: unix seconds }
// The HMAC key is domain-separated from the customer session secret so a
// session token can never be replayed as an invoice link (and vice versa).
// No secret configured -> links cannot be created or verified (fail closed).
// ---------------------------------------------------------------------------

const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

function rootSecret() {
  return String(
    process.env.INVOICE_PDF_SECRET ||
    process.env.CUSTOMER_SESSION_SECRET ||
    process.env.ADMIN_SESSION_SECRET ||
    process.env.SESSION_SECRET ||
    ""
  ).trim();
}

function invoiceLinkSecret() {
  const root = rootSecret();
  if (!root) return "";
  return crypto.createHmac("sha256", root).update("faznetwork:invoice-pdf-v1").digest("hex");
}

function createInvoicePdfToken({ customerId, txId = "", ttlSeconds = TOKEN_TTL_SECONDS } = {}) {
  const secret = invoiceLinkSecret();
  if (!secret) return "";
  const id = String(customerId || "").trim();
  if (!id) return "";
  const payload = Buffer.from(JSON.stringify({
    c: id,
    t: String(txId || "").trim(),
    exp: Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds) || TOKEN_TTL_SECONDS)
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyInvoicePdfToken(token) {
  const secret = invoiceLinkSecret();
  if (!secret) return null;
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  if (!data.c || !Number.isFinite(Number(data.exp)) || Number(data.exp) <= Math.floor(Date.now() / 1000)) return null;
  return { customerId: String(data.c), txId: String(data.t || "") };
}

// Dynamic base URL — same precedence as the PGW resolver
// (services/pgw/index.js resolveBaseUrl): configured public_base_url first,
// then PUBLIC_BASE_URL / APP_BASE_URL / BASE_URL / APP_URL, then the request
// origin. Never a hardcoded domain.
async function resolvePublicBaseUrl(req) {
  let configured = "";
  try {
    const appSettings = require("./appSettings");
    const settings = await appSettings.getAllSettings().catch(() => ({}));
    configured = String(settings.public_base_url || "").trim();
  } catch (_) {
    configured = "";
  }
  if (!configured) {
    configured = String(
      process.env.PUBLIC_BASE_URL ||
      process.env.APP_BASE_URL ||
      process.env.BASE_URL ||
      process.env.APP_URL ||
      ""
    ).trim();
  }
  configured = configured.replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  if (req) {
    const proto = String(req.headers?.["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const host = String(req.headers?.["x-forwarded-host"] || (typeof req.get === "function" ? req.get("host") : req.headers?.host) || "").split(",")[0].trim();
    if (host) return `${proto}://${host}`;
  }
  return "";
}

// Synchronous variant for notification hooks: env vars + request origin only
// (no DB read), so building the link never delays a payment response.
function resolvePublicBaseUrlSync(req) {
  const configured = String(
    process.env.PUBLIC_BASE_URL ||
    process.env.APP_BASE_URL ||
    process.env.BASE_URL ||
    process.env.APP_URL ||
    ""
  ).trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  if (req) {
    const proto = String(req.headers?.["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const host = String(req.headers?.["x-forwarded-host"] || (typeof req.get === "function" ? req.get("host") : req.headers?.host) || "").split(",")[0].trim();
    if (host) return `${proto}://${host}`;
  }
  return "";
}

function buildInvoicePdfLinkSync({ req, customerId, txId = "", ttlSeconds } = {}) {
  const token = createInvoicePdfToken({ customerId, txId, ttlSeconds });
  if (!token) return "";
  const base = resolvePublicBaseUrlSync(req);
  if (!base) return "";
  return `${base}/api/public/invoice/${token}.pdf`;
}

function buildSelfCareLinkSync({ req } = {}) {
  const base = resolvePublicBaseUrlSync(req);
  if (!base) return "";
  return `${base}/customer/dashboard`;
}

async function buildInvoicePdfLink({ req, customerId, txId = "", ttlSeconds } = {}) {
  const token = createInvoicePdfToken({ customerId, txId, ttlSeconds });
  if (!token) return "";
  const base = await resolvePublicBaseUrl(req);
  if (!base) return "";
  return `${base}/api/public/invoice/${token}.pdf`;
}

async function buildSelfCareLink({ req } = {}) {
  const base = await resolvePublicBaseUrl(req);
  if (!base) return "";
  return `${base}/customer/dashboard`;
}

module.exports = {
  TOKEN_TTL_SECONDS,
  invoiceLinkSecret,
  createInvoicePdfToken,
  verifyInvoicePdfToken,
  resolvePublicBaseUrl,
  resolvePublicBaseUrlSync,
  buildInvoicePdfLink,
  buildInvoicePdfLinkSync,
  buildSelfCareLink,
  buildSelfCareLinkSync
};

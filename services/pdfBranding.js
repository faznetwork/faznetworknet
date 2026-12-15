"use strict";

// ---------------------------------------------------------------------------
// Single source of truth for branding in EVERY generated PDF.
//
// A document is branded by the tenant that owns the subject record:
//   * Customer invoices / receipts  -> customer.tenant_id (falling back to the
//     request/ALS tenant when the row predates the tenant column).
//   * SaaS platform-to-tenant bills -> the ROOT / platform settings (tenant 1).
//
// Settings are read through appSettings with an EXPLICIT tenant id inside that
// tenant's ALS context, so a background job, a signed public link or a cron
// task can never silently render the root brand on another tenant's document.
// Root default contact details are scrubbed for tenant > 1, and there is no
// default/fallback logo anywhere: a tenant without an uploaded logo renders
// clean text branding only.
// ---------------------------------------------------------------------------

const fs = require("fs");
const path = require("path");
const appSettings = require("./appSettings");
const tenantContext = require("./tenantContext");

const LOGO_FETCH_TIMEOUT_MS = 3000;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
// Neutral placeholder, used only when a workspace has no name at all. It is
// deliberately NOT a brand name.
const GENERIC_COMPANY_LABEL = "Internet Service Provider";

function normalizeTenantId(...candidates) {
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (Number.isSafeInteger(n) && n >= 1) return n;
  }
  return 1;
}

function str(v) {
  return v == null ? "" : String(v).trim();
}

// ---------------------------------------------------------------------------
// Logo resolution. Accepts the saved logo_url in any form the panel stores:
//   - data:image/png|jpeg;base64,...  (uploaded image stored as a data URI)
//   - /api/brand-media/<slot>         (bytes in PostgreSQL brand_assets)
//   - http(s)://...                   (remote logo, short timeout, size cap)
//   - a local path under public/ or uploads/ (no traversal)
// SVG / WebP / GIF / corrupt bytes are not renderable by pdfkit: they resolve
// to null so the header falls back to text branding. This function NEVER
// throws; a bad logo can never break a PDF.
// ---------------------------------------------------------------------------
function isPng(buf) {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
}
function isJpeg(buf) {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}
function isSupportedImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return false;
  if (isPng(buf)) {
    if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return false;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    return w > 0 && h > 0 && w <= 10000 && h <= 10000;
  }
  return isJpeg(buf);
}

async function resolveBrandLogoBuffer(logoUrl, tenantId) {
  try {
    const raw = str(logoUrl);
    if (!raw) return null;

    // 1. data: URI - only base64 PNG/JPEG.
    if (raw.startsWith("data:")) {
      const m = raw.match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!m) return null;
      const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
      return isSupportedImage(buf) ? buf : null;
    }

    // 2. Brand-media URL - bytes live in PostgreSQL. ALWAYS bind the read to
    // the document's tenant: the same "/api/brand-media/logo" URL means a
    // different image for every workspace. Never rely on the ambient ALS
    // tenant, which may belong to the request rather than the customer row.
    // Served logo URLs are cache-busted (/api/brand-media/logo?v=...);
    // accept and ignore the version — bytes are read tenant-bound below.
    const mediaMatch = raw.match(/^\/api\/brand-media\/([a-z0-9_]+)(?:\?[^#]*)?$/i);
    if (mediaMatch) {
      try {
        const db = require("../db");
        const tid = normalizeTenantId(tenantId, tenantContext.getTenantId());
        const result = await tenantContext.runUnscoped(() =>
          db.query("SELECT mime, data FROM brand_assets WHERE tenant_id=$1 AND slot=$2 LIMIT 1", [tid, mediaMatch[1]])
        );
        const row = (result.rows || [])[0];
        if (!row || !row.data) return null;
        const mime = str(row.mime).toLowerCase();
        if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/jpg") return null;
        const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { return null; }
    }

    // 3. Remote URL - short timeout, size cap, must be a real PNG/JPEG.
    if (/^https?:\/\//i.test(raw)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOGO_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(raw, { signal: controller.signal, redirect: "follow" });
        if (!res.ok) return null;
        const len = Number(res.headers.get("content-length") || 0);
        if (len > LOGO_MAX_BYTES) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > LOGO_MAX_BYTES) return null;
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { return null; } finally { clearTimeout(timer); }
    }

    // 4. Local path - only inside public/ or uploads/ (no traversal).
    const repoRoot = path.join(__dirname, "..");
    const allowedBases = [path.join(repoRoot, "public"), path.join(repoRoot, "uploads")];
    const clean = raw.replace(/^\/+/, "");
    for (const candidate of [path.join(repoRoot, "public", clean), path.join(repoRoot, clean)]) {
      const resolved = path.resolve(candidate);
      const inside = allowedBases.some((base) => resolved === base || resolved.startsWith(base + path.sep));
      if (!inside) continue;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile() || stat.size > LOGO_MAX_BYTES) continue;
        const buf = fs.readFileSync(resolved);
        return isSupportedImage(buf) ? buf : null;
      } catch (_) { /* not in this dir; try the next candidate */ }
    }
    return null;
  } catch (_) { return null; }
}

// ---------------------------------------------------------------------------
// Brand normalization + leak guard.
// ---------------------------------------------------------------------------
const BRAND_KEYS = ["company_name", "brand_name", "company_tagline", "logo_url", "office_address",
  "address", "support_phone", "helpline_number", "helpline", "support_email", "billing_email",
  "btrc_license_number", "vat_registration_number", "support_hours"];

function hasBrandIdentity(value) {
  if (!value || typeof value !== "object") return false;
  return BRAND_KEYS.some((key) => str(value[key]).length > 0);
}

// Produce one settings-shaped brand object for the PDF renderer, file names
// and email copy. Root DEFAULTS are platform values: they must never appear
// on a tenant document when a caller passes a stale/root brand object.
function normalizeBrandObject(brand = {}, settings = {}, tenantId = 1) {
  const src = { ...(settings || {}), ...(brand || {}) };
  const out = {
    company_name: str(src.company_name || src.brand_name),
    company_tagline: str(src.company_tagline),
    logo_url: str(src.logo_url),
    office_address: str(src.office_address || src.address),
    support_phone: str(src.support_phone || src.helpline_number || src.helpline),
    support_email: str(src.support_email || src.billing_email),
    support_hours: str(src.support_hours),
    btrc_license_number: str(src.btrc_license_number),
    vat_registration_number: str(src.vat_registration_number)
  };
  if (tenantId > 1) {
    const root = appSettings.DEFAULTS || {};
    for (const key of ["company_name", "company_tagline", "office_address", "support_phone", "support_hours", "logo_url"]) {
      const rootValue = str(root[key]);
      if (rootValue && out[key] === rootValue) out[key] = "";
    }
    // A static platform asset is never a tenant's uploaded logo.
    if (/^\/(icons|img|assets|css|js)\//i.test(out.logo_url)) out.logo_url = "";
  }
  if (!out.company_name) out.company_name = GENERIC_COMPANY_LABEL;
  return out;
}

async function loadTenantBrand(tenantId) {
  try {
    return await tenantContext.runWithTenant(tenantId, async () => {
      const [brand, settings] = await Promise.all([
        appSettings.getBrandSettings(tenantId).catch(() => ({})),
        appSettings.getAllSettings(tenantId).catch(() => ({}))
      ]);
      return { brand: brand || {}, settings: settings || {} };
    });
  } catch (_) {
    return { brand: {}, settings: {} };
  }
}

/**
 * Resolve the complete branding context for a PDF.
 *
 * @param {object}  opts
 * @param {object}   [opts.customer]   subject record; customer.tenant_id wins
 * @param {number}   [opts.tenantId]   explicit tenant (request / signed token)
 * @param {boolean}  [opts.platform]   true for SaaS platform invoices -> root
 * @param {object}   [opts.brand]      already-resolved brand (no DB re-read)
 * @param {object}   [opts.settings]   already-resolved settings
 * @returns {Promise<{tenantId:number, brand:object, settings:object, logoUrl:string, source:string}>}
 */
async function resolveDocumentBrand({ customer = null, tenantId = null, platform = false, brand = null, settings = null } = {}) {
  const tid = platform
    ? 1
    : normalizeTenantId(customer?.tenant_id, tenantId, tenantContext.getTenantId(), 1);
  const explicitBrand = brand && typeof brand === "object" ? brand : {};
  const explicitSettings = settings && typeof settings === "object" ? settings : {};
  const root = appSettings.DEFAULTS || {};

  // An explicit brand is trusted ONLY when it is not the platform/root brand
  // being handed to a tenant document. That case (or no brand at all) forces a
  // fresh, tenant-scoped settings read instead.
  const explicitLooksLikeRoot = tid > 1 && str(root.company_name) &&
    str(explicitBrand.company_name || explicitSettings.company_name) === str(root.company_name);
  if (!explicitLooksLikeRoot && (hasBrandIdentity(explicitBrand) || hasBrandIdentity(explicitSettings))) {
    const merged = normalizeBrandObject(explicitBrand, explicitSettings, tid);
    return { tenantId: tid, brand: merged, settings: explicitSettings, logoUrl: merged.logo_url, source: "explicit" };
  }

  const loaded = await loadTenantBrand(tid);
  // Explicit values are only a last-resort fallback when the tenant has no
  // setting for that field (never for a root-looking brand on a tenant PDF).
  const fallbackBrand = explicitLooksLikeRoot ? {} : explicitBrand;
  const fallbackSettings = explicitLooksLikeRoot ? {} : explicitSettings;
  const merged = normalizeBrandObject(
    { ...loaded.brand, ...fallbackBrand },
    { ...loaded.settings, ...fallbackSettings },
    tid
  );
  return {
    tenantId: tid,
    brand: merged,
    settings: { ...loaded.settings, ...fallbackSettings },
    logoUrl: merged.logo_url,
    source: "tenant"
  };
}

module.exports = {
  GENERIC_COMPANY_LABEL,
  normalizeTenantId,
  normalizeBrandObject,
  hasBrandIdentity,
  resolveDocumentBrand,
  resolveBrandLogoBuffer,
  isSupportedImage
};

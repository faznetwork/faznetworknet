'use strict';

const appSettings = require('./appSettings');
const tenantContext = require('./tenantContext');

const ROOT_BRAND_NAME = 'FAZ NETWORK';
const GENERIC_TENANT_NAME = 'ISP Workspace';

// Tenant-safe company-name fallback for copy/subjects/from-names. The root
// brand is only ever returned for the root workspace (or when no tenant
// context exists at all); a tenant whose settings are empty — or whose saved
// name is a stale copy of the root brand — gets its own tenants-row name,
// else a neutral label. Never the root name/logo identity.
function fallbackCompanyName(explicitName, opts = {}) {
  const ctx = tenantContext.getTenantContext();
  const tenantId = Number(opts.tenantId ?? ctx?.tenantId ?? 1) || 1;
  const tenantName = String(opts.tenantName ?? (Number(ctx?.tenant?.id) === tenantId ? ctx?.tenant?.name : '') ?? '').trim();
  const explicit = String(explicitName || '').trim();
  if (tenantId > 1) {
    if (explicit && explicit !== ROOT_BRAND_NAME) return explicit;
    return tenantName && tenantName !== ROOT_BRAND_NAME ? tenantName : GENERIC_TENANT_NAME;
  }
  return explicit || ROOT_BRAND_NAME;
}

// Tenant-aware company name for customer-facing copy. getBrandSettings()
// already fills company_name from the tenant record/settings for tenant > 1
// and from the saved brand for root, so callers use this instead of
// hardcoding the root brand in messages, subjects and titles.
async function getTenantCompanyName() {
  try {
    const brand = await appSettings.getBrandSettings();
    return String(brand?.company_name || '').trim();
  } catch (_) {
    return '';
  }
}

// File-safe prefix for invoice/receipt PDF filenames, derived ONLY from the
// tenant's own saved company name (e.g. "Riding-ISP"). Nothing here is tied
// to a particular brand: if a workspace has no name at all, a neutral word
// is used. For the root workspace the historical short prefix is preserved by
// taking the first short word of whatever name the platform has configured.
function brandFilePrefix(brand, tenantId) {
  const name = String(brand?.company_name || '').trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!name) return 'Document';
  const parts = name.split('-').filter(Boolean);
  const id = Number(tenantId);
  const isRoot = !Number.isSafeInteger(id) || id <= 1;
  if (isRoot && parts.length > 1 && parts[0].length <= 4) return parts[0];
  return name;
}

module.exports = { getTenantCompanyName, brandFilePrefix, fallbackCompanyName, brandInitials: appSettings.brandInitials, ROOT_BRAND_NAME, GENERIC_TENANT_NAME };

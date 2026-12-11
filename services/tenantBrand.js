'use strict';

const appSettings = require('./appSettings');

// Tenant-aware company name for customer-facing copy. getBrandSettings()
// already fills company_name from the tenant record for tenant > 1 and from
// the saved brand (DEFAULTS "FAZ NETWORK") for root, so callers use this
// instead of hardcoding the root brand in messages, subjects and titles.
async function getTenantCompanyName() {
  try {
    const brand = await appSettings.getBrandSettings();
    return String(brand?.company_name || '').trim();
  } catch (_) {
    return '';
  }
}

// File-safe prefix for invoice/receipt PDF filenames, derived from the
// tenant's own company name (e.g. "Riding-ISP"). The root brand keeps its
// historical short prefix "FAZ" so existing root filenames do not change.
// Falls back to "FAZ" only when no company name is available at all.
function brandFilePrefix(brand) {
  const name = String(brand?.company_name || '').trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!name || name === 'FAZ-NETWORK') return 'FAZ';
  return name;
}

module.exports = { getTenantCompanyName, brandFilePrefix };

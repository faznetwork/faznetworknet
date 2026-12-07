"use strict";
// Consumer (customer-facing, paid broadband) package filter.
//
// The packages table also holds internal/system MikroTik PPP profiles
// (default, vpn, default-encryption, EXPIRED-PROFILE) — some with a 0
// price — which must NEVER be offered to a Self-Care customer or accepted
// by a package-change request. A consumer package is a paid broadband
// plan: a strictly positive price, and neither its plan_name nor its
// profile_name is a system/internal/quarantine profile.
//
// Single source of truth: the Self-Care package list, the package-change
// request validation, the admin approve validation, and the dashboard
// picker all use this helper (the dashboard inlines the same rule in
// renderPackageOptions because it runs in the browser).
const SYSTEM_PACKAGE_PROFILES = new Set([
  "default",
  "vpn",
  "default-encryption",
  "expired-profile",
]);

function isConsumerPackage(row) {
  if (!row) return false;
  const price = Number(row.price);
  if (!Number.isFinite(price) || price <= 0) return false;
  const names = [row.plan_name, row.profile_name, row.name, row.profileName];
  for (const name of names) {
    if (typeof name === "string" && SYSTEM_PACKAGE_PROFILES.has(name.trim().toLowerCase())) return false;
  }
  return true;
}

module.exports = { SYSTEM_PACKAGE_PROFILES, isConsumerPackage };

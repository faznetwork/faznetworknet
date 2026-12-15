"use strict";

// PWA manifest builder. The manifest is generated from the SAVED Brand
// Identity on every request (there is no static public/manifest.json file on
// purpose: a static file would keep the old company name and icon after a
// brand save). Served no-store so a brand change shows up immediately.
//
// buildManifest(brand) is pure and exported for tests: give it a brandSettings
// object and it returns the exact JSON the /manifest.json route serves.

const STATIC_ICONS = [
  { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  { src: "/icons/icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
  { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
];

function buildManifest(brand, tenantId) {
  const b = brand || {};
  const tid = Number(tenantId ?? b.tenant_id ?? 1) || 1;
  const brandName = require("./tenantBrand").fallbackCompanyName(b.company_name, { tenantId: tid });
  const shortName = brandName.length > 14 ? brandName.slice(0, 14) : brandName;
  // P2-31: optional per-tenant theme colour (Brand Identity). Strict hex
  // only; anything unset or invalid falls back to white.
  const themeColor = /^#[0-9a-fA-F]{6}$/.test(String(b.theme_color || "").trim())
    ? String(b.theme_color).trim()
    : "#ffffff";
  // Stock icons are the root brand's artwork: a tenant without its own
  // PNG logo gets no icon rather than the root logo.
  const icons = tid > 1 ? [] : STATIC_ICONS.map((icon) => ({ ...icon }));
  // When a custom PNG logo is uploaded, the installed app carries the saved
  // brand instead of the stock icon. Only PNG works as a PWA icon.
  if (b.logo_is_png && b.logo_url) {
    icons.unshift({ src: String(b.logo_url), sizes: "any", type: "image/png", purpose: "any" });
  }
  return {
    name: brandName + " Self-Care",
    short_name: shortName,
    description: "Manage your internet connection, live usage, wallet balance, referrals, and support tickets.",
    start_url: "/customer/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "portrait-primary",
    theme_color: themeColor,
    background_color: themeColor,
    icons
  };
}

module.exports = { buildManifest, STATIC_ICONS };

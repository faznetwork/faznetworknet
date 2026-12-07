"use strict";
// Matte Charcoal sidebar + 360 hero (built 2026-12-04):
// - Admin sidebar shell is charcoal (#18181b / #1c1917 / #27272a), not deep
//   emerald. Layout, widths, collapse behaviour and menu items are identical;
//   only colours changed. The --primary-color variable stays #0a3d2e because
//   .card-custom-header and .btn-theme still use it outside the sidebar.
// - Menu hover and active are split rules now: hover is a flat #27272a,
//   active adds a crisp 3px white inset bar (no layout shift).
// - The green-gradient .traffic-sidebar-link, the #064e3b KPI pill and all
//   emerald button/badge/KPI/status accents are untouched (feature accents,
//   not the sidebar shell).
// - The 360 hero gradient is charcoal with white text kept.
// - Dashboard kickers and the voucher-issued screen use the dynamic brand
//   name instead of hardcoded "FAZ NETWORK".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const admin = fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8");
const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");

test("sidebar shell is matte charcoal, not emerald", () => {
  assert.match(admin, /\.sidebar \{\r?\n\s*width: var\(--sidebar-width\);\r?\n\s*background-color: #18181b;/, "sidebar background is #18181b");
  assert.match(admin, /\.sidebar-header \{[^}]*border-bottom: 1px solid #27272a;/, "sidebar header divider is #27272a");
  assert.match(admin, /\.lang-switcher select option \{[^}]*background-color: #18181b;/, "language option background is #18181b");
  assert.match(admin, /\.drawer-account \{[^}]*border-top: 1px solid #27272a;/, "drawer account divider is #27272a");
  assert.match(admin, /\.drawer-account \{[^}]*background: #1c1917;/, "drawer account background is #1c1917");
  // No emerald background remains on the sidebar shell rules.
  const sidebarRule = admin.slice(admin.indexOf(".sidebar {"), admin.indexOf(".sidebar-header {"));
  assert.doesNotMatch(sidebarRule, /var\(--primary-color\)/);
  assert.doesNotMatch(sidebarRule, /#0a3d2e/);
});

test("menu links are crisp white/slate with a flat charcoal hover and a white-bar active state", () => {
  assert.match(admin, /\.menu-item a, \.menu-item \.dropdown-toggle \{\r?\n\s*color: #f4f4f5;/, "menu link text is #f4f4f5");
  assert.match(admin, /\.menu-item a:hover,\r?\n\s*\.menu-item \.dropdown-toggle:hover \{\r?\n\s*background-color: #27272a;/, "hover is flat #27272a");
  assert.match(admin, /\.menu-item a\.active \{\r?\n\s*background-color: #27272a;\r?\n\s*color: #fff;\r?\n\s*box-shadow: inset 3px 0 0 #f5f5f4;/, "active is #27272a with a 3px white inset bar");
  assert.match(admin, /\.submenu \{\r?\n\s*background-color: rgba\(255, 255, 255, 0\.03\);/, "submenu is a subtle light tint on charcoal");
  assert.match(admin, /\.general-settings-submenu a\.active \{ color: #fff; background: #27272a; box-shadow: inset 3px 0 #f5f5f4; \}/, "settings submenu active matches");
  // Hover and active are separate rules now (no shared green hover/active rule).
  assert.doesNotMatch(admin, /\.menu-item a\.active,\r?\n\s*\.menu-item \.dropdown-toggle:hover/);
  assert.doesNotMatch(admin, /background-color: rgba\(16, 185, 129, 0\.2\);/);
});

test("--primary-color stays emerald for the non-sidebar rules that use it", () => {
  assert.match(admin, /--primary-color: #0a3d2e;/, "variable definition untouched");
  assert.match(admin, /\.card-custom-header \{\r?\n\s*background-color: #ffffff;\r?\n\s*border-bottom: 1px solid #e5e7eb;\r?\n\s*padding: 16px 24px;\r?\n\s*font-weight: 600;\r?\n\s*color: var\(--primary-color\);/, "card header still uses the variable");
  assert.match(admin, /\.btn-theme \{\r?\n\s*background-color: var\(--primary-color\);/, "theme button still uses the variable");
});

test("green feature accents are untouched: traffic link, KPI pill, emerald tints", () => {
  assert.match(admin, /\.traffic-sidebar-link\{margin:5px 10px 9px;border:1px solid rgba\(167,243,208,\.35\)!important;border-radius:10px;background:linear-gradient\(100deg,rgba\(16,185,129,\.22\),rgba\(59,130,246,\.15\)\)!important/, "traffic link gradient untouched");
  assert.equal(admin.split("#064e3b").length - 1, 1, "#064e3b occurs exactly once (KPI pill)");
  assert.match(admin, /#ecfdf5/, "emerald tints stay in the admin panel");
});

test("360 hero is matte charcoal with white text kept", () => {
  assert.match(profile, /\.hero\{background:linear-gradient\(135deg,#18181b,#1c1917\);color:#fff\}/);
  assert.doesNotMatch(profile, /linear-gradient\(135deg,#0a3d2e,#0d4d3a\)/);
});

test("dashboard kickers use the dynamic brand name; the voucher-issued screen is gone with the unmatched ledger actions", () => {
  assert.match(admin, /business-overview-kicker"><%= brandSettings\.company_name \|\| "FAZ NETWORK" %> · Business Snapshot/);
  assert.match(admin, /dashboard-overview-eyebrow"><%= brandSettings\.company_name \|\| "FAZ NETWORK" %> · Billing Snapshot/);
  assert.doesNotMatch(admin, /FAZ NETWORK · Business Snapshot/);
  assert.doesNotMatch(admin, /FAZ NETWORK · Billing Snapshot/);
  // The issued-voucher screen (with its hardcoded brand heading) was
  // removed with the per-row Force Provision / Issue Voucher modal. The
  // dynamic brand now lives on the body dataset and the batch voucher
  // branding object.
  assert.match(admin, /data-voucher-brand="<%= brandSettings && brandSettings\.company_name \|\| 'FAZ NETWORK' %>"/);
  assert.match(admin, /currentVoucherBranding = \{name: document\.body\.dataset\.voucherBrand \|\| 'FAZ NETWORK'/);
  assert.doesNotMatch(admin, /<h3 class="h5 mb-1">FAZ NETWORK<\/h3>/);
  assert.doesNotMatch(admin, /copyIssuedVoucherPin/);
});

test("warm stone page palette is untouched by the charcoal change", () => {
  assert.match(admin, /background-color: #ebeeea/, "admin page background stays warm stone");
  assert.match(profile, /body\{background:#ebeeea/, "360 page background stays warm stone");
  assert.match(admin, /#e5e7eb/, "admin borders stay warm gray");
});

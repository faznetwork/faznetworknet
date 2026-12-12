"use strict";
// Unified Light Sidebar Theme across Admin, Reseller, and Panel layouts:
// - Admin sidebar shell is crisp white (#ffffff) with subtle slate border (#e2e8f0),
//   dark slate typography (#334155), clean hover (#f1f5f9), and emerald active pill (#dcfce7 / #15803d).
// - Reseller sidebar and legacy layout sidebar match the unified light surface.
// - The --primary-color variable stays #0a3d2e for .card-custom-header and .btn-theme.
// - The 360 hero gradient, warm stone page palette, and dynamic brand kickers stay intact.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const admin = ["views/admin.ejs", "public/css/admin-app.css", "public/js/admin-app-early.js","public/js/admin-app.js"].map((f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8")).join("\n");
const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const resellerCss = fs.readFileSync(path.join(__dirname, "..", "public", "css", "reseller-workspace.css"), "utf8");

test("admin sidebar shell uses unified crisp light theme", () => {
  assert.match(admin, /\.sidebar \{\r?\n\s*width: var\(--sidebar-width\);\r?\n\s*background-color: #ffffff;/, "sidebar background is #ffffff");
  assert.match(admin, /\.sidebar \{[^}]*border-right: 1px solid #e5e7eb;/, "sidebar has subtle #e5e7eb right border");
  assert.match(admin, /\.sidebar-header \{[^}]*border-bottom: 1px solid #e5e7eb;/, "sidebar header divider is #e5e7eb");
  assert.match(admin, /\.lang-switcher select option \{[^}]*background-color: #ffffff;/, "language option background is #ffffff");
  assert.match(admin, /\.drawer-account \{[^}]*border-top: 1px solid #e5e7eb;/, "drawer account divider is #e5e7eb");
  assert.match(admin, /\.drawer-account \{[^}]*background: #f5f5f4;/, "drawer account background is #f5f5f4");
  // No dark charcoal or dark emerald background remains on the sidebar shell rules.
  const sidebarRule = admin.slice(admin.indexOf(".sidebar {"), admin.indexOf(".sidebar-header {"));
  assert.doesNotMatch(sidebarRule, /#18181b/);
  assert.doesNotMatch(sidebarRule, /var\(--primary-color\)/);
  assert.doesNotMatch(sidebarRule, /#0a3d2e/);
});

test("menu links use dark slate text with light hover and emerald active pill", () => {
  assert.match(admin, /\.menu-item a, \.menu-item \.dropdown-toggle \{\r?\n\s*color: #334155;/, "menu link text is #334155");
  assert.match(admin, /\.menu-item a:hover,\r?\n\s*\.menu-item \.dropdown-toggle:hover \{\r?\n\s*background-color: #f5f5f4;\r?\n\s*color: #0f172a;/, "hover is #f5f5f4 with #0f172a text");
  assert.match(admin, /\.menu-item a\.active \{\r?\n\s*background-color: #dcfce7;\r?\n\s*color: #15803d;\r?\n\s*font-weight: 600;\r?\n\s*box-shadow: inset 3px 0 0 #15803d;/, "active is emerald #dcfce7 / #15803d with 3px accent bar");
  assert.match(admin, /\.submenu \{\r?\n\s*background-color: #f5f5f4;/, "submenu uses #f5f5f4 light surface");
  assert.match(admin, /\.general-settings-submenu a\.active \{ color: #15803d; background: #dcfce7; box-shadow: inset 3px 0 #15803d; font-weight: 600; \}/, "settings submenu active matches light emerald");
  assert.doesNotMatch(admin, /background-color: #18181b;/);
  assert.doesNotMatch(admin, /background-color: #27272a;/);
});

test("reseller sidebar also uses light surfaces", () => {
  assert.match(resellerCss, /\.reseller-sidebar\{[^}]*background:#ffffff;color:#334155;border-right:1px solid #e2e8f0/, "reseller sidebar is light white");
  assert.match(resellerCss, /\.reseller-nav-link\.active\{background:#(?:dcfce7|eff6ff);color:#(?:15803d|1d4ed8)/, "reseller active nav uses light brand pill");
});

test("--primary-color stays emerald for the non-sidebar rules that use it", () => {
  assert.match(admin, /--primary-color: var\(--faz-brand\);/, "variable maps to the P0-2 design token");
  const tokens = fs.readFileSync(path.join(__dirname, "..", "public", "css", "faz-tokens.css"), "utf8");
  assert.match(tokens, /--faz-brand: #0a3d2e;/, "token keeps the deep-green brand value");
  assert.match(admin, /\.card-custom-header \{\r?\n\s*background-color: #ffffff;\r?\n\s*border-bottom: 1px solid #e5e7eb;\r?\n\s*padding: 16px 24px;\r?\n\s*font-weight: 600;\r?\n\s*color: var\(--primary-color\);/, "card header still uses the variable");
  assert.match(admin, /\.btn-theme \{\r?\n\s*background-color: var\(--primary-color\);/, "theme button still uses the variable");
});

test("green feature accents are preserved with light-theme contrast: traffic link, KPI pill, emerald tints", () => {
  assert.match(admin, /\.traffic-sidebar-link\{margin:5px 10px 9px;border:1px solid #a7f3d0!important;border-radius:10px;background:linear-gradient\(100deg,#ecfdf5,#eff6ff\)!important;color:#065f46!important/, "traffic link uses light emerald/blue pill");
  assert.equal(admin.split("#064e3b").length - 1, 2, "#064e3b occurs in KPI pill and traffic link hover");
  assert.match(admin, /#ecfdf5/, "emerald tints stay in the admin panel");
});

test("360 hero uses unified crisp light card with dark slate text", () => {
  assert.match(profile, /\.hero\{background:#ffffff;color:#0f172a;border:1px solid #e5e7eb/);
  assert.doesNotMatch(profile, /linear-gradient\(135deg,#18181b,#1c1917\)/);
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

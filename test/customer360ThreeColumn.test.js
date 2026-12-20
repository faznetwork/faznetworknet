"use strict";
// Customer 360 three-column top area + warm stone palette (built 2026-12-04):
// - Top info area is a balanced 3-column desktop grid: Personal & Compliance,
//   Network & Fiber Credentials, Billing & Payment History (compact list).
//   Audit & Activity Log stays full-width below. The three panels stack on
//   mobile. The 360 modal in admin.ejs is a dialog, not a page grid, and is
//   intentionally not changed by this.
// - Billing renders as a compact list (date, amount, method, TrxID, status)
//   from the same state.payments data (LIMIT 50, query untouched); the full
//   table is gone and is not rendered twice.
// - Warm Stone / Sage-Neutral palette: page background #ebeeea,
//   crisp white cards, subtle #e5e7eb borders, Deep Emerald & Slate accents.
//   No blue-gray page background remains in the admin views. The sidebar is
//   Matte Charcoal now (see brandCharcoalSidebar.test.js); the emerald tints
//   elsewhere were already correct and are untouched.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") /* faz-tokens.css excluded: --faz-slate-50 palette definition is not a page background */ + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const hotspotUsersCss = fs.readFileSync(path.join(__dirname, "..", "public", "css", "hotspot-users-clean.css"), "utf8");
const hotspotProfilesCss = fs.readFileSync(path.join(__dirname, "..", "public", "css", "hotspot-server-profiles.css"), "utf8");

const OLD_BLUE_GRAY = ["#f8fafc", "#f1f5f9", "#e2e8f0", "#cbd5e1", "#fbfcfe", "#e3e8ef", "#edf2f7", "#d5dde6", "#dfe7ef", "#d6dee7"];

test("360 top area is a 3-column grid: Personal, Network and Billing side-by-side", () => {
  // Desktop grid is 3 columns (both min-width:768px blocks agree).
  assert.match(profile, /\.customer-info-accordions\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  const gridStart = profile.indexOf('<div class="customer-info-accordions">');
  assert.ok(gridStart >= 0, "accordions grid exists");
  const shellClose = profile.indexOf("</div></div></section>", gridStart);
  assert.ok(shellClose > gridStart, "grid shell closes");
  const segment = profile.slice(gridStart, shellClose);
  const personalAt = segment.indexOf("Personal &amp; Compliance");
  const networkAt = segment.indexOf("Network &amp; Fiber Credentials");
  const billingAt = segment.indexOf("Billing &amp; Payment History");
  assert.ok(personalAt >= 0 && networkAt > personalAt && billingAt > networkAt, "all three panels are inside the grid, in order");
  // Mobile stacks the three panels (flex column).
  assert.match(profile, /@media\(max-width:767\.98px\)\{\.customer-info-accordions\{display:flex;flex-direction:column/);
  // No full-width billing table anymore; billing is a compact list panel.
  assert.doesNotMatch(profile, /<tbody id="ledger">/);
  assert.doesNotMatch(profile, /\$\('ledger'\)/);
  assert.match(profile, /class="customer-info-panel"/, "billing panel uses the panel style");
  assert.match(profile, /id="billingCompactList"/, "compact list container exists");
  // "Record First Payment" is still reachable from the billing panel.
  assert.match(profile, /id="firstPayment"/);
  // Audit & Activity Log stays full-width below the grid.
  const auditAt = profile.indexOf("Audit & Activity Log");
  assert.ok(auditAt > shellClose, "Audit log sits below the 3-column grid");
  assert.match(profile, /<section class="card border-0 rounded-3 mt-3">/, "audit section is full-width below");
});

test("compact billing rows show date, amount, method, TrxID and status", () => {
  assert.match(profile, /billing-compact-row/);
  assert.match(profile, /date\(x\.date\)/);
  assert.match(profile, /Number\(x\.amount\|\|0\)\.toFixed\(2\)/);
  assert.match(profile, /esc\(x\.method/);
  assert.match(profile, /esc\(x\.trxId/);
  assert.match(profile, /esc\(x\.status/);
  // The compact list scrolls instead of stretching the grid with 50 rows.
  assert.match(profile, /\.billing-compact-list\{[^}]*max-height:480px;overflow-y:auto/);
  // The billing panel is not an accordion: the viewport script only toggles
  // .customer-info-accordion details, so it cannot collapse the panel.
  assert.doesNotMatch(profile, /<details class="customer-info-panel"/);
});

test("warm stone palette: page #ebeeea, white cards, #e5e7eb borders", () => {
  assert.match(profile, /body\{background:#ebeeea/, "360 page background is warm stone");
  assert.match(admin, /background-color: #ebeeea/, "admin page background is warm stone");
  assert.match(profile, /#e5e7eb/, "360 borders are warm gray");
  assert.match(admin, /#e5e7eb/, "admin borders are warm gray");
  assert.match(admin, /#f5f5f4/, "admin secondary surfaces are warm stone");
  assert.match(profile, /\.customer-info-panel\{[^}]*background:#fff/, "billing panel is a crisp white card");
  // 360 hero uses the unified light theme card (#ffffff / #0f172a / #e2e8f0);
  // emerald tints elsewhere are untouched.
  assert.match(profile, /\.hero\{background:#ffffff;color:#0f172a;border:1px solid #e5e7eb/, "360 hero is a crisp light card");
  assert.match(admin, /#ecfdf5/, "emerald tints stay in the admin panel");
});

test("no blue-gray page background remains in the admin views", () => {
  for (const hex of OLD_BLUE_GRAY) {
    assert.equal(profile.toLowerCase().split(hex).length - 1, 0, "customer-profile.ejs must not contain " + hex);
    assert.equal(admin.toLowerCase().split(hex).length - 1, 0, "admin.ejs must not contain " + hex);
    assert.equal(hotspotUsersCss.toLowerCase().split(hex).length - 1, 0, "hotspot-users-clean.css must not contain " + hex);
    assert.equal(hotspotProfilesCss.toLowerCase().split(hex).length - 1, 0, "hotspot-server-profiles.css must not contain " + hex);
  }
});
